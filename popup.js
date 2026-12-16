const cityInput = document.getElementById('city');
const nicheInput = document.getElementById('niche');
const leadsElement = document.getElementById('leads');
const countElement = document.getElementById('count');
const statusElement = document.getElementById('status');
const scoring = globalThis.VkLeadScoring || null;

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
        const companyName = lead.name || 'ваш магазин';
        const description = (lead.vkDescription || '').replace(/\s+/g, ' ').trim();
        const direction = extractBusinessDirection(description);
        const opening = direction
          ? `Здравствуйте, увидел ваш магазин ${companyName} и посмотрел в группе информацию о ${direction}.`
          : `Здравствуйте, увидел ваш магазин ${companyName} и зашел к вам в группу. Увидел, что заказы сейчас принимаете через сообщения, поэтому решил написать.`;
        const message = `${opening} Я занимаюсь разработкой сайтов и могу сделать для вас аккуратный сайт с каталогом и корзиной, чтобы клиентам было удобнее выбирать и оформлять заказы. Если актуально, могу сделать для вас бесплатный пример главной страницы именно под ваш магазин, чтобы вы посмотрели, как это будет выглядеть.`;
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

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.leads) renderLeads();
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