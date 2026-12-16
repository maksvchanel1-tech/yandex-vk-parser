(() => {
  'use strict';

  // Модуль анализа переписки для вкладки «Клиенты». Работает в service worker (background.js)
  // и не зависит от DOM: сначала пробуем Google Gemini, при любой ошибке — встроенный локальный анализатор.

  const CRM_BASE_SCORE = 30;
  const CRM_STATUSES = ['interested', 'waiting', 'rejected', 'success'];
  const CRM_STATUS_LABELS = {
    interested: 'Заинтересован',
    waiting: 'Ждёт ответа',
    rejected: 'Отказался',
    success: 'Успешный'
  };

  const CRM_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const CRM_GEMINI_TIMEOUT_MS = 20000;

  // Прямой отказ — снимаем 60 баллов и ставим высокую уверенность.
  // «Да я и сам умею» — тоже прямой отказ (клиент сделает сайт сам).
  const REJECTION_HARD = /(не\s*интересн\w*|не\s*нужн\w*|не\s*актуальн\w*|не\s*занима\w*|не\s*требует\w*|не\s*надо|отказ\w*|не\s*планир\w*|не\s*хотим|не\s*будем|не\s*рассматрива\w*|не\s*для\s*нас|нет,?\s*спасибо|спасибо,?\s*не\s*надо|не\s*наш\s*профиль|я\s*и\s*сам\s*умею|я\s*сам\s*умею|сам\s*умею)/i;
  // Мягкий отказ (причина) — снимаем 35 баллов.
  const REJECTION_SOFT = /(уже\s*есть\s*сайт|сайт\s*уже\s*есть|есть\s*свой\s*сайт|сайт\s*есть|работаем\s*с\s*другим\w*|есть\s*подрядчик|есть\s*свой\s*человек|делает\s*друг\w*|есть\s*кому\s*делать)/i;
  // Интерес: вопросы про цену, сроки, примеры, функционал.
  // Границы слов важны: «например» не должно считаться просьбой о примере, а «сценарий» — вопросом о цене.
  const INTEREST_PRICE = /(?:^|[^а-яёa-z])(сколько|цен[аыуе]|стоимост\w*|прайс\w*|поч[её]м|тариф\w*|по\s*деньгам)/i;
  const INTEREST_TERMS = /(?:^|[^а-яёa-z])(срок\w*|сколько\s*времени|когда\s*будет|когда\s*готов\w*|как\s*быстро|дедлайн\w*|за\s*сколько\s*дней)/i;
  const INTEREST_EXAMPLES = /(?:^|[^а-яёa-z])(пример\w*|портфолио|покажите|можно\s*посмотреть|как\s*выглядит|продемонстрир\w*|кейс\w*|скинь\w*|скин\w*|пришли\w*|вышли\w*|отправь\w*)/i;
  // Согласие / живой интерес: «да», «интересно», «давайте», «ок» и т.п.
  const INTEREST_AGREE = /(?:^|[^а-яёa-z])(да|ага|угу|ок|окей|давай|давайте|интересно|согласен|согласна|подходит|беру|хочу)(?![а-яёa-z])/i;
  // Молчание: последним писал я, и с тех пор прошло больше 7 дней.
  const CRM_SILENCE_DAYS_LIMIT = 7;
  const CRM_SILENCE_PENALTY = 40;
  const CRM_SILENCE_REASON = 'Клиент не отвечает более 7 дней';
  const CRM_SILENCE_REASON_BOT = 'Клиент не отвечает более 7 дней (ответы бота проигнорированы)';
  const INTEREST_FEATURES = /(функционал\w*|каталог|корзин\w*|что\s*входит|как\s*это\s*работает|оплат[ауы]|доставк\w*|личный\s*кабинет|админк\w*|интеграц\w*|форм[аы]\s*заявк\w*)/i;
  const INTEREST_INITIATIVE = /(хочу|нужен\s*сайт|нужна\s*страница|нужен\s*лендинг|заказать|оформить|давайте\s*попробуем|готов\w*\s*обсуд\w*|интересн\w*,?\s*расскаж\w*|расскажите\s*подробнее|пришлите\s*кп|вышлите\s*кп|что\s*предлагаете)/i;
  // Возражения (не отказ).
  const OBJECTION_PATTERN = /(дорого|дороговато|не\s*по\s*карману|нет\s*денег|дешевле|скидк\w*|надо\s*подумать|подумаю|позже|не\s*сейчас|позже\s*верн\w*|посоветуюсь|уточню|перезвон\w*|не\s*тороплюсь)/i;
  // Подтверждение заказа / оплаты.
  const SUCCESS_PATTERN = /(оплатил|оплатила|перев[её]л|перевела|оплата\s*прошла|готов\w*\s*начинать|давайте\s*начинать|приступайте|договорились,?\s*работаем|заказ\s*подтверждаю|высылаю\s*тз|отправил\s*тз|жду\s*реквизиты|скиньте\s*реквизиты)/i;
  // Типичные фразы чат-ботов и автоответчиков сообществ ВК: не считаем их интересом или инициативой клиента.
  const BOT_PHRASES = [
    /рады\s+видеть\s+вас/i,
    /выберите\s+пункт/i,
    /нажмите\s+кнопку/i,
    /воспользуйтесь\s+меню/i,
    /бот[-\s]?помощник/i,
    /автоответчик/i,
    /менеджер\s+скоро\s+ответит/i,
    /спасибо\s+за\s+обращение/i,
    /оставьте\s+(свой\s+)?номер\s+телефона/i,
    /наш\s+график\s+работы/i,
    /добро\s+пожаловать/i,
    /рады\s+приветствовать/i,
    /это\s+автоматическ\w+\s+сообщени/i,
    // Автоответчики «Открытых линий» (Битрикс24 и аналоги)
    /открыт(ую|ая|ой|а)\s+лини/i,
    /ответит\s+первый\s+освободивш/i,
    /оцените\s+качество\s+обслуживания/i,
    /отправьте:?\s*1/i,
    /1\s*[-–—]\s*хорошо,?\s*0\s*[-–—]\s*плохо/i,
    /спасибо,?\s*что\s+обратил/i
  ];

  function crmClamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  function crmShorten(rawText, maxLength) {
    const limit = maxLength || 90;
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (text.length <= limit) return text;
    return `${text.slice(0, limit - 1)}…`;
  }

  function crmGetScoreCategory(score) {
    const value = Number(score);
    if (!Number.isFinite(value)) return 'Минимальная';
    if (value >= 70) return 'Высокая';
    if (value >= 45) return 'Средняя';
    if (value >= 20) return 'Низкая';
    return 'Минимальная';
  }

  function crmGetStatusLabel(status) {
    return CRM_STATUS_LABELS[status] || CRM_STATUS_LABELS.waiting;
  }

  function crmNormalizeDaysAgo(rawValue) {
    if (rawValue === null || rawValue === undefined || rawValue === '') return null;
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.floor(value);
  }

  function crmGetMessages(client) {
    const list = client && Array.isArray(client.messages) ? client.messages : [];
    return list
      .filter((message) => message && String(message.text || '').trim())
      .map((message) => {
        const direction = message.direction === 'outgoing' || message.outgoing === true ? 'outgoing' : 'incoming';
        return {
          text: String(message.text).replace(/\s+/g, ' ').trim(),
          direction,
          outgoing: direction === 'outgoing',
          daysAgo: crmNormalizeDaysAgo(message.daysAgo),
          date: String(message.date || '').trim(),
          time: String(message.timeLabel || message.datetime || '').trim()
        };
      });
  }

  // lastMsg = messages[messages.length - 1] в хронологическом порядке.
  function crmGetLastMessage(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const lastMessage = list.length > 0 ? list[list.length - 1] : null;
    if (!lastMessage) {
      return { lastMessage: null, lastIsOutgoing: false, lastDaysAgo: null, silentTooLong: false };
    }
    const lastIsOutgoing = lastMessage.direction === 'outgoing';
    const lastDaysAgo = lastIsOutgoing ? crmNormalizeDaysAgo(lastMessage.daysAgo) : null;
    const silentTooLong = lastIsOutgoing && lastDaysAgo !== null && lastDaysAgo > CRM_SILENCE_DAYS_LIMIT;
    return { lastMessage, lastIsOutgoing, lastDaysAgo, silentTooLong };
  }

  function crmHasQuestion(rawText) {
    return /\?/.test(String(rawText || ''));
  }

  function crmIsBotMessage(rawText) {
    const text = String(rawText || '');
    if (!text) return false;
    return BOT_PHRASES.some((pattern) => pattern.test(text));
  }

  function crmGetFirstOutgoingIndex(messages) {
    const list = Array.isArray(messages) ? messages : [];
    return list.findIndex((message) => message && message.direction === 'outgoing');
  }

  // Стандартный автоответчик ВК при открытии диалога: самое первое сообщение — входящее,
  // после него идут только наши исходящие, новых ответов клиента ещё не было.
  function crmIsWelcomeBotDialogue(messages) {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length < 2) return false;
    if (!list[0] || list[0].direction !== 'incoming') return false;
    const firstOutgoingIndex = crmGetFirstOutgoingIndex(list);
    if (firstOutgoingIndex < 1) return false;
    return !list.slice(firstOutgoingIndex + 1).some((message) => message && message.direction !== 'outgoing');
  }

  // Живые входящие сообщения клиента: без шаблонных фраз чат-ботов/автоответчиков
  // и без авто-приветствия сообщества ВК, отправленного при открытии диалога.
  function crmGetLiveIncomingMessages(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const welcomeBot = crmIsWelcomeBotDialogue(list);
    const firstOutgoingIndex = crmGetFirstOutgoingIndex(list);
    return list.filter((message, index) => {
      if (!message || message.direction === 'outgoing') return false;
      if (crmIsBotMessage(message.text)) return false;
      if (welcomeBot && index < firstOutgoingIndex) return false;
      return true;
    });
  }

  // Тишина по дате нашего последнего исходящего — нужна, когда последним входящим было сообщение бота.
  function crmGetLastOutgoingSilence(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index];
      if (message && message.direction === 'outgoing') {
        const daysAgo = crmNormalizeDaysAgo(message.daysAgo);
        return { message, daysAgo, silentTooLong: daysAgo !== null && daysAgo > CRM_SILENCE_DAYS_LIMIT };
      }
    }
    return { message: null, daysAgo: null, silentTooLong: false };
  }

  // Сообщение игнорируется как бот/автоответчик (включая авто-приветствие при открытии диалога).
  function crmIsIgnoredBotMessage(messages, index) {
    const list = Array.isArray(messages) ? messages : [];
    const message = list[index];
    if (!message || message.direction !== 'incoming') return false;
    if (crmIsBotMessage(message.text)) return true;
    return crmIsWelcomeBotDialogue(list) && index < crmGetFirstOutgoingIndex(list);
  }

  // Последнее ЖИВОЕ сообщение диалога: сообщения ботов/автоответчиков в конце переписки игнорируются.
  function crmGetLastLiveMessage(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (crmIsIgnoredBotMessage(list, index)) continue;
      return { message: list[index], index };
    }
    return { message: null, index: -1 };
  }

  // «Молчун» по последнему ЖИВОМУ сообщению: если оно исходящее от нас и с его даты прошло
  // больше 7 дней — это отказ, даже если после него пришли автоответы бота/Открытой линии.
  function crmGetLiveSilence(messages) {
    const list = Array.isArray(messages) ? messages : [];
    const live = crmGetLastLiveMessage(list);
    const ignoredBotsAfter = live.index >= 0 ? list.length - 1 - live.index : list.length;
    if (!live.message) {
      return { lastLiveMessage: null, lastIsOutgoing: false, lastDaysAgo: null, silentTooLong: false, ignoredBotsAfter };
    }
    const lastIsOutgoing = live.message.direction === 'outgoing';
    const lastDaysAgo = lastIsOutgoing ? crmNormalizeDaysAgo(live.message.daysAgo) : null;
    const silentTooLong = lastIsOutgoing && lastDaysAgo !== null && lastDaysAgo > CRM_SILENCE_DAYS_LIMIT;
    return { lastLiveMessage: live.message, lastIsOutgoing, lastDaysAgo, silentTooLong, ignoredBotsAfter };
  }

  function crmGetSilenceReason(liveSilence) {
    return liveSilence && liveSilence.ignoredBotsAfter > 0 ? CRM_SILENCE_REASON_BOT : CRM_SILENCE_REASON;
  }

  // ===== Встроенный локальный анализатор (работает без сети) =====

  function crmAnalyzeLocally(client) {
    const messages = crmGetMessages(client);
    const rawIncoming = messages.filter((message) => message.outgoing !== true);
    // Живые ответы клиента: без шаблонных фраз чат-ботов/автоответчиков и без
    // авто-приветствия сообщества ВК, отправленного при открытии диалога.
    const incoming = crmGetLiveIncomingMessages(messages);
    const ignoredBotCount = rawIncoming.length - incoming.length;
    const outgoing = messages.filter((message) => message.outgoing === true);
    const incomingTexts = incoming.map((message) => message.text);
    const lastIncoming = incomingTexts[incomingTexts.length - 1] || '';
    const tailText = incomingTexts.slice(-6).join(' \n ');
    const allIncomingText = incomingTexts.join(' \n ');

    const positive = [];
    const negative = [];
    const objections = [];
    let score = CRM_BASE_SCORE;
    let status = 'waiting';
    let confidence = 0.7;
    let reason = '';
    let nextAction = '';
    let rejectionReason = null;

    const dialogueSummary = incoming.length > 0
      ? `Мы написали ${outgoing.length} сообщ., клиент ответил ${incoming.length} сообщ.${ignoredBotCount > 0 ? ' (сообщения чат-бота/автоответчика проигнорированы)' : ''}. Последнее сообщение клиента: «${crmShorten(lastIncoming, 120)}»`
      : outgoing.length > 0
        ? `Мы написали ${outgoing.length} сообщ., ответа клиента пока нет.${ignoredBotCount > 0 ? ' Входящие сообщения оказались автоответчиком/чат-ботом и проигнорированы.' : ''}`
        : ignoredBotCount > 0
          ? 'В диалоге только сообщения чат-бота/автоответчика — живых ответов клиента нет.'
          : 'Сообщений в переписке не найдено.';

    const silence = crmGetLastMessage(messages);
    const liveSilence = crmGetLiveSilence(messages);

    if (incoming.length === 0) {
      // Живых ответов клиента нет (молчание или только сообщения чат-бота/автоответчика).
      // Смотрим на последнее ЖИВОЕ сообщение: если оно наше и старше 7 дней — «молчун», переносим в отказавшиеся.
      const outgoingSilence = crmGetLastOutgoingSilence(messages);
      const silenceTooLong = liveSilence.silentTooLong || silence.silentTooLong || outgoingSilence.silentTooLong;
      const silenceDaysAgo = liveSilence.silentTooLong
        ? liveSilence.lastDaysAgo
        : (silence.silentTooLong ? silence.lastDaysAgo : outgoingSilence.daysAgo);
      const silenceReason = crmGetSilenceReason(liveSilence);
      if (silenceTooLong) {
        const silenceScore = crmClamp(CRM_BASE_SCORE - CRM_SILENCE_PENALTY, 0, 100);
        return {
          status: 'rejected',
          score: silenceScore,
          confidence: 0.95,
          summary: `${dialogueSummary} Последнее живое сообщение отправлено ${silenceDaysAgo} дн. назад.`,
          reason: silenceReason,
          positive,
          negative: [silenceReason],
          objections,
          rejectionReason: silenceReason,
          nextAction: 'Перенести диалог в папку отказавшихся: клиент не отвечает более 7 дней',
          probability: null
        };
      }
      return {
        status: 'waiting',
        score: CRM_BASE_SCORE,
        confidence: 0.75,
        summary: dialogueSummary,
        reason: outgoing.length > 0
          ? (ignoredBotCount > 0
            ? 'Клиент ещё не ответил на наше сообщение — входящие сообщения оказались чат-ботом/автоответчиком'
            : 'Клиент ещё не ответил на наше сообщение')
          : (ignoredBotCount > 0
            ? 'Только сообщения чат-бота/автоответчика — живого ответа клиента нет'
            : 'Нет сообщений для анализа'),
        positive,
        negative: ignoredBotCount > 0 ? ['Сообщения чат-бота/автоответчика не засчитаны как интерес клиента'] : negative,
        objections,
        rejectionReason: null,
        nextAction: 'Напомнить о себе через 2–3 дня. Не переносить в отказ и не списывать баллы',
        probability: null
      };
    }

    const successMatch = tailText.match(SUCCESS_PATTERN);
    const hardRejectionMatch = tailText.match(REJECTION_HARD);
    const softRejectionMatch = tailText.match(REJECTION_SOFT);
    const interestSignals = [];

    if (INTEREST_PRICE.test(tailText)) interestSignals.push({ weight: 20, label: 'Спрашивает про цену' });
    if (INTEREST_TERMS.test(tailText)) interestSignals.push({ weight: 15, label: 'Спрашивает про сроки' });
    if (INTEREST_EXAMPLES.test(tailText)) interestSignals.push({ weight: 12, label: 'Просит примеры/портфолио' });
    if (INTEREST_FEATURES.test(tailText)) interestSignals.push({ weight: 12, label: 'Уточняет функционал' });
    if (INTEREST_INITIATIVE.test(tailText)) interestSignals.push({ weight: 20, label: 'Проявляет инициативу' });
    if (INTEREST_AGREE.test(tailText)) interestSignals.push({ weight: 20, label: 'Соглашается или проявляет живой интерес' });

    // Клиент уже писал несколько раз, задаёт вопросы.
    const clientRepliesALot = incoming.length >= 3;
    const lastHasQuestion = crmHasQuestion(lastIncoming);

    // Возражения фиксируем всегда — они полезны даже при интересе.
    const objectionMatch = tailText.match(OBJECTION_PATTERN);
    if (objectionMatch) {
      objections.push(`Возражение: «${crmShorten(objectionMatch[0], 60)}»`);
    }
    if (successMatch) {
      status = 'success';
      score += 60;
      confidence = 0.9;
      positive.push(`Клиент подтвердил заказ: «${crmShorten(successMatch[0], 60)}»`);
      reason = 'Есть подтверждение заказа или оплаты';
      nextAction = 'Перевести в работу и зафиксировать этап «Заказали»';
    } else if (hardRejectionMatch) {
      status = 'rejected';
      score -= 60;
      confidence = 0.95;
      rejectionReason = `Прямой отказ: «${crmShorten(hardRejectionMatch[0], 60)}»`;
      negative.push(rejectionReason);
      reason = 'Клиент прямо отказался от предложения';
      nextAction = 'Не тратить время: перенести диалог в папку отказавшихся';
    } else if (liveSilence.silentTooLong || silence.silentTooLong) {
      // Последнее ЖИВОЕ сообщение — наше исходящее, ответа нет больше 7 дней — «молчун», авто-перенос в отказавшиеся.
      const silenceReason = liveSilence.silentTooLong ? crmGetSilenceReason(liveSilence) : CRM_SILENCE_REASON;
      status = 'rejected';
      score -= CRM_SILENCE_PENALTY;
      confidence = 0.95;
      rejectionReason = silenceReason;
      negative.push(silenceReason);
      reason = silenceReason;
      nextAction = 'Перенести диалог в папку отказавшихся: клиент не отвечает более 7 дней';
    } else if (softRejectionMatch && !lastHasQuestion) {
      status = 'rejected';
      score -= 35;
      confidence = 0.95;
      rejectionReason = `Отказ по причине: «${crmShorten(softRejectionMatch[0], 60)}»`;
      negative.push(rejectionReason);
      reason = 'Клиент отказался: есть свой сайт или другой подрядчик';
      nextAction = 'Перенести в папку отказавшихся, вернуться не раньше чем через 6 месяцев';
    } else if (interestSignals.length > 0) {
      status = 'interested';
      interestSignals.forEach((signal) => {
        score += signal.weight;
        positive.push(`${signal.label}: «${crmShorten(lastIncoming, 70)}»`);
      });
      if (lastHasQuestion) {
        score += 8;
        positive.push('Задаёт вопрос — готов к диалогу');
      }
      if (clientRepliesALot) {
        score += 5;
        positive.push(`Клиент активно отвечает (${incoming.length} сообщений)`);
      }
      if (objectionMatch) {
        score -= 8;
        negative.push(`Возражение по цене/срокам: «${crmShorten(objectionMatch[0], 60)}»`);
      }
      confidence = crmClamp(0.8 + 0.03 * interestSignals.length, 0.8, 0.95);
      reason = `Есть интерес: ${interestSignals.map((signal) => signal.label.toLowerCase()).join(', ')}`;
      nextAction = 'Ответить в течение дня, прислать бесплатный пример главной страницы и вилку цен';
    } else if (objectionMatch) {
      status = 'waiting';
      score -= /дорого|дороговато|дешевле|нет\s*денег/i.test(objectionMatch[0]) ? 10 : 0;
      confidence = 0.72;
      negative.push(objections[0]);
      reason = 'Клиент взял паузу или возражает — явного отказа нет';
      nextAction = 'Снять возражение: предложить поэтапную оплату и минимальный вариант';
    } else {
      status = 'waiting';
      confidence = 0.7;
      reason = 'Вежливый или нейтральный ответ без явного интереса';
      nextAction = 'Задать уточняющий вопрос и предложить бесплатный пример главной страницы';
    }

    if (clientRepliesALot) positive.push(`В переписке ${incoming.length} входящих и ${outgoing.length} исходящих сообщений`);
    if (allIncomingText.length > 400) positive.push('Развёрнутая переписка — клиент вовлечён в диалог');

    score = crmClamp(Math.round(score), 0, 100);

    return {
      status,
      score,
      confidence: crmClamp(Number(confidence.toFixed(2)), 0, 1),
      summary: dialogueSummary,
      reason,
      positive: positive.slice(0, 6),
      negative: negative.slice(0, 6),
      objections: objections.slice(0, 4),
      rejectionReason,
      nextAction,
      probability: null
    };
  }
  // ===== Нормализация и страховки результата (общие для ИИ и локального анализатора) =====

  function crmToTextList(rawList, limit) {
    if (!Array.isArray(rawList)) return [];
    return rawList
      .map((item) => (typeof item === 'string' ? item : (item && (item.text || item.signal || item.description))))
      .map((item) => crmShorten(item, 160))
      .filter(Boolean)
      .slice(0, limit || 6);
  }

  function crmNormalizeStatus(rawStatus, fallbackStatus) {
    if (CRM_STATUSES.includes(rawStatus)) return rawStatus;
    const normalized = String(rawStatus || '').toLowerCase();
    if (!normalized) return fallbackStatus;
    if (/interest|заинтерес|hot|т[её]пл/.test(normalized)) return 'interested';
    if (/reject|отказ|no_need|неинтерес/.test(normalized)) return 'rejected';
    if (/success|успеш|paid|оплат|заказ/.test(normalized)) return 'success';
    if (/wait|ожид|needs_follow|молч/.test(normalized)) return 'waiting';
    return fallbackStatus;
  }

  function crmNormalizeAnalysis(raw, client, source) {
    const messages = crmGetMessages(client);
    // Живые входящие: без шаблонных фраз чат-ботов/автоответчиков и без авто-приветствия ВК.
    const incoming = crmGetLiveIncomingMessages(messages);
    const fallback = crmAnalyzeLocally(client);
    const safeRaw = raw && typeof raw === 'object' ? raw : {};

    let status = crmNormalizeStatus(safeRaw.status, fallback.status);

    let score = Number(safeRaw.score);
    if (!Number.isFinite(score)) score = fallback.score;
    score = crmClamp(Math.round(score), 0, 100);

    let confidence = Number(safeRaw.confidence);
    if (!Number.isFinite(confidence)) confidence = fallback.confidence;
    if (confidence > 1) confidence /= 100;
    confidence = crmClamp(Number(confidence.toFixed(2)), 0, 1);

    const summary = crmShorten(safeRaw.summary || safeRaw.dialogueSummary, 700) || fallback.summary;
    let reason = crmShorten(safeRaw.reason || safeRaw.scoreReason, 240) || fallback.reason;
    let nextAction = crmShorten(safeRaw.nextAction || safeRaw.next_action || safeRaw.recommendation, 240) || fallback.nextAction;
    let rejectionReason = crmShorten(safeRaw.rejectionReason || safeRaw.rejection_reason, 200) || null;
    const positive = crmToTextList(safeRaw.positive || safeRaw.positive_signals, 6);
    const negative = crmToTextList(safeRaw.negative || safeRaw.negative_signals, 6);
    const objections = crmToTextList(safeRaw.objections, 4);

    // ===== Жёсткие страховки: их нельзя нарушать даже ИИ =====
    const allIncomingText = incoming.map((message) => message.text).join(' \n ');
    const silence = crmGetLastMessage(messages);
    const outgoingSilence = crmGetLastOutgoingSilence(messages);
    const liveSilence = crmGetLiveSilence(messages);
    // «Молчун» считается по последнему ЖИВОМУ сообщению: автоответы бота/Открытой линии в конце игнорируются.
    const botOnlySilence = incoming.length === 0 && outgoingSilence.silentTooLong;
    const liveSilenceTooLong = liveSilence.silentTooLong || silence.silentTooLong || botOnlySilence;

    if (liveSilenceTooLong) {
      // «Молчун»: последнее живое сообщение — наше, ответа нет больше 7 дней → отказ с высокой уверенностью.
      // Это единственное исключение из правила «молчание — не отказ».
      const silenceReason = crmGetSilenceReason(liveSilence);
      if (source === 'gemini') {
        // ИИ не всегда знает про сроки — доводим штраф и статус правилом.
        score = crmClamp(score - CRM_SILENCE_PENALTY, 0, 100);
      }
      status = 'rejected';
      confidence = Math.max(confidence, 0.95);
      rejectionReason = silenceReason;
      reason = silenceReason;
      nextAction = 'Перенести диалог в папку отказавшихся: клиент не отвечает более 7 дней';
      if (!negative.includes(silenceReason)) negative.push(silenceReason);
    } else {
      // 1) Живого ответа клиента нет (не ответил или писал только чат-бот/автоответчик) —
      // не отказ: статус waiting, базовые 30 баллов, выводы ИИ про «интерес» отбрасываем.
      if (incoming.length === 0) {
        status = 'waiting';
        score = CRM_BASE_SCORE;
        rejectionReason = null;
        reason = fallback.reason;
        nextAction = fallback.nextAction;
        positive.length = 0;
        fallback.positive.forEach((item) => positive.push(item));
        negative.length = 0;
        fallback.negative.forEach((item) => negative.push(item));
      }

      // 2) Отказ засчитываем только при явных словах отказа в переписке.
      if (status === 'rejected' && !REJECTION_HARD.test(allIncomingText) && !REJECTION_SOFT.test(allIncomingText)) {
        status = 'waiting';
        rejectionReason = null;
      }

      // 3) Мягкий отказ без высокой уверенности считаем нейтральным ожиданием.
      if (status === 'rejected' && confidence < 0.85 && !REJECTION_HARD.test(allIncomingText)) {
        status = 'waiting';
        rejectionReason = null;
      }
    }

    return {
      status,
      statusLabel: crmGetStatusLabel(status),
      score,
      category: crmGetScoreCategory(score),
      confidence,
      summary,
      reason,
      positive: positive.length > 0 ? positive : fallback.positive,
      negative: negative.length > 0 ? negative : fallback.negative,
      objections: objections.length > 0 ? objections : fallback.objections,
      rejectionReason,
      nextAction,
      probability: null,
      history_complete: Boolean(client && client.history_complete === true),
      source: source === 'gemini' ? 'gemini' : 'local',
      analyzedAt: Date.now()
    };
  }
  // ===== Google Gemini API =====

  function crmBuildPrompt(client) {
    const messages = crmGetMessages(client);
    const welcomeBot = crmIsWelcomeBotDialogue(messages);
    const firstOutgoingIndex = crmGetFirstOutgoingIndex(messages);
    const transcript = messages
      .map((message, index) => ({ message, index }))
      .slice(-120)
      .map(({ message, index }) => {
        const stamp = [message.date, message.time].filter(Boolean).join(' ');
        const age = message.daysAgo === null || message.daysAgo === undefined ? '' : ` (${message.daysAgo} дн. назад)`;
        const isBot = message.direction === 'incoming'
          && (crmIsBotMessage(message.text) || (welcomeBot && index < firstOutgoingIndex));
        const botMark = isBot ? ' [ЧАТ-БОТ/АВТООТВЕТЧИК — игнорировать, не считать интересом или инициативой клиента]' : '';
        return `${message.direction === 'outgoing' ? 'МЫ (фрилансер)' : 'КЛИЕНТ'}${stamp ? ` [${stamp}]` : ''}${age}: ${message.text}${botMark}`;
      })
      .join('\n');

    return [
      'Ты — ассистент CRM для фрилансера-разработчика сайтов. Он пишет владельцам малого бизнеса в VK и предлагает сайт с каталогом и корзиной.',
      'Проанализируй переписку и верни СТРОГО JSON без пояснений и без markdown.',
      '',
      'Правила классификации (нарушать нельзя):',
      '1. status = "rejected" ТОЛЬКО при явном отказе клиента ("неинтересно", "не нужно", "не занимаюсь", "не актуально", "уже есть сайт", "работаем с другим", "я и сам умею"). Штраф к score: -60 за прямой отказ, -35 за мягкий. confidence >= 0.9.',
      '2. Простой вежливый ответ ("Спасибо!", "Хорошо", "Ок") без интереса — status = "waiting", НЕ отказ.',
      '3. Клиент вообще не ответил после нашего сообщения — status = "waiting", баллы не списываются, в отказ не переносить.',
      '4. Клиент спрашивает про цену, сроки, примеры, функционал — status = "interested", базовые 30 баллов плюс бонус +12..+20 за каждый вопрос.',
      '5. status = "success" только если клиент подтвердил заказ или оплату.',
      '6. Базовый score = 30. Итоговый score — целое число 0..100. status и score независимы.',
      '7. probability всегда null (статистики сделок ещё нет).',
      '8. Если ПОСЛЕДНЕЕ ЖИВОЕ сообщение отправлено нами (сообщения ботов/автоответчиков «Открытой линии» в конце переписки игнорируются: "Добро пожаловать в Открытую линию", "Вам ответит первый освободившийся менеджер", "Оцените качество обслуживания", "Отправьте: 1 - хорошо, 0 - плохо") и с него прошло БОЛЬШЕ 7 дней без ответа клиента — status = "rejected", confidence = 0.95, reason = "Клиент не отвечает более 7 дней (ответы бота проигнорированы)", к score применить штраф -40.',
      '9. Если последнее сообщение наше, но прошло 7 дней или меньше — status = "waiting" (ждёт ответа), в отказ не переносить.',
      '10. Согласие и живой интерес ("да", "давайте", "интересно", "сколько", "цена", "пример", "скиньте") — status = "interested".',
      '11. Приветствие чат-бота/сообщества ВК при открытии диалога и любые автоответчики ("Здравствуйте, всегда рады видеть вас...", "Выберите пункт", "Нажмите кнопку", "Воспользуйтесь меню", "Бот-помощник", "Автоответчик", "Менеджер скоро ответит", "Спасибо за обращение", "Оставьте номер телефона", "Наш график работы", "Добро пожаловать в Открытую линию", "Вам ответит первый освободившийся менеджер", "Оцените качество обслуживания", "Отправьте: 1 - хорошо, 0 - плохо", "Спасибо, что обратились в нашу компанию") — НЕ инициатива и НЕ интерес клиента. Не считай такие сообщения живым ответом клиента и не начисляй за них баллы.',
      '12. Если самое первое сообщение диалога — входящее (стандартный автоответчик при открытии чата ВК), после него идут только наши исходящие сообщения и новых ответов клиента ещё не было — status = "waiting", score = 30, первое сообщение НЕ считать инициативой клиента. Если с даты нашего последнего исходящего прошло больше 7 дней — status = "rejected", reason = "Клиент не отвечает более 7 дней".',
      '13. Если все входящие сообщения — шаблонные фразы чат-бота/автоответчика и живых ответов клиента нет — status = "waiting", score = 30 (или "rejected", если с даты нашего последнего исходящего прошло больше 7 дней).',
      '',
      'Формат ответа (JSON):',
      '{"status":"interested|waiting|rejected|success","score":0,"confidence":0.0,"summary":"краткая сводка переписки","reason":"краткая причина оценки","positive":["..."],"negative":["..."],"objections":["..."],"rejectionReason":null,"nextAction":"рекомендация следующего шага","probability":null}',
      '',
      `Клиент: ${client && client.name ? client.name : 'без имени'}`,
      `Полнота истории: ${client && client.history_complete === true ? 'полная' : 'частичная'}`,
      'Переписка (в хронологическом порядке):',
      transcript || '(нет сообщений)'
    ].join('\n');
  }

  function crmExtractGeminiText(data) {
    if (!data || typeof data !== 'object') return '';
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    for (const candidate of candidates) {
      const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
      const text = parts.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('').trim();
      if (text) return text;
    }
    if (typeof data.text === 'string') return data.text;
    if (typeof data.response === 'string') return data.response;
    return '';
  }

  function crmParseJsonLoose(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    const cleaned = text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    try {
      const direct = JSON.parse(cleaned);
      if (direct && typeof direct === 'object') return direct;
    } catch (error) {
      // пробуем вырезать JSON из текста ниже
    }
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  // Ключ передаётся одновременно в query (?key=) и в заголовке x-goog-api-key —
  // так работают и старые ключи AIza..., и новые ключи Google AI Studio формата AQ....
  function crmBuildGeminiEndpoints(apiKey) {
    const endpoints = [];
    CRM_GEMINI_MODELS.forEach((model) => {
      endpoints.push(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`);
    });
    CRM_GEMINI_MODELS.forEach((model) => {
      endpoints.push(`https://googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`);
    });
    return endpoints;
  }

  async function crmRequestGemini(client, apiKey) {
    const key = String(apiKey || '').trim();
    if (!key) return null;
    const body = {
      contents: [{ role: 'user', parts: [{ text: crmBuildPrompt(client) }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
    };

    for (const endpoint of crmBuildGeminiEndpoints(key)) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CRM_GEMINI_TIMEOUT_MS);
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify(body)
        });
        if (!response.ok) {
          let reasonText = '';
          try {
            reasonText = String(await response.text()).slice(0, 300);
          } catch (error) {
            reasonText = '';
          }
          console.warn(`[CRM Analyzer] Gemini вернул ошибку ${response.status}${reasonText ? `: ${reasonText}` : ''}`);
          continue;
        }
        const data = await response.json();
        const parsed = crmParseJsonLoose(crmExtractGeminiText(data));
        if (!parsed) {
          console.warn('[CRM Analyzer] Gemini вернул не-JSON ответ, переключаюсь на локальный анализатор');
          continue;
        }
        return crmNormalizeAnalysis(parsed, client, 'gemini');
      } catch (error) {
        console.warn('[CRM Analyzer] Запрос к Gemini не удался:', (error && error.message) || error);
      } finally {
        clearTimeout(timeoutId);
      }
    }
    return null;
  }
  // ===== Точка входа: Gemini, а при любой ошибке — локальный анализатор =====

  async function crmAnalyzeDialog(client, apiKey) {
    let analysis = null;
    const key = String(apiKey || '').trim();
    if (key) {
      try {
        analysis = await crmRequestGemini(client, key);
      } catch (error) {
        console.warn('[CRM Analyzer] Ошибка обращения к Gemini, используется локальный анализатор:', (error && error.message) || error);
        analysis = null;
      }
    }
    if (!analysis) {
      if (key) {
        console.warn('[CRM Analyzer] Gemini недоступен (нет сети/VPN или ошибка ключа) — переключаюсь на встроенный локальный анализатор');
      }
      analysis = crmNormalizeAnalysis(crmAnalyzeLocally(client), client, 'local');
    }
    // Инварианты, которые нельзя нарушить ни при каком источнике.
    analysis.probability = null;
    analysis.history_complete = Boolean(client && client.history_complete === true);
    analysis.category = crmGetScoreCategory(analysis.score);
    analysis.statusLabel = crmGetStatusLabel(analysis.status);
    return analysis;
  }

  const api = {
    BASE_SCORE: CRM_BASE_SCORE,
    STATUSES: CRM_STATUSES,
    STATUS_LABELS: CRM_STATUS_LABELS,
    GEMINI_MODELS: CRM_GEMINI_MODELS,
    SILENCE_DAYS_LIMIT: CRM_SILENCE_DAYS_LIMIT,
    SILENCE_PENALTY: CRM_SILENCE_PENALTY,
    SILENCE_REASON: CRM_SILENCE_REASON,
    SILENCE_REASON_BOT: CRM_SILENCE_REASON_BOT,
    getLastMessage: crmGetLastMessage,
    getLastLiveMessage: crmGetLastLiveMessage,
    getLiveSilence: crmGetLiveSilence,
    isBotMessage: crmIsBotMessage,
    isWelcomeBotDialogue: crmIsWelcomeBotDialogue,
    normalizeDaysAgo: crmNormalizeDaysAgo,
    getScoreCategory: crmGetScoreCategory,
    getStatusLabel: crmGetStatusLabel,
    analyzeLocally: crmAnalyzeLocally,
    normalizeAnalysis: crmNormalizeAnalysis,
    buildPrompt: crmBuildPrompt,
    requestGemini: crmRequestGemini,
    analyzeDialog: crmAnalyzeDialog,
    parseJsonLoose: crmParseJsonLoose
  };

  if (typeof globalThis !== 'undefined') globalThis.CrmAnalyzer = api;
  else if (typeof self !== 'undefined') self.CrmAnalyzer = api;
})();
