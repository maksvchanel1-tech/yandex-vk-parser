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

  function collectMessageNodes(container) {
    if (!container) return [];
    const selectors = [
      '[data-message-id]',
      '[id^="message-"]',
      '[data-testid="message"]',
      '[class*="MessageItem"]',
      '.im-mess',
      '[class*="message-item"]'
    ];
    const nodes = [];
    selectors.forEach((selector) => {
      try {
        container.querySelectorAll(selector).forEach((node) => nodes.push(node));
      } catch (error) {
        // пропускаем
      }
    });
    const unique = Array.from(new Set(nodes)).filter(isVisible);
    const topLevel = unique.filter((element) => !unique.some((other) => other !== element && other.contains(element)));
    topLevel.sort((first, second) => {
      if (first === second) return 0;
      // eslint-disable-next-line no-bitwise
      return first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return topLevel;
  }

  function detectOutgoing(node, textElement, container) {
    const inspect = (element) => {
      let current = element;
      for (let level = 0; current && level < 4; level += 1, current = current.parentElement) {
        const classText = String(current.getAttribute && current.getAttribute('class') || '');
        const dataTestId = String(current.getAttribute && current.getAttribute('data-testid') || '');
        const marker = `${classText} ${dataTestId}`;
        if (/--out\b|--out_|outgoing|is-out|--own|--sent/i.test(marker)) return true;
        if (/--in\b|--in_|incoming|is-in|--received/i.test(marker)) return false;
      }
      return null;
    };

    const byClass = inspect(node);
    if (byClass !== null) return byClass;
    const byTextClass = inspect(textElement);
    if (byTextClass !== null) return byTextClass;

    // Геометрия: исходящие «пузыри» прижаты к правому краю ленты.
    try {
      const target = textElement || node;
      const box = target.getBoundingClientRect();
      const area = (container || document.body).getBoundingClientRect();
      if (box.width === 0 || area.width === 0) return false;
      return (box.left + box.width / 2) > (area.left + area.width / 2);
    } catch (error) {
      return false;
    }
  }

  function parseMessageNode(node, container) {
    const textSelectors = ['[class*="MessageText"]', '[class*="text" i]', '.im_msg_text', '[data-testid*="text"]'];
    let textElement = null;
    for (const selector of textSelectors) {
      try {
        const candidate = node.querySelector(selector);
        if (candidate && textOf(candidate)) {
          textElement = candidate;
          break;
        }
      } catch (error) {
        // пропускаем
      }
    }

    let text = textOf(textElement || node);
    text = text.replace(/\s*\d{1,2}:\d{2}$/, '').trim();
    if (!text) return null;

    const outgoing = detectOutgoing(node, textElement, container);
    const timeInfo = extractTimeLabel(node);
    const rawId = node.getAttribute('data-message-id') || node.id || '';

    return {
      id: String(rawId || ''),
      text,
      outgoing,
      timeLabel: timeInfo.text,
      datetime: timeInfo.datetime
    };
  }

  function collectMessages(container) {
    const nodes = collectMessageNodes(container);
    const messages = [];
    const seen = new Set();
    nodes.forEach((node) => {
      const message = parseMessageNode(node, container);
      if (!message) return;
      const dedupeKey = message.id
        ? `${message.outgoing ? 'o' : 'i'}:id:${message.id}`
        : `${message.outgoing ? 'o' : 'i'}:${message.timeLabel}:${message.text}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      messages.push(message);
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
    let previousCount = collectMessageNodes(container).length;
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
      const currentCount = collectMessageNodes(container).length;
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
    try {
      const target = item.link || item.element;
      target.click();
    } catch (error) {
      return false;
    }
    await pause(900);
    return true;
  }

  function buildIncomingSignature(messages) {
    return messages
      .filter((message) => message.outgoing !== true)
      .map((message) => `${message.timeLabel || ''}|${message.text}`)
      .join('\n');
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
      menuItem.click();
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
        box.click();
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

  async function moveDialogToFolder(item, sourceFolder, rejectedFolder) {
    const menuOpened = await openFolderMenu(item);
    if (!menuOpened) {
      console.warn('[CRM Messenger] Не найдено меню «Добавить в папку» для диалога:', item && item.name);
      return { moved: false, addedToRejected: false, removedFromSource: false, reason: 'menu-not-found' };
    }

    const submenuOpened = await openAddToFolderSubmenu();
    if (!submenuOpened) {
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
    const opened = await openDialog(item);
    if (!opened) {
      console.warn('[CRM Messenger] Не удалось открыть диалог:', item.name);
      return { skipped: true, reason: 'open-failed' };
    }

    const historyContainer = findHistoryContainer();
    const historyState = await loadFullHistory(historyContainer);
    const messages = collectMessages(historyContainer);
    const incomingSignature = buildIncomingSignature(messages);
    const incomingCount = messages.filter((message) => message.outgoing !== true).length;

    const clients = await getClients();
    const existing = clients.find((client) => client && client.peerId === item.peerId);

    // Новых входящих сообщений не появилось — не перезаписываем уже проанализированный диалог.
    if (existing && existing.status && existing.incomingSignature === incomingSignature) {
      await upsertClient({
        peerId: item.peerId,
        name: item.name,
        dialogUrl: item.url,
        lastSeenAt: Date.now(),
        history_complete: historyState.complete
      });
      return { skipped: true, reason: 'no-new-incoming', client: existing };
    }

    const analysis = (await requestAnalysis({
      peerId: item.peerId,
      name: item.name,
      dialogUrl: item.url,
      messages,
      history_complete: historyState.complete
    })) || buildFallbackAnalysis();

    // В хранилище держим последние 200 сообщений на диалог, чтобы не упереться в квоту chrome.storage.
    const storedMessages = messages.length > 200 ? messages.slice(-200) : messages;
    const record = {
      peerId: item.peerId,
      name: item.name,
      dialogUrl: item.url,
      messages: storedMessages,
      messagesCount: messages.length,
      incomingCount,
      incomingSignature,
      history_complete: historyState.complete,
      historyIterations: historyState.iterations,
      lastMessageAt: resolveLastMessageAt(messages),
      analyzedAt: Date.now(),
      lastSeenAt: Date.now(),
      ...analysis
    };
    await upsertClient(record);

    // Авто-перенос: ТОЛЬКО отказ с высокой уверенностью. Молчание и нейтральные ответы не трогаем.
    if (context.autoMove && record.status === 'rejected' && Number(record.confidence) >= AUTO_MOVE_MIN_CONFIDENCE && !record.folderMoved) {
      const moveResult = await moveDialogToFolder(item, context.sourceFolder, context.rejectedFolder);
      await upsertClient({
        peerId: item.peerId,
        folderMoved: moveResult.moved === true,
        folderMovedAt: moveResult.moved ? Date.now() : null,
        folderMoveReason: moveResult.reason || ''
      });
      console.log('[CRM Messenger] Перенос в папку отказавшихся:', item.name, moveResult);
    }

    return { skipped: false, client: record };
  }
  async function startScan(options) {
    if (scanning) return { started: false, reason: 'already-running' };
    scanning = true;
    stopRequested = false;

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
      const folderOpened = await openFolder(sourceFolder);
      await setScanState({
        message: folderOpened
          ? `Папка «${sourceFolder}» открыта`
          : `Папка «${sourceFolder}» не найдена — работаю по текущему списку диалогов`
      });

      const processedIds = new Set();
      let processed = 0;
      let analyzed = 0;
      let skipped = 0;
      let emptyAttempts = 0;
      let guard = 0;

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
      return { started: true, processed, analyzed, skipped };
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
    }
    return result;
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

    return false;
  });

  console.log('[CRM Messenger] Контент-скрипт вкладки «Клиенты» загружен');
})();
