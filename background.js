// Анализатор переписки для вкладки «Клиенты» (Gemini + локальный резервный анализатор).
try {
  importScripts('client_analyzer.js');
} catch (error) {
  console.warn('[CRM Analyzer] Не удалось загрузить client_analyzer.js:', (error && error.message) || error);
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timeoutId);
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    const timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error('Истекло время ожидания загрузки карточки организации'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') {
        cleanup();
        resolve();
      }
    }).catch((error) => {
      cleanup();
      reject(error);
    });
  });
}

async function inspectOrganizationInBackgroundTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  if (!tab.id) throw new Error('Не удалось открыть фоновую вкладку организации');

  try {
    await waitForTabComplete(tab.id);
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const findPanel = () => document.querySelector('.business-card-view')
          || document.querySelector('.sidebar-view._name_orgpage');
        let panel = findPanel();
        if (!panel) {
          const startedAt = Date.now();
          await new Promise((resolve) => {
            const intervalId = setInterval(() => {
              panel = findPanel();
              if (panel || Date.now() - startedAt >= 10000) {
                clearInterval(intervalId);
                resolve();
              }
            }, 300);
          });
        }
        if (!panel) return null;

        const moreButton = Array.from(panel.querySelectorAll('button, a, [role="button"]'))
          .find((element) => (element.textContent || '').trim() === 'Подробнее об организации');
        if (moreButton) {
          moreButton.click();
          await new Promise((resolve) => setTimeout(resolve, 800));
          panel = findPanel() || panel;
        }

        const heading = panel.querySelector('h1.orgpage-header-view__header')
          || document.querySelector('.business-card-view h1');
        const vkLink = panel.querySelector('.business-contacts-view a[href*="vk.com/"], .business-contacts-view a[href*="vk.ru/"]')
          || panel.querySelector('a[href*="vk.com/"], a[href*="vk.ru/"]');
        const websiteLink = panel.querySelector('.business-urls-view a[href]');
        return {
          name: heading?.textContent.trim() || '',
          vkUrl: vkLink?.href || '',
          hasWebsite: Boolean(websiteLink)
        };
      }
    });

    const organization = result?.result;
    if (!organization?.name || !organization.vkUrl || organization.hasWebsite) {
      return { saved: false, reason: !organization ? 'карточка не найдена' : 'нет VK, есть сайт или нет названия' };
    }

    const searchText = new URL(url).searchParams.get('text') || '';
    if (organization.name.trim().toLocaleLowerCase('ru') === searchText.trim().toLocaleLowerCase('ru')) {
      return { saved: false, reason: 'заголовок совпадает с поисковым запросом' };
    }

    const state = await chrome.storage.local.get({ leads: [] });
    const leads = Array.isArray(state.leads) ? state.leads : [];
    if (leads.some((lead) => lead.vkUrl === organization.vkUrl)) {
      return { saved: false, reason: 'VK-ссылка уже есть в базе' };
    }

    leads.unshift({
      name: organization.name,
      vkUrl: organization.vkUrl,
      visited: false,
      vkChecked: false,
      vkDescription: ''
    });
    await chrome.storage.local.set({ leads });
    return { saved: true, name: organization.name, vkUrl: organization.vkUrl };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => null);
  }
}

const VK_WATCHDOG_TIMEOUT_MS = 10000;
const VK_TAB_URL_PATTERNS = ['https://vk.com/*', 'https://vk.ru/*'];
let vkWatchdogTimerId = null;
let vkWatchdogTabId = null;

function isVkUrl(url) {
  return /^https:\/\/vk\.(?:com|ru)(?:\/|$)/i.test(String(url || ''));
}

function normalizeVkUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch (error) {
    return String(url || '').replace(/\/+$/, '').toLowerCase();
  }
}

function isSameVkUrl(firstUrl, secondUrl) {
  if (!firstUrl || !secondUrl) return false;
  return normalizeVkUrl(firstUrl) === normalizeVkUrl(secondUrl);
}

function stopVkWatchdog() {
  if (vkWatchdogTimerId !== null) {
    clearTimeout(vkWatchdogTimerId);
    vkWatchdogTimerId = null;
  }
}

function scheduleVkWatchdog() {
  stopVkWatchdog();
  vkWatchdogTimerId = setTimeout(() => {
    vkWatchdogTimerId = null;
    runVkWatchdog()
      .catch((error) => {
        console.error('[VK Watchdog] Ошибка предохранителя очереди ВК:', error);
      })
      .finally(() => {
        refreshVkWatchdog().catch((error) => {
          console.error('[VK Watchdog] Ошибка перезапуска предохранителя:', error);
        });
      });
  }, VK_WATCHDOG_TIMEOUT_MS);
}

async function refreshVkWatchdog() {
  const state = await chrome.storage.local.get({ vkChecking: false });
  if (state.vkChecking === true) {
    scheduleVkWatchdog();
  } else {
    stopVkWatchdog();
  }
}

function rememberVkCheckerTab(tabId) {
  if (!tabId || vkWatchdogTabId === tabId) return;
  vkWatchdogTabId = tabId;
  chrome.storage.local.set({ vkCheckTabId: tabId }).catch(() => null);
}

async function getVkCheckerTab() {
  if (!vkWatchdogTabId) {
    const state = await chrome.storage.local.get({ vkCheckTabId: null });
    if (state.vkCheckTabId) vkWatchdogTabId = state.vkCheckTabId;
  }

  if (vkWatchdogTabId) {
    try {
      const tab = await chrome.tabs.get(vkWatchdogTabId);
      if (tab) return tab;
    } catch (error) {
      vkWatchdogTabId = null;
    }
  }

  const vkTabs = await chrome.tabs.query({ url: VK_TAB_URL_PATTERNS });
  if (vkTabs.length === 0) return null;
  const tab = vkTabs.find((item) => item.active) || vkTabs[vkTabs.length - 1];
  rememberVkCheckerTab(tab.id);
  return tab;
}

function leadsChangeIsProgress(change) {
  const oldLeads = Array.isArray(change.oldValue) ? change.oldValue : [];
  const newLeads = Array.isArray(change.newValue) ? change.newValue : [];
  const newUncheckedUrls = new Set(newLeads
    .filter((lead) => lead.vkChecked !== true)
    .map((lead) => lead.vkUrl));
  const newCheckedUrls = new Set(newLeads
    .filter((lead) => lead.vkChecked === true)
    .map((lead) => lead.vkUrl));
  return oldLeads.some((lead) => lead.vkChecked !== true
    && (newCheckedUrls.has(lead.vkUrl) || !newUncheckedUrls.has(lead.vkUrl)));
}

async function runVkWatchdog() {
  const state = await chrome.storage.local.get({ vkChecking: false, leads: [], vkCheckProgress: 0, vkCheckTotal: 0 });
  if (state.vkChecking !== true) {
    stopVkWatchdog();
    return;
  }

  const tab = await getVkCheckerTab();
  const tabUrl = tab?.url || '';
  const leads = Array.isArray(state.leads) ? state.leads : [];

  const tabShowsCheckedLead = Boolean(tabUrl)
    && leads.some((lead) => lead.vkChecked === true && isSameVkUrl(lead.vkUrl, tabUrl));
  let leadToMark = leads.find((lead) => lead.vkChecked !== true && isSameVkUrl(lead.vkUrl, tabUrl));
  if (!leadToMark && !tabShowsCheckedLead) {
    leadToMark = leads.find((lead) => lead.vkChecked !== true);
  }

  if (leadToMark) {
    console.warn('[VK Watchdog] Проверка ВК не продвинулась за 10 секунд, помечаю группу как проверенную:', leadToMark.name || leadToMark.vkUrl);
    leadToMark.vkChecked = true;
    if (!leadToMark.siteStatus) leadToMark.siteStatus = 'uncertain';
    await chrome.storage.local.set({ leads });
  }

  let nextLead = leads.find((lead) => lead.vkChecked !== true);
  while (nextLead && !nextLead.vkUrl) {
    nextLead.vkChecked = true;
    if (!nextLead.siteStatus) nextLead.siteStatus = 'uncertain';
    await chrome.storage.local.set({ leads });
    nextLead = leads.find((lead) => lead.vkChecked !== true);
  }

  if (!nextLead) {
    await chrome.storage.local.set({ vkChecking: false, vkCheckProgress: state.vkCheckTotal || state.vkCheckProgress || 0 });
    stopVkWatchdog();
    if (tab?.id) await chrome.tabs.remove(tab.id).catch(() => null);
    return;
  }

  const nextProgress = Math.min((state.vkCheckProgress || 1) + 1, state.vkCheckTotal || leads.length);
  await chrome.storage.local.set({ vkCheckProgress: nextProgress });

  if (tab?.id) {
    await chrome.tabs.update(tab.id, { url: nextLead.vkUrl, active: true }).catch(() => null);
  } else {
    const createdTab = await chrome.tabs.create({ url: nextLead.vkUrl, active: true }).catch(() => null);
    if (createdTab?.id) rememberVkCheckerTab(createdTab.id);
  }
  scheduleVkWatchdog();
}

async function handleVkTabActivity(tabId, changeInfo, tab) {
  const state = await chrome.storage.local.get({ vkChecking: false, leads: [] });
  if (state.vkChecking !== true) return;

  const url = changeInfo.url || tab?.url || '';
  if (!isVkUrl(url)) return;

  const leads = Array.isArray(state.leads) ? state.leads : [];
  const isQueueTab = leads.some((lead) => isSameVkUrl(lead.vkUrl, url));
  if (!isQueueTab && vkWatchdogTabId !== tabId) return;

  rememberVkCheckerTab(tabId);
  scheduleVkWatchdog();
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  const isProgress = Boolean(changes.vkChecking)
    || (Boolean(changes.vkCheckProgress) && changes.vkCheckProgress.newValue !== changes.vkCheckProgress.oldValue)
    || (Boolean(changes.leads) && leadsChangeIsProgress(changes.leads));
  if (!isProgress) return;
  refreshVkWatchdog().catch((error) => {
    console.error('[VK Watchdog] Ошибка обновления таймера:', error);
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete' && changeInfo.status !== 'loading') return;
  handleVkTabActivity(tabId, changeInfo, tab).catch((error) => {
    console.error('[VK Watchdog] Ошибка обработки обновления вкладки:', error);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (vkWatchdogTabId !== tabId) return;
  vkWatchdogTabId = null;
  stopVkWatchdog();
  chrome.storage.local.get({ vkChecking: false }, (state) => {
    const updates = { vkCheckTabId: null };
    if (state.vkChecking === true) updates.vkChecking = false;
    chrome.storage.local.set(updates).catch(() => null);
  });
});

refreshVkWatchdog().catch((error) => {
  console.error('[VK Watchdog] Ошибка запуска предохранителя:', error);
});

const WEBSITE_VERIFY_TOTAL_TIMEOUT_MS = 12000;
const WEBSITE_FETCH_TIMEOUT_MS = 4000;
const WEBSITE_HTML_LIMIT_BYTES = 50 * 1024;

const BLOCKED_SITE_DOMAINS = new Set([
  'ozon.ru', 'wildberries.ru', 'market.yandex.ru', 'avito.ru', 'youla.ru', 'aliexpress.ru',
  'megamarket.ru', 'kazanexpress.ru', 'flowwow.com', 'vk.com', 'vk.ru', 'vk.cc', 'vk.me',
  't.me', 'telegram.me', 'telegram.org', 'ok.ru', 'instagram.com', 'youtube.com', 'youtu.be',
  'tiktok.com', 'dzen.ru', 'wa.me', 'whatsapp.com', 'viber.com', 'taplink.cc', 'taplink.ru',
  'linktr.ee', 'mssg.me', 'hipolink.me', 'yandex.ru', '2gis.ru', 'google.com', 'zoon.ru',
  'profi.ru', 'yclients.com', 'dikidi.net', 'max.ru', 'web.max.ru', 'gosuslugi.ru', 'knd.gov.ru',
  'mail.ru', 'bk.ru', 'inbox.ru', 'list.ru', 'gmail.com', 'ya.ru'
]);

const FREE_PLATFORM_DOMAINS = new Set([
  'tilda.ws', 'tb.ru', 'nethouse.ru', 'lpmotors.ru', 'wixsite.com', 'blogspot.com', 'github.io'
]);

const TWO_PART_ZONES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'me.uk', 'com.ru', 'org.ru', 'net.ru', 'pp.ru', 'msk.ru', 'spb.ru',
  'com.ua', 'in.ua', 'kiev.ua', 'com.kz', 'com.by', 'co.kz', 'co.by', 'com.ge', 'com.am',
  'com.az', 'com.uz', 'co.il', 'com.tr', 'co.jp', 'com.cn', 'com.au', 'net.au', 'org.au', 'co.nz'
]);

function getRegistrableDomain(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;

  for (const platform of FREE_PLATFORM_DOMAINS) {
    if (host === platform || host.endsWith(`.${platform}`)) return platform;
  }

  const lastTwoLabels = labels.slice(-2).join('.');
  if (TWO_PART_ZONES.has(lastTwoLabels) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return lastTwoLabels;
}

function isDomainInList(hostname, registrableDomain, domainList) {
  for (const domain of domainList) {
    if (hostname === domain || registrableDomain === domain) return true;
    if (hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function decodeVkRedirectUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    return '';
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const isVkHost = host === 'vk.com' || host === 'vk.ru' || host.endsWith('.vk.com') || host.endsWith('.vk.ru');
  if (!isVkHost || !/\/away\.php$/i.test(parsed.pathname)) return parsed.href;

  let target = parsed.searchParams.get('to') || '';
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

function parseSiteUrl(rawUrl) {
  let value = String(rawUrl || '').trim();
  if (!value) return '';

  value = decodeVkRedirectUrl(value) || value;
  value = value.trim().replace(/[.,;:!?)\]»"']+$/, '');
  if (!value) return '';

  if (value.startsWith('//')) value = `https:${value}`;
  else if (!/^https?:\/\//i.test(value)) value = `https://${value}`;

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (/\/away\.php$/i.test(parsed.pathname)) return '';
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!hostname || !hostname.includes('.')) return '';
    return `${parsed.protocol}//${hostname}${parsed.pathname}${parsed.search}`;
  } catch (error) {
    return '';
  }
}

function analyzeSiteCandidate(rawUrl) {
  const normalizedUrl = parseSiteUrl(rawUrl);
  if (!normalizedUrl) return null;

  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch (error) {
    return null;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const registrableDomain = getRegistrableDomain(hostname);
  const info = { url: normalizedUrl, hostname, registrableDomain };

  if (isDomainInList(hostname, registrableDomain, BLOCKED_SITE_DOMAINS)) {
    return { ...info, kind: 'blocked' };
  }
  if (isDomainInList(hostname, registrableDomain, FREE_PLATFORM_DOMAINS)) {
    return { ...info, kind: 'free_platform' };
  }
  return { ...info, kind: 'site' };
}

function normalizePhoneDigits(rawValue) {
  const digits = String(rawValue || '').replace(/\D+/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

function extractPhoneNumbers(text) {
  const phones = new Set();
  const pattern = /(?<!\d)(?:\+?7|8)?[\s(.-]*\d{3}[\s).-]*\d{3}[\s.-]*\d{2}[\s.-]*\d{2}(?!\d)/g;
  const matches = String(text || '').match(pattern) || [];
  matches.forEach((match) => {
    const phone = normalizePhoneDigits(match);
    if (phone.length === 10) phones.add(phone);
  });
  return Array.from(phones);
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/&#(\d+);/g, (match, decimal) => {
      const code = Number(decimal);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    });
}

function stripHtmlToText(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSiteData(html) {
  const rawHtml = String(html || '');
  const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = stripHtmlToText(titleMatch ? titleMatch[1] : '').slice(0, 300);
  const h1Matches = [...rawHtml.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)];
  const h1 = h1Matches
    .map((match) => stripHtmlToText(match[1]))
    .filter(Boolean)
    .join(' ')
    .slice(0, 300);
  const text = stripHtmlToText(rawHtml).slice(0, 60000);
  const telLinks = [...rawHtml.matchAll(/href\s*=\s*["']tel:([^"']+)["']/gi)].map((match) => match[1]);

  const phones = new Set();
  extractPhoneNumbers(`${title} ${h1} ${text}`).forEach((phone) => phones.add(phone));
  telLinks.forEach((value) => {
    const phone = normalizePhoneDigits(decodeHtmlEntities(value));
    if (phone.length === 10) phones.add(phone);
  });

  const isCaptcha = /captcha|я не робот|подтвердите, что вы не робот|verify you are (?:a )?human|access denied|доступ ограничен/i
    .test(`${title} ${h1} ${text.slice(0, 3000)}`);

  return { title, h1, text, phones: Array.from(phones), isCaptcha };
}

async function fetchSiteHtml(url, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Language': 'ru,en;q=0.8'
      }
    });

    const finalUrl = response.url || url;
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    const isHtml = !contentType
      || contentType.includes('html')
      || contentType.includes('xml')
      || contentType.includes('text/plain');
    let html = '';

    if (isHtml && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let received = 0;
      try {
        while (received < WEBSITE_HTML_LIMIT_BYTES) {
          const { done, value } = await reader.read();
          if (done || !value || value.length === 0) break;
          const remaining = WEBSITE_HTML_LIMIT_BYTES - received;
          const chunk = value.length > remaining ? value.subarray(0, remaining) : value;
          received += chunk.length;
          html += decoder.decode(chunk, { stream: true });
          if (chunk.length < value.length) break;
        }
      } finally {
        try {
          await reader.cancel();
        } catch (error) {
          // Поток уже закрыт — ничего страшного.
        }
      }
    } else if (isHtml) {
      const bodyText = await response.text();
      html = bodyText.slice(0, WEBSITE_HTML_LIMIT_BYTES);
    }

    return { ok: response.ok, status: response.status, finalUrl, html, contentType };
  } finally {
    clearTimeout(timeoutId);
  }
}

const SITE_MATCH_STOP_WORDS = new Set([
  'россия', 'российская', 'федерация', 'улица', 'проспект', 'переулок', 'бульвар', 'шоссе', 'площадь',
  'город', 'область', 'район', 'республика', 'край', 'дом', 'корпус', 'строение', 'офис', 'этаж',
  'помещение', 'магазин', 'салон', 'студия', 'компания', 'интернет', 'доставка', 'заказ', 'заказы',
  'услуги', 'товары', 'работаем', 'лучшие', 'новости', 'контакты', 'главная', 'каталог', 'корзина',
  'цены', 'адрес', 'телефон', 'режим', 'работы', 'наш', 'наша', 'наши', 'ваш', 'ваша', 'ваши', 'для',
  'или', 'что', 'как', 'это', 'все', 'под', 'при', 'про', 'без', 'также', 'более', 'можно', 'если',
  'очень', 'после', 'через', 'между', 'будет', 'есть', 'были', 'было', 'вас', 'вам', 'мы', 'вы',
  'about', 'contact', 'contacts', 'home', 'shop', 'online', 'official', 'site', 'website', 'your',
  'with', 'from', 'that', 'this', 'have', 'will', 'more', 'best', 'store', 'price', 'order'
]);

function normalizeMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeMatchText(value) {
  const normalized = normalizeMatchText(value);
  return normalized ? normalized.split(' ') : [];
}

function significantTokens(value, minLength) {
  return [...new Set(tokenizeMatchText(value)
    .filter((token) => token.length >= minLength && !SITE_MATCH_STOP_WORDS.has(token) && !/^\d+$/.test(token)))];
}

function matchSiteWithCommunity(siteData, vkData) {
  const pageText = normalizeMatchText(`${siteData.title} ${siteData.h1} ${siteData.text}`);
  const pageTokens = new Set(pageText ? pageText.split(' ') : []);
  const paddedPageText = ` ${pageText} `;

  const vkPhone = normalizePhoneDigits(vkData?.vkPhone || '');
  const phoneMatch = vkPhone.length === 10 && siteData.phones.includes(vkPhone);

  const normalizedName = normalizeMatchText(vkData?.vkName || '');
  const nameMatch = normalizedName.length >= 4 && paddedPageText.includes(` ${normalizedName} `);

  const locationTokens = significantTokens(vkData?.vkAddress || '', 4);
  const locationMatch = locationTokens.some((token) => pageTokens.has(token));

  const thematicTokens = significantTokens(`${vkData?.vkName || ''} ${vkData?.vkDescription || ''}`, 5);
  const thematicHits = thematicTokens.filter((token) => pageTokens.has(token)).length;
  const thematicMatch = thematicHits >= 2;

  if (phoneMatch) return { matched: true, reason: 'phone' };
  if (nameMatch && (locationMatch || thematicMatch)) {
    return { matched: true, reason: locationMatch ? 'name+address' : 'name+thematic' };
  }
  return { matched: false, reason: '' };
}

async function handleVerifyWebsitesRequest(message) {
  const vkData = message?.vkData && typeof message.vkData === 'object' ? message.vkData : {};
  const rawCandidates = Array.isArray(message?.candidates) ? message.candidates : [];
  const deadline = Date.now() + WEBSITE_VERIFY_TOTAL_TIMEOUT_MS;

  const analyzed = [];
  const seenUrls = new Set();
  for (const rawCandidate of rawCandidates) {
    const info = analyzeSiteCandidate(rawCandidate);
    if (!info) continue;
    if (info.kind === 'blocked') {
      console.log('[Site Verifier] Кандидат отброшен фильтром доменов:', info.hostname, '->', info.registrableDomain);
      continue;
    }
    if (seenUrls.has(info.url)) continue;
    seenUrls.add(info.url);
    analyzed.push(info);
  }

  if (analyzed.length === 0) {
    console.log('[Site Verifier] После фильтра доменов кандидатов не осталось');
    return { siteStatus: 'no_website', detectedSiteUrl: '', candidates: [] };
  }

  let freePlatformCandidate = analyzed.find((info) => info.kind === 'free_platform') || null;
  const siteCandidates = analyzed.filter((info) => info.kind === 'site');

  if (siteCandidates.length === 0) {
    console.log('[Site Verifier] Кандидат только на бесплатной платформе:', freePlatformCandidate?.url);
    return {
      siteStatus: 'uncertain',
      detectedSiteUrl: freePlatformCandidate?.url || '',
      candidates: analyzed.map((info) => info.url)
    };
  }

  let uncertainUrl = '';

  for (const candidate of siteCandidates) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 200) {
      console.warn('[Site Verifier] Общий таймаут проверки сайтов исчерпан');
      break;
    }

    const requestTimeout = Math.min(WEBSITE_FETCH_TIMEOUT_MS, remainingMs);
    let page = null;
    try {
      page = await fetchSiteHtml(candidate.url, requestTimeout);
    } catch (error) {
      const reason = error?.name === 'AbortError' ? 'таймаут' : (error?.message || String(error));
      console.warn('[Site Verifier] Сайт недоступен:', candidate.url, reason);
      if (!uncertainUrl) uncertainUrl = candidate.url;
      continue;
    }

    const finalInfo = analyzeSiteCandidate(page.finalUrl || candidate.url);
    if (!finalInfo || finalInfo.kind === 'blocked') {
      console.log('[Site Verifier] После редиректа домен запрещён, кандидат отброшен:', page.finalUrl);
      continue;
    }
    if (finalInfo.kind === 'free_platform') {
      if (!freePlatformCandidate) freePlatformCandidate = finalInfo;
      continue;
    }

    const effectiveUrl = finalInfo.url;

    if (!page.ok) {
      console.warn('[Site Verifier] Сайт ответил ошибкой:', effectiveUrl, page.status);
      if (!uncertainUrl) uncertainUrl = effectiveUrl;
      continue;
    }

    const siteData = extractSiteData(page.html);
    if (!siteData.text && !siteData.title) {
      console.warn('[Site Verifier] На странице нет разбираемого текста:', effectiveUrl);
      if (!uncertainUrl) uncertainUrl = effectiveUrl;
      continue;
    }
    if (siteData.isCaptcha) {
      console.warn('[Site Verifier] На сайте капча или защита от ботов:', effectiveUrl);
      if (!uncertainUrl) uncertainUrl = effectiveUrl;
      continue;
    }

    const match = matchSiteWithCommunity(siteData, vkData);
    if (match.matched) {
      console.log('[Site Verifier] Подтверждён собственный сайт:', effectiveUrl, '| совпадение:', match.reason);
      return { siteStatus: 'verified_website', detectedSiteUrl: effectiveUrl, matchReason: match.reason };
    }

    console.log('[Site Verifier] Сайт открылся, но совпадений с сообществом нет:', effectiveUrl);
    if (!uncertainUrl) uncertainUrl = effectiveUrl;
  }

  if (uncertainUrl) return { siteStatus: 'uncertain', detectedSiteUrl: uncertainUrl };
  if (freePlatformCandidate) {
    return { siteStatus: 'uncertain', detectedSiteUrl: freePlatformCandidate.url };
  }
  return { siteStatus: 'no_website', detectedSiteUrl: '' };
}

// ===== CRM: анализ переписки клиента (Gemini с автоматическим откатом на локальный анализатор) =====

// Приводит сообщения к единому виду (direction + daysAgo), чтобы и Gemini, и локальный анализатор
// видели одинаковые данные независимо от того, кто и как собрал переписку.
function crmEnrichClientForAnalysis(client) {
  const safeClient = client && typeof client === 'object' ? client : {};
  const rawMessages = Array.isArray(safeClient.messages) ? safeClient.messages : [];
  const messages = rawMessages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const direction = message.direction === 'outgoing' || message.outgoing === true ? 'outgoing' : 'incoming';
    const daysAgoValue = Number(message.daysAgo);
    const daysAgo = message.daysAgo === null || message.daysAgo === undefined || !Number.isFinite(daysAgoValue)
      ? null
      : Math.max(0, Math.floor(daysAgoValue));
    return { ...message, direction, outgoing: direction === 'outgoing', daysAgo };
  });
  return { ...safeClient, messages };
}

async function handleCrmAnalyzeDialog(message) {
  const client = crmEnrichClientForAnalysis(message && message.client);
  const state = await chrome.storage.local.get({ crmSettings: {} });
  const settings = state.crmSettings && typeof state.crmSettings === 'object' ? state.crmSettings : {};
  const apiKey = String(settings.geminiApiKey || '').trim();

  if (typeof CrmAnalyzer === 'object' && CrmAnalyzer !== null && typeof CrmAnalyzer.analyzeDialog === 'function') {
    const analysis = await CrmAnalyzer.analyzeDialog(client, apiKey);
    const lastMessage = Array.isArray(client.messages) && client.messages.length > 0
      ? client.messages[client.messages.length - 1]
      : null;
    console.log('[CRM Analyzer] Анализ готов:', {
      name: client.name || '',
      source: analysis.source,
      status: analysis.status,
      score: analysis.score,
      confidence: analysis.confidence,
      lastDirection: lastMessage ? lastMessage.direction : null,
      lastDaysAgo: lastMessage ? lastMessage.daysAgo : null
    });
    return { analysis };
  }

  console.warn('[CRM Analyzer] client_analyzer.js не загружен — возвращаю аварийный нейтральный результат');
  return {
    analysis: {
      status: 'waiting',
      statusLabel: 'Ждёт ответа',
      score: 30,
      category: 'Низкая',
      confidence: 0.5,
      summary: 'Анализ недоступен',
      reason: 'Модуль анализа не загружен',
      positive: [],
      negative: [],
      objections: [],
      rejectionReason: null,
      nextAction: 'Повторить анализ позже',
      probability: null,
      history_complete: Boolean(client.history_complete === true),
      source: 'local'
    }
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === 'PARSE_ORG_CARD' && typeof message.url === 'string') {
    inspectOrganizationInBackgroundTab(message.url)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Parser background] Ошибка фоновой проверки организации:', error);
        sendResponse({ saved: false, error: error.message });
      });
    return true;
  }

  if (message?.action === 'CLOSE_VK_CHECKER_TAB' && sender.tab?.id) {
    chrome.tabs.remove(sender.tab.id);
  }

  if (message?.action === 'VK_CHECKER_ACTIVE' && sender.tab?.id) {
    rememberVkCheckerTab(sender.tab.id);
    scheduleVkWatchdog();
  }

  if (message?.action === 'VERIFY_WEBSITES') {
    handleVerifyWebsitesRequest(message)
      .then(sendResponse)
      .catch((error) => {
        console.error('[Site Verifier] Ошибка проверки сайтов-кандидатов:', error);
        sendResponse({ siteStatus: 'uncertain', detectedSiteUrl: '' });
      });
    return true;
  }

  if (message?.action === 'CRM_ANALYZE_DIALOG') {
    handleCrmAnalyzeDialog(message)
      .then(sendResponse)
      .catch((error) => {
        console.error('[CRM Analyzer] Ошибка анализа переписки:', error);
        sendResponse({ analysis: null, error: (error && error.message) || String(error) });
      });
    return true;
  }
});