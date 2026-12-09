"""
Модуль платежей, подписок и рефералов KLIM TAROT.

Гарантии надёжности и безопасности:
  • Оплата картами РФ / СБП (ЮKassa) и Telegram Stars (XTR) внутри Mini App и в чате.
  • Атомарные SQLite-транзакции (WAL + busy_timeout=5000 + BEGIN IMMEDIATE).
  • Жёсткая идемпотентность: повторная доставка `successful_payment` от Telegram никогда не
    начисляет подписку повторно (проверка по `telegram_charge_id` и `provider_charge_id` + UNIQUE индекс).
  • Валидация счёта на этапе `pre_checkout_query` по сумме, валюте, тарифу и бану.
  • Раздельный учёт выручки в рублях и Telegram Stars.
"""

import os
import sqlite3
import logging
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import aiohttp
import config

from telegram import (
    Update,
    LabeledPrice,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
)
from telegram.ext import ContextTypes
from telegram.constants import ParseMode

logger = logging.getLogger(__name__)

MSK_TZ = timezone(timedelta(hours=3))
BASE_DIR = Path(__file__).resolve().parent
STATS_DB_PATH = BASE_DIR / "stats.db"

PAYMENTS_ENABLED = os.environ.get("PAYMENTS_ENABLED", "true").strip().lower() == "true"

LIVE_PAYMENT_PROVIDER_TOKEN = "390540012:LIVE:105915"
TEST_PAYMENT_PROVIDER_TOKEN = "381764678:TEST:197178"
DEFAULT_PAYMENT_PROVIDER_TOKEN = LIVE_PAYMENT_PROVIDER_TOKEN
PAYMENT_PROVIDER_TOKEN = os.environ.get("PAYMENT_PROVIDER_TOKEN", DEFAULT_PAYMENT_PROVIDER_TOKEN).strip()

FREE_READINGS_LIMIT = int(os.environ.get("FREE_READINGS_LIMIT", "3"))

PLANS = {
    "trial": {
        "title": "✨ Пробный — 10 дней",
        "short": "10 дней · 99 ₽ / 50 ⭐️",
        "price_rub": 99,
        "price_stars": 50,
        "days": 10,
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 10 дней.",
    },
    "month": {
        "title": "🌙 Стандарт — 1 месяц",
        "short": "1 месяц · 290 ₽ / 150 ⭐️ (Хит)",
        "price_rub": 290,
        "price_stars": 150,
        "days": 30,
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 30 дней.",
    },
    "half_year": {
        "title": "⚡ Мастер — 6 месяцев",
        "short": "6 месяцев · 1 390 ₽ / 700 ⭐️",
        "price_rub": 1390,
        "price_stars": 700,
        "days": 180,
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 180 дней.",
    },
    "year": {
        "title": "👑 Премиум — 1 год",
        "short": "1 год · 2 490 ₽ / 1 250 ⭐️ (VIP)",
        "price_rub": 2490,
        "price_stars": 1250,
        "days": 365,
        "desc": "Полный PRO-доступ: 35 раскладов, своя тема, 4 стихии, дно колоды, квинт, дневник и безлимит на 365 дней.",
    },
}


@contextmanager
def _conn(db_path: Path | None = None):
    """Открывает SQLite-соединение с WAL и busy_timeout=5000 без циклических импортов."""
    target = db_path or STATS_DB_PATH
    conn = sqlite3.connect(target, timeout=15.0)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute("PRAGMA busy_timeout = 5000")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ─────────────────────────────────────────────────────────
#  БАЗА ДАННЫХ ПОДПИСОК И ПЛАТЕЖЕЙ
# ─────────────────────────────────────────────────────────

def init_payments_db(db_path: Path | None = None) -> None:
    target = db_path or STATS_DB_PATH
    with _conn(target) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS subscriptions (
                user_id INTEGER PRIMARY KEY,
                plan_id TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS payments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                username TEXT,
                plan_id TEXT NOT NULL,
                amount_rub INTEGER NOT NULL DEFAULT 0,
                amount_stars INTEGER NOT NULL DEFAULT 0,
                currency TEXT NOT NULL,
                provider_charge_id TEXT DEFAULT '',
                telegram_charge_id TEXT DEFAULT '',
                promo_code TEXT DEFAULT '',
                status TEXT NOT NULL
            )
            """
        )
        pcols = {r["name"] for r in conn.execute("PRAGMA table_info(payments)").fetchall()}
        for col, ddl in (
            ("amount_stars", "ALTER TABLE payments ADD COLUMN amount_stars INTEGER NOT NULL DEFAULT 0"),
            ("telegram_charge_id", "ALTER TABLE payments ADD COLUMN telegram_charge_id TEXT DEFAULT ''"),
            ("promo_code", "ALTER TABLE payments ADD COLUMN promo_code TEXT DEFAULT ''"),
        ):
            if col not in pcols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass

        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_tg_charge ON payments(telegram_charge_id) WHERE telegram_charge_id != ''"
        )
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_prov_charge ON payments(provider_charge_id) WHERE provider_charge_id != ''"
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS pending_invoices (
                payload TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL DEFAULT 0,
                plan_id TEXT NOT NULL,
                method TEXT NOT NULL,
                amount_units INTEGER NOT NULL,
                currency TEXT NOT NULL,
                promo_code TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'created'
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS trial_claims (
                user_id INTEGER PRIMARY KEY,
                claimed_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS referrals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                referrer_id INTEGER NOT NULL,
                referred_user_id INTEGER UNIQUE NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )


def _extend_subscription_in_conn(conn, user_id: int, plan_id: str, days: int, now: datetime | None = None) -> datetime:
    """Продлевает подписку внутри уже открытой транзакции."""
    now_dt = now or datetime.now(MSK_TZ)
    row = conn.execute(
        "SELECT expires_at FROM subscriptions WHERE user_id = ?", (user_id,)
    ).fetchone()
    base = now_dt
    if row:
        try:
            existing_exp = datetime.fromisoformat(row[0])
            if existing_exp.tzinfo is None:
                existing_exp = existing_exp.replace(tzinfo=MSK_TZ)
            if existing_exp > now_dt:
                base = existing_exp
        except ValueError:
            pass
    new_exp = base + timedelta(days=days)
    conn.execute(
        """
        INSERT INTO subscriptions (user_id, plan_id, expires_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            plan_id = excluded.plan_id,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at
        """,
        (user_id, plan_id, new_exp.isoformat(), now_dt.isoformat()),
    )
    return new_exp


def grant_subscription(user_id: int, plan_id: str, days: int, db_path: Path | None = None) -> datetime:
    """Атомарно активирует или продлевает подписку пользователю на указанное число дней."""
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        return _extend_subscription_in_conn(conn, user_id, plan_id, days)


def claim_trial_if_eligible(user_id: int, days: int = 3, db_path: Path | None = None) -> tuple[bool, datetime | None]:
    """Выдаёт 3 дня бесплатного пробного периода PRO новым пользователям (атомарно, строго 1 раз)."""
    if not user_id or user_id <= 0:
        return (False, None)
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT claimed_at FROM trial_claims WHERE user_id = ?", (user_id,)).fetchone()
        if row:
            return (False, None)
        conn.execute(
            "INSERT INTO trial_claims (user_id, claimed_at) VALUES (?, ?)",
            (user_id, now.isoformat()),
        )
        exp = _extend_subscription_in_conn(conn, user_id, "trial_3d", days, now)
    return (True, exp)


def process_referral(
    referrer_id: int,
    referred_user_id: int,
    bonus_days: int = 2,
    db_path: Path | None = None,
) -> tuple[bool, datetime | None]:
    """Начисляет +2 дня PRO пригласившему другу (атомарно, без дублей и без накрутки ботами)."""
    if not referrer_id or not referred_user_id or referrer_id == referred_user_id:
        return (False, None)
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        already = conn.execute(
            "SELECT id FROM referrals WHERE referred_user_id = ?", (referred_user_id,)
        ).fetchone()
        if already:
            return (False, None)
        # Лимит наград одному рефереру защищает от массовой накрутки фейковых аккаунтов
        ref_count_row = conn.execute(
            "SELECT COUNT(*) FROM referrals WHERE referrer_id = ?", (referrer_id,)
        ).fetchone()
        current_refs = int(ref_count_row[0]) if ref_count_row else 0
        if current_refs >= config.REFERRAL_MAX_REWARDS:
            return (False, None)

        conn.execute(
            "INSERT INTO referrals (referrer_id, referred_user_id, created_at) VALUES (?, ?, ?)",
            (referrer_id, referred_user_id, now.isoformat()),
        )
        conn.execute(
            "UPDATE users SET referrals_count = COALESCE(referrals_count, 0) + 1 WHERE user_id = ?",
            (referrer_id,),
        )
        exp = _extend_subscription_in_conn(conn, referrer_id, "referral_bonus", bonus_days, now)
    return (True, exp)


def get_user_referral_stats(user_id: int, db_path: Path | None = None) -> dict:
    if not user_id:
        return {"count": 0, "bonusDays": 0}
    with _conn(db_path) as conn:
        row = conn.execute(
            "SELECT COUNT(*) FROM referrals WHERE referrer_id = ?", (user_id,)
        ).fetchone()
    cnt = int(row[0]) if row else 0
    return {"count": cnt, "bonusDays": cnt * config.REFERRAL_PRO_DAYS}


def revoke_subscription(user_id: int, db_path: Path | None = None) -> bool:
    """Аннулирует подписку пользователя."""
    with _conn(db_path) as conn:
        cur = conn.execute("DELETE FROM subscriptions WHERE user_id = ?", (user_id,))
        return (cur.rowcount or 0) > 0


def get_subscription(user_id: int, db_path: Path | None = None) -> dict | None:
    """Возвращает активную подписку пользователя или None (автоматически игнорирует истёкшие)."""
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        row = conn.execute(
            "SELECT plan_id, expires_at FROM subscriptions WHERE user_id = ?", (user_id,)
        ).fetchone()
    if not row:
        return None
    try:
        exp = datetime.fromisoformat(row["expires_at"])
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=MSK_TZ)
    except ValueError:
        return None
    if exp <= now:
        return None
    rem_sec = max(0.0, (exp - now).total_seconds())
    rem_days = max(1, int((rem_sec + 86399) // 86400))
    return {
        "plan_id": row["plan_id"],
        "expires_at": exp,
        "expires_iso": exp.isoformat(),
        "expires_str": exp.astimezone(MSK_TZ).strftime("%d.%m.%Y %H:%M МСК"),
        "days_left": rem_days,
    }


def is_premium(user_id: int, admin_ids: set[int] | None = None) -> bool:
    """Проверяет право доступа к PRO-функциям (учитывает PAYMENTS_ENABLED, владельца и срок подписки)."""
    if not PAYMENTS_ENABLED:
        return True
    if user_id == config.OWNER_TELEGRAM_ID:
        return True
    if admin_ids and user_id in admin_ids:
        return True
    return get_subscription(user_id) is not None


def record_payment(
    user_id: int,
    username: str,
    plan_id: str,
    amount_rub: int,
    currency: str,
    provider_charge_id: str,
    status: str = "paid",
    db_path: Path | None = None,
    telegram_charge_id: str = "",
    promo_code: str = "",
) -> None:
    now_str = datetime.now(MSK_TZ).strftime("%Y-%m-%d %H:%M:%S")
    is_xtr = str(currency).upper() == "XTR"
    amt_rub = 0 if is_xtr else int(amount_rub)
    amt_stars = int(amount_rub) if is_xtr else 0
    with _conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO payments (
                ts, user_id, username, plan_id, amount_rub, amount_stars,
                currency, provider_charge_id, telegram_charge_id, promo_code, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                now_str, user_id, username or "", plan_id, amt_rub, amt_stars,
                currency, provider_charge_id or "", telegram_charge_id or "", promo_code or "", status,
            ),
        )


def complete_payment(
    user_id: int,
    username: str,
    plan_key: str,
    currency: str,
    total_amount_units: int,
    telegram_charge_id: str,
    provider_charge_id: str,
    payload: str = "",
    promo_code: str = "",
    db_path: Path | None = None,
) -> dict:
    """
    Атомарно и идемпотентно завершает платёж:
      1) Проверяет дубликаты по `telegram_charge_id` и `provider_charge_id`.
      2) Продлевает подписку и фиксирует транзакцию в одной SQLite-транзакции.
      3) Обновляет статус в `pending_invoices`.
    """
    plan = PLANS.get(plan_key, {"title": "Premium", "days": 30, "price_rub": 290, "price_stars": 150})
    is_xtr = str(currency).upper() == "XTR"
    amt_rub = 0 if is_xtr else int(total_amount_units // 100)
    amt_stars = int(total_amount_units) if is_xtr else 0
    now = datetime.now(MSK_TZ)
    now_str = now.strftime("%Y-%m-%d %H:%M:%S")
    tg_cid = str(telegram_charge_id or "").strip()
    pr_cid = str(provider_charge_id or "").strip()

    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if tg_cid:
            dup = conn.execute("SELECT id FROM payments WHERE telegram_charge_id = ?", (tg_cid,)).fetchone()
            if dup:
                sub_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (user_id,)).fetchone()
                return {"already_processed": True, "expires_at": datetime.fromisoformat(sub_row[0]) if sub_row else now, "plan": plan}
        if pr_cid:
            dup = conn.execute("SELECT id FROM payments WHERE provider_charge_id = ?", (pr_cid,)).fetchone()
            if dup:
                sub_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (user_id,)).fetchone()
                return {"already_processed": True, "expires_at": datetime.fromisoformat(sub_row[0]) if sub_row else now, "plan": plan}

        expires_at = _extend_subscription_in_conn(conn, user_id, plan_key, int(plan["days"]), now)
        conn.execute(
            """
            INSERT INTO payments (
                ts, user_id, username, plan_id, amount_rub, amount_stars,
                currency, provider_charge_id, telegram_charge_id, promo_code, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid')
            """,
            (now_str, user_id, username or "", plan_key, amt_rub, amt_stars, currency, pr_cid, tg_cid, promo_code or ""),
        )
        if payload:
            conn.execute(
                "UPDATE pending_invoices SET status = 'paid' WHERE payload = ?",
                (payload,),
            )

    return {
        "already_processed": False,
        "expires_at": expires_at,
        "plan": plan,
        "amount_display": f"{amt_stars} ⭐️" if is_xtr else f"{amt_rub} ₽",
    }


def get_revenue_summary(db_path: Path | None = None) -> dict:
    now_iso = datetime.now(MSK_TZ).isoformat()
    with _conn(db_path) as conn:
        total_rub = conn.execute(
            "SELECT COALESCE(SUM(amount_rub), 0) FROM payments WHERE status = 'paid' AND currency = 'RUB'"
        ).fetchone()[0]
        total_stars = conn.execute(
            "SELECT COALESCE(SUM(CASE WHEN amount_stars > 0 THEN amount_stars ELSE amount_rub END), 0) FROM payments WHERE status = 'paid' AND currency = 'XTR'"
        ).fetchone()[0]
        paid_count = conn.execute(
            "SELECT COUNT(*) FROM payments WHERE status = 'paid'"
        ).fetchone()[0]
        active_subs = conn.execute(
            "SELECT COUNT(*) FROM subscriptions WHERE expires_at > ?", (now_iso,)
        ).fetchone()[0]
    return {
        "total_rub": int(total_rub or 0),
        "total_stars": int(total_stars or 0),
        "paid_count": int(paid_count or 0),
        "active_subs": int(active_subs or 0),
    }


# ─────────────────────────────────────────────────────────
#  ЦЕНЫ, ПРОМОКОДЫ И НАТИВНЫЕ ИНВОЙСЫ MINI APP
# ─────────────────────────────────────────────────────────

def resolve_promo_discount(promo_code: str | None) -> tuple[str, int]:
    """Проверяет промокод по серверной таблице config.PROMO_CODES."""
    code = (promo_code or "").strip().upper()
    if code in config.PROMO_CODES:
        return code, int(config.PROMO_CODES[code])
    return "", 0


def calculate_plan_price(plan_key: str, method: str = "rub", promo_code: str | None = None) -> dict:
    if plan_key not in PLANS:
        raise ValueError(f"Unknown plan: {plan_key}")
    plan = PLANS[plan_key]
    code, discount_pct = resolve_promo_discount(promo_code)

    base_rub = int(plan["price_rub"])
    base_stars = int(plan["price_stars"])

    if discount_pct > 0:
        final_rub = max(60, int(round(base_rub * (100 - discount_pct) / 100)))
        final_stars = max(1, int(round(base_stars * (100 - discount_pct) / 100)))
    else:
        final_rub = base_rub
        final_stars = base_stars

    is_stars = (method == "stars")
    return {
        "plan_key": plan_key,
        "title": plan["title"],
        "days": plan["days"],
        "desc": plan["desc"],
        "method": "stars" if is_stars else "rub",
        "currency": "XTR" if is_stars else "RUB",
        "base_amount": base_stars if is_stars else base_rub,
        "final_amount": final_stars if is_stars else final_rub,
        "promo_code": code,
        "discount_percent": discount_pct,
    }


def _parse_invoice_payload(payload: str) -> dict:
    """Разбирает payload формата `klim_tarot|<plan>|<method>|<promo>|<uid>` или legacy `klim_tarot_<plan>`."""
    if payload.startswith("klim_tarot|"):
        parts = payload.split("|")
        return {
            "valid": len(parts) >= 3 and parts[1] in PLANS,
            "plan_key": parts[1] if len(parts) > 1 else "",
            "method": parts[2] if len(parts) > 2 else "rub",
            "promo_code": parts[3] if len(parts) > 3 else "",
            "uid": int(parts[4]) if len(parts) > 4 and parts[4].isdigit() else 0,
        }
    if payload.startswith("klim_tarot_"):
        is_stars = payload.endswith("_stars")
        plan_key = payload[len("klim_tarot_"):].replace("_stars", "")
        return {
            "valid": plan_key in PLANS,
            "plan_key": plan_key,
            "method": "stars" if is_stars else "rub",
            "promo_code": "",
            "uid": 0,
        }
    return {"valid": False, "plan_key": "", "method": "rub", "promo_code": "", "uid": 0}


async def create_invoice_link_api(
    plan_key: str,
    method: str = "rub",
    promo_code: str | None = None,
    user_id: int = 0,
) -> dict:
    """Создаёт официальную ссылку на счёт (createInvoiceLink) и регистрирует его в pending_invoices."""
    pricing = calculate_plan_price(plan_key, method=method, promo_code=promo_code)
    is_stars = pricing["method"] == "stars"
    payload = f"klim_tarot|{plan_key}|{pricing['method']}|{pricing['promo_code']}|{int(user_id or 0)}"[:128]

    title = pricing["title"]
    if pricing["discount_percent"] > 0:
        title = f"{title} (-{pricing['discount_percent']}%)"

    description = pricing["desc"]
    if pricing["promo_code"]:
        description = f"Промокод {pricing['promo_code']} (-{pricing['discount_percent']}%). {description}"

    if is_stars:
        amount_units = int(pricing["final_amount"])
        provider_token = ""
        currency = "XTR"
        label = f"{pricing['title']} (⭐️)"
    else:
        if not PAYMENT_PROVIDER_TOKEN:
            raise RuntimeError("Платёжный токен ЮKassa не настроен на сервере.")
        amount_units = int(pricing["final_amount"]) * 100
        provider_token = PAYMENT_PROVIDER_TOKEN
        currency = "RUB"
        label = pricing["title"]

    api_url = f"https://api.telegram.org/bot{config.BOT_TOKEN}/createInvoiceLink"
    req_body = {
        "title": title[:32],
        "description": description[:255],
        "payload": payload,
        "provider_token": provider_token,
        "currency": currency,
        "prices": [{"label": label[:32], "amount": amount_units}],
    }

    timeout = aiohttp.ClientTimeout(total=12)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.post(api_url, json=req_body) as resp:
            data = await resp.json(content_type=None)
            if not data.get("ok") or not data.get("result"):
                err_desc = data.get("description") or f"Telegram API HTTP {resp.status}"
                logger.warning("createInvoiceLink failed (uid=%s, method=%s): %s", user_id, method, err_desc)
                raise RuntimeError(err_desc)
            invoice_url = str(data["result"])

    try:
        with _conn() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO pending_invoices (
                    payload, user_id, plan_id, method, amount_units, currency, promo_code, created_at, status
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created')
                """,
                (
                    payload,
                    int(user_id or 0),
                    plan_key,
                    pricing["method"],
                    amount_units,
                    currency,
                    pricing["promo_code"],
                    datetime.now(MSK_TZ).isoformat(),
                ),
            )
    except Exception as exc:
        logger.warning("Failed to record pending_invoice: %s", exc)

    return {
        "invoiceUrl": invoice_url,
        "plan": plan_key,
        "title": pricing["title"],
        "days": pricing["days"],
        "method": pricing["method"],
        "currency": currency,
        "amount": pricing["final_amount"],
        "baseAmount": pricing["base_amount"],
        "promoCode": pricing["promo_code"],
        "discountPercent": pricing["discount_percent"],
    }


# ─────────────────────────────────────────────────────────
#  UI ТАРИФОВ В ЧАТЕ И ОБРАБОТЧИКИ TELEGRAM PAYMENTS
# ─────────────────────────────────────────────────────────

def plans_keyboard() -> InlineKeyboardMarkup:
    rows = []
    for key, plan in PLANS.items():
        rows.append([
            InlineKeyboardButton(f"💳 {plan['price_rub']} ₽", callback_data=f"pay_rub_{key}"),
            InlineKeyboardButton(f"⭐️ {plan['price_stars']} Stars", callback_data=f"pay_stars_{key}"),
        ])
    rows.append([InlineKeyboardButton("🏠 Главное меню", callback_data="main_menu")])
    return InlineKeyboardMarkup(rows)


def plans_text(user_id: int) -> str:
    sub = get_subscription(user_id)
    status_line = (
        f"✅ *Ваш статус:* Premium активен до `{sub['expires_str']}`\n\n"
        if sub
        else "🔓 *Текущий статус:* Бесплатный доступ\n\n"
    )
    mode_note = (
        ""
        if PAYMENTS_ENABLED
        else "🧪 _Режим преднастройки: для обычных пользователей оплата пока отключена._\n\n"
    )
    return (
        "💎 *KLIM TAROT Premium*\n\n"
        f"{mode_note}"
        f"{status_line}"
        "Откройте полный 100% доступ ко всем возможностям:\n"
        "• Все 35 раскладов и выбор карт колоды\n"
        "• 4 стихии, дно колоды и квинтэссенция\n"
        "• Неограниченный Оракул и полный дневник раскладов\n"
        "• Гадания для друзей и расширенная совместимость\n\n"
        "Выберите удобный способ оплаты:\n"
        "💳 *Картой РФ / СБП* (через ЮKassa)\n"
        "⭐️ *Telegram Stars* (в 1 клик):"
    )


async def send_plan_invoice(query, plan_key: str, method: str = "rub") -> None:
    if plan_key not in PLANS:
        await query.message.reply_text("❌ Тариф не найден.")
        return

    plan = PLANS[plan_key]
    uid = query.from_user.id if query.from_user else 0

    if method == "stars":
        await query.message.reply_invoice(
            title=f"{plan['title']} (Telegram Stars)",
            description=plan["desc"],
            payload=f"klim_tarot|{plan_key}|stars||{uid}",
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{plan['title']} (⭐️)", amount=plan["price_stars"])],
            start_parameter=f"tarot_stars_{plan_key}",
        )
        return

    if not PAYMENT_PROVIDER_TOKEN:
        await query.message.reply_text("⚠️ Платёжный шлюз карт временно настраивается. Попробуйте Telegram Stars ⭐️.")
        return

    await query.message.reply_invoice(
        title=plan["title"],
        description=plan["desc"],
        payload=f"klim_tarot|{plan_key}|rub||{uid}",
        provider_token=PAYMENT_PROVIDER_TOKEN,
        currency="RUB",
        prices=[LabeledPrice(label=plan["title"], amount=plan["price_rub"] * 100)],
        start_parameter=f"tarot_{plan_key}",
    )


async def send_plan_invoice_to_chat(chat_id: int, bot, plan_key: str, method: str = "rub") -> None:
    if plan_key not in PLANS:
        return
    plan = PLANS[plan_key]

    if method == "stars":
        await bot.send_invoice(
            chat_id=chat_id,
            title=f"{plan['title']} (Telegram Stars)",
            description=plan["desc"],
            payload=f"klim_tarot|{plan_key}|stars||{chat_id}",
            provider_token="",
            currency="XTR",
            prices=[LabeledPrice(label=f"{plan['title']} (⭐️)", amount=plan["price_stars"])],
            start_parameter=f"tarot_stars_{plan_key}",
        )
        return

    await bot.send_invoice(
        chat_id=chat_id,
        title=plan["title"],
        description=plan["desc"],
        payload=f"klim_tarot|{plan_key}|rub||{chat_id}",
        provider_token=PAYMENT_PROVIDER_TOKEN,
        currency="RUB",
        prices=[LabeledPrice(label=plan["title"], amount=plan["price_rub"] * 100)],
        start_parameter=f"tarot_{plan_key}",
    )


async def handle_pre_checkout(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Строгая проверка счёта перед списанием средств: тариф, сумма, валюта, бан."""
    query = update.pre_checkout_query
    parsed = _parse_invoice_payload(query.invoice_payload or "")
    if not parsed["valid"]:
        await query.answer(ok=False, error_message="Неизвестный или устаревший тариф.")
        return

    plan_key = parsed["plan_key"]
    method = parsed["method"]
    promo = parsed["promo_code"]
    uid = query.from_user.id if query.from_user else 0

    try:
        with _conn() as conn:
            ban_row = conn.execute("SELECT is_banned FROM users WHERE user_id = ?", (uid,)).fetchone()
            if ban_row and ban_row[0] and uid != config.OWNER_TELEGRAM_ID:
                await query.answer(ok=False, error_message="Доступ к покупкам ограничен администратором.")
                return
            inv = conn.execute(
                "SELECT amount_units, currency, status FROM pending_invoices WHERE payload = ?",
                (query.invoice_payload,),
            ).fetchone()
            if inv and inv["status"] == "paid":
                await query.answer(ok=False, error_message="Этот счёт уже оплачен.")
                return

        pricing = calculate_plan_price(plan_key, method=method, promo_code=promo)
        expected_currency = pricing["currency"]
        expected_units = pricing["final_amount"] if expected_currency == "XTR" else pricing["final_amount"] * 100

        if query.currency != expected_currency or int(query.total_amount) != int(expected_units):
            logger.warning(
                "Pre-checkout mismatch uid=%s payload=%s got=%s %s expected=%s %s",
                uid, query.invoice_payload, query.total_amount, query.currency, expected_units, expected_currency,
            )
            await query.answer(ok=False, error_message="Стоимость счёта изменилась. Сформируйте счёт заново.")
            return

        await query.answer(ok=True)
    except Exception as exc:
        logger.exception("Ошибка pre_checkout_query uid=%s: %s", uid, exc)
        await query.answer(ok=False, error_message="Временная ошибка проверки платежа. Попробуйте через 5 секунд.")


async def handle_successful_payment(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Идемпотентно активирует подписку сразу после списания средств (RUB / Stars)."""
    payment = update.message.successful_payment
    user = update.effective_user
    payload = payment.invoice_payload or ""
    parsed = _parse_invoice_payload(payload)
    plan_key = parsed["plan_key"] if parsed["valid"] else "month"

    try:
        res = complete_payment(
            user_id=user.id,
            username=user.username or "",
            plan_key=plan_key,
            currency=payment.currency,
            total_amount_units=payment.total_amount,
            telegram_charge_id=getattr(payment, "telegram_payment_charge_id", ""),
            provider_charge_id=getattr(payment, "provider_payment_charge_id", ""),
            payload=payload,
            promo_code=parsed.get("promo_code", ""),
        )
    except Exception as exc:
        logger.critical("CRITICAL: Payment succeeded in Telegram uid=%s charge=%s error=%s",
                        user.id, getattr(payment, "telegram_payment_charge_id", ""), exc)
        await update.message.reply_text(
            "⚠️ Оплата получена, но произошла задержка активации. Напишите @im_klim и приложите чек — подписка будет выдана мгновенно."
        )
        return

    if res.get("already_processed"):
        logger.info("Duplicate successful_payment ignored uid=%s tg_cid=%s",
                    user.id, getattr(payment, "telegram_payment_charge_id", ""))
        return

    plan = res["plan"]
    expires_at = res["expires_at"]
    await update.message.reply_text(
        f"🎉 *Оплата прошла успешно!*\n\n"
        f"Тариф: *{plan['title']}* ({res['amount_display']})\n"
        f"Доступ активен до: `{expires_at.strftime('%d.%m.%Y %H:%M МСК')}`\n\n"
        f"Все PRO-функции уже открыты в Mini App KLIM TAROT ✨",
        parse_mode=ParseMode.MARKDOWN,
    )
