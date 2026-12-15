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
    const existingModal = getVisibleInfoModals().find((element) =>
      /подробная информация/i.test(element.innerText || '')
    );
    if (existingModal) {
      console.log('[VK Checker] Уже открыто окно «Подробная информация»');
      return;
    }

    const roots = getCommunityInfoRoots();
    const detailsButtons = [...new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('button, a, [role="button"]'))))]
      .filter((element) => isVisible(element)
        && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test((element.innerText || '').trim())
        && !isTopHeaderMoreButton(element));
    const detailsButton = detailsButtons[detailsButtons.length - 1];

    if (!detailsButton) {
      console.log('[VK Checker] Нижняя кнопка «Ещё» в блоке информации не найдена');
      return;
    }
    console.log('[VK Checker] Нажимаю нижнюю кнопку «Ещё» в блоке информации', detailsButton);
    detailsButton.click();
    await pause(1000);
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

  function extractCommunityContact(vkUrl) {
    const roots = [...new Set([...getVisibleInfoModals(), ...getCommunityInfoRoots()])];
    const contactHeadings = roots.flatMap((root) => Array.from(root.querySelectorAll('div, span, h2, h3, strong')))
      .filter((element) => isVisible(element) && /^контакты(?:\s+\d+)?(?:\s|$)/i.test((element.innerText || '').trim()));

    for (const heading of contactHeadings) {
      let section = heading.parentElement;
      for (let level = 0; section && level < 5; level += 1, section = section.parentElement) {
        if (section.closest(wallSelector)) break;
        const profileLink = Array.from(section.querySelectorAll('a[href]')).find((link) => {
          if (!isVisible(link)) return false;
          try {
            const target = new URL(link.href, window.location.href);
            const group = new URL(vkUrl, window.location.href);
            if (target.origin !== group.origin || target.href.replace(/\/$/, '') === group.href.replace(/\/$/, '')) return false;
            return !/(?:club|public|event|app|wall|photo|video|away\.php|write)/i.test(target.pathname + target.search);
          } catch (error) {
            return false;
          }
        });

        if (profileLink) {
          const contactUrl = new URL(profileLink.href, window.location.href).href;
          console.log('[VK Checker] Контакт из секции «Контакты» найден:', contactUrl);
          return contactUrl;
        }

        if (level >= 2 && /^контакты(?:\s+\d+)?(?:\s|$)/i.test((section.innerText || '').trim())) break;
      }
    }

    console.log('[VK Checker] Секция «Контакты» не содержит подходящей ссылки на профиль');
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

    console.log('[VK Checker] Подготовка сообщения в диалоге');
    await pause(1500);

    const writeButton = Array.from(document.querySelectorAll('button, a, [role="button"], span'))
      .find((element) => isVisible(element)
        && /^(написать сообщение|написать)$/i.test((element.innerText || '').trim()));
    if (writeButton && !document.querySelector('div[role="textbox"], textarea, .im-chat-input--text, .im_editable')) {
      writeButton.click();
      await pause(1000);
    }

    const input = document.querySelector('div[role="textbox"]')
      || document.querySelector('textarea')
      || document.querySelector('.im-chat-input--text')
      || document.querySelector('.im_editable');
    if (!input) {
      console.warn('[VK Checker] Поле ввода сообщения не найдено, оставляю pendingAutofill для повторной попытки');
      return;
    }

    input.focus();
    document.execCommand('insertText', false, pending.text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await chrome.storage.local.remove('pendingAutofill');
    console.log('[VK Checker] Текст вставлен в поле сообщения, отправка не выполнялась');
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
    const vkDescription = extractCommunityDescription();
    const contactUrl = extractCommunityContact(lead.vkUrl);
    console.log('[VK Checker] Описание сообщества (до 200 символов):', vkDescription);
    const externalWebsite = findExternalWebsite();
    console.log('[VK Checker] Итог проверки сайта:', externalWebsite ? `сайт найден: ${externalWebsite}` : 'сайт не найден');

    state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
    if (state.vkChecking !== true) return;
    leads = Array.isArray(state.leads) ? state.leads : [];

    const currentLead = leads.find((item) => item.vkUrl === lead.vkUrl && item.vkChecked !== true);
    if (currentLead) {
      if (externalWebsite) {
        console.warn('[VK Checker] УДАЛЯЮ группу, так как найден сайт:', externalWebsite);
        leads = leads.filter((item) => item.vkUrl !== currentLead.vkUrl);
        console.log('[VK Checker] Решение: удалил компанию, найден внешний сайт', { name: currentLead.name, website: externalWebsite });
      } else {
        currentLead.vkChecked = true;
        currentLead.vkDescription = vkDescription;
        currentLead.contactUrl = contactUrl;
        console.log('[VK Checker] Решение: оставил компанию, сайт в описании и контактах не найден', currentLead.name);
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