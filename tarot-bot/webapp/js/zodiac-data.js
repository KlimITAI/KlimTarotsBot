// Модуль совместимости по знакам зодиака (12 знаков × 12 знаков = 144 пары)

export const ZODIAC_SIGNS = [
  { id: 'aries',       idx: 0,  symbol: '♈', name: 'Овен',      dates: '21.03–19.04', el: 'fire',  mod: 'cardinal', ruler: 'Марс',   card: 'emperor' },
  { id: 'taurus',      idx: 1,  symbol: '♉', name: 'Телец',     dates: '20.04–20.05', el: 'earth', mod: 'fixed',    ruler: 'Венера', card: 'hierophant' },
  { id: 'gemini',      idx: 2,  symbol: '♊', name: 'Близнецы',  dates: '21.05–20.06', el: 'air',   mod: 'mutable',  ruler: 'Меркурий', card: 'lovers' },
  { id: 'cancer',      idx: 3,  symbol: '♋', name: 'Рак',       dates: '21.06–22.07', el: 'water', mod: 'cardinal', ruler: 'Луна',   card: 'chariot' },
  { id: 'leo',         idx: 4,  symbol: '♌', name: 'Лев',       dates: '23.07–22.08', el: 'fire',  mod: 'fixed',    ruler: 'Солнце', card: 'strength' },
  { id: 'virgo',       idx: 5,  symbol: '♍', name: 'Дева',      dates: '23.08–22.09', el: 'earth', mod: 'mutable',  ruler: 'Меркурий', card: 'hermit' },
  { id: 'libra',       idx: 6,  symbol: '♎', name: 'Весы',      dates: '23.09–22.10', el: 'air',   mod: 'cardinal', ruler: 'Венера', card: 'justice' },
  { id: 'scorpio',     idx: 7,  symbol: '♏', name: 'Скорпион',  dates: '23.10–21.11', el: 'water', mod: 'fixed',    ruler: 'Плутон', card: 'death' },
  { id: 'sagittarius', idx: 8,  symbol: '♐', name: 'Стрелец',   dates: '22.11–21.12', el: 'fire',  mod: 'mutable',  ruler: 'Юпитер', card: 'temperance' },
  { id: 'capricorn',   idx: 9,  symbol: '♑', name: 'Козерог',   dates: '22.12–19.01', el: 'earth', mod: 'cardinal', ruler: 'Сатурн', card: 'devil' },
  { id: 'aquarius',    idx: 10, symbol: '♒', name: 'Водолей',   dates: '20.01–18.02', el: 'air',   mod: 'fixed',    ruler: 'Уран',   card: 'star' },
  { id: 'pisces',      idx: 11, symbol: '♓', name: 'Рыбы',      dates: '19.02–20.03', el: 'water', mod: 'mutable',  ruler: 'Нептун', card: 'moon' },
];

export const ELEMENT_LABELS = {
  fire:  { icon: '🔥', name: 'Огонь' },
  earth: { icon: '🌍', name: 'Земля' },
  air:   { icon: '💨', name: 'Воздух' },
  water: { icon: '💧', name: 'Вода' },
};

const ELEMENT_SYNERGY = {
  'fire-fire': {
    tag: 'Яркая искра и драйв',
    base: 86, love: 88, comm: 82, home: 74, passion: 95,
    strength: 'Между вами мгновенно вспыхивает азарт и живая энергия. Вместе вы заряжаете друг друга смелостью, не даёте скучать и быстро двигаетесь к целям.',
    watchout: 'Оба характера любят лидировать. В споре важно не переходить на повышенные тона — договоритесь, кто за какую зону отвечает.',
    advice: 'Направляйте общий напор на совместные дела, поездки и цели, а не на борьбу за последнее слово.',
    talisman: 'sun',
  },
  'earth-earth': {
    tag: 'Надёжный тыл и опора',
    base: 90, love: 86, comm: 84, home: 96, passion: 80,
    strength: 'Один из самых крепких союзов: верность, уважение к труду, общие ценности и умение строить уютную, обеспеченную жизнь без лишней драмы.',
    watchout: 'Со временем быт и привычки могут вытеснить романтику, а упрямство с обеих сторон — затягивать мелкие обиды.',
    advice: 'Регулярно добавляйте маленькие сюрпризы и совместный отдых вне домашних дел — тогда союз будет только крепнуть.',
    talisman: 'empress',
  },
  'air-air': {
    tag: 'Лёгкость и понимание с полуслова',
    base: 87, love: 84, comm: 96, home: 76, passion: 82,
    strength: 'Вам всегда есть о чём поговорить: живой ум, чувство юмора, взаимное уважение личного пространства и лёгкость в общении.',
    watchout: 'Иногда чувства уходят в разговоры и анализ, а бытовые решения откладываются «на потом».',
    advice: 'Чаще переходите от слов к тёплым поступкам и прямо проговаривайте, когда вам нужна эмоциональная поддержка.',
    talisman: 'lovers',
  },
  'water-water': {
    tag: 'Глубина чувств и родство душ',
    base: 91, love: 95, comm: 86, home: 88, passion: 89,
    strength: 'Тонкое чутьё друг на друга: вы угадываете настроение партнёра без слов, умеете по-настоящему заботиться и создавать тёплый, защищённый мир.',
    watchout: 'Оба партнёра ранимы: недосказанность и молчаливые обиды способны быстро испортить атмосферу.',
    advice: 'Не ждите, пока партнёр догадается сам — мягко и открыто говорите о своих переживаниях сразу.',
    talisman: 'cups_2',
  },
  'fire-air': {
    tag: 'Ветер раздувает пламя',
    base: 91, love: 90, comm: 92, home: 79, passion: 93,
    strength: 'Воздух вдохновляет Огонь, а Огонь даёт Воздуху решительность. Это живой, яркий союз, полный идей, юмора и взаимного восхищения.',
    watchout: 'Оба знака не любят рутину и могут разбрасываться силами, забывая про спокойный отдых и порядок в мелочах.',
    advice: 'Выбирайте одну главную общую цель на месяц и доводите её до результата — вместе вы способны на многое.',
    talisman: 'star',
  },
  'earth-water': {
    tag: 'Плодородная гармония',
    base: 92, love: 91, comm: 85, home: 95, passion: 86,
    strength: 'Классическая пара для долгой и счастливой жизни: Вода дарит нежность и душевность, а Земля — защиту, стабильность и уверенность в завтрашнем дне.',
    watchout: 'Земле бывает трудно сразу понять эмоциональные волны Воды, а Воде иногда не хватает громких слов любви.',
    advice: 'Земле полезно чаще говорить тёплые слова вслух, а Воде — ценить молчаливую заботу и дела партнёра.',
    talisman: 'world',
  },
  'fire-earth': {
    tag: 'Страсть и здравый смысл',
    base: 72, love: 74, comm: 69, home: 80, passion: 79,
    strength: 'Сильный союз дополнения: Огонь задаёт масштаб и вдохновляет на рост, а Земля превращает смелые планы в реальные деньги и результат.',
    watchout: 'Разный темп жизни — Огню нужно всё и сразу, а Земля предпочитает семь раз отмерить. Отсюда возникают взаимные упрёки.',
    advice: 'Уважайте ритм друг друга: Огонь пусть даёт время на обдумывание, а Земля — поддерживает смелые начинания партнёра.',
    talisman: 'wheel',
  },
  'air-water': {
    tag: 'Логика и интуиция',
    base: 71, love: 75, comm: 73, home: 70, passion: 76,
    strength: 'Вы учите друг друга видеть мир шире: Воздух помогает спокойно разобрать любую тревогу, а Вода наполняет отношения глубиной и теплом.',
    watchout: 'Воздух решает вопросы головой, а Вода — сердцем. В сложных моментах Воде может казаться, что партнёр слишком холоден.',
    advice: 'Перед тем как предлагать логичный совет, сначала просто обнимите партнёра и признайте его чувства.',
    talisman: 'temperance',
  },
  'fire-water': {
    tag: 'Пар, страсть и сильные эмоции',
    base: 69, love: 76, comm: 65, home: 66, passion: 90,
    strength: 'Магнетическое притяжение противоположностей: рядом друг с другом вы испытываете глубокие, настоящие эмоции и заметно растете внутренне.',
    watchout: 'Резкое слово Огня легко ранит чувствительную Воду, а обидчивость Воды может гасить энтузиазм Огня.',
    advice: 'Берегите слова в момент злости и делайте короткую паузу перед важным разговором — тогда страсть станет вашей силой.',
    talisman: 'strength',
  },
  'earth-air': {
    tag: 'Практичность и свежий взгляд',
    base: 70, love: 69, comm: 76, home: 75, passion: 68,
    strength: 'Земля даёт фундамент и конкретику, Воздух приносит новые связи, идеи и лёгкость. Вместе вы способны создать умный, зрелый союз.',
    watchout: 'Земля ценит предсказуемость и чёткие договорённости, а Воздух любит перемены и спонтанность.',
    advice: 'Фиксируйте важные договорённости просто и заранее, оставляя место для спонтанных выходных и общения.',
    talisman: 'magician',
  },
};

function clamp(v, min = 18, max = 95) {
  return Math.max(min, Math.min(max, Math.round(v)));
}

const MAJOR_ARCANA_NAMES = [
  'Шут', 'Маг', 'Верховная Жрица', 'Императрица', 'Император', 'Иерофант',
  'Влюблённые', 'Колесница', 'Сила', 'Отшельник', 'Колесо Фортуны', 'Справедливость',
  'Повешенный', 'Смерть', 'Умеренность', 'Дьявол', 'Башня', 'Звезда', 'Луна', 'Солнце', 'Суд', 'Мир',
];

const CRISIS_SET = new Set([
  'tower', 'devil', 'death', 'hanged', 'moon',
  'swords_3', 'swords_5', 'swords_7', 'swords_8', 'swords_9', 'swords_10',
  'pentacles_5', 'cups_5', 'cups_7',
]);

export function getZodiacIdxByDate(dateStr) {
  if (!dateStr) return null;
  const clean = String(dateStr).trim();
  let m = 0, d = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    const seg = clean.split('-');
    m = Number(seg[1]);
    d = Number(seg[2]);
  } else if (/^\d{2}\.\d{2}/.test(clean)) {
    const seg = clean.split('.');
    d = Number(seg[0]);
    m = Number(seg[1]);
  }
  if (!m || !d) return null;
  const cutoffs = [
    [1, 20, 9], [2, 19, 10], [3, 21, 11], [4, 20, 0], [5, 21, 1], [6, 21, 2],
    [7, 23, 3], [8, 23, 4], [9, 23, 5], [10, 23, 6], [11, 22, 7], [12, 22, 8],
  ];
  for (const [cm, cd, signIdx] of cutoffs) {
    if (m === cm && d < cd) return signIdx;
    if (m === cm && d >= cd) return (signIdx + 1) % 12;
  }
  return null;
}

export function calcPersonalityArcanaNum(dateStr, signIdx) {
  const digits = String(dateStr || '').replace(/\D/g, '');
  if (digits.length > 0) {
    let val = digits.split('').reduce((acc, ch) => acc + Number(ch), 0);
    while (val > 22) {
      val = String(val).split('').reduce((acc, ch) => acc + Number(ch), 0);
    }
    return val === 0 ? 22 : val;
  }
  return ((signIdx * 7 + 5) % 21) + 1;
}

function reduceArcana(n) {
  let val = Math.abs(Math.round(n));
  if (val === 0) return 22;
  while (val > 22) {
    val = String(val).split('').reduce((acc, ch) => acc + Number(ch), 0);
  }
  return val || 22;
}

function arcanaNameByNum(num) {
  const idx = num === 22 ? 0 : Math.max(1, Math.min(21, num));
  return MAJOR_ARCANA_NAMES[idx] || 'Шут';
}

export function calculateCompatibility(signA, signB) {
  const pairKey = [signA.el, signB.el].sort().join('-');
  const syn = ELEMENT_SYNERGY[pairKey] || ELEMENT_SYNERGY['fire-air'];

  const rawDist = Math.abs(signA.idx - signB.idx);
  const dist = Math.min(rawDist, 12 - rawDist);

  let aspectBonus = 0;
  let aspectNote = '';
  if (dist === 0) {
    aspectBonus = 2;
    aspectNote = `Соединение (${signA.name} + ${signB.name}): похожие реакции дают быстрое узнавание и общие привычки, но те же слепые пятна усиливаются вдвое.`;
  } else if (dist === 4) {
    aspectBonus = 5;
    aspectNote = 'Трин (120°) — естественный резонанс темпов: конфликтов меньше, но без общих задач союз скатывается в инерцию.';
  } else if (dist === 2) {
    aspectBonus = 4;
    aspectNote = 'Секстиль (60°) — конструктивный контакт: договариваться проще, если не заметать бытовые расхождения под ковёр.';
  } else if (dist === 6) {
    aspectBonus = 1;
    aspectNote = 'Оппозиция (180°) — сильное притяжение контрастов: вы закрываете слабые места друг друга, но цена — регулярные столкновения мнений.';
  } else if (dist === 3) {
    aspectBonus = -6;
    aspectNote = 'Квадрат (90°) — напряжённое трение: высокая химия на входе и регулярная борьба за контроль в быту.';
  } else if (dist === 5) {
    aspectBonus = -4;
    aspectNote = 'Квинконс (150°) — разные ритмы и ценности: союз требует постоянной ручной настройки.';
  } else {
    aspectBonus = -1;
    aspectNote = 'Соседние знаки (30°): разные приоритеты — требуется чёткое разделение зон ответственности.';
  }

  const seed = ((signA.idx + 1) * 13 + (signB.idx + 1) * 7) % 7 - 3;
  const love = clamp(syn.love + aspectBonus + (dist === 6 ? 3 : 0) + seed, 35, 96);
  const comm = clamp(syn.comm + aspectBonus - (dist === 3 ? 4 : 0) - seed, 35, 96);
  const home = clamp(syn.home + (signA.el === 'earth' || signB.el === 'earth' ? 3 : 0) + Math.round(aspectBonus / 2), 35, 96);
  const passion = clamp(syn.passion + (dist === 6 || dist === 3 ? 6 : aspectBonus) + Math.round(seed / 2), 35, 96);
  const total = clamp(love * 0.32 + comm * 0.24 + home * 0.22 + passion * 0.22, 35, 95);

  let verdict = 'Рабочий союз при соблюдении правил';
  if (total >= 86) verdict = 'Высокий структурный ресурс';
  else if (total >= 72) verdict = 'Устойчивая связка при честном диалоге';
  else if (total >= 58) verdict = 'Условный союз — высока цена компромиссов';
  else verdict = 'Тяжёлая динамика — риск выгорания';

  return {
    signA,
    signB,
    total,
    love,
    comm,
    home,
    passion,
    verdict,
    tag: syn.tag,
    aspectNote,
    strength: syn.strength,
    watchout: syn.watchout,
    advice: syn.advice,
    talismanId: syn.talisman,
  };
}

export function calculateAdvancedCompatibility({
  signA,
  signB,
  nameA = '',
  dateA = '',
  nameB = '',
  dateB = '',
  context = 'love',
  cards = [],
}) {
  const base = calculateCompatibility(signA, signB);
  const arcA = calcPersonalityArcanaNum(dateA, signA.idx);
  const arcB = calcPersonalityArcanaNum(dateB, signB.idx);
  const compNum = reduceArcana(arcA + arcB);
  const arcNameA = arcanaNameByNum(arcA);
  const arcNameB = arcanaNameByNum(arcB);
  const compName = arcanaNameByNum(compNum);

  const labelA = nameA.trim() || signA.name;
  const labelB = nameB.trim() || signB.name;
  const ctxLabel = context === 'business'
    ? 'делового партнёрства'
    : (context === 'friendship' ? 'дружеского союза' : 'романтического союза');

  let score = base.total - 6;
  cards.forEach(({ card, reversed }) => {
    let w = Number(card.yes_weight || 0);
    if (reversed) w = -w;
    score += w * 7;
    if (CRISIS_SET.has(card.id)) score -= 6;
  });
  score = clamp(score, 18, 95);

  const c1 = cards[0]?.card;
  const r1 = Boolean(cards[0]?.reversed);
  const c2 = cards[1]?.card;
  const r2 = Boolean(cards[1]?.reversed);
  const c3 = cards[2]?.card;
  const r3 = Boolean(cards[2]?.reversed);

  const kw = (c, r) => ((r ? c?.reversed : c?.upright) || 'неясный фактор').split(',')[0].trim().toLowerCase();

  const attractionHook = (c1 && (CRISIS_SET.has(c1.id) || r1))
    ? `Карта притяжения «${c1.name}» (${kw(c1, r1)}) предупреждает: связь держится не столько на гармонии, сколько на эмоциональном крючке или дефиците.`
    : (c1 ? `Реальный якорь притяжения по «${c1.name}» — «${kw(c1, r1)}».` : '');

  const conflictsBody = c2
    ? `Зона трения стихий: ${base.watchout} Карта риска «${c2.name}»${r2 ? ' (перевёрнутая)' : ''} вскрывает уязвимость вокруг темы «${kw(c2, r2)}». Психотипы ${labelA} (Аркан «${arcNameA}») и ${labelB} (Аркан «${arcNameB}») будут сталкиваться именно здесь при попытке умолчать о границах.`
    : base.watchout;

  const motivesBody = c3
    ? ((r3 || CRISIS_SET.has(c3.id))
      ? `За внешними словами ${labelB} карта «${c3.name}»${r3 ? ' (перевёрнутая)' : ''} показывает скрытый мотив, расчёт или защиту своих интересов («${kw(c3, r3)}»). Смотрите на поступки, а не обещания.`
      : `${labelB} действует из импульса «${c3.name}» («${kw(c3, r3)}») и Аркана «${arcNameB}» — ожидайте именно этого практического формата поведения.`)
    : '';

  const verdictBadge = score >= 75
    ? 'Устойчивый ресурс'
    : (score >= 52 ? 'Условный союз (требует правил)' : 'Высокий риск истощения');
  const verdictBody = score >= 75
    ? `Индекс совместимости ${score}%: опора рабочая, но не автоматическая — успех зависит от того, как вы урегулируете риск «${c2 ? kw(c2, r2) : 'границ'}».`
    : (score >= 52
      ? `Индекс совместимости ${score}%: потенциал по Аркану пары «${compName}» есть, но конфликтная точка «${c2 ? kw(c2, r2) : ''}» быстро съест ресурс без жёстких договорённостей.`
      : `Индекс совместимости ${score}%: высокая турбулентность для ${ctxLabel}. Без пересмотра правил и дистанции этот сценарий выматывает обоих.`);

  return {
    ...base,
    score,
    context,
    partnerA: { label: labelA, sign: signA, arcanaNum: arcA, arcanaName: arcNameA },
    partnerB: { label: labelB, sign: signB, arcanaNum: arcB, arcanaName: arcNameB },
    compositeArcana: { num: compNum, name: compName },
    cards,
    blocks: {
      attraction: {
        title: '1. Точки притяжения',
        cardName: c1?.name || base.tag,
        body: `${base.strength} ${attractionHook} Композитный Аркан пары — «${compName}» в контексте ${ctxLabel}.`,
      },
      conflicts: {
        title: '2. Зоны конфликтов и рисков',
        cardName: c2?.name || 'Стихии',
        body: conflictsBody,
      },
      motives: {
        title: '3. Истинные мотивы партнёра',
        cardName: c3?.name || arcNameB,
        body: motivesBody,
      },
      verdict: {
        title: '4. Итоговый вердикт и прогноз',
        badge: verdictBadge,
        body: verdictBody,
        action: c2?.advice || base.advice,
      },
    },
  };
}
