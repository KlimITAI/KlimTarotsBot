"""
Централизованная конфигурация KLIM TAROT.
Все секреты и настройки загружаются из переменных окружения или .env.
"""

import hashlib
import hmac
import os
from datetime import timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEBAPP_DIR = BASE_DIR / "webapp"
STATS_DB_PATH = Path(os.environ.get("STATS_DB_PATH", str(BASE_DIR / "stats.db")))
PROMO_SHARE_PATH = BASE_DIR / "assets" / "promo-share.mp4"


def load_local_env() -> None:
    """Загружает переменные из .env файлов, если они ещё не заданы в окружении."""
    for env_path in (Path(".env"), BASE_DIR / ".env", BASE_DIR.parent / ".env"):
        if not env_path.exists():
            continue
        try:
            for raw_line in env_path.read_text(encoding="utf-8").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip().strip("\"'")
                if key and key not in os.environ:
                    os.environ[key] = val
        except OSError:
            pass


load_local_env()

MSK_TZ = timezone(timedelta(hours=3))

BOT_TOKEN = (
    os.environ.get("TELEGRAM_BOT_TOKEN")
    or os.environ.get("BOT_TOKEN")
    or "9210053625:AAHLc9jFQIRkgVN-QPYeKXsUrCKjTyFZk7U"
).strip()

OWNER_TELEGRAM_ID = 7446803539

_raw_admins = os.environ.get("ADMIN_USER_IDS", str(OWNER_TELEGRAM_ID))
ADMIN_IDS: set[int] = {int(x.strip()) for x in _raw_admins.split(",") if x.strip().isdigit()}
ADMIN_IDS.add(OWNER_TELEGRAM_ID)

# Важно: всегда актуальная версия кэша для GitHub Pages
APP_VERSION = "v77"
DEFAULT_WEBAPP_URL = "https://klimitai.github.io/KlimTarotsBot/tarot-bot/webapp/?v=77"
WEBAPP_URL = os.environ.get("WEBAPP_URL", DEFAULT_WEBAPP_URL).strip()


def resolve_webhook_base_url() -> str:
    """Возвращает базовый HTTPS URL сервиса в облаке (Render) или пустую строку для локального запуска."""
    explicit = (os.environ.get("WEBHOOK_URL") or os.environ.get("RENDER_EXTERNAL_URL") or "").strip().rstrip("/")
    if explicit:
        return explicit
    if os.environ.get("RENDER", "").strip().lower() in ("1", "true", "yes"):
        return "https://klimtarotsbot.onrender.com"
    return ""


def get_webhook_secret(bot_token: str | None = None) -> str:
    """Возвращает секретный токен Telegram Webhook (A-Za-z0-9_-)."""
    explicit = os.environ.get("TELEGRAM_WEBHOOK_SECRET", "").strip()
    if explicit:
        return explicit
    tok = (bot_token or BOT_TOKEN or "klim-tarot").strip()
    return hmac.new(b"klim-tg-webhook-secret-v1", tok.encode("utf-8"), hashlib.sha256).hexdigest()[:48]

# Прямая интеграция ЮKassa API v3 (если заданы SHOP_ID и SECRET_KEY; иначе оплата идёт через Telegram Payments ЮKassa provider_token)
YOOKASSA_SHOP_ID = os.environ.get("YOOKASSA_SHOP_ID", "").strip()
YOOKASSA_SECRET_KEY = os.environ.get("YOOKASSA_SECRET_KEY", "").strip()
YOOKASSA_RETURN_URL = os.environ.get("YOOKASSA_RETURN_URL", "").strip()

# Единый авторитетный источник правды по тарифам PRO (цена + длительность в днях задаются ТОЛЬКО на сервере)
PRO_PLANS: dict[str, dict] = {
    "trial": {
        "id": "trial",
        "name": "Пробный",
        "title": "✨ Пробный — 10 дней",
        "badge": "10 дней",
        "daysLabel": "10 дней PRO",
        "short": "10 дней · 99 ₽ / 50 ⭐️",
        "price_rub": 99,
        "price_stars": 50,
        "days": 10,
        "popular": False,
        "benefitNote": "",
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 10 дней.",
    },
    "month": {
        "id": "month",
        "name": "Стандарт",
        "title": "🌙 Стандарт — 1 месяц",
        "badge": "30 дней",
        "daysLabel": "30 дней PRO",
        "short": "1 месяц · 290 ₽ / 150 ⭐️ (Хит)",
        "price_rub": 290,
        "price_stars": 150,
        "days": 30,
        "popular": True,
        "benefitNote": "",
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 30 дней.",
    },
    "quarter": {
        "id": "quarter",
        "name": "Квартал",
        "title": "🔮 Квартал — 3 месяца",
        "badge": "3 месяца",
        "daysLabel": "90 дней PRO",
        "short": "3 месяца · 790 ₽ / 400 ⭐️",
        "price_rub": 790,
        "price_stars": 400,
        "days": 90,
        "popular": False,
        "benefitNote": "Выгода 10%",
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 90 дней.",
    },
    "half_year": {
        "id": "half_year",
        "name": "Мастер",
        "title": "⚡ Мастер — 6 месяцев",
        "badge": "6 месяцев",
        "daysLabel": "180 дней PRO",
        "short": "6 месяцев · 1 390 ₽ / 700 ⭐️",
        "price_rub": 1390,
        "price_stars": 700,
        "days": 180,
        "popular": False,
        "benefitNote": "Выгода 20%",
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 180 дней.",
    },
    "year": {
        "id": "year",
        "name": "Премиум",
        "title": "👑 Премиум — 1 год",
        "badge": "1 год",
        "daysLabel": "365 дней PRO",
        "short": "1 год · 2 490 ₽ / 1 250 ⭐️ (VIP)",
        "price_rub": 2490,
        "price_stars": 1250,
        "days": 365,
        "popular": False,
        "benefitNote": "Выгода 30%",
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 365 дней.",
    },
}

PROMO_VIDEO_PUBLIC_URL = os.environ.get(
    "PROMO_VIDEO_PUBLIC_URL",
    "https://klimitai.github.io/KlimTarotsBot/tarot-bot/webapp/assets/promo-share.mp4",
).strip()
PROMO_POSTER_PUBLIC_URL = os.environ.get(
    "PROMO_POSTER_PUBLIC_URL",
    "https://klimitai.github.io/KlimTarotsBot/tarot-bot/webapp/assets/promo-poster.jpg",
).strip()

PORT = int(os.environ.get("PORT", "10000").strip() or "10000")
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",")
    if o.strip()
]

COOLDOWNS_SEC = {
    "spread": int(os.environ.get("COOLDOWN_SPREAD_SEC", "0")),
    "oracle": int(os.environ.get("COOLDOWN_ORACLE_SEC", str(5 * 60))),
    "friend": int(os.environ.get("COOLDOWN_FRIEND_SEC", str(10 * 60))),
}

# Колесо Фортуны: 5 часов между вращениями (совпадает с текстом интерфейса)
WHEEL_COOLDOWN_SEC = int(os.environ.get("WHEEL_COOLDOWN_SEC", str(5 * 3600)))
# Длительность временных PRO-бонусов из Колеса (Теневой аркан / Баланс стихий)
WHEEL_BONUS_SEC = int(os.environ.get("WHEEL_BONUS_SEC", str(30 * 60)))
SHARDS_FOR_PRO = 5
SHARDS_PRO_DAYS = 2
REFERRAL_PRO_DAYS = 2
HISTORY_LIMIT = 25

# Архив раскладов: бесплатно — последние 3, PRO — расширенная история
FREE_HISTORY_LIMIT = int(os.environ.get("FREE_HISTORY_LIMIT", "3"))
PRO_HISTORY_LIMIT = int(os.environ.get("PRO_HISTORY_LIMIT", "100"))
FREE_DAILY_SPREADS_LIMIT = int(os.environ.get("FREE_DAILY_SPREADS_LIMIT", "2"))
FREE_DAILY_MATRIX_LIMIT = int(os.environ.get("FREE_DAILY_MATRIX_LIMIT", "1"))

# Безопасность: initData живёт не дольше суток; небезопасный вход по uid выключен.
# ALLOW_INSECURE_UID=1 включайте ТОЛЬКО для локальной отладки.
INITDATA_MAX_AGE_SEC = int(os.environ.get("INITDATA_MAX_AGE_SEC", str(24 * 3600)))
ALLOW_INSECURE_UID = os.environ.get("ALLOW_INSECURE_UID", "0").strip().lower() in ("1", "true", "yes")

# Хранение логов: не даём таблице events разрастаться бесконечно
EVENTS_KEEP = int(os.environ.get("EVENTS_KEEP", "5000"))
READINGS_KEEP_PER_USER = int(os.environ.get("READINGS_KEEP_PER_USER", "100"))

# Реферальные бонусы: первые 5 активированных друзей = max 10 дней PRO (Hard Cap), далее Колесо + скидка 25%
REFERRAL_PRO_MAX_FRIENDS = int(os.environ.get("REFERRAL_PRO_MAX_FRIENDS", "5"))
REFERRAL_PRO_MAX_DAYS = REFERRAL_PRO_MAX_FRIENDS * REFERRAL_PRO_DAYS
REFERRAL_MAX_REWARDS = int(os.environ.get("REFERRAL_MAX_REWARDS", "50"))
PRO_FOLLOWUP_LIMIT = int(os.environ.get("PRO_FOLLOWUP_LIMIT", "3"))


def _parse_promos(raw: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for part in (raw or "").split(","):
        if ":" not in part:
            continue
        code, _, pct = part.partition(":")
        code, pct = code.strip().upper(), pct.strip()
        if code and pct.isdigit() and 0 < int(pct) <= 90:
            out[code] = int(pct)
    return out


# Промокоды задаются на сервере (env PROMO_CODES="CODE:15,OTHER:10") и НИКОГДА не светятся во фронтенде.
PROMO_CODES: dict[str, int] = _parse_promos(os.environ.get("PROMO_CODES", "FORTUNA25:25,TAROT15:15,KLIM10:10"))

# Опциональный внешний LLM (OpenAI-совместимый или Gemini) с полным контекстом расклада и трезвым фоллбэком
OPENAI_API_KEY = os.environ.get("OPENAI_API_KEY", "").strip()
OPENAI_BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").strip().rstrip("/")
OPENAI_MODEL = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip()
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
GEMINI_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.0-flash").strip()

# Этапы воронки аналитики отвалов
FUNNEL_STEPS: tuple[str, ...] = (
    "app_opened",
    "psychology_viewed",
    "matrix_opened",
    "matrix_calculated",
    "spread_selected",
    "cards_drawn",
    "reading_viewed",
    "followup_asked",
    "ai_navigator_used",
    "paywall_opened",
    "payment_initiated",
)

FUNNEL_STEP_LABELS: dict[str, str] = {
    "app_opened": "Вход в Mini App",
    "psychology_viewed": "Психология и практики",
    "matrix_opened": "Открытие Матрицы Судьбы",
    "matrix_calculated": "Расчёт Матрицы Судьбы",
    "spread_selected": "Выбор расклада",
    "cards_drawn": "Вытягивание карт",
    "reading_viewed": "Доскролл до конца трактовки",
    "followup_asked": "Уточнение в модалке",
    "ai_navigator_used": "AI-навигатор в профиле",
    "paywall_opened": "Открытие тарифов / пейволла",
    "payment_initiated": "Переход к оплате",
}

FUNNEL_CORE_ORDER: tuple[str, ...] = (
    "app_opened",
    "spread_selected",
    "cards_drawn",
    "reading_viewed",
    "paywall_opened",
    "payment_initiated",
)
