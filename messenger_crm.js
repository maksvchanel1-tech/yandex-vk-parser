(() => {
  if (window.__vkCrmMessengerLoaded) return;
  window.__vkCrmMessengerLoaded = true;

  // Контент-скрипт для VK Messenger (vk.com/im, vk.ru/im): обход папки диалогов,
  // загрузка полной истории, передача переписки в background для ИИ-анализа
  // и автоматический перенос отказавшихся клиентов в отдельную папку.

  const CLIENTS_KEY = 'crmClients';
  const SETTINGS_KEY = 'crmSettings';
  const SCAN_STATE_KEY = 'crmScanState';
  const DEFAULT_SOURCE_FOLDER = 'Фриланс';
  const DEFAULT_REJECTED_FOLDER = 'слилось пузо';
  const MAX_DIALOGS_PER_RUN = 400;
  const HISTORY_SCROLL_ITERATIONS = 5;
  const HISTORY_SCROLL_PAUSE_MS = 700;
  const AUTO_MOVE_MIN_CONFIDENCE = 0.85;

  let scanning = false;
  let stopRequested = false;
  // Диалоги, убранные из папки «Фриланс» на этапе 1 и ожидающие добавления в папку отказавшихся на этапе 2.
  let pendingMoveToRejected = [];
  // Защита от повторного/параллельного запуска массового переноса и переанализа.
  let transferInProgress = false;
  // Диалоги, уже архивированные в этом запуске (защита от повторного нажатия «Архивировать»).
  const archivedDialogPeerIds = new Set();

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isVisible(element) {
    if (!element) return false;
    if (element.getClientRects().length === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function textOf(element) {
    if (!element) return '';
    return String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function getStorage(keys) {
    return new Promise((resolve) => {
      chrome.storage.local.get(keys, (result) => {
        void chrome.runtime.lastError;
        resolve(result || {});
      });
    });
  }

  function setStorage(values) {
    return new Promise((resolve) => {
      chrome.storage.local.set(values, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  async function getSettings() {
    const state = await getStorage({ [SETTINGS_KEY]: null });
    const settings = state[SETTINGS_KEY] && typeof state[SETTINGS_KEY] === 'object' ? state[SETTINGS_KEY] : {};
    return {
      sourceFolder: String(settings.sourceFolder || DEFAULT_SOURCE_FOLDER).trim() || DEFAULT_SOURCE_FOLDER,
      rejectedFolder: String(settings.rejectedFolder || DEFAULT_REJECTED_FOLDER).trim() || DEFAULT_REJECTED_FOLDER,
      autoMoveRejected: settings.autoMoveRejected !== false
    };
  }

  async function getClients() {
    const state = await getStorage({ [CLIENTS_KEY]: [] });
    return Array.isArray(state[CLIENTS_KEY]) ? state[CLIENTS_KEY] : [];
  }

  async function saveClients(clients) {
    await setStorage({ [CLIENTS_KEY]: clients });
  }

  async function upsertClient(record) {
    const clients = await getClients();
    const index = clients.findIndex((item) => item && item.peerId === record.peerId);
    if (index >= 0) clients[index] = { ...clients[index], ...record };
    else clients.unshift(record);
    await saveClients(clients);
    return clients;
  }

  async function setScanState(patch) {
    const state = await getStorage({ [SCAN_STATE_KEY]: {} });
    const current = state[SCAN_STATE_KEY] && typeof state[SCAN_STATE_KEY] === 'object' ? state[SCAN_STATE_KEY] : {};
    await setStorage({ [SCAN_STATE_KEY]: { ...current, ...patch, updatedAt: Date.now() } });
  }
  // ===== 1. Папки и список диалогов =====

  function findFolderTab(folderName) {
    const target = String(folderName || '').trim().toLowerCase();
    if (!target) return null;
    const candidates = Array.from(document.querySelectorAll('[role="tab"], button, a, [role="menuitem"], [class*="Tabs"] [class*="item" i]'));
    for (const element of candidates) {
      if (!isVisible(element)) continue;
      const label = (element.getAttribute('aria-label') || '').trim().toLowerCase();
      const text = textOf(element).toLowerCase();
      if (!text && !label) continue;
      if (label === target || text === target) return element;
      // "Фриланс 12" — название папки со счётчиком непрочитанных
      if (text.startsWith(target) && /^[\s\d()•]+$/.test(text.slice(target.length))) return element;
    }
    return null;
  }

  async function openFolder(folderName) {
    const tab = findFolderTab(folderName);
    if (!tab) {
      console.warn('[CRM Messenger] Вкладка папки не найдена:', folderName);
      return false;
    }
    tab.click();
    await pause(1200);
    return true;
  }

  // Признак активного состояния вкладки/фильтра (устойчивые атрибуты, затем классы состояния).
  function isFolderTabElementActive(element) {
    if (!element || !element.isConnected) return false;
    const nodes = [element];
    const roleTab = element.closest ? element.closest('[role="tab"]') : null;
    if (roleTab && roleTab !== element) nodes.push(roleTab);
    if (element.parentElement) nodes.push(element.parentElement);
    for (const node of nodes) {
      if (node.getAttribute('aria-selected') === 'true') return true;
      if (node.getAttribute('aria-current') === 'true' || node.getAttribute('aria-current') === 'page') return true;
      if (node.getAttribute('aria-pressed') === 'true') return true;
      const state = String(node.getAttribute('data-state') || '').toLowerCase();
      if (state === 'active' || state === 'selected') return true;
      const className = String(node.className || '');
      if (/(?:^|[\s_-])(?:active|selected|current)(?:$|[\s_-])/i.test(className)) return true;
    }
    return false;
  }

  // Есть ли в разметке вкладка с явно помеченным активным состоянием.
  function hasActiveFolderTabMarkup() {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]')).filter(isVisible);
    return tabs.some((tab) => isFolderTabElementActive(tab));
  }

  // Ожидание фактического переключения на вкладку: проверяем активное состояние, а не только факт клика.
  async function waitForFolderTabActive(element, folderName) {
    const target = String(folderName || '').trim().toLowerCase();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const candidates = [];
      if (element && element.isConnected) candidates.push(element);
      if (target) {
        const tabByText = Array.from(document.querySelectorAll('[role="tab"]')).filter(isVisible)
          .find((tab) => {
            const label = (tab.getAttribute('aria-label') || '').trim().toLowerCase();
            const text = textOf(tab).toLowerCase();
            return label === target
              || text === target
              || (text.startsWith(target) && /^[\s\d()•]+$/.test(text.slice(target.length)));
          });
        if (tabByText) candidates.push(tabByText);
        const byFolder = findFolderTab(folderName);
        if (byFolder) candidates.push(byFolder);
      }
      if (candidates.some(isFolderTabElementActive)) return true;
      // Если активная вкладка в разметке VK не помечается вовсе — не блокируем работу расширения.
      if (attempt >= 3 && !hasActiveFolderTabMarkup()) return true;
      await pause(200);
    }
    return false;
  }

  // Точное переключение на вкладку папки (role="tab") через simulateRealClick + пауза 800 мс
  // с подтверждением, что вкладка реально стала активной (при необходимости — повторный клик).
  async function switchToFolderTab(folderName) {
    const target = String(folderName || '').trim();
    if (!target) return false;
    const lower = target.toLowerCase();
    const tabs = Array.from(document.querySelectorAll('[role="tab"]')).filter(isVisible);
    let tab = tabs.find((element) => (element.getAttribute('aria-label') || '').trim().toLowerCase() === lower)
      || tabs.find((element) => textOf(element).toLowerCase() === lower)
      || tabs.find((element) => {
        const text = textOf(element).toLowerCase();
        return text.startsWith(lower) && /^[\s\d()•]+$/.test(text.slice(lower.length));
      })
      || null;
    if (!tab) tab = findFolderTab(target);
    if (!tab) {
      console.warn('[CRM Messenger] Вкладка папки (role="tab") не найдена:', folderName);
      return false;
    }
    const clickTab = () => {
      try {
        simulateRealClick(tab);
        return true;
      } catch (error) {
        try {
          tab.click();
          return true;
        } catch (innerError) {
          return false;
        }
      }
    };
    if (!clickTab()) return false;
    await pause(800);
    if (await waitForFolderTabActive(tab, target)) return true;
    // Повторная попытка клика, если вкладка ещё не стала активной.
    tab = tab.isConnected ? tab : (findFolderTab(target) || tab);
    if (tab && tab.isConnected && clickTab()) {
      await pause(800);
      if (await waitForFolderTabActive(tab, target)) return true;
    }
    console.warn('[CRM Messenger] Не удалось подтвердить активность вкладки папки:', folderName);
    return false;
  }

  function findDialogsRoot() {
    const selectors = [
      '[class*="ConvoList"]',
      '[class*="ConversationList"]',
      '[data-testid*="conversation-list"]',
      '[class*="dialogs_list"]',
      '#im_dialogs',
      '.im-page--dialogs',
      '[class*="LeftColumn"]'
    ];
    for (const selector of selectors) {
      try {
        const found = Array.from(document.querySelectorAll(selector)).find(isVisible);
        if (found) return found;
      } catch (error) {
        // некорректный селектор — пропускаем
      }
    }
    const links = Array.from(document.querySelectorAll('a[href*="/im/convo/"]')).filter(isVisible);
    if (links.length === 0) return null;
    let root = links[0].parentElement;
    for (const link of links) {
      while (root && !root.contains(link)) root = root.parentElement;
    }
    return root || null;
  }

  function extractDialogName(element) {
    const nameSelectors = ['[class*="name" i]', '[data-testid*="name"]', 'h3', 'h4'];
    for (const selector of nameSelectors) {
      try {
        const node = element.querySelector(selector);
        const text = textOf(node);
        if (text && text.length <= 80) return text;
      } catch (error) {
        // пропускаем
      }
    }
    const lines = String(element.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
    return (lines[0] || '').slice(0, 80);
  }

  function parseDialogItem(element) {
    if (!element) return null;
    const link = element.matches('a[href*="/im/convo/"]')
      ? element
      : element.querySelector('a[href*="/im/convo/"]');
    const href = (link && (link.getAttribute('href') || link.href)) || '';
    let peerId = element.getAttribute('data-peer')
      || element.getAttribute('data-peer-id')
      || element.getAttribute('data-dialog-id')
      || element.getAttribute('data-id')
      || '';

    if (!peerId) {
      const idMatch = String(element.id || '').match(/(?:peer|dialog|convo)[_-]?(-?\d+)/i);
      if (idMatch) peerId = idMatch[1];
    }
    if (!peerId && href) {
      const hrefMatch = href.match(/\/im\/convo\/(-?\d+)/) || href.match(/[?&](?:sel|peer|id)=(-?\d+)/);
      if (hrefMatch) peerId = hrefMatch[1];
    }
    peerId = String(peerId || '').replace(/[^\d-]/g, '');
    if (!peerId) return null;

    let url = `https://vk.com/im/convo/${peerId}`;
    if (href) {
      try {
        url = new URL(href, location.origin).href;
      } catch (error) {
        url = `https://vk.com/im/convo/${peerId}`;
      }
    }

    return {
      peerId,
      name: extractDialogName(element) || `Диалог ${peerId}`,
      url,
      element,
      link: link || element
    };
  }

  function collectDialogItems() {
    const root = findDialogsRoot();
    if (!root) return [];
    const itemSelectors = [
      '[data-peer]',
      '[data-peer-id]',
      '[data-dialog-id]',
      'a[href*="/im/convo/"]',
      '[class*="ConvoItem"]',
      '[class*="ConversationItem"]',
      '[class*="dialog-item"]'
    ];
    const nodes = [];
    itemSelectors.forEach((selector) => {
      try {
        root.querySelectorAll(selector).forEach((node) => nodes.push(node));
      } catch (error) {
        // пропускаем
      }
    });
    const unique = Array.from(new Set(nodes)).filter(isVisible);
    const topLevel = unique.filter((element) => !unique.some((other) => other !== element && other.contains(element)));
    const items = [];
    const seen = new Set();
    topLevel.forEach((element) => {
      const item = parseDialogItem(element);
      if (!item || seen.has(item.peerId)) return;
      seen.add(item.peerId);
      items.push(item);
    });
    return items;
  }

  function isScrollable(element) {
    return Boolean(element) && element.scrollHeight > element.clientHeight + 20;
  }

  function findScrollable(element) {
    if (!element) return null;
    if (isScrollable(element)) return element;
    const nodes = Array.from(element.querySelectorAll('*'));
    for (const node of nodes) {
      if (isScrollable(node) && isVisible(node)) return node;
    }
    let parent = element.parentElement;
    for (let level = 0; parent && level < 6; level += 1, parent = parent.parentElement) {
      if (isScrollable(parent)) return parent;
    }
    return null;
  }

  function scrollDialogList() {
    const root = findDialogsRoot();
    if (!root) return false;
    const container = findScrollable(root);
    if (!container) return false;
    const before = container.scrollTop;
    const step = Math.max(container.clientHeight * 0.9, 200);
    container.scrollTop = Math.min(container.scrollHeight, before + step);
    return container.scrollTop !== before;
  }
  // ===== 2. Сообщения и полная история переписки =====

  function findHistoryContainer() {
    // Основной контейнер ленты сообщений VK Messenger.
    const flow = Array.from(document.querySelectorAll(HISTORY_FLOW_SELECTOR)).find(isVisible);
    if (flow) return flow;

    const selectors = [
      '[class*="History"]',
      '[data-testid*="history"]',
      '[class*="history"]',
      '[role="log"]',
      '#im_history',
      '.im-page--history'
    ];
    for (const selector of selectors) {
      try {
        const found = Array.from(document.querySelectorAll(selector))
          .find((element) => isVisible(element) && element.querySelectorAll('*').length > 3);
        if (found) return found;
      } catch (error) {
        // некорректный селектор — пропускаем
      }
    }
    // Фоллбэк: самый крупный прокручиваемый блок в правой части экрана.
    const scrollables = Array.from(document.querySelectorAll('div')).filter((element) => {
      if (!isVisible(element) || !isScrollable(element)) return false;
      const rect = element.getBoundingClientRect();
      return rect.left > window.innerWidth * 0.25 && rect.width > 200;
    });
    scrollables.sort((first, second) => (second.clientWidth * second.clientHeight) - (first.clientWidth * first.clientHeight));
    return scrollables[0] || null;
  }

  // ===== Разметка VK Messenger: .ConvoHistory__flow / .ConvoHistory__dateStack / section.ConvoStack =====

  const HISTORY_FLOW_SELECTOR = '.ConvoHistory__flow, div[role="list"][aria-label="Сообщения"]';
  const DATE_STACK_SELECTOR = '.ConvoHistory__dateStack';
  const DATE_SEPARATOR_SELECTOR = 'span.DateSeparator';
  const MESSAGE_STACK_SELECTOR = 'section.ConvoStack, [role="listitem"]';
  const MESSAGE_NODE_SELECTOR = '.ConvoMessageWithoutBubble, [data-testid="vkme_message_text"]';
  const MESSAGE_TEXT_SELECTOR = '[data-testid="vkme_message_text"]';
  const MESSAGE_TIME_SELECTOR = '.ConvoMessageInfoWithoutBubbles__date, [class*="__date"]';
  const MESSAGE_AUTHOR_SELECTOR = '.PeerTitle__title';

  function getTodayStart() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  // Сколько полных дней прошло от даты сообщения до сегодняшнего дня.
  function daysBetween(fromStart, date) {
    const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const days = Math.round((fromStart.getTime() - target.getTime()) / 86400000);
    return days < 0 ? 0 : days;
  }

  // "14 декабря" / "15 декабря 2025" / "сегодня" / "вчера" → { date, label, daysAgo }.
  function parseDateSeparator(element) {
    if (!element) return null;
    const label = String(element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/g, ' ').trim();
    if (!label) return null;
    const lower = label.toLowerCase();
    const todayStart = getTodayStart();

    if (/сегодня/.test(lower)) return { date: todayStart, label, daysAgo: 0 };
    if (/вчера/.test(lower)) return { date: new Date(todayStart.getTime() - 86400000), label, daysAgo: 1 };

    const wordsMatch = lower.match(/(\d{1,2})\s+([а-яё]{3,})\.?(?:\s+(\d{4}))?/);
    if (wordsMatch) {
      const month = RU_MONTHS[wordsMatch[2].slice(0, 3)];
      if (month !== undefined) {
        const now = new Date();
        let year = wordsMatch[3] ? Number(wordsMatch[3]) : now.getFullYear();
        // Если указанный месяц ещё не наступил в текущем году — значит, дата из прошлого года.
        if (!wordsMatch[3] && month > now.getMonth()) year -= 1;
        const date = new Date(year, month, Number(wordsMatch[1]));
        if (!Number.isNaN(date.getTime())) return { date, label, daysAgo: daysBetween(todayStart, date) };
      }
    }

    const numericMatch = lower.match(/(\d{1,2})[.\-/](\d{1,2})(?:[.\-/](\d{2,4}))?/);
    if (numericMatch) {
      let year = numericMatch[3] ? Number(numericMatch[3]) : new Date().getFullYear();
      if (year < 100) year += 2000;
      const month = Number(numericMatch[2]) - 1;
      if (!numericMatch[3] && month > new Date().getMonth()) year -= 1;
      const date = new Date(year, month, Number(numericMatch[1]));
      if (!Number.isNaN(date.getTime())) return { date, label, daysAgo: daysBetween(todayStart, date) };
    }

    return null;
  }

  function countMessageNodes(container) {
    if (!container) return 0;
    if (container.querySelector(DATE_STACK_SELECTOR)) {
      return container.querySelectorAll(MESSAGE_TEXT_SELECTOR).length;
    }
    return container.querySelectorAll(MESSAGE_NODE_SELECTOR).length;
  }

  // Текст берём строго из [data-testid="vkme_message_text"], <br> превращаем в пробел.
  function extractMessageText(node) {
    if (!node) return '';
    try {
      const clone = node.cloneNode(true);
      clone.querySelectorAll('br').forEach((br) => br.replaceWith(' '));
      return String(clone.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (error) {
      return textOf(node);
    }
  }

  function extractMessageTime(node) {
    if (!node || !node.querySelector) return '';
    const timeElement = node.querySelector(MESSAGE_TIME_SELECTOR);
    return timeElement ? textOf(timeElement) : '';
  }

  function normalizeName(value) {
    return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  }

  // outgoing: у родительского section.ConvoStack есть класс ConvoStack--out
  // ИЛИ автор .PeerTitle__title внутри блока не совпадает с именем собеседника.
  function isOutgoingMessage(node, stack, peerName) {
    const stackClass = String((stack && stack.getAttribute && stack.getAttribute('class')) || '');
    if (/ConvoStack--out/.test(stackClass)) return true;

    const scope = stack || node;
    const authorElement = scope && scope.querySelector ? scope.querySelector(MESSAGE_AUTHOR_SELECTOR) : null;
    const author = authorElement ? textOf(authorElement) : '';
    if (author && peerName) {
      return normalizeName(author) !== normalizeName(peerName);
    }
    return false;
  }

  function pushParsedMessage(node, stack, dateInfo, peerName, messages, seen) {
    if (!node) return;
    const isTextNode = Boolean(node.matches && node.matches(MESSAGE_TEXT_SELECTOR));
    const textElement = isTextNode
      ? node
      : (node.querySelector ? node.querySelector(MESSAGE_TEXT_SELECTOR) : null);
    if (!textElement) return;

    const text = extractMessageText(textElement);
    if (!text) return;

    const outgoing = isOutgoingMessage(node, stack, peerName);
    const timeLabel = extractMessageTime(node) || (isTextNode && stack ? extractMessageTime(stack) : '');
    const dateLabel = dateInfo ? dateInfo.label : '';
    const daysAgo = dateInfo && Number.isFinite(dateInfo.daysAgo) ? dateInfo.daysAgo : null;

    let timestamp = dateInfo && dateInfo.date ? dateInfo.date.getTime() : null;
    if (timestamp !== null && /^\d{1,2}:\d{2}$/.test(timeLabel)) {
      const parts = timeLabel.split(':').map(Number);
      const withTime = new Date(timestamp);
      withTime.setHours(parts[0], parts[1], 0, 0);
      timestamp = withTime.getTime();
    }

    const dedupeKey = `${outgoing ? 'o' : 'i'}|${dateLabel}|${timeLabel}|${text}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    messages.push({
      id: String(node.getAttribute('data-message-id') || node.id || ''),
      text,
      direction: outgoing ? 'outgoing' : 'incoming',
      outgoing,
      timeLabel,
      datetime: timestamp !== null ? new Date(timestamp).toISOString() : '',
      date: dateLabel,
      daysAgo
    });
  }

  // Идём в порядке DOM: каждому сообщению назначается ПОСЛЕДНИЙ (самый нижний) span.DateSeparator,
  // стоящий выше него, — дата определяется точно, даже если в истории несколько разделителей дат.
  function collectMessages(container, peerName) {
    const flow = container || findHistoryContainer();
    if (!flow) return [];
    const messages = [];
    const seen = new Set();

    const ordered = Array.from(flow.querySelectorAll(`${DATE_SEPARATOR_SELECTOR}, ${MESSAGE_NODE_SELECTOR}`));
    if (ordered.length === 0) return messages;

    let currentDateInfo = null;

    ordered.forEach((element) => {
      if (!element || !element.matches) return;

      if (element.matches(DATE_SEPARATOR_SELECTOR)) {
        const dateInfo = parseDateSeparator(element);
        if (dateInfo) currentDateInfo = dateInfo;
        return;
      }

      // .ConvoMessageWithoutBubble и вложенный в него [data-testid="vkme_message_text"] — берём только внешний узел.
      const outerNode = element.parentElement ? element.parentElement.closest(MESSAGE_NODE_SELECTOR) : null;
      if (outerNode && flow.contains(outerNode)) return;

      const stack = element.closest ? element.closest(MESSAGE_STACK_SELECTOR) : null;
      pushParsedMessage(element, stack, currentDateInfo, peerName, messages, seen);
    });

    return messages;
  }
  const RU_MONTHS = {
    янв: 0, фев: 1, мар: 2, апр: 3, май: 4, мая: 4, июн: 5, июл: 6, авг: 7, сен: 8, окт: 9, ноя: 10, дек: 11
  };

  function parseTimestamp(rawValue) {
    const value = String(rawValue || '').trim();
    if (!value) return null;
    const direct = Date.parse(value);
    if (Number.isFinite(direct)) return direct;
    if (/^вчера$/i.test(value)) return Date.now() - 86400000;
    if (/^сегодня$/i.test(value)) return Date.now();

    const timeMatch = value.match(/^(\d{1,2}):(\d{2})$/);
    if (timeMatch) {
      const date = new Date();
      date.setHours(Number(timeMatch[1]), Number(timeMatch[2]), 0, 0);
      return date.getTime();
    }

    const wordsMatch = value.toLowerCase().match(/(\d{1,2})\s+([а-яё]{3,})(?:\s+(\d{4}))?/);
    if (wordsMatch) {
      const month = RU_MONTHS[wordsMatch[2].slice(0, 3)];
      if (month !== undefined) {
        const year = wordsMatch[3] ? Number(wordsMatch[3]) : new Date().getFullYear();
        const date = new Date(year, month, Number(wordsMatch[1]));
        if (!Number.isNaN(date.getTime())) return date.getTime();
      }
    }

    const numericMatch = value.match(/(\d{1,2})[.\-/](\d{1,2})(?:[.\-/](\d{2,4}))?/);
    if (numericMatch) {
      let year = numericMatch[3] ? Number(numericMatch[3]) : new Date().getFullYear();
      if (year < 100) year += 2000;
      const date = new Date(year, Number(numericMatch[2]) - 1, Number(numericMatch[1]));
      if (!Number.isNaN(date.getTime())) return date.getTime();
    }
    return null;
  }

  function extractTimeLabel(node) {
    const timeSelectors = ['time', '[datetime]', '[data-testid*="date"]', '[class*="date" i]', '[class*="time" i]'];
    for (const selector of timeSelectors) {
      try {
        const element = node.querySelector(selector);
        if (!element) continue;
        const text = textOf(element);
        const datetime = element.getAttribute('datetime') || element.getAttribute('title') || '';
        if (text || datetime) return { text: text || datetime, datetime };
      } catch (error) {
        // пропускаем
      }
    }
    const fallbackMatch = textOf(node).match(/\b(\d{1,2}:\d{2})\b/);
    return { text: fallbackMatch ? fallbackMatch[1] : '', datetime: '' };
  }

  async function loadFullHistory(container) {
    if (!container) return { complete: false, iterations: 0 };
    const scrollTarget = findScrollable(container) || container;
    let previousCount = countMessageNodes(container);
    let complete = false;
    let iterations = 0;

    for (let attempt = 0; attempt < HISTORY_SCROLL_ITERATIONS; attempt += 1) {
      iterations += 1;
      try {
        scrollTarget.scrollTop = 0;
        scrollTarget.dispatchEvent(new Event('scroll', { bubbles: true }));
      } catch (error) {
        // пропускаем
      }
      await pause(HISTORY_SCROLL_PAUSE_MS);
      const currentCount = countMessageNodes(container);
      if (currentCount === previousCount) {
        complete = true;
        break;
      }
      previousCount = currentCount;
    }

    // Возвращаем ленту к последним сообщениям.
    try {
      scrollTarget.scrollTop = scrollTarget.scrollHeight;
    } catch (error) {
      // пропускаем
    }
    await pause(200);
    return { complete, iterations };
  }

  async function openDialog(item) {
    if (!item) return false;
    try {
      if (item.element && typeof item.element.scrollIntoView === 'function') {
        item.element.scrollIntoView({ block: 'center' });
      }
    } catch (error) {
      // пропускаем
    }
    await pause(200);
    let target = item.link || item.element;
    // Динамический DOM ВК: если ссылка устарела — заново получаем элемент по peerId.
    if (target && target.isConnected === false && item.peerId) {
      const freshItem = findDialogListItem(item.peerId);
      if (freshItem) {
        item.element = freshItem;
        target = freshItem.querySelector('a[href*="/im/convo/"]') || freshItem;
        item.link = target;
      }
    }
    if (!target) return false;
    try {
      simulateRealClick(target);
    } catch (error) {
      try {
        target.click();
      } catch (innerError) {
        return false;
      }
    }
    await pause(800);
    return true;
  }

  // Подпись диалога: входящие сообщения + «хвост» (кто писал последним и перевалило ли молчание за 7 дней).
  // Из-за хвоста диалог переанализируется, когда молчание становится больше 7 дней (авто-перенос «молчуна»).
  function buildIncomingSignature(messages) {
    const incomingPart = messages
      .filter((message) => message.outgoing !== true)
      .map((message) => `${message.date || ''}|${message.timeLabel || ''}|${message.text}`)
      .join('\n');
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
    if (!lastMessage) return incomingPart;
    const lastDirection = lastMessage.direction === 'outgoing' ? 'outgoing' : 'incoming';
    const rawDaysAgo = lastMessage.daysAgo;
    const daysBucket = rawDaysAgo === null || rawDaysAgo === undefined || !Number.isFinite(Number(rawDaysAgo))
      ? 'unknown'
      : (Number(rawDaysAgo) > 7 ? '>7d' : '<=7d');
    return `${incomingPart}\n#tail:${lastDirection}|${daysBucket}|${lastMessage.text || ''}`;
  }

  // Имя собеседника берём из шапки открытого диалога (не из списка диалогов и не из ленты сообщений).
  function getPeerNameFromHeader() {
    const dialogsRoot = findDialogsRoot();
    const historyFlow = findHistoryContainer();
    const isInside = (element) => Boolean(
      (dialogsRoot && dialogsRoot.contains(element)) || (historyFlow && historyFlow.contains(element))
    );

    const candidates = Array.from(document.querySelectorAll('.PeerTitle__title, [class*="ConvoHeader"] [class*="title"], [class*="header"] .PeerTitle__title'));
    for (const element of candidates) {
      if (!isVisible(element) || isInside(element)) continue;
      const text = textOf(element);
      if (text && text.length <= 120) return text;
    }

    const headerSelectors = ['[class*="ConvoHeader"]', '[class*="ChatHeader"]', '[class*="ConvoHistory__header"]'];
    for (const selector of headerSelectors) {
      let header = null;
      try {
        header = Array.from(document.querySelectorAll(selector)).find((element) => isVisible(element) && !isInside(element));
      } catch (error) {
        header = null;
      }
      if (!header) continue;
      const titleElement = header.querySelector('.PeerTitle__title, [class*="title"]');
      const text = titleElement ? textOf(titleElement) : '';
      if (text && text.length <= 120) return text;
    }
    return '';
  }

  function resolveLastMessageAt(messages) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const timestamp = parseTimestamp(message.datetime) || parseTimestamp(message.timeLabel);
      if (timestamp) return timestamp;
    }
    return Date.now();
  }
  // ===== 3. Перенос диалога в папку отказавшихся (разметка VK Messenger) =====

  const FOLDER_MENU_ITEM_SELECTOR = 'button[role="menuitem"][aria-label="Добавить в папку"]';
  const FOLDER_CHECKBOX_SELECTOR = 'button[role="menuitemcheckbox"]';
  const DIALOG_ACTION_BUTTON_SELECTOR = 'button[aria-label="Действия с чатом"].ConvoListItem__action';
  const ALL_DIALOGS_TAB_SELECTOR = '#filters__all_label';
  const DIALOG_SEARCH_INPUT_SELECTORS = [
    'input[placeholder*="Поиск" i]',
    'input[aria-label*="Поиск" i]'
  ];
  const STAGE2_CLIENT_TIMEOUT_MS = 60000;
  // Автоматическое архивирование после переноса в папку отказавшихся:
  // кнопка «Архивировать» в штатном меню действий диалога ВКонтакте.
  const ARCHIVE_MENU_ITEM_SELECTOR = 'button[data-testid="vkme_convo_action_archive"]';
  const ARCHIVE_MENU_TIMEOUT_MS = 3000;
  const ARCHIVE_CONFIRM_TIMEOUT_MS = 6000;
  const ARCHIVE_CLIENT_TIMEOUT_MS = 15000;

  // Элемент списка диалогов по peerId (разметка VK Messenger: .ConvoListItem[data-peer-id]).
  function findDialogListItem(peerId) {
    const id = String(peerId || '').trim();
    if (!id) return null;
    const selectors = [
      `.ConvoListItem[data-peer-id="${id}"]`,
      `[data-peer-id="${id}"]`,
      `[data-peer="${id}"]`,
      `[data-dialog-id="${id}"]`
    ];
    for (const selector of selectors) {
      try {
        const found = Array.from(document.querySelectorAll(selector)).find(isVisible);
        if (found) return found;
      } catch (error) {
        // некорректный селектор — пропускаем
      }
    }
    return null;
  }

  // Плавно прокручивает список диалогов вниз, пока нужный диалог не появится в DOM.
  async function ensureDialogListItemVisible(peerId) {
    const id = String(peerId || '').trim();
    if (!id) return null;
    let listItem = findDialogListItem(id);
    if (!listItem) {
      listItem = await findDialogByPeerIdScroll(id, { step: 250, pauseMs: 450, maxScrolls: 1000 });
    }
    if (!listItem) return null;
    try {
      listItem.scrollIntoView({ block: 'center' });
    } catch (error) {
      // пропускаем
    }
    await pause(200);
    return findDialogListItem(id) || listItem;
  }

  // Реальный scroll-контейнер левого списка диалогов (не document.body).
  function findDialogScrollContainer() {
    const root = findDialogsRoot();
    const candidates = [];
    const hasDialogItems = (node) => Boolean(node && node.querySelector
      && node.querySelector('[data-peer-id], [data-peer], a[href*="/im/convo/"]'));
    const addCandidate = (node) => {
      if (!node || !node.isConnected || !isVisible(node) || !isScrollable(node)) return;
      if (candidates.includes(node)) return;
      let overflowY = '';
      try {
        overflowY = String(getComputedStyle(node).overflowY || '').toLowerCase();
      } catch (error) {
        overflowY = '';
      }
      if (overflowY && !/(auto|scroll|overlay)/.test(overflowY) && node !== root) return;
      candidates.push(node);
    };

    if (root) {
      addCandidate(root);
      if (candidates.length === 0) {
        Array.from(root.querySelectorAll('div, ul, section')).forEach((node) => {
          if (hasDialogItems(node)) addCandidate(node);
        });
      }
      if (candidates.length === 0) {
        let parent = root.parentElement;
        for (let level = 0; parent && level < 6 && candidates.length === 0; level += 1, parent = parent.parentElement) {
          addCandidate(parent);
        }
      }
    }
    if (candidates.length === 0) {
      const fallback = Array.from(document.querySelectorAll('div, ul, section')).filter((node) => {
        if (!hasDialogItems(node)) return false;
        const rect = node.getBoundingClientRect();
        if (rect.left > window.innerWidth * 0.6 || rect.width < 150) return false;
        return true;
      });
      fallback.forEach(addCandidate);
      candidates.sort((first, second) => second.scrollHeight - first.scrollHeight);
    }
    return candidates[0] || null;
  }

  // Точный элемент списка диалогов по peerId (без приблизительных совпадений).
  function findExactPeerDialogElement(peerId) {
    const id = String(peerId || '').trim();
    if (!id) return null;
    const nodes = Array.from(document.querySelectorAll('[data-peer-id]'))
      .filter((node) => String(node.getAttribute('data-peer-id') || '').trim() === id);
    const visible = nodes.filter((node) => node.isConnected && isVisible(node));
    if (visible.length === 0) return null;
    const root = findDialogsRoot();
    if (root) {
      const inList = visible.find((node) => root.contains(node));
      if (inList) return inList;
    }
    const convoItem = visible.find((node) => /ConvoListItem/.test(String(node.className || '')));
    return convoItem || visible[0];
  }

  // Прокрутка реального контейнера списка диалогов на delta px.
  function scrollDialogContainerBy(container, delta) {
    if (!container || !container.isConnected) return false;
    const before = container.scrollTop;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const next = Math.min(maxTop, Math.max(0, before + delta));
    try {
      container.scrollTop = next;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
    } catch (error) {
      // пропускаем
    }
    return container.scrollTop !== before;
  }

  // Поиск диалога по точному peerId прокруткой списка: шаг 250 px, пауза 450 мс,
  // защита от бесконечного цикла, при достижении низа — возврат наверх и повторная проверка.
  async function findDialogByPeerIdScroll(peerId, options) {
    const id = String(peerId || '').trim();
    if (!id) return null;
    const opts = options || {};
    const step = Math.max(100, Number(opts.step) || 250);
    const pauseMs = Math.max(50, Number(opts.pauseMs) || 450);
    const maxScrolls = Math.max(1, Number(opts.maxScrolls) || 1000);

    let item = findExactPeerDialogElement(id);
    if (item) return item;

    let container = findDialogScrollContainer();
    if (!container) return null;

    const runPass = async () => {
      let scrolls = 0;
      let stagnant = 0;
      while (scrolls < maxScrolls) {
        if (stopRequested) return null;
        if (!container || !container.isConnected) {
          container = findDialogScrollContainer();
          if (!container) return null;
        }
        const moved = scrollDialogContainerBy(container, step);
        scrolls += 1;
        await pause(pauseMs);
        item = findExactPeerDialogElement(id);
        if (item) return item;
        if (!moved) {
          stagnant += 1;
          if (stagnant >= 2) return null;
        } else {
          stagnant = 0;
        }
      }
      return null;
    };

    // Первый проход: вниз до конца списка.
    item = await runPass();
    if (item) return item;

    // Повторная проверка: возвращаемся в начало списка и проходим ещё раз.
    container = container && container.isConnected ? container : findDialogScrollContainer();
    if (!container) return null;
    try {
      container.scrollTop = 0;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
    } catch (error) {
      // пропускаем
    }
    await pause(pauseMs);
    item = findExactPeerDialogElement(id);
    if (item) return item;
    item = await runPass();
    return item || findExactPeerDialogElement(id);
  }

  // Видимые элементы левого списка диалогов с data-peer-id (верхнеуровневые, без вложенных дублей).
  function getVisiblePeerListItems() {
    const root = findDialogsRoot();
    const scope = root || document;
    let nodes = [];
    try {
      nodes = Array.from(scope.querySelectorAll('[data-peer-id]')).filter((node) => node.isConnected && isVisible(node));
    } catch (error) {
      nodes = [];
    }
    if (!root) {
      nodes = nodes.filter((node) => node.getBoundingClientRect().left < window.innerWidth * 0.6);
    }
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  }

  // Ожидание загрузки переписки: URL с нужным peerId и обновлённое имя в шапке открытого диалога.
  async function waitForOpenedDialog(targetPeerId, previousHeaderName) {
    const expectedId = String(targetPeerId || '').trim();
    const previousName = normalizeName(previousHeaderName);
    let urlPeerId = getCurrentDialogPeerIdFromUrl();
    let headerName = normalizeName(getPeerNameFromHeader());
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const urlBlocked = Boolean(expectedId) && Boolean(urlPeerId) && urlPeerId !== expectedId;
      const urlMatches = Boolean(expectedId) && urlPeerId === expectedId;
      const headerChanged = Boolean(headerName) && headerName !== previousName;
      if (!urlBlocked && headerChanged) return { peerId: urlPeerId, headerName };
      if (!urlBlocked && urlMatches && Boolean(headerName)) return { peerId: urlPeerId, headerName };
      await pause(200);
      urlPeerId = getCurrentDialogPeerIdFromUrl();
      headerName = normalizeName(getPeerNameFromHeader());
    }
    return { peerId: urlPeerId, headerName };
  }

  // Открывает конкретный элемент списка через simulateRealClick и проверяет фактического собеседника:
  // адрес открытого диалога (peerId) и имя в шапке. При любом расхождении — { ok: false }.
  async function openAndVerifyDialog(listItem, expected) {
    if (!listItem || !listItem.isConnected) return { ok: false, reason: 'item-missing', peerId: '', headerName: '' };
    const itemPeerId = String(listItem.getAttribute('data-peer-id') || '').trim();
    const expectedPeerId = String((expected && expected.peerId) || '').trim();
    const expectedName = normalizeName(expected && expected.name);
    const targetPeerId = expectedPeerId || itemPeerId;
    if (expectedPeerId && itemPeerId && itemPeerId !== expectedPeerId) {
      return { ok: false, reason: 'peer-id-mismatch', peerId: itemPeerId, headerName: '' };
    }
    if (!expectedPeerId && !expectedName) {
      return { ok: false, reason: 'no-identification-data', peerId: itemPeerId, headerName: '' };
    }
    const headerBefore = getPeerNameFromHeader();
    const clickTarget = listItem.querySelector('a[href*="/im/convo/"]') || listItem;
    if (!clickTarget || clickTarget.isConnected === false) {
      return { ok: false, reason: 'item-detached', peerId: itemPeerId, headerName: '' };
    }
    try {
      simulateRealClick(clickTarget);
    } catch (error) {
      try {
        clickTarget.click();
      } catch (innerError) {
        return { ok: false, reason: 'click-failed', peerId: itemPeerId, headerName: '' };
      }
    }
    const opened = await waitForOpenedDialog(targetPeerId, headerBefore);
    const urlPeerId = String(opened.peerId || '').trim();
    const headerName = normalizeName(opened.headerName);
    if (expectedPeerId && urlPeerId && urlPeerId !== expectedPeerId) {
      return { ok: false, reason: 'url-peer-mismatch', peerId: urlPeerId, headerName };
    }
    if (!expectedPeerId && itemPeerId && urlPeerId && urlPeerId !== itemPeerId) {
      return { ok: false, reason: 'url-peer-mismatch', peerId: urlPeerId, headerName };
    }
    if (!headerName) {
      return { ok: false, reason: 'name-unavailable', peerId: urlPeerId || itemPeerId, headerName: '' };
    }
    if (expectedName && headerName !== expectedName) {
      return { ok: false, reason: 'name-mismatch', peerId: urlPeerId || itemPeerId, headerName };
    }
    return {
      ok: true,
      reason: '',
      peerId: urlPeerId || itemPeerId || expectedPeerId,
      headerName
    };
  }

  // ЭТАП 1: убирает диалог из текущей папки по точному peerId (только принадлежность к папке).
  // Возвращает: 'removed' | 'not-found' | 'menu-not-found' | 'no-folder-menu' | 'remove-failed' | 'remove-unconfirmed'.
  async function removeVisibleDialogFromSource(peerId, name) {
    const id = String(peerId || '').trim();
    if (!id) return 'remove-failed';
    let listItem = findExactPeerDialogElement(id);
    if (!listItem) return 'not-found';
    try {
      listItem.scrollIntoView({ block: 'center' });
    } catch (error) {
      // пропускаем
    }
    await pause(200);
    listItem = findExactPeerDialogElement(id);
    if (!listItem || !listItem.isConnected) return 'not-found';
    const menuOpened = await openMenuForListItem(listItem);
    if (!menuOpened) {
      closeContextMenu();
      return 'menu-not-found';
    }
    const removeItem = findMenuItemByLabel('Убрать из папки');
    if (!removeItem) {
      closeContextMenu();
      return 'no-folder-menu';
    }
    try {
      simulateRealClick(removeItem);
    } catch (error) {
      closeContextMenu();
      return 'remove-failed';
    }
    await pause(500);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!findExactPeerDialogElement(id)) {
        closeContextMenu();
        await pause(150);
        console.log('[CRM Messenger] Убран из текущей папки перед переносом:', name || id);
        return 'removed';
      }
      await pause(200);
    }
    closeContextMenu();
    await pause(150);
    return 'remove-unconfirmed';
  }

  // ЭТАП 2: добавляет видимый диалог в папку отказавшихся по точному peerId.
  // Подтверждение: повторная проверка aria-checked === "true" у чекбокса папки.
  async function addVisibleDialogToRejected(peerId, rejectedFolder) {
    const id = String(peerId || '').trim();
    if (!id) return false;

    const openFolderSubmenu = async () => {
      const listItem = findExactPeerDialogElement(id);
      if (!listItem || !listItem.isConnected) return false;
      try {
        listItem.scrollIntoView({ block: 'center' });
      } catch (error) {
        // пропускаем
      }
      await pause(200);
      const freshItem = findExactPeerDialogElement(id);
      if (!freshItem || !freshItem.isConnected) return false;
      const menuOpened = await openMenuForListItem(freshItem);
      if (!menuOpened) {
        closeContextMenu();
        return false;
      }
      const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
      if (!addItem) {
        closeContextMenu();
        return false;
      }
      try {
        simulateRealClick(addItem);
      } catch (error) {
        closeContextMenu();
        return false;
      }
      await pause(500);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (findFolderCheckbox(rejectedFolder)) return true;
        await pause(200);
      }
      return false;
    };

    try {
      if (!(await openFolderSubmenu())) return false;

      const box = findFolderCheckbox(rejectedFolder);
      if (box && box.getAttribute('aria-checked') === 'true') {
        closeContextMenu();
        await pause(200);
        return true;
      }
      if (box) {
        try {
          simulateRealClick(box);
        } catch (error) {
          closeContextMenu();
          return false;
        }
        await pause(400);
      }

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = findFolderCheckbox(rejectedFolder);
        if (current && current.getAttribute('aria-checked') === 'true') {
          closeContextMenu();
          await pause(200);
          return true;
        }
        if (!current) {
          // VK мог закрыть подменю/меню после клика — открываем заново и проверяем состояние.
          closeContextMenu();
          await pause(200);
          if (await openFolderSubmenu()) {
            const reopenedBox = findFolderCheckbox(rejectedFolder);
            if (reopenedBox && reopenedBox.getAttribute('aria-checked') === 'true') {
              closeContextMenu();
              await pause(200);
              return true;
            }
          }
          break;
        }
        await pause(200);
      }
      closeContextMenu();
      await pause(200);
      return false;
    } catch (error) {
      closeContextMenu();
      return false;
    }
  }

  // Координаты центра элемента для имитации реального клика.
  function getElementCenter(element) {
    if (!element || typeof element.getBoundingClientRect !== 'function') {
      return { clientX: 0, clientY: 0 };
    }
    const rect = element.getBoundingClientRect();
    return {
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2)
    };
  }

  // Имитация реального клика пользователя: React-меню ВК игнорирует одиночный .click(),
  // поэтому отправляем полную последовательность pointer/mouse-событий в центр элемента:
  // pointerdown → mousedown → pointerup → mouseup → click.
  function simulateRealClick(element) {
    if (!element) return false;
    const { clientX, clientY } = getElementCenter(element);
    const eventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      clientX,
      clientY
    };
    const pointerInit = {
      ...eventInit,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true
    };
    const createPointerEvent = (type) => {
      if (typeof PointerEvent === 'function') return new PointerEvent(type, pointerInit);
      return new MouseEvent(type, eventInit);
    };
    const sequence = [
      () => createPointerEvent('pointerdown'),
      () => new MouseEvent('mousedown', eventInit),
      () => createPointerEvent('pointerup'),
      () => new MouseEvent('mouseup', eventInit),
      () => new MouseEvent('click', eventInit)
    ];
    let dispatched = false;
    sequence.forEach((createEvent) => {
      try {
        element.dispatchEvent(createEvent());
        dispatched = true;
      } catch (error) {
        // если конкретное событие не поддерживается — пропускаем его
      }
    });
    return dispatched;
  }

  // Поиск видимого пункта меню (role="menuitem") по точному aria-label или тексту.
  function findMenuItemByLabel(label) {
    const target = String(label || '').trim().toLowerCase();
    if (!target) return null;
    const direct = Array.from(document.querySelectorAll('button[role="menuitem"][aria-label]'))
      .find((element) => isVisible(element) && (element.getAttribute('aria-label') || '').trim().toLowerCase() === target);
    if (direct) return direct;
    // Пункт меню с заголовком во внутреннем span: <span class="ActionsMenuAction__title">Убрать из папки</span>.
    const titled = Array.from(document.querySelectorAll('.ActionsMenuAction__title, button[role="menuitem"] span'))
      .find((titleElement) => isVisible(titleElement) && textOf(titleElement).toLowerCase() === target);
    if (titled) {
      const menuButton = titled.closest('button[role="menuitem"], [role="menuitem"], button');
      if (menuButton) return menuButton;
    }
    return Array.from(document.querySelectorAll('button[role="menuitem"], [role="menuitem"]'))
      .find((element) => isVisible(element) && textOf(element).toLowerCase() === target) || null;
  }

  // Открывает меню переданного элемента списка: клик по кнопке «Действия с чатом» или contextmenu.
  async function openMenuForListItem(listItem) {
    if (!listItem) return false;
    try {
      listItem.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      listItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    } catch (error) {
      // пропускаем
    }
    await pause(150);

    const actionButton = listItem.querySelector(DIALOG_ACTION_BUTTON_SELECTOR)
      || Array.from(listItem.querySelectorAll('button[aria-label]'))
        .find((button) => isVisible(button) && /действия с чатом/i.test(button.getAttribute('aria-label') || ''))
      || null;
    if (actionButton && isVisible(actionButton)) {
      try {
        actionButton.click();
      } catch (error) {
        openContextMenu(listItem);
      }
    } else {
      openContextMenu(listItem);
    }
    await pause(400);
    return true;
  }

  // Открывает меню конкретного диалога в списке (с прокруткой списка до него).
  async function openDialogListItemMenu(peerId) {
    const listItem = await ensureDialogListItemVisible(peerId);
    if (!listItem) return false;
    return openMenuForListItem(listItem);
  }

  // ЭТАП 1: во вкладке папки (например, «Фриланс») доступен только пункт «Убрать из папки».
  async function removeDialogFromCurrentFolder(peerId, name) {
    const status = await removeVisibleDialogFromSource(peerId, name);
    if (status === 'menu-not-found') {
      console.warn('[CRM Messenger] Не найдено меню диалога для «Убрать из папки»:', name);
    } else if (status === 'no-folder-menu') {
      console.warn('[CRM Messenger] Не найден пункт «Убрать из папки» для диалога:', name);
    }
    return status === 'removed';
  }

  // Переключение на вкладку «Все» — только там появляется пункт «Добавить в папку».
  // Подтверждаем, что вкладка реально активна; при необходимости — повторный клик.
  async function switchToAllDialogsTab() {
    let allTab = null;
    try {
      allTab = document.querySelector(ALL_DIALOGS_TAB_SELECTOR);
    } catch (error) {
      allTab = null;
    }
    if (!allTab) {
      const candidates = Array.from(document.querySelectorAll('[role="tab"], [class*="Tabs"] [class*="item" i], button, a'));
      allTab = candidates.find((element) => isVisible(element) && textOf(element).toLowerCase() === 'все') || null;
    }
    if (!allTab) {
      console.warn('[CRM Messenger] Вкладка «Все» не найдена');
      return false;
    }
    const clickAll = () => {
      try {
        simulateRealClick(allTab);
        return true;
      } catch (error) {
        return false;
      }
    };
    if (!clickAll()) return false;
    await pause(1000);
    if (await waitForFolderTabActive(allTab, 'Все')) return true;
    // Повторный клик, если вкладка ещё не стала активной.
    if (allTab.isConnected && clickAll()) {
      await pause(1000);
      if (await waitForFolderTabActive(allTab, 'Все')) return true;
    }
    console.warn('[CRM Messenger] Не удалось подтвердить активность вкладки «Все»');
    return false;
  }

  // Поле поиска мессенджера в левой колонке.
  function findDialogSearchInput() {
    for (const selector of DIALOG_SEARCH_INPUT_SELECTORS) {
      try {
        const input = Array.from(document.querySelectorAll(selector)).find(isVisible);
        if (input) return input;
      } catch (error) {
        // некорректный селектор — пропускаем
      }
    }
    return null;
  }

  // Ввод значения в поле поиска: нативный setter + событие input (VK слушает input/change).
  function setDialogSearchValue(input, value) {
    if (!input) return false;
    try {
      input.focus();
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(input, value);
      else input.value = value;
    } catch (error) {
      try {
        input.value = value;
      } catch (innerError) {
        return false;
      }
    }
    try {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (error) {
      return false;
    }
    return true;
  }

  // Очистка поля поиска (value = '' + input) или клик по кнопке очистки, затем пауза 400 мс.
  async function clearDialogSearch() {
    const input = findDialogSearchInput();
    if (input) setDialogSearchValue(input, '');
    const stillFilled = Boolean(input && String(input.value || '').length > 0);
    if (stillFilled) {
      const clearButton = Array.from(document.querySelectorAll('button[aria-label*="Очист" i], [role="button"][aria-label*="Очист" i], [class*="clear" i]'))
        .find(isVisible) || null;
      if (clearButton) {
        try {
          clearButton.click();
        } catch (error) {
          // пропускаем
        }
      }
    }
    await pause(400);
  }

  // Результат поиска: сначала точное совпадение по data-peer-id, затем первый .ConvoListItem с именем клиента.
  function findDialogItemInSearchResults(peerId, name) {
    const byPeerId = findDialogListItem(peerId);
    if (byPeerId) return byPeerId;
    const targetName = normalizeName(name);
    if (!targetName) return null;
    const items = Array.from(document.querySelectorAll('.ConvoListItem')).filter(isVisible);
    const exact = items.find((item) => normalizeName(textOf(item)).includes(targetName));
    if (exact) return exact;
    const firstWord = targetName.split(' ').filter(Boolean)[0] || '';
    if (firstWord.length < 3) return null;
    return items.find((item) => normalizeName(textOf(item)).includes(firstWord)) || null;
  }

  // Строгий таймаут на операцию: { timedOut } / { value } / { error }, без зависаний.
  function withCrmTimeout(promise, ms) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ timedOut: true, value: undefined, error: null });
      }, ms);
      Promise.resolve(promise)
        .then((value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value, error: null });
        })
        .catch((error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, value: undefined, error });
        });
    });
  }

  function findAddToFolderMenuItem() {
    const direct = Array.from(document.querySelectorAll(FOLDER_MENU_ITEM_SELECTOR)).find(isVisible);
    if (direct) return direct;
    return Array.from(document.querySelectorAll('button[role="menuitem"], [role="menuitem"]'))
      .find((element) => isVisible(element)
        && /добавить в папку/i.test(`${element.getAttribute('aria-label') || ''} ${textOf(element)}`)) || null;
  }

  function findFolderCheckbox(folderName) {
    const target = String(folderName || '').trim().toLowerCase();
    if (!target) return null;
    const boxes = Array.from(document.querySelectorAll(FOLDER_CHECKBOX_SELECTOR)).filter(isVisible);
    return boxes.find((box) => (box.getAttribute('aria-label') || '').trim().toLowerCase() === target)
      || boxes.find((box) => textOf(box).toLowerCase() === target)
      || null;
  }

  // Проверка/установка чекбокса папки в подменю «Добавить в папку».
  async function ensureRejectedFolderChecked(rejectedFolder) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const box = findFolderCheckbox(rejectedFolder);
      if (!box) return false;
      if (box.getAttribute('aria-checked') === 'true') return true;
      try {
        simulateRealClick(box);
      } catch (error) {
        return false;
      }
      await pause(400);
    }
    const finalBox = findFolderCheckbox(rejectedFolder);
    return Boolean(finalBox && finalBox.getAttribute('aria-checked') === 'true');
  }

  // ЭТАП 2: во вкладке «Все» добавляет диалог в папку отказавшихся через «Добавить в папку».
  async function addDialogToRejectedFolder(peerId, name, rejectedFolder) {
    const menuOpened = await openDialogListItemMenu(peerId);
    if (!menuOpened) {
      console.warn('[CRM Messenger] Диалог не найден в списке «Все»:', name);
      return false;
    }
    const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
    if (!addItem) {
      closeContextMenu();
      console.warn('[CRM Messenger] Не найден пункт «Добавить в папку» для диалога:', name);
      return false;
    }
    try {
      simulateRealClick(addItem);
    } catch (error) {
      closeContextMenu();
      return false;
    }
    await pause(500);

    const checked = await ensureRejectedFolderChecked(rejectedFolder);
    closeContextMenu();
    await pause(300);
    return checked;
  }

  // ЭТАП 2 (один клиент): диалог ищем сначала на экране, а если его нет — через строку поиска.
  // Меню диалога → «Добавить в папку» → чекбокс папки отказавшихся (aria-checked === "true").
  async function addPendingDialogToRejected(client, rejectedFolder) {
    const peerId = String((client && client.peerId) || '').trim();
    const name = String((client && client.name) || '').trim();
    if (!peerId) return false;
    let searchUsed = false;
    try {
      let listItem = findDialogListItem(peerId);
      if (!listItem && name) {
        const searchInput = findDialogSearchInput();
        if (!searchInput) {
          console.warn('[CRM Messenger] Поле поиска мессенджера не найдено для диалога:', name);
          return false;
        }
        setDialogSearchValue(searchInput, name);
        searchUsed = true;
        await pause(900);
        listItem = findDialogItemInSearchResults(peerId, name);
      }
      if (!listItem) {
        console.warn('[CRM Messenger] Диалог не найден во вкладке «Все» ни в списке, ни через поиск:', name || peerId);
        return false;
      }
      try {
        listItem.scrollIntoView({ block: 'center' });
      } catch (error) {
        // пропускаем
      }
      const menuOpened = await openMenuForListItem(listItem);
      if (!menuOpened) return false;

      const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
      if (!addItem) {
        closeContextMenu();
        console.warn('[CRM Messenger] Не найден пункт «Добавить в папку» для диалога:', name || peerId);
        return false;
      }
      try {
        simulateRealClick(addItem);
      } catch (error) {
        closeContextMenu();
        return false;
      }
      await pause(500);

      const checked = await ensureRejectedFolderChecked(rejectedFolder);
      closeContextMenu();
      await pause(300);
      return checked;
    } catch (error) {
      console.warn('[CRM Messenger] Ошибка переноса диалога в папку отказавшихся:', name || peerId, error);
      closeContextMenu();
      return false;
    } finally {
      if (searchUsed) {
        await clearDialogSearch();
      }
    }
  }

  // Текущий peerId открытого диалога из адресной строки (/im/convo/-123456 или /im/convo/123456).
  function getCurrentDialogPeerIdFromUrl() {
    const href = String((window.location && window.location.href) || '');
    const match = href.match(/\/im\/convo\/(-?\d+)/) || href.match(/[?&](?:sel|peer|id)=(-?\d+)/);
    return match ? String(match[1]) : '';
  }

  // Видимые элементы левого списка диалогов (.ConvoListItem / [role="listitem"]).
  function getVisibleDialogListItems() {
    const root = findDialogsRoot();
    const scope = root || document;
    let nodes = [];
    try {
      nodes = Array.from(scope.querySelectorAll('.ConvoListItem, [role="listitem"]')).filter(isVisible);
    } catch (error) {
      nodes = [];
    }
    // Если корень списка не определён — не берём элементы из правой панели (лента сообщений).
    if (!root) {
      nodes = nodes.filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.left < window.innerWidth * 0.6;
      });
    }
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  }

  // Активный (выделенный) элемент левого списка диалогов.
  function findActiveDialogListItem(peerId) {
    const id = String(peerId || '').trim();
    if (id) {
      const exact = findExactPeerDialogElement(id);
      if (exact) return exact;
    }
    const root = findDialogsRoot();
    const scope = root || document;
    const items = Array.from(scope.querySelectorAll('.ConvoListItem, [role="listitem"]')).filter(isVisible);
    return items.find((item) => {
      const className = String(item.className || '');
      if (/(?:^|\s)ConvoListItem--(?:active|selected|current)(?:\s|$)/i.test(className)) return true;
      if (/(?:^|\s)(?:active|selected|current)(?:\s|$)/i.test(className)) return true;
      return item.getAttribute('aria-current') === 'true' || item.getAttribute('aria-selected') === 'true';
    }) || null;
  }

  // Открывает меню открытого диалога: активный элемент левого списка через openMenuForListItem,
  // либо кнопка «...» / «Действия» в шапке открытого чата.
  async function openMenuForCurrentDialog(peerId, clickedItem) {
    const activeItem = findActiveDialogListItem(peerId)
      || (clickedItem && clickedItem.isConnected ? clickedItem : null);
    if (activeItem && activeItem.isConnected) {
      try {
        await openMenuForListItem(activeItem);
      } catch (error) {
        // пробуем запасной вариант — кнопку в шапке
      }
      await pause(200);
      if (findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem()) return true;
      closeContextMenu();
      await pause(150);
    }

    const headerButtons = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
      .filter((element) => isVisible(element)
        && /действ|ещё|еще|меню|управлен|more|actions/i.test(element.getAttribute('aria-label') || ''));
    for (const button of headerButtons) {
      try {
        simulateRealClick(button);
      } catch (error) {
        continue;
      }
      await pause(500);
      if (findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem()) return true;
      closeContextMenu();
      await pause(150);
    }
    return false;
  }

  // Этап 2: переключаемся на «Все», реально открываем чаты из левого списка по очереди,
  // сверяем peerId из URL и имя в шапке с очередью pendingMoveToRejected и переносим подходящих.
  // Поиск ВКонтакте не используется.
  // Добавляет открытый диалог в папку отказавшихся: меню текущего диалога → «Добавить в папку»
  // → чекбокс папки. Подтверждение — повторная проверка aria-checked === "true".
  async function ensureCurrentDialogAddedToRejected(peerId, rejectedFolder, clickedItem) {
    const openFolderSubmenu = async () => {
      if (!(await openMenuForCurrentDialog(peerId, clickedItem))) return false;
      const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
      if (!addItem) {
        closeContextMenu();
        return false;
      }
      try {
        simulateRealClick(addItem);
      } catch (error) {
        closeContextMenu();
        return false;
      }
      await pause(500);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (findFolderCheckbox(rejectedFolder)) return true;
        await pause(200);
      }
      return false;
    };

    try {
      if (!(await openFolderSubmenu())) return false;
      const box = findFolderCheckbox(rejectedFolder);
      if (box && box.getAttribute('aria-checked') === 'true') {
        closeContextMenu();
        await pause(200);
        return true;
      }
      if (box) {
        try {
          simulateRealClick(box);
        } catch (error) {
          closeContextMenu();
          return false;
        }
        await pause(400);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = findFolderCheckbox(rejectedFolder);
        if (current && current.getAttribute('aria-checked') === 'true') {
          closeContextMenu();
          await pause(200);
          return true;
        }
        if (!current) {
          closeContextMenu();
          await pause(200);
          if (await openFolderSubmenu()) {
            const reopenedBox = findFolderCheckbox(rejectedFolder);
            if (reopenedBox && reopenedBox.getAttribute('aria-checked') === 'true') {
              closeContextMenu();
              await pause(200);
              return true;
            }
          }
          break;
        }
        await pause(200);
      }
      closeContextMenu();
      await pause(200);
      return false;
    } catch (error) {
      closeContextMenu();
      return false;
    }
  }

  // Переносит подтверждённый (открытый) диалог в папку отказавшихся и сохраняет результат в storage.
  // Возвращает { added, timedOut }. folderMoved = true пишется только после подтверждения VK.
  async function transferOpenedDialogToRejected(client, currentPeerId, rejectedFolder, clickedItem) {
    let added = false;
    let timedOut = false;
    try {
      const result = await withCrmTimeout(
        ensureCurrentDialogAddedToRejected(currentPeerId || client.peerId, rejectedFolder, clickedItem),
        STAGE2_CLIENT_TIMEOUT_MS
      );
      if (result.timedOut) {
        timedOut = true;
        console.warn('[CRM Messenger] Таймаут при переносе диалога:', client.name || client.peerId);
        closeContextMenu();
      } else if (result.error) {
        console.warn('[CRM Messenger] Ошибка переноса диалога:', client.name || client.peerId, result.error);
        closeContextMenu();
      } else {
        added = result.value === true;
      }
    } catch (error) {
      console.warn('[CRM Messenger] Исключение при переносе диалога:', client.name || client.peerId, error);
      closeContextMenu();
    }
    if (added) {
      await upsertClient({
        peerId: client.peerId,
        folderMoved: true,
        folderMovedAt: Date.now(),
        folderMoveReason: ''
      });
    } else {
      await upsertClient({
        peerId: client.peerId,
        folderMoveReason: 'add-to-folder-failed'
      });
    }
    return { added, timedOut };
  }

  // Этап 2/2: переносит подтверждённую очередь клиентов в папку отказавшихся во вкладке «Все».
  // Вкладка «Все» подтверждается через switchToAllDialogsTab; для каждого клиента: поиск по peerId
  // прокруткой (шаг 600 px, пауза 200 мс) → открытие диалога → повторная сверка имени в шапке →
  // «Добавить в папку» → чекбокс папки → подтверждение aria-checked="true".
  // folderMoved = true пишется только после подтверждения VK. Поиск ВКонтакте не используется.
  async function movePendingDialogsToRejected(pending, rejectedFolder) {
    const list = Array.isArray(pending)
      ? pending.filter((item) => item && (item.peerId || item.dialogPeerId || item.name))
      : [];
    const folderName = String(rejectedFolder || '').trim() || DEFAULT_REJECTED_FOLDER;
    if (list.length === 0) return { moved: 0, failed: 0, unidentified: 0, timedOut: 0, remaining: 0 };
    const switched = await switchToAllDialogsTab();
    if (!switched) {
      await setScanState({ message: 'Этап 2/2: не удалось подтвердить вкладку «Все» — перенос в папку отказавшихся остановлен' });
      pendingMoveToRejected = list.slice();
      return { moved: 0, failed: list.length, unidentified: 0, timedOut: 0, remaining: list.length };
    }

    let moved = 0;
    let failed = 0;
    let unidentified = 0;
    let timedOut = 0;
    const failedClients = [];
    const step = 600;
    const pauseMs = 200;
    const maxScrolls = 200;

    for (const client of list) {
      if (stopRequested) {
        failedClients.push(client);
        continue;
      }
      const targetPeerId = String(client.dialogPeerId || client.peerId || '').trim();
      if (!targetPeerId) {
        unidentified += 1;
        failed += 1;
        failedClients.push(client);
        continue;
      }
      await setScanState({
        currentPeerId: String(client.peerId || targetPeerId),
        currentName: client.name || `Диалог ${targetPeerId}`,
        message: `Этап 2/2: Ищу во вкладке «Все»: ${client.name || targetPeerId}`
      });

      let listItem = findDialogListItem(targetPeerId) || findExactPeerDialogElement(targetPeerId);
      if (!listItem) {
        listItem = await findDialogByPeerIdScroll(targetPeerId, { step, pauseMs, maxScrolls });
      }
      const freshItem = listItem && listItem.isConnected ? (findExactPeerDialogElement(targetPeerId) || listItem) : null;
      if (!freshItem) {
        failed += 1;
        failedClients.push(client);
        console.warn('[CRM Messenger] Диалог не найден во вкладке «Все»:', client.name || targetPeerId);
        continue;
      }

      // Повторная проверка: открываем диалог и сверяем имя в шапке перед добавлением в папку.
      const verification = await openAndVerifyDialog(freshItem, {
        peerId: targetPeerId,
        name: client.name
      });
      if (!verification.ok) {
        failed += 1;
        unidentified += 1;
        failedClients.push(client);
        console.warn('[CRM Messenger] Идентификация во вкладке «Все» не подтверждена:', client.name || targetPeerId, verification.reason);
        continue;
      }

      await setScanState({
        currentPeerId: String(client.peerId || targetPeerId),
        currentName: client.name || verification.headerName,
        message: `Этап 2/2: Добавляю в «${folderName}»: ${client.name || verification.headerName}`
      });

      let added = false;
      try {
        const outcome = await withCrmTimeout(addVisibleDialogToRejected(targetPeerId, folderName), STAGE2_CLIENT_TIMEOUT_MS);
        if (outcome.timedOut) {
          timedOut += 1;
          closeContextMenu();
        } else if (outcome.error) {
          closeContextMenu();
        } else {
          added = outcome.value === true;
        }
      } catch (error) {
        closeContextMenu();
        console.warn('[CRM Messenger] Ошибка добавления в папку отказавшихся:', client.name || targetPeerId, error);
      }
      closeContextMenu();
      await pause(300);

      if (added) {
        moved += 1;
        // Прогресс сохраняем после каждого подтверждённого VK переноса.
        if (client.peerId) {
          await upsertClient({
            peerId: String(client.peerId),
            folderMoved: true,
            folderMovedAt: Date.now(),
            folderMoveReason: ''
          });
        }
        // Автоматическое архивирование: изолировано от основного цикла и не может его прервать.
        // Проверка папки и архивирование идут внутри archiveDialogAfterMove с общим дедлайном.
        // При ошибке/таймауте архивирования обработка остальных клиентов продолжается.
        try {
          await setScanState({
            currentPeerId: String(client.peerId || targetPeerId),
            currentName: client.name || verification.headerName,
            message: `Этап 2/2: Архивирую диалог: ${client.name || targetPeerId}`
          });
          await archiveDialogAfterMove(client, targetPeerId, client.name || verification.headerName, folderName);
        } catch (error) {
          console.warn('[CRM Messenger] Ошибка шага архивирования (перенос продолжается):', client.name || targetPeerId, error);
          try {
            closeContextMenu();
          } catch (innerError) {
            // пропускаем
          }
        }
      } else {
        failed += 1;
        failedClients.push(client);
        if (client.peerId) {
          await upsertClient({
            peerId: String(client.peerId),
            folderMoveReason: 'add-to-folder-failed'
          });
        }
      }
    }

    pendingMoveToRejected = failedClients.slice();
    console.log('[CRM Messenger] Этап 2/2 (добавить в папку отказавшихся):', { moved, failed, unidentified, timedOut, folderName });
    return { moved, failed, unidentified, timedOut, remaining: failedClients.length };
  }

  function openContextMenu(element) {
    if (!element) return;
    const rect = element.getBoundingClientRect();
    try {
      element.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 2,
        buttons: 2,
        clientX: Math.round(rect.left + Math.min(rect.width / 2, 80)),
        clientY: Math.round(rect.top + Math.min(rect.height / 2, 24))
      }));
    } catch (error) {
      // игнорируем
    }
  }

  async function openFolderMenu(item) {
    if (findAddToFolderMenuItem()) return true;
    openContextMenu(item.element || item.link);
    await pause(700);
    if (findAddToFolderMenuItem()) return true;

    // Резерв: кнопка «...» / «Действия» в шапке открытого диалога.
    const headerButtons = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
      .filter((element) => isVisible(element)
        && /действ|ещё|еще|меню|управлен|more|actions/i.test(element.getAttribute('aria-label') || ''));
    for (const button of headerButtons) {
      try {
        button.click();
      } catch (error) {
        continue;
      }
      await pause(600);
      if (findAddToFolderMenuItem()) return true;
    }
    return false;
  }

  async function openAddToFolderSubmenu() {
    if (document.querySelector(FOLDER_CHECKBOX_SELECTOR)) return true;
    const menuItem = findAddToFolderMenuItem();
    if (!menuItem) return false;
    try {
      simulateRealClick(menuItem);
    } catch (error) {
      return false;
    }
    await pause(700);
    return Boolean(document.querySelector(FOLDER_CHECKBOX_SELECTOR));
  }

  async function ensureFolderCheckbox(folderName, desiredChecked) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!document.querySelector(FOLDER_CHECKBOX_SELECTOR)) {
        const reopened = await openAddToFolderSubmenu();
        if (!reopened) return false;
      }
      const box = findFolderCheckbox(folderName);
      if (!box) return false;
      const isChecked = box.getAttribute('aria-checked') === 'true';
      if (isChecked === desiredChecked) return true;
      try {
        simulateRealClick(box);
      } catch (error) {
        return false;
      }
      await pause(500);
    }

    const finalBox = findFolderCheckbox(folderName);
    if (!finalBox) return true; // список папок закрылся после клика — действие применено
    return (finalBox.getAttribute('aria-checked') === 'true') === desiredChecked;
  }

  function closeContextMenu() {
    try {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true
      }));
    } catch (error) {
      // игнорируем
    }
  }

  // Перенос диалога в папку отказавшихся по двухэтапному сценарию:
  // 1) если мы во вкладке папки (например, «Фриланс») — в меню есть только «Убрать из папки»;
  // 2) затем переключаемся на вкладку «Все» и добавляем диалог через «Добавить в папку».
  // Если мы уже во вкладке «Все» — работаем с чекбоксами папок в подменю «Добавить в папку».
  async function moveDialogToFolder(item, sourceFolder, rejectedFolder) {
    if (!item || !item.peerId) {
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'item-missing' };
    }
    const name = item.name || '';

    const menuOpened = await openDialogListItemMenu(item.peerId);
    if (!menuOpened) {
      console.warn('[CRM Messenger] Не найдено меню диалога для переноса:', name);
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'menu-not-found' };
    }

    const removeItem = findMenuItemByLabel('Убрать из папки');
    if (removeItem) {
      // ЭТАП 1: убираем диалог из текущей папки.
      try {
        simulateRealClick(removeItem);
      } catch (error) {
        closeContextMenu();
        return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'remove-from-folder-failed' };
      }
      await pause(500);

      // ЭТАП 2: переключаемся на «Все» и добавляем в папку отказавшихся.
      const switchedToAll = await switchToAllDialogsTab();
      if (!switchedToAll) {
        return { moved: false, addedToRejected: false, removedFromSource: true, reason: 'all-tab-not-found' };
      }
      const addedToRejected = await addDialogToRejectedFolder(item.peerId, name, rejectedFolder);
      return {
        moved: addedToRejected,
        addedToRejected,
        removedFromSource: true,
        reason: addedToRejected ? '' : 'add-to-rejected-failed'
      };
    }

    // Вкладка «Все»: пункт «Добавить в папку» с чекбоксами папок.
    const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
    if (!addItem) {
      closeContextMenu();
      console.warn('[CRM Messenger] Не найдено меню «Добавить в папку» для диалога:', name);
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'menu-not-found' };
    }
    try {
      simulateRealClick(addItem);
    } catch (error) {
      closeContextMenu();
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'folder-list-not-found' };
    }
    await pause(500);
    if (!document.querySelector(FOLDER_CHECKBOX_SELECTOR)) {
      closeContextMenu();
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'folder-list-not-found' };
    }

    const addedToRejected = await ensureFolderCheckbox(rejectedFolder, true);
    const removedFromSource = await ensureFolderCheckbox(sourceFolder, false);
    closeContextMenu();
    await pause(300);

    return {
      moved: addedToRejected && removedFromSource,
      addedToRejected,
      removedFromSource,
      reason: addedToRejected && removedFromSource ? '' : 'checkbox-not-applied'
    };
  }
  // ===== 3.1. Автоматическое архивирование диалога после переноса в папку отказавшихся =====

  // Видимые и доступные кнопки «Архивировать» в открытом меню действий диалога.
  function getVisibleArchiveMenuItems() {
    return Array.from(document.querySelectorAll(ARCHIVE_MENU_ITEM_SELECTOR))
      .filter((element) => Boolean(element) && element.isConnected && isVisible(element)
        && element.disabled !== true
        && element.getAttribute('aria-disabled') !== 'true');
  }

  // Проверяет, что открытое меню действий относится именно к нужному (текущему) диалогу:
  // кнопка не принадлежит чужому элементу списка, в адресной строке открыт тот же peerId,
  // а если URL не подтверждает диалог — имя в шапке открытого диалога совпадает с ожидаемым.
  function isArchiveMenuForDialog(archiveItem, peerId, name) {
    if (!archiveItem || !archiveItem.isConnected || !isVisible(archiveItem)) return false;
    const id = String(peerId || '').trim();
    const owner = archiveItem.closest('[data-peer-id]');
    if (owner) {
      const ownerPeerId = String(owner.getAttribute('data-peer-id') || '').trim();
      if (!id || !ownerPeerId || ownerPeerId !== id) return false;
    }
    const urlPeerId = getCurrentDialogPeerIdFromUrl();
    if (urlPeerId) return Boolean(id) && urlPeerId === id;
    const expectedName = normalizeName(name);
    const headerName = normalizeName(getPeerNameFromHeader());
    return Boolean(expectedName) && Boolean(headerName) && expectedName === headerName;
  }

  // Признак исчерпания общего лимита времени на шаг архивирования одного клиента.
  function isArchiveDeadlinePassed(archiveContext) {
    return Boolean(archiveContext && Number(archiveContext.deadline) && Date.now() >= Number(archiveContext.deadline));
  }

  // Открывает меню действий диалога (пункт списка с точным peerId, затем кнопка «...» в шапке)
  // и ждёт появления кнопки «Архивировать» именно этого диалога. Все ожидания ограничены
  // общим дедлайном archiveContext: после его истечения функция сразу завершается.
  async function openArchiveMenuForDialog(peerId, name, archiveContext) {
    const id = String(peerId || '').trim();
    if (!id) return null;
    const waitForArchiveItem = async () => {
      const attempts = Math.max(1, Math.round(ARCHIVE_MENU_TIMEOUT_MS / 200));
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (isArchiveDeadlinePassed(archiveContext)) return null;
        const items = getVisibleArchiveMenuItems();
        const own = items.find((item) => isArchiveMenuForDialog(item, id, name));
        if (own) return own;
        await pause(200);
      }
      return null;
    };

    let listItem = findExactPeerDialogElement(id) || findDialogListItem(id);
    if (listItem && listItem.isConnected) {
      try {
        listItem.scrollIntoView({ block: 'center' });
      } catch (error) {
        // пропускаем
      }
      await pause(200);
      const freshItem = findExactPeerDialogElement(id) || (listItem.isConnected ? listItem : null);
      if (freshItem) {
        try {
          await openMenuForListItem(freshItem);
        } catch (error) {
          // пробуем запасной вариант — кнопку в шапке
        }
        const item = await waitForArchiveItem();
        if (item) return item;
        closeContextMenu();
        await pause(200);
      }
    }
    if (isArchiveDeadlinePassed(archiveContext)) return null;

    // Резерв: только кнопки меню действий диалога в шапке (без глобальных кнопок «Ещё»/«Меню»).
    const headerButtons = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
      .filter((element) => isVisible(element)
        && !element.closest('[data-peer-id]')
        && /действия с чатом|действия с диалогом|действия в чате|^действия$|chat actions|conversation actions/i.test((element.getAttribute('aria-label') || '').trim()));
    for (const button of headerButtons) {
      if (isArchiveDeadlinePassed(archiveContext)) return null;
      try {
        simulateRealClick(button);
      } catch (error) {
        continue;
      }
      const item = await waitForArchiveItem();
      if (item) return item;
      closeContextMenu();
      await pause(200);
    }
    return null;
  }

  // Повторная проверка перед архивированием: диалог действительно отмечен в папке отказавшихся
  // (чекбокс папки в подменю «Добавить в папку» имеет aria-checked === "true").
  async function verifyDialogInRejectedFolder(peerId, rejectedFolder, archiveContext) {
    const id = String(peerId || '').trim();
    const folderName = String(rejectedFolder || '').trim() || DEFAULT_REJECTED_FOLDER;
    if (!id) return false;
    if (isArchiveDeadlinePassed(archiveContext)) return false;
    let listItem = findExactPeerDialogElement(id) || findDialogListItem(id);
    if (!listItem || !listItem.isConnected) return false;
    try {
      listItem.scrollIntoView({ block: 'center' });
    } catch (error) {
      // пропускаем
    }
    await pause(200);
    listItem = findExactPeerDialogElement(id) || (listItem.isConnected ? listItem : null);
    if (!listItem) return false;
    const menuOpened = await openMenuForListItem(listItem);
    if (!menuOpened) {
      closeContextMenu();
      return false;
    }
    const addItem = findMenuItemByLabel('Добавить в папку') || findAddToFolderMenuItem();
    if (!addItem) {
      closeContextMenu();
      return false;
    }
    try {
      simulateRealClick(addItem);
    } catch (error) {
      closeContextMenu();
      return false;
    }
    await pause(500);
    let confirmed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (isArchiveDeadlinePassed(archiveContext)) break;
      const box = findFolderCheckbox(folderName);
      if (box) {
        confirmed = box.getAttribute('aria-checked') === 'true';
        break;
      }
      await pause(200);
    }
    closeContextMenu();
    await pause(250);
    return confirmed;
  }

  // Подтверждение архивирования: меню закрылось, а диалог исчез из списка или
  // открытый диалог в адресной строке сменился.
  async function waitForArchiveConfirmation(peerId, archiveContext) {
    const id = String(peerId || '').trim();
    const attempts = Math.max(1, Math.round(ARCHIVE_CONFIRM_TIMEOUT_MS / 200));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (isArchiveDeadlinePassed(archiveContext)) return false;
      const menuOpen = getVisibleArchiveMenuItems().some((item) => isArchiveMenuForDialog(item, id));
      if (!menuOpen) {
        const listItem = findExactPeerDialogElement(id);
        const urlPeerId = getCurrentDialogPeerIdFromUrl();
        const dialogClosed = Boolean(urlPeerId) && urlPeerId !== id;
        if (!listItem || dialogClosed) return true;
      }
      await pause(200);
    }
    return false;
  }

  // Архивирует текущий (открытый и проверенный) диалог через штатное меню ВК:
  // ждёт кнопку «Архивировать», проверяет принадлежность меню нужному диалогу,
  // нажимает и подтверждает результат. Повторно один диалог не архивируется.
  async function archiveCurrentDialogAfterMove(peerId, name, archiveContext) {
    const id = String(peerId || '').trim();
    if (!id) return { archived: false, reason: 'peer-id-missing' };
    if (archivedDialogPeerIds.has(id)) return { archived: false, reason: 'already-archived-in-run' };
    if (isArchiveDeadlinePassed(archiveContext)) return { archived: false, reason: 'archive-timeout' };

    try {
      const clients = await getClients();
      const stored = clients.find((client) => client && String(client.peerId || '').trim() === id);
      if (stored && stored.archivedAfterMove === true) {
        archivedDialogPeerIds.add(id);
        return { archived: false, reason: 'already-archived' };
      }
    } catch (error) {
      // хранилище недоступно — не блокируем архивирование
    }

    // Диалог в адресной строке должен совпадать с переносимым (защита от архивации чужого диалога).
    const urlPeerId = getCurrentDialogPeerIdFromUrl();
    if (urlPeerId && urlPeerId !== id) {
      return { archived: false, reason: 'wrong-dialog-open' };
    }
    if (isArchiveDeadlinePassed(archiveContext)) return { archived: false, reason: 'archive-timeout' };

    const archiveItem = await openArchiveMenuForDialog(id, name, archiveContext);
    if (!archiveItem) {
      closeContextMenu();
      const reason = isArchiveDeadlinePassed(archiveContext) ? 'archive-timeout' : 'archive-button-not-found';
      return { archived: false, reason };
    }
    if (!isArchiveMenuForDialog(archiveItem, id, name)) {
      closeContextMenu();
      return { archived: false, reason: 'menu-peer-mismatch' };
    }
    try {
      simulateRealClick(archiveItem);
    } catch (error) {
      closeContextMenu();
      return { archived: false, reason: 'archive-click-failed' };
    }
    // Клик по «Архивировать» реально выполнен — фиксируем диалог, чтобы не архивировать его повторно.
    archivedDialogPeerIds.add(id);

    const confirmed = await waitForArchiveConfirmation(id, archiveContext);
    if (!confirmed) closeContextMenu();
    return { archived: confirmed, reason: confirmed ? '' : 'archive-unconfirmed' };
  }

  // Архивирует диалог после подтверждённого переноса в папку отказавшихся.
  // Полностью изолированный шаг: проверка папки и архивирование выполняются в одном
  // ограниченном по времени блоке (archiveContext.deadline) без withCrmTimeout, поэтому
  // после выхода из функции в фоне не остаётся никаких действий с DOM.
  // Функция никогда не бросает исключение: ошибка пишется в лог и storage,
  // а обработка остальных клиентов продолжается.
  async function archiveDialogAfterMove(client, peerId, name, rejectedFolder) {
    const id = String(peerId || (client && (client.dialogPeerId || client.peerId)) || '').trim();
    const displayName = String(name || (client && client.name) || '').trim();
    const storagePeerId = String((client && client.peerId) || '').trim();
    if (!id) return { archived: false, reason: 'peer-id-missing' };

    const archiveContext = { deadline: Date.now() + ARCHIVE_CLIENT_TIMEOUT_MS };
    let outcome = { archived: false, reason: 'archive-failed' };
    try {
      const folderConfirmed = await verifyDialogInRejectedFolder(id, rejectedFolder, archiveContext);
      if (!folderConfirmed) {
        outcome = {
          archived: false,
          reason: isArchiveDeadlinePassed(archiveContext) ? 'archive-timeout' : 'folder-not-confirmed'
        };
      } else {
        const result = await archiveCurrentDialogAfterMove(id, displayName, archiveContext);
        outcome = result && typeof result === 'object' ? result : { archived: false, reason: 'archive-failed' };
      }
    } catch (error) {
      outcome = { archived: false, reason: 'archive-error' };
    } finally {
      try {
        closeContextMenu();
      } catch (error) {
        // пропускаем
      }
    }

    if (storagePeerId) {
      try {
        await upsertClient({
          peerId: storagePeerId,
          archivedAfterMove: outcome.archived === true,
          archivedAfterMoveAt: outcome.archived === true ? Date.now() : null,
          archiveAfterMoveReason: outcome.archived === true ? '' : String(outcome.reason || 'archive-failed')
        });
      } catch (error) {
        console.warn('[CRM Messenger] Не удалось сохранить результат архивирования:', displayName || id, error);
      }
    }

    if (outcome.archived === true) {
      console.log('[CRM Messenger] Диалог архивирован после переноса в папку отказавшихся:', displayName || id);
    } else {
      console.warn('[CRM Messenger] Архивирование не выполнено:', displayName || id, outcome.reason);
    }
    return outcome;
  }

  // ===== 4. Анализ переписки и обход диалогов папки =====

  function buildFallbackAnalysis() {
    return {
      status: 'waiting',
      statusLabel: 'Ждёт ответа',
      score: 30,
      category: 'Низкая',
      confidence: 0.5,
      summary: 'Анализ недоступен: фоновый скрипт не ответил.',
      reason: 'Не удалось проанализировать переписку',
      positive: [],
      negative: [],
      objections: [],
      rejectionReason: null,
      nextAction: 'Повторить анализ позже',
      probability: null,
      source: 'local'
    };
  }

  async function requestAnalysis(client) {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'CRM_ANALYZE_DIALOG', client });
      if (response && response.analysis) return response.analysis;
    } catch (error) {
      console.warn('[CRM Messenger] Background не вернул анализ:', (error && error.message) || error);
    }
    return null;
  }

  async function processDialog(item, context) {
    // skipOpen = true: диалог уже открыт (переанализ по прямой ссылке /im/convo/<peerId>).
    const opened = context && context.skipOpen === true ? true : await openDialog(item);
    if (!opened) {
      console.warn('[CRM Messenger] Не удалось открыть диалог:', item.name);
      return { skipped: true, reason: 'open-failed' };
    }

    const historyContainer = findHistoryContainer();
    const historyState = await loadFullHistory(historyContainer);
    // Имя собеседника — из шапки открытого диалога.
    const peerName = getPeerNameFromHeader() || item.name || '';
    const messages = collectMessages(historyContainer, peerName);
    const incomingSignature = buildIncomingSignature(messages);
    const incomingCount = messages.filter((message) => message.outgoing !== true).length;
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;

    const clients = await getClients();
    const existing = clients.find((client) => client && client.peerId === item.peerId);

    // Новых входящих сообщений не появилось — не перезаписываем уже проанализированный диалог.
    // force = true (кнопка ↻) — принудительный переанализ именно этого клиента.
    const forceReanalyze = Boolean(context && context.force === true);
    if (!forceReanalyze && existing && existing.status && existing.incomingSignature === incomingSignature) {
      await upsertClient({
        peerId: item.peerId,
        name: peerName || item.name,
        dialogUrl: item.url,
        lastSeenAt: Date.now(),
        history_complete: historyState.complete
      });
      return { skipped: true, reason: 'no-new-incoming', client: existing };
    }

    const analysis = (await requestAnalysis({
      peerId: item.peerId,
      name: peerName || item.name,
      dialogUrl: item.url,
      messages,
      history_complete: historyState.complete
    })) || buildFallbackAnalysis();

    // В хранилище держим последние 200 сообщений на диалог, чтобы не упереться в квоту chrome.storage.
    const storedMessages = messages.length > 200 ? messages.slice(-200) : messages;
    const record = {
      peerId: item.peerId,
      name: peerName || item.name,
      dialogUrl: item.url,
      messages: storedMessages,
      messagesCount: messages.length,
      incomingCount,
      incomingSignature,
      history_complete: historyState.complete,
      historyIterations: historyState.iterations,
      lastMessageAt: resolveLastMessageAt(messages),
      lastDirection: lastMessage ? (lastMessage.direction === 'outgoing' ? 'outgoing' : 'incoming') : null,
      lastDaysAgo: lastMessage && Number.isFinite(Number(lastMessage.daysAgo)) ? Number(lastMessage.daysAgo) : null,
      analyzedAt: Date.now(),
      lastSeenAt: Date.now(),
      ...analysis
    };
    await upsertClient(record);

    // Авто-перенос: ТОЛЬКО отказ с высокой уверенностью (включая «молчунов» старше 7 дней).
    // Молчание до 7 дней и нейтральные ответы не трогаем.
    // Этап 1 (во время обхода «Фриланса»): запоминаем диалог и убираем его из текущей папки
    // через пункт меню «Убрать из папки». Добавление в папку отказавшихся — этап 2 после обхода.
    const alreadyMoved = Boolean(existing && existing.folderMoved === true) || record.folderMoved === true;
    if (context.autoMove && record.status === 'rejected' && Number(record.confidence) >= AUTO_MOVE_MIN_CONFIDENCE && !alreadyMoved) {
      const pendingEntry = { peerId: item.peerId, name: peerName || item.name };
      const removedFromSource = await removeDialogFromCurrentFolder(pendingEntry.peerId, pendingEntry.name);
      // Во второй этап попадает только клиент, подтверждённо убранный из текущей папки.
      if (removedFromSource && !pendingMoveToRejected.some((entry) => entry.peerId === pendingEntry.peerId)) {
        pendingMoveToRejected.push(pendingEntry);
      }
      await upsertClient({
        peerId: item.peerId,
        folderMoved: false,
        folderMovedAt: null,
        folderMoveReason: removedFromSource ? 'removed-from-source-awaiting-rejected' : 'remove-from-folder-failed'
      });
      console.log('[CRM Messenger] Этап 1 (убрать из папки):', pendingEntry.name, { removedFromSource });
    }

    return { skipped: false, client: record };
  }
  // Все видимые peerId диалогов из левого списка (data-peer-id + резервные атрибуты через collectDialogItems).
  function collectVisibleDialogPeerIds() {
    const ids = new Set();
    getVisiblePeerListItems().forEach((node) => {
      const id = String((node && node.getAttribute && node.getAttribute('data-peer-id')) || '').trim();
      if (id) ids.add(id);
    });
    collectDialogItems().forEach((item) => {
      const id = String((item && item.peerId) || '').trim();
      if (id) ids.add(id);
    });
    return ids;
  }

  // Полное сканирование списка диалогов активной папки с прокруткой (для очистки CRM от несуществующих диалогов).
  // Вкладка «Все» здесь не используется — сканируется только фактическое содержимое открытой папки.
  // Учитывает виртуализацию: проход сверху вниз до подтверждённого конца списка + контрольный проход,
  // в котором новых peerId не появилось. ok === true только при полностью подтверждённом сканировании:
  // при любой неопределённости возвращается ok: false, и очистка CRM не выполняется.
  async function scanAllDialogPeerIdsForCleanup() {
    const peerIds = new Set();
    const collect = () => {
      collectVisibleDialogPeerIds().forEach((id) => peerIds.add(id));
    };
    const root = findDialogsRoot();
    if (!root) return { ok: false, peerIds, reason: 'dialogs-root-not-found' };

    const maxPasses = 3;
    const maxTotalScrolls = 400;
    const step = 600;
    const pauseMs = 200;

    let container = findDialogScrollContainer();
    if (!container) {
      // Короткий список без прокрутки: убеждаемся, что он отрисован и стабилен.
      collect();
      await pause(500);
      const beforeSize = peerIds.size;
      collect();
      if (peerIds.size === 0) return { ok: false, peerIds, reason: 'dialog-list-empty' };
      if (peerIds.size !== beforeSize) return { ok: false, peerIds, reason: 'dialog-list-unstable' };
      return { ok: true, peerIds, reason: '' };
    }

    let totalScrolls = 0;
    let confirmed = false;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      if (stopRequested) return { ok: false, peerIds, reason: 'stop-requested' };
      container = container && container.isConnected ? container : findDialogScrollContainer();
      if (!container) return { ok: false, peerIds, reason: 'scroll-container-lost' };
      const sizeBeforePass = peerIds.size;
      try {
        container.scrollTop = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
      } catch (error) {
        return { ok: false, peerIds, reason: 'scroll-reset-failed' };
      }
      await pause(400);
      collect();

      let stagnant = 0;
      let reachedBottom = false;
      while (totalScrolls < maxTotalScrolls) {
        if (stopRequested) return { ok: false, peerIds, reason: 'stop-requested' };
        container = container && container.isConnected ? container : findDialogScrollContainer();
        if (!container) return { ok: false, peerIds, reason: 'scroll-container-lost' };
        const scrolled = scrollDialogContainerBy(container, step);
        totalScrolls += 1;
        await pause(pauseMs);
        collect();
        if (!scrolled) {
          stagnant += 1;
          if (stagnant >= 2) {
            reachedBottom = true;
            break;
          }
        } else {
          stagnant = 0;
        }
      }
      // Конец списка не подтверждён (исчерпан лимит прокруток) — сканирование неполное.
      if (!reachedBottom) return { ok: false, peerIds, reason: 'scroll-limit-reached' };
      if (peerIds.size === 0) {
        // Список мог ещё не отрисоваться — одна повторная проверка после паузы, иначе отказ от очистки.
        await pause(800);
        collect();
        if (peerIds.size === 0) return { ok: false, peerIds, reason: 'dialog-list-empty' };
      }
      // Контрольный проход: список заново пройден сверху вниз, новых peerId нет — результат стабилен.
      if (pass > 0 && peerIds.size === sizeBeforePass) {
        confirmed = true;
        break;
      }
    }
    if (!confirmed) return { ok: false, peerIds, reason: 'scan-not-stable' };
    return { ok: true, peerIds, reason: '' };
  }

  // Автоматическая очистка CRM от записей клиентов, чьи диалоги отсутствуют в папке sourceFolder
  // (по умолчанию «Фриланс»). Вкладка «Все» для этой проверки НЕ используется: сканируется
  // исключительно фактическое содержимое папки sourceFolder.
  // Запускается при старте сканирования («Анализировать клиентов»).
  // Удаляет только записи с peerId, которого не оказалось после ПОЛНОГО подтверждённого сканирования
  // списка этой папки. Записи без peerId не удаляются, а помечаются для ручной проверки.
  async function cleanupMissingDialogsInCrm(sourceFolder) {
    const folderName = String(sourceFolder || '').trim() || DEFAULT_SOURCE_FOLDER;
    const summary = {
      ok: false,
      reason: '',
      folder: folderName,
      found: 0,
      removed: 0,
      needsReview: 0
    };
    await setScanState({ message: 'Проверяю существующие диалоги VK...' });

    // Этап 1: переключаемся именно на папку sourceFolder (по умолчанию «Фриланс») и подтверждаем
    // фактическую активность вкладки; вкладка «Все» не используется.
    const switched = await switchToFolderTab(folderName);
    if (!switched) {
      summary.reason = 'source-folder-not-active';
      console.warn('[CRM Messenger] Очистка CRM пропущена: папка «' + folderName + '» не открыта или активность не подтверждена');
      return summary;
    }
    const scan = await scanAllDialogPeerIdsForCleanup();
    if (!scan.ok) {
      summary.reason = scan.reason || 'scan-incomplete';
      console.warn('[CRM Messenger] Очистка CRM пропущена: сканирование папки «' + folderName + '» не завершено:', scan.reason);
      return summary;
    }
    summary.ok = true;
    summary.found = scan.peerIds.size;

    // Этап 2: сверка полученных peerId с клиентами в chrome.storage.local.
    await setScanState({ message: 'Сверяю диалоги с CRM...' });
    const clients = await getClients();
    const removedIds = new Set();
    const keptClients = [];
    let removed = 0;
    let needsReview = 0;

    clients.forEach((client) => {
      if (!client || typeof client !== 'object') {
        keptClients.push(client);
        return;
      }
      const peerId = String(client.peerId || '').trim();
      if (!peerId) {
        // Без peerId не удаляем запись по несовпадению имени — помечаем для ручной проверки.
        needsReview += 1;
        keptClients.push({
          ...client,
          needsManualCheck: true,
          needsManualCheckReason: 'peer-id-missing',
          needsManualCheckAt: Date.now()
        });
        return;
      }
      if (scan.peerIds.has(peerId)) {
        keptClients.push(client);
        return;
      }
      // В просканированной папке диалог подтверждённо отсутствует — запись подлежит удалению.
      removedIds.add(peerId);
      removed += 1;
    });

    if (removed > 0) {
      // Этап 3: очистка связанных данных только для удалённых peerId (других клиентов не затрагиваем).
      pendingMoveToRejected = (Array.isArray(pendingMoveToRejected) ? pendingMoveToRejected : [])
        .filter((entry) => {
          if (!entry) return false;
          const ids = [
            String(entry.peerId || '').trim(),
            String(entry.dialogPeerId || '').trim()
          ].filter(Boolean);
          return !ids.some((id) => removedIds.has(id));
        });
      await saveClients(keptClients);
      try {
        const state = await getStorage({ [SCAN_STATE_KEY]: {} });
        const current = state[SCAN_STATE_KEY] && typeof state[SCAN_STATE_KEY] === 'object' ? state[SCAN_STATE_KEY] : {};
        const currentPeerId = String(current.currentPeerId || '').trim();
        if (currentPeerId && removedIds.has(currentPeerId)) {
          await setScanState({ currentPeerId: null, currentName: null });
        }
      } catch (error) {
        // состояние сканирования не критично для очистки
      }
      console.log('[CRM Messenger] Очистка CRM: удалены записи без диалога VK:', Array.from(removedIds));
    } else if (needsReview > 0) {
      // Даже без удалений сохраняем пометки ручной проверки для записей без peerId.
      await saveClients(keptClients);
    }

    summary.removed = removed;
    summary.needsReview = needsReview;
    await setScanState({
      cleanupFound: summary.found,
      cleanupRemoved: summary.removed,
      cleanupNeedsReview: summary.needsReview,
      message: `Очистка завершена: найдено ${summary.found}, удалено ${summary.removed}, требуют проверки ${summary.needsReview}`
    });
    console.log('[CRM Messenger] Очистка CRM завершена:', summary);
    return summary;
  }

  async function startScan(options) {
    if (scanning) return { started: false, reason: 'already-running' };
    scanning = true;
    stopRequested = false;
    // Новый запуск обхода — сбрасываем список уже архивированных в этом сеансе страницы.
    archivedDialogPeerIds.clear();

    const settings = await getSettings();
    const opts = options && typeof options === 'object' ? options : {};
    const sourceFolder = String(opts.sourceFolder || settings.sourceFolder).trim() || DEFAULT_SOURCE_FOLDER;
    const rejectedFolder = String(opts.rejectedFolder || settings.rejectedFolder).trim() || DEFAULT_REJECTED_FOLDER;
    const autoMove = opts.autoMoveRejected === undefined ? settings.autoMoveRejected : opts.autoMoveRejected !== false;

    await setScanState({
      active: true,
      total: 0,
      processed: 0,
      analyzed: 0,
      skipped: 0,
      message: 'Открываю папку…',
      sourceFolder,
      rejectedFolder,
      error: null,
      startedAt: Date.now(),
      finishedAt: null
    });

    try {
      // Проверка актуальности CRM перед анализом: очистка выполняется исключительно по фактическому
      // содержимому папки sourceFolder (по умолчанию «Фриланс»), без использования вкладки «Все».
      // Записи удаляются только после полного подтверждённого сканирования списка этой папки.
      let dialogCleanup = null;
      try {
        dialogCleanup = await cleanupMissingDialogsInCrm(sourceFolder);
      } catch (cleanupError) {
        console.warn('[CRM Messenger] Ошибка очистки CRM от несуществующих диалогов:', cleanupError);
        dialogCleanup = { ok: false, reason: 'cleanup-error', found: 0, removed: 0, needsReview: 0 };
      }
      if (!dialogCleanup.ok) {
        console.warn('[CRM Messenger] Очистка CRM не выполнена, записи не удалялись:', dialogCleanup.reason);
        await setScanState({
          message: `Проверка диалогов VK пропущена (${dialogCleanup.reason || 'scan-incomplete'}) — CRM не изменялась`
        });
      }
      await pause(300);

      const folderOpened = await openFolder(sourceFolder);
      await setScanState({
        message: folderOpened
          ? `Папка «${sourceFolder}» открыта`
          : `Папка «${sourceFolder}» не найдена — работаю по текущему списку диалогов`
      });

      // После очистки список папки мог остаться прокрученным вниз — возвращаем его к началу,
      // чтобы ИИ-анализ начался с первых диалогов папки.
      const initialScrollContainer = findDialogScrollContainer();
      if (initialScrollContainer) {
        try {
          initialScrollContainer.scrollTop = 0;
          initialScrollContainer.dispatchEvent(new Event('scroll', { bubbles: true }));
        } catch (error) {
          // пропускаем
        }
      }
      await pause(400);

      const processedIds = new Set();
      let processed = 0;
      let analyzed = 0;
      let skipped = 0;
      let emptyAttempts = 0;
      let guard = 0;
      pendingMoveToRejected = [];

      while (!stopRequested && guard < MAX_DIALOGS_PER_RUN * 4) {
        guard += 1;
        const items = collectDialogItems();
        const nextItem = items.find((item) => !processedIds.has(item.peerId));

        if (!nextItem) {
          const scrolled = scrollDialogList();
          await pause(800);
          const afterScroll = collectDialogItems();
          const hasNew = afterScroll.some((item) => !processedIds.has(item.peerId));
          if (!hasNew) {
            emptyAttempts += 1;
            if (!scrolled || emptyAttempts >= 3) break;
            continue;
          }
          emptyAttempts = 0;
          continue;
        }

        emptyAttempts = 0;
        processedIds.add(nextItem.peerId);
        processed += 1;
        await setScanState({
          processed,
          analyzed,
          skipped,
          total: processedIds.size,
          currentPeerId: nextItem.peerId,
          currentName: nextItem.name,
          message: `Анализирую: ${nextItem.name}`
        });

        try {
          const result = await processDialog(nextItem, { sourceFolder, rejectedFolder, autoMove });
          if (result && result.skipped) skipped += 1;
          else analyzed += 1;
        } catch (error) {
          console.error('[CRM Messenger] Ошибка обработки диалога:', nextItem.name, error);
        }

        await setScanState({ processed, analyzed, skipped, total: processedIds.size });
        if (processed >= MAX_DIALOGS_PER_RUN) break;
        await pause(250);
      }

      // ЭТАП 2: обход «Фриланса» завершён — переключаемся на «Все» и добавляем
      // убранные диалоги в папку отказавшихся (пункт «Добавить в папку» есть только там).
      if (pendingMoveToRejected.length > 0) {
        const pendingToMove = pendingMoveToRejected.slice();
        await setScanState({
          message: `Переношу в папку «${rejectedFolder}»: ${pendingToMove.length} диалогов`
        });
        const moveSummary = await movePendingDialogsToRejected(pendingToMove, rejectedFolder);
        console.log('[CRM Messenger] Итог переноса в папку отказавшихся:', moveSummary);
      }

      await setScanState({
        active: false,
        total: processedIds.size,
        processed,
        analyzed,
        skipped,
        currentPeerId: null,
        currentName: null,
        message: stopRequested ? 'Остановлено пользователем' : `Готово: обработано ${processed} диалогов`,
        finishedAt: Date.now()
      });
      return { started: true, processed, analyzed, skipped, cleanup: dialogCleanup };
    } catch (error) {
      console.error('[CRM Messenger] Ошибка обхода диалогов:', error);
      await setScanState({
        active: false,
        message: 'Ошибка обхода диалогов',
        error: (error && error.message) || String(error),
        finishedAt: Date.now()
      });
      return { started: true, error: (error && error.message) || String(error) };
    } finally {
      scanning = false;
    }
  }

  async function manualMoveByPeerId(message) {
    const settings = await getSettings();
    const sourceFolder = String((message && message.sourceFolder) || settings.sourceFolder).trim() || DEFAULT_SOURCE_FOLDER;
    const rejectedFolder = String((message && message.rejectedFolder) || settings.rejectedFolder).trim() || DEFAULT_REJECTED_FOLDER;
    const peerId = String((message && message.peerId) || '').trim();
    if (!peerId) return { moved: false, reason: 'peer-id-missing' };

    const item = collectDialogItems().find((dialog) => dialog.peerId === peerId);
    if (!item) return { moved: false, reason: 'dialog-not-found' };

    await openDialog(item);
    const result = await moveDialogToFolder(item, sourceFolder, rejectedFolder);
    if (result.moved) {
      await upsertClient({
        peerId,
        folderMoved: true,
        folderMovedAt: Date.now(),
        folderMoveReason: ''
      });
      // Автоматическое архивирование: изолировано, ошибка не влияет на результат переноса.
      // Проверка папки и архивирование выполняются внутри archiveDialogAfterMove с общим дедлайном.
      try {
        const archiveResult = await archiveDialogAfterMove({ peerId, name: item.name }, peerId, item.name, rejectedFolder);
        result.archived = archiveResult.archived === true;
        if (!result.archived) result.archiveReason = archiveResult.reason || '';
      } catch (error) {
        result.archived = false;
        result.archiveReason = 'archive-error';
        console.warn('[CRM Messenger] Ошибка шага архивирования (перенос выполнен):', item.name || peerId, error);
        try {
          closeContextMenu();
        } catch (innerError) {
          // пропускаем
        }
      }
    }
    return result;
  }
  // Диалог уже открыт в текущей вкладке (URL вида /im/convo/<peerId>).
  function isDialogOpenForPeer(peerId) {
    const id = String(peerId || '').trim();
    if (!id) return false;
    const url = String(location.href || '');
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`/im/convo/${escaped}(?:[/?#]|$)`).test(url);
  }

  // Убирает видимый в списке диалог из текущей папки через пункт «Убрать из папки» (simulateRealClick).
  // Во вкладке «Все» этого пункта нет — возвращает 'no-folder-menu' (значит, этап 1 не нужен).
  async function tryRemoveVisibleDialogFromFolder(peerId, name) {
    const listItem = findDialogListItem(peerId);
    if (!listItem) return 'not-found';
    try {
      listItem.scrollIntoView({ block: 'center' });
    } catch (error) {
      // пропускаем
    }
    const menuOpened = await openMenuForListItem(listItem);
    if (!menuOpened) return 'menu-not-found';
    const removeItem = findMenuItemByLabel('Убрать из папки');
    if (!removeItem) {
      closeContextMenu();
      return 'no-folder-menu';
    }
    try {
      simulateRealClick(removeItem);
    } catch (error) {
      closeContextMenu();
      return 'remove-failed';
    }
    await pause(500);
    console.log('[CRM Messenger] Убран из текущей папки перед переносом:', name || peerId);
    return 'removed';
  }

  // Одиночный переанализ клиента (кнопка ↻ на карточке): переходим в исходную папку,
  // находим диалог прокруткой по точному peerId (без поиска ВКонтакте), открываем его
  // через simulateRealClick и запускаем принудительный ИИ-переанализ только этого клиента.
  async function reanalyzeClientByPeerId(message) {
    if (scanning || transferInProgress) return { ok: false, reason: 'already-running' };
    const peerId = String((message && message.peerId) || '').trim();
    const fallbackName = String((message && message.name) || '').trim();
    if (!peerId) return { ok: false, reason: 'peer-id-missing' };
    transferInProgress = true;
    try {
      const settings = await getSettings();
      const dialogUrl = String((message && message.dialogUrl) || `https://vk.com/im/convo/${peerId}`).trim();
      // Ожидаемое имя клиента: из карточки CRM (message), иначе из chrome.storage.local.
      let name = fallbackName;
      if (!name) {
        const clients = await getClients();
        const storedClient = clients.find((client) => client && String(client.peerId || '').trim() === peerId);
        if (storedClient) name = String(storedClient.name || '').trim();
      }
      const sourceFolder = String((message && message.sourceFolder) || settings.sourceFolder).trim() || DEFAULT_SOURCE_FOLDER;
      const rejectedFolder = String((message && message.rejectedFolder) || settings.rejectedFolder).trim() || DEFAULT_REJECTED_FOLDER;

      await setScanState({
        active: true,
        message: `Переанализ: открываю папку «${sourceFolder}»`,
        currentPeerId: peerId,
        currentName: name || `Диалог ${peerId}`,
        error: null,
        startedAt: Date.now(),
        finishedAt: null
      });
      scanning = true;
      stopRequested = false;

      // Этап 1: переходим на вкладку исходной папки через simulateRealClick + пауза 800 мс.
      await switchToFolderTab(sourceFolder);
      await pause(400);

      // Этап 2: быстрая прокрутка списка сверху вниз (шаг 600 px, пауза 200 мс) по [data-peer-id="${peerId}"].
      let listItem = findExactPeerDialogElement(peerId);
      if (!listItem) {
        listItem = await findDialogByPeerIdScroll(peerId, { step: 600, pauseMs: 200, maxScrolls: 200 });
      }
      if (listItem && listItem.isConnected) {
        try {
          listItem.scrollIntoView({ block: 'center' });
        } catch (error) {
          // пропускаем
        }
        await pause(200);
        listItem = findExactPeerDialogElement(peerId) || listItem;
      }
      if (!listItem || !listItem.isConnected) {
        await setScanState({
          active: false,
          message: `Диалог «${name || peerId}» не найден в папке «${sourceFolder}»`,
          currentPeerId: null,
          currentName: null,
          error: 'dialog-not-found',
          finishedAt: Date.now()
        });
        return { ok: false, reason: 'dialog-not-found', message: `Диалог не найден в папке «${sourceFolder}»` };
      }

      // Этап 3: открываем конкретный диалог через simulateRealClick и сверяем фактическое имя в шапке.
      const verification = await openAndVerifyDialog(listItem, { peerId, name });
      if (!verification.ok) {
        const reasonMessage = `Не удалось подтвердить собеседника «${name || peerId}»: имя в открытом диалоге не совпало или недоступно`;
        console.warn('[CRM Messenger] Переанализ отменён — идентификация не пройдена:', name || peerId, verification.reason, verification.headerName);
        await setScanState({
          active: false,
          message: reasonMessage,
          currentPeerId: null,
          currentName: null,
          error: verification.reason || 'identification-failed',
          finishedAt: Date.now()
        });
        return { ok: false, reason: verification.reason || 'identification-failed', message: reasonMessage };
      }

      // Ждём появления ленты сообщений открытого и проверенного диалога.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (findHistoryContainer()) break;
        await pause(300);
      }
      await pause(500);

      const parsed = parseDialogItem(listItem) || {};
      const rawHeaderName = getPeerNameFromHeader();
      const item = {
        peerId,
        name: rawHeaderName || name || parsed.name || `Диалог ${peerId}`,
        url: parsed.url || dialogUrl || `https://vk.com/im/convo/${peerId}`,
        element: listItem,
        link: parsed.link || listItem
      };

      await setScanState({
        message: `Переанализ: ${item.name}`,
        currentPeerId: peerId,
        currentName: item.name
      });

      // Этап 4: диалог уже открыт и проверен — принудительный ИИ-переанализ именно этого клиента (skipOpen).
      const result = await processDialog(item, {
        sourceFolder,
        rejectedFolder,
        autoMove: false,
        force: true,
        skipOpen: true
      });
      await setScanState({
        active: false,
        message: `Переанализ выполнен: ${item.name}`,
        currentPeerId: null,
        currentName: null,
        finishedAt: Date.now()
      });
      return {
        ok: true,
        skipped: Boolean(result && result.skipped),
        reason: (result && result.reason) || '',
        client: (result && result.client) || null
      };
    } catch (error) {
      console.error('[CRM Messenger] Ошибка переанализа диалога:', fallbackName || peerId, error);
      await setScanState({
        active: false,
        message: 'Ошибка переанализа диалога',
        error: (error && error.message) || String(error),
        finishedAt: Date.now()
      });
      return { ok: false, reason: (error && error.message) || 'error' };
    } finally {
      scanning = false;
      transferInProgress = false;
    }
  }

  // Этап А: очередь клиентов-отказов из chrome.storage.local (peerId, точное имя, статус, folderMoved).
  // Уже перенесённые (folderMoved === true) пропускаются. Поиск ВКонтакте не используется.
  async function buildRejectedMoveQueue(message) {
    const storedClients = await getClients();
    const requested = Array.isArray(message && message.clients) ? message.clients : [];
    const source = requested.length > 0
      ? requested.map((client) => {
        const peerId = String((client && client.peerId) || '').trim();
        const stored = peerId
          ? storedClients.find((item) => item && String(item.peerId || '').trim() === peerId)
          : null;
        return stored || client;
      })
      : storedClients.filter((client) => client && String(client.status || '').trim() === 'rejected');

    const queue = [];
    const seenKeys = new Set();
    source.forEach((client) => {
      if (!client) return;
      const peerId = String(client.peerId || '').trim();
      const name = String(client.name || '').trim();
      if (!peerId && !name) return;
      if (client.folderMoved === true) return; // уже перенесён — пропускаем
      if (!peerId && String(client.status || '').trim() !== 'rejected') return;
      const key = peerId || `name:${normalizeName(name)}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      // Подтверждение предыдущего запуска: диалог уже убран из «Фриланс» и ждёт добавления в папку отказавшихся.
      const previouslyRemoved = String(client.folderMoveReason || '').trim() === 'removed-from-source-awaiting-rejected';
      queue.push({
        peerId,
        name,
        dialogPeerId: peerId,
        stageOneDone: previouslyRemoved,
        previouslyRemoved,
        identified: previouslyRemoved,
        moved: false
      });
    });
    const nameCounts = new Map();
    queue.forEach((entry) => {
      const normalized = normalizeName(entry.name);
      if (!normalized) return;
      nameCounts.set(normalized, (nameCounts.get(normalized) || 0) + 1);
    });
    queue.forEach((entry) => {
      const normalized = normalizeName(entry.name);
      // Клиент без peerId с неуникальным именем — идентификация неоднозначна, ничего не переносим.
      entry.ambiguousName = !entry.peerId && Boolean(normalized) && (nameCounts.get(normalized) || 0) > 1;
    });
    return queue;
  }

  // Массовый перенос всех отказавшихся клиентов (кнопка «Перенести отказавшихся»).
  // Строго два последовательных этапа:
  //   Этап 1/2: вкладка «Фриланс» (с подтверждением активности) → прокрутка (шаг 600 px, пауза 200 мс) →
  //     открытие диалога → сверка peerId и имени в шапке → «Убрать из папки» → проверка исчезновения → прогресс;
  //   Этап 2/2: вкладка «Все» — только после завершения этапа 1/2 (или подтверждения, что клиент уже убран
  //     из «Фриланс» при предыдущем запуске) → поиск по peerId → повторная сверка имени → «Добавить в папку» → folderMoved = true.
  // Поисковая строка ВКонтакте не используется.
  async function moveRejectedClientsBulk(message) {
    if (scanning || transferInProgress) {
      return { ok: false, reason: 'already-running', total: 0, moved: 0, failed: 0, unidentified: 0, removedFromSource: 0, remaining: 0 };
    }
    transferInProgress = true;
    let queue = [];
    try {
      // Новый запуск переноса — сбрасываем список уже архивированных в этом сеансе страницы.
      archivedDialogPeerIds.clear();
      const settings = await getSettings();
      const sourceFolder = String((message && message.sourceFolder) || settings.sourceFolder).trim() || DEFAULT_SOURCE_FOLDER;
      const rejectedFolder = String((message && message.rejectedFolder) || settings.rejectedFolder).trim() || DEFAULT_REJECTED_FOLDER;
      queue = await buildRejectedMoveQueue(message);
      if (queue.length === 0) {
        transferInProgress = false;
        return { ok: true, total: 0, moved: 0, failed: 0, unidentified: 0, removedFromSource: 0, remaining: 0 };
      }

      scanning = true;
      stopRequested = false;
      const firstPendingEntry = queue.find((entry) => !entry.stageOneDone && !entry.ambiguousName) || null;
      await setScanState({
        active: true,
        total: queue.length,
        processed: queue.filter((entry) => entry.stageOneDone).length,
        analyzed: 0,
        skipped: 0,
        currentPeerId: firstPendingEntry ? (firstPendingEntry.peerId || null) : null,
        currentName: firstPendingEntry ? (firstPendingEntry.name || null) : null,
        message: firstPendingEntry
          ? `Этап 1/2: Ищу во вкладке «${sourceFolder}»: ${firstPendingEntry.name || firstPendingEntry.peerId}`
          : `Этап 1/2: клиенты очереди ранее убраны из «${sourceFolder}» — перехожу к этапу 2/2`,
        sourceFolder,
        rejectedFolder,
        error: null,
        startedAt: Date.now(),
        finishedAt: null
      });

      // Этап 1/2: переключаемся именно на вкладку «Фриланс» и ждём подтверждения её активности.
      // Пока вкладка не подтверждена, поиск и действия со списком не начинаем (во «Все» не переходим).
      let removedFromSource = 0;
      const switchedToSource = await switchToFolderTab(sourceFolder);
      if (!switchedToSource) {
        console.warn('[CRM Messenger] Не удалось подтвердить активность вкладки исходной папки:', sourceFolder);
        await setScanState({
          active: false,
          currentPeerId: null,
          currentName: null,
          message: `Этап 1/2 остановлен: вкладка «${sourceFolder}» не активна — во вкладку «Все» не перехожу, ничего не изменено`,
          error: 'source-folder-tab-not-active',
          finishedAt: Date.now()
        });
        return { ok: false, reason: 'source-folder-tab-not-active', total: queue.length, moved: 0, failed: queue.length, unidentified: 0, removedFromSource: 0, remaining: queue.length };
      }
      await pause(400);

      // Прокрутка левого списка сверху вниз шагами 600 px (пауза 200 мс).
      // Нельзя переносить диалог только по позиции в списке — перед действием диалог открывается
      // и сверяется фактическое имя собеседника в шапке.

      let scrollContainer = findDialogScrollContainer();
      if (scrollContainer) {
        try {
          scrollContainer.scrollTop = 0;
          scrollContainer.dispatchEvent(new Event('scroll', { bubbles: true }));
        } catch (error) {
          // пропускаем
        }
      }
      await pause(600);
      let stagnant = 0;
      const scanStep = 600;
      const scanPauseMs = 200;
      const maxScanScrolls = 200;
      const attemptedDialogIds = new Set();
      const pendingEntries = () => queue.filter((entry) => !entry.stageOneDone && !entry.ambiguousName);

      for (let scrollIndex = 0; scrollIndex <= maxScanScrolls; scrollIndex += 1) {
        if (stopRequested) break;
        if (pendingEntries().length === 0) break;
        const visibleItems = getVisiblePeerListItems();
        let listChanged = false;
        for (const rawItem of visibleItems) {
          if (stopRequested) break;
          if (!rawItem || !rawItem.isConnected) continue;
          const itemPeerId = String(rawItem.getAttribute('data-peer-id') || '').trim();
          if (!itemPeerId || attemptedDialogIds.has(itemPeerId)) continue;
          const visibleName = normalizeName(extractDialogName(rawItem));
          const candidate = pendingEntries().find((entry) => {
            if (entry.peerId) return entry.peerId === itemPeerId;
            return Boolean(visibleName) && visibleName === normalizeName(entry.name);
          });
          if (!candidate) continue;
          attemptedDialogIds.add(itemPeerId);
          await setScanState({
            processed: queue.filter((entry) => entry.stageOneDone).length,
            currentPeerId: candidate.peerId || itemPeerId,
            currentName: candidate.name,
            message: `Этап 1/2: Ищу во вкладке «${sourceFolder}»: ${candidate.name || itemPeerId}`
          });
          // Актуальный элемент после прокрутки: старые DOM-элементы могли перерисоваться.
          const freshItem = findExactPeerDialogElement(itemPeerId) || (rawItem.isConnected ? rawItem : null);
          if (!freshItem) continue;
          // Обязательное открытие диалога и проверка фактического имени собеседника в шапке.
          const verification = await openAndVerifyDialog(freshItem, { peerId: candidate.peerId || '', name: candidate.name });
          if (!verification.ok) {
            // Неоднозначная идентификация — ничего не переносим, идём дальше.
            console.warn('[CRM Messenger] Идентификация не пройдена, диалог не переношу:', candidate.name || itemPeerId, verification.reason, verification.headerName);
            continue;
          }
          const dialogPeerId = String(verification.peerId || itemPeerId).trim();
          candidate.dialogPeerId = dialogPeerId;
          candidate.identified = true;

          // Этап 1/2 (шаг 8): удаление из папки «Фриланс» только после успешной идентификации.
          await setScanState({
            processed: queue.filter((entry) => entry.stageOneDone).length,
            currentPeerId: candidate.peerId || dialogPeerId,
            currentName: candidate.name,
            message: `Этап 1/2: Удаляю из папки «${sourceFolder}»: ${candidate.name || dialogPeerId}`
          });
          let status = 'failed';
          try {
            const outcome = await withCrmTimeout(
              removeVisibleDialogFromSource(dialogPeerId, candidate.name),
              STAGE2_CLIENT_TIMEOUT_MS
            );
            if (outcome && !outcome.timedOut && !outcome.error) {
              status = outcome.value || 'failed';
            } else {
              closeContextMenu();
            }
          } catch (error) {
            console.warn('[CRM Messenger] Ошибка удаления из папки:', candidate.name || dialogPeerId, error);
            closeContextMenu();
          }
          closeContextMenu();
          if (status === 'removed') {
            removedFromSource += 1;
            candidate.stageOneDone = true;
            listChanged = true;
            // Сохраняем промежуточный прогресс после каждого подтверждённого удаления из папки.
            if (candidate.peerId) {
              await upsertClient({
                peerId: candidate.peerId,
                folderMoved: false,
                folderMovedAt: null,
                folderMoveReason: 'removed-from-source-awaiting-rejected'
              });
            }
            console.log('[CRM Messenger] Этап 1/2: убран из папки:', candidate.name || dialogPeerId);
            await setScanState({
              processed: queue.filter((entry) => entry.stageOneDone).length,
              currentPeerId: candidate.peerId || dialogPeerId,
              currentName: candidate.name,
              message: `Этап 1/2: убран из папки «${sourceFolder}»: ${candidate.name || dialogPeerId}`
            });
          } else {
            console.warn('[CRM Messenger] VK не подтвердил удаление из папки:', candidate.name || dialogPeerId, status);
          }
          await pause(350);
        }

        if (stopRequested) break;
        if (pendingEntries().length === 0) break;
        // После удаления позиции в списке изменились — читаем актуальный список без прокрутки.
        if (listChanged) {
          await pause(400);
          continue;
        }
        scrollContainer = scrollContainer && scrollContainer.isConnected ? scrollContainer : findDialogScrollContainer();
        if (!scrollContainer) break;
        const scrolled = scrollDialogContainerBy(scrollContainer, scanStep);
        await pause(scanPauseMs);
        if (!scrolled) {
          stagnant += 1;
          if (stagnant >= 3) break;
        } else {
          stagnant = 0;
        }
      }

      // Этап 2/2: переходим во вкладку «Все» только для клиентов, подтверждённых на этапе 1/2:
      // убранных из «Фриланс» в этом запуске либо подтверждённо убранных при предыдущем запуске.
      // Клиенты, не прошедшие этап 1/2, во вкладке «Все» не ищутся (обычный поиск не запускается).
      const stageTwoQueue = queue
        .filter((entry) => entry.stageOneDone && Boolean(entry.dialogPeerId || entry.peerId))
        .map((entry) => ({
          peerId: entry.peerId,
          dialogPeerId: entry.dialogPeerId || entry.peerId,
          name: entry.name
        }));
      const stageOnePending = queue.filter((entry) => !entry.stageOneDone).length;
      let summary = { moved: 0, failed: 0, unidentified: 0, timedOut: 0, remaining: 0 };
      if (stageTwoQueue.length > 0) {
        await setScanState({
          message: `Этап 1/2 завершён (убрано из «${sourceFolder}»: ${removedFromSource}, не подтверждено: ${stageOnePending}). Этап 2/2: перехожу во вкладку «Все»`
        });
        // movePendingDialogsToRejected сам проверяет активность вкладки «Все» перед поиском.
        summary = await movePendingDialogsToRejected(stageTwoQueue, rejectedFolder);
      } else {
        await setScanState({
          message: `Этап 1/2 не дал подтверждённых удалений из «${sourceFolder}» — во вкладку «Все» не перехожу`
        });
      }
      // Успешно перенесённые — только клиенты этапа 2/2, не оставшиеся в очереди после подтверждения VK.
      const failedIds = new Set();
      if (stageTwoQueue.length > 0) {
        (Array.isArray(pendingMoveToRejected) ? pendingMoveToRejected : []).forEach((item) => {
          const id = String((item && (item.dialogPeerId || item.peerId)) || '').trim();
          if (id) failedIds.add(id);
        });
      }
      queue.forEach((entry) => {
        if (!entry.stageOneDone) return;
        const id = String(entry.dialogPeerId || entry.peerId || '').trim();
        if (id && !failedIds.has(id)) entry.moved = true;
      });
      // Не подтверждённые на этапе 1/2 или не перенесённые на этапе 2/2 остаются в очереди для продолжения.
      pendingMoveToRejected = queue
        .filter((entry) => !entry.moved)
        .map((entry) => ({ peerId: entry.peerId, dialogPeerId: entry.dialogPeerId || entry.peerId, name: entry.name }));

      const moved = summary.moved || 0;
      const remaining = Math.max(0, queue.length - moved);
      const unidentified = queue.filter((entry) => !entry.moved && (!entry.identified || entry.ambiguousName)).length;
      const result = {
        ok: true,
        total: queue.length,
        removedFromSource,
        moved,
        failed: remaining,
        unidentified,
        remaining,
        timedOut: summary.timedOut || 0
      };
      await setScanState({
        active: false,
        total: result.total,
        processed: result.total - result.remaining,
        analyzed: result.moved,
        skipped: result.unidentified,
        currentPeerId: null,
        currentName: null,
        message: `Готово: всего ${result.total}, перенесено ${result.moved}, не идентифицировано ${result.unidentified}, осталось ${result.remaining}${removedFromSource ? ` (убрано из «${sourceFolder}»: ${removedFromSource})` : ''}`,
        finishedAt: Date.now()
      });
      console.log('[CRM Messenger] Массовый перенос отказавшихся:', result);
      return result;
    } catch (error) {
      console.error('[CRM Messenger] Ошибка массового переноса отказавшихся:', error);
      await setScanState({
        active: false,
        message: 'Ошибка массового переноса отказавшихся',
        error: (error && error.message) || String(error),
        finishedAt: Date.now()
      });
      return { ok: false, reason: (error && error.message) || String(error), total: queue.length, moved: 0, failed: queue.length, unidentified: 0, removedFromSource: 0, remaining: queue.length };
    } finally {
      scanning = false;
      transferInProgress = false;
    }
  }

  // ===== 5. Команды от popup / background =====

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object' || typeof message.action !== 'string') return false;

    if (message.action === 'CRM_PING') {
      sendResponse({ ok: true, page: 'vk-messenger', scanning, url: location.href });
      return false;
    }

    if (message.action === 'CRM_START_SCAN') {
      if (scanning) {
        sendResponse({ started: false, reason: 'already-running' });
        return false;
      }
      startScan(message.options || {}).catch((error) => {
        console.error('[CRM Messenger] Критическая ошибка сканирования:', error);
      });
      sendResponse({ started: true });
      return false;
    }

    if (message.action === 'CRM_STOP_SCAN') {
      stopRequested = true;
      sendResponse({ stopped: true });
      return false;
    }

    if (message.action === 'CRM_MOVE_TO_REJECTED') {
      manualMoveByPeerId(message)
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ moved: false, reason: (error && error.message) || 'error' }));
      return true;
    }

    if (message.action === 'CRM_REANALYZE_CLIENT') {
      reanalyzeClientByPeerId(message)
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ ok: false, reason: (error && error.message) || 'error' }));
      return true;
    }

    if (message.action === 'CRM_MOVE_REJECTED_BULK') {
      if (scanning || transferInProgress) {
        sendResponse({ ok: false, reason: 'already-running', total: 0, moved: 0, failed: 0, unidentified: 0, removedFromSource: 0, remaining: 0 });
        return false;
      }
      moveRejectedClientsBulk(message).catch((error) => {
        console.error('[CRM Messenger] Критическая ошибка массового переноса:', error);
      });
      sendResponse({
        ok: true,
        started: true,
        total: Array.isArray(message.clients) ? message.clients.length : 0
      });
      return false;
    }

    return false;
  });

  console.log('[CRM Messenger] Контент-скрипт вкладки «Клиенты» загружен');
})();
