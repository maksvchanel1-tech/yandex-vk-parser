const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hasUncheckedCards(checkedSet) {
  return Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'))
    .some((card) => {
      const id = card.getAttribute('data-id');
      return id && !checkedSet.has(id);
    });
}

function getRealScrollContainer() {
  const startingElement = document.querySelector('.search-snippet-view__body[data-id]')
    || document.querySelector('.search-list-view__list');

  for (let element = startingElement; element; element = element.parentElement) {
    if (element.scrollHeight > element.clientHeight + 50) return element;
  }

  const scrollContainers = Array.from(document.querySelectorAll('.scroll__container'))
    .filter((element) => element.scrollHeight > element.clientHeight + 50)
    .sort((first, second) => second.scrollHeight - first.scrollHeight);

  return scrollContainers[0] || null;
}

function signalScroll(box) {
  box.dispatchEvent(new Event('scroll', { bubbles: true }));
  box.dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true }));
}

function sendBackgroundMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function scrollListForMoreResults(checkedSet, initialCards) {
  const box = getRealScrollContainer();
  if (!box) {
    console.warn('[Parser] Не найден реальный контейнер списка');
    await sleep(500);
    return true;
  }

  const cards = initialCards.length
    ? initialCards
    : Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'));
  const lastCard = cards[cards.length - 1];
  if (lastCard) lastCard.scrollIntoView({ behavior: 'smooth', block: 'end' });
  box.scrollBy({ top: 400, behavior: 'smooth' });
  signalScroll(box);
  await sleep(500);

  if (hasUncheckedCards(checkedSet)) {
    console.log('[Parser] Обнаружены новые непроверенные карточки после прокрутки');
  } else {
    console.log('[Parser] Непроверенных карточек пока нет, продолжаю плавную прокрутку для ленивой загрузки');
  }
  return true;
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

    // Обрабатываем карточки только в списке, не покидая страницу поиска.
    if (url.includes('/search/') || url.includes('text=')) {
      await sleep(1000);

      // Находим все карточки в списке
      const cards = Array.from(document.querySelectorAll('.search-snippet-view__body[data-id]'));
      const nextCard = cards.find((card) => !checkedSet.has(card.getAttribute('data-id')));

      if (nextCard) {
        const id = nextCard.getAttribute('data-id');
        checkedSet.add(id);
        await chrome.storage.local.set({ checkedIds: Array.from(checkedSet) });

        const organizationLink = nextCard.querySelector('a[href*="/maps/org/"]');
        const organizationUrl = organizationLink?.href;
        console.log('[Parser] Обрабатываю карточку в фоновой вкладке:', { id, organizationUrl });

        if (organizationUrl) {
          try {
            const result = await sendBackgroundMessage({ action: 'PARSE_ORG_CARD', url: organizationUrl });
            console.log('[Parser] Результат фоновой проверки:', result);
          } catch (error) {
            console.warn('[Parser] Фоновая проверка карточки не удалась:', error);
          }
        } else {
          console.log('[Parser] Прямая ссылка организации в карточке не найдена');
        }

        const scrollBox = getRealScrollContainer();
        if (scrollBox) {
          scrollBox.scrollBy({ top: 400, behavior: 'smooth' });
          signalScroll(scrollBox);
          await sleep(500);
        }
        continue;
      } else {
        // Видимые карточки закончились — скроллим левый список вниз
        const moreResultsFound = await scrollListForMoreResults(checkedSet, cards);
        if (!moreResultsFound) continue;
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
