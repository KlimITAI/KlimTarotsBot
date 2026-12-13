"""
Криптографическая проверка Telegram WebApp initData (HMAC-SHA256)
и подписанных токенов запуска из Telegram-бота.

Безопасность:
  • user_id берётся ТОЛЬКО из подписанного initData или подписанного ботом URL-токена.
  • Неподписанные ?uid=... / X-Dev-User-Id отклоняются (кроме явной локальной отладки ALLOW_INSECURE_UID=1,
    где владелец всё равно не признаётся).
"""

import hashlib
import hmac
import json
import logging
import time
from urllib.parse import parse_qsl

import config
import database

logger = logging.getLogger(__name__)


def sign_webapp_token(uid: int, ts: int | None = None, bot_token: str = "") -> tuple[int, str]:
    """Подписывает пару (uid, ts) секретом бота (HMAC-SHA256) для кнопок ReplyKeyboard/Menu."""
    token = (bot_token or config.BOT_TOKEN).encode("utf-8")
    now_ts = int(ts if ts is not None else time.time())
    msg = f"klim_tma_url:{int(uid)}:{now_ts}".encode("utf-8")
    sig = hmac.new(token, msg, hashlib.sha256).hexdigest()[:32]
    return now_ts, sig


def verify_webapp_token(
    uid_str: str,
    ts_str: str,
    sig: str,
    bot_token: str = "",
    max_age_sec: int = 86400 * 14,
) -> int | None:
    """Проверяет подписанный ботом URL-токен (защита для ReplyKeyboard без initData)."""
    if not (uid_str and uid_str.isdigit() and ts_str and ts_str.isdigit() and sig):
        return None
    token = (bot_token or config.BOT_TOKEN).encode("utf-8")
    uid = int(uid_str)
    ts = int(ts_str)
    if uid <= 0:
        return None
    age = time.time() - ts
    if age < -300 or (max_age_sec > 0 and age > max_age_sec):
        return None
    msg = f"klim_tma_url:{uid}:{ts}".encode("utf-8")
    expected = hmac.new(token, msg, hashlib.sha256).hexdigest()[:32]
    if hmac.compare_digest(expected, sig.strip()):
        return uid
    return None


def verify_telegram_init_data(
    init_data: str,
    bot_token: str,
    max_age_sec: int | None = None,
) -> dict | None:
    """
    Проверяет подпись `initData` от Telegram Mini App согласно официальной спецификации.
    """
    if not init_data or not bot_token:
        return None
    if max_age_sec is None:
        max_age_sec = config.INITDATA_MAX_AGE_SEC

    try:
        pairs = dict(parse_qsl(init_data, keep_blank_values=True))
    except ValueError:
        return None

    received_hash = pairs.pop("hash", None)
    if not received_hash:
        return None

    data_check_string = "\n".join(f"{k}={v}" for k, v in sorted(pairs.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    expected_hash = hmac.new(secret_key, data_check_string.encode("utf-8"), hashlib.sha256).hexdigest()

    if not hmac.compare_digest(expected_hash, received_hash):
        return None

    auth_date_raw = pairs.get("auth_date", "")
    if not auth_date_raw.isdigit():
        return None
    age = time.time() - int(auth_date_raw)
    if age < -300 or (max_age_sec > 0 and age > max_age_sec):
        return None

    result: dict = dict(pairs)
    if "user" in pairs:
        try:
            result["user"] = json.loads(pairs["user"])
        except (json.JSONDecodeError, TypeError):
            return None

    return result


def _extract_init_data(request) -> str:
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("tma "):
        return auth_header[4:].strip()
    hdr = request.headers.get("X-Telegram-Init-Data", "").strip()
    if hdr:
        return hdr
    return (request.query.get("initData") or request.query.get("init_data") or "").strip()


def extract_user_from_request(request, bot_token: str = "") -> dict | None:
    """
    Извлекает проверенного пользователя из HTTP-запроса:
      1) HMAC-подписанный Telegram `initData`
      2) Подписанный ботом URL-токен (`uid` + `ts` + `sig` / `X-Bot-Auth: uid.ts.sig`)
      3) Fallback по ?uid только при ALLOW_INSECURE_UID=1 (для отладки; без прав владельца)
    """
    token = bot_token or config.BOT_TOKEN
    init_data = _extract_init_data(request)

    if init_data:
        parsed = verify_telegram_init_data(init_data, token)
        if parsed and isinstance(parsed.get("user"), dict) and str(parsed["user"].get("id", "")).isdigit():
            u = parsed["user"]
            uid = int(u["id"])
            is_owner = (uid == config.OWNER_TELEGRAM_ID)
            ident = database.get_user_identity(uid, config.STATS_DB_PATH)
            tg_fname = str(u.get("first_name") or "").strip()
            tg_lname = str(u.get("last_name") or "").strip()
            tg_uname = str(u.get("username") or "").lstrip("@").strip()
            logger.debug("[AUTH] auth_init uid=%s source=init_data verified=1", uid)
            return {
                "id": uid,
                "username": (tg_uname or ident["username"] or ("im_klim" if is_owner else ""))[:64],
                "first_name": (tg_fname or ident["first_name"] or ("Клим" if is_owner else ""))[:64],
                "last_name": (tg_lname or ident.get("last_name", ""))[:64],
                "is_owner": is_owner,
                "verified": True,
                "auth_source": "init_data",
            }
        # Если initData просрочен или повреждён, всегда пробуем Step 2 (X-Bot-Auth / ts+sig) вместо немедленного отказа
        logger.debug("[AUTH] init_data verify skipped/expired; trying bot_auth fallback")

    # 2) Проверка подписанного ботом токена (поддержка ReplyKeyboard WebApp кнопки и просроченного initData)
    bot_auth = request.headers.get("X-Bot-Auth", "").strip()
    if bot_auth and bot_auth.count(".") == 2:
        b_uid, b_ts, b_sig = bot_auth.split(".", 2)
    else:
        b_uid = request.query.get("uid", "").strip()
        b_ts = request.query.get("ts", "").strip()
        b_sig = request.query.get("sig", "").strip()

    if b_uid and b_ts and b_sig:
        verified_uid = verify_webapp_token(b_uid, b_ts, b_sig, token)
        if verified_uid:
            is_owner = (verified_uid == config.OWNER_TELEGRAM_ID)
            ident = database.get_user_identity(verified_uid, config.STATS_DB_PATH)
            logger.debug("[AUTH] auth_init uid=%s source=bot_auth verified=1", verified_uid)
            return {
                "id": verified_uid,
                "username": (ident["username"] or ("im_klim" if is_owner else ""))[:64],
                "first_name": (ident["first_name"] or ("Клим" if is_owner else ""))[:64],
                "last_name": str(ident.get("last_name") or "")[:64],
                "is_owner": is_owner,
                "verified": True,
                "auth_source": "bot_auth",
            }

    # 3) Только для локальной отладки (ALLOW_INSECURE_UID=1)
    if config.ALLOW_INSECURE_UID:
        uid_str = request.query.get("uid", "").strip() or request.headers.get("X-Dev-User-Id", "").strip()
        if uid_str.isdigit() and int(uid_str) > 0:
            return {
                "id": int(uid_str),
                "username": "",
                "first_name": "",
                "last_name": "",
                "is_owner": False,
                "verified": False,
                "auth_source": "dev_uid",
            }

    return None
