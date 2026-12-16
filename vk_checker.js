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
  const scoring = typeof globalThis.VkLeadScoring === 'object' && globalThis.VkLeadScoring !== null
    ? globalThis.VkLeadScoring
    : null;
  if (!scoring) {
    console.warn('[VK Checker] Модуль scoring.js не загружен: Lead Score и CRM-история работать не будут');
  }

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

  // ===== Метрики сообщества: подписчики, рейтинг, активность, контактность =====
  // Никаких временных вкладок: всё берём со страницы сообщества и из окна «Подробная информация».

  function normalizeSpaces(rawText) {
    return String(rawText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function toFiniteNumber(rawValue) {
    if (rawValue === null || rawValue === undefined || rawValue === '') return null;
    const value = Number(rawValue);
    return Number.isFinite(value) ? value : null;
  }

  // Превращает "1 234" / "12,3K" / "2,5 тыс." в число. Возвращает null, если числа нет.
  function parseHumanCount(rawText) {
    if (rawText === null || rawText === undefined) return null;
    const text = normalizeSpaces(rawText).toLowerCase();
    if (!text) return null;

    const magnitudeMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(тыс\.?|млн|k|m)(?![a-zа-я])/);
    if (magnitudeMatch) {
      const base = Number(magnitudeMatch[1].replace(',', '.'));
      if (!Number.isFinite(base)) return null;
      const unit = magnitudeMatch[2];
      const multiplier = unit.startsWith('т') || unit === 'k' ? 1000 : 1000000;
      return Math.round(base * multiplier);
    }

    const digitsMatch = text.match(/\d[\d\s]*/);
    if (!digitsMatch) return null;
    const digits = digitsMatch[0].replace(/\s+/g, '');
    if (!digits) return null;
    const value = Number(digits);
    return Number.isFinite(value) ? value : null;
  }

  function getMetricsRoots() {
    const extraSelectors = [
      '[class*="CommunityHeader"]',
      '[class*="community_header"]',
      '[class*="CommunityHead"]',
      '[class*="group_header"]',
      '#page_header',
      '.page_header',
      '[data-testid*="community-header"]'
    ];
    const roots = new Set([...getCommunityInfoRoots(), ...getVisibleInfoModals()]);
    extraSelectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => {
        if (isVisible(element)) roots.add(element);
      });
    });
    return Array.from(roots).filter((element) => isVisible(element));
  }

  function extractMembersCount(roots) {
    const membersPattern = /(\d[\d\s\u00a0]*(?:[.,]\d+)?(?:\s*(?:тыс\.?|[kKmM]))?)\s*(?:подписчик|участник)/i;
    const rootsToScan = [...new Set([...roots, ...getVisibleInfoModals()])];

    const tryParse = (rawText) => {
      const text = normalizeSpaces(rawText);
      if (!text) return null;
      const match = text.match(membersPattern);
      if (!match) return null;
      const value = parseHumanCount(match[1]);
      return value === null || value < 0 ? null : value;
    };

    for (const root of rootsToScan) {
      const peopleLinks = Array.from(root.querySelectorAll('a[href*="section]=people"], a[href*="section=people"]'));
      for (const link of peopleLinks) {
        const fromLink = tryParse(link.innerText || link.textContent || '');
        if (fromLink !== null) return fromLink;
        const parent = link.parentElement;
        if (parent) {
          const parentText = normalizeSpaces(parent.innerText || '');
          if (parentText.length <= 120) {
            const fromParent = tryParse(parentText);
            if (fromParent !== null) return fromParent;
          }
        }
      }
    }

    const markerSelectors = '[class*="member" i], [class*="Member"], [data-testid*="member"], [class*="subscriber" i], [class*="follower" i]';
    for (const root of rootsToScan) {
      const markedElements = Array.from(root.querySelectorAll(markerSelectors));
      for (const element of markedElements) {
        const text = normalizeSpaces(element.textContent || '');
        if (!text || text.length > 80) continue;
        const value = tryParse(text);
        if (value !== null) return value;
      }
    }

    for (const root of rootsToScan) {
      const rootText = root.textContent || '';
      if (!rootText || rootText.length > 20000) continue;
      const match = rootText.match(membersPattern);
      if (!match) continue;
      const value = parseHumanCount(match[1]);
      if (value !== null) return value;
    }

    return null;
  }

  function getAudienceSegment(membersCount) {
    const count = toFiniteNumber(membersCount);
    if (count === null || count < 0) return null;
    if (scoring && typeof scoring.getAudienceSegment === 'function') return scoring.getAudienceSegment(count);
    if (count < 500) return 'XS';
    if (count < 2000) return 'S';
    if (count < 10000) return 'M';
    if (count < 50000) return 'L';
    return 'XL';
  }

  // Рейтинг сообщества ищется по семантике (ссылка /reviews-*, aria-label, title="Отзывы"),
  // а не по динамическим классам вроде vkit-dNPk4k.
  function extractRatingValue(rawText) {
    const text = normalizeSpaces(rawText).replace(/,/g, '.');
    if (!text) return null;
    const decimalMatch = text.match(/(\d\.\d{1,2})/);
    if (decimalMatch) {
      const value = Number(decimalMatch[1]);
      if (Number.isFinite(value) && value >= 1 && value <= 5) return value;
    }
    const nearMatch = text.match(/(?:рейтинг|оценк|зв[её]зд|балл)\D{0,15}([1-5])(?![.,\d])/i);
    if (nearMatch) {
      const value = Number(nearMatch[1]);
      if (Number.isFinite(value) && value >= 1 && value <= 5) return value;
    }
    return null;
  }

  function extractReviewsCount(rawText) {
    const text = normalizeSpaces(rawText);
    if (!text) return null;
    const wordBeforeMatch = text.match(/(\d[\d\s]*)\s*отзыв/i);
    if (wordBeforeMatch) return parseHumanCount(wordBeforeMatch[1]);
    const wordAfterMatch = text.match(/отзыв\w*\D{0,10}(\d+)(?!\s*[.,]\d)/i);
    if (wordAfterMatch) return parseHumanCount(wordAfterMatch[1]);
    const parenMatch = text.match(/\((\d[\d\s]*)\)/);
    if (parenMatch) return parseHumanCount(parenMatch[1]);
    return null;
  }

  function extractRatingAndReviews() {
    const result = { rating: null, reviewsCount: null, communityId: null, reviewsUrl: null };

    // 1) Ссылка вида /reviews-<id>: даёт communityId, reviewsUrl и часто число отзывов в тексте.
    const reviewsLinks = Array.from(document.querySelectorAll('a[href*="/reviews-"]'));
    for (const link of reviewsLinks) {
      const href = link.getAttribute('href') || '';
      const idMatch = href.match(/reviews-(\d+)/);
      if (idMatch && !result.communityId) result.communityId = idMatch[1];
      if (!result.reviewsUrl) {
        try {
          result.reviewsUrl = new URL(link.href || href, window.location.href).href;
        } catch (error) {
          result.reviewsUrl = href || null;
        }
      }

      const labelText = normalizeSpaces(`${link.getAttribute('aria-label') || ''} ${link.getAttribute('title') || ''} ${link.innerText || ''}`);
      if (!labelText) continue;
      if (result.rating === null) {
        const ratingValue = extractRatingValue(labelText);
        if (ratingValue !== null) result.rating = ratingValue;
      }
      if (result.reviewsCount === null) {
        const reviewsValue = extractReviewsCount(labelText);
        if (reviewsValue !== null) result.reviewsCount = reviewsValue;
      }
    }

    // 2) aria-label с рейтингом (например, "Рейтинг 5,0").
    if (result.rating === null) {
      const ratingElements = Array.from(document.querySelectorAll('[aria-label*="Рейтинг" i], [aria-label*="рейтинг" i]'));
      for (const element of ratingElements) {
        const label = normalizeSpaces(`${element.getAttribute('aria-label') || ''} ${element.getAttribute('title') || ''}`);
        const ratingValue = extractRatingValue(label);
        if (ratingValue !== null) {
          result.rating = ratingValue;
          if (result.reviewsCount === null) {
            const reviewsValue = extractReviewsCount(label);
            if (reviewsValue !== null) result.reviewsCount = reviewsValue;
          }
          break;
        }
      }
    }

    // 3) Блок [title="Отзывы"] или текст рядом со звёздами.
    if (result.rating === null || result.reviewsCount === null) {
      const reviewBlocks = Array.from(document.querySelectorAll('[title="Отзывы"], [aria-label="Отзывы"], [title*="Отзыв"]'));
      for (const block of reviewBlocks) {
        const texts = [
          normalizeSpaces(block.getAttribute('title') || ''),
          normalizeSpaces(block.getAttribute('aria-label') || ''),
          normalizeSpaces(block.innerText || ''),
          normalizeSpaces(block.parentElement ? (block.parentElement.innerText || '') : '')
        ].filter((text) => text && text.length <= 160);

        for (const text of texts) {
          if (result.rating === null) {
            const ratingValue = extractRatingValue(text);
            if (ratingValue !== null) result.rating = ratingValue;
          }
          if (result.reviewsCount === null) {
            const reviewsValue = extractReviewsCount(text);
            if (reviewsValue !== null) result.reviewsCount = reviewsValue;
          }
        }
        if (result.rating !== null && result.reviewsCount !== null) break;
      }
    }

    return result;
  }

  // ===== Активность стены: лайки/комментарии/репосты и свежесть постов =====

  function getWallPostElements() {
    const selector = [
      '[data-post-id]',
      '.wall_post',
      '[id^="post-"]',
      '[class*="WallPost"]',
      '[class*="wall_post"]',
      '[class*="PostContent"]'
    ].join(', ');
    const nodes = Array.from(document.querySelectorAll(selector))
      .filter((element) => isVisible(element));
    const unique = nodes.filter((element) => !nodes.some((other) => other !== element && other.contains(element)));
    unique.sort((first, second) => {
      if (first === second) return 0;
      // eslint-disable-next-line no-bitwise
      return first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return unique;
  }

  function findPostMetric(post, labelPattern, classSelectors) {
    const labelledElements = Array.from(post.querySelectorAll('[aria-label], [title]'));
    for (const element of labelledElements) {
      const label = `${element.getAttribute('aria-label') || ''} ${element.getAttribute('title') || ''}`;
      if (!labelPattern.test(label)) continue;
      const text = normalizeSpaces(element.innerText || element.textContent || '');
      if (text && text.length <= 24) {
        const value = parseHumanCount(text);
        if (value !== null) return value;
      }
      return 0;
    }

    for (const selector of classSelectors) {
      let element = null;
      try {
        element = post.querySelector(selector);
      } catch (error) {
        element = null;
      }
      if (!element) continue;
      const text = normalizeSpaces(element.innerText || element.textContent || '');
      if (!text || text.length > 24) continue;
      const value = parseHumanCount(text);
      if (value !== null) return value;
      return 0;
    }

    return null;
  }

  const POST_LIKE_CLASS_SELECTORS = [
    '[class*="like" i] [class*="count" i]',
    '[class*="Like"] [class*="Count"]',
    '.like_count',
    '[data-testid*="like"]'
  ];
  const POST_COMMENT_CLASS_SELECTORS = [
    '[class*="comment" i] [class*="count" i]',
    '[class*="replies"] [class*="count" i]',
    '[class*="Comment"] [class*="Count"]',
    '.replies'
  ];
  const POST_SHARE_CLASS_SELECTORS = [
    '[class*="share" i] [class*="count" i]',
    '[class*="Share"] [class*="Count"]',
    '.share_count'
  ];

  function extractActivityMetrics(membersCount) {
    const posts = getWallPostElements().slice(0, 15);
    const erValues = [];
    let analyzedPosts = 0;
    let lastPostDaysAgo = null;

    posts.forEach((post) => {
      const ageDays = extractPostAgeDays(post);
      if (ageDays !== null) {
        lastPostDaysAgo = lastPostDaysAgo === null ? ageDays : Math.min(lastPostDaysAgo, ageDays);
      }

      const likes = findPostMetric(post, /нравится|like/i, POST_LIKE_CLASS_SELECTORS);
      const comments = findPostMetric(post, /коммент|comment/i, POST_COMMENT_CLASS_SELECTORS);
      const shares = findPostMetric(post, /поделиться|репост|share/i, POST_SHARE_CLASS_SELECTORS);
      if (likes === null && comments === null && shares === null) return;

      analyzedPosts += 1;
      const reactions = (likes || 0) + (comments || 0) + (shares || 0);
      const members = toFiniteNumber(membersCount);
      if (members !== null && members > 0) {
        erValues.push((reactions / members) * 100);
      }
    });

    let medianER = null;
    if (erValues.length > 0) {
      const sorted = [...erValues].sort((first, second) => first - second);
      const middle = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
      medianER = Math.round(median * 100) / 100;
    }

    return {
      postsCount: posts.length,
      analyzedPosts,
      lastPostDaysAgo,
      medianER
    };
  }

  const RU_MONTHS = {
    янв: 0, фев: 1, мар: 2, апр: 3, май: 4, мая: 4, июн: 5, июл: 6, авг: 7, сен: 8, окт: 9, ноя: 10, дек: 11
  };

  function buildDaysAgo(day, month, year) {
    if (!Number.isFinite(day) || !Number.isFinite(month) || !Number.isFinite(year)) return null;
    const date = new Date(year, month, day);
    if (Number.isNaN(date.getTime())) return null;
    const diffDays = Math.floor((Date.now() - date.getTime()) / 86400000);
    if (diffDays >= 0) return diffDays;
    // Дата без года могла оказаться «в будущем» — считаем её датой прошлого года.
    const previousYearDate = new Date(year - 1, month, day);
    const previousDiff = Math.floor((Date.now() - previousYearDate.getTime()) / 86400000);
    return previousDiff >= 0 ? previousDiff : null;
  }

  function parseAbsolutePostDate(text) {
    const numericMatch = text.match(/(\d{1,2})[.\-/](\d{1,2})(?:[.\-/](\d{2,4}))?/);
    if (numericMatch) {
      const day = Number(numericMatch[1]);
      const month = Number(numericMatch[2]) - 1;
      let year = numericMatch[3] ? Number(numericMatch[3]) : new Date().getFullYear();
      if (year < 100) year += 2000;
      return buildDaysAgo(day, month, year);
    }

    const wordsMatch = text.match(/(\d{1,2})\s+([а-яё]{3,})\.?(?:\s+(\d{4}))?/i);
    if (wordsMatch) {
      const day = Number(wordsMatch[1]);
      const monthKey = wordsMatch[2].toLowerCase().slice(0, 3);
      const month = RU_MONTHS[monthKey];
      if (month === undefined) return null;
      const year = wordsMatch[3] ? Number(wordsMatch[3]) : new Date().getFullYear();
      return buildDaysAgo(day, month, year);
    }

    return null;
  }

  function parsePostDateText(rawText) {
    const text = normalizeSpaces(rawText).toLowerCase();
    if (!text || text.length > 40) return null;

    if (/^(только что|сейчас|пару секунд назад)/.test(text)) return 0;
    if (/сегодня/.test(text)) return 0;
    if (/вчера/.test(text)) return 1;

    const minutesMatch = text.match(/(\d+)\s*мин/);
    if (minutesMatch) return 0;
    const hoursMatch = text.match(/(\d+)\s*час/);
    if (hoursMatch) return Math.floor(Number(hoursMatch[1]) / 24);
    const daysMatch = text.match(/(\d+)\s*(?:день|дня|дней)/);
    if (daysMatch) return Number(daysMatch[1]);
    const weeksMatch = text.match(/(\d+)\s*недел/);
    if (weeksMatch) return Number(weeksMatch[1]) * 7;
    const monthsMatch = text.match(/(\d+)\s*(?:месяц|мес)/);
    if (monthsMatch) return Number(monthsMatch[1]) * 30;

    return parseAbsolutePostDate(text);
  }

  function extractPostAgeDays(post) {
    const datedElement = post.querySelector('time[datetime], [datetime]');
    if (datedElement) {
      const rawDate = datedElement.getAttribute('datetime');
      const timestamp = Date.parse(rawDate);
      if (Number.isFinite(timestamp)) {
        return Math.max(0, Math.floor((Date.now() - timestamp) / 86400000));
      }
    }

    const dateSelectors = [
      '[class*="PostDate"]',
      '[class*="post_date"]',
      '[class*="Date"]',
      '.rel_date',
      'a[href*="/wall"]'
    ];

    for (const selector of dateSelectors) {
      const elements = Array.from(post.querySelectorAll(selector));
      for (const element of elements) {
        const text = normalizeSpaces(element.innerText || element.textContent || '');
        if (!text || text.length > 40) continue;
        const ageDays = parsePostDateText(text);
        if (ageDays !== null) return ageDays;
      }
    }

    return null;
  }

  function detectGroupMessages() {
    const selectors = [
      'button[aria-label="Написать сообщение"]',
      'a[aria-label="Написать сообщение"]',
      'button[aria-label*="Написать сообщение"]',
      'a[aria-label*="Написать сообщение"]',
      '[data-testid*="write-message"]'
    ];
    for (const selector of selectors) {
      const found = Array.from(document.querySelectorAll(selector)).find((element) => isVisible(element));
      if (found) return true;
    }

    const buttons = Array.from(document.querySelectorAll('button, a')).filter((element) => isVisible(element)
      && !element.closest(wallSelector)
      && /^(?:написать сообщение|написать в сообщество|сообщение|написать)$/i.test(normalizeSpaces(element.innerText || '')));
    return buttons.length > 0;
  }

  function detectProductsBlock(roots) {
    const linkSelectors = [
      'a[href*="/market"]',
      'a[href*="/services"]',
      '[data-testid*="market"]',
      '[class*="Market"] a[href]'
    ];
    for (const selector of linkSelectors) {
      const found = Array.from(document.querySelectorAll(selector))
        .find((element) => isVisible(element) && !element.closest(wallSelector));
      if (found) return true;
    }

    for (const root of roots) {
      const text = root.innerText || '';
      if (/(?:^|\n)\s*(?:товары|услуги)\s*(?:\d+)?\s*(?:\n|$)/i.test(text)) return true;
    }
    return false;
  }

  // Переносит собранные метрики в объект лида. Отсутствующие значения — строго null (никогда 0).
  function applyMetricsToLead(lead, result) {
    const metrics = result && result.metrics ? result.metrics : null;
    if (!metrics) {
      // Парсинг метрик не выполнялся (сбой на странице): не затираем ранее собранные данные,
      // но гарантируем null вместо undefined, чтобы старые карточки не считались «нулевыми».
      if (lead.membersCount === undefined) lead.membersCount = null;
      if (lead.audienceSegment === undefined) lead.audienceSegment = null;
      if (lead.rating === undefined) lead.rating = null;
      if (lead.reviewsCount === undefined) lead.reviewsCount = null;
      if (lead.communityId === undefined) lead.communityId = null;
      if (lead.reviewsUrl === undefined) lead.reviewsUrl = null;
      if (!lead.activityMetrics || typeof lead.activityMetrics !== 'object') {
        lead.activityMetrics = { postsCount: 0, analyzedPosts: 0, lastPostDaysAgo: null, medianER: null };
      }
      if (!lead.contactability || typeof lead.contactability !== 'object') {
        lead.contactability = {
          vkPhone: lead.vkPhone || '',
          contactUrl: (result && result.contactUrl) || null,
          hasGroupMessages: false
        };
      }
      if (typeof lead.hasProductsBlock !== 'boolean') lead.hasProductsBlock = false;
      return lead;
    }

    const activity = metrics.activityMetrics || {};
    const contactability = metrics.contactability || {};

    lead.membersCount = toFiniteNumber(metrics.membersCount);
    lead.audienceSegment = metrics.audienceSegment || null;
    lead.rating = toFiniteNumber(metrics.rating);
    lead.reviewsCount = toFiniteNumber(metrics.reviewsCount);
    lead.communityId = metrics.communityId ? String(metrics.communityId) : null;
    lead.reviewsUrl = metrics.reviewsUrl || null;
    lead.activityMetrics = {
      postsCount: toFiniteNumber(activity.postsCount) === null ? 0 : toFiniteNumber(activity.postsCount),
      analyzedPosts: toFiniteNumber(activity.analyzedPosts) === null ? 0 : toFiniteNumber(activity.analyzedPosts),
      lastPostDaysAgo: toFiniteNumber(activity.lastPostDaysAgo),
      medianER: toFiniteNumber(activity.medianER)
    };
    lead.contactability = {
      vkPhone: contactability.vkPhone || '',
      contactUrl: contactability.contactUrl || (result && result.contactUrl) || null,
      hasGroupMessages: contactability.hasGroupMessages === true
    };
    lead.hasProductsBlock = metrics.hasProductsBlock === true;
    lead.vkPhone = metrics.vkPhone || '';
    lead.vkAddress = metrics.vkAddress || '';
    return lead;
  }

  // Считает Lead Score и обновляет CRM-историю (этап + снимок признаков).
  function applyScoringToLead(lead) {
    if (!scoring || typeof scoring.calculateLeadScore !== 'function') return;
    lead.leadScore = scoring.calculateLeadScore(lead);
    const crmHistory = scoring.normalizeCrmHistory(lead);
    if (crmHistory.stage === 'found') crmHistory.stage = 'checked';
    crmHistory.updatedAt = Date.now();
    crmHistory.featuresSnapshot = scoring.buildFeaturesSnapshot({ ...lead, leadScore: lead.leadScore });
    lead.crmHistory = crmHistory;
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
      applyMetricsToLead(currentLead, result);
      applyScoringToLead(currentLead);
      console.log('[VK Checker] Решение: компания остаётся в базе, статус сайта:', currentLead.siteStatus, currentLead.detectedSiteUrl || 'ссылка не найдена', '|', currentLead.name);
      console.log('[VK Checker] Метрики сообщества:', {
        membersCount: currentLead.membersCount,
        audienceSegment: currentLead.audienceSegment,
        rating: currentLead.rating,
        reviewsCount: currentLead.reviewsCount,
        activityMetrics: currentLead.activityMetrics,
        hasProductsBlock: currentLead.hasProductsBlock,
        contactability: currentLead.contactability,
        leadScore: currentLead.leadScore ? { score: currentLead.leadScore.score, tier: currentLead.leadScore.tier, confidence: currentLead.leadScore.confidence } : null,
        crmStage: currentLead.crmHistory ? currentLead.crmHistory.stage : null
      });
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
      detectedSiteUrl: '',
      metrics: null
    };

    try {
      const detailsModal = await expandCommunityInfo();
      const infoRoots = [...new Set([...getCommunityInfoRoots(), ...(detailsModal ? [detailsModal] : [])])];
      result.vkDescription = extractCommunityDescription();
      result.contactUrl = extractCommunityContact(lead.vkUrl, detailsModal);

      const vkName = extractCommunityName();
      const vkPhone = extractCommunityPhone(infoRoots);
      const vkAddress = extractCommunityAddress(infoRoots);

      // Метрики сообщества берём за один заход: правая панель, шапка и окно «Подробная информация».
      const metricsRoots = getMetricsRoots();
      const membersCount = extractMembersCount(infoRoots);
      const ratingInfo = extractRatingAndReviews();
      const activityMetrics = extractActivityMetrics(membersCount);
      const hasProductsBlock = detectProductsBlock(metricsRoots);
      const hasGroupMessages = detectGroupMessages();
      result.metrics = {
        membersCount,
        audienceSegment: getAudienceSegment(membersCount),
        rating: ratingInfo.rating,
        reviewsCount: ratingInfo.reviewsCount,
        communityId: ratingInfo.communityId,
        reviewsUrl: ratingInfo.reviewsUrl,
        activityMetrics,
        hasProductsBlock,
        vkPhone: vkPhone || '',
        vkAddress: vkAddress || '',
        contactability: {
          vkPhone: vkPhone || '',
          contactUrl: result.contactUrl || null,
          hasGroupMessages
        }
      };
      console.log('[VK Checker] Метрики сообщества:', {
        membersCount: result.metrics.membersCount,
        audienceSegment: result.metrics.audienceSegment,
        rating: result.metrics.rating,
        reviewsCount: result.metrics.reviewsCount,
        communityId: result.metrics.communityId,
        activityMetrics: result.metrics.activityMetrics,
        hasProductsBlock: result.metrics.hasProductsBlock,
        hasGroupMessages
      });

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