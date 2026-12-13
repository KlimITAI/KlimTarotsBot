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

import base64
import html
import os
import secrets
import sqlite3
import logging
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import aiohttp
import auth
import config
import database

from telegram import (
    Update,
    LabeledPrice,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    MenuButtonWebApp,
    WebAppInfo,
)
from telegram.ext import ContextTypes
from telegram.constants import ParseMode

logger = logging.getLogger(__name__)

MSK_TZ = timezone(timedelta(hours=3))
UTC_TZ = timezone.utc
BASE_DIR = Path(__file__).resolve().parent
STATS_DB_PATH = BASE_DIR / "stats.db"

PAYMENTS_ENABLED = os.environ.get("PAYMENTS_ENABLED", "true").strip().lower() == "true"

LIVE_PAYMENT_PROVIDER_TOKEN = "390540012:LIVE:105915"
TEST_PAYMENT_PROVIDER_TOKEN = "381764678:TEST:197178"
DEFAULT_PAYMENT_PROVIDER_TOKEN = LIVE_PAYMENT_PROVIDER_TOKEN
PAYMENT_PROVIDER_TOKEN = os.environ.get("PAYMENT_PROVIDER_TOKEN", DEFAULT_PAYMENT_PROVIDER_TOKEN).strip()

FREE_READINGS_LIMIT = int(os.environ.get("FREE_READINGS_LIMIT", "3"))

# Единый авторитетный источник правды (импортируется из config.PRO_PLANS)
PLANS = config.PRO_PLANS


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
            ("yookassa_payment_id", "ALTER TABLE payments ADD COLUMN yookassa_payment_id TEXT DEFAULT ''"),
            ("duration_days", "ALTER TABLE payments ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 0"),
            ("invoice_payload", "ALTER TABLE payments ADD COLUMN invoice_payload TEXT DEFAULT ''"),
            ("gateway", "ALTER TABLE payments ADD COLUMN gateway TEXT DEFAULT 'telegram'"),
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
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_yk_pid ON payments(yookassa_payment_id) WHERE yookassa_payment_id != ''"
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
                duration_days INTEGER NOT NULL DEFAULT 0,
                provider_payment_id TEXT DEFAULT '',
                confirmation_url TEXT DEFAULT '',
                gateway TEXT NOT NULL DEFAULT 'telegram',
                created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'created'
            )
            """
        )
        icols = {r["name"] for r in conn.execute("PRAGMA table_info(pending_invoices)").fetchall()}
        for col, ddl in (
            ("duration_days", "ALTER TABLE pending_invoices ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 0"),
            ("provider_payment_id", "ALTER TABLE pending_invoices ADD COLUMN provider_payment_id TEXT DEFAULT ''"),
            ("confirmation_url", "ALTER TABLE pending_invoices ADD COLUMN confirmation_url TEXT DEFAULT ''"),
            ("gateway", "ALTER TABLE pending_invoices ADD COLUMN gateway TEXT NOT NULL DEFAULT 'telegram'"),
        ):
            if col not in icols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pending_invoices_user_status ON pending_invoices(user_id, status)"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS trial_claims (
                user_id INTEGER PRIMARY KEY,
                claimed_at TEXT NOT NULL,
                trial_source TEXT DEFAULT 'start',
                trial_expires_at TEXT DEFAULT '',
                tripwire_until TEXT DEFAULT ''
            )
            """
        )
        tcols = {r["name"] for r in conn.execute("PRAGMA table_info(trial_claims)").fetchall()}
        for col, ddl in (
            ("trial_source", "ALTER TABLE trial_claims ADD COLUMN trial_source TEXT DEFAULT 'start'"),
            ("trial_expires_at", "ALTER TABLE trial_claims ADD COLUMN trial_expires_at TEXT DEFAULT ''"),
            ("tripwire_until", "ALTER TABLE trial_claims ADD COLUMN tripwire_until TEXT DEFAULT ''"),
        ):
            if col not in tcols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS referrals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                referrer_id INTEGER NOT NULL,
                referred_user_id INTEGER UNIQUE NOT NULL,
                created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'activated',
                activated_at TEXT DEFAULT '',
                reward_type TEXT DEFAULT 'pro_days'
            )
            """
        )
        rcols = {r["name"] for r in conn.execute("PRAGMA table_info(referrals)").fetchall()}
        for col, ddl in (
            ("status", "ALTER TABLE referrals ADD COLUMN status TEXT NOT NULL DEFAULT 'activated'"),
            ("activated_at", "ALTER TABLE referrals ADD COLUMN activated_at TEXT DEFAULT ''"),
            ("reward_type", "ALTER TABLE referrals ADD COLUMN reward_type TEXT DEFAULT 'pro_days'"),
        ):
            if col not in rcols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass


def _parse_iso_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw).strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=MSK_TZ)
        return dt.astimezone(MSK_TZ)
    except ValueError:
        return None


def _extend_subscription_in_conn(
    conn,
    user_id: int,
    plan_id: str,
    days: int = 0,
    now: datetime | None = None,
    hours: int = 0,
    preserve_paid_plan_on_trial: bool = False,
) -> datetime:
    """Продлевает подписку внутри уже открытой транзакции от MAX(current_pro_until, NOW)."""
    uid = int(user_id)
    now_dt = (now or datetime.now(MSK_TZ)).astimezone(MSK_TZ)
    row = conn.execute(
        "SELECT plan_id, expires_at FROM subscriptions WHERE user_id = ?", (uid,)
    ).fetchone()
    base = now_dt
    existing_plan = ""
    if row:
        existing_plan = str(row["plan_id"] or "")
        existing_exp = _parse_iso_dt(row["expires_at"])
        if existing_exp and existing_exp > now_dt:
            base = existing_exp
    final_plan_id = plan_id
    if preserve_paid_plan_on_trial and existing_plan in PLANS and base > now_dt:
        final_plan_id = existing_plan
    new_exp = base + timedelta(days=int(days), hours=int(hours))
    conn.execute(
        """
        INSERT INTO subscriptions (user_id, plan_id, expires_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            plan_id = excluded.plan_id,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at
        """,
        (uid, final_plan_id, new_exp.isoformat(), now_dt.isoformat()),
    )
    return new_exp


def grant_subscription(user_id: int, plan_id: str, days: int, db_path: Path | None = None, hours: int = 0) -> datetime:
    """Атомарно активирует или продлевает подписку пользователю на указанное число дней/часов."""
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        return _extend_subscription_in_conn(conn, int(user_id), plan_id, days=days, hours=hours)


def claim_trial_if_eligible(
    user_id: int,
    days: int = 1,
    hours: int = 0,
    source: str = "start",
    db_path: Path | None = None,
) -> tuple[bool, datetime | None]:
    """Выдаёт бесплатный триал PRO новым пользователям (строго 1 раз и никогда не перекрывает платный PRO)."""
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return (False, None)
    if uid <= 0:
        return (False, None)
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT claimed_at FROM trial_claims WHERE user_id = ?", (uid,)).fetchone()
        if row:
            return (False, None)
        paid_row = conn.execute(
            "SELECT plan_id, expires_at FROM subscriptions WHERE user_id = ?",
            (uid,),
        ).fetchone()
        if paid_row and str(paid_row["plan_id"] or "") in PLANS:
            paid_exp = _parse_iso_dt(paid_row["expires_at"])
            if paid_exp and paid_exp > now:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO trial_claims (user_id, claimed_at, trial_source, trial_expires_at, tripwire_until)
                    VALUES (?, ?, ?, '', '')
                    """,
                    (uid, now.isoformat(), f"{source}_skipped_paid"),
                )
                return (False, None)

        plan_tag = "referral_24h" if source == "referral_24h" else ("trial_24h" if days == 0 and hours == 24 else f"trial_{days}d")
        exp = _extend_subscription_in_conn(
            conn, uid, plan_tag, days=days, hours=hours, now=now, preserve_paid_plan_on_trial=True
        )
        tripwire_until = exp + timedelta(hours=24)
        conn.execute(
            """
            INSERT INTO trial_claims (user_id, claimed_at, trial_source, trial_expires_at, tripwire_until)
            VALUES (?, ?, ?, ?, ?)
            """,
            (uid, now.isoformat(), source, exp.isoformat(), tripwire_until.isoformat()),
        )
    return (True, exp)


def record_pending_referral(
    referrer_id: int,
    referred_user_id: int,
    db_path: Path | None = None,
) -> bool:
    """
    Регистрирует реферальный переход в статусе 'pending' (защита от абуза кликами):
    бонус пригласившему НЕ выдаётся до первого расклада или Карты дня приглашённого.
    """
    if not referrer_id or not referred_user_id or referrer_id == referred_user_id:
        return False
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        already = conn.execute(
            "SELECT id FROM referrals WHERE referred_user_id = ?", (referred_user_id,)
        ).fetchone()
        if already:
            return False
        # Нельзя записать пригласившим самого человека, который уже ранее был приглашён текущим
        conn.execute(
            """
            INSERT INTO referrals (referrer_id, referred_user_id, created_at, status, activated_at, reward_type)
            VALUES (?, ?, ?, 'pending', '', 'pending')
            """,
            (referrer_id, referred_user_id, now.isoformat()),
        )
    return True


def activate_pending_referral(
    referred_user_id: int,
    bonus_days: int = config.REFERRAL_PRO_DAYS,
    db_path: Path | None = None,
) -> dict | None:
    """
    Квалифицирует реферала (pending -> activated) после его первого расклада / Карты дня.
    Первые 5 активированных друзей (Hard Cap = 10 дней PRO) дают +2 дня PRO.
    Начиная с 6-го активированного друга: +1 Осколок, сброс кулдауна Колеса и скидка 25% на 24 часа.
    """
    if not referred_user_id:
        return None
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT id, referrer_id, COALESCE(status, 'activated') AS status FROM referrals WHERE referred_user_id = ?",
            (referred_user_id,),
        ).fetchone()
        if not row or row["status"] != "pending":
            return None

        referrer_id = int(row["referrer_id"])
        conn.execute("INSERT OR IGNORE INTO users (user_id) VALUES (?)", (referrer_id,))
        pro_cnt_row = conn.execute(
            """
            SELECT COUNT(*) FROM referrals
            WHERE referrer_id = ? AND COALESCE(status, 'activated') = 'activated' AND COALESCE(reward_type, 'pro_days') = 'pro_days'
            """,
            (referrer_id,),
        ).fetchone()
        pro_friends_done = int(pro_cnt_row[0]) if pro_cnt_row else 0

        total_act_row = conn.execute(
            """
            SELECT COUNT(*) FROM referrals
            WHERE referrer_id = ? AND COALESCE(status, 'activated') = 'activated'
            """,
            (referrer_id,),
        ).fetchone()
        total_activated = (int(total_act_row[0]) if total_act_row else 0) + 1

        if pro_friends_done < config.REFERRAL_PRO_MAX_FRIENDS:
            exp = _extend_subscription_in_conn(conn, referrer_id, "referral_bonus", days=bonus_days, now=now)
            # Сдвигаем окно трипваера, если пользователь получил подарочные дни
            conn.execute(
                """
                UPDATE trial_claims
                SET tripwire_until = ?
                WHERE user_id = ?
                """,
                ((exp + timedelta(hours=24)).isoformat(), referrer_id),
            )
            conn.execute(
                "UPDATE referrals SET status = 'activated', activated_at = ?, reward_type = 'pro_days' WHERE id = ?",
                (now.isoformat(), row["id"]),
            )
            conn.execute(
                "UPDATE users SET referrals_count = COALESCE(referrals_count, 0) + 1 WHERE user_id = ?",
                (referrer_id,),
            )
            return {
                "referrer_id": referrer_id,
                "referred_user_id": referred_user_id,
                "reward_type": "pro_days",
                "days": bonus_days,
                "expires_at": exp,
                "pro_friends_used": pro_friends_done + 1,
                "activated_friends": total_activated,
            }

        # 6+ активированный друг: Hard Cap бесплатного PRO исчерпан -> Колесо + Осколок + скидка 25% на 24ч
        conn.execute(
            "UPDATE referrals SET status = 'activated', activated_at = ?, reward_type = 'wheel_discount' WHERE id = ?",
            (now.isoformat(), row["id"]),
        )
        conn.execute(
            """
            UPDATE users
            SET referrals_count = COALESCE(referrals_count, 0) + 1,
                shards = COALESCE(shards, 0) + 1,
                wheel_last_spin = 0
            WHERE user_id = ?
            """,
            (referrer_id,),
        )
        discount_until_ts = datetime.now().timestamp() + 86400
        conn.execute(
            """
            INSERT INTO user_bonuses (user_id, kind, until_ts)
            VALUES (?, 'discount_25', ?)
            ON CONFLICT(user_id, kind) DO UPDATE SET until_ts = excluded.until_ts
            """,
            (referrer_id, discount_until_ts),
        )
        return {
            "referrer_id": referrer_id,
            "referred_user_id": referred_user_id,
            "reward_type": "wheel_discount",
            "shards_added": 1,
            "discount_pct": 25,
            "discount_until_ts": discount_until_ts,
            "pro_friends_used": pro_friends_done,
            "activated_friends": total_activated,
        }


def process_referral(
    referrer_id: int,
    referred_user_id: int,
    bonus_days: int = 2,
    db_path: Path | None = None,
) -> tuple[bool, datetime | None]:
    """Совместимая обёртка: мгновенная квалификация реферала (используется в прямых тестах/миграциях)."""
    if not record_pending_referral(referrer_id, referred_user_id, db_path=db_path):
        return (False, None)
    res = activate_pending_referral(referred_user_id, bonus_days=bonus_days, db_path=db_path)
    if not res:
        return (False, None)
    return (True, res.get("expires_at"))


def get_user_referral_stats(user_id: int, db_path: Path | None = None) -> dict:
    if not user_id:
        return {
            "count": 0, "bonusDays": 0, "pendingCount": 0,
            "proFriendsUsed": 0, "proFriendsMax": config.REFERRAL_PRO_MAX_FRIENDS,
            "freeDaysEarned": 0, "freeDaysMax": config.REFERRAL_PRO_MAX_DAYS,
        }
    with _conn(db_path) as conn:
        rows = conn.execute(
            "SELECT COALESCE(status, 'activated') AS st, COALESCE(reward_type, 'pro_days') AS rt FROM referrals WHERE referrer_id = ?",
            (user_id,),
        ).fetchall()
    activated = [r for r in rows if r["st"] == "activated"]
    pending_cnt = sum(1 for r in rows if r["st"] == "pending")
    pro_friends_used = min(
        config.REFERRAL_PRO_MAX_FRIENDS,
        sum(1 for r in activated if r["rt"] == "pro_days"),
    )
    free_days_earned = min(config.REFERRAL_PRO_MAX_DAYS, pro_friends_used * config.REFERRAL_PRO_DAYS)
    return {
        "count": len(activated),
        "pendingCount": pending_cnt,
        "proFriendsUsed": pro_friends_used,
        "proFriendsMax": config.REFERRAL_PRO_MAX_FRIENDS,
        "freeDaysEarned": free_days_earned,
        "freeDaysMax": config.REFERRAL_PRO_MAX_DAYS,
        "bonusDays": free_days_earned,
    }


def get_tripwire_info(user_id: int, is_pro_active: bool, db_path: Path | None = None) -> dict:
    """Возвращает 24ч окно сгорающего предложения (99₽ за 10 дней), когда бесплатный триал/подарок истёк."""
    if not user_id or is_pro_active or user_id == config.OWNER_TELEGRAM_ID:
        return {"active": False, "untilMs": 0}
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        trow = conn.execute(
            "SELECT trial_expires_at, tripwire_until FROM trial_claims WHERE user_id = ?",
            (user_id,),
        ).fetchone()
        srow = conn.execute(
            "SELECT plan_id, expires_at FROM subscriptions WHERE user_id = ?",
            (user_id,),
        ).fetchone()

    until_dt = None
    if trow and trow["tripwire_until"]:
        try:
            until_dt = datetime.fromisoformat(trow["tripwire_until"])
            if until_dt.tzinfo is None:
                until_dt = until_dt.replace(tzinfo=MSK_TZ)
        except ValueError:
            until_dt = None
    elif srow and srow["plan_id"] in ("trial_3d", "trial_1d", "trial_0d", "trial_24h", "referral_24h", "referral_bonus"):
        try:
            exp_dt = datetime.fromisoformat(srow["expires_at"])
            if exp_dt.tzinfo is None:
                exp_dt = exp_dt.replace(tzinfo=MSK_TZ)
            if exp_dt <= now:
                until_dt = exp_dt + timedelta(hours=24)
        except ValueError:
            until_dt = None

    if until_dt and until_dt > now:
        return {"active": True, "untilMs": int(until_dt.timestamp() * 1000)}
    return {"active": False, "untilMs": 0}


def revoke_subscription(user_id: int, db_path: Path | None = None) -> bool:
    """Аннулирует подписку пользователя."""
    with _conn(db_path) as conn:
        cur = conn.execute("DELETE FROM subscriptions WHERE user_id = ?", (user_id,))
        return (cur.rowcount or 0) > 0


def get_subscription(user_id: int, db_path: Path | None = None) -> dict | None:
    """Возвращает активную подписку пользователя или None (строго в UTC/MSK, без отсечения на 365 днях)."""
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return None
    if uid <= 0:
        return None
    now = datetime.now(MSK_TZ)
    with _conn(db_path) as conn:
        row = conn.execute(
            "SELECT plan_id, expires_at FROM subscriptions WHERE user_id = ?", (uid,)
        ).fetchone()
    if not row:
        return None
    exp = _parse_iso_dt(row["expires_at"])
    if not exp or exp <= now:
        return None
    rem_sec = max(0.0, (exp.astimezone(UTC_TZ) - now.astimezone(UTC_TZ)).total_seconds())
    rem_days = max(1, int((rem_sec + 86399) // 86400))
    plan_id = str(row["plan_id"] or "")
    is_forever = (plan_id == "manual_forever" or rem_days >= 3000)
    return {
        "plan_id": plan_id,
        "expires_at": exp,
        "expires_ms": int(exp.timestamp() * 1000),
        "expires_iso": exp.isoformat(),
        "expires_str": exp.astimezone(MSK_TZ).strftime("%d.%m.%Y %H:%M МСК"),
        "days_left": rem_days,
        "is_forever": is_forever,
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
    yookassa_payment_id: str = "",
    gateway: str = "telegram",
) -> dict:
    """
    Атомарно и идемпотентно завершает платёж:
      1) Строго берёт длительность из авторитетного словаря config.PRO_PLANS (PLANS).
      2) Проверяет дубликаты по `telegram_charge_id`, `provider_charge_id` и `yookassa_payment_id`.
      3) Суммирует срок от MAX(current_pro_until, NOW) и фиксирует транзакцию в одной SQLite-транзакции.
      4) Обновляет статус в `pending_invoices`.
    """
    uid = int(user_id)
    if uid <= 0:
        raise ValueError("Invalid user_id for payment completion")
    if plan_key not in PLANS:
        raise ValueError(f"Unknown plan_id: {plan_key}")

    plan = PLANS[plan_key]
    added_days = int(plan["days"])
    is_xtr = str(currency).upper() == "XTR"
    amt_rub = 0 if is_xtr else int(total_amount_units // 100)
    amt_stars = int(total_amount_units) if is_xtr else 0
    now = datetime.now(MSK_TZ)
    now_str = now.strftime("%Y-%m-%d %H:%M:%S")
    tg_cid = str(telegram_charge_id or "").strip()
    pr_cid = str(provider_charge_id or "").strip()
    yk_pid = str(yookassa_payment_id or "").strip()

    with _conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if tg_cid:
            dup = conn.execute("SELECT id FROM payments WHERE telegram_charge_id = ?", (tg_cid,)).fetchone()
            if dup:
                sub_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (uid,)).fetchone()
                cur_exp = _parse_iso_dt(sub_row[0]) if sub_row else now
                return {"already_processed": True, "expires_at": cur_exp or now, "plan": plan, "added_days": added_days}
        if pr_cid:
            dup = conn.execute("SELECT id FROM payments WHERE provider_charge_id = ?", (pr_cid,)).fetchone()
            if dup:
                sub_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (uid,)).fetchone()
                cur_exp = _parse_iso_dt(sub_row[0]) if sub_row else now
                return {"already_processed": True, "expires_at": cur_exp or now, "plan": plan, "added_days": added_days}
        if yk_pid:
            dup = conn.execute("SELECT id FROM payments WHERE yookassa_payment_id = ?", (yk_pid,)).fetchone()
            if dup:
                sub_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (uid,)).fetchone()
                cur_exp = _parse_iso_dt(sub_row[0]) if sub_row else now
                return {"already_processed": True, "expires_at": cur_exp or now, "plan": plan, "added_days": added_days}

        prev_row = conn.execute("SELECT expires_at FROM subscriptions WHERE user_id = ?", (uid,)).fetchone()
        old_pro_until = prev_row[0] if prev_row else ""

        expires_at = _extend_subscription_in_conn(conn, uid, plan_key, added_days, now)
        conn.execute(
            """
            INSERT INTO payments (
                ts, user_id, username, plan_id, amount_rub, amount_stars,
                currency, provider_charge_id, telegram_charge_id, promo_code,
                yookassa_payment_id, duration_days, invoice_payload, gateway, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid')
            """,
            (
                now_str, uid, username or "", plan_key, amt_rub, amt_stars,
                currency, pr_cid, tg_cid, promo_code or "",
                yk_pid, added_days, (payload or "")[:128], gateway,
            ),
        )
        if payload:
            conn.execute(
                "UPDATE pending_invoices SET status = 'paid' WHERE payload = ?",
                (payload,),
            )
        if yk_pid:
            conn.execute(
                "UPDATE pending_invoices SET status = 'paid' WHERE provider_payment_id = ?",
                (yk_pid,),
            )

    pay_ref = yk_pid or pr_cid or tg_cid or payload or "tx"
    logger.info(
        "[BILLING] pro_granted payment_id=%s telegram_id=%s plan_id=%s added_days=%s old_pro_until=%s new_pro_until=%s",
        pay_ref, uid, plan_key, added_days, old_pro_until or "none", expires_at.isoformat(),
    )

    return {
        "already_processed": False,
        "expires_at": expires_at,
        "old_pro_until": old_pro_until,
        "plan": plan,
        "added_days": added_days,
        "paid_at": now,
        "amount_rub": amt_rub,
        "amount_stars": amt_stars,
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

def get_user_discount_bonus(user_id: int, db_path: Path | None = None) -> dict:
    """Проверяет активную серверную 24ч скидку 25% из реферальной программы."""
    if not user_id:
        return {"active": False, "code": "", "discountPercent": 0, "untilMs": 0}
    now_ts = datetime.now().timestamp()
    with _conn(db_path) as conn:
        try:
            row = conn.execute(
                "SELECT until_ts FROM user_bonuses WHERE user_id = ? AND kind = 'discount_25' AND until_ts > ?",
                (user_id, now_ts),
            ).fetchone()
        except sqlite3.OperationalError:
            row = None
    if row:
        return {
            "active": True,
            "code": "REFERRAL25",
            "discountPercent": 25,
            "untilMs": int(float(row["until_ts"]) * 1000),
        }
    return {"active": False, "code": "", "discountPercent": 0, "untilMs": 0}


def resolve_promo_discount(promo_code: str | None, user_id: int = 0, db_path: Path | None = None) -> tuple[str, int]:
    """Проверяет промокод по серверной таблице или активному 24ч бонусу пользователя."""
    code = (promo_code or "").strip().upper()
    if code == "REFERRAL25" or not code:
        bonus = get_user_discount_bonus(user_id, db_path=db_path) if user_id else {"active": False}
        if bonus["active"] and (code == "REFERRAL25" or not code):
            return "REFERRAL25", 25
    if code in config.PROMO_CODES:
        return code, int(config.PROMO_CODES[code])
    return "", 0


def calculate_plan_price(
    plan_key: str,
    method: str = "rub",
    promo_code: str | None = None,
    user_id: int = 0,
    db_path: Path | None = None,
) -> dict:
    if plan_key not in PLANS:
        raise ValueError(f"Unknown plan: {plan_key}")
    plan = PLANS[plan_key]
    code, discount_pct = resolve_promo_discount(promo_code, user_id=user_id, db_path=db_path)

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
    db_path: Path | None = None,
) -> dict:
    """Создаёт официальную ссылку на счёт Telegram (createInvoiceLink) и регистрирует его в pending_invoices."""
    uid = int(user_id or 0)
    pricing = calculate_plan_price(plan_key, method=method, promo_code=promo_code, user_id=uid, db_path=db_path)
    is_stars = pricing["method"] == "stars"
    duration_days = int(pricing["days"])
    nonce = secrets.token_hex(4)
    payload = f"klim_tarot|{plan_key}|{pricing['method']}|{pricing['promo_code']}|{uid}|{nonce}"[:128]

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
                logger.warning("createInvoiceLink failed (uid=%s, method=%s): %s", uid, method, err_desc)
                raise RuntimeError(err_desc)
            invoice_url = str(data["result"])

    try:
        with _conn(db_path) as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO pending_invoices (
                    payload, user_id, plan_id, method, amount_units, currency, promo_code,
                    duration_days, provider_payment_id, confirmation_url, gateway, created_at, status
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'telegram', ?, 'created')
                """,
                (
                    payload,
                    uid,
                    plan_key,
                    pricing["method"],
                    amount_units,
                    currency,
                    pricing["promo_code"],
                    duration_days,
                    invoice_url,
                    datetime.now(MSK_TZ).isoformat(),
                ),
            )
    except Exception as exc:
        logger.warning("Failed to record pending_invoice: %s", exc)

    logger.info(
        "[BILLING] payment_created gateway=telegram payment_id=%s telegram_id=%s plan_id=%s duration_days=%s amount_units=%s %s",
        payload, uid, plan_key, duration_days, amount_units, currency,
    )

    return {
        "gateway": "telegram",
        "invoiceUrl": invoice_url,
        "invoicePayload": payload,
        "plan": plan_key,
        "title": pricing["title"],
        "days": duration_days,
        "durationDays": duration_days,
        "method": pricing["method"],
        "currency": currency,
        "amount": pricing["final_amount"],
        "baseAmount": pricing["base_amount"],
        "promoCode": pricing["promo_code"],
        "discountPercent": pricing["discount_percent"],
    }


def yookassa_direct_enabled() -> bool:
    return bool(config.YOOKASSA_SHOP_ID and config.YOOKASSA_SECRET_KEY)


def _yookassa_auth_header() -> str:
    creds = f"{config.YOOKASSA_SHOP_ID}:{config.YOOKASSA_SECRET_KEY}".encode("utf-8")
    return "Basic " + base64.b64encode(creds).decode("ascii")


async def fetch_yookassa_payment(payment_id: str) -> dict | None:
    """Получает актуальный объект платежа напрямую из ЮKassa API v3 (GET /v3/payments/{id})."""
    pid = str(payment_id or "").strip()
    if not pid or not yookassa_direct_enabled():
        return None
    url = f"https://api.yookassa.ru/v3/payments/{pid}"
    headers = {
        "Authorization": _yookassa_auth_header(),
        "Accept": "application/json",
    }
    timeout = aiohttp.ClientTimeout(total=12)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.get(url, headers=headers) as resp:
            if resp.status >= 400:
                logger.warning("[BILLING] yookassa GET /payments/%s HTTP %s", pid, resp.status)
                return None
            return await resp.json(content_type=None)


async def create_yookassa_payment(
    plan_key: str,
    promo_code: str | None = None,
    user_id: int = 0,
    db_path: Path | None = None,
    poster=None,
) -> dict:
    """Создаёт прямой платёж в ЮKassa REST API v3 (capture=True + точная metadata) и пишет его в pending_invoices."""
    uid = int(user_id or 0)
    if uid <= 0:
        raise ValueError("Invalid user_id for YooKassa payment")
    if not yookassa_direct_enabled() and poster is None:
        raise RuntimeError("Прямые ключи ЮKassa (YOOKASSA_SHOP_ID / YOOKASSA_SECRET_KEY) не настроены.")

    pricing = calculate_plan_price(plan_key, method="rub", promo_code=promo_code, user_id=uid, db_path=db_path)
    duration_days = int(pricing["days"])
    amount_rub = int(pricing["final_amount"])
    amount_units = amount_rub * 100
    nonce = secrets.token_hex(4)
    payload = f"klim_tarot|{plan_key}|rub|{pricing['promo_code']}|{uid}|{nonce}"[:128]
    return_url = config.YOOKASSA_RETURN_URL or config.WEBAPP_URL or "https://t.me/MysticalTarotKlimBot"

    body = {
        "amount": {"value": f"{amount_rub:.2f}", "currency": "RUB"},
        "capture": True,
        "confirmation": {"type": "redirect", "return_url": return_url},
        "description": f"{pricing['title']} (ID {uid})"[:128],
        "metadata": {
            "telegram_id": str(uid),
            "user_id": str(uid),
            "plan_id": plan_key,
            "duration_days": str(duration_days),
            "promo_code": pricing["promo_code"],
            "payload": payload,
        },
    }

    if poster is not None:
        yk_data = await poster(body, payload)
    else:
        url = "https://api.yookassa.ru/v3/payments"
        headers = {
            "Authorization": _yookassa_auth_header(),
            "Idempotence-Key": payload,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        timeout = aiohttp.ClientTimeout(total=12)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(url, json=body, headers=headers) as resp:
                yk_data = await resp.json(content_type=None)
                if resp.status >= 400 or not yk_data.get("id"):
                    err_desc = yk_data.get("description") or f"YooKassa HTTP {resp.status}"
                    logger.warning("[BILLING] yookassa create failed uid=%s: %s", uid, err_desc)
                    raise RuntimeError(err_desc)

    yk_pid = str(yk_data.get("id") or "")
    conf_url = str(((yk_data.get("confirmation") or {}).get("confirmation_url")) or "")
    with _conn(db_path) as conn:
        conn.execute(
            """
            INSERT OR REPLACE INTO pending_invoices (
                payload, user_id, plan_id, method, amount_units, currency, promo_code,
                duration_days, provider_payment_id, confirmation_url, gateway, created_at, status
            )
            VALUES (?, ?, ?, 'rub', ?, 'RUB', ?, ?, ?, ?, 'yookassa_direct', ?, 'created')
            """,
            (
                payload, uid, plan_key, amount_units, pricing["promo_code"],
                duration_days, yk_pid, conf_url, datetime.now(MSK_TZ).isoformat(),
            ),
        )

    logger.info(
        "[BILLING] payment_created gateway=yookassa_direct payment_id=%s telegram_id=%s plan_id=%s duration_days=%s amount_rub=%s",
        yk_pid, uid, plan_key, duration_days, amount_rub,
    )

    return {
        "gateway": "yookassa_direct",
        "confirmationUrl": conf_url,
        "invoiceUrl": "",
        "providerPaymentId": yk_pid,
        "invoicePayload": payload,
        "plan": plan_key,
        "title": pricing["title"],
        "days": duration_days,
        "durationDays": duration_days,
        "method": "rub",
        "currency": "RUB",
        "amount": amount_rub,
        "baseAmount": pricing["base_amount"],
        "promoCode": pricing["promo_code"],
        "discountPercent": pricing["discount_percent"],
    }


async def verify_and_finalize_yookassa_payment(
    payment_id: str,
    db_path: Path | None = None,
    fetcher=None,
) -> dict:
    """Проверяет платёж через GET /payments/{id}, сверяет сумму/metadata и идемпотентно начисляет PRO."""
    pid = str(payment_id or "").strip()
    if not pid:
        return {"verified": False, "reason": "empty_payment_id"}

    yk_obj = await (fetcher(pid) if fetcher is not None else fetch_yookassa_payment(pid))
    if not isinstance(yk_obj, dict):
        return {"verified": False, "reason": "fetch_failed"}

    status = str(yk_obj.get("status") or "").lower()
    if status != "succeeded" or not bool(yk_obj.get("paid")):
        return {"verified": False, "reason": f"status_{status or 'unknown'}", "status": status}

    meta = yk_obj.get("metadata") or {}
    raw_uid = meta.get("telegram_id") or meta.get("user_id") or ""
    if not str(raw_uid).isdigit() or int(raw_uid) <= 0:
        logger.warning("[BILLING] yookassa missing telegram_id payment_id=%s", pid)
        return {"verified": False, "reason": "missing_telegram_id"}
    uid = int(raw_uid)

    plan_key = str(meta.get("plan_id") or "").strip()
    if plan_key not in PLANS:
        logger.warning("[BILLING] yookassa invalid plan_id=%s payment_id=%s", plan_key, pid)
        return {"verified": False, "reason": "invalid_plan_id"}

    expected_days = int(PLANS[plan_key]["days"])
    meta_days_raw = str(meta.get("duration_days") or "").strip()
    if meta_days_raw and meta_days_raw.isdigit() and int(meta_days_raw) != expected_days:
        logger.warning("[BILLING] yookassa duration mismatch meta=%s plan=%s payment_id=%s", meta_days_raw, expected_days, pid)
        return {"verified": False, "reason": "duration_mismatch"}

    amt_obj = yk_obj.get("amount") or {}
    currency = str(amt_obj.get("currency") or "RUB").upper()
    try:
        paid_rub_val = float(amt_obj.get("value") or 0)
    except (TypeError, ValueError):
        return {"verified": False, "reason": "invalid_amount"}
    paid_kopecks = int(round(paid_rub_val * 100))

    promo_code = str(meta.get("promo_code") or "").strip()
    inv_payload = str(meta.get("payload") or "").strip()

    # Сверяемся с pending_invoices или серверным расчётом цены
    with _conn(db_path) as conn:
        inv_row = conn.execute(
            "SELECT user_id, plan_id, amount_units, currency FROM pending_invoices WHERE payload = ? OR provider_payment_id = ?",
            (inv_payload, pid),
        ).fetchone()
    if inv_row:
        expected_kopecks = int(inv_row["amount_units"])
        if int(inv_row["user_id"] or 0) not in (0, uid):
            return {"verified": False, "reason": "uid_mismatch"}
    else:
        pricing = calculate_plan_price(plan_key, method="rub", promo_code=promo_code, user_id=uid, db_path=db_path)
        expected_kopecks = int(pricing["final_amount"]) * 100

    if currency != "RUB" or abs(paid_kopecks - expected_kopecks) > 1:
        logger.warning(
            "[BILLING] yookassa amount mismatch payment_id=%s uid=%s got=%s expected=%s",
            pid, uid, paid_kopecks, expected_kopecks,
        )
        return {"verified": False, "reason": "amount_mismatch"}

    ident = database.get_user_identity(uid, db_path=db_path)
    logger.info("[BILLING] payment_verified gateway=yookassa_direct payment_id=%s telegram_id=%s plan_id=%s", pid, uid, plan_key)
    res = complete_payment(
        user_id=uid,
        username=str(ident.get("username") or ""),
        plan_key=plan_key,
        currency="RUB",
        total_amount_units=paid_kopecks,
        telegram_charge_id="",
        provider_charge_id=pid,
        payload=inv_payload,
        promo_code=promo_code,
        db_path=db_path,
        yookassa_payment_id=pid,
        gateway="yookassa_direct",
    )
    return {"verified": True, "user_id": uid, "plan_key": plan_key, "payment_id": pid, **res}


async def process_yookassa_webhook(
    event_body: dict,
    db_path: Path | None = None,
    fetcher=None,
) -> dict:
    """Обрабатывает webhook от ЮKassa (`payment.succeeded`) с обязательной верификацией через GET /payments/{id}."""
    ev_type = str(event_body.get("event") or "").strip()
    obj = event_body.get("object") or {}
    pid = str(obj.get("id") or "").strip()
    logger.info("[BILLING] webhook_received gateway=yookassa event=%s payment_id=%s", ev_type, pid)
    if ev_type != "payment.succeeded" or not pid:
        return {"handled": False, "reason": "ignored_event", "event": ev_type}
    res = await verify_and_finalize_yookassa_payment(pid, db_path=db_path, fetcher=fetcher)
    return {"handled": bool(res.get("verified")), **res}


async def reconcile_user_pending_yookassa(
    user_id: int,
    target_payload: str = "",
    db_path: Path | None = None,
    fetcher=None,
) -> list[dict]:
    """Страховка при задержке вебхука: перепроверяет незавершённые прямые платежи пользователя в ЮKassa API."""
    if not yookassa_direct_enabled() and fetcher is None:
        return []
    uid = int(user_id or 0)
    if uid <= 0:
        return []
    with _conn(db_path) as conn:
        if target_payload:
            rows = conn.execute(
                "SELECT provider_payment_id FROM pending_invoices WHERE user_id = ? AND payload = ? AND gateway = 'yookassa_direct' AND status != 'paid' AND provider_payment_id != ''",
                (uid, target_payload),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT provider_payment_id FROM pending_invoices WHERE user_id = ? AND gateway = 'yookassa_direct' AND status != 'paid' AND provider_payment_id != '' ORDER BY created_at DESC LIMIT 3",
                (uid,),
            ).fetchall()
    results = []
    for r in rows:
        pid = str(r["provider_payment_id"] or "")
        if pid:
            results.append(await verify_and_finalize_yookassa_payment(pid, db_path=db_path, fetcher=fetcher))
    return results


def get_invoice_status(payload: str, user_id: int = 0, db_path: Path | None = None) -> dict:
    """Возвращает фактический статус конкретного счёта из pending_invoices (created | paid | not_found)."""
    clean_payload = (payload or "").strip()[:128]
    if not clean_payload:
        return {"found": False, "paid": False, "status": ""}
    try:
        with _conn(db_path) as conn:
            row = conn.execute(
                "SELECT user_id, plan_id, status, gateway, provider_payment_id FROM pending_invoices WHERE payload = ?",
                (clean_payload,),
            ).fetchone()
        if not row:
            return {"found": False, "paid": False, "status": "not_found"}
        inv_uid = int(row["user_id"] or 0)
        if user_id and inv_uid and inv_uid != int(user_id):
            return {"found": False, "paid": False, "status": "forbidden"}
        st = str(row["status"] or "created")
        return {
            "found": True,
            "paid": st == "paid",
            "status": st,
            "plan": str(row["plan_id"] or ""),
            "gateway": str(row["gateway"] or "telegram"),
            "providerPaymentId": str(row["provider_payment_id"] or ""),
        }
    except Exception as exc:
        logger.warning("get_invoice_status error: %s", exc)
        return {"found": False, "paid": False, "status": "error"}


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

        pricing = calculate_plan_price(plan_key, method=method, promo_code=promo, user_id=uid)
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


def build_owner_payment_receipt(
    user_id: int,
    first_name: str,
    username: str,
    plan: dict,
    currency: str,
    amount_display: str,
    expires_at: datetime,
    paid_at: datetime,
    telegram_charge_id: str = "",
    provider_charge_id: str = "",
    promo_code: str = "",
    payload: str = "",
) -> str:
    """Формирует подробный HTML-чек оплаты для владельца бота (время, метод, тариф, чек)."""
    is_xtr = str(currency).upper() == "XTR"
    method_label = "⭐️ Telegram Stars" if is_xtr else "💳 Карта РФ / СБП (ЮKassa)"
    paid_str = paid_at.astimezone(MSK_TZ).strftime("%d.%m.%Y в %H:%M:%S МСК")
    exp_str = expires_at.astimezone(MSK_TZ).strftime("%d.%m.%Y %H:%M МСК")
    safe_name = html.escape((first_name or "Таролог")[:64])
    clean_uname = (username or "").lstrip("@").strip()
    uname_part = f" (@{html.escape(clean_uname)})" if clean_uname else " (без @username)"
    safe_plan = html.escape(str(plan.get("title") or "PRO"))
    days_added = int(plan.get("days") or 0)
    promo_line = f"\n🏷 <b>Промокод:</b> <code>{html.escape(promo_code)}</code>" if promo_code else ""
    tg_cid = html.escape((telegram_charge_id or "—")[:96])
    pr_cid = html.escape((provider_charge_id or "").strip()[:96])
    prov_line = f"\n🧾 <b>Чек провайдера (ЮKassa):</b> <code>{pr_cid}</code>" if pr_cid else ""
    payload_short = html.escape((payload or "")[:96])
    payload_line = f"\n📦 <b>Счёт:</b> <code>{payload_short}</code>" if payload_short else ""

    return (
        f"💸 <b>НОВАЯ ОПЛАТА PRO В KLIM TAROT</b>\n\n"
        f"👤 <b>Покупатель:</b> {safe_name}{uname_part}\n"
        f"🆔 <b>User ID:</b> <code>{int(user_id)}</code>\n"
        f"💎 <b>Тариф:</b> {safe_plan} (<b>+{days_added} дн.</b>)\n"
        f"💰 <b>Сумма:</b> <b>{html.escape(amount_display)}</b>\n"
        f"💳 <b>Способ:</b> {method_label}{promo_line}\n"
        f"🕒 <b>Время оплаты:</b> <code>{paid_str}</code>\n"
        f"⏳ <b>PRO активен до:</b> <code>{exp_str}</code>\n\n"
        f"🧾 <b>Чек Telegram:</b> <code>{tg_cid}</code>"
        f"{prov_line}"
        f"{payload_line}"
    )


async def notify_owner_payment(
    bot,
    user_id: int,
    first_name: str,
    username: str,
    plan: dict,
    currency: str,
    amount_display: str,
    expires_at: datetime,
    paid_at: datetime,
    telegram_charge_id: str = "",
    provider_charge_id: str = "",
    promo_code: str = "",
    payload: str = "",
) -> None:
    """Отправляет владельцу детальное уведомление/чек о каждом успешном платеже."""
    receipt_html = build_owner_payment_receipt(
        user_id=user_id,
        first_name=first_name,
        username=username,
        plan=plan,
        currency=currency,
        amount_display=amount_display,
        expires_at=expires_at,
        paid_at=paid_at,
        telegram_charge_id=telegram_charge_id,
        provider_charge_id=provider_charge_id,
        promo_code=promo_code,
        payload=payload,
    )
    recipients = {int(config.OWNER_TELEGRAM_ID)} | {int(a) for a in getattr(config, "ADMIN_IDS", set()) if a}
    for admin_id in recipients:
        try:
            await bot.send_message(chat_id=admin_id, text=receipt_html, parse_mode=ParseMode.HTML)
        except Exception as exc:
            logger.warning("Failed to send payment receipt to admin %s: %s", admin_id, exc)


def _build_fresh_pro_webapp_url(user_id: int, sub_info: dict | None = None) -> str:
    base_url = (config.WEBAPP_URL or "").strip()
    if not base_url:
        return ""
    uid = int(user_id)
    ts, sig = auth.sign_webapp_token(uid)
    params = ["pro=1", f"uid={uid}", f"ts={ts}", f"sig={sig}"]
    if sub_info:
        days_left = int(sub_info.get("days_left") or 0)
        is_forever = bool(sub_info.get("is_forever"))
        params.append(f"pdays={9999 if is_forever else days_left}")
        if sub_info.get("expires_at"):
            params.append(f"pexp={int(sub_info['expires_at'].timestamp())}")
    sep = "&" if "?" in base_url else "?"
    return f"{base_url}{sep}{'&'.join(params)}"


async def handle_successful_payment(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Идемпотентно активирует подписку сразу после списания средств (RUB / Stars) со строгой сверкой суммы."""
    payment = update.message.successful_payment
    user = update.effective_user
    payload = payment.invoice_payload or ""
    parsed = _parse_invoice_payload(payload)
    if not parsed["valid"]:
        logger.critical("[BILLING] invalid_payload_on_successful_payment uid=%s payload=%s", user.id, payload)
        await update.message.reply_text(
            "⚠️ Не удалось распознать тариф в платеже. Напишите @im_klim и приложите чек."
        )
        return

    plan_key = parsed["plan_key"]
    promo_code = parsed.get("promo_code", "")
    method = parsed.get("method", "rub")
    tg_cid = getattr(payment, "telegram_payment_charge_id", "") or ""
    pr_cid = getattr(payment, "provider_payment_charge_id", "") or ""
    full_name = " ".join(p for p in [getattr(user, "first_name", ""), getattr(user, "last_name", "")] if p).strip()
    try:
        database.upsert_user(
            user.id,
            username=getattr(user, "username", "") or "",
            first_name=getattr(user, "first_name", "") or "",
            last_name=getattr(user, "last_name", "") or "",
        )
    except Exception:
        pass

    try:
        expected_pricing = calculate_plan_price(plan_key, method=method, promo_code=promo_code, user_id=user.id)
        expected_currency = expected_pricing["currency"]
        expected_units = expected_pricing["final_amount"] if expected_currency == "XTR" else expected_pricing["final_amount"] * 100
        # Сверяемся с pending_invoices (на случай, если промокод действовал в момент создания счёта)
        with _conn() as conn:
            inv_row = conn.execute(
                "SELECT amount_units, currency FROM pending_invoices WHERE payload = ?",
                (payload,),
            ).fetchone()
        if inv_row:
            expected_currency = str(inv_row["currency"] or expected_currency)
            expected_units = int(inv_row["amount_units"] or expected_units)

        if str(payment.currency).upper() != expected_currency or int(payment.total_amount) != int(expected_units):
            logger.critical(
                "[BILLING] amount_mismatch on successful_payment uid=%s plan=%s got=%s %s expected=%s %s",
                user.id, plan_key, payment.total_amount, payment.currency, expected_units, expected_currency,
            )
            await update.message.reply_text(
                "⚠️ Ошибка сверки суммы платежа. Напишите @im_klim и приложите чек для ручной проверки."
            )
            return

        logger.info("[BILLING] payment_verified gateway=telegram payment_id=%s telegram_id=%s plan_id=%s", pr_cid or tg_cid, user.id, plan_key)
        res = complete_payment(
            user_id=user.id,
            username=user.username or "",
            plan_key=plan_key,
            currency=payment.currency,
            total_amount_units=payment.total_amount,
            telegram_charge_id=tg_cid,
            provider_charge_id=pr_cid,
            payload=payload,
            promo_code=promo_code,
            gateway="telegram",
        )
    except Exception as exc:
        logger.critical("CRITICAL: Payment succeeded in Telegram uid=%s charge=%s error=%s",
                        user.id, tg_cid, exc)
        await update.message.reply_text(
            "⚠️ Оплата получена, но произошла задержка активации. Напишите @im_klim и приложите чек — подписка будет выдана мгновенно."
        )
        return

    if res.get("already_processed"):
        logger.info("Duplicate successful_payment ignored uid=%s tg_cid=%s", user.id, tg_cid)
        return

    plan = res["plan"]
    expires_at = res["expires_at"]
    paid_at = res.get("paid_at") or datetime.now(MSK_TZ)
    sub_now = get_subscription(user.id)
    total_days = int(sub_now["days_left"]) if sub_now else int(plan.get("days") or 0)
    fresh_url = _build_fresh_pro_webapp_url(user.id, sub_now)

    try:
        if fresh_url:
            await context.bot.set_chat_menu_button(
                chat_id=user.id,
                menu_button=MenuButtonWebApp(text="🔮 Таро PRO", web_app=WebAppInfo(url=fresh_url)),
            )
    except Exception:
        pass

    try:
        await notify_owner_payment(
            bot=context.bot,
            user_id=user.id,
            first_name=full_name or getattr(user, "first_name", "") or "Аккаунт #" + str(user.id),
            username=getattr(user, "username", "") or "",
            plan=plan,
            currency=payment.currency,
            amount_display=res["amount_display"],
            expires_at=expires_at,
            paid_at=paid_at,
            telegram_charge_id=tg_cid,
            provider_charge_id=pr_cid,
            promo_code=promo_code,
            payload=payload,
        )
    except Exception as exc:
        logger.warning("Owner payment notification error: %s", exc)

    reply_markup = (
        InlineKeyboardMarkup([[InlineKeyboardButton("🔮 Открыть KLIM TAROT PRO ✨", web_app=WebAppInfo(url=fresh_url))]])
        if fresh_url
        else None
    )
    await update.message.reply_text(
        f"🎉 *Оплата прошла успешно!*\n\n"
        f"Тариф: *{plan['title']}* ({res['amount_display']})\n"
        f"Начислено: *+{int(plan.get('days') or 0)} дн. PRO* (всего активно: *{total_days} дн.*)\n"
        f"Доступ активен до: `{expires_at.strftime('%d.%m.%Y %H:%M МСК')}`\n\n"
        f"Все PRO-функции уже открыты в Mini App KLIM TAROT ✨",
        reply_markup=reply_markup,
        parse_mode=ParseMode.MARKDOWN,
    )


async def notify_referral_reward(ref_event: dict | None, bot_token: str = "") -> None:
    """Отправляет уведомление пригласившему после первого реального расклада друга."""
    if not ref_event or not ref_event.get("referrer_id"):
        return
    token = (bot_token or config.BOT_TOKEN).strip()
    if not token:
        return
    referrer_id = int(ref_event["referrer_id"])
    reward_type = ref_event.get("reward_type")

    if reward_type == "pro_days":
        exp = ref_event.get("expires_at")
        used = int(ref_event.get("pro_friends_used", 1))
        days_done = min(config.REFERRAL_PRO_MAX_DAYS, used * config.REFERRAL_PRO_DAYS)
        exp_line = exp.strftime("%d.%m.%Y %H:%M МСК") if exp else "продлено"
        text = (
            f"🎉 *Друг открыл свой первый расклад по твоей ссылке!*\n\n"
            f"🎁 Тебе начислено *+{ref_event.get('days', 2)} дня PRO*\n"
            f"📊 Реферальная шкала: *{days_done} из {config.REFERRAL_PRO_MAX_DAYS} бесплатных дней PRO*\n"
            f"⏳ PRO активен до: `{exp_line}`"
        )
    else:
        text = (
            "🎉 *Друг активировался по твоей ссылке!*\n\n"
            f"Лимит бесплатных дней PRO ({config.REFERRAL_PRO_MAX_DAYS} из {config.REFERRAL_PRO_MAX_DAYS}) уже заполнен, поэтому мы начислили:\n"
            "🔮 *+1 Осколок Судьбы* и внеочередное вращение *Колеса Фортуны*\n"
            "🔥 Персональную *скидку -25%* на любой тариф PRO *(действует 24 часа)*"
        )

    url = f"https://api.telegram.org/bot{token}/sendMessage"
    try:
        timeout = aiohttp.ClientTimeout(total=8)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            await session.post(
                url,
                json={"chat_id": referrer_id, "text": text, "parse_mode": "Markdown"},
            )
    except Exception:
        pass
