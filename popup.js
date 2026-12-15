const cityInput = document.getElementById('city');
const nicheInput = document.getElementById('niche');
const leadsElement = document.getElementById('leads');
const countElement = document.getElementById('count');
const statusElement = document.getElementById('status');

function setStatus(message) {
  statusElement.textContent = message;
}

function getLeads() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ leads: [] }, (result) => {
      resolve(Array.isArray(result.leads) ? result.leads : []);
    });
  });
}

function saveLeads(leads) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ leads }, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function renderLeads() {
  const leads = await getLeads();
  leadsElement.replaceChildren();
  countElement.textContent = String(leads.length);

  if (leads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Пока ничего не найдено';
    leadsElement.append(empty);
    return;
  }

  leads.forEach((lead, index) => {
    const card = document.createElement('article');
    card.className = lead.visited ? 'lead visited' : 'lead';

    const name = document.createElement('div');
    name.className = 'lead-name';
    name.textContent = lead.name || 'Компания без названия';

    const actions = document.createElement('div');
    actions.className = 'lead-actions';

    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.textContent = lead.visited ? 'Открыть ВК повторно' : 'Открыть ВК';
    openButton.addEventListener('click', async () => {
      if (!lead.vkUrl) return;
      await chrome.tabs.create({ url: lead.vkUrl });
      const currentLeads = await getLeads();
      const current = currentLeads.find((item) => item.vkUrl === lead.vkUrl);
      if (current) {
        current.visited = true;
        await saveLeads(currentLeads);
        await renderLeads();
      }
    });

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.textContent = 'Копировать заход';
    copyButton.addEventListener('click', async () => {
      const companyName = lead.name || 'ваш магазин';
      const message = `Здравствуйте, увидел ваш магазин ${companyName}. Подскажите, пожалуйста, рассматриваете ли вы сотрудничество по продвижению во ВКонтакте? Буду рад коротко рассказать, чем могу быть полезен.`;
      try {
        await navigator.clipboard.writeText(message);
        setStatus('Сообщение скопировано');
      } catch (error) {
        setStatus('Не удалось скопировать сообщение');
      }
    });

    actions.append(openButton, copyButton);
    card.append(name, actions);
    card.dataset.index = String(index);
    leadsElement.append(card);
  });
}

document.getElementById('start').addEventListener('click', async () => {
  const city = cityInput.value.trim();
  const niche = nicheInput.value.trim();
  if (!city || !niche) {
    setStatus('Введите город и сферу');
    return;
  }

  try {
    await new Promise((resolve, reject) => {
      chrome.storage.local.set({ autoStart: true, city, niche }, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });

    const url = `https://yandex.ru/maps/?mode=search&text=${encodeURIComponent(`${city} ${niche}`)}`;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      if (tab.url?.includes('/search/')) {
        const response = await sendTabMessage(tab.id, { action: 'START' });
        setStatus(response?.status === 'started' ? 'Парсер запущен на текущей странице' : 'Парсер уже работает');
        return;
      }

      let alreadyOnSearch = false;
      try {
        const currentUrl = new URL(tab.url);
        alreadyOnSearch = currentUrl.origin === 'https://yandex.ru'
          && currentUrl.pathname.startsWith('/maps')
          && currentUrl.searchParams.get('mode') === 'search'
          && currentUrl.searchParams.get('text') === `${city} ${niche}`;
      } catch (error) {
        alreadyOnSearch = false;
      }

      if (!alreadyOnSearch) await chrome.tabs.update(tab.id, { url });
    } else {
      await chrome.tabs.create({ url });
    }
    setStatus('Поиск готов, парсер запускается автоматически');
  } catch (error) {
    setStatus('Не удалось запустить парсер на этой странице');
  }
});

document.getElementById('stop').addEventListener('click', async () => {
  try {
    await new Promise((resolve, reject) => {
      chrome.storage.local.set({ autoStart: false }, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });

    const tabs = await chrome.tabs.query({ url: 'https://yandex.ru/maps/*' });
    await Promise.all(tabs.filter((tab) => tab.id).map((tab) => sendTabMessage(tab.id, { type: 'STOP' }).catch(() => null)));
    setStatus('Парсер остановлен');
  } catch (error) {
    setStatus('Не удалось остановить парсер');
  }
});

document.getElementById('clear').addEventListener('click', async () => {
  try {
    await saveLeads([]);
    await renderLeads();
    setStatus('База очищена');
  } catch (error) {
    setStatus('Не удалось очистить базу');
  }
});

chrome.storage.local.get({ city: '', niche: '' }, (result) => {
  cityInput.value = result.city || '';
  nicheInput.value = result.niche || '';
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.leads) renderLeads();
});

renderLeads();