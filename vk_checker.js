(() => {
  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const excludedDomains = [
    'vk.com',
    'vk.ru',
    'vk.cc',
    'vk.me',
    't.me',
    'telegram.me',
    'wa.me',
    'whatsapp.com',
    'ok.ru',
    'youtube.com',
    'youtu.be',
    'instagram.com',
    'avito.ru',
    'yandex.ru',
    '2gis.ru',
    'google.com',
    'mail.ru',
    'vk.team',
    'vk.company',
    'rustore.ru',
    'dzen.ru',
    'viber.com'
  ];
  const wallSelector = '#wall, [id*="wall"], [class*="wall"]';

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

    const moreButtons = Array.from(document.querySelectorAll('button, a, [role="button"], div'))
      .filter((element) => isVisible(element)
        && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test((element.innerText || '').trim()));
    moreButtons.forEach((button) => {
      let container = button.parentElement;
      for (let level = 0; container && level < 5; level += 1, container = container.parentElement) {
        if (container.closest(wallSelector)) break;
        const text = container.innerText || '';
        if (text.length > 5000) break;
        if (level >= 1 && text.trim().length > 40) {
          roots.add(container);
          break;
        }
      }
    });

    return Array.from(roots).filter((element) => isVisible(element)
      && !element.closest(wallSelector));
  }

  function getVisibleInfoModals() {
    return Array.from(document.querySelectorAll(
      '[role="dialog"], .vkuiModalPage, .popup_box_container'
    ))
      .filter((element) => element.getClientRects().length > 0
        && !element.closest(wallSelector));
  }

  function isVisible(element) {
    return Boolean(element && element.getClientRects().length > 0);
  }

  function isTopHeaderMoreButton(element) {
    const hasDownChevron = Array.from(element.querySelectorAll('svg')).some((svg) => {
      const iconLabel = `${svg.getAttribute('aria-label') || ''} ${svg.getAttribute('class') || ''}`;
      const pathData = Array.from(svg.querySelectorAll('path, polyline, polygon'))
        .map((shape) => shape.getAttribute('d') || shape.getAttribute('points') || '')
        .join(' ');
      return /chevron|arrow.?down|down.?arrow|иконка.?вниз|стрелк.?вниз/i.test(iconLabel)
        || /(?:M\s*\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?\s*[Ll]\s*[-\d.]+[\s,]+[-\d.]+\s*[-\d.]+[\s,]+[-\d.]+)/i.test(pathData);
    });
    let ancestor = element.parentElement;
    for (let level = 0; ancestor && level < 3; level += 1, ancestor = ancestor.parentElement) {
      const text = (ancestor.innerText || '').toLowerCase();
      if (text.length <= 300 && text.includes('подписаться')) return true;
    }
    return hasDownChevron && element.getClientRects().length > 0;
  }

  async function expandCommunityInfo() {
    await pause(1500);

    const findDetailsModal = () => getVisibleInfoModals().find((element) =>
      /подробная информация/i.test(element.innerText || '')
    );

    const roots = getCommunityInfoRoots();
    const detailsButtons = [...new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('button, a, [role="button"]'))))]
      .filter((element) => isVisible(element)
        && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test((element.innerText || '').trim())
        && !isTopHeaderMoreButton(element));
    const detailsButton = detailsButtons[detailsButtons.length - 1];

    if (!findDetailsModal()) {
      if (!detailsButton) {
        console.log('[VK Checker] Нижняя кнопка «Ещё» в блоке информации не найдена');
      } else {
        console.log('[VK Checker] Нажимаю нижнюю кнопку «Ещё» в блоке информации', detailsButton);
        detailsButton.click();
      }
    }

    await pause(700);
    const startedAt = Date.now();
    while (!findDetailsModal() && Date.now() - startedAt < 6000) {
      await pause(250);
    }

    const modal = findDetailsModal();
    if (modal) {
      console.log('[VK Checker] Окно «Подробная информация» открыто');
      return modal;
    }

    console.warn('[VK Checker] Окно «Подробная информация» не открылось');
    return null;
  }

  function findExternalWebsite() {
    const openModals = getVisibleInfoModals();
    const roots = openModals.length > 0 ? openModals : getCommunityInfoRoots();
    const links = [...new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('a[href*="away.php?to="]'))))]
      .filter((link) => !link.closest(wallSelector));

    for (const link of links) {
      let target = '';
      try {
        target = new URL(link.href).searchParams.get('to') || '';
        if (!target) continue;
        try { target = decodeURIComponent(target); } catch (error) {}
        try { target = decodeURIComponent(target); } catch (error) {}
      } catch (error) {
        console.warn('[VK Checker] Не удалось разобрать ссылку away.php:', link.href, error);
        continue;
      }

      if (!target) continue;
      const lowerTarget = target.toLowerCase();
      if (lowerTarget.includes('t.me/') || lowerTarget.includes('telegram.me/')) {
        console.log('[VK Checker] Telegram-ссылка пропущена, сайт не найден:', target);
        continue;
      }

      try {
        const host = new URL(target).hostname.toLowerCase();
        const isExcluded = excludedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
        console.log('[VK Checker] Проверяю целевую ссылку:', { target, host, isExcluded });
        if (!isExcluded) return target;
      } catch (error) {
        console.warn('[VK Checker] Целевая ссылка не является корректным URL:', target);
      }
    }

    console.log('[VK Checker] В разрешённых блоках не найдено внешних away.php ссылок');
    return null;
  }

  function extractCommunityDescription() {
    const roots = [...new Set([...getCommunityInfoRoots(), ...getVisibleInfoModals()])];
    const sourceText = roots
      .map((root) => root.innerText || '')
      .join('\n');
    const cleanedLines = sourceText
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line
        && !/^(?:телефон|адрес|сайт|подробнее|подробная информация|ещё|еще)\s*:?$/i.test(line)
        && !/^\+?[\d\s().-]{7,}$/.test(line))
      .filter(Boolean);

    return cleanedLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function extractCommunityContact(vkUrl, modal) {
    if (!modal || !isVisible(modal)) {
      console.log('[VK Checker] Поиск контакта пропущен: модальное окно не открыто');
      return null;
    }

    const elements = Array.from(modal.querySelectorAll('*'));
    const contactHeadingCandidates = elements.filter((element) => isVisible(element)
      && /^контакты(?:\s+\d+)?(?:\s|$)/i.test((element.innerText || '').trim()));
    const contactHeading = contactHeadingCandidates
      .sort((first, second) => (first.innerText || '').trim().length - (second.innerText || '').trim().length)[0];

    if (!contactHeading) {
      console.log('[VK Checker] Заголовок «Контакты» в окне подробной информации не найден');
      return null;
    }

    const contactHeadingIndex = elements.indexOf(contactHeading);
    const historyHeadingIndex = elements.findIndex((element, index) => index > contactHeadingIndex
      && isVisible(element)
      && /^история сообщества(?:\s|$)/i.test((element.innerText || '').trim()));
    const sectionEndIndex = historyHeadingIndex === -1 ? elements.length : historyHeadingIndex;
    const sectionElements = elements.slice(contactHeadingIndex + 1, sectionEndIndex);
    const links = sectionElements.flatMap((element) => element.matches('a[href]') ? [element] : []);
    const groupUrl = new URL(vkUrl, window.location.href);
    const forbiddenPath = /\/(?:album|photo|video|wall|topic|board|market|club|public|event|app|away\.php|write|audios|docs)(?:\/|$)/i;

    for (const link of links) {
      if (!isVisible(link)) continue;

      try {
        const profileUrl = new URL(link.href, window.location.href);
        const host = profileUrl.hostname.toLowerCase();
        if (!/(?:^|\.)vk\.(?:com|ru)$/.test(host)) continue;
        if (profileUrl.href.replace(/\/$/, '') === groupUrl.href.replace(/\/$/, '')) continue;
        if (forbiddenPath.test(profileUrl.pathname)) continue;

        const contactUrl = profileUrl.href;
        console.log('[VK Checker] Сохранен контакт:', contactUrl);
        return contactUrl;
      } catch (error) {
        console.warn('[VK Checker] Не удалось разобрать ссылку контакта:', link.href, error);
      }
    }

    console.log('[VK Checker] В секции «Контакты» не найден профиль человека');
    return null;
  }

  function urlMatchesTarget(currentUrl, targetUrl) {
    try {
      const current = new URL(currentUrl);
      const target = new URL(targetUrl);
      return current.origin === target.origin
        && (current.pathname === target.pathname || current.pathname.startsWith('/im'));
    } catch (error) {
      return false;
    }
  }

  async function processPendingAutofill() {
    const state = await chrome.storage.local.get({ pendingAutofill: null });
    const pending = state.pendingAutofill;
    if (!pending || !pending.url || !pending.text || Date.now() - pending.timestamp > 30000) {
      if (pending) await chrome.storage.local.remove('pendingAutofill');
      return;
    }

    const isDialog = Boolean(document.querySelector('[role="dialog"], .im-page, .im-chat-input--text, .im_editable'));
    if (!urlMatchesTarget(window.location.href, pending.url) && !isDialog) return;

    // Поле ввода ищем только внутри открытого окна личного диалога/мессенджера,
    // чтобы не вставить текст в комментарий под постом на стене.
    const findDialogInput = () => {
      const dialogRoots = Array.from(document.querySelectorAll('[role="dialog"], .MailBox, .vkuiModalPage, .im-chat-input'))
        .filter((root) => isVisible(root) && !root.closest(wallSelector));
      for (const root of dialogRoots) {
        const candidates = root.matches('div[role="textbox"], textarea, [contenteditable="true"]')
          ? [root]
          : Array.from(root.querySelectorAll('div[role="textbox"], textarea, [contenteditable="true"]'));
        const input = candidates.find((element) => isVisible(element) && !element.closest(wallSelector));
        if (input) return input;
      }
      return null;
    };

    console.log('[VK Checker] Подготовка сообщения в личном диалоге');
    await pause(1200);

    let msgBtn = null;
    try {
      msgBtn = document.querySelector('button[aria-label="Написать сообщение"], a[aria-label="Написать сообщение"], button:has(.vkuiIcon--message_outline_20)');
    } catch (error) {
      msgBtn = document.querySelector('button[aria-label="Написать сообщение"], a[aria-label="Написать сообщение"]');
    }
    if (msgBtn) {
      console.log('[VK Checker] Нажимаю кнопку «Написать сообщение»', msgBtn);
      msgBtn.click();
      await pause(1000);
    } else {
      console.warn('[VK Checker] Кнопка «Написать сообщение» не найдена');
    }

    const input = findDialogInput();
    if (!input) {
      console.warn('[VK Checker] Поле ввода личного диалога не найдено, текст остаётся в буфере обмена, вставка отменена');
      await chrome.storage.local.remove('pendingAutofill');
      return;
    }

    input.focus();
    document.execCommand('insertText', false, pending.text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await chrome.storage.local.remove('pendingAutofill');
    console.log('[VK Checker] Текст вставлен в поле личного сообщения, отправка не выполнялась');
  }

  function sendCloseRequest() {
    chrome.runtime.sendMessage({ action: 'CLOSE_VK_CHECKER_TAB' }, () => {
      void chrome.runtime.lastError;
    });
  }

  function notifyCheckerActive() {
    chrome.runtime.sendMessage({ action: 'VK_CHECKER_ACTIVE', url: window.location.href }, () => {
      void chrome.runtime.lastError;
    });
  }

  async function completeQueueStep(lead, result) {
    let state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0, vkCheckTotal: 0 });
    if (state.vkChecking !== true) return;

    let leads = Array.isArray(state.leads) ? state.leads : [];
    const currentLead = leads.find((item) => item.vkUrl === lead.vkUrl && item.vkChecked !== true);
    if (currentLead) {
      if (result.externalWebsite) {
        console.warn('[VK Checker] УДАЛЯЮ группу, так как найден сайт:', result.externalWebsite);
        leads = leads.filter((item) => item.vkUrl !== currentLead.vkUrl);
        console.log('[VK Checker] Решение: удалил компанию, найден внешний сайт', { name: currentLead.name, website: result.externalWebsite });
      } else {
        currentLead.vkChecked = true;
        currentLead.vkDescription = result.vkDescription || '';
        currentLead.contactUrl = result.contactUrl || null;
        console.log('[VK Checker] Решение: оставил компанию, сайт в описании и контактах не найден', currentLead.name);
      }
      await chrome.storage.local.set({ leads });
    }

    state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0, vkCheckTotal: 0 });
    if (state.vkChecking !== true) return;
    leads = Array.isArray(state.leads) ? state.leads : [];
    let nextLead = leads.find((item) => item.vkChecked !== true);

    // Группы без ссылки ВК не могут быть проверены: помечаем их проверенными, чтобы очередь не зависала.
    while (nextLead && !nextLead.vkUrl) {
      nextLead.vkChecked = true;
      await chrome.storage.local.set({ leads });
      nextLead = leads.find((item) => item.vkChecked !== true);
    }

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

  async function processQueue() {
    const initialState = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (initialState.vkChecking !== true) return;

    let state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (state.vkChecking !== true) return;

    let leads = Array.isArray(state.leads) ? state.leads : [];
    const lead = leads.find((item) => item.vkChecked !== true);
    if (!lead) {
      await chrome.storage.local.set({ vkChecking: false });
      sendCloseRequest();
      return;
    }

    notifyCheckerActive();

    const result = {
      vkDescription: '',
      contactUrl: null,
      externalWebsite: null
    };

    try {
      const detailsModal = await expandCommunityInfo();
      result.vkDescription = extractCommunityDescription();
      result.contactUrl = extractCommunityContact(lead.vkUrl, detailsModal);
      console.log('[VK Checker] Описание сообщества (до 200 символов):', result.vkDescription);
      result.externalWebsite = findExternalWebsite();
      console.log('[VK Checker] Итог проверки сайта:', result.externalWebsite ? `сайт найден: ${result.externalWebsite}` : 'сайт не найден');
    } catch (error) {
      console.error('[VK Checker] Ошибка проверки страницы сообщества, группа будет помечена как проверенная:', error);
    } finally {
      try {
        await completeQueueStep(lead, result);
      } catch (error) {
        console.error('[VK Checker] Ошибка завершения шага очереди ВК:', error);
      }
    }
  }

  async function onPageReady() {
    processPendingAutofill().catch((error) => {
      console.error('[VK Checker] Ошибка автозаполнения сообщения:', error);
    });
    processQueue().catch((error) => {
      console.error('[VK Checker] Ошибка проверки сообщества:', error);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onPageReady, { once: true });
  } else {
    onPageReady();
  }
})();