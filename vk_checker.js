(() => {
  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const excludedDomains = [
    'vk.com',
    'vk.ru',
    'vk.cc',
    't.me',
    'telegram.me',
    'wa.me',
    'whatsapp.com',
    'ok.ru',
    'yandex.ru',
    'youtube.com',
    'instagram.com',
    'avito.ru',
    '2gis.ru'
  ];
  const urlTextPattern = /^https?:\/\//i;
  const domainTextPattern = /^(?:www\.)?[a-z0-9-]+\.(?:ru|рф|com|net|org|site|online|store|shop|su|pro)(?:\/|$)/i;
  const wallSelector = '#wall, [id*="wall"], [class*="wall"]';
  const excludedTextPatterns = [
    /t\.me\//i,
    /vk\.com\//i,
    /vk\.ru\//i,
    /wa\.me\//i,
    /ok\.ru\//i,
    /instagram\.com\//i,
    /youtube\.com\//i,
    /avito\.ru\//i,
    /telegram\.me\//i,
    /whatsapp\.com\//i,
    /vk\.cc\//i,
    /2gis\.ru\//i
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

    const moreButtons = Array.from(document.querySelectorAll('button, a, [role="button"], div'))
      .filter((element) => isVisible(element)
        && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test((element.innerText || element.textContent || '').trim()));
    moreButtons.forEach((button) => {
      let container = button.parentElement;
      for (let level = 0; container && level < 5; level += 1, container = container.parentElement) {
        if (container.closest(wallSelector)) break;
        const text = container.innerText || container.textContent || '';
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
      '[role="dialog"], .popup_box_container, .vkuiModalPage, .vkuiPopoutWrapper, .vkuiModalRoot, [class*="ModalRoot"]'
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
      const text = (ancestor.innerText || ancestor.textContent || '').toLowerCase();
      if (text.length <= 300 && text.includes('подписаться')) return true;
    }
    return hasDownChevron && element.getClientRects().length > 0;
  }

  async function expandCommunityInfo() {
    const existingModal = getVisibleInfoModals().find((element) =>
      /подробная информация/i.test(element.innerText || element.textContent || '')
    );
    if (existingModal) {
      console.log('[VK Checker] Уже открыто окно «Подробная информация»');
      return;
    }

    const roots = getCommunityInfoRoots();
    const detailsButtons = [...new Set(roots.flatMap((root) => Array.from(root.querySelectorAll('button, a, [role="button"]'))))]
      .filter((element) => isVisible(element)
        && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test(element.textContent.trim())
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

  function decodeRepeatedly(value) {
    let decoded = value;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const next = decodeURIComponent(decoded.replace(/\+/g, '%20'));
        if (next === decoded) break;
        decoded = next;
      } catch (error) {
        break;
      }
    }
    return decoded;
  }

  function getUrlCandidates(value) {
    const decoded = decodeRepeatedly(value.trim());
    const candidates = [];
    const awayTarget = decoded.match(/away\.php\?[^\s#]*\bto=([^&#\s]+)/i);
    if (awayTarget) candidates.push(decodeRepeatedly(awayTarget[1]));
    const urlMatches = decoded.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    candidates.push(...urlMatches);

    const bareDomainMatches = decoded.match(/(?:^|[\s(])((?:www\.)?[a-z0-9-]+\.(?:ru|рф|com|net|org|site|online|store|shop|su|pro)(?:\/[^\s"'<>]*)?)/gi) || [];
    bareDomainMatches.forEach((match) => candidates.push(match.trim().replace(/^[\s(]+/, '')));
    return [...new Set(candidates.map((candidate) => candidate.replace(/[),.;]+$/, '')))];
  }

  function isExcludedTarget(candidate) {
    try {
      const hostname = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`).hostname.toLowerCase();
      return excludedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
    } catch (error) {
      return true;
    }
  }

  function getExternalTarget(link) {
    const rawHref = link.getAttribute('href') || link.href || '';
    if (!rawHref) return null;
    let candidates = [];
    let isAwayLink = false;

    try {
      const parsedHref = new URL(link.href || rawHref, window.location.href);
      isAwayLink = /away\.php$/i.test(parsedHref.pathname);
      if (isAwayLink) {
        const encodedTarget = parsedHref.searchParams.get('to');
        if (encodedTarget) {
          let decodedTarget = encodedTarget;
          try {
            decodedTarget = decodeURIComponent(encodedTarget);
          } catch (error) {
            decodedTarget = encodedTarget;
          }
          candidates = getUrlCandidates(decodedTarget);
        }
      } else if (/https?:\/\//i.test(parsedHref.href)) {
        candidates = getUrlCandidates(parsedHref.href);
      }
    } catch (error) {
      const decodedHref = decodeRepeatedly(rawHref);
      isAwayLink = /away\.php\?[^#]*\bto=/i.test(decodedHref);
      if (isAwayLink || /https?:\/\//i.test(decodedHref)) candidates = getUrlCandidates(decodedHref);
    }

    if (!isAwayLink && !/https?:\/\//i.test(rawHref)) return null;
    console.log('[VK Checker] Кандидат ссылки:', { href: rawHref, targets: candidates });
    const externalCandidate = candidates.find((candidate) => !isExcludedTarget(candidate));
    if (externalCandidate) {
      console.log('[VK Checker] Внешний сайт найден в ссылке:', externalCandidate);
      return externalCandidate;
    }
    return null;
  }

  function getVisibleTextCandidates(root) {
    const candidates = [];
    root.querySelectorAll('span, a, div').forEach((element) => {
      if (!isVisible(element) || element.closest(wallSelector)) return;
      const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length > 300) return;
      if (urlTextPattern.test(text) || domainTextPattern.test(text)) candidates.push({ element, text });
    });
    return candidates;
  }

  function findExternalWebsite() {
    const roots = [...new Set([...getCommunityInfoRoots(), ...getVisibleInfoModals()])];
    const candidateTexts = [];

    for (const root of roots) {
      for (const link of root.querySelectorAll('a[href]')) {
        if (link.closest(wallSelector)) continue;
        const externalTarget = getExternalTarget(link);
        if (externalTarget) return externalTarget;
      }

      for (const candidate of getVisibleTextCandidates(root)) {
        candidateTexts.push(candidate.text);
        if (excludedTextPatterns.some((pattern) => pattern.test(candidate.text))) {
          console.log('[VK Checker] Текстовая ссылка пропущена как соцсеть/мессенджер:', candidate.text);
          continue;
        }
        const targets = getUrlCandidates(candidate.text);
        console.log('[VK Checker] Кандидат текстового элемента:', candidate.text, '=>', targets);
        const externalTarget = targets.find((target) => !isExcludedTarget(target));
        if (externalTarget) {
          console.log('[VK Checker] Внешний сайт найден в тексте:', externalTarget);
          return externalTarget;
        }
      }
    }

    console.log('[VK Checker] Кандидаты видимого текста:', candidateTexts);
    return null;
  }

  function extractCommunityDescription() {
    const roots = [...new Set([...getCommunityInfoRoots(), ...getVisibleInfoModals()])];
    const sourceText = roots
      .map((root) => root.innerText || root.textContent || '')
      .join('\n');
    const cleanedLines = sourceText
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line
        && !/^https?:\/\//i.test(line)
        && !/^(?:телефон|адрес|сайт|подробнее|подробная информация|ещё|еще)\s*:?$/i.test(line)
        && !/^\+?[\d\s().-]{7,}$/.test(line))
      .map((line) => line.replace(/https?:\/\/\S+/gi, '').trim())
      .filter(Boolean);

    return cleanedLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function extractCommunityContact(vkUrl) {
    const roots = [...new Set([...getVisibleInfoModals(), ...getCommunityInfoRoots()])];
    const contactHeadings = roots.flatMap((root) => Array.from(root.querySelectorAll('div, span, h2, h3, strong')))
      .filter((element) => isVisible(element) && /^контакты(?:\s+\d+)?(?:\s|$)/i.test((element.innerText || element.textContent || '').trim()));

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
        && /^(написать сообщение|написать)$/i.test((element.innerText || element.textContent || '').trim()));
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