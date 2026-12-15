function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timeoutId);
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    const timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error('Истекло время ожидания загрузки карточки организации'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') {
        cleanup();
        resolve();
      }
    }).catch((error) => {
      cleanup();
      reject(error);
    });
  });
}

async function inspectOrganizationInBackgroundTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  if (!tab.id) throw new Error('Не удалось открыть фоновую вкладку организации');

  try {
    await waitForTabComplete(tab.id);
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const findPanel = () => document.querySelector('.business-card-view')
          || document.querySelector('.sidebar-view._name_orgpage');
        let panel = findPanel();
        if (!panel) {
          const startedAt = Date.now();
          await new Promise((resolve) => {
            const intervalId = setInterval(() => {
              panel = findPanel();
              if (panel || Date.now() - startedAt >= 10000) {
                clearInterval(intervalId);
                resolve();
              }
            }, 300);
          });
        }
        if (!panel) return null;

        const moreButton = Array.from(panel.querySelectorAll('button, a, [role="button"]'))
          .find((element) => (element.textContent || '').trim() === 'Подробнее об организации');
        if (moreButton) {
          moreButton.click();
          await new Promise((resolve) => setTimeout(resolve, 800));
          panel = findPanel() || panel;
        }

        const heading = panel.querySelector('h1.orgpage-header-view__header')
          || document.querySelector('.business-card-view h1');
        const vkLink = panel.querySelector('.business-contacts-view a[href*="vk.com/"], .business-contacts-view a[href*="vk.ru/"]')
          || panel.querySelector('a[href*="vk.com/"], a[href*="vk.ru/"]');
        const websiteLink = panel.querySelector('.business-urls-view a[href]');
        return {
          name: heading?.textContent.trim() || '',
          vkUrl: vkLink?.href || '',
          hasWebsite: Boolean(websiteLink)
        };
      }
    });

    const organization = result?.result;
    if (!organization?.name || !organization.vkUrl || organization.hasWebsite) {
      return { saved: false, reason: !organization ? 'карточка не найдена' : 'нет VK, есть сайт или нет названия' };
    }

    const searchText = new URL(url).searchParams.get('text') || '';
    if (organization.name.trim().toLocaleLowerCase('ru') === searchText.trim().toLocaleLowerCase('ru')) {
      return { saved: false, reason: 'заголовок совпадает с поисковым запросом' };
    }

    const state = await chrome.storage.local.get({ leads: [] });
    const leads = Array.isArray(state.leads) ? state.leads : [];
    if (leads.some((lead) => lead.vkUrl === organization.vkUrl)) {
      return { saved: false, reason: 'VK-ссылка уже есть в базе' };
    }

    leads.unshift({
      name: organization.name,
      vkUrl: organization.vkUrl,
      visited: false,
      vkChecked: false,
      vkDescription: ''
    });
    await chrome.storage.local.set({ leads });
    return { saved: true, name: organization.name, vkUrl: organization.vkUrl };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => null);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'PARSE_ORG_CARD' && typeof message.url === 'string') {
    inspectOrganizationInBackgroundTab(message.url)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Parser background] Ошибка фоновой проверки организации:', error);
        sendResponse({ saved: false, error: error.message });
      });
    return true;
  }

  if (message?.action === 'CLOSE_VK_CHECKER_TAB' && sender.tab?.id) {
    chrome.tabs.remove(sender.tab.id);
  }
});