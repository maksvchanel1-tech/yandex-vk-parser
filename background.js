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

const VK_WATCHDOG_TIMEOUT_MS = 10000;
const VK_TAB_URL_PATTERNS = ['https://vk.com/*', 'https://vk.ru/*'];
let vkWatchdogTimerId = null;
let vkWatchdogTabId = null;

function isVkUrl(url) {
  return /^https:\/\/vk\.(?:com|ru)(?:\/|$)/i.test(String(url || ''));
}

function normalizeVkUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch (error) {
    return String(url || '').replace(/\/+$/, '').toLowerCase();
  }
}

function isSameVkUrl(firstUrl, secondUrl) {
  if (!firstUrl || !secondUrl) return false;
  return normalizeVkUrl(firstUrl) === normalizeVkUrl(secondUrl);
}

function stopVkWatchdog() {
  if (vkWatchdogTimerId !== null) {
    clearTimeout(vkWatchdogTimerId);
    vkWatchdogTimerId = null;
  }
}

function scheduleVkWatchdog() {
  stopVkWatchdog();
  vkWatchdogTimerId = setTimeout(() => {
    vkWatchdogTimerId = null;
    runVkWatchdog()
      .catch((error) => {
        console.error('[VK Watchdog] Ошибка предохранителя очереди ВК:', error);
      })
      .finally(() => {
        refreshVkWatchdog().catch((error) => {
          console.error('[VK Watchdog] Ошибка перезапуска предохранителя:', error);
        });
      });
  }, VK_WATCHDOG_TIMEOUT_MS);
}

async function refreshVkWatchdog() {
  const state = await chrome.storage.local.get({ vkChecking: false });
  if (state.vkChecking === true) {
    scheduleVkWatchdog();
  } else {
    stopVkWatchdog();
  }
}

function rememberVkCheckerTab(tabId) {
  if (!tabId || vkWatchdogTabId === tabId) return;
  vkWatchdogTabId = tabId;
  chrome.storage.local.set({ vkCheckTabId: tabId }).catch(() => null);
}

async function getVkCheckerTab() {
  if (!vkWatchdogTabId) {
    const state = await chrome.storage.local.get({ vkCheckTabId: null });
    if (state.vkCheckTabId) vkWatchdogTabId = state.vkCheckTabId;
  }

  if (vkWatchdogTabId) {
    try {
      const tab = await chrome.tabs.get(vkWatchdogTabId);
      if (tab) return tab;
    } catch (error) {
      vkWatchdogTabId = null;
    }
  }

  const vkTabs = await chrome.tabs.query({ url: VK_TAB_URL_PATTERNS });
  if (vkTabs.length === 0) return null;
  const tab = vkTabs.find((item) => item.active) || vkTabs[vkTabs.length - 1];
  rememberVkCheckerTab(tab.id);
  return tab;
}

function leadsChangeIsProgress(change) {
  const oldLeads = Array.isArray(change.oldValue) ? change.oldValue : [];
  const newLeads = Array.isArray(change.newValue) ? change.newValue : [];
  const newUncheckedUrls = new Set(newLeads
    .filter((lead) => lead.vkChecked !== true)
    .map((lead) => lead.vkUrl));
  const newCheckedUrls = new Set(newLeads
    .filter((lead) => lead.vkChecked === true)
    .map((lead) => lead.vkUrl));
  return oldLeads.some((lead) => lead.vkChecked !== true
    && (newCheckedUrls.has(lead.vkUrl) || !newUncheckedUrls.has(lead.vkUrl)));
}

async function runVkWatchdog() {
  const state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0, vkCheckTotal: 0 });
  if (state.vkChecking !== true) {
    stopVkWatchdog();
    return;
  }

  const tab = await getVkCheckerTab();
  const tabUrl = tab?.url || '';
  const leads = Array.isArray(state.leads) ? state.leads : [];

  const tabShowsCheckedLead = Boolean(tabUrl)
    && leads.some((lead) => lead.vkChecked === true && isSameVkUrl(lead.vkUrl, tabUrl));
  let leadToMark = leads.find((lead) => lead.vkChecked !== true && isSameVkUrl(lead.vkUrl, tabUrl));
  if (!leadToMark && !tabShowsCheckedLead) {
    leadToMark = leads.find((lead) => lead.vkChecked !== true);
  }

  if (leadToMark) {
    console.warn('[VK Watchdog] Проверка ВК не продвинулась за 10 секунд, помечаю группу как проверенную:', leadToMark.name || leadToMark.vkUrl);
    leadToMark.vkChecked = true;
    await chrome.storage.local.set({ leads });
  }

  let nextLead = leads.find((lead) => lead.vkChecked !== true);
  while (nextLead && !nextLead.vkUrl) {
    nextLead.vkChecked = true;
    await chrome.storage.local.set({ leads });
    nextLead = leads.find((lead) => lead.vkChecked !== true);
  }

  if (!nextLead) {
    await chrome.storage.local.set({ vkChecking: false, vkCheckProgress: state.vkCheckTotal || state.vkCheckProgress || 0 });
    stopVkWatchdog();
    if (tab?.id) await chrome.tabs.remove(tab.id).catch(() => null);
    return;
  }

  const nextProgress = Math.min((state.vkCheckProgress || 1) + 1, state.vkCheckTotal || leads.length);
  await chrome.storage.local.set({ vkCheckProgress: nextProgress });

  if (tab?.id) {
    await chrome.tabs.update(tab.id, { url: nextLead.vkUrl, active: true }).catch(() => null);
  } else {
    const createdTab = await chrome.tabs.create({ url: nextLead.vkUrl, active: true }).catch(() => null);
    if (createdTab?.id) rememberVkCheckerTab(createdTab.id);
  }
  scheduleVkWatchdog();
}

async function handleVkTabActivity(tabId, changeInfo, tab) {
  const state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
  if (state.vkChecking !== true) return;

  const url = changeInfo.url || tab?.url || '';
  if (!isVkUrl(url)) return;

  const leads = Array.isArray(state.leads) ? state.leads : [];
  const isQueueTab = leads.some((lead) => isSameVkUrl(lead.vkUrl, url));
  if (!isQueueTab && vkWatchdogTabId !== tabId) return;

  rememberVkCheckerTab(tabId);
  scheduleVkWatchdog();
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  const isProgress = Boolean(changes.vkChecking)
    || (Boolean(changes.vkCheckProgress) && changes.vkCheckProgress.newValue !== changes.vkCheckProgress.oldValue)
    || (Boolean(changes.leads) && leadsChangeIsProgress(changes.leads));
  if (!isProgress) return;
  refreshVkWatchdog().catch((error) => {
    console.error('[VK Watchdog] Ошибка обновления таймера:', error);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete' && changeInfo.status !== 'loading') return;
  handleVkTabActivity(tabId, changeInfo, tab).catch((error) => {
    console.error('[VK Watchdog] Ошибка обработки обновления вкладки:', error);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (vkWatchdogTabId !== tabId) return;
  vkWatchdogTabId = null;
  stopVkWatchdog();
  chrome.storage.local.get({ vkChecking: false }, (state) => {
    const updates = { vkCheckTabId: null };
    if (state.vkChecking === true) updates.vkChecking = false;
    chrome.storage.local.set(updates).catch(() => null);
  });
});

refreshVkWatchdog().catch((error) => {
  console.error('[VK Watchdog] Ошибка запуска предохранителя:', error);
});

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

  if (message?.action === 'VK_CHECKER_ACTIVE' && sender.tab?.id) {
    rememberVkCheckerTab(sender.tab.id);
    scheduleVkWatchdog();
  }
});