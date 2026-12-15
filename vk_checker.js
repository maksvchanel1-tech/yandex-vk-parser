(() => {
  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const excludedDomains = [
    'vk.com',
    'vk.ru',
    't.me',
    'wa.me',
    'whatsapp',
    'ok.ru',
    'yandex',
    'youtube',
    'instagram',
    'avito'
  ];

  function getCommunityInfoRoots() {
    const selectors = [
      '#page_info_wrap',
      '#group_info',
      '.page_info_wrap',
      '.group_info',
      '.group_info_row',
      '.community_info',
      '[data-testid*="community-info"]',
      '[data-testid*="group-info"]',
      '[class*="GroupInfo"]',
      '[class*="groupInfo"]',
      '[class*="group_info"]',
      '[class*="page_info"]',
      '[class*="CommunityInfo"]',
      '[class*="communityInfo"]'
    ];
    const roots = new Set();
    selectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => roots.add(element));
    });
    return Array.from(roots).filter((element) => !element.closest('#wall, [id*="wall"], [class*="wall"]'));
  }

  function getVisibleInfoModals() {
    return Array.from(document.querySelectorAll('[role="dialog"], .vkuiModalRoot, [class*="ModalRoot"]'))
      .filter((element) => element.getClientRects().length > 0
        && /подроб|информац|описан|контакт|сайт/i.test(element.innerText || element.textContent || '')
        && !element.closest('#wall, [id*="wall"], [class*="wall"]'));
  }

  function isVisible(element) {
    return Boolean(element && element.getClientRects().length > 0);
  }

  async function expandCommunityInfo() {
    const roots = [...getCommunityInfoRoots(), ...getVisibleInfoModals()];
    const detailsButton = roots.flatMap((root) => Array.from(root.querySelectorAll('button, a, [role="button"]')))
      .find((element) => isVisible(element) && /^(подробнее|подробная информация|ещё|еще)(\b|…|\.\.\.)/i.test(element.textContent.trim()));

    if (!detailsButton) return;
    console.log('[VK Checker] Раскрываю подробную информацию сообщества');
    detailsButton.click();
    await pause(800);
  }

  function getExternalTarget(link) {
    const rawHref = link.getAttribute('href') || link.href || '';
    let target = rawHref;

    try {
      const parsed = new URL(rawHref, window.location.href);
      if (/away\.php$/i.test(parsed.pathname)) {
        target = parsed.searchParams.get('to') || rawHref;
        try {
          target = decodeURIComponent(target);
        } catch (error) {
          // Оставляем исходное значение, если параметр уже декодирован некорректно.
        }
      } else {
        target = parsed.href;
      }
    } catch (error) {
      // Далее проверим текст URL регулярным выражением.
    }

    const match = target.match(/https?:\/\/[^\s"'<>]+/i);
    const candidate = (match ? match[0] : target).replace(/[),.;]+$/, '');
    try {
      const hostname = new URL(candidate).hostname.toLowerCase();
      const excluded = excludedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
      return excluded ? null : candidate;
    } catch (error) {
      return null;
    }
  }

  function findExternalWebsite() {
    const roots = [...getCommunityInfoRoots(), ...getVisibleInfoModals()];
    const seenRoots = new Set(roots);
    for (const root of seenRoots) {
      for (const link of root.querySelectorAll('a[href]')) {
        const externalTarget = getExternalTarget(link);
        if (externalTarget) return externalTarget;
      }

      const text = root.innerText || root.textContent || '';
      const urls = text.match(/https?:\/\/[^\s"'<>]+/gi) || [];
      for (const url of urls) {
        const fakeLink = { href: url, getAttribute: () => url };
        const externalTarget = getExternalTarget(fakeLink);
        if (externalTarget) return externalTarget;
      }
    }
    return null;
  }

  function sendCloseRequest() {
    chrome.runtime.sendMessage({ action: 'CLOSE_VK_CHECKER_TAB' }, () => {
      void chrome.runtime.lastError;
    });
  }

  async function processQueue() {
    const initialState = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (initialState.vkChecking !== true) return;

    await pause(2000);
    let state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (state.vkChecking !== true) return;

    let leads = Array.isArray(state.leads) ? state.leads : [];
    const lead = leads.find((item) => item.vkChecked !== true);
    if (!lead) {
      await chrome.storage.local.set({ vkChecking: false });
      sendCloseRequest();
      return;
    }

    await expandCommunityInfo();
    const externalWebsite = findExternalWebsite();
    console.log('[VK Checker] Внешний сайт в информации сообщества:', externalWebsite || 'не найден');

    state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (state.vkChecking !== true) return;
    leads = Array.isArray(state.leads) ? state.leads : [];

    const currentLead = leads.find((item) => item.vkUrl === lead.vkUrl && item.vkChecked !== true);
    if (currentLead) {
      if (externalWebsite) {
        leads = leads.filter((item) => item.vkUrl !== currentLead.vkUrl);
        console.log('[VK Checker] Компания удалена из базы, так как у неё уже есть сайт:', currentLead.name);
      } else {
        currentLead.vkChecked = true;
        console.log('[VK Checker] Компания отмечена как проверенная:', currentLead.name);
      }
      await chrome.storage.local.set({ leads });
    }

    state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0 });
    if (state.vkChecking !== true) return;
    leads = Array.isArray(state.leads) ? state.leads : [];
    const nextLead = leads.find((item) => item.vkChecked !== true);

    if (!nextLead) {
      await chrome.storage.local.set({ vkChecking: false, vkCheckProgress: state.vkCheckTotal || state.vkCheckProgress || 0 });
      sendCloseRequest();
      return;
    }

    const nextProgress = Math.min((state.vkCheckProgress || 1) + 1, state.vkCheckTotal || leads.length);
    await chrome.storage.local.set({ vkCheckProgress: nextProgress });
    await pause(1500);
    window.location.href = nextLead.vkUrl;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => processQueue().catch((error) => {
      console.error('[VK Checker] Ошибка проверки сообщества:', error);
    }), { once: true });
  } else {
    processQueue().catch((error) => {
      console.error('[VK Checker] Ошибка проверки сообщества:', error);
    });
  }
})();