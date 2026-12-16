(() => {
  'use strict';

  // Модуль не зависит от chrome.* и DOM: используется и в popup, и в content script vk_checker.js.
  const FACTOR_WEIGHTS = {
    needSite: 30,
    activity: 20,
    commercial: 15,
    audience: 10,
    engagement: 10,
    reputation: 10,
    contactability: 5
  };

  const TOTAL_WEIGHT = Object.keys(FACTOR_WEIGHTS).reduce((sum, key) => sum + FACTOR_WEIGHTS[key], 0);

  const LEAD_STAGES = ['found', 'checked', 'contacted', 'replied', 'interested', 'quoted', 'ordered'];

  const STAGE_LABELS = {
    found: 'Найдена',
    checked: 'Проверена',
    contacted: 'Написал',
    replied: 'Ответили',
    interested: 'Интерес',
    quoted: 'Озвучил цену',
    ordered: 'Заказали'
  };

  const PRIOR_RATING = 4.5;
  const PRIOR_REVIEWS_WEIGHT = 10;
  const UNKNOWN_REVIEWS_PRIOR_WEIGHT = 1;
  const UNKNOWN_REVIEWS_PRIOR_TOTAL = 6;

  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  function finiteOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function getAudienceSegment(membersCount) {
    const count = finiteOrNull(membersCount);
    if (count === null || count < 0) return null;
    if (count < 500) return 'XS';
    if (count < 2000) return 'S';
    if (count < 10000) return 'M';
    if (count < 50000) return 'L';
    return 'XL';
  }

  // Потребность в сайте (вес 30).
  function scoreNeedSite(lead) {
    const status = lead && lead.siteStatus;
    if (status === 'no_website') return 1;
    if (status === 'uncertain') return 0.65;
    if (status === 'verified_website') return 0.05;
    return null;
  }

  // Активность бизнеса (вес 20): свежесть последнего поста.
  function scoreActivity(lead) {
    const activity = (lead && lead.activityMetrics) || {};
    const rawDays = activity.lastPostDaysAgo === undefined ? (lead && lead.lastPostDaysAgo) : activity.lastPostDaysAgo;
    const days = finiteOrNull(rawDays);
    if (days === null || days < 0) return null;
    if (days <= 7) return 1;
    if (days <= 30) return 0.7;
    if (days <= 90) return 0.3;
    return 0;
  }

  // Коммерческий потенциал (вес 15): товары/услуги + описание + адрес.
  function scoreCommercial(lead) {
    const safeLead = lead || {};
    const hasProductsKnown = typeof safeLead.hasProductsBlock === 'boolean';
    const description = String(safeLead.vkDescription || '').trim();
    const address = String(safeLead.vkAddress || '').trim();
    const known = hasProductsKnown || description.length > 0 || address.length > 0 || safeLead.vkChecked === true;
    if (!known) return null;

    let value = 0;
    if (safeLead.hasProductsBlock === true) value += 0.45;
    if (description.length >= 30) value += 0.35;
    else if (description.length > 0) value += 0.2;
    if (address) value += 0.2;
    return clamp(value, 0, 1);
  }

  // Аудитория (вес 10): оптимален малый/средний бизнес.
  function scoreAudience(lead) {
    const count = finiteOrNull(lead && lead.membersCount);
    if (count === null || count < 0) return null;
    if (count < 150) return 0.3;
    if (count < 500) return 0.6;
    if (count < 2000) return clamp(0.85 + 0.1 * ((count - 500) / 1499), 0.85, 0.95);
    if (count < 10000) return clamp(0.95 + 0.05 * ((count - 2000) / 7999), 0.95, 1);
    if (count < 50000) return 0.75;
    return 0.4;
  }

  // Вовлечённость (вес 10): медианный ER постов.
  function scoreEngagement(lead) {
    const activity = (lead && lead.activityMetrics) || {};
    const rawEr = activity.medianER === undefined ? (lead && lead.medianER) : activity.medianER;
    const er = finiteOrNull(rawEr);
    if (er === null || er < 0) return null;
    if (er >= 1.5) return 1;
    if (er >= 0.5) return 0.75;
    if (er >= 0.1) return 0.4;
    return 0.15;
  }

  // Репутация (вес 10): байесовская корректировка рейтинга.
  function adjustRating(rating, reviewsCount) {
    const reviews = finiteOrNull(reviewsCount);
    if (reviews !== null && reviews >= 0) {
      return (reviews * rating + PRIOR_REVIEWS_WEIGHT * PRIOR_RATING) / (reviews + PRIOR_REVIEWS_WEIGHT);
    }
    // Количество отзывов неизвестно: осторожная оценка без выдумывания числа отзывов.
    const priorWeight = UNKNOWN_REVIEWS_PRIOR_TOTAL - UNKNOWN_REVIEWS_PRIOR_WEIGHT;
    return (UNKNOWN_REVIEWS_PRIOR_WEIGHT * rating + priorWeight * PRIOR_RATING) / UNKNOWN_REVIEWS_PRIOR_TOTAL;
  }

  function scoreReputation(lead) {
    const rating = finiteOrNull(lead && lead.rating);
    if (rating === null || rating <= 0 || rating > 5) return null;
    const adjusted = adjustRating(rating, lead.reviewsCount);
    return clamp((adjusted - 3) / 2, 0, 1);
  }

  // Контактность (вес 5).
  function scoreContactability(lead) {
    const safeLead = lead || {};
    const contactability = safeLead.contactability || {};
    const phone = String(safeLead.vkPhone || contactability.vkPhone || '').trim();
    const contactUrl = String(safeLead.contactUrl || contactability.contactUrl || '').trim();
    const hasGroupMessages = safeLead.hasGroupMessages === true || contactability.hasGroupMessages === true;
    const known = Boolean(phone || contactUrl || hasGroupMessages) || safeLead.vkChecked === true;
    if (!known) return null;

    const hasDirectContact = Boolean(contactUrl || hasGroupMessages);
    if (hasDirectContact && phone) return 1;
    if (hasDirectContact || phone) return 0.7;
    return 0;
  }

  function getScoreTier(score) {
    const value = finiteOrNull(score);
    if (value === null) return 'Низкая';
    if (value >= 85) return 'Очень высокая';
    if (value >= 70) return 'Высокая';
    if (value >= 50) return 'Хорошая';
    if (value >= 30) return 'Умеренная';
    return 'Низкая';
  }

  /**
   * Условная оценка перспективности лида (0..100). Не является статистической вероятностью заказа.
   * Неизвестные факторы (null) исключаются из знаменателя, чтобы не занижать карточки со скрытыми данными.
   */
  function calculateLeadScore(lead) {
    const safeLead = lead && typeof lead === 'object' ? lead : {};

    const factors = [
      { key: 'needSite', weight: FACTOR_WEIGHTS.needSite, value: scoreNeedSite(safeLead) },
      { key: 'activity', weight: FACTOR_WEIGHTS.activity, value: scoreActivity(safeLead) },
      { key: 'commercial', weight: FACTOR_WEIGHTS.commercial, value: scoreCommercial(safeLead) },
      { key: 'audience', weight: FACTOR_WEIGHTS.audience, value: scoreAudience(safeLead) },
      { key: 'engagement', weight: FACTOR_WEIGHTS.engagement, value: scoreEngagement(safeLead) },
      { key: 'reputation', weight: FACTOR_WEIGHTS.reputation, value: scoreReputation(safeLead) },
      { key: 'contactability', weight: FACTOR_WEIGHTS.contactability, value: scoreContactability(safeLead) }
    ];

    let weightedSum = 0;
    let knownWeight = 0;
    const detail = {};
    factors.forEach((factor) => {
      const value = finiteOrNull(factor.value);
      detail[factor.key] = value;
      if (value === null) return;
      knownWeight += factor.weight;
      weightedSum += factor.weight * value;
    });

    const rawScore = knownWeight > 0 ? Math.round((weightedSum / knownWeight) * 100) : 0;
    const score = clamp(rawScore, 0, 100);

    return {
      score,
      tier: getScoreTier(score),
      confidence: Math.round((knownWeight / TOTAL_WEIGHT) * 100),
      knownFactors: factors.filter((factor) => detail[factor.key] !== null).length,
      totalFactors: factors.length,
      factors: detail
    };
  }

  function buildFeaturesSnapshot(lead) {
    const safeLead = lead && typeof lead === 'object' ? lead : {};
    const activity = safeLead.activityMetrics || {};
    const storedScore = safeLead.leadScore && Number.isFinite(Number(safeLead.leadScore.score))
      ? Number(safeLead.leadScore.score)
      : null;
    return {
      communityId: safeLead.communityId || null,
      membersCount: finiteOrNull(safeLead.membersCount),
      rating: finiteOrNull(safeLead.rating),
      reviewsCount: finiteOrNull(safeLead.reviewsCount),
      medianER: finiteOrNull(activity.medianER === undefined ? safeLead.medianER : activity.medianER),
      siteStatus: safeLead.siteStatus || null,
      leadScore: storedScore === null ? calculateLeadScore(safeLead).score : storedScore
    };
  }

  function normalizeCrmHistory(lead) {
    const safeLead = lead && typeof lead === 'object' ? lead : {};
    const source = safeLead.crmHistory && typeof safeLead.crmHistory === 'object' ? safeLead.crmHistory : {};
    const fallbackStage = safeLead.vkChecked === true ? 'checked' : 'found';
    const stage = LEAD_STAGES.includes(source.stage) ? source.stage : fallbackStage;
    return {
      stage,
      contactedAt: finiteOrNull(source.contactedAt),
      updatedAt: finiteOrNull(source.updatedAt) || Date.now(),
      featuresSnapshot: source.featuresSnapshot && typeof source.featuresSnapshot === 'object'
        ? source.featuresSnapshot
        : buildFeaturesSnapshot(safeLead)
    };
  }

  function updateCrmStage(lead, stage, options) {
    const safeLead = lead && typeof lead === 'object' ? lead : {};
    const opts = options || {};
    const next = normalizeCrmHistory(safeLead);
    if (LEAD_STAGES.includes(stage)) next.stage = stage;
    const now = Date.now();
    next.updatedAt = now;
    if (opts.contacted === true) next.contactedAt = now;
    if (opts.snapshot === true) next.featuresSnapshot = buildFeaturesSnapshot(safeLead);
    return next;
  }

  const api = {
    FACTOR_WEIGHTS,
    TOTAL_WEIGHT,
    LEAD_STAGES,
    STAGE_LABELS,
    getAudienceSegment,
    adjustRating,
    getScoreTier,
    calculateLeadScore,
    buildFeaturesSnapshot,
    normalizeCrmHistory,
    updateCrmStage
  };

  if (typeof globalThis !== 'undefined') globalThis.VkLeadScoring = api;
  else if (typeof self !== 'undefined') self.VkLeadScoring = api;
})();
