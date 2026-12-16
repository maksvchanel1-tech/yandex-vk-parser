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
    'viber.com',
    'max.ru',
    'web.max.ru',
    'gosuslugi.ru',
    'knd.gov.ru',
    'bk.ru',
    'inbox.ru',
    'list.ru',
    'gmail.com',
    'ya.ru'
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

  function extractCommunityDescription(maxLength = 200) {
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

    return cleanedLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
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

  function normalizePhoneToTenDigits(rawValue) {
    const digits = String(rawValue || '').replace(/\D+/g, '');
    if (digits.length < 10) return '';
    return digits.slice(-10);
  }

  function extractPhonesFromText(text) {
    const phones = new Set();
    const pattern = /(?<!\d)(?:\+?7|8)?[\s(.-]*\d{3}[\s).-]*\d{3}[\s.-]*\d{2}[\s.-]*\d{2}(?!\d)/g;
    const matches = String(text || '').match(pattern) || [];
    matches.forEach((match) => {
      const phone = normalizePhoneToTenDigits(match);
      if (phone.length === 10) phones.add(phone);
    });
    return Array.from(phones);
  }

  function findTextByLabel(roots, labelPattern) {
    for (const root of roots) {
      const elements = Array.from(root.querySelectorAll('*'));
      for (const element of elements) {
        const text = (element.innerText || '').trim();
        if (!text || text.length > 300) continue;
        if (!labelPattern.test(text)) continue;
        const container = element.parentElement;
        const containerText = container ? (container.innerText || '').trim() : '';
        if (containerText && containerText.length <= 400) return containerText;
        return text;
      }
    }
    return '';
  }

  function extractCommunityPhone(roots) {
    const labeledText = findTextByLabel(roots, /^телефон/i);
    const labeledPhones = extractPhonesFromText(labeledText);
    if (labeledPhones.length > 0) return labeledPhones[0];
    const sourceText = roots.map((root) => root.innerText || '').join('\n');
    return extractPhonesFromText(sourceText)[0] || '';
  }

  function extractCommunityAddress(roots) {
    const labeledText = findTextByLabel(roots, /^адрес/i);
    if (!labeledText) return '';
    const value = labeledText
      .replace(/^[\s\S]*?адрес\w*\s*:?\s*/i, '')
      .split(/\n(?=\s*(?:телефон|сайт|время|график|e-mail|email|контакты|ссылки|о себе)\b)/i)[0]
      .replace(/\s+/g, ' ')
      .trim();
    return value.slice(0, 200);
  }

  function extractCommunityName() {
    const selectors = [
      '[class*="CommunityHeader"] h1',
      'h1[class*="CommunityHeader"]',
      'h1[class*="community_header"]',
      'h1.page_name',
      '.page_name',
      '#page_info_wrap h1',
      'h1'
    ];
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!element) continue;
      const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 200);
    }
    const title = (document.title || '')
      .replace(/\s*[|—–-]\s*вконтакте.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    return title.slice(0, 200);
  }

  function extractAwayTarget(parsedUrl) {
    let target = parsedUrl.searchParams.get('to') || '';
    if (!target) return '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const decoded = decodeURIComponent(target);
        if (decoded === target) break;
        target = decoded;
      } catch (error) {
        break;
      }
    }
    return target;
  }

  function normalizeCandidateUrl(rawValue) {
    let value = String(rawValue || '').trim();
    if (!value) return '';
    value = value.replace(/[.,;:!?)\]»"']+$/, '');
    if (value.startsWith('//')) value = `https:${value}`;
    else if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      if (/\/away\.php$/i.test(parsed.pathname)) return '';
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      if (!/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/i.test(host)) return '';
      const path = parsed.pathname.replace(/\/+$/, '');
      return `${parsed.protocol}//${host}${path}${parsed.search}`;
    } catch (error) {
      return '';
    }
  }

  function collectCandidateLinks(roots, descriptionText) {
    const candidates = [];
    const addCandidate = (rawUrl) => {
      if (candidates.length >= 3) return;
      const normalized = normalizeCandidateUrl(rawUrl);
      if (!normalized || candidates.includes(normalized)) return;
      candidates.push(normalized);
    };

    const anchors = [...new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('a[href]'))))]
      .filter((link) => !link.closest(wallSelector));
    for (const link of anchors) {
      if (candidates.length >= 3) break;
      try {
        const parsed = new URL(link.href, window.location.href);
        if (/\/away\.php$/i.test(parsed.pathname)) {
          addCandidate(extractAwayTarget(parsed));
          continue;
        }
        const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
        if (host === 'vk.com' || host === 'vk.ru' || host.endsWith('.vk.com') || host.endsWith('.vk.ru')) continue;
        if (/\/(?:album|photo|video|wall|topic|board|market|app|im)(?:\/|$)/i.test(parsed.pathname)) continue;
        addCandidate(parsed.href);
      } catch (error) {
        continue;
      }
    }

    const textPattern = /(?:https?:\/\/|www\.)[^\s<>"'«»()]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:ru|рф|com|net|org|shop|store|online|site|pro|su|io|me|ws|info|biz|kz|by|ua)(?:\/[^\s<>"'«»()]*)?/gi;
    const textMatches = String(descriptionText || '').match(textPattern) || [];
    for (const match of textMatches) {
      if (candidates.length >= 3) break;
      addCandidate(match);
    }

    return candidates;
  }

  function verifyWebsites(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          console.warn('[VK Checker] Ошибка запроса проверки сайтов:', chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(response || null);
      });
    });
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
      currentLead.vkChecked = true;
      currentLead.siteStatus = result.siteStatus || 'no_website';
      currentLead.detectedSiteUrl = result.detectedSiteUrl || '';
      currentLead.vkDescription = result.vkDescription || '';
      currentLead.contactUrl = result.contactUrl || null;
      console.log('[VK Checker] Решение: компания остаётся в базе, статус сайта:', currentLead.siteStatus, currentLead.detectedSiteUrl || 'ссылка не найдена', '|', currentLead.name);
      await chrome.storage.local.set({ leads });
    }

    state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0, vkCheckTotal: 0 });
    if (state.vkChecking !== true) return;
    leads = Array.isArray(state.leads) ? state.leads : [];
    let nextLead = leads.find((item) => item.vkChecked !== true);

    // Группы без ссылки ВК не могут быть проверены: помечаем их проверенными, чтобы очередь не зависала.
    while (nextLead && !nextLead.vkUrl) {
      nextLead.vkChecked = true;
      if (!nextLead.siteStatus) nextLead.siteStatus = 'uncertain';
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
      siteStatus: 'no_website',
      detectedSiteUrl: ''
    };

    try {
      const detailsModal = await expandCommunityInfo();
      const infoRoots = [...new Set([...getCommunityInfoRoots(), ...(detailsModal ? [detailsModal] : [])])];
      result.vkDescription = extractCommunityDescription();
      result.contactUrl = extractCommunityContact(lead.vkUrl, detailsModal);

      const vkName = extractCommunityName();
      const vkPhone = extractCommunityPhone(infoRoots);
      const vkAddress = extractCommunityAddress(infoRoots);
      const candidates = collectCandidateLinks(infoRoots, extractCommunityDescription(4000));
      console.log('[VK Checker] Данные сообщества для сверки:', { vkName, vkPhone, vkAddress, vkDescription: result.vkDescription });
      console.log('[VK Checker] Ссылки-кандидаты (до 3):', candidates);

      const leadState = await chrome.storage.local.get({ leads: [] });
      const currentLeads = Array.isArray(leadState.leads) ? leadState.leads : [];
      const leadIndex = currentLeads.findIndex((item) => item.vkUrl === lead.vkUrl);

      notifyCheckerActive();
      const heartbeatId = setInterval(notifyCheckerActive, 4000);
      let verification = null;
      try {
        verification = await verifyWebsites({
          action: 'VERIFY_WEBSITES',
          leadIndex: leadIndex >= 0 ? leadIndex : 0,
          vkData: {
            vkName,
            vkPhone,
            vkAddress,
            vkDescription: result.vkDescription,
            vkUrl: lead.vkUrl,
            vkContactUrl: result.contactUrl || ''
          },
          candidates
        });
      } finally {
        clearInterval(heartbeatId);
      }

      if (verification && typeof verification.siteStatus === 'string') {
        result.siteStatus = verification.siteStatus;
        result.detectedSiteUrl = verification.detectedSiteUrl || '';
      } else {
        result.siteStatus = candidates.length > 0 ? 'uncertain' : 'no_website';
      }
      console.log('[VK Checker] Итог проверки сайта:', result.siteStatus, result.detectedSiteUrl);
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