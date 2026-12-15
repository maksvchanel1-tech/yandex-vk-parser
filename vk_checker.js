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

  async function expandCommunityInfo() {
    const existingModal = getVisibleInfoModals().find((element) =>
      /подробная информация/i.test(element.innerText || element.textContent || '')
    );
    if (existingModal) {
      console.log('[VK Checker] Уже открыто окно «Подробная информация»');
      return;
    }

    const roots = getCommunityInfoRoots();
    const detailsButton = roots.flatMap((root) => Array.from(root.querySelectorAll('button, a, [role="button"]')))
      .find((element) => isVisible(element) && /^(ещё|еще|подробнее|подробная информация)(\b|…|\.\.\.)?$/i.test(element.textContent.trim()));

    if (!detailsButton) {
      console.log('[VK Checker] Кнопка «Ещё» в правом блоке не найдена');
      return;
    }
    console.log('[VK Checker] Нажимаю кнопку «Ещё» / подробной информации');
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
    const decodedHref = decodeRepeatedly(rawHref);
    const isAwayLink = /away\.php\?[^#]*\bto=/i.test(decodedHref);
    const hasWebUrl = /https?:\/\//i.test(decodedHref);
    if (!isAwayLink && !hasWebUrl) return null;

    const candidates = getUrlCandidates(decodedHref);
    console.log('[VK Checker] Кандидат ссылки:', { href: rawHref, decoded: decodedHref, targets: candidates });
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