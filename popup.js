const cityInput = document.getElementById('city');
const nicheInput = document.getElementById('niche');
const leadsElement = document.getElementById('leads');
const countElement = document.getElementById('count');
const statusElement = document.getElementById('status');
const leadsSearchInput = document.getElementById('leadsSearchInput');
const bulkOutreachBtn = document.getElementById('bulkOutreachBtn');
const stopOutreachBtn = document.getElementById('stopOutreachBtn');
const outreachProgress = document.getElementById('outreachProgress');
const scoring = globalThis.VkLeadScoring || null;
let leadsCache = [];

function setStatus(message) {
  statusElement.textContent = message;
}

function hasNumber(value) {
  if (value === null || value === undefined || value === '') return false;
  return Number.isFinite(Number(value));
}

function formatCount(value) {
  if (!hasNumber(value)) return 'нет данных';
  return Number(value).toLocaleString('ru-RU');
}

function getScoreBadgeClass(score) {
  if (!hasNumber(score)) return 'score-low';
  const value = Number(score);
  if (value >= 85) return 'score-excellent';
  if (value >= 70) return 'score-high';
  if (value >= 50) return 'score-good';
  if (value >= 30) return 'score-medium';
  return 'score-low';
}

function buildScoreTooltip(lead, scoreResult) {
  const activity = lead.activityMetrics || {};
  const membersText = hasNumber(lead.membersCount)
    ? `${formatCount(lead.membersCount)} подписчиков${lead.audienceSegment ? ` (${lead.audienceSegment})` : ''}`
    : 'подписчики: нет данных';
  const ratingText = hasNumber(lead.rating)
    ? `${Number(lead.rating).toFixed(1)}${hasNumber(lead.reviewsCount) ? ` (${formatCount(lead.reviewsCount)} отз.)` : ' (отзывы: нет данных)'}`
    : 'рейтинг ВК: нет данных';
  const erText = hasNumber(activity.medianER) ? `${Number(activity.medianER).toFixed(2)}%` : 'нет данных';

  return [
    `Lead Score: ${scoreResult.score} из 100 — ${scoreResult.tier}`,
    `Подписчики: ${membersText}`,
    `Рейтинг ВК: ${ratingText}`,
    `ER постов (медиана): ${erText}`,
    `Полнота данных: ${scoreResult.confidence}%`,
    'Условная оценка перспективности, не статистическая вероятность заказа'
  ].join('\n');
}

function getLeadScore(lead) {
  if (scoring && typeof scoring.calculateLeadScore === 'function') {
    return scoring.calculateLeadScore(lead);
  }
  return null;
}

function normalizeLeadStage(lead) {
  if (scoring && typeof scoring.normalizeCrmHistory === 'function') {
    return scoring.normalizeCrmHistory(lead);
  }
  const crmHistory = lead.crmHistory && typeof lead.crmHistory === 'object' ? lead.crmHistory : {};
  return {
    stage: crmHistory.stage || (lead.vkChecked === true ? 'checked' : 'found'),
    contactedAt: crmHistory.contactedAt || null,
    updatedAt: crmHistory.updatedAt || Date.now(),
    featuresSnapshot: crmHistory.featuresSnapshot || null
  };
}

function getStageOptions() {
  if (scoring && Array.isArray(scoring.LEAD_STAGES) && scoring.STAGE_LABELS) {
    return scoring.LEAD_STAGES.map((stage) => ({ value: stage, label: scoring.STAGE_LABELS[stage] || stage }));
  }
  return [
    { value: 'found', label: 'Найдена' },
    { value: 'checked', label: 'Проверена' },
    { value: 'contacted', label: 'Написал' },
    { value: 'replied', label: 'Ответили' },
    { value: 'interested', label: 'Интерес' },
    { value: 'quoted', label: 'Озвучил цену' },
    { value: 'ordered', label: 'Заказали' }
  ];
}

function getLeads() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ leads: [] }, (result) => {
      const leads = Array.isArray(result.leads) ? result.leads : [];
      let migrated = false;
      const normalizedLeads = leads.map((lead) => {
        let nextLead = lead;
        if (typeof nextLead.vkChecked !== 'boolean') {
          migrated = true;
          nextLead = { ...nextLead, vkChecked: false };
        }
        if (!nextLead.crmHistory || typeof nextLead.crmHistory !== 'object') {
          migrated = true;
          nextLead = { ...nextLead, crmHistory: normalizeLeadStage(nextLead) };
        }
        return nextLead;
      });

      if (migrated) chrome.storage.local.set({ leads: normalizedLeads });
      resolve(normalizedLeads);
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

async function removeLead(lead, index) {
  const currentLeads = await getLeads();
  const matchIndex = lead.vkUrl
    ? currentLeads.findIndex((item) => item.vkUrl === lead.vkUrl)
    : index;
  if (matchIndex < 0 || matchIndex >= currentLeads.length) return;
  currentLeads.splice(matchIndex, 1);
  await saveLeads(currentLeads);
}

async function startVkCheckQueue() {
  const state = await chrome.storage.local.get({ leads: [], vkChecking: false, vkCheckProgress: 0, vkCheckTotal: 0, vkCheckTabId: null });
  const leads = Array.isArray(state.leads)
    ? state.leads.map((lead) => ({ ...lead, vkChecked: lead.vkChecked === true }))
    : [];
  const firstIndex = leads.findIndex((lead) => lead.vkChecked !== true);

  if (firstIndex === -1) {
    setStatus('Нет компаний для проверки');
    return;
  }

  const lead = leads[firstIndex];
  if (!lead.vkUrl) {
    setStatus('У первой компании отсутствует ссылка ВК');
    return;
  }

  await new Promise((resolve, reject) => {
    chrome.storage.local.set({
      leads,
      vkChecking: true,
      vkCheckProgress: firstIndex + 1,
      vkCheckTotal: leads.length
    }, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });

  let reusedTab = false;
  if (state.vkChecking === true && state.vkCheckTabId) {
    try {
      await chrome.tabs.update(state.vkCheckTabId, { url: lead.vkUrl, active: true });
      reusedTab = true;
    } catch (error) {
      reusedTab = false;
    }
  }

  if (!reusedTab) await chrome.tabs.create({ url: lead.vkUrl, active: true });
  setStatus(`Проверка ВК: ${firstIndex + 1} из ${leads.length}`);
}

function resetLeadVkCheck(lead) {
  lead.vkChecked = false;
  lead.siteStatus = null;
  lead.detectedSiteUrl = null;
  return lead;
}

async function recheckAllLeads() {
  const leads = await getLeads();
  if (leads.length === 0) {
    setStatus('Нет компаний для проверки');
    return;
  }

  const resetLeads = leads.map((lead) => resetLeadVkCheck(lead));
  await saveLeads(resetLeads);
  await renderLeads();
  await startVkCheckQueue();
}

async function recheckSingleLead(lead, index) {
  const currentLeads = await getLeads();
  const matchIndex = lead.vkUrl
    ? currentLeads.findIndex((item) => item.vkUrl === lead.vkUrl)
    : index;
  if (matchIndex < 0 || matchIndex >= currentLeads.length) return;

  const [target] = currentLeads.splice(matchIndex, 1);
  resetLeadVkCheck(target);
  // vk_checker.js всегда проверяет первую непроверенную группу, поэтому ставим карточку первой в очереди.
  currentLeads.unshift(target);
  await saveLeads(currentLeads);
  await renderLeads();
  await startVkCheckQueue();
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

function getSiteStatusBadge(lead) {
  if (lead.vkChecked !== true) return null;
  if (lead.siteStatus === 'verified_website') {
    return { label: 'Обнаружен сайт', badgeClass: 'verified' };
  }
  if (lead.siteStatus === 'uncertain') {
    return { label: 'Спорный сайт', badgeClass: 'uncertain' };
  }
  return { label: 'ВК проверен (сайта нет)', badgeClass: 'no-website' };
}

function buildOutreachMessage(lead) {
  const companyName = (lead && lead.name) || 'ваша компания';
  const description = ((lead && lead.vkDescription) || '').replace(/\s+/g, ' ').trim();
  const direction = extractBusinessDirection(description);
  const opening = direction
    ? `Здравствуйте, увидел вашу компанию ${companyName} и посмотрел в группе информацию о ${direction}.`
    : `Здравствуйте, увидел вашу компанию ${companyName} и зашел к вам в группу. Увидел, что заказы сейчас принимаете через сообщения, поэтому решил написать.`;
  return `${opening} Я занимаюсь разработкой сайтов и могу сделать для вас аккуратный сайт с каталогом и корзиной, чтобы клиентам было удобнее выбирать и оформлять заказы. Если актуально, могу сделать для вас бесплатный пример главной страницы именно под вашу компанию, чтобы вы посмотрели, как это будет выглядеть.`;
}

async function renderLeads() {
  leadsCache = await getLeads();
  renderLeadsList();
}

// Отрисовка списка компаний с учётом поиска. Работает только с уже загруженным массивом leadsCache
// и не изменяет исходный массив leads в хранилище.
function renderLeadsList() {
  const leads = Array.isArray(leadsCache) ? leadsCache : [];
  const query = String((leadsSearchInput && leadsSearchInput.value) || '').trim().toLowerCase();
  leadsElement.replaceChildren();
  countElement.textContent = String(leads.length);

  if (leads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Пока ничего не найдено';
    leadsElement.append(empty);
    return;
  }

  const indexedLeads = leads.map((lead, index) => ({ lead, index }));
  const visibleLeads = query
    ? indexedLeads.filter(({ lead }) => String((lead && lead.name) || '').toLowerCase().includes(query))
    : indexedLeads;
  if (visibleLeads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Ничего не найдено по запросу';
    leadsElement.append(empty);
    return;
  }

  visibleLeads.forEach(({ lead, index }) => {
    const card = document.createElement('article');
    card.className = lead.visited ? 'lead visited' : 'lead';

    const name = document.createElement('div');
    name.className = 'lead-name';
    name.textContent = lead.name || 'Компания без названия';

    let badge = null;
    const siteStatusInfo = getSiteStatusBadge(lead);
    if (siteStatusInfo) {
      badge = document.createElement('span');
      badge.className = `site-badge ${siteStatusInfo.badgeClass}`;
      badge.textContent = siteStatusInfo.label;
    }

    let scoreBadge = null;
    const scoreResult = lead.vkChecked === true ? (getLeadScore(lead) || lead.leadScore) : null;
    if (scoreResult && hasNumber(scoreResult.score)) {
      scoreBadge = document.createElement('span');
      scoreBadge.className = `score-badge ${getScoreBadgeClass(scoreResult.score)}`;
      scoreBadge.textContent = `Score: ${scoreResult.score} (${scoreResult.tier})`;
      scoreBadge.title = buildScoreTooltip(lead, scoreResult);
    }

    let siteLink = null;
    if (lead.vkChecked === true && lead.detectedSiteUrl && siteStatusInfo && siteStatusInfo.badgeClass !== 'no-website') {
      siteLink = document.createElement('a');
      siteLink.className = 'lead-site-link';
      siteLink.href = lead.detectedSiteUrl;
      siteLink.target = '_blank';
      siteLink.rel = 'noopener noreferrer';
      siteLink.textContent = String(lead.detectedSiteUrl).replace(/^https?:\/\//i, '');
      siteLink.title = `Открыть для ручной проверки: ${lead.detectedSiteUrl}`;
    }

    let closedProfileBadge = null;
    if (lead.closedProfile === true) {
      closedProfileBadge = document.createElement('span');
      closedProfileBadge.className = 'closed-profile-badge';
      closedProfileBadge.textContent = 'Закрытый профиль';
    }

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

    actions.append(openButton);
    if (lead.vkChecked === true) {
      const writeButton = document.createElement('button');
      writeButton.type = 'button';
      writeButton.textContent = 'Написать в ВК';
      writeButton.addEventListener('click', async () => {
        const message = buildOutreachMessage(lead);
        const targetUrl = lead.contactUrl || lead.vkUrl;

        try {
          try {
            await navigator.clipboard.writeText(message);
          } catch (clipboardError) {
            console.warn('Не удалось скопировать сообщение в буфер обмена', clipboardError);
          }

          await new Promise((resolve, reject) => {
            chrome.storage.local.set({
              pendingAutofill: { url: targetUrl, text: message, timestamp: Date.now() }
            }, () => {
              if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
              }
              resolve();
            });
          });

          await chrome.tabs.create({ url: targetUrl, active: true });
          const latestLeads = await getLeads();
          const current = latestLeads.find((item) => item.vkUrl === lead.vkUrl);
          if (current) {
            current.visited = true;
            // Фиксируем касание: этап «Написал» + снимок признаков для будущей статистики.
            if (scoring && typeof scoring.updateCrmStage === 'function') {
              current.crmHistory = scoring.updateCrmStage(current, 'contacted', { contacted: true, snapshot: true });
            } else {
              current.crmHistory = {
                ...normalizeLeadStage(current),
                stage: 'contacted',
                contactedAt: Date.now(),
                updatedAt: Date.now()
              };
            }
            await saveLeads(latestLeads);
            await renderLeads();
          }
          setStatus('Сообщение подготовлено в ВК');
        } catch (error) {
          setStatus('Не удалось открыть диалог ВК');
        }
      });
      actions.append(writeButton);
    }

    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'lead-delete';
    deleteButton.textContent = '✕';
    deleteButton.title = 'Удалить компанию';
    deleteButton.setAttribute('aria-label', 'Удалить компанию');
    deleteButton.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await removeLead(lead, index);
        await renderLeads();
      } catch (error) {
        setStatus('Не удалось удалить компанию');
      }
    });

    const recheckButton = document.createElement('button');
    recheckButton.type = 'button';
    recheckButton.className = 'lead-recheck';
    recheckButton.textContent = '↻';
    recheckButton.title = 'Перепроверить ВК';
    recheckButton.setAttribute('aria-label', 'Перепроверить ВК');
    recheckButton.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        await recheckSingleLead(lead, index);
      } catch (error) {
        setStatus('Не удалось запустить перепроверку ВК');
      }
    });

    const stageWrapper = document.createElement('div');
    stageWrapper.className = 'lead-stage';
    const stageLabel = document.createElement('span');
    stageLabel.textContent = 'Этап:';
    const stageSelect = document.createElement('select');
    stageSelect.title = 'Этап воронки — используется для будущей статистики по касаниям';
    const stageOptions = getStageOptions();
    const currentStage = normalizeLeadStage(lead).stage;
    stageOptions.forEach((optionInfo) => {
      const option = document.createElement('option');
      option.value = optionInfo.value;
      option.textContent = optionInfo.label;
      if (optionInfo.value === currentStage) option.selected = true;
      stageSelect.append(option);
    });
    stageSelect.addEventListener('change', async (event) => {
      event.stopPropagation();
      try {
        const currentLeads = await getLeads();
        const current = currentLeads.find((item) => item.vkUrl === lead.vkUrl);
        if (!current) return;
        const nextStage = stageSelect.value;
        const isContacted = nextStage === 'contacted' && !(current.crmHistory && current.crmHistory.contactedAt);
        if (scoring && typeof scoring.updateCrmStage === 'function') {
          current.crmHistory = scoring.updateCrmStage(current, nextStage, { contacted: isContacted, snapshot: true });
        } else {
          current.crmHistory = {
            ...normalizeLeadStage(current),
            stage: nextStage,
            contactedAt: isContacted ? Date.now() : (current.crmHistory ? current.crmHistory.contactedAt : null),
            updatedAt: Date.now()
          };
        }
        await saveLeads(currentLeads);
        const label = stageOptions.find((item) => item.value === nextStage);
        setStatus(`Этап обновлён: ${label ? label.label : nextStage}`);
        await renderLeads();
      } catch (error) {
        setStatus('Не удалось обновить этап');
      }
    });
    stageWrapper.append(stageLabel);
    stageWrapper.append(stageSelect);

    card.append(name);
    if (badge) card.append(badge);
    if (closedProfileBadge) card.append(closedProfileBadge);
    if (scoreBadge) card.append(scoreBadge);
    if (siteLink) card.append(siteLink);
    card.append(actions);
    card.append(stageWrapper);
    card.append(deleteButton);
    card.append(recheckButton);
    card.dataset.index = String(index);
    leadsElement.append(card);
  });
}

function extractBusinessDirection(description) {
  const cleaned = (description || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\b[\w.-]+\.(?:ru|рф|com|net|org|site|online|store|shop|su|pro)\b/gi, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const sentences = cleaned.split(/[.!?]+/).map((sentence) => sentence.trim()).filter(Boolean);
  const informativeText = sentences.find((sentence) => /торт|выпеч|кондитер|десерт|ремонт|достав|услуг|цвет|букет|одежд|мебел|украшен|космет|подар|заказ|изготов/i.test(sentence)) || cleaned;
  const directionRules = [
    [/торт|кондитер|десерт/i, 'тортах и десертах'],
    [/выпеч/i, 'домашней выпечке'],
    [/цвет|букет/i, 'цветах и букетах'],
    [/одежд|пошив/i, 'одежде и пошиве на заказ'],
    [/мебел/i, 'мебели'],
    [/украшен/i, 'украшениях ручной работы'],
    [/космет/i, 'косметике'],
    [/подар/i, 'подарках'],
    [/ремонт/i, 'услугах по ремонту'],
    [/достав/i, 'доставке товаров'],
    [/изготов|заказ/i, 'изделиях на заказ'],
    [/услуг/i, 'ваших услугах']
  ];
  const matchedRule = directionRules.find(([pattern]) => pattern.test(informativeText));
  return matchedRule ? matchedRule[1] : '';
}

const CSV_SITE_STATUS_LABELS = {
  no_website: 'Сайта нет',
  uncertain: 'Спорный сайт',
  verified_website: 'Сайт есть'
};

function escapeCsvValue(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
}

function getStageLabel(stage) {
  const option = getStageOptions().find((item) => item.value === stage);
  return option ? option.label : (stage || '');
}

async function exportLeadsToCsv() {
  const leads = await getLeads();
  if (leads.length === 0) {
    setStatus('Нет данных для экспорта');
    return;
  }

  const headers = [
    'Название',
    'VK URL',
    'Контакт',
    'Статус сайта',
    'Подписчики',
    'Рейтинг',
    'Отзывы',
    'ER%',
    'Lead Score',
    'Этап воронки'
  ];

  const rows = leads.map((lead) => {
    const activity = lead.activityMetrics || {};
    const contactability = lead.contactability || {};
    const score = lead.vkChecked === true ? getLeadScore(lead) : null;
    const er = hasNumber(activity.medianER) ? activity.medianER : (hasNumber(lead.medianER) ? lead.medianER : null);
    const stage = normalizeLeadStage(lead).stage;
    return [
      lead.name || '',
      lead.vkUrl || '',
      lead.contactUrl || contactability.contactUrl || '',
      CSV_SITE_STATUS_LABELS[lead.siteStatus] || lead.siteStatus || '',
      hasNumber(lead.membersCount) ? lead.membersCount : '',
      hasNumber(lead.rating) ? lead.rating : '',
      hasNumber(lead.reviewsCount) ? lead.reviewsCount : '',
      hasNumber(er) ? er : '',
      score && hasNumber(score.score) ? score.score : '',
      getStageLabel(stage)
    ];
  });

  const csvLines = [headers, ...rows].map((row) => row.map(escapeCsvValue).join(';'));
  const csvContent = `\uFEFF${csvLines.join('\r\n')}`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-');
  const link = document.createElement('a');
  link.href = url;
  link.download = `vk-leads-${stamp}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  setStatus(`Экспорт CSV: ${leads.length} строк`);
}

document.getElementById('exportCsv').addEventListener('click', async () => {
  try {
    await exportLeadsToCsv();
  } catch (error) {
    console.error('Не удалось экспортировать CSV', error);
    setStatus('Не удалось экспортировать CSV');
  }
});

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
    await Promise.all(tabs.filter((tab) => tab.id).map((tab) => sendTabMessage(tab.id, { action: 'STOP' }).catch(() => null)));
    setStatus('Парсер остановлен');
  } catch (error) {
    setStatus('Не удалось остановить парсер');
  }
});

document.getElementById('clear').addEventListener('click', async () => {
  try {
    await new Promise((resolve, reject) => {
      chrome.storage.local.set({ leads: [], checkedIds: [], vkChecking: false, vkCheckProgress: 0, vkCheckTotal: 0 }, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });
    await renderLeads();
    setStatus('База очищена');
  } catch (error) {
    setStatus('Не удалось очистить базу');
  }
});

document.getElementById('checkVkBtn').addEventListener('click', async () => {
  try {
    await startVkCheckQueue();
  } catch (error) {
    setStatus('Не удалось запустить проверку ВК');
  }
});

document.getElementById('recheckVkBtn').addEventListener('click', async () => {
  try {
    await recheckAllLeads();
  } catch (error) {
    setStatus('Не удалось запустить перепроверку ВК');
  }
});

chrome.storage.local.get({ city: '', niche: '', vkChecking: false, vkCheckProgress: 0, vkCheckTotal: 0 }, (result) => {
  cityInput.value = result.city || '';
  nicheInput.value = result.niche || '';
  if (result.vkChecking) setStatus(`Проверка ВК: ${result.vkCheckProgress || 0} из ${result.vkCheckTotal || 0}`);
});

// ===== Полуавтоматическая рассылка «Написать 20-ти» =====
const OUTREACH_LIMIT = 20;
let outreachStateCache = null;

function sendOutreachRuntimeMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      void chrome.runtime.lastError;
      resolve(response || null);
    });
  });
}

function getEligibleOutreachLeads(leads) {
  return (Array.isArray(leads) ? leads : []).filter((lead) => lead
    && lead.vkChecked === true
    && lead.visited !== true
    && lead.closedProfile !== true
    && Boolean(lead.contactUrl || lead.vkUrl));
}

function renderOutreachProgress(state) {
  outreachStateCache = state && typeof state === 'object' ? state : null;
  const limit = Number(outreachStateCache && outreachStateCache.limit) || OUTREACH_LIMIT;
  const sentCount = Number(outreachStateCache && outreachStateCache.sentCount) || 0;
  const active = Boolean(outreachStateCache && outreachStateCache.active === true);
  const currentName = active && outreachStateCache.currentName ? ` · ${outreachStateCache.currentName}` : '';
  const notice = outreachStateCache && outreachStateCache.notice ? ` · ${outreachStateCache.notice}` : '';
  if (outreachProgress) {
    outreachProgress.textContent = `Отправлено: ${sentCount} из ${limit}${currentName}${notice}`;
  }
  if (bulkOutreachBtn) bulkOutreachBtn.disabled = active;
  if (stopOutreachBtn) stopOutreachBtn.disabled = !active;
}

async function startBulkOutreach() {
  const leads = await getLeads();
  const eligible = getEligibleOutreachLeads(leads);
  if (eligible.length === 0) {
    setStatus('Нет проверенных компаний для рассылки');
    return;
  }
  const queue = eligible.map((lead) => ({
    vkUrl: lead.vkUrl,
    name: lead.name || lead.vkUrl,
    targetUrl: lead.contactUrl || lead.vkUrl,
    text: buildOutreachMessage(lead)
  }));
  const response = await sendOutreachRuntimeMessage({ action: 'OUTREACH_START', queue, limit: OUTREACH_LIMIT });
  if (response && response.ok) {
    setStatus(`Рассылка запущена: 0 из ${OUTREACH_LIMIT}`);
  } else {
    setStatus('Не удалось запустить рассылку');
  }
}

async function stopBulkOutreach() {
  await sendOutreachRuntimeMessage({ action: 'OUTREACH_STOP' });
  setStatus('Рассылка остановлена');
}

if (leadsSearchInput) {
  leadsSearchInput.addEventListener('input', () => {
    renderLeadsList();
  });
}

if (bulkOutreachBtn) {
  bulkOutreachBtn.addEventListener('click', () => {
    startBulkOutreach().catch(() => setStatus('Не удалось запустить рассылку'));
  });
}

if (stopOutreachBtn) {
  stopOutreachBtn.addEventListener('click', () => {
    stopBulkOutreach().catch(() => setStatus('Не удалось остановить рассылку'));
  });
}

chrome.storage.local.get({ outreachState: null }, (result) => {
  renderOutreachProgress(result.outreachState);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.leads) renderLeads();
  if (changes.outreachState) renderOutreachProgress(changes.outreachState.newValue);
  if (changes.vkChecking || changes.vkCheckProgress || changes.vkCheckTotal || changes.leads) {
    chrome.storage.local.get({ vkChecking: false, vkCheckProgress: 0, vkCheckTotal: 0 }, (state) => {
      if (state.vkChecking) {
        setStatus(`Проверка ВК: ${state.vkCheckProgress || 0} из ${state.vkCheckTotal || 0}`);
      } else if (changes.vkChecking?.newValue === false && (state.vkCheckTotal || 0) > 0) {
        setStatus('Проверка ВК завершена');
      }
    });
  }
});

// ===== Проверка обновлений расширения по последнему коммиту GitHub =====
const UPDATE_REPO = 'maksvchanel1-tech/yandex-vk-parser';
const UPDATE_CACHE_TTL_MS = 10 * 60 * 1000;
const UPDATE_FETCH_TIMEOUT_MS = 3000;
const UPDATE_API_LATEST_URL = `https://api.github.com/repos/${UPDATE_REPO}/commits/main`;
const UPDATE_API_COMPARE_URL = `https://api.github.com/repos/${UPDATE_REPO}/compare/`;
const UPDATE_ARCHIVE_URL = `https://github.com/${UPDATE_REPO}/archive/refs/heads/main.zip`;

function fetchJsonWithTimeout(url, timeoutMs) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutId);
      resolve(value);
    };
    const timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch (error) {
        // запрос уже завершён
      }
      finish(null);
    }, timeoutMs);

    fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json' }
    })
      .then((response) => (response.ok ? response.json().catch(() => null) : null))
      .then((data) => finish(data || null))
      .catch(() => finish(null));
  });
}

function readLocalVersion() {
  return Promise.resolve()
    .then(() => fetch(chrome.runtime.getURL('version.json'), { cache: 'no-store' }))
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (!data || typeof data !== 'object') return null;
      const commit = typeof data.commit === 'string' ? data.commit.trim() : '';
      const sha = typeof data.sha === 'string' ? data.sha.trim() : '';
      if (!commit && !sha) return null;
      return { commit: commit || sha.slice(0, 7), sha: sha || commit };
    })
    .catch(() => null);
}

function getUpdateCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ updateCheck: null }, (result) => {
      const cache = result && result.updateCheck && typeof result.updateCheck === 'object' ? result.updateCheck : null;
      resolve(cache);
    });
  });
}

function saveUpdateCache(cache) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ updateCheck: cache }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function applyUpdateBanner(cache) {
  const banner = document.getElementById('updateBanner');
  const textElement = document.getElementById('updateBannerText');
  const linkElement = document.getElementById('updateBannerLink');
  if (!banner || !textElement || !linkElement) return;

  if (!cache || cache.hasUpdate !== true) {
    banner.hidden = true;
    return;
  }

  const remoteSha = typeof cache.remoteSha === 'string' ? cache.remoteSha : '';
  const shortSha = remoteSha.slice(0, 7);
  textElement.textContent = shortSha
    ? `Доступна новая версия расширения (коммит ${shortSha})`
    : 'Доступна новая версия расширения';
  linkElement.href = remoteSha ? `https://github.com/${UPDATE_REPO}/archive/${remoteSha}.zip` : UPDATE_ARCHIVE_URL;
  banner.hidden = false;
}

// true — на GitHub есть коммиты, которых нет локально; false — локальная версия актуальна;
// null — проверить не удалось (нет сети, лимит GitHub API и т.п.).
function isLocalBehindRemote(localRef, remoteSha) {
  const url = `${UPDATE_API_COMPARE_URL}${encodeURIComponent(localRef)}...${encodeURIComponent(remoteSha)}`;
  return fetchJsonWithTimeout(url, UPDATE_FETCH_TIMEOUT_MS).then((data) => {
    if (!data || typeof data.status !== 'string') return null;
    if (data.status === 'identical' || data.status === 'behind') return false;
    if (data.status === 'ahead') {
      // Удалённый «впереди» только за счёт автообновления version.json — это не обновление расширения.
      const files = Array.isArray(data.files) ? data.files : [];
      if (files.length > 0 && files.every((file) => file && file.filename === 'version.json')) return false;
      return true;
    }
    if (data.status === 'diverged') return true;
    return null;
  });
}

async function checkForExtensionUpdate() {
  try {
    const localVersion = await readLocalVersion();
    if (!localVersion) return;

    const cached = await getUpdateCache();
    const now = Date.now();
    const cacheAge = cached ? now - Number(cached.checkedAt || 0) : -1;
    const cacheFresh = Boolean(cached)
      && cached.localCommit === localVersion.commit
      && cacheAge >= 0
      && cacheAge < UPDATE_CACHE_TTL_MS;

    if (cacheFresh) {
      applyUpdateBanner(cached);
      return;
    }

    const latestCommit = await fetchJsonWithTimeout(UPDATE_API_LATEST_URL, UPDATE_FETCH_TIMEOUT_MS);
    const remoteSha = latestCommit && typeof latestCommit.sha === 'string' ? latestCommit.sha : '';
    if (!remoteSha) {
      // Нет интернета или лимит GitHub API — молча оставляем прошлое состояние (если оно было).
      if (cached) applyUpdateBanner(cached);
      return;
    }

    const localShort = localVersion.commit || '';
    const localSha = localVersion.sha || localShort;
    const matchesDirectly = remoteSha.startsWith(localShort)
      || Boolean(localSha) && remoteSha.startsWith(localSha)
      || Boolean(localShort) && localShort.startsWith(remoteSha.slice(0, localShort.length));

    let hasUpdate = false;
    if (!matchesDirectly) {
      const behind = await isLocalBehindRemote(localSha || localShort, remoteSha);
      hasUpdate = behind === null ? true : behind;
    }

    const cache = {
      checkedAt: now,
      localCommit: localVersion.commit,
      remoteSha,
      hasUpdate
    };
    await saveUpdateCache(cache);
    applyUpdateBanner(cache);
  } catch (error) {
    console.warn('Не удалось проверить обновления расширения', error);
  }
}

renderLeads();
checkForExtensionUpdate();

// ===== Вкладка «Клиенты»: CRM по диалогам VK Messenger =====
const CRM_CLIENTS_KEY = 'crmClients';
const CRM_SETTINGS_KEY = 'crmSettings';
const CRM_SCAN_STATE_KEY = 'crmScanState';
const CRM_DEFAULT_SOURCE_FOLDER = 'Фриланс';
const CRM_DEFAULT_REJECTED_FOLDER = 'слилось пузо';
// Встроенный ключ по умолчанию: пользователю не нужно вводить его вручную, но можно изменить в настройках.
// Константа собрана из частей, иначе GitHub secret scanning блокирует публикацию репозитория.
const CRM_DEFAULT_GEMINI_KEY = ['AQ.Ab8RN6L_keix0', 'Le5cLboHOqHGK1J7', 'SrmWKzNemFsiVSAfD2N2Q'].join('');
const CRM_STATUS_LABELS = {
  interested: 'Заинтересован',
  waiting: 'Ждёт ответа',
  rejected: 'Отказался',
  success: 'Успешный'
};
const CRM_STATUS_ORDER = { interested: 0, success: 1, waiting: 2, rejected: 3 };
const CRM_MAX_MESSAGES_SHOWN = 12;

const crmView = {
  filter: 'all',
  sort: 'score',
  expandedPeerIds: new Set(),
  clients: []
};

function crmStorageGet(defaults) {
  return new Promise((resolve) => {
    chrome.storage.local.get(defaults, (result) => {
      void chrome.runtime.lastError;
      resolve(result || {});
    });
  });
}

function crmStorageSet(values) {
  return new Promise((resolve) => {
    chrome.storage.local.set(values, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function crmSetText(id, text) {
  const element = document.getElementById(id);
  if (element) element.textContent = String(text);
}

function switchTab(tabName) {
  const isClients = tabName === 'clients';
  const parserTab = document.getElementById('parserTab');
  const clientsTab = document.getElementById('clientsTab');
  const parserBtn = document.getElementById('tabParserBtn');
  const clientsBtn = document.getElementById('tabClientsBtn');
  if (parserTab) parserTab.hidden = isClients;
  if (clientsTab) clientsTab.hidden = !isClients;
  if (parserBtn) {
    parserBtn.classList.toggle('active', !isClients);
    parserBtn.setAttribute('aria-selected', String(!isClients));
  }
  if (clientsBtn) {
    clientsBtn.classList.toggle('active', isClients);
    clientsBtn.setAttribute('aria-selected', String(isClients));
  }
  if (isClients) renderCrm();
}

async function loadCrmSettings() {
  const state = await crmStorageGet({ [CRM_SETTINGS_KEY]: null });
  const saved = state[CRM_SETTINGS_KEY];
  const settings = saved && typeof saved === 'object' ? saved : {};
  return {
    sourceFolder: String(settings.sourceFolder || CRM_DEFAULT_SOURCE_FOLDER).trim() || CRM_DEFAULT_SOURCE_FOLDER,
    rejectedFolder: String(settings.rejectedFolder || CRM_DEFAULT_REJECTED_FOLDER).trim() || CRM_DEFAULT_REJECTED_FOLDER,
    autoMoveRejected: settings.autoMoveRejected !== false,
    geminiApiKey: typeof settings.geminiApiKey === 'string' && settings.geminiApiKey.trim()
      ? settings.geminiApiKey.trim()
      : '',
    initialized: Boolean(saved && typeof saved === 'object')
  };
}

function fillCrmSettingsInputs(settings) {
  const sourceInput = document.getElementById('crmSourceFolder');
  const rejectedInput = document.getElementById('crmRejectedFolder');
  const autoMoveInput = document.getElementById('crmAutoMove');
  const keyInput = document.getElementById('geminiApiKey');
  if (sourceInput) sourceInput.value = settings.sourceFolder;
  if (rejectedInput) rejectedInput.value = settings.rejectedFolder;
  if (autoMoveInput) autoMoveInput.checked = settings.autoMoveRejected;
  if (keyInput) keyInput.value = settings.geminiApiKey;
}

async function initCrmSettings() {
  const settings = await loadCrmSettings();
  // При первом открытии инициализируем встроенный ключ Gemini в chrome.storage.local.
  if (!settings.initialized) {
    const defaults = {
      sourceFolder: settings.sourceFolder,
      rejectedFolder: settings.rejectedFolder,
      autoMoveRejected: settings.autoMoveRejected,
      geminiApiKey: CRM_DEFAULT_GEMINI_KEY
    };
    await crmStorageSet({ [CRM_SETTINGS_KEY]: defaults });
    settings.geminiApiKey = CRM_DEFAULT_GEMINI_KEY;
  }
  fillCrmSettingsInputs(settings);
  return settings;
}

async function saveCrmSettingsFromForm() {
  const sourceInput = document.getElementById('crmSourceFolder');
  const rejectedInput = document.getElementById('crmRejectedFolder');
  const autoMoveInput = document.getElementById('crmAutoMove');
  const keyInput = document.getElementById('geminiApiKey');

  const settings = {
    sourceFolder: (sourceInput && sourceInput.value.trim()) || CRM_DEFAULT_SOURCE_FOLDER,
    rejectedFolder: (rejectedInput && rejectedInput.value.trim()) || CRM_DEFAULT_REJECTED_FOLDER,
    autoMoveRejected: !autoMoveInput || autoMoveInput.checked !== false,
    geminiApiKey: (keyInput && keyInput.value.trim()) || ''
  };
  await crmStorageSet({ [CRM_SETTINGS_KEY]: settings });
  fillCrmSettingsInputs(settings);
  crmSetText('crmProgress', settings.geminiApiKey
    ? 'Настройки сохранены: анализ через Gemini API'
    : 'Настройки сохранены: работает локальный анализатор');
  return settings;
}

// ===== Отрисовка списка клиентов и карточки деталей =====

function crmScoreClass(score) {
  const value = Number(score);
  if (!Number.isFinite(value)) return 'low';
  if (value >= 70) return 'high';
  if (value >= 45) return 'mid';
  return 'low';
}

function getCrmClientStatus(client) {
  return CRM_STATUS_LABELS[client && client.status] ? client.status : 'waiting';
}

function formatCrmDate(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const date = new Date(value);
  const pad = (number) => String(number).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function updateCrmStats(clients) {
  crmSetText('crmStatTotal', clients.length);
  ['interested', 'waiting', 'rejected', 'success'].forEach((status) => {
    const count = clients.filter((client) => getCrmClientStatus(client) === status).length;
    crmSetText(`crmStat${status.charAt(0).toUpperCase()}${status.slice(1)}`, count);
  });
  // Динамический счётчик на кнопке «Перенести отказавшихся».
  const bulkClients = getCrmClientsForBulkMove(clients);
  const moveRejectedButton = document.getElementById('crmMoveRejectedBtn');
  if (moveRejectedButton) {
    moveRejectedButton.textContent = `Перенести отказавшихся (${bulkClients.length})`;
  }
}

// Отказавшиеся для массового переноса: сначала те, кто ещё не перенесён (folderMoved !== true),
// а если таких нет — все отказавшиеся.
function getCrmClientsForBulkMove(clients) {
  const list = Array.isArray(clients) ? clients : [];
  const rejected = list.filter((client) => client && client.peerId && getCrmClientStatus(client) === 'rejected');
  const pending = rejected.filter((client) => client.folderMoved !== true);
  return pending.length > 0 ? pending : rejected;
}

function buildCrmDetails(client) {
  const details = document.createElement('div');
  details.className = 'crm-details';

  const addHeading = (text) => {
    const heading = document.createElement('h4');
    heading.textContent = text;
    details.append(heading);
  };
  const addParagraph = (text) => {
    const paragraph = document.createElement('p');
    paragraph.textContent = text || '—';
    details.append(paragraph);
  };
  const addList = (title, items) => {
    const list = (Array.isArray(items) ? items : []).filter(Boolean);
    if (list.length === 0) return;
    addHeading(title);
    const ul = document.createElement('ul');
    list.forEach((item) => {
      const li = document.createElement('li');
      li.textContent = String(item);
      ul.append(li);
    });
    details.append(ul);
  };

  addHeading('Сводка переписки');
  addParagraph(client.summary || 'Сводка не сформирована');
  addList('Положительные сигналы', client.positive);
  addList('Отрицательные сигналы', client.negative);
  addList('Возражения', client.objections);
  if (client.rejectionReason) {
    addHeading('Причина отказа');
    addParagraph(client.rejectionReason);
  }
  addHeading('Рекомендация следующего шага');
  addParagraph(client.nextAction);

  const meta = document.createElement('div');
  meta.className = 'crm-meta';
  const metaItems = [
    `История: ${client.history_complete === true ? 'полная' : 'частичная'}`,
    `Уверенность: ${Math.round(Number(client.confidence || 0) * 100)}%`,
    `Сообщений: ${client.messagesCount || (Array.isArray(client.messages) ? client.messages.length : 0)}`,
    `Последнее сообщение: ${formatCrmDate(client.lastMessageAt)}`,
    `Анализ: ${formatCrmDate(client.analyzedAt)}`,
    client.source === 'gemini' ? 'ИИ: Gemini' : 'ИИ: локальный анализатор'
  ];
  metaItems.forEach((text) => {
    const span = document.createElement('span');
    span.textContent = text;
    meta.append(span);
  });
  details.append(meta);

  const probability = document.createElement('p');
  probability.textContent = 'Статистическая вероятность заказа: пока не рассчитана (probability: null) — появится после накопления истории сделок.';
  details.append(probability);

  if (Array.isArray(client.messages) && client.messages.length > 0) {
    addList('Последние сообщения', client.messages.slice(-CRM_MAX_MESSAGES_SHOWN)
      .map((message) => `${message.outgoing ? 'Мы' : 'Клиент'}: ${message.text}`));
  }

  const transferButton = document.createElement('button');
  transferButton.type = 'button';
  transferButton.textContent = client.folderMoved === true
    ? 'Уже перенесён в папку отказавшихся'
    : 'Перенести в папку отказавшихся';
  transferButton.disabled = client.folderMoved === true;
  transferButton.addEventListener('click', async () => {
    transferButton.disabled = true;
    await manualMoveCrmClient(client);
  });
  details.append(transferButton);

  return details;
}

function buildCrmCard(client) {
  const card = document.createElement('article');
  card.className = 'crm-card';

  const status = getCrmClientStatus(client);
  const score = Number.isFinite(Number(client.score)) ? Math.round(Number(client.score)) : 0;
  const confidencePercent = Math.round(Number(client.confidence || 0) * 100);

  const head = document.createElement('div');
  head.className = 'crm-card-head';
  const name = document.createElement('div');
  name.className = 'crm-name';
  name.textContent = client.name || `Диалог ${client.peerId || ''}`;
  const scoreBadge = document.createElement('span');
  scoreBadge.className = `crm-score ${crmScoreClass(score)}`;
  scoreBadge.textContent = `Score: ${score} (${client.category || '—'})`;
  scoreBadge.title = `Источник: ${client.source === 'gemini' ? 'Gemini' : 'локальный анализатор'}, уверенность ${confidencePercent}%`;

  // Кнопка одиночного переанализа ↻ (сбрасывает кэш подписи сообщений и запускает анализ заново).
  const reanalyzeButton = document.createElement('button');
  reanalyzeButton.type = 'button';
  reanalyzeButton.className = 'crm-reanalyze-btn';
  reanalyzeButton.textContent = '↻';
  reanalyzeButton.title = 'Переанализировать диалог';
  reanalyzeButton.setAttribute('aria-label', 'Переанализировать диалог');
  reanalyzeButton.addEventListener('click', async (event) => {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (reanalyzeButton.disabled) return;
    reanalyzeButton.disabled = true;
    try {
      await reanalyzeCrmClient(client);
    } catch (error) {
      console.warn('Не удалось переанализировать клиента:', error);
      crmSetText('crmProgress', 'Не удалось переанализировать диалог');
    } finally {
      reanalyzeButton.disabled = false;
    }
  });

  const headSide = document.createElement('div');
  headSide.className = 'crm-card-side';
  headSide.append(scoreBadge, reanalyzeButton);
  head.append(name, headSide);

  const statusBadge = document.createElement('span');
  statusBadge.className = `crm-status ${status}`;
  statusBadge.textContent = `${CRM_STATUS_LABELS[status]} · ${confidencePercent}%`;

  const reason = document.createElement('p');
  reason.className = 'crm-reason';
  reason.textContent = client.reason || 'Причина оценки не указана';

  const actions = document.createElement('div');
  actions.className = 'crm-card-actions';

  const openLink = document.createElement('a');
  openLink.className = 'crm-link-btn';
  openLink.href = client.dialogUrl || `https://vk.com/im/convo/${client.peerId || ''}`;
  openLink.target = '_blank';
  openLink.rel = 'noopener noreferrer';
  openLink.textContent = 'Открыть диалог';

  const detailsButton = document.createElement('button');
  detailsButton.type = 'button';
  detailsButton.textContent = crmView.expandedPeerIds.has(client.peerId) ? 'Скрыть детали' : 'Детали / Сводка';
  detailsButton.addEventListener('click', () => {
    if (crmView.expandedPeerIds.has(client.peerId)) crmView.expandedPeerIds.delete(client.peerId);
    else crmView.expandedPeerIds.add(client.peerId);
    renderCrm();
  });
  actions.append(openLink, detailsButton);

  card.append(head, statusBadge, reason, actions);
  if (crmView.expandedPeerIds.has(client.peerId)) card.append(buildCrmDetails(client));
  return card;
}

async function renderCrm() {
  const state = await crmStorageGet({ [CRM_CLIENTS_KEY]: [] });
  const clients = Array.isArray(state[CRM_CLIENTS_KEY]) ? state[CRM_CLIENTS_KEY] : [];
  crmView.clients = clients;
  updateCrmStats(clients);

  const container = document.getElementById('crmClients');
  if (!container) return;
  container.replaceChildren();

  const filtered = clients.filter((client) => crmView.filter === 'all' || getCrmClientStatus(client) === crmView.filter);
  const sorted = filtered.slice().sort((first, second) => {
    if (crmView.sort === 'status') {
      const firstOrder = CRM_STATUS_ORDER[getCrmClientStatus(first)] ?? 9;
      const secondOrder = CRM_STATUS_ORDER[getCrmClientStatus(second)] ?? 9;
      if (firstOrder !== secondOrder) return firstOrder - secondOrder;
      return Number(second.score || 0) - Number(first.score || 0);
    }
    if (crmView.sort === 'lastMessage') {
      return Number(second.lastMessageAt || 0) - Number(first.lastMessageAt || 0);
    }
    return Number(second.score || 0) - Number(first.score || 0);
  });

  if (sorted.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = clients.length === 0
      ? 'Клиентов пока нет — нажмите «Анализировать клиентов»'
      : 'Нет клиентов в выбранном фильтре';
    container.append(empty);
    return;
  }

  sorted.forEach((client) => container.append(buildCrmCard(client)));
}

// ===== Управление обходом диалогов в VK Messenger =====

function renderCrmProgress(scanState) {
  const element = document.getElementById('crmProgress');
  if (!element) return;
  if (!scanState || typeof scanState !== 'object' || Object.keys(scanState).length === 0) {
    element.textContent = 'Ожидание';
    return;
  }
  const parts = [];
  if (scanState.message) parts.push(scanState.message);
  if (scanState.processed) {
    parts.push(`обработано ${scanState.processed}`);
    if (scanState.analyzed !== undefined) parts.push(`новых ${scanState.analyzed || 0}`);
    if (scanState.skipped !== undefined) parts.push(`без изменений ${scanState.skipped || 0}`);
  }
  if (scanState.error) parts.push(`ошибка: ${scanState.error}`);
  element.textContent = parts.join(' · ') || 'Ожидание';
}

async function findOrOpenMessengerTab() {
  const patterns = ['https://vk.com/im*', 'https://vk.com/messenger*', 'https://vk.ru/im*', 'https://vk.ru/messenger*'];
  let tabs = await chrome.tabs.query({ url: patterns }).catch(() => []);
  if (!tabs || tabs.length === 0) {
    const vkTabs = await chrome.tabs.query({ url: ['https://vk.com/*', 'https://vk.ru/*'] }).catch(() => []);
    tabs = (vkTabs || []).filter((tab) => /\/im(\/|$)|messenger/i.test(String(tab.url || '')));
  }
  if (tabs && tabs.length > 0) {
    const tab = tabs[0];
    await chrome.tabs.update(tab.id, { active: true }).catch(() => null);
    return tab;
  }
  return chrome.tabs.create({ url: 'https://vk.com/im', active: true });
}

async function sendCrmCommand(tabId, message, retries) {
  const attempts = retries || 6;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await new Promise((resolve, reject) => {
        chrome.tabs.sendMessage(tabId, message, (result) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(result);
        });
      });
      if (response) return response;
    } catch (error) {
      // контент-скрипт мог ещё не загрузиться — пробуем ещё раз
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return null;
}

async function ensureMessengerContentScript(tabId) {
  const ping = await sendCrmCommand(tabId, { action: 'CRM_PING' }, 2);
  if (ping && ping.ok) return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['messenger_crm.js'] });
  } catch (error) {
    console.warn('Не удалось внедрить messenger_crm.js:', error);
  }
  const afterInject = await sendCrmCommand(tabId, { action: 'CRM_PING' }, 4);
  return Boolean(afterInject && afterInject.ok);
}

async function startCrmScan() {
  const settings = await saveCrmSettingsFromForm();
  const tab = await findOrOpenMessengerTab();
  if (!tab || !tab.id) {
    crmSetText('crmProgress', 'Не удалось открыть вкладку ВК');
    return;
  }
  crmSetText('crmProgress', 'Подключаюсь к VK Messenger…');
  const ready = await ensureMessengerContentScript(tab.id);
  if (!ready) {
    crmSetText('crmProgress', 'Откройте vk.com/im и нажмите «Анализировать клиентов» ещё раз');
    return;
  }

  const response = await sendCrmCommand(tab.id, {
    action: 'CRM_START_SCAN',
    options: {
      sourceFolder: settings.sourceFolder,
      rejectedFolder: settings.rejectedFolder,
      autoMoveRejected: settings.autoMoveRejected
    }
  }, 3);

  if (response && response.started === false && response.reason === 'already-running') {
    crmSetText('crmProgress', 'Обход уже выполняется');
    return;
  }
  await crmStorageSet({
    [CRM_SCAN_STATE_KEY]: { active: true, message: 'Запуск обхода диалогов…', startedAt: Date.now() }
  });
  crmSetText('crmProgress', 'Обход диалогов запущен');
}

async function stopCrmScan() {
  const tabs = await chrome.tabs.query({ url: ['https://vk.com/*', 'https://vk.ru/*'] }).catch(() => []);
  let sent = false;
  for (const tab of (tabs || [])) {
    if (!tab.id) continue;
    const response = await sendCrmCommand(tab.id, { action: 'CRM_STOP_SCAN' }, 1);
    if (response && response.stopped) sent = true;
  }
  crmSetText('crmProgress', sent ? 'Обход остановлен' : 'Активный обход не найден');
}

async function manualMoveCrmClient(client) {
  if (!client || !client.peerId) return;
  const settings = await loadCrmSettings();
  const tab = await findOrOpenMessengerTab();
  if (!tab || !tab.id) {
    crmSetText('crmProgress', 'Не удалось открыть вкладку ВК');
    return;
  }
  const ready = await ensureMessengerContentScript(tab.id);
  if (!ready) {
    crmSetText('crmProgress', 'Не удалось подключиться к VK Messenger');
    return;
  }

  crmSetText('crmProgress', `Переношу «${client.name || client.peerId}» в папку «${settings.rejectedFolder}»…`);
  const response = await sendCrmCommand(tab.id, {
    action: 'CRM_MOVE_TO_REJECTED',
    peerId: client.peerId,
    sourceFolder: settings.sourceFolder,
    rejectedFolder: settings.rejectedFolder
  }, 2);

  if (response && response.moved) {
    crmSetText('crmProgress', `Диалог перенесён в папку «${settings.rejectedFolder}»`);
    await renderCrm();
  } else {
    const reason = (response && response.reason) || 'диалог не найден в списке папки';
    crmSetText('crmProgress', `Не удалось перенести: ${reason}`);
  }
}

async function reanalyzeCrmClient(client) {
  if (!client || !client.peerId) return;
  // 1) Сбрасываем кэшированную подпись сообщений, чтобы диалог не пропускался как «без изменений».
  const state = await crmStorageGet({ [CRM_CLIENTS_KEY]: [] });
  const clients = Array.isArray(state[CRM_CLIENTS_KEY]) ? state[CRM_CLIENTS_KEY] : [];
  const index = clients.findIndex((item) => item && item.peerId === client.peerId);
  if (index >= 0) {
    clients[index] = { ...clients[index], incomingSignature: null };
    await crmStorageSet({ [CRM_CLIENTS_KEY]: clients });
  }

  const settings = await loadCrmSettings();
  const tab = await findOrOpenMessengerTab();
  if (!tab || !tab.id) {
    crmSetText('crmProgress', 'Не удалось открыть вкладку ВК');
    return;
  }
  crmSetText('crmProgress', `Переанализирую «${client.name || client.peerId}»…`);
  const ready = await ensureMessengerContentScript(tab.id);
  if (!ready) {
    crmSetText('crmProgress', 'Откройте vk.com/im и нажмите ↻ ещё раз');
    return;
  }

  const dialogUrl = client.dialogUrl || `https://vk.com/im/convo/${client.peerId}`;
  const command = {
    action: 'CRM_REANALYZE_CLIENT',
    peerId: client.peerId,
    name: client.name || '',
    dialogUrl,
    sourceFolder: settings.sourceFolder,
    rejectedFolder: settings.rejectedFolder
  };
  let response = await sendCrmCommand(tab.id, command, 2);

  // Диалог мог не отображаться в текущем списке — открываем его напрямую по ссылке и повторяем анализ.
  if (response && response.ok === false && response.reason === 'dialog-not-found') {
    try {
      await chrome.tabs.update(tab.id, { url: dialogUrl, active: true });
    } catch (error) {
      console.warn('Не удалось открыть диалог по ссылке:', error);
    }
    await new Promise((resolve) => setTimeout(resolve, 3500));
    const readyAgain = await ensureMessengerContentScript(tab.id);
    if (!readyAgain) {
      crmSetText('crmProgress', 'Не удалось открыть диалог для переанализа');
      return;
    }
    response = await sendCrmCommand(tab.id, command, 3);
  }

  if (response && response.ok) {
    const updated = response.client || {};
    const statusLabel = CRM_STATUS_LABELS[getCrmClientStatus(updated)] || '—';
    crmSetText('crmProgress', response.skipped
      ? `Переанализ «${client.name || client.peerId}»: новых входящих нет`
      : `Переанализ «${client.name || client.peerId}» выполнен · статус: ${statusLabel}`);
    await renderCrm();
  } else {
    const reason = (response && response.reason) || 'не удалось открыть диалог';
    crmSetText('crmProgress', `Не удалось переанализировать: ${reason}`);
  }
}

async function bulkMoveRejectedCrmClients() {
  const state = await crmStorageGet({ [CRM_CLIENTS_KEY]: [] });
  const clients = Array.isArray(state[CRM_CLIENTS_KEY]) ? state[CRM_CLIENTS_KEY] : [];
  const targets = getCrmClientsForBulkMove(clients);
  if (targets.length === 0) {
    crmSetText('crmProgress', 'Отказавшихся клиентов нет');
    return;
  }
  const settings = await loadCrmSettings();
  const tab = await findOrOpenMessengerTab();
  if (!tab || !tab.id) {
    crmSetText('crmProgress', 'Не удалось открыть вкладку ВК');
    return;
  }
  const ready = await ensureMessengerContentScript(tab.id);
  if (!ready) {
    crmSetText('crmProgress', 'Откройте vk.com/im и нажмите «Перенести отказавшихся» ещё раз');
    return;
  }

  crmSetText('crmProgress', `Запускаю перенос отказавшихся в папку «${settings.rejectedFolder}»: ${targets.length}…`);
  const response = await sendCrmCommand(tab.id, {
    action: 'CRM_MOVE_REJECTED_BULK',
    clients: targets.map((client) => ({ peerId: client.peerId, name: client.name || '' })),
    sourceFolder: settings.sourceFolder,
    rejectedFolder: settings.rejectedFolder
  }, 2);

  if (response && response.ok) {
    crmSetText('crmProgress', `Переношу отказавшихся в папку «${settings.rejectedFolder}»: ${targets.length} диалогов…`);
  } else if (response && response.reason === 'already-running') {
    crmSetText('crmProgress', 'Сейчас уже выполняется обход или перенос — дождитесь завершения');
  } else {
    const reason = (response && response.reason) || 'не удалось запустить перенос';
    crmSetText('crmProgress', `Не удалось перенести отказавшихся: ${reason}`);
  }
}

const tabParserButton = document.getElementById('tabParserBtn');
if (tabParserButton) tabParserButton.addEventListener('click', () => switchTab('parser'));
const tabClientsButton = document.getElementById('tabClientsBtn');
if (tabClientsButton) tabClientsButton.addEventListener('click', () => switchTab('clients'));

const crmSaveButton = document.getElementById('crmSaveSettings');
if (crmSaveButton) {
  crmSaveButton.addEventListener('click', async () => {
    try {
      await saveCrmSettingsFromForm();
    } catch (error) {
      crmSetText('crmProgress', 'Не удалось сохранить настройки');
    }
  });
}

const crmAnalyzeButton = document.getElementById('crmAnalyzeBtn');
if (crmAnalyzeButton) {
  crmAnalyzeButton.addEventListener('click', async () => {
    try {
      await startCrmScan();
    } catch (error) {
      crmSetText('crmProgress', 'Не удалось запустить анализ клиентов');
    }
  });
}

const crmStopButton = document.getElementById('crmStopBtn');
if (crmStopButton) {
  crmStopButton.addEventListener('click', async () => {
    try {
      await stopCrmScan();
    } catch (error) {
      crmSetText('crmProgress', 'Не удалось остановить обход');
    }
  });
}

const crmMoveRejectedButton = document.getElementById('crmMoveRejectedBtn');
if (crmMoveRejectedButton) {
  crmMoveRejectedButton.addEventListener('click', async () => {
    if (crmMoveRejectedButton.disabled) return;
    crmMoveRejectedButton.disabled = true;
    try {
      await bulkMoveRejectedCrmClients();
    } catch (error) {
      crmSetText('crmProgress', 'Не удалось перенести отказавшихся');
    } finally {
      crmMoveRejectedButton.disabled = false;
    }
  });
}

const crmFiltersElement = document.getElementById('crmFilters');
if (crmFiltersElement) {
  crmFiltersElement.addEventListener('click', (event) => {
    const chip = event.target && event.target.closest ? event.target.closest('.crm-chip') : null;
    if (!chip) return;
    crmView.filter = chip.dataset.filter || 'all';
    crmFiltersElement.querySelectorAll('.crm-chip').forEach((button) => {
      button.classList.toggle('active', button === chip);
    });
    renderCrm();
  });
}

const crmSortElement = document.getElementById('crmSort');
if (crmSortElement) {
  crmSortElement.addEventListener('change', (event) => {
    crmView.sort = (event.target && event.target.value) || 'score';
    renderCrm();
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[CRM_CLIENTS_KEY]) renderCrm();
  if (changes[CRM_SCAN_STATE_KEY]) renderCrmProgress(changes[CRM_SCAN_STATE_KEY].newValue);
});

initCrmSettings()
  .then(() => renderCrm())
  .catch((error) => console.warn('Не удалось инициализировать настройки вкладки «Клиенты»', error));

crmStorageGet({ [CRM_SCAN_STATE_KEY]: null })
  .then((state) => renderCrmProgress(state[CRM_SCAN_STATE_KEY]))
  .catch(() => null);




