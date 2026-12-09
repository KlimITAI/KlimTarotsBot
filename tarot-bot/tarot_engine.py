"""
Серверный движок Таро KLIM TAROT.
Содержит:
  • Полную колоду (78 карт), 35 раскладов и категории из tarot_catalog.json
  • Вытягивание карт с настройками колоды (all / major / minor) и вероятности перевёрнутых
  • Глубокий синтез расклада (структурированный для API и текстовый для бота)
  • Оракул Да/Нет, расчёт периода День/Ночь (с поддержкой часового пояса клиента)
  • Серверное Колесо Фортуны (X Аркан)
"""

import json
import logging
import random
from datetime import datetime, timedelta, timezone

import aiohttp

import config

logger = logging.getLogger("klim_tarot.engine")

_CATALOG_PATH = config.BASE_DIR / "tarot_catalog.json"
_CATALOG = json.loads(_CATALOG_PATH.read_text(encoding="utf-8"))

ALL_CARDS: list[dict] = _CATALOG["cards"]
CARD_BY_ID: dict[str, dict] = {c["id"]: c for c in ALL_CARDS}
MAJOR_IDS: set[str] = {c["id"] for c in ALL_CARDS if c.get("suit") == "major"}

SPREADS_LIST: list[dict] = _CATALOG["spreads"]
SPREADS: dict[str, dict] = {s["key"]: s for s in SPREADS_LIST}
CATEGORIES: list[dict] = _CATALOG["categories"]
POSITION_LEADS: dict[str, str] = _CATALOG["position_leads"]

# Печенье судьбы / Короткие трезвые тезисы от карт Таро (без лести и шаблонных обещаний)
FORTUNE_PREDICTIONS: list[str] = [
    "🧭 Сегодня маленькое конкретное решение даст больший эффект, чем долгие раздумья. Проверьте факты перед первым шагом.",
    "🌿 Энергия Императрицы: окупается только то, во что вы реально вложили время и ресурсы, а не пустые надежды.",
    "☀️ Аркан Солнце: туман рассеивается — самое время вскрыть условия сделки или разговора и расставить точки над «и».",
    "🗝️ Маг напоминает: инструментов достаточно уже сейчас, дело не в «неподходящем моменте», а в вашей дисциплине.",
    "🌊 Сбавьте гиперконтроль там, где от вас ничего не зависит, и направьте силы на то, что можете изменить сегодня.",
    "🎡 Колесо крутится быстро: окно возможностей откроется ненадолго — будьте готовы ответить действием сразу.",
    "🌍 Аркан Мир: закройте один висящий хвост, который давно тянет фоновое внимание — это сразу вернёт ресурс.",
    "🦁 Сила: давление и конфликт решатся выдержкой и холодным тоном, а не попыткой продавить ситуацию силой.",
    "🔮 Жрица: не торопитесь с выводами по первому впечатлению — важная деталь сейчас скрыта за недосказанностью.",
    "🕯️ Отшельник: 15 минут в тишине без чужих мнений покажут, где вы действуете из страха, а где из реального расчёта.",
    "⚡ Башня: если план треснул сейчас — не пытайтесь латать иллюзию, зафиксируйте потери и перестройте подход.",
    "🍷 Туз Кубков: искренний разговор сегодня снимет напряжение быстрее, чем попытки угадать чужие мотивы.",
    "⚔️ Туз Мечей: отсеките лишние компромиссы — прямой и немного жёсткий ответ сэкономит вам недели.",
    "🪙 Туз Пентаклей: присмотритесь к практическому предложению — выгода рядом, но требует трезвой сметы.",
    "🔥 Рыцарь Жезлов: запал есть, но без чёткого маршрута импульс сгорит к вечеру — запишите 2 конкретных шага.",
    "⭐ Звезда: быстрых чудес не будет, зато выдержанная стратегия на дистанции даст устойчивый результат.",
    "🦋 Умеренность: не рубите с плеча на эмоциях — переждите пик суеты и собирайте факты.",
    "🃏 Шут: смелость хороша, когда посчитана цена ошибки; шаг в новое требует запасного плана.",
    "🌺 Влюблённые: придётся выбрать одно и отказаться от второго — сидеть на двух стульях больше не выйдет.",
    "⚖️ Справедливость: всё вернётся ровно по вложенным усилиям — перепроверьте договорённости и свою долю ответственности.",
    "🚀 Колесница: распыление на три задачи сразу обнулит прогресс — сфокусируйтесь на одной главной цели дня.",
    "🌙 Луна: половина вашей сегодняшней тревоги — домыслы; проверяйте слова делами, а не догадками.",
    "🌾 Восьмёрка Пентаклей: сегодня выигрывает рутина и методичность, а не вдохновение раз в месяц.",
    "🤝 Четвёрка Жезлов: закрепите достигнутое на бумаге или в деле, прежде чем праздновать финиш."
]


def get_random_fortune_prediction() -> str:
    """Возвращает короткое трезвое предсказание-тезис от карт Таро."""
    return random.choice(FORTUNE_PREDICTIONS)


# Секторы Колеса Фортуны (в точности совпадают с эталонным дизайном)
# По просьбе пользователя: на Талисман и Личное предсказание шанс существенно повышен!
WHEEL_SECTORS = [
    {"index": 0, "label": "+3 Осколка", "icon": "💎", "type": "shard", "val": 3, "weight": 1.0, "bg1": "#854d0e", "bg2": "#ca8a04"},
    {"index": 1, "label": "Мудрость Таро", "icon": "🥠", "type": "wisdom", "weight": 3.5, "bg1": "#9a3412", "bg2": "#ea580c"},
    {"index": 2, "label": "+1 Осколок", "icon": "🔮", "type": "shard", "val": 1, "weight": 2.5, "bg1": "#3b0764", "bg2": "#7c3aed"},
    {"index": 3, "label": "Супер-джекпот!", "icon": "🎉", "type": "jackpot", "val": 3, "weight": 0.8, "bg1": "#881337", "bg2": "#e11d48"},
    {"index": 4, "label": "Дно колоды", "icon": "🌑", "type": "feature_shadow", "weight": 2.0, "bg1": "#1e3a8a", "bg2": "#2563eb"},
    {"index": 5, "label": "+2 Осколка", "icon": "✨", "type": "shard", "val": 2, "weight": 2.0, "bg1": "#581c87", "bg2": "#9333ea"},
    {"index": 6, "label": "Талисман Удачи", "icon": "🍀", "type": "talisman", "weight": 3.5, "bg1": "#064e3b", "bg2": "#059669"},
    {"index": 7, "label": "4 Стихии", "icon": "🌊", "type": "feature_elements", "weight": 2.0, "bg1": "#155e75", "bg2": "#06b6d4"},
]


def get_day_night_period(tz_offset_minutes: int | None = None) -> dict:
    """
    Определяет период День (06:00–21:00) или Ночь (21:00–06:00).
    Если tz_offset_minutes не передан, используется МСК (UTC+3).
    """
    if tz_offset_minutes is None:
        tz = config.MSK_TZ
        tz_suffix = " МСК"
    else:
        clamped = max(-720, min(840, int(tz_offset_minutes)))
        tz = timezone(timedelta(minutes=clamped))
        tz_suffix = ""

    now = datetime.now(tz)
    h, m, s = now.hour, now.minute, now.second
    is_day = 6 <= h < 21

    anchor_date = now.date()
    if h < 6:
        anchor_date = anchor_date - timedelta(days=1)
    period_key = f"{anchor_date.isoformat()}-{'day' if is_day else 'night'}"

    cur_secs = h * 3600 + m * 60 + s
    target_secs = 21 * 3600 if is_day else (30 * 3600 if h >= 21 else 6 * 3600)
    diff_secs = max(1, target_secs - cur_secs)
    rem_h, rem_rem = divmod(diff_secs, 3600)
    rem_m, rem_s = divmod(rem_rem, 60)
    rem_clock = f"{rem_h:02d}:{rem_m:02d}:{rem_s:02d}"
    rem_text = f"{rem_h} ч {rem_m} мин" if rem_h else f"{rem_m} мин"

    return {
        "isDay": is_day,
        "mode": "day" if is_day else "night",
        "periodKey": period_key,
        "dateStr": now.strftime("%d.%m.%Y"),
        "timeStr": f"{now.strftime('%H:%M')}{tz_suffix}",
        "remClock": rem_clock,
        "remShort": f"⏳ {rem_h}ч {rem_m:02d}м" if rem_h else f"⏳ {rem_m}м",
        "nextIcon": "🌙" if is_day else "🌅",
        "nextShortLabel": "Ночная" if is_day else "Дневная",
        "title": "🌅 Карта дня" if is_day else "🌙 Карта этой ночи",
        "badge": "КАРТА ДНЯ" if is_day else "КАРТА ЭТОЙ НОЧИ",
        "position": "Послание этого дня" if is_day else "Послание этой ночи",
        "message_label": "Послание дня" if is_day else "Послание этой ночи",
        "promptDesc": (
            "Дневной аркан (06:00–21:00) — энергия и фокус вашего дня"
            if is_day
            else "Ночной аркан (21:00–06:00) — подсказка интуиции и снов на эту ночь"
        ),
        "already_note": (
            "_Это ваша карта на этот день — она не меняется до 21:00 МСК._"
            if is_day
            else "_Это ваша карта на эту ночь — она не меняется до 06:00 МСК._"
        ),
        "nextNote": (
            f"Карта этой ночи откроется в 21:00 (через {rem_text})"
            if is_day
            else f"Карта дня откроется в 06:00 (через {rem_text})"
        ),
    }


def draw_cards(
    n: int,
    allow_reversed: bool = True,
    deck_mode: str = "all",
    rev_prob: float = 0.33,
) -> list[tuple[dict, bool]]:
    """Вытягивает n уникальных карт из выбранного пула колоды."""
    if deck_mode == "major":
        pool = [c for c in ALL_CARDS if c["id"] in MAJOR_IDS]
    elif deck_mode == "minor":
        pool = [c for c in ALL_CARDS if c["id"] not in MAJOR_IDS]
    else:
        pool = ALL_CARDS

    count = max(1, min(n, len(pool)))
    chosen = random.sample(pool, count)
    prob = max(0.0, min(1.0, float(rev_prob))) if allow_reversed else 0.0
    return [(card, random.random() < prob) for card in chosen]


_CRISIS_IDS = {
    "tower", "devil", "death", "hanged", "moon",
    "swords_3", "swords_5", "swords_7", "swords_8", "swords_9", "swords_10",
    "pentacles_5", "cups_5", "cups_7",
}
_CONFLICT_IDS = {"swords_5", "swords_7", "wands_5", "wands_7", "tower", "devil", "swords_3"}
_STAGNATION_IDS = {"hanged", "swords_2", "swords_4", "swords_8", "cups_4", "pentacles_4", "pentacles_7", "cups_8"}
_ILLUSION_IDS = {"moon", "cups_7", "swords_7", "fool", "devil", "high_priestess"}
_RANK_NUM = {
    "A": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7,
    "8": 8, "9": 9, "10": 10, "P": 11, "Kt": 12, "Q": 13, "K": 14,
}
_MAJOR_ORDER = [
    "fool", "magician", "high_priestess", "empress", "emperor", "hierophant",
    "lovers", "chariot", "strength", "hermit", "wheel", "justice", "hanged",
    "death", "temperance", "devil", "tower", "star", "moon", "sun", "judgement", "world",
]


def _card_kw(card: dict, reversed_card: bool) -> str:
    src = card.get("reversed") if reversed_card else card.get("upright")
    if not src:
        return "неясный импульс"
    return src.split(",")[0].strip().lower()


def _card_numeric_value(card: dict) -> int:
    cid = card.get("id", "")
    if cid in _MAJOR_ORDER:
        idx = _MAJOR_ORDER.index(cid)
        return 22 if idx == 0 else idx
    if "_" in cid:
        suffix = cid.split("_", 1)[1]
        return _RANK_NUM.get(suffix, 5)
    return 5


def _reduce_to_arcana(n: int) -> int:
    val = abs(int(n))
    if val == 0:
        return 22
    while val > 22:
        val = sum(int(d) for d in str(val))
    return val if val >= 1 else 22


def _arcana_by_number(num: int) -> dict:
    idx = 0 if num == 22 else max(1, min(21, num))
    return CARD_BY_ID.get(_MAJOR_ORDER[idx], ALL_CARDS[0])


def yes_no_verdict(card: dict, reversed_card: bool) -> tuple[str, str, str, str]:
    """Возвращает (verdict_md, verdict_plain, verdict_class, energy_note) без фальшивого позитива."""
    weight = int(card.get("yes_weight", 0))
    if reversed_card:
        weight = -weight
    kw = _card_kw(card, reversed_card)
    cid = card.get("id", "")

    if weight > 0:
        if cid in _CRISIS_IDS:
            note = (
                f"Положительный исход реален, но даётся высокой ценой ({kw}): "
                "решение пройдёт через жёсткое отсечение лишнего."
            )
        else:
            note = (
                f"Перевес в сторону «ДА» за счёт фактора «{kw}». "
                "Исход рабочий, но не терпит расхлябанности — проверяйте договорённости."
            )
        return "✅ *ДА*", "ДА", "verdict-yes", note

    if weight < 0:
        if cid in _CONFLICT_IDS or cid in _CRISIS_IDS:
            note = (
                f"Жёсткий сигнал «НЕТ»: активен фактор «{kw}». "
                "Игнорирование этого предупреждения сейчас приведёт к прямым потерям или конфликту."
            )
        else:
            note = (
                f"Перевес в сторону «НЕТ»: сценарий упирается в «{kw}». "
                "При текущих условиях входить в это невыгодно."
            )
        return "❌ *НЕТ*", "НЕТ", "verdict-no", note

    return (
        "🔄 *ВОЗМОЖНО*",
        "ВОЗМОЖНО",
        "verdict-maybe",
        f"Жёсткого «да» или «нет» нет — точка равновесия «{kw}». Результат определит ваш следующий конкретный шаг, а не ожидание.",
    )


def get_position_lead(position: str) -> str:
    lower = position.lower()
    for key, phrase in POSITION_LEADS.items():
        if key in lower:
            return phrase
    return "ключевой фактор позиции"


def compute_spread_extras(
    drawn: list[tuple[dict, bool]],
    pool_cards: list[dict] | None = None,
) -> dict:
    """Считает теневую карту (дно колоды), баланс 4 стихий и квинтэссенцию для PRO и временных бонусов."""
    used_ids = {c["id"] for c, _ in drawn}
    candidates = [c for c in (pool_cards or ALL_CARDS) if c["id"] not in used_ids]
    if not candidates:
        candidates = ALL_CARDS
    sh_card = random.choice(candidates)
    sh_rev = random.random() < 0.38
    sh_kw = _card_kw(sh_card, sh_rev)

    suit_counts = {"wands": 0, "cups": 0, "swords": 0, "pentacles": 0, "major": 0}
    for c, _ in drawn:
        s = c.get("suit", "major")
        if s in suit_counts:
            suit_counts[s] += 1

    el_diag = []
    if suit_counts["swords"] > 0 and suit_counts["pentacles"] == 0:
        el_diag.append("много анализа и тревожных сценариев, но нет земной опоры в виде плана или цифр")
    if suit_counts["cups"] > 0 and suit_counts["swords"] == 0:
        el_diag.append("эмоции полностью перевешивают трезвый расчёт")
    if suit_counts["wands"] > 0 and suit_counts["cups"] == 0 and suit_counts["pentacles"] == 0:
        el_diag.append("чистый напор без учёта ресурсов и последствий для отношений")
    if suit_counts["pentacles"] > 0 and suit_counts["wands"] == 0:
        el_diag.append("ставка на удержание и быт при дефиците смелости или нового импульса")
    if not el_diag:
        el_diag.append("энергии распределены без резкого перекоса — исход решает дисциплина")

    total_val = sum(_card_numeric_value(c) for c, _ in drawn)
    quint_num = _reduce_to_arcana(total_val)
    quint_card = _arcana_by_number(quint_num)

    # 4. Глубокий анализ «Тени» (где человек сливает ресурс или обманывает себя)
    shadow_triggers = [(c, r) for c, r in drawn if c["id"] in _ILLUSION_IDS or c["id"] in _STAGNATION_IDS or r]
    if shadow_triggers:
        t_c, t_r = shadow_triggers[0]
        t_kw = _card_kw(t_c, t_r)
        if t_c["id"] in _ILLUSION_IDS:
            shadow_aspect = (
                f"Утечка энергии через самообман и домыслы («{t_c['name']}»{' 🔄' if t_r else ''}: {t_kw}). "
                "Вы подменяете проверку реальности эмоциональными версиями и оттягиваете неприятный факт."
            )
        elif t_c["id"] in _STAGNATION_IDS:
            shadow_aspect = (
                f"Утечка в пассивное удержание («{t_c['name']}»: {t_kw}). "
                "Вы тратите силы на сохранение статуса-кво, который уже перестал давать результат."
            )
        else:
            shadow_aspect = (
                f"Подавленный импульс по перевёрнутой «{t_c['name']}» ({t_kw}): "
                "внутренний конфликт заставляет саботировать решение или перекладывать выбор на обстоятельства."
            )
    elif suit_counts["swords"] >= 2 and suit_counts["pentacles"] == 0:
        shadow_aspect = "Слив ресурса в бесконечный мысленный анализ и тревожные диалоги без выхода в измеримое действие."
    else:
        shadow_aspect = (
            f"Риск скрытой самоуверенности за счёт фоновой «{sh_card['name']}» ({sh_kw}): "
            "недооценка цены ошибки может обнулить сильную позицию."
        )

    return {
        "shadowCard": {
            "card": sh_card,
            "reversed": sh_rev,
            "note": (
                f"За кадром работает фоновый фактор «{sh_card['name']}»"
                f"{' (перевёрнутая)' if sh_rev else ''} — тема «{sh_kw}». "
                f"{sh_card.get('advice', '')}"
            ),
        },
        "shadowAspect": shadow_aspect,
        "elementsBalance": {
            "counts": {
                "Огонь (Жезлы)": suit_counts["wands"],
                "Вода (Кубки)": suit_counts["cups"],
                "Воздух (Мечи)": suit_counts["swords"],
                "Земля (Пентакли)": suit_counts["pentacles"],
                "Старшие Арканы": suit_counts["major"],
            },
            "diagnosis": "; ".join(el_diag).capitalize() + ".",
        },
        "quint": {
            "number": quint_num,
            "card": quint_card,
            "note": (
                f"Квинтэссенция расклада — Аркан {quint_card['num']} «{quint_card['name']}»: "
                f"сухой итог ситуации сводится к «{_card_kw(quint_card, False)}». {quint_card.get('advice', '')}"
            ),
        },
    }


def answer_reading_followup(
    cards: list[dict],
    positions: list[str] | None = None,
    original_question: str = "",
    followup_question: str = "",
    spread_name: str = "",
    primary_synthesis: dict | str | None = None,
) -> str:
    """
    Контекстный аналитический ответ PRO-чата по уже вытянутому раскладу (без воды и сглаживания углов).
    Учитывает название расклада, точные позиции арканов, их перевёрнутость, первичный синтез и фокус нового вопроса.
    """
    parsed: list[tuple[dict, bool, str]] = []
    pos_list = list(positions or [])
    for idx, item in enumerate(cards or []):
        if not isinstance(item, dict):
            continue
        c_raw = item.get("card") if isinstance(item.get("card"), dict) else item
        cid = str(c_raw.get("id") or "")
        card_obj = CARD_BY_ID.get(cid) or c_raw
        if card_obj and card_obj.get("name"):
            pos_label = str(item.get("position") or (pos_list[idx] if idx < len(pos_list) else f"Позиция {idx + 1}")).split("(")[0].strip()
            parsed.append((card_obj, bool(item.get("reversed")), pos_label))

    if not parsed:
        return "В раскладе недостаточно карт для уточнения. Сделайте новый расклад."

    q = (followup_question or "").strip()
    q_low = q.lower()
    first_c, first_r, first_p = parsed[0]
    last_c, last_r, last_p = parsed[-1]
    crises = [(c, r, p) for c, r, p in parsed if c.get("id") in _CRISIS_IDS]
    illusions = [(c, r, p) for c, r, p in parsed if c.get("id") in _ILLUSION_IDS]
    rev_cards = [(c, r, p) for c, r, p in parsed if r]

    anchor_c, anchor_r, anchor_p = last_c, last_r, last_p
    focus_label = "общей динамики расклада"
    if any(w in q_low for w in ("когда", "срок", "долго", "скоро", "время")):
        focus_label = "темпа и сроков развития"
        anchor_c, anchor_r, anchor_p = (first_c, first_r, first_p) if any(c.get("suit") == "wands" for c, _, _ in parsed) else (last_c, last_r, last_p)
        if anchor_r or anchor_c.get("id") in _STAGNATION_IDS:
            time_note = f"В позиции «{anchor_p}» «{anchor_c['name']}» указывает на задержку: быстрых сроков не ждите, пока не снят блок «{_card_kw(anchor_c, anchor_r)}»."
        elif anchor_c.get("suit") in ("wands", "swords"):
            time_note = f"Карта «{anchor_c['name']}» ({anchor_p}) задаёт резкий темп: сдвиг проявится в ближайшие дни при вашей инициативе."
        else:
            time_note = f"По «{anchor_c['name']}» в «{anchor_p}» динамика накопительная: результат сложится через 1–3 цикла конкретных шагов."
    elif any(w in q_low for w in ("деньг", "работ", "бизн", "доход", "проект", "куп", "прод", "карьер")):
        focus_label = "финансов и практического результата"
        pents = [(c, r, p) for c, r, p in parsed if c.get("suit") == "pentacles" or c.get("id") in ("emperor", "magician", "wheel")]
        if pents:
            anchor_c, anchor_r, anchor_p = pents[-1]
        time_note = (
            f"В финансах опора/риск сходится в позиции «{anchor_p}» на «{anchor_c['name']}» ({_card_kw(anchor_c, anchor_r)}): "
            + ("остерегайтесь непросчитанных обязательств и просадок." if anchor_r or anchor_c.get("id") in _CRISIS_IDS else "окупается только точный расчёт и фиксация условий на бумаге.")
        )
    elif any(w in q_low for w in ("любо", "он ", "она ", "партн", "чувств", "отнош", "напиш", "вернет", "измен", "скрывает")):
        focus_label = "мотивов и динамики отношений"
        cups = [(c, r, p) for c, r, p in parsed if c.get("suit") == "cups" or c.get("id") in ("lovers", "devil", "moon", "empress")]
        if cups:
            anchor_c, anchor_r, anchor_p = cups[-1]
        time_note = (
            f"В позиции «{anchor_p}» решающей становится «{anchor_c['name']}»{' (перевёрнутая)' if anchor_r else ''} — «{_card_kw(anchor_c, anchor_r)}». "
            + ("Здесь есть недосказанность или защитная реакция — слова проверяйте поступками." if anchor_r or anchor_c.get("id") in _ILLUSION_IDS | _CRISIS_IDS else "Позиция прямая, но держится на взаимных границах, а не на догадках.")
        )
    elif any(w in q_low for w in ("почему", "причин", "виноват", "ошибк", "меша", "блокир")):
        focus_label = "корня проблемы"
        if crises:
            anchor_c, anchor_r, anchor_p = crises[0]
        elif rev_cards:
            anchor_c, anchor_r, anchor_p = rev_cards[0]
        time_note = f"Корень сбоя чётко виден в позиции «{anchor_p}» через «{anchor_c['name']}»: тема «{_card_kw(anchor_c, anchor_r)}» даёт главный перекос."
    else:
        time_note = f"В раскладе «{spread_name or 'Таро'}» узел сходится в «{last_p}» — «{last_c['name']}» ({_card_kw(last_c, last_r)}), опираясь на «{first_c['name']}» ({first_p})."

    risk_line = (
        f"Главная ловушка в «{crises[0][2]}» — «{crises[0][0]['name']}» ({_card_kw(crises[0][0], crises[0][1])}): игнорировать её нельзя."
        if crises
        else (
            f"Иллюзия по «{illusions[0][0]['name']}» ({illusions[0][2]}) мешает видеть картину целиком."
            if illusions
            else f"Тень вопроса связана с перевёрнутой «{rev_cards[0][0]['name']}» в «{rev_cards[0][2]}» ({_card_kw(rev_cards[0][0], rev_cards[0][1])})."
            if rev_cards
            else "Резких внутренних блоков нет — решает дисциплина исполнения."
        )
    )

    synth_hint = ""
    if isinstance(primary_synthesis, dict) and primary_synthesis.get("blindSpot"):
        synth_hint = f"\n⚠️ Учтите риск из основного разбора: {primary_synthesis['blindSpot']}"
    elif isinstance(primary_synthesis, str) and primary_synthesis.strip():
        synth_hint = f"\n📌 Опора на первичный вывод: {primary_synthesis.strip()[:160]}"

    advice = anchor_c.get("advice") or last_c.get("advice") or ""
    q_ctx = f" по вопросу «{original_question.strip()[:60]}»" if original_question and original_question.strip() else ""
    return (
        f"🔍 Уточнение в фокусе {focus_label}{q_ctx}:\n"
        f"{time_note} {risk_line}{synth_hint}\n"
        f"🎯 Конкретный шаг: {advice}"
    )


async def _call_llm_chat(system_prompt: str, user_prompt: str, max_tokens: int = 420) -> str | None:
    """Опциональный вызов внешнего LLM (OpenAI / Gemini) с мягким таймаутом и безопасным фоллбэком."""
    timeout = aiohttp.ClientTimeout(total=12)
    if config.OPENAI_API_KEY:
        url = f"{config.OPENAI_BASE_URL}/chat/completions"
        headers = {
            "Authorization": f"Bearer {config.OPENAI_API_KEY}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": config.OPENAI_MODEL,
            "temperature": 0.4,
            "max_tokens": max_tokens,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(url, headers=headers, json=payload) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        txt = ((data.get("choices") or [{}])[0].get("message") or {}).get("content")
                        if txt and txt.strip():
                            return txt.strip()
        except Exception as exc:
            logger.debug("OpenAI fallback triggered: %s", exc)

    if config.GEMINI_API_KEY:
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{config.GEMINI_MODEL}:generateContent?key={config.GEMINI_API_KEY}"
        )
        payload = {
            "contents": [{"parts": [{"text": f"{system_prompt}\n\n{user_prompt}"}]}],
            "generationConfig": {"temperature": 0.4, "maxOutputTokens": max_tokens},
        }
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(url, json=payload) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        parts = (((data.get("candidates") or [{}])[0].get("content") or {}).get("parts")) or []
                        txt = "".join(str(p.get("text") or "") for p in parts).strip()
                        if txt:
                            return txt
        except Exception as exc:
            logger.debug("Gemini fallback triggered: %s", exc)

    return None


async def answer_reading_followup_async(
    cards: list[dict],
    positions: list[str] | None = None,
    original_question: str = "",
    followup_question: str = "",
    spread_name: str = "",
    primary_synthesis: dict | str | None = None,
) -> str:
    """Асинхронный разбор уточняющего вопроса строго по контексту активного расклада (LLM или движок)."""
    pos_list = list(positions or [])
    card_lines: list[str] = []
    for idx, item in enumerate(cards or []):
        if not isinstance(item, dict):
            continue
        c_raw = item.get("card") if isinstance(item.get("card"), dict) else item
        cid = str(c_raw.get("id") or "")
        card_obj = CARD_BY_ID.get(cid) or c_raw
        if not card_obj or not card_obj.get("name"):
            continue
        rev = bool(item.get("reversed"))
        pos_lbl = str(item.get("position") or (pos_list[idx] if idx < len(pos_list) else f"Карта {idx + 1}"))
        orient = "перевёрнутая" if rev else "прямая"
        meaning = card_obj.get("reversed" if rev else "upright", "")
        card_lines.append(f"{idx + 1}. {pos_lbl}: {card_obj['name']} ({orient}) — {meaning}")

    if (config.OPENAI_API_KEY or config.GEMINI_API_KEY) and card_lines:
        syn_block = ""
        if isinstance(primary_synthesis, dict):
            syn_block = (
                f"Первичная трактовка:\n"
                f"- Суть: {primary_synthesis.get('intro', '')}\n"
                f"- Динамика: {primary_synthesis.get('arc', '')}\n"
                f"- Слепая зона: {primary_synthesis.get('blindSpot', '')}\n"
                f"- Совет: {primary_synthesis.get('keyAdvice', '')}"
            )
        elif isinstance(primary_synthesis, str) and primary_synthesis.strip():
            syn_block = f"Первичная трактовка: {primary_synthesis.strip()[:500]}"

        sys_p = (
            "Ты — аналитический таролог без лести и пустых обещаний. Отвечай строго по картам, "
            "их позициям, прямому/перевёрнутому положению и первичному синтезу активного расклада. "
            "Формат: кратко, 3-5 предложений на русском, 1 конкретный практический шаг."
        )
        usr_p = (
            f"Расклад: {spread_name or 'Расклад Таро'}\n"
            f"Исходный вопрос пользователя: {original_question or 'Без уточнения'}\n"
            f"Выпавшие карты:\n" + "\n".join(card_lines) + "\n\n"
            f"{syn_block}\n\n"
            f"Уточняющий вопрос пользователя: {followup_question}"
        )
        llm_txt = await _call_llm_chat(sys_p, usr_p, max_tokens=360)
        if llm_txt:
            return llm_txt

    return answer_reading_followup(
        cards=cards,
        positions=pos_list,
        original_question=original_question,
        followup_question=followup_question,
        spread_name=spread_name,
        primary_synthesis=primary_synthesis,
    )


_NAV_RULES: list[tuple[tuple[str, ...], str, str]] = [
    (
        ("измен", "врет", "лжет", "скрывает", "тайна", "правда о нем", "правда о ней", "подозр"),
        "what_he_hides",
        "Чтобы отделить реальные факты от догадок, опирайтесь на конкретные действия человека, а не на тревожные сценарии.",
    ),
    (
        ("бывш", "вернуть", "вернет", "напишет снова", "соскуч"),
        "ex_return",
        "Прошлые связи тянут ресурс, если смотреть в них через ностальгию. Проверьте трезво: изменилась ли сама причина разрыва.",
    ),
    (
        ("расста", "развод", "уйти", "бросить", "остаться", "токсич"),
        "breakup",
        "Сначала стабилизируйте базовую опору и границы — болезненные решения нельзя принимать на пике эмоционального выгорания.",
    ),
    (
        ("думает", "чувств", "сделает", "он ко мне", "она ко мне", "симпат", "влюб"),
        "thoughts_feelings_actions",
        "Разделите фантазии и реальность: посмотрите отдельно на мысли человека, эмоциональный отклик и готовность к действиям.",
    ),
    (
        ("любов", "отношен", "партн", "свидан", "пара", "муж", "жена", "брак"),
        "love_simple",
        "Любая близость держится на честном проговаривании границ, а не на попытках угадать ожидания друг друга.",
    ),
    (
        ("бизнес", "стартап", "иде", "клиент", "партнерств", "запуск"),
        "business",
        "Прежде чем вкладывать деньги или репутацию, проверьте спрос, цену ошибки и личный ресурс на дистанцию.",
    ),
    (
        ("сменить работ", "увол", "оффер", "резюме", "другую работ", "повышен"),
        "job_change",
        "Уход «в никуда» на усталости часто просто переносит старые проблемы на новое место. Оцените условия и финансовую подушку.",
    ),
    (
        ("деньг", "финанс", "долг", "кредит", "заработ", "доход", "бюджет", "нехват"),
        "finance",
        "Финансовая тревога лечится цифрами и контролем утечек. Начните с разбора, где именно сейчас блокируется доход.",
    ),
    (
        ("работ", "карьер", "начальн", "коллег", "проект", "професс"),
        "career",
        "Посмотрите на карьерную ситуацию сверху: от чего зависит рост сейчас — от ваших навыков или от политики вокруг.",
    ),
    (
        ("выбор", "решен", "или", "сомнева", "не знаю как", "перекрест", "тупик"),
        "decision",
        "Когда оба варианта вызывают тревогу, сравните не эмоции, а последствия каждого сценария на горизонте 3 месяцев.",
    ),
    (
        ("стресс", "устал", "выгор", "нет сил", "апати", "тревог", "здоров", "паник", "сон"),
        "health_energy",
        "Сначала выдохните и снимите физическое напряжение: нельзя требовать от пустой батареи больших прорывов. Пора вернуть себе энергию.",
    ),
    (
        ("кризис", "черная полоса", "все плохо", "сломал", "рушит", "тяжело", "провал"),
        "black_white_stripe",
        "Даже тяжёлая полоса имеет конкретную точку разворота. Не чините всё сразу — определите, что отжило и где появляется выход.",
    ),
    (
        ("тень", "саботаж", "боюсь", "блок", "почему со мной", "повторяет"),
        "shadow_work",
        "Повторяющиеся сценарии почти всегда питаются привычкой, которую страшно отпустить. Посмотрите прямо в свой слепой угол.",
    ),
    (
        ("недел", "ближайш", "завтра", "на днях"),
        "week_ahead",
        "Короткий горизонт помогает не распыляться: выделите главный фокус недели и одно предупреждение.",
    ),
    (
        ("год", "будущ", "судьб"),
        "year_ahead",
        "Для долгого горизонта важно отделить случайную суету от стратегических тем ближайших 12 месяцев.",
    ),
]


async def analyze_navigator_query_async(query: str) -> dict:
    """
    AI-навигатор в Профиле: анализирует произвольный запрос и подбирает совет + расклад из каталога.
    """
    q = (query or "").strip()[:500]
    q_low = q.lower()

    chosen_key = "three_cards"
    fallback_advice = (
        "Опишите ситуацию проще: что именно требует решения прямо сейчас — человек, деньги или ваше состояние? "
        "Начните с чёткой фиксации точки А и ближайшего последствия."
    )
    reason = "Универсальный базовый срез помогает быстро увидеть причину, текущую точку и следующий шаг."

    for keywords, sp_key, adv in _NAV_RULES:
        if any(k in q_low for k in keywords) and sp_key in SPREADS:
            chosen_key = sp_key
            fallback_advice = adv
            reason = f"Расклад «{SPREADS[chosen_key]['name']}» точнее всего бьёт в ваш запрос по позициям."
            break

    spread_obj = SPREADS.get(chosen_key) or SPREADS_LIST[1]

    if (config.OPENAI_API_KEY or config.GEMINI_API_KEY) and q:
        spreads_brief = "\n".join(f"- {s['key']}: {s['name']} ({s['desc']})" for s in SPREADS_LIST[:25])
        sys_p = (
            "Ты — AI-навигатор приложения Таро и психологии KLIM TAROT. "
            "Отвечай тепло, но без пустой лести, 2-3 предложения поддержки и ясности, плюс порекомендуй 1 конкретный key расклада из списка. "
            "Верни строго JSON: {\"advice\":\"...\",\"reason\":\"...\",\"spreadKey\":\"...\"}."
        )
        usr_p = f"Запрос пользователя: {q}\n\nДоступные расклады:\n{spreads_brief}"
        raw = await _call_llm_chat(sys_p, usr_p, max_tokens=280)
        if raw:
            try:
                clean = raw.strip()
                if "{" in clean and "}" in clean:
                    clean = clean[clean.find("{") : clean.rfind("}") + 1]
                parsed = json.loads(clean)
                cand_key = str(parsed.get("spreadKey") or "").strip()
                if cand_key in SPREADS:
                    chosen_key = cand_key
                    spread_obj = SPREADS[chosen_key]
                if parsed.get("advice"):
                    fallback_advice = str(parsed["advice"]).strip()[:420]
                if parsed.get("reason"):
                    reason = str(parsed["reason"]).strip()[:200]
            except Exception:
                pass

    return {
        "advice": fallback_advice,
        "reason": reason,
        "recommendedSpread": {
            "key": spread_obj["key"],
            "name": spread_obj["name"],
            "desc": spread_obj["desc"],
            "positionsCount": len(spread_obj.get("positions") or []),
            "category": spread_obj.get("category", "quick"),
        },
        "suggestedQuestion": q[:140] if q else spread_obj["desc"],
    }


def _build_blind_spot(drawn: list[tuple[dict, bool]], suit_counts: dict[str, int], rev_count: int) -> str:
    n = len(drawn)
    illusions = [(c, r) for c, r in drawn if c["id"] in _ILLUSION_IDS]
    stagnations = [(c, r) for c, r in drawn if c["id"] in _STAGNATION_IDS]
    crises = [(c, r) for c, r in drawn if c["id"] in _CRISIS_IDS]

    if illusions:
        c, r = illusions[0]
        return (
            f"Слепая зона по карте «{c['name']}»{' (перевёрнутая)' if r else ''}: "
            f"вы склонны додумывать мотивы или не замечать неудобные факты вокруг темы «{_card_kw(c, r)}». "
            "Не принимайте желаемое за доказанное."
        )
    if stagnations:
        c, r = stagnations[0]
        return (
            f"Скрытый саботаж в карте «{c['name']}»: промедление, уход в защиту или страх потерять привычный минимум («{_card_kw(c, r)}»). "
            "Пассивность сейчас работает против вас."
        )
    if crises:
        c, r = crises[0]
        return (
            f"Болевая точка — «{c['name']}» ({_card_kw(c, r)}): проблема уже назрела, а попытка сгладить углы или делать вид, что всё в порядке, лишь затягивает кризис."
        )
    if rev_count >= (n + 1) // 2:
        return (
            f"Сразу {rev_count} из {n} карт легли в перевёрнутом положении: вы блокируете естественное решение сомнениями, контролем или боязнью конфронтации."
        )
    if suit_counts["pentacles"] == 0 and suit_counts["swords"] >= 2:
        return "Избыток мысленной жвачки и споров при отсутствии измеримого плана: вы тратите силы на прокрутку сценариев вместо действий."
    return (
        "Главный риск — самоуверенность и пропуск мелких условий: даже при сильных картах ошибка кроется в деталях, которые кажутся «незначительными»."
    )


def build_synthesis_structured(
    spread_name: str,
    positions: list[str],
    drawn: list[tuple[dict, bool]],
    question: str = "",
) -> dict:
    """Глубокий аналитический синтез расклада без сладкой лести и пустых утешений."""
    n = len(drawn)
    if n == 0:
        return {"intro": "", "arc": "", "blindSpot": "", "keyAdvice": "", "tone": "pragmatic"}

    q_prefix = f"По запросу «{question.strip()[:120]}»: " if (question and question.strip()) else ""

    if n == 1:
        card, rev = drawn[0]
        kw = _card_kw(card, rev)
        is_heavy = card["id"] in _CRISIS_IDS or (rev and int(card.get("yes_weight", 0)) >= 0)
        if is_heavy:
            intro = (
                f"{q_prefix}Выпал жёсткий сигнал — «{card['name']}»{' (перевёрнутая)' if rev else ''}. "
                f"Ключевой узел сейчас: «{kw}». Ситуация требует не ожидания улучшений, а трезвой коррекции курса."
            )
            tone = "warning"
        elif rev:
            intro = (
                f"{q_prefix}Аркан «{card['name']}» лёг перевёрнутым: импульс заторможен из-за фактора «{kw}». "
                "Продвижение буксует, пока не устранена внутренняя или организационная ошибка."
            )
            tone = "sober"
        else:
            intro = (
                f"{q_prefix}Аркан «{card['name']}» в прямой позиции фиксирует рабочий фактор «{kw}». "
                "Опора есть, но результат зависит от вашей точности, а не от удачи."
            )
            tone = "direct"
        return {
            "intro": intro,
            "arc": card.get("story", ""),
            "blindSpot": _build_blind_spot(drawn, {card.get("suit", "major"): 1, "wands": 0, "cups": 0, "swords": 0, "pentacles": 0}, 1 if rev else 0),
            "keyAdvice": card.get("advice", ""),
            "tone": tone,
        }

    first_c, first_r = drawn[0]
    last_c, last_r = drawn[-1]
    middle = drawn[1:-1]
    first_kw = _card_kw(first_c, first_r)
    last_kw = _card_kw(last_c, last_r)

    suit_counts = {"major": 0, "wands": 0, "cups": 0, "swords": 0, "pentacles": 0}
    for c, _ in drawn:
        suit = c.get("suit", "major")
        if suit in suit_counts:
            suit_counts[suit] += 1

    major_drawn = [c for c, _ in drawn if c["id"] in MAJOR_IDS]
    heavy_cards = [
        (c, r) for c, r in drawn
        if c["id"] in _CRISIS_IDS or (r and c["id"] in {"sun", "world", "emperor", "justice", "lovers", "pentacles_10"})
    ]
    rev_count = sum(1 for _, r in drawn if r)
    half_ceil = (n + 1) // 2
    forty_ceil = max(1, int(-(-n * 0.4 // 1)))

    tone = "pragmatic"
    if len(heavy_cards) >= 2 or (heavy_cards and last_c["id"] in _CRISIS_IDS):
        names = ", ".join(f"«{c['name']}»" for c, _ in heavy_cards[:3])
        intro = (
            f"{q_prefix}Расклад вскрывает жёсткое напряжение: в ключевых точках стоят {names}. "
            "Ситуация не «рассосётся сама» — цена бездействия или самообмана сейчас выше, чем цена неприятного решения."
        )
        tone = "warning"
    elif len(major_drawn) >= half_ceil:
        names = " и ".join(f"«{c['name']}»" for c in major_drawn[:3])
        intro = (
            f"{q_prefix}Высокая концентрация Старших Арканов ({len(major_drawn)} из {n}: {names}). "
            "Вопрос упирается не в бытовые мелочи, а в системный перелом или базовые ценности, которые вы больше не можете откладывать."
        )
        tone = "sober"
    elif suit_counts["swords"] >= forty_ceil:
        intro = (
            f"{q_prefix}Доминируют Мечи ({suit_counts['swords']} из {n}) — воздух, конфликт логик и жёсткие решения. "
            "Придётся опираться на факты, ставить границы и отсекать то, что не выдерживает проверки реальностью."
        )
        tone = "sober"
    elif suit_counts["wands"] >= forty_ceil:
        intro = (
            f"{q_prefix}Ведущая стихия — Огонь (Жезлы, {suit_counts['wands']} из {n}): высокий напор, амбиции или столкновение воль. "
            "Инициатива даёт преимущество, только если за ней есть конкретный расчёт, а не импульсивность."
        )
    elif suit_counts["cups"] >= forty_ceil:
        intro = (
            f"{q_prefix}Преобладают Кубки ({suit_counts['cups']} из {n}): фокус на эмоциональной привязке, ожиданиях или иллюзиях. "
            "Осторожнее: чувства сейчас искажают объективную оценку людей и сроков."
        )
    elif suit_counts["pentacles"] >= forty_ceil:
        intro = (
            f"{q_prefix}Опора на Пентакли ({suit_counts['pentacles']} из {n}): исход решают деньги, время, договоры и дисциплина. "
            "Красивые обещания без материального подтверждения здесь веса не имеют."
        )
    elif rev_count >= half_ceil:
        intro = (
            f"{q_prefix}{rev_count} из {n} карт перевёрнуты — ресурс буксует или расходуется на внутреннее сопротивление. "
            "Прежде чем давить на ситуацию снаружи, уберите сбой внутри процесса."
        )
        tone = "sober"
    else:
        intro = (
            f"{q_prefix}Карты распределены ровно, без единого перекоса: многое в этом сценарии не предопределено и зависит от того, какой рычаг вы нажмёте первым."
        )

    first_pos = (positions[0] if positions else "Старт").split("(")[0].strip()
    last_pos = (positions[min(n - 1, len(positions) - 1)] if positions else "Итог").split("(")[0].strip()

    middle_clause = ""
    if middle:
        mid_c, mid_r = middle[0]
        middle_clause = f" через узловую точку «{mid_c['name']}» ({_card_kw(mid_c, mid_r)})"

    last_negative = last_c["id"] in _CRISIS_IDS or last_r or int(last_c.get("yes_weight", 0)) < 0
    if last_negative:
        arc = (
            f"Динамика от позиции «{first_pos}» («{first_c['name']}»: {first_kw}){middle_clause} "
            f"выводит к сложной точке в позиции «{last_pos}» — «{last_c['name']}» ({last_kw}). "
            "Если оставить всё на автопилоте, финал принесёт просадку, разочарование или жёсткий разговор. Менять стратегию нужно до наступления этой точки."
        )
    elif first_r or first_c["id"] in _CRISIS_IDS:
        arc = (
            f"Вход в ситуацию тяжёлый («{first_c['name']}» в «{first_pos}»: {first_kw}), но связка{middle_clause} "
            f"выводит в рабочую конструкцию «{last_c['name']}» ({last_pos}: {last_kw}). "
            "Выход есть, но только через прохождение дискомфорта, а не его обход."
        )
    else:
        arc = (
            f"Вектор от «{first_c['name']}» ({first_kw}){middle_clause} к «{last_c['name']}» ({last_pos}: {last_kw}) "
            "складывается логично: ресурс конвертируется в результат при сохранении темпа и контроля над рисками."
        )

    blind_spot = _build_blind_spot(drawn, suit_counts, rev_count)

    action_prefix = "Антикризисный шаг: " if tone == "warning" else "Практический шаг: "
    key_advice = last_c.get("advice", "")
    if last_r:
        key_advice = f"{action_prefix}закройте риск по перевёрнутой «{last_c['name']}» ({last_kw}). {key_advice}"
    elif first_c["id"] in _CRISIS_IDS or first_r:
        key_advice = f"{action_prefix}разбейте узел в «{first_c['name']}» ({first_kw}) и действуйте по «{last_c['name']}». {key_advice}"
    else:
        key_advice = f"{action_prefix}{key_advice}"

    return {
        "intro": intro,
        "arc": arc,
        "blindSpot": blind_spot,
        "keyAdvice": key_advice,
        "tone": tone,
    }


def build_synthesis_text(
    spread_name: str,
    positions: list[str],
    drawn: list[tuple[dict, bool]],
    question: str = "",
) -> str:
    """Форматирует структурированный синтез для текстовых сообщений Telegram-бота."""
    s = build_synthesis_structured(spread_name, positions, drawn, question=question)
    parts = [f"🧠 *Аналитический разбор «{spread_name}»*\n"]
    if s.get("intro"):
        parts.append(f"• *Суть картины:* {s['intro']}")
    if s.get("arc"):
        parts.append(f"• *Вектор и связка карт:* {s['arc']}")
    if s.get("blindSpot"):
        parts.append(f"• *Слепая зона и риск:* {s['blindSpot']}")
    if s.get("keyAdvice"):
        parts.append(f"• *Что делать:* {s['keyAdvice']}")
    return "\n\n".join(parts)


def spin_fortune_wheel() -> dict:
    """Выбирает выигрышный сектор Колеса Фортуны на сервере."""
    idx = random.randrange(len(WHEEL_SECTORS))
    return dict(WHEEL_SECTORS[idx])


def perform_spread_reading(
    spread_key: str,
    custom_topic: str = "",
    custom_count: int = 3,
    friend_name: str | None = None,
    question: str = "",
    deck_mode: str = "all",
    rev_prob: float = 0.5,
    client_cards: list[dict] | None = None,
) -> dict:
    if spread_key == "custom_topic":
        spread_name = f"Своя тема: {custom_topic}" if custom_topic else "Расклад на свою тему"
        count = min(10, max(1, custom_count))
        positions = [f"Позиция {i + 1}" for i in range(count)]
        desc = "Индивидуальный расклад по вашей теме"
    else:
        spread = SPREADS.get(spread_key, SPREADS.get("three_cards"))
        spread_name = spread["name"]
        positions = spread["positions"]
        desc = spread.get("desc", "")
        count = len(positions)

    # Позволяет сохранить интерактивный выбор карт пользователем на клиенте, но валидирует ID по каталогу
    validated_drawn: list[tuple[dict, bool]] = []
    if client_cards and isinstance(client_cards, list):
        seen = set()
        for item in client_cards[:count]:
            if not isinstance(item, dict):
                continue
            cid = str(item.get("cardId") or item.get("id") or "")
            card_obj = CARD_BY_ID.get(cid)
            if card_obj and cid not in seen:
                seen.add(cid)
                validated_drawn.append((card_obj, bool(item.get("reversed"))))

    if len(validated_drawn) == count:
        drawn_cards = validated_drawn
    else:
        drawn_cards = draw_cards(n=count, deck_mode=deck_mode, rev_prob=rev_prob)

    drawn_payload = [{"card": c, "reversed": r} for c, r in drawn_cards]
    synthesis = build_synthesis_structured(spread_name, positions, drawn_cards, question=question)
    extras = compute_spread_extras(drawn_cards)

    return {
        "spreadKey": spread_key,
        "spreadName": spread_name,
        "spreadDesc": desc,
        "positions": positions,
        "drawn": drawn_payload,
        "synthesis": synthesis,
        "extras": extras,
        "friendName": friend_name,
        "question": question,
    }


def perform_oracle(question: str = "") -> dict:
    drawn = draw_cards(n=1, deck_mode="all", rev_prob=0.35)
    card, reversed_card = drawn[0]
    verdict_md, verdict_plain, verdict_class, energy_note = yes_no_verdict(card, reversed_card)

    return {
        "card": card,
        "reversed": reversed_card,
        "question": question,
        "verdict": {
            "verdict": verdict_plain,
            "verdictMd": verdict_md,
            "verdictClass": verdict_class,
            "energy": energy_note,
            "advice": card.get("advice", ""),
        },
    }


def spin_wheel_server() -> tuple[int, dict]:
    """Выбирает выигрышный сектор Колеса Фортуны с учётом весов и возвращает сектор."""
    weights = [s.get("weight", 1.0) for s in WHEEL_SECTORS]
    idx = random.choices(range(len(WHEEL_SECTORS)), weights=weights, k=1)[0]
    sector = dict(WHEEL_SECTORS[idx])
    if sector.get("type") == "wisdom":
        sector["prediction"] = get_random_fortune_prediction()
    return idx, sector


# ─── Продвинутый модуль «Совместимость» (Зодиак + Арканы личности + Таро) ─────────

_ZODIAC_SIGNS = [
    {"id": "aries", "name": "Овен", "icon": "♈", "element": "fire"},
    {"id": "taurus", "name": "Телец", "icon": "♉", "element": "earth"},
    {"id": "gemini", "name": "Близнецы", "icon": "♊", "element": "air"},
    {"id": "cancer", "name": "Рак", "icon": "♋", "element": "water"},
    {"id": "leo", "name": "Лев", "icon": "♌", "element": "fire"},
    {"id": "virgo", "name": "Дева", "icon": "♍", "element": "earth"},
    {"id": "libra", "name": "Весы", "icon": "♎", "element": "air"},
    {"id": "scorpio", "name": "Скорпион", "icon": "♏", "element": "water"},
    {"id": "sagittarius", "name": "Стрелец", "icon": "♐", "element": "fire"},
    {"id": "capricorn", "name": "Козерог", "icon": "♑", "element": "earth"},
    {"id": "aquarius", "name": "Водолей", "icon": "♒", "element": "air"},
    {"id": "pisces", "name": "Рыбы", "icon": "♓", "element": "water"},
]

_EL_PAIR_DYNAMICS = {
    ("fire", "fire"): (76, "Общий драйв и скорость: оба быстро загораются и не терпят болота.", "Борьба за власть и эго — оба хотят вести, но мало кто готов слушать."),
    ("earth", "earth"): (83, "Прагматичная опора, предсказуемость в быту и финансах.", "Упрямство и накопление скрытых обид под видом «нормально всё»."),
    ("air", "air"): (78, "Свободный диалог, лёгкость на подъём и общие интересы.", "Поверхностность и бегство в интеллектуализацию вместо реальной близости."),
    ("water", "water"): (80, "Сильная эмпатия, считывание полутонов и эмоциональная глубина.", "Зеркальные перепады настроения, ревность и манипуляции молчанием."),
    ("fire", "air"): (88, "Воздух раздувает Огонь: идеи сразу превращаются в действия и движение.", "Риск выгореть в обещаниях без бытового и финансового якоря."),
    ("earth", "water"): (85, "Вода даёт гибкость, Земля — форму: одна из самых устойчивых связок.", "Земля кажется сухой и чёрствой, а Вода — чрезмерно ранимой."),
    ("fire", "earth"): (54, "За счёт разницы темпов союз способен закрывать слабые места друг друга.", "Вечное трение: один требует немедленного рывка, второй — гарантий."),
    ("air", "water"): (56, "Интерес к другому способу чувствовать и видеть мир.", "Разные языки: логика обесценивает чувства, эмоции кажутся иррациональными."),
    ("fire", "water"): (58, "Мощная химия на контрасте: страсть, интрига, эмоциональный накал.", "Нестабильность — страсть легко превращается в ревность или взаимное выгорание."),
    ("earth", "air"): (55, "Обучение: хаос идей структурируется общим делом.", "Недовольство: лёгкость воспринимается как безответственность, контроль — как занудство."),
}

_CTX_LABELS = {
    "love": "романтического союза",
    "business": "делового партнёрства",
    "friendship": "дружеского союза",
}


def zodiac_idx_from_date(date_str: str | None) -> int | None:
    if not date_str:
        return None
    clean = str(date_str).strip()
    parts = None
    try:
        if "-" in clean:
            seg = clean.split("-")
            if len(seg) == 3 and len(seg[0]) == 4:
                parts = (int(seg[1]), int(seg[2]))
        elif "." in clean:
            seg = clean.split(".")
            if len(seg) >= 2:
                parts = (int(seg[1]), int(seg[0]))
    except (ValueError, TypeError):
        return None
    if not parts:
        return None
    m, d = parts
    cutoffs = [
        (1, 20, 9), (2, 19, 10), (3, 21, 11), (4, 20, 0), (5, 21, 1), (6, 21, 2),
        (7, 23, 3), (8, 23, 4), (9, 23, 5), (10, 23, 6), (11, 22, 7), (12, 22, 8),
    ]
    for cm, cd, sign_i in cutoffs:
        if m == cm and d < cd:
            return sign_i
        if m == cm and d >= cd:
            return (sign_i + 1) % 12
    return None


def personality_arcana_num(date_str: str | None, sign_idx: int) -> int:
    if date_str:
        digits = [int(ch) for ch in str(date_str) if ch.isdigit()]
        if digits:
            return _reduce_to_arcana(sum(digits))
    return ((sign_idx * 7 + 5) % 21) + 1


def analyze_compatibility(
    sign_a: int = 0,
    sign_b: int = 4,
    name_a: str = "",
    date_a: str = "",
    name_b: str = "",
    date_b: str = "",
    context: str = "love",
    client_cards: list[dict] | None = None,
) -> dict:
    """
    Структурированный расчёт совместимости: Зодиак + Арканы личности + 3 карты Таро.
    Всегда возвращает ровно 4 жёстких блока: Притяжение, Конфликты, Мотивы партнёра, Вердикт.
    """
    if date_a:
        inferred_a = zodiac_idx_from_date(date_a)
        if inferred_a is not None:
            sign_a = inferred_a
    if date_b:
        inferred_b = zodiac_idx_from_date(date_b)
        if inferred_b is not None:
            sign_b = inferred_b

    idx_a = max(0, min(11, int(sign_a)))
    idx_b = max(0, min(11, int(sign_b)))
    z_a = _ZODIAC_SIGNS[idx_a]
    z_b = _ZODIAC_SIGNS[idx_b]

    arc_num_a = personality_arcana_num(date_a, idx_a)
    arc_num_b = personality_arcana_num(date_b, idx_b)
    comp_num = _reduce_to_arcana(arc_num_a + arc_num_b)

    arc_a = _arcana_by_number(arc_num_a)
    arc_b = _arcana_by_number(arc_num_b)
    arc_comp = _arcana_by_number(comp_num)

    label_a = name_a.strip() or z_a["name"]
    label_b = name_b.strip() or z_b["name"]
    ctx = context if context in _CTX_LABELS else "love"

    pair_key = (z_a["element"], z_b["element"])
    if pair_key not in _EL_PAIR_DYNAMICS:
        pair_key = (z_b["element"], z_a["element"])
    base_score, el_plus, el_risk = _EL_PAIR_DYNAMICS[pair_key]

    validated: list[tuple[dict, bool]] = []
    if client_cards and isinstance(client_cards, list):
        seen = set()
        for item in client_cards[:3]:
            if isinstance(item, dict):
                cobj = CARD_BY_ID.get(str(item.get("cardId") or item.get("id") or ""))
                if cobj and cobj["id"] not in seen:
                    seen.add(cobj["id"])
                    validated.append((cobj, bool(item.get("reversed"))))
    drawn = validated if len(validated) == 3 else draw_cards(3, deck_mode="all", rev_prob=0.38)

    (c_attr, r_attr), (c_conf, r_conf), (c_mot, r_mot) = drawn
    kw_attr = _card_kw(c_attr, r_attr)
    kw_conf = _card_kw(c_conf, r_conf)
    kw_mot = _card_kw(c_mot, r_mot)

    score = base_score
    for c, r in drawn:
        w = int(c.get("yes_weight", 0))
        if r:
            w = -w
        score += w * 7
        if c["id"] in _CRISIS_IDS:
            score -= 6
    if idx_a == idx_b:
        score = min(90, score + 3)
    score = max(18, min(95, int(score)))

    # 1. Точки притяжения
    attr_hook = (
        f"Внимание: карта «{c_attr['name']}» ({kw_attr}) указывает не столько на здоровую гармонию, сколько на эмоциональный крючок, зависимость или общую нерешённую проблему."
        if c_attr["id"] in _CRISIS_IDS or r_attr
        else f"Реальная опора союза по карте «{c_attr['name']}» — «{kw_attr}»."
    )
    attraction_body = (
        f"Связка стихий ({z_a['icon']} {z_a['name']} + {z_b['icon']} {z_b['name']}) даёт базовую механику: {el_plus} "
        f"{attr_hook} Композитный Аркан пары — «{arc_comp['name']}» ({_card_kw(arc_comp, False)}), именно через него вы притягиваетесь в сценарии {_CTX_LABELS[ctx]}."
    )

    # 2. Зоны конфликтов и рисков
    conf_severity = "высокая зона турбулентности" if (c_conf["id"] in _CRISIS_IDS or r_conf) else "скрытое напряжение"
    conflicts_body = (
        f"Базовый конфликт стихий: {el_risk} Карта риска «{c_conf['name']}»"
        f"{' (перевёрнутая)' if r_conf else ''} подсвечивает {conf_severity} вокруг темы «{kw_conf}». "
        f"На уровне психотипов ({label_a}: Аркан «{arc_a['name']}» vs {label_b}: Аркан «{arc_b['name']}») столкновения неизбежны, если замалчивать бытовые или финансовые границы."
    )

    # 3. Истинные мотивы партнёра
    if r_mot or c_mot["id"] in _CONFLICT_IDS or c_mot["id"] in {"devil", "moon", "swords_7", "cups_7"}:
        motives_sub = (
            f"За внешней позицией {label_b} карта «{c_mot['name']}»{' (перевёрнутая)' if r_mot else ''} вскрывает расчёт, "
            f"уход от прямой ответственности или скрытую тревогу («{kw_mot}»). Слова расходятся с реальной готовностью вкладываться."
        )
    else:
        motives_sub = (
            f"На данный момент {label_b} опирается на прямой импульс карты «{c_mot['name']}» («{kw_mot}»). "
            f"Стиль поведения диктует Аркан «{arc_b['name']}» ({_card_kw(arc_b, False)}): от человека ждите именно такого формата действий, а не придуманного идеала."
        )

    # 4. Итоговый вердикт и прогноз
    if score >= 75:
        verdict_badge = "Устойчивый ресурс"
        verdict_txt = (
            f"Индекс совместимости {score}%: фундамент крепкий, но он держится не на везении, а на том, насколько честно вы проговариваете тему «{kw_conf}». "
            f"Прогноз благоприятный при соблюдении договорённостей."
        )
    elif score >= 52:
        verdict_badge = "Условный союз (требует правил)"
        verdict_txt = (
            f"Индекс совместимости {score}%: потенциал по «{arc_comp['name']}» есть, однако зона конфликта «{kw_conf}» способна обнулить притяжение. "
            "Союз жизнеспособен, только если вы перестанете додумывать за партнёра и проверите факты на берегу."
        )
    else:
        verdict_badge = "Высокий риск истощения"
        verdict_txt = (
            f"Индекс совместимости {score}%: тяжёлый расклад для {_CTX_LABELS[ctx]}. Разные базовые темпы и карта «{c_conf['name']}» дают постоянный расход ресурса. "
            "Без жёсткой перестройки правил и дистанции сценарий быстро приведёт к разочарованию."
        )

    return {
        "score": score,
        "context": ctx,
        "partnerA": {
            "label": label_a,
            "sign": z_a,
            "arcanaNum": arc_num_a,
            "arcanaCard": arc_a,
        },
        "partnerB": {
            "label": label_b,
            "sign": z_b,
            "arcanaNum": arc_num_b,
            "arcanaCard": arc_b,
        },
        "compositeArcana": {"num": comp_num, "card": arc_comp},
        "cards": [
            {"position": "Точки притяжения", "card": c_attr, "reversed": r_attr},
            {"position": "Конфликт и риск", "card": c_conf, "reversed": r_conf},
            {"position": "Истинные мотивы партнёра", "card": c_mot, "reversed": r_mot},
        ],
        "blocks": {
            "attraction": {"title": "1. Точки притяжения", "cardName": c_attr["name"], "body": attraction_body},
            "conflicts": {"title": "2. Зоны конфликтов и рисков", "cardName": c_conf["name"], "body": conflicts_body},
            "motives": {"title": "3. Истинные мотивы партнёра", "cardName": c_mot["name"], "body": motives_sub},
            "verdict": {
                "title": "4. Итоговый вердикт и прогноз",
                "badge": verdict_badge,
                "body": verdict_txt,
                "action": c_conf.get("advice") or arc_comp.get("advice", ""),
            },
        },
    }
