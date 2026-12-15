const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hasUncheckedCards(checkedSet) {
  return Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'))
    .some((card) => {
      const id = card.getAttribute('data-id');
      return id && !checkedSet.has(id);
    });
}

async function scrollListForMoreResults(scrollBox, checkedSet, initialCards) {
  const maxAdditionalAttempts = 4;

  for (let attempt = 0; attempt <= maxAdditionalAttempts; attempt += 1) {
    const cards = attempt === 0
      ? initialCards
      : Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'));
    const lastCard = cards[cards.length - 1];

    if (lastCard) {
      lastCard.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }

    scrollBox.scrollTop += 1000;
    scrollBox.dispatchEvent(new Event('scroll', { bubbles: true }));
    scrollBox.dispatchEvent(new WheelEvent('wheel', { deltaY: 800, bubbles: true }));

    const isInitialScroll = attempt === 0;
    const waitTime = isInitialScroll ? 2200 : 2000;
    console.log(`[Parser] Скролл списка ${attempt + 1}/${maxAdditionalAttempts + 1}, ожидание ${waitTime} мс`);
    await sleep(waitTime);

    if (hasUncheckedCards(checkedSet)) {
      console.log('[Parser] Обнаружены новые непроверенные карточки после прокрутки');
      return true;
    }

    if (attempt < maxAdditionalAttempts) {
      console.log(`[Parser] Новых data-id пока нет, повторная попытка ${attempt + 1}/${maxAdditionalAttempts}`);
    }
  }

  console.log('Список полностью пройден');
  await chrome.storage.local.set({ autoStart: false });
  return false;
}

// Главный цикл запускается сам при загрузке и работает по состоянию из storage
async function loop() {
  while (true) {
    const state = await chrome.storage.local.get({
      autoStart: false,
      checkedIds: [],
      leads: []
    });

    if (!state.autoStart) {
      await sleep(800);
      continue;
    }

    const url = window.location.href;
    const checkedSet = new Set(state.checkedIds);

    // СЦЕНАРИЙ 1: Мы внутри открытой карточки организации (/maps/org/)
    if (url.includes('/maps/org/')) {
      console.log('[Parser] Открыта карточка организации, анализирую...');
      await sleep(1200);

      // Если есть кнопка "Подробнее об организации", жмём её, чтобы раскрыть все ссылки
      const moreBtn = Array.from(document.querySelectorAll('button, a, div[role="button"]'))
        .find((el) => el.textContent && el.textContent.trim() === 'Подробнее об организации');
      if (moreBtn) {
        moreBtn.click();
        await sleep(800);
      }

      const organizationPanel = document.querySelector('.business-card-view')
        || document.querySelector('.sidebar-view._name_orgpage');
      const allLinks = organizationPanel ? Array.from(organizationPanel.querySelectorAll('a[href]')) : [];

      // Ищем ссылку на группу/страницу ВК (исключая кнопки репоста share.php)
      const vkEl = allLinks.find((a) => {
        const href = a.href.toLowerCase();
        return (href.includes('https://vk.com') || href.includes('vk.ru/')) && !href.includes('share.php');
      });

      // Ищем наличие сайта: блок business-urls-view ИЛИ ссылка с aria-label="Сайт"
      const siteEl = organizationPanel?.querySelector('.business-urls-view a[href], a[aria-label="Сайт"], a[aria-label*="сайт" i]');

      const heading = organizationPanel?.querySelector('h1.orgpage-header-view__header')
        || document.querySelector('.business-card-view h1');
      const name = heading?.textContent.trim() || '';
      const searchText = new URLSearchParams(window.location.search).get('text') || '';
      const normalizedName = name.toLocaleLowerCase('ru').replace(/\s+/g, ' ').trim();
      const normalizedQuery = searchText.toLocaleLowerCase('ru').replace(/\s+/g, ' ').trim();
      const isSearchQueryName = normalizedName && normalizedQuery && normalizedName === normalizedQuery;

      console.log(`[Parser] ${name || 'Заголовок организации не найден'} -> ВК: ${vkEl ? vkEl.href : 'НЕТ'} | Сайт: ${siteEl ? 'ЕСТЬ' : 'НЕТ'}`);

      if (organizationPanel && heading && name && !isSearchQueryName && vkEl && !siteEl) {
        const vkUrl = vkEl.href;
        const alreadySaved = state.leads.some((l) => l.vkUrl === vkUrl);
        if (!alreadySaved) {
          const updatedLeads = [{ name, vkUrl, visited: false, vkChecked: false }, ...state.leads];
          await chrome.storage.local.set({ leads: updatedLeads });
          console.log('[Parser] + ДОБАВЛЕНО В БАЗУ:', name);
        }
      } else if (!heading || !name || isSearchQueryName) {
        console.log('[Parser] Карточка пропущена: заголовок отсутствует или совпадает с поисковым запросом');
      }

      // Возвращаемся назад в список результатов
      console.log('[Parser] Возвращаюсь к списку...');
      window.history.back();
      await sleep(1500);
      continue;
    }

    // СЦЕНАРИЙ 2: Мы на странице со списком результатов (/search/)
    if (url.includes('/search/') || url.includes('text=')) {
      await sleep(1000);

      // Находим все карточки в списке
      const cards = Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'));
      const nextCard = cards.find((card) => !checkedSet.has(card.getAttribute('data-id')));

      if (nextCard) {
        const id = nextCard.getAttribute('data-id');
        checkedSet.add(id);
        await chrome.storage.local.set({ checkedIds: Array.from(checkedSet) });

        console.log('[Parser] Кликаю по карточке ID:', id);
        nextCard.scrollIntoView({ block: 'center' });
        await sleep(300);

        // Кликаем по ссылке или заголовку внутри карточки
        const clickTarget =
          nextCard.querySelector('a[href*="/maps/org/"]') ||
          nextCard.querySelector('.search-business-snippet-view__title') ||
          nextCard;

        clickTarget.click();
        await sleep(1500);
        continue;
      } else {
        // Видимые карточки закончились — скроллим левый список вниз
        const scrollBox =
          document.querySelector('.scroll__container') ||
          document.querySelector('.search-list-view__list');

        if (scrollBox) {
          const moreResultsFound = await scrollListForMoreResults(scrollBox, checkedSet, cards);
          if (!moreResultsFound) continue;
        } else {
          await sleep(1000);
        }
      }
    }

    await sleep(600);
  }
}

// Слушаем кнопки из popup.js на случай ручного старта/стопа
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'START') {
    chrome.storage.local.set({ autoStart: true });
  }
  if (msg.action === 'STOP') {
    chrome.storage.local.set({ autoStart: false });
  }
});

loop();
