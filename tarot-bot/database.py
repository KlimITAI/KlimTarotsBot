"""
Оптимизированный слой работы с SQLite для KLIM TAROT.
Использует WAL-режим, busy_timeout, индексы и хранит историю,
карту дня, кулдауны, осколки, колесо фортуны и рефералов на сервере.
"""

import json
import logging
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path

import config
import payments

logger = logging.getLogger(__name__)


@contextmanager
def get_conn(db_path: Path | None = None):
    """Открывает соединение SQLite с оптимальными PRAGMA для конкурентной работы."""
    target = db_path or config.STATS_DB_PATH
    conn = sqlite3.connect(target, timeout=15.0)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA temp_store = MEMORY")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path | None = None) -> None:
    """Создаёт все таблицы и индексы, выполняет безопасные миграции."""
    target = db_path or config.STATS_DB_PATH
    payments.init_payments_db(target)

    with get_conn(target) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                user_id INTEGER PRIMARY KEY,
                username TEXT DEFAULT '',
                first_name TEXT DEFAULT 'Без имени',
                first_seen TEXT,
                last_seen TEXT,
                total_events INTEGER DEFAULT 0,
                is_banned INTEGER DEFAULT 0,
                notes TEXT DEFAULT '',
                shards INTEGER DEFAULT 0,
                wheel_last_spin REAL DEFAULT 0,
                invited_by INTEGER DEFAULT NULL,
                referrals_count INTEGER DEFAULT 0
            )
            """
        )
        existing_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(users)").fetchall()
        }
        migrations = {
            "last_name": "ALTER TABLE users ADD COLUMN last_name TEXT DEFAULT ''",
            "is_banned": "ALTER TABLE users ADD COLUMN is_banned INTEGER DEFAULT 0",
            "notes": "ALTER TABLE users ADD COLUMN notes TEXT DEFAULT ''",
            "shards": "ALTER TABLE users ADD COLUMN shards INTEGER DEFAULT 0",
            "wheel_last_spin": "ALTER TABLE users ADD COLUMN wheel_last_spin REAL DEFAULT 0",
            "invited_by": "ALTER TABLE users ADD COLUMN invited_by INTEGER DEFAULT NULL",
            "referrals_count": "ALTER TABLE users ADD COLUMN referrals_count INTEGER DEFAULT 0",
        }
        for col, ddl in migrations.items():
            if col not in existing_cols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                username TEXT DEFAULT '',
                first_name TEXT DEFAULT '',
                action TEXT NOT NULL,
                detail TEXT DEFAULT ''
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS readings_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                spread_key TEXT NOT NULL,
                spread_name TEXT NOT NULL,
                friend_name TEXT,
                question TEXT DEFAULT '',
                cards_json TEXT NOT NULL,
                synthesis_json TEXT DEFAULT '{}',
                source TEXT DEFAULT 'bot',
                outcome TEXT DEFAULT '',
                note TEXT DEFAULT '',
                is_favorite INTEGER NOT NULL DEFAULT 0,
                followups_json TEXT DEFAULT '[]',
                created_at TEXT NOT NULL
            )
            """
        )
        reading_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(readings_history)").fetchall()
        }
        for col, ddl in {
            "outcome": "ALTER TABLE readings_history ADD COLUMN outcome TEXT DEFAULT ''",
            "note": "ALTER TABLE readings_history ADD COLUMN note TEXT DEFAULT ''",
            "is_favorite": "ALTER TABLE readings_history ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0",
            "followups_json": "ALTER TABLE readings_history ADD COLUMN followups_json TEXT DEFAULT '[]'",
        }.items():
            if col not in reading_cols:
                try:
                    conn.execute(ddl)
                except Exception:
                    pass

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS daily_spread_quota (
                user_id INTEGER NOT NULL,
                day_key TEXT NOT NULL,
                count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, day_key)
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS daily_matrix_quota (
                user_id INTEGER NOT NULL,
                day_key TEXT NOT NULL,
                count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, day_key)
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS daily_cards (
                user_id INTEGER NOT NULL,
                period_key TEXT NOT NULL,
                card_id TEXT NOT NULL,
                reversed INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                PRIMARY KEY (user_id, period_key)
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS cooldowns (
                user_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                last_ts REAL NOT NULL,
                PRIMARY KEY (user_id, kind)
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_cloud_sync (
                user_id INTEGER PRIMARY KEY,
                wheel_last REAL DEFAULT 0,
                shards INTEGER DEFAULT 0,
                daily_card_key TEXT DEFAULT '',
                updated_at TEXT
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS user_bonuses (
                user_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                until_ts REAL NOT NULL,
                PRIMARY KEY (user_id, kind)
            )
            """
        )

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS funnel_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL DEFAULT 0,
                step TEXT NOT NULL,
                detail TEXT DEFAULT '',
                session_id TEXT DEFAULT '',
                ts TEXT NOT NULL
            )
            """
        )

        conn.execute("CREATE INDEX IF NOT EXISTS idx_users_last_seen ON users(last_seen DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_events_user_ts ON events(user_id, ts DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_events_action ON events(action)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_readings_user ON readings_history(user_id, id DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_subs_expires ON subscriptions(expires_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_funnel_step ON funnel_events(step, ts DESC)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_funnel_user ON funnel_events(user_id, id DESC)")

    prune_events(db_path=db_path)
    prune_funnel_events(db_path=db_path)
    logger.info("📦 База данных SQLite успешно инициализирована (WAL-режим активен)")


_EVENT_INSERTS = 0


def prune_events(keep: int | None = None, db_path: Path | None = None) -> int:
    """Ограничивает размер журнала событий, чтобы диск не раздувался."""
    limit = keep or config.EVENTS_KEEP
    try:
        with get_conn(db_path) as conn:
            cur = conn.execute(
                "DELETE FROM events WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM events) - ?",
                (limit,),
            )
            return cur.rowcount or 0
    except Exception as exc:
        logger.warning("prune_events: %s", exc)
        return 0


_USER_PLACEHOLDERS = {"", "без имени", "гость", "таролог", "путник", "user", "@user"}


def _clean_user_name(raw: str | None) -> str:
    val = (raw or "").strip()
    if val.lower() in _USER_PLACEHOLDERS:
        return ""
    return val[:64]


def upsert_user(
    user_id: int,
    username: str = "",
    first_name: str = "",
    db_path: Path | None = None,
    last_name: str = "",
) -> None:
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return
    if uid <= 0:
        return

    now_iso = datetime.now(config.MSK_TZ).isoformat()
    clean_username = (username or "").lstrip("@").strip()[:64]
    if clean_username.lower() in {"user", "tarot_user", "guest"}:
        clean_username = ""
    clean_first = _clean_user_name(first_name)
    clean_last = _clean_user_name(last_name)

    with get_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO users (user_id, username, first_name, last_name, first_seen, last_seen, total_events)
            VALUES (?, ?, ?, ?, ?, ?, 1)
            ON CONFLICT(user_id) DO UPDATE SET
                username = CASE WHEN excluded.username != '' THEN excluded.username ELSE users.username END,
                first_name = CASE
                    WHEN excluded.first_name != '' AND LOWER(excluded.first_name) NOT IN ('без имени', 'гость', 'таролог', 'путник', 'user', '@user')
                    THEN excluded.first_name
                    WHEN LOWER(COALESCE(users.first_name, '')) IN ('без имени', 'гость', 'таролог', 'путник', 'user', '@user')
                    THEN ''
                    ELSE users.first_name
                END,
                last_name = CASE
                    WHEN excluded.last_name != ''
                    THEN excluded.last_name
                    ELSE COALESCE(users.last_name, '')
                END,
                last_seen = excluded.last_seen,
                total_events = users.total_events + 1
            """,
            (uid, clean_username, clean_first, clean_last, now_iso, now_iso),
        )


def get_user_identity(user_id: int, db_path: Path | None = None) -> dict[str, str | int]:
    """Возвращает реальные сохранённые данные профиля Telegram (без заглушек)."""
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return {"id": 0, "username": "", "first_name": "", "last_name": ""}
    if uid <= 0:
        return {"id": 0, "username": "", "first_name": "", "last_name": ""}
    try:
        with get_conn(db_path) as conn:
            row = conn.execute(
                "SELECT username, first_name, COALESCE(last_name, '') AS last_name FROM users WHERE user_id = ?",
                (uid,),
            ).fetchone()
        if not row:
            return {"id": uid, "username": "", "first_name": "", "last_name": ""}
        uname = (str(row["username"] or "").lstrip("@").strip())
        if uname.lower() in {"user", "tarot_user", "guest"}:
            uname = ""
        fname = _clean_user_name(row["first_name"])
        lname = _clean_user_name(row["last_name"])
        return {"id": uid, "username": uname[:64], "first_name": fname[:64], "last_name": lname[:64]}
    except Exception:
        return {"id": uid, "username": "", "first_name": "", "last_name": ""}


def log_user_event(
    user_id: int,
    username: str,
    first_name: str,
    action: str,
    detail: str = "",
    db_path: Path | None = None,
) -> None:
    try:
        uid = int(user_id or 0)
    except (TypeError, ValueError):
        uid = 0
    now_iso = datetime.now(config.MSK_TZ).isoformat()
    clean_username = (username or "").lstrip("@")
    clean_first_name = first_name or ""
    with get_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO events (ts, user_id, username, first_name, action, detail)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (now_iso, uid, clean_username, clean_first_name, str(action)[:80], str(detail or "")[:200]),
        )
    if uid > 0:
        upsert_user(uid, clean_username, clean_first_name, db_path)
    global _EVENT_INSERTS
    _EVENT_INSERTS += 1
    if _EVENT_INSERTS % 300 == 0:
        prune_events(db_path=db_path)


def is_user_banned(user_id: int, db_path: Path | None = None) -> bool:
    if user_id in config.ADMIN_IDS or user_id == config.OWNER_TELEGRAM_ID:
        return False
    with get_conn(db_path) as conn:
        row = conn.execute("SELECT is_banned FROM users WHERE user_id = ?", (user_id,)).fetchone()
        return bool(row["is_banned"]) if row else False


def set_user_ban_status(
    user_id: int,
    banned: bool,
    note: str = "",
    db_path: Path | None = None,
) -> None:
    with get_conn(db_path) as conn:
        conn.execute(
            """
            UPDATE users
            SET is_banned = ?,
                notes = CASE WHEN ? != '' THEN ? ELSE notes END
            WHERE user_id = ?
            """,
            (1 if banned else 0, note, note, user_id),
        )


def check_cooldown(
    user_id: int,
    kind: str,
    db_path: Path | None = None,
) -> int:
    """Возвращает оставшиеся секунды перерыва (0, если можно гадать). Для владельца всегда 0."""
    if user_id == config.OWNER_TELEGRAM_ID:
        return 0
    limit = config.COOLDOWNS_SEC.get(kind, 0)
    if not limit:
        return 0
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT last_ts FROM cooldowns WHERE user_id = ? AND kind = ?",
            (user_id, kind),
        ).fetchone()
    if not row:
        return 0
    rem = int(limit - (time.time() - float(row["last_ts"])))
    return max(0, rem)


def mark_cooldown(
    user_id: int,
    kind: str,
    db_path: Path | None = None,
) -> None:
    now = time.time()
    with get_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO cooldowns (user_id, kind, last_ts)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id, kind) DO UPDATE SET last_ts = excluded.last_ts
            """,
            (user_id, kind, now),
        )


def claim_cooldown(
    user_id: int,
    kind: str,
    db_path: Path | None = None,
) -> int:
    """
    Атомарно «занимает» окно действия (защита от race condition: два одновременных запроса
    не могут оба пройти). Возвращает 0, если действие разрешено, иначе оставшиеся секунды.
    """
    if user_id == config.OWNER_TELEGRAM_ID:
        return 0
    limit = config.COOLDOWNS_SEC.get(kind, 0)
    if not limit:
        return 0
    now = time.time()
    with get_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT last_ts FROM cooldowns WHERE user_id = ? AND kind = ?",
            (user_id, kind),
        ).fetchone()
        if row:
            rem = int(limit - (now - float(row["last_ts"])))
            if rem > 0:
                return rem
        conn.execute(
            """
            INSERT INTO cooldowns (user_id, kind, last_ts)
            VALUES (?, ?, ?)
            ON CONFLICT(user_id, kind) DO UPDATE SET last_ts = excluded.last_ts
            """,
            (user_id, kind, now),
        )
    return 0


def get_all_cooldowns_ms(
    user_id: int,
    db_path: Path | None = None,
) -> dict[str, int]:
    if user_id == config.OWNER_TELEGRAM_ID:
        return {"spread": 0, "oracle": 0, "friend": 0}
    now = time.time()
    result = {}
    with get_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT kind, last_ts FROM cooldowns WHERE user_id = ?",
            (user_id,),
        ).fetchall()
    last_map = {r["kind"]: float(r["last_ts"]) for r in rows}
    for kind, limit_sec in config.COOLDOWNS_SEC.items():
        last = last_map.get(kind, 0.0)
        rem_sec = max(0.0, limit_sec - (now - last)) if last > 0 else 0.0
        result[kind] = int(rem_sec * 1000)
    return result


def get_daily_card(
    user_id: int,
    period_key: str,
    db_path: Path | None = None,
) -> dict | None:
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT card_id, reversed, created_at FROM daily_cards WHERE user_id = ? AND period_key = ?",
            (user_id, period_key),
        ).fetchone()
    if not row:
        return None
    return {
        "card_id": row["card_id"],
        "reversed": bool(row["reversed"]),
        "created_at": row["created_at"],
    }


def save_daily_card(
    user_id: int,
    period_key: str,
    card_id: str,
    reversed: bool,
    db_path: Path | None = None,
) -> None:
    now_iso = datetime.now(config.MSK_TZ).isoformat()
    with get_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO daily_cards (user_id, period_key, card_id, reversed, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, period_key) DO NOTHING
            """,
            (user_id, period_key, card_id, 1 if reversed else 0, now_iso),
        )


def save_reading(
    user_id: int,
    spread_key: str,
    spread_name: str,
    cards: list[dict],
    synthesis: dict | str = "",
    question: str = "",
    friend_name: str | None = None,
    source: str = "webapp",
    db_path: Path | None = None,
) -> int:
    now_iso = datetime.now(config.MSK_TZ).strftime("%d.%m.%Y %H:%M")
    cards_json = json.dumps(cards, ensure_ascii=False)
    synth_json = json.dumps(synthesis, ensure_ascii=False) if isinstance(synthesis, dict) else str(synthesis)

    with get_conn(db_path) as conn:
        cur = conn.execute(
            """
            INSERT INTO readings_history (
                user_id, spread_key, spread_name, friend_name, question,
                cards_json, synthesis_json, source, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                user_id,
                spread_key,
                spread_name,
                friend_name,
                question or "",
                cards_json,
                synth_json,
                source,
                now_iso,
            ),
        )
        _prune_user_readings(conn, user_id)
        return int(cur.lastrowid or 0)


def _prune_user_readings(conn, user_id: int) -> None:
    conn.execute(
        """
        DELETE FROM readings_history
        WHERE user_id = ? AND COALESCE(is_favorite, 0) = 0 AND id NOT IN (
            SELECT id FROM readings_history WHERE user_id = ? ORDER BY id DESC LIMIT ?
        )
        """,
        (user_id, user_id, config.READINGS_KEEP_PER_USER),
    )


def count_user_history(user_id: int, db_path: Path | None = None) -> int:
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT COUNT(*) FROM readings_history WHERE user_id = ?",
            (user_id,),
        ).fetchone()
    return int(row[0]) if row else 0


def _decode_reading_row(r) -> dict:
    try:
        cards = json.loads(r["cards_json"])
    except (json.JSONDecodeError, TypeError):
        cards = []
    raw_synth = r["synthesis_json"] or ""
    synthesis = None
    if isinstance(raw_synth, str) and raw_synth.strip().startswith("{"):
        try:
            synthesis = json.loads(raw_synth)
        except (json.JSONDecodeError, TypeError):
            synthesis = None
    try:
        followups = json.loads(r["followups_json"] or "[]")
        if not isinstance(followups, list):
            followups = []
    except (json.JSONDecodeError, TypeError):
        followups = []
    return {
        "id": r["id"],
        "spreadKey": r["spread_key"],
        "spreadName": r["spread_name"],
        "friendName": r["friend_name"],
        "question": r["question"] or "",
        "cards": cards,
        "synthesis": synthesis,
        "source": r["source"],
        "outcome": r["outcome"] or "",
        "note": r["note"] or "",
        "isFavorite": bool(r["is_favorite"]),
        "followups": followups,
        "time": r["created_at"],
    }


def get_user_history(
    user_id: int,
    limit: int = config.HISTORY_LIMIT,
    db_path: Path | None = None,
    offset: int = 0,
    favorites_only: bool = False,
) -> list[dict]:
    where_extra = " AND COALESCE(is_favorite, 0) = 1" if favorites_only else ""
    with get_conn(db_path) as conn:
        rows = conn.execute(
            f"""
            SELECT id, spread_key, spread_name, friend_name, question, cards_json, synthesis_json,
                   source, COALESCE(outcome, '') AS outcome, COALESCE(note, '') AS note,
                   COALESCE(is_favorite, 0) AS is_favorite,
                   COALESCE(followups_json, '[]') AS followups_json,
                   created_at
            FROM readings_history
            WHERE user_id = ?{where_extra}
            ORDER BY id DESC
            LIMIT ? OFFSET ?
            """,
            (user_id, limit, max(0, int(offset))),
        ).fetchall()
    return [_decode_reading_row(r) for r in rows]


_ALLOWED_OUTCOMES = {"", "hit", "in_progress", "partial", "miss"}


def update_reading_note(
    user_id: int,
    reading_id: int,
    outcome: str | None = None,
    note: str | None = None,
    is_favorite: bool | None = None,
    db_path: Path | None = None,
) -> bool:
    """Обновляет статус результата, заметку и/или флаг избранного для расклада пользователя."""
    sets = []
    params: list = []
    if outcome is not None:
        norm = "in_progress" if outcome == "partial" else outcome
        sets.append("outcome = ?")
        params.append(norm if norm in _ALLOWED_OUTCOMES else "")
    if note is not None:
        sets.append("note = ?")
        params.append(str(note).strip()[:500])
    if is_favorite is not None:
        sets.append("is_favorite = ?")
        params.append(1 if is_favorite else 0)
    if not sets:
        return False
    params.extend([int(reading_id), int(user_id)])
    with get_conn(db_path) as conn:
        cur = conn.execute(
            f"UPDATE readings_history SET {', '.join(sets)} WHERE id = ? AND user_id = ?",
            tuple(params),
        )
        return cur.rowcount > 0


def append_reading_followup(
    user_id: int,
    reading_id: int,
    question: str,
    answer: str,
    max_followups: int = config.PRO_FOLLOWUP_LIMIT,
    db_path: Path | None = None,
) -> tuple[bool, list[dict], str]:
    """Атомарно добавляет уточняющий вопрос PRO-чата к раскладу (строго до max_followups на расклад)."""
    now_iso = datetime.now(config.MSK_TZ).strftime("%d.%m %H:%M")
    with get_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT COALESCE(followups_json, '[]') AS fj FROM readings_history WHERE id = ? AND user_id = ?",
            (int(reading_id), int(user_id)),
        ).fetchone()
        if not row:
            return False, [], "not_found"
        try:
            items = json.loads(row["fj"] or "[]")
            if not isinstance(items, list):
                items = []
        except (json.JSONDecodeError, TypeError):
            items = []
        if len(items) >= max_followups:
            return False, items, "limit_reached"
        items.append({"q": question[:240], "a": answer[:800], "ts": now_iso})
        conn.execute(
            "UPDATE readings_history SET followups_json = ? WHERE id = ? AND user_id = ?",
            (json.dumps(items, ensure_ascii=False), int(reading_id), int(user_id)),
        )
    return True, items, "ok"


def get_reading_by_id(user_id: int, reading_id: int, db_path: Path | None = None) -> dict | None:
    with get_conn(db_path) as conn:
        row = conn.execute(
            """
            SELECT id, spread_key, spread_name, friend_name, question, cards_json, synthesis_json,
                   source, COALESCE(outcome, '') AS outcome, COALESCE(note, '') AS note,
                   COALESCE(is_favorite, 0) AS is_favorite,
                   COALESCE(followups_json, '[]') AS followups_json,
                   created_at
            FROM readings_history WHERE id = ? AND user_id = ?
            """,
            (int(reading_id), int(user_id)),
        ).fetchone()
    return _decode_reading_row(row) if row else None


def claim_daily_spread_quota(
    user_id: int,
    limit: int = config.FREE_DAILY_SPREADS_LIMIT,
    db_path: Path | None = None,
) -> tuple[bool, int]:
    """
    Атомарно резервирует 1 бесплатный дневной расклад по МСК.
    Возвращает (разрешено, текущее_использовано_сегодня).
    """
    if not user_id or user_id == config.OWNER_TELEGRAM_ID:
        return True, 0
    day_key = datetime.now(config.MSK_TZ).strftime("%Y-%m-%d")
    with get_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT count FROM daily_spread_quota WHERE user_id = ? AND day_key = ?",
            (user_id, day_key),
        ).fetchone()
        cur_count = int(row["count"]) if row else 0
        if cur_count >= limit:
            return False, cur_count
        conn.execute(
            """
            INSERT INTO daily_spread_quota (user_id, day_key, count)
            VALUES (?, ?, 1)
            ON CONFLICT(user_id, day_key) DO UPDATE SET count = count + 1
            """,
            (user_id, day_key),
        )
        return True, cur_count + 1


def get_daily_spread_usage(
    user_id: int,
    limit: int = config.FREE_DAILY_SPREADS_LIMIT,
    db_path: Path | None = None,
) -> dict:
    if not user_id:
        return {"used": 0, "limit": limit, "remaining": limit}
    day_key = datetime.now(config.MSK_TZ).strftime("%Y-%m-%d")
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT count FROM daily_spread_quota WHERE user_id = ? AND day_key = ?",
            (user_id, day_key),
        ).fetchone()
    used = int(row["count"]) if row else 0
    return {"used": used, "limit": limit, "remaining": max(0, limit - used)}


def claim_daily_matrix_quota(
    user_id: int,
    limit: int = config.FREE_DAILY_MATRIX_LIMIT,
    db_path: Path | None = None,
) -> tuple[bool, int]:
    """Атомарно резервирует 1 бесплатный расчёт Матрицы Судьбы в день по МСК."""
    if not user_id or user_id == config.OWNER_TELEGRAM_ID:
        return True, 0
    day_key = datetime.now(config.MSK_TZ).strftime("%Y-%m-%d")
    with get_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT count FROM daily_matrix_quota WHERE user_id = ? AND day_key = ?",
            (user_id, day_key),
        ).fetchone()
        cur_count = int(row["count"]) if row else 0
        if cur_count >= limit:
            return False, cur_count
        conn.execute(
            """
            INSERT INTO daily_matrix_quota (user_id, day_key, count)
            VALUES (?, ?, 1)
            ON CONFLICT(user_id, day_key) DO UPDATE SET count = count + 1
            """,
            (user_id, day_key),
        )
        return True, cur_count + 1


def get_daily_matrix_usage(
    user_id: int,
    limit: int = config.FREE_DAILY_MATRIX_LIMIT,
    db_path: Path | None = None,
) -> dict:
    if not user_id:
        return {"used": 0, "limit": limit, "remaining": limit}
    day_key = datetime.now(config.MSK_TZ).strftime("%Y-%m-%d")
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT count FROM daily_matrix_quota WHERE user_id = ? AND day_key = ?",
            (user_id, day_key),
        ).fetchone()
    used = int(row["count"]) if row else 0
    return {"used": used, "limit": limit, "remaining": max(0, limit - used)}


def get_user_practice_stats(user_id: int, db_path: Path | None = None) -> dict:
    if not user_id:
        return {"total": 0, "favorites": 0, "hit": 0, "in_progress": 0, "miss": 0, "accuracyPct": None}
    with get_conn(db_path) as conn:
        rows = conn.execute(
            "SELECT COALESCE(outcome, '') AS o, COALESCE(is_favorite, 0) AS fav FROM readings_history WHERE user_id = ?",
            (user_id,),
        ).fetchall()
    total = len(rows)
    favs = sum(1 for r in rows if r["fav"])
    hit = sum(1 for r in rows if r["o"] == "hit")
    in_prog = sum(1 for r in rows if r["o"] in ("in_progress", "partial"))
    miss = sum(1 for r in rows if r["o"] == "miss")
    resolved = hit + miss
    acc = int(round((hit / resolved) * 100)) if resolved > 0 else None
    return {
        "total": total,
        "favorites": favs,
        "hit": hit,
        "in_progress": in_prog,
        "miss": miss,
        "accuracyPct": acc,
    }


def clear_user_history(user_id: int, db_path: Path | None = None) -> int:
    with get_conn(db_path) as conn:
        cur = conn.execute("DELETE FROM readings_history WHERE user_id = ?", (user_id,))
        return cur.rowcount


def get_wheel_and_shards(user_id: int, db_path: Path | None = None) -> dict:
    with get_conn(db_path) as conn:
        row = conn.execute(
            "SELECT shards, wheel_last_spin FROM users WHERE user_id = ?",
            (user_id,),
        ).fetchone()
    if not row:
        return {"shards": 0, "wheel_cooldown_ms": 0}
    last_spin = float(row["wheel_last_spin"] or 0.0)
    rem_ms = int((config.WHEEL_COOLDOWN_SEC - (time.time() - last_spin)) * 1000) if last_spin > 0 else 0
    return {
        "shards": int(row["shards"] or 0),
        "wheel_cooldown_ms": max(0, rem_ms),
    }


def record_wheel_spin(
    user_id: int,
    shards_delta: int = 0,
    db_path: Path | None = None,
) -> dict:
    now = time.time()
    with get_conn(db_path) as conn:
        conn.execute(
            """
            UPDATE users
            SET wheel_last_spin = ?,
                shards = MAX(0, COALESCE(shards, 0) + ?)
            WHERE user_id = ?
            """,
            (now, shards_delta, user_id),
        )
        row = conn.execute("SELECT shards FROM users WHERE user_id = ?", (user_id,)).fetchone()
    return {
        "shards": int(row["shards"]) if row else 0,
        "wheel_cooldown_ms": config.WHEEL_COOLDOWN_SEC * 1000,
    }


def try_wheel_spin(
    user_id: int,
    shards_delta: int = 0,
    db_path: Path | None = None,
) -> tuple[bool, dict]:
    """
    Атомарно: проверяет кулдаун и начисляет осколки в одной транзакции.
    Две параллельные команды «Вращать» не могут начислить приз дважды.
    Возвращает (принято, {shards, wheel_cooldown_ms}).
    """
    now = time.time()
    cooldown = config.WHEEL_COOLDOWN_SEC
    is_owner = user_id == config.OWNER_TELEGRAM_ID
    with get_conn(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT shards, wheel_last_spin FROM users WHERE user_id = ?",
            (user_id,),
        ).fetchone()
        if not row:
            conn.execute(
                "INSERT INTO users (user_id, first_seen, last_seen, shards, wheel_last_spin) VALUES (?, ?, ?, 0, 0)",
                (user_id, datetime.now(config.MSK_TZ).isoformat(), datetime.now(config.MSK_TZ).isoformat()),
            )
            cur_shards, last_spin = 0, 0.0
        else:
            cur_shards = int(row["shards"] or 0)
            last_spin = float(row["wheel_last_spin"] or 0.0)

        if not is_owner and last_spin > 0 and (now - last_spin) < cooldown:
            rem_ms = int((cooldown - (now - last_spin)) * 1000)
            return False, {"shards": cur_shards, "wheel_cooldown_ms": max(0, rem_ms)}

        new_shards = max(0, cur_shards + int(shards_delta))
        conn.execute(
            "UPDATE users SET wheel_last_spin = ?, shards = ? WHERE user_id = ?",
            (now, new_shards, user_id),
        )
    return True, {"shards": new_shards, "wheel_cooldown_ms": 0 if is_owner else cooldown * 1000}


def grant_bonus(user_id: int, kind: str, duration_sec: int, db_path: Path | None = None) -> float:
    """Выдаёт временный бонус (Хранится на сервере — нельзя продлить правкой localStorage)."""
    until = time.time() + duration_sec
    with get_conn(db_path) as conn:
        conn.execute(
            """
            INSERT INTO user_bonuses (user_id, kind, until_ts) VALUES (?, ?, ?)
            ON CONFLICT(user_id, kind) DO UPDATE SET until_ts = excluded.until_ts
            """,
            (user_id, kind, until),
        )
    return until


def get_active_bonuses(user_id: int, db_path: Path | None = None) -> dict[str, int]:
    """Активные бонусы {kind: until_ms}. Заодно очищает истекшие записи."""
    now = time.time()
    with get_conn(db_path) as conn:
        conn.execute("DELETE FROM user_bonuses WHERE until_ts <= ?", (now,))
        rows = conn.execute(
            "SELECT kind, until_ts FROM user_bonuses WHERE user_id = ? AND until_ts > ?",
            (user_id, now),
        ).fetchall()
    return {r["kind"]: int(float(r["until_ts"]) * 1000) for r in rows}


def spend_shards_for_pro(
    user_id: int,
    cost: int = config.SHARDS_FOR_PRO,
    db_path: Path | None = None,
) -> bool:
    """Атомарно списывает осколки, если их достаточно."""
    with get_conn(db_path) as conn:
        cur = conn.execute(
            "UPDATE users SET shards = shards - ? WHERE user_id = ? AND COALESCE(shards, 0) >= ?",
            (cost, user_id, cost),
        )
        return cur.rowcount > 0


def get_referral_leaderboard(limit: int = 10, db_path: Path | None = None) -> list[dict]:
    # Считаем по таблице referrals только квалифицированных (activated) друзей
    with get_conn(db_path) as conn:
        ref_cols = {r["name"] for r in conn.execute("PRAGMA table_info(referrals)").fetchall()}
        where_clause = "WHERE COALESCE(r.status, 'activated') = 'activated'" if "status" in ref_cols else ""
        rows = conn.execute(
            f"""
            SELECT r.referrer_id AS user_id,
                   COALESCE(u.username, '') AS username,
                   COALESCE(u.first_name, '') AS first_name,
                   COUNT(*) AS ref_cnt
            FROM referrals r
            LEFT JOIN users u ON u.user_id = r.referrer_id
            {where_clause}
            GROUP BY r.referrer_id
            ORDER BY ref_cnt DESC, r.referrer_id ASC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()

    if not rows:
        return []

    badges = ["Мастер Рун", "Хранитель", "Звёздный Путник", "Искатель", "Адепт"]
    res = []
    for idx, r in enumerate(rows):
        name = r["first_name"] or "Таролог"
        uname = f"@{r['username']}" if r["username"] else f"id{r['user_id']}"
        badge = badges[idx] if idx < len(badges) else "Искатель"
        cnt = int(r["ref_cnt"])
        pro_days = min(config.REFERRAL_PRO_MAX_DAYS, cnt * config.REFERRAL_PRO_DAYS)
        res.append({
            "name": name,
            "user": uname,
            "count": cnt,
            "days": f"+{pro_days}" + (" + 🎁" if cnt > config.REFERRAL_PRO_MAX_FRIENDS else ""),
            "badge": badge,
        })
    return res


def get_users_page_data(
    page: int = 0,
    per_page: int = 6,
    db_path: Path | None = None,
) -> tuple[list[dict], int, int]:
    now_iso = datetime.now(config.MSK_TZ).isoformat()
    try:
        with get_conn(db_path) as conn:
            total = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
            total_pages = max(1, (total + per_page - 1) // per_page)
            page = max(0, min(page, total_pages - 1))
            offset = page * per_page
            rows = conn.execute(
                """
                SELECT
                    u.user_id,
                    u.username,
                    u.first_name,
                    u.last_seen,
                    u.total_events,
                    u.is_banned,
                    s.expires_at AS sub_expires
                FROM users u
                LEFT JOIN subscriptions s
                    ON s.user_id = u.user_id AND s.expires_at > ?
                ORDER BY u.last_seen DESC
                LIMIT ? OFFSET ?
                """,
                (now_iso, per_page, offset),
            ).fetchall()
        users = []
        for r in rows:
            sub_exp = r["sub_expires"]
            pro_expires = None
            if sub_exp:
                try:
                    pro_expires = datetime.fromisoformat(sub_exp).strftime("%d.%m.%Y %H:%M МСК")
                except ValueError:
                    pass
            users.append({
                "user_id": r["user_id"],
                "username": r["username"] or "",
                "first_name": r["first_name"] or "Без имени",
                "last_seen": r["last_seen"] or "—",
                "total_events": r["total_events"] or 0,
                "is_banned": bool(r["is_banned"]),
                "is_pro": (r["user_id"] == config.OWNER_TELEGRAM_ID) or (pro_expires is not None),
                "pro_expires": "Навсегда (Владелец)" if r["user_id"] == config.OWNER_TELEGRAM_ID else pro_expires,
            })
        return users, page, total_pages
    except Exception as exc:
        logger.warning("Ошибка get_users_page_data: %s", exc)
        return [], 0, 1


# ─── АНАЛИТИКА ВОРОНКИ ОТВАЛОВ (FUNNEL) ───────────────────────────────────

_FUNNEL_INSERTS = 0


def prune_funnel_events(keep: int | None = None, db_path: Path | None = None) -> int:
    limit = keep or (config.EVENTS_KEEP * 3)
    try:
        with get_conn(db_path) as conn:
            cur = conn.execute(
                "DELETE FROM funnel_events WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM funnel_events) - ?",
                (limit,),
            )
            return cur.rowcount or 0
    except Exception as exc:
        logger.warning("prune_funnel_events: %s", exc)
        return 0


def log_funnel_step(
    user_id: int,
    step: str,
    detail: str = "",
    session_id: str = "",
    username: str = "",
    first_name: str = "",
    dedupe_sec: int = 0,
    db_path: Path | None = None,
) -> bool:
    """Фиксирует шаг пользователя в воронке аналитики отвалов с timestamp и user_id."""
    clean_step = str(step or "").strip()[:60]
    if clean_step not in config.FUNNEL_STEPS:
        return False
    clean_detail = str(detail or "").strip()[:160]
    clean_session = str(session_id or "").strip()[:64]
    uid = int(user_id or 0)
    now_dt = datetime.now(config.MSK_TZ)
    now_iso = now_dt.isoformat()

    with get_conn(db_path) as conn:
        if dedupe_sec > 0 and (uid > 0 or clean_session):
            cutoff_iso = (now_dt - timedelta(seconds=dedupe_sec)).isoformat()
            prev = conn.execute(
                """
                SELECT id FROM funnel_events
                WHERE user_id = ? AND step = ? AND detail = ? AND session_id = ? AND ts >= ?
                ORDER BY id DESC LIMIT 1
                """,
                (uid, clean_step, clean_detail, clean_session, cutoff_iso),
            ).fetchone()
            if prev:
                return False
        conn.execute(
            """
            INSERT INTO funnel_events (user_id, step, detail, session_id, ts)
            VALUES (?, ?, ?, ?, ?)
            """,
            (uid, clean_step, clean_detail, clean_session, now_iso),
        )

    if uid > 0 and (username or first_name):
        upsert_user(uid, username, first_name, db_path)

    global _FUNNEL_INSERTS
    _FUNNEL_INSERTS += 1
    if _FUNNEL_INSERTS % 400 == 0:
        prune_funnel_events(db_path=db_path)
    return True


def get_funnel_analytics(days: int = 30, db_path: Path | None = None) -> dict:
    """
    Собирает сводку по этапам воронки:
    уникальные пользователи, общее число событий, % от входа, шаг-к-шагу конверсия и точки отвала.
    """
    days = max(1, min(365, int(days or 30)))
    since_iso = (datetime.now(config.MSK_TZ) - timedelta(days=days)).isoformat()
    with get_conn(db_path) as conn:
        rows = conn.execute(
            """
            SELECT id, user_id, step, detail, session_id, ts
            FROM funnel_events
            WHERE ts >= ?
            ORDER BY id ASC
            """,
            (since_iso,),
        ).fetchall()

    step_users: dict[str, set[str]] = {s: set() for s in config.FUNNEL_STEPS}
    step_events: dict[str, int] = {s: 0 for s in config.FUNNEL_STEPS}
    step_details: dict[str, dict[str, int]] = {s: {} for s in config.FUNNEL_STEPS}
    actors: dict[str, dict] = {}
    core_idx_map = {s: idx for idx, s in enumerate(config.FUNNEL_CORE_ORDER)}

    for r in rows:
        uid = int(r["user_id"] or 0)
        sess = str(r["session_id"] or "")
        actor = f"u:{uid}" if uid > 0 else f"s:{sess or r['id']}"
        st = str(r["step"] or "")
        det = str(r["detail"] or "").strip()
        if st not in step_users:
            continue

        step_users[st].add(actor)
        step_events[st] += 1
        if det:
            d_map = step_details[st]
            d_map[det] = d_map.get(det, 0) + 1

        info = actors.setdefault(
            actor,
            {
                "last_step": st,
                "last_detail": det,
                "furthest_core": -1,
                "furthest_step": st,
                "has_paid": False,
                "last_ts": str(r["ts"] or ""),
            },
        )
        info["last_step"] = st
        if det:
            info["last_detail"] = det
        info["last_ts"] = str(r["ts"] or "")
        if st == "payment_initiated":
            info["has_paid"] = True
        c_idx = core_idx_map.get(st, -1)
        if c_idx > info["furthest_core"]:
            info["furthest_core"] = c_idx
            info["furthest_step"] = st

    total_actors = len(actors)
    entry_count = max(len(step_users["app_opened"]), total_actors, 1)

    stages: list[dict] = []
    prev_core_count = entry_count
    for st in config.FUNNEL_STEPS:
        u_cnt = len(step_users[st])
        e_cnt = step_events[st]
        pct_entry = round((u_cnt / entry_count) * 100.0, 1) if total_actors > 0 else 0.0
        pct_prev = None
        if st in core_idx_map:
            if st == "app_opened":
                pct_prev = 100.0 if u_cnt > 0 else 0.0
            else:
                denom = max(prev_core_count, 1)
                pct_prev = round(min(100.0, (u_cnt / denom) * 100.0), 1) if u_cnt > 0 else 0.0
            prev_core_count = max(u_cnt, 0)

        top_det = sorted(step_details[st].items(), key=lambda x: -x[1])[:3]
        stages.append({
            "step": st,
            "label": config.FUNNEL_STEP_LABELS.get(st, st),
            "isCore": st in core_idx_map,
            "users": u_cnt,
            "events": e_cnt,
            "pctFromEntry": pct_entry,
            "pctFromPrev": pct_prev,
            "topDetails": [{"detail": k, "count": v} for k, v in top_det],
        })

    exit_counts: dict[str, int] = {}
    dropped_users = 0
    for info in actors.values():
        if info["has_paid"]:
            continue
        dropped_users += 1
        exit_st = info["furthest_step"] if info["furthest_core"] >= 0 else info["last_step"]
        exit_counts[exit_st] = exit_counts.get(exit_st, 0) + 1

    exit_points = [
        {
            "step": st,
            "label": config.FUNNEL_STEP_LABELS.get(st, st),
            "users": cnt,
            "sharePct": round((cnt / max(total_actors, 1)) * 100.0, 1),
        }
        for st, cnt in sorted(exit_counts.items(), key=lambda x: (-x[1], config.FUNNEL_STEPS.index(x[0]) if x[0] in config.FUNNEL_STEPS else 99))
    ]

    return {
        "days": days,
        "totalActors": total_actors,
        "droppedActors": dropped_users,
        "completedActors": max(0, total_actors - dropped_users),
        "totalEvents": len(rows),
        "stages": stages,
        "exitPoints": exit_points,
    }
