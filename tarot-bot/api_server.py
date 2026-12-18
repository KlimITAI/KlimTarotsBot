"""
Асинхронный HTTP + REST API сервер KLIM TAROT на базе aiohttp.web.
Работает в одном event loop с Telegram-ботом:
  • /health, / — проверка состояния для Render
  • /api/sync_state — обратная совместимость для CloudSync
  • /api/bootstrap — полная инициализация Mini App
  • /api/draw/daily, /api/draw/spread, /api/draw/oracle — серверный движок Таро
  • /api/wheel/spin, /api/shards/forge — Колесо Фортуны и осколки
  • /api/history — история раскладов
"""

import asyncio
import hmac
import json
import logging
import time
from collections import defaultdict, deque
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote

from aiohttp import web

import auth
import config
import database
import matrix_engine
import payments
import tarot_engine

logger = logging.getLogger(__name__)

# Ссылка на запущенное приложение Telegram-бота (для webhook-режима и /health)
_BOT_APP = None
_BOT_WEBHOOK_SECRET = ""
_BOT_RUNTIME_MODE = "polling"
_BOOT_STARTED_AT = time.monotonic()


def set_bot_application(bot_app, webhook_secret: str = "", mode: str = "polling") -> None:
    """Регистрирует активное приложение Telegram-бота для webhook-обработки и мониторинга /health."""
    global _BOT_APP, _BOT_WEBHOOK_SECRET, _BOT_RUNTIME_MODE
    _BOT_APP = bot_app
    _BOT_WEBHOOK_SECRET = str(webhook_secret or "").strip()
    _BOT_RUNTIME_MODE = str(mode or "polling").strip()


# Скользящий rate-limiter: IP/UID -> deque[timestamp]
_RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)
RATE_LIMIT_MAX = 120
RATE_LIMIT_WINDOW_SEC = 60.0
_LAST_RATE_GC = 0.0


def _is_rate_limited(key: str) -> bool:
    global _LAST_RATE_GC
    now = time.monotonic()
    if (now - _LAST_RATE_GC) > RATE_LIMIT_WINDOW_SEC or len(_RATE_BUCKETS) > 1500:
        _LAST_RATE_GC = now
        stale = [
            k for k, dq in _RATE_BUCKETS.items()
            if not dq or (now - dq[-1]) > RATE_LIMIT_WINDOW_SEC
        ]
        for k in stale:
            _RATE_BUCKETS.pop(k, None)

    bucket = _RATE_BUCKETS[key]
    while bucket and (now - bucket[0]) > RATE_LIMIT_WINDOW_SEC:
        bucket.popleft()
    if len(bucket) >= RATE_LIMIT_MAX:
        return True
    bucket.append(now)
    return False


def _cors_headers(request: web.Request) -> dict[str, str]:
    origin = request.headers.get("Origin", "*")
    headers = {
        "Access-Control-Allow-Origin": origin if origin else "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Init-Data, X-Bot-Auth, X-Dev-User-Id, X-Client-Hint, Accept",
        "Access-Control-Max-Age": "86400",
    }
    if origin:
        headers["Access-Control-Allow-Credentials"] = "true"
    return headers


@web.middleware
async def security_and_cors_middleware(request: web.Request, handler):
    if request.method == "OPTIONS":
        return web.Response(status=200, headers=_cors_headers(request))

    if request.path not in ("/health", "/", "/telegram/webhook", "/telegram/webhook/", "/api/payments/yookassa/webhook"):
        client_ip = request.headers.get("X-Forwarded-For", request.remote or "unknown").split(",")[0].strip()
        if _is_rate_limited(client_ip):
            return web.json_response(
                {"status": "error", "code": "rate_limited", "message": "Слишком много запросов. Подождите минуту."},
                status=429,
                headers=_cors_headers(request),
            )

    try:
        response = await handler(request)
    except web.HTTPException as exc:
        for k, v in _cors_headers(request).items():
            exc.headers[k] = v
        raise exc
    except Exception as exc:
        logger.exception("Ошибка в обработчике %s: %s", request.path, exc)
        return web.json_response(
            {"status": "error", "code": "server_error", "message": str(exc)},
            status=500,
            headers=_cors_headers(request),
        )

    for k, v in _cors_headers(request).items():
        response.headers[k] = v
    return response


async def _authenticate(request: web.Request, allow_guest: bool = True) -> dict:
    """Извлекает пользователя с поддержкой HMAC initData, UID fallback и безопасного гостевого режима."""
    user = auth.extract_user_from_request(request)
    if user:
        uid = int(user["id"])
        if database.is_user_banned(uid):
            raise web.HTTPForbidden(reason="user_banned")
        database.upsert_user(
            uid,
            user.get("username", ""),
            user.get("first_name", ""),
            last_name=user.get("last_name", ""),
        )
        return user

    if allow_guest:
        return {
            "id": 0,
            "username": "",
            "first_name": "Гость",
            "is_owner": False,
            "verified": False,
        }

    raise web.HTTPUnauthorized(reason="auth_required")


def _user_pro_details(uid: int) -> tuple[bool, str | None, int, int, bool, str]:
    """Возвращает (is_pro, expires_at_str, remaining_days, expires_at_ms, is_forever, plan_id)."""
    if int(uid or 0) == config.OWNER_TELEGRAM_ID:
        return True, "Вечный доступ (Владелец)", 9999, 0, True, "owner"
    if not uid:
        return False, None, 0, 0, False, ""

    sub = payments.get_subscription(int(uid), config.STATS_DB_PATH)
    if not sub:
        return False, None, 0, 0, False, ""

    exp_ms = int(sub.get("expires_ms") or 0)
    is_forever = bool(sub.get("is_forever"))
    return True, str(sub["expires_str"]), int(sub["days_left"]), exp_ms, is_forever, str(sub.get("plan_id") or "")


def _user_pro_status(uid: int) -> tuple[bool, str | None, int]:
    """Возвращает (is_pro, expires_at_str, remaining_days). Для владельца — всегда активен."""
    is_pro, exp_str, days_left, _, _, _ = _user_pro_details(uid)
    return is_pro, exp_str, days_left


# ─── ХЕНДЛЕРЫ ─────────────────────────────────────────────

_LAST_OPEN_LOG: dict[int, float] = {}
_GUEST_MATRIX_LOG: dict[tuple[str, str], int] = {}


def _guest_matrix_info(request: web.Request) -> tuple[tuple[str, str], dict]:
    day_key = datetime.now(config.MSK_TZ).strftime("%Y-%m-%d")
    fwd = request.headers.get("X-Forwarded-For", "").split(",")[0].strip()
    ip = fwd or (request.remote or "guest")
    if len(_GUEST_MATRIX_LOG) > 4000:
        for k in [k for k in list(_GUEST_MATRIX_LOG) if k[1] != day_key]:
            _GUEST_MATRIX_LOG.pop(k, None)
    gkey = (ip, day_key)
    used = int(_GUEST_MATRIX_LOG.get(gkey, 0))
    limit = config.FREE_DAILY_MATRIX_LIMIT
    return gkey, {"used": used, "limit": limit, "remaining": max(0, limit - used)}


async def handle_health(request: web.Request) -> web.Response:
    bot_ready = bool(_BOT_APP and getattr(_BOT_APP, "running", False))
    return web.json_response({
        "status": "ok",
        "service": "klim-tarot",
        "time": datetime.now(config.MSK_TZ).isoformat(),
        "version": config.APP_VERSION,
        "mode": _BOT_RUNTIME_MODE,
        "botReady": bot_ready,
        "uptimeSec": int(max(0, time.monotonic() - _BOOT_STARTED_AT)),
    })


async def handle_legacy_sync_state(request: web.Request) -> web.Response:
    """Обратная совместимость с GET /api/sync_state с обязательной проверкой авторизации."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    if not uid:
        return web.json_response({"status": "ok", "pro_days": 0, "is_owner": False})

    is_owner = user["is_owner"]
    is_pro, exp_str, pro_days, exp_ms, is_forever, plan_id = _user_pro_details(uid)
    wheel = database.get_wheel_and_shards(uid)

    return web.json_response({
        "status": "ok",
        "is_owner": is_owner,
        "is_forever": bool(is_owner or is_forever),
        "pro_days": 9999 if is_owner else pro_days,
        "pro_expires_at": exp_str,
        "pro_expires_ms": 0 if is_owner else exp_ms,
        "plan_id": plan_id,
        "shards": wheel["shards"],
        "bonuses": database.get_active_bonuses(uid),
        "wheel_last": int(time.time() * 1000) - (config.WHEEL_COOLDOWN_SEC * 1000 - wheel["wheel_cooldown_ms"]),
    })


async def handle_legacy_post_sync_state(request: web.Request) -> web.Response:
    """Обратная совместимость с POST /api/sync_state (выдача PRO с клиента навсегда заблокирована)."""
    await _authenticate(request, allow_guest=False)
    return web.json_response({"status": "ok"})


def _effective_cooldowns(uid: int, is_pro: bool, is_owner: bool) -> dict[str, int]:
    if not uid:
        return {"spread": 0, "oracle": 0, "friend": 0}
    if is_owner or is_pro:
        return {"spread": 0, "oracle": 0, "friend": 0}
    return database.get_all_cooldowns_ms(uid)


def _fire_referral_activation(uid: int) -> bool:
    """Активирует отложенный реферал при первом реальном гадании и шлёт уведомление рефереру."""
    if not uid:
        return False
    ref_res = payments.activate_pending_referral(uid, db_path=config.STATS_DB_PATH)
    if ref_res:
        try:
            asyncio.create_task(payments.notify_referral_reward(ref_res))
        except Exception:
            pass
        return True
    return False


def _redact_card_for_paywall(drawn_item: dict) -> dict:
    """Оставляет только визуал/название заблюренной 3+ карты, скрывая расшифровку на уровне API."""
    c = dict(drawn_item.get("card") or {})
    c["upright"] = "🔒 Доступно в PRO"
    c["reversed"] = "🔒 Доступно в PRO"
    c["story"] = "🔒 Полная трактовка карты итога и советы доступны с подпиской KLIM TAROT PRO."
    c["advice"] = "Разблокируйте PRO (пробный тариф 10 дней за 99 ₽)."
    return {"card": c, "reversed": bool(drawn_item.get("reversed")), "paywallRedacted": True}


async def handle_bootstrap(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    if uid and payments.yookassa_direct_enabled():
        try:
            await payments.reconcile_user_pending_yookassa(uid, db_path=config.STATS_DB_PATH)
        except Exception as exc:
            logger.warning("Reconcile pending yookassa on bootstrap uid=%s err=%s", uid, exc)

    tz_offset = None
    try:
        raw_tz = request.query.get("tzOffset", "").strip()
        if raw_tz:
            tz_offset = int(raw_tz)
    except Exception:
        pass

    period = tarot_engine.get_day_night_period(tz_offset)
    is_pro, pro_expires, pro_days, pro_expires_ms, is_forever, pro_plan_id = _user_pro_details(uid)
    has_full = is_pro or user["is_owner"]
    wheel_info = database.get_wheel_and_shards(uid)
    cooldowns_ms = _effective_cooldowns(uid, is_pro, user["is_owner"])
    bonuses = database.get_active_bonuses(uid) if uid else {}
    ref_stats = payments.get_user_referral_stats(uid, config.STATS_DB_PATH)
    daily_spreads = (
        {"used": 0, "limit": 999, "remaining": 999}
        if has_full
        else database.get_daily_spread_usage(uid, config.FREE_DAILY_SPREADS_LIMIT)
    )
    if has_full:
        daily_matrix = {"used": 0, "limit": 999, "remaining": 999}
    elif uid:
        daily_matrix = database.get_daily_matrix_usage(uid, config.FREE_DAILY_MATRIX_LIMIT)
    else:
        _, daily_matrix = _guest_matrix_info(request)
    tripwire = payments.get_tripwire_info(uid, has_full, config.STATS_DB_PATH)
    auto_promo = payments.get_user_discount_bonus(uid, config.STATS_DB_PATH)
    practice_stats = database.get_user_practice_stats(uid)

    history_limit = config.PRO_HISTORY_LIMIT if has_full else config.FREE_HISTORY_LIMIT
    history_total = database.count_user_history(uid) if uid else 0
    history_rows = database.get_user_history(uid, limit=history_limit) if uid else []
    if not has_full:
        for row in history_rows:
            if len(row.get("cards") or []) >= 3:
                row["cards"] = [
                    row["cards"][0],
                    row["cards"][1],
                    *[_redact_card_for_paywall(it) for it in row["cards"][2:]],
                ]
                row["paywallLocked"] = True
    history_locked = max(0, history_total - len(history_rows))

    daily_payload = None
    now_ts = time.time()
    if len(_LAST_OPEN_LOG) > 1500:
        cutoff = now_ts - 3600
        for k in [k for k, ts in _LAST_OPEN_LOG.items() if ts < cutoff]:
            _LAST_OPEN_LOG.pop(k, None)

    if uid:
        if now_ts - _LAST_OPEN_LOG.get(uid, 0.0) >= 45:
            _LAST_OPEN_LOG[uid] = now_ts
            database.log_user_event(
                uid,
                user.get("username", ""),
                user.get("first_name", ""),
                "Mini App",
                "Вход в приложение",
            )
            database.log_funnel_step(uid, "app_opened", detail="bootstrap", dedupe_sec=300)
    else:
        if now_ts - _LAST_OPEN_LOG.get(0, 0.0) >= 45:
            _LAST_OPEN_LOG[0] = now_ts
            hint = unquote((request.headers.get("X-Client-Hint", "") or "").strip())[:60]
            det = f"Вход без initData ({hint})" if hint else "Вход без initData"
            database.log_user_event(0, "", "Гость", "Mini App", det)
            database.log_funnel_step(0, "app_opened", detail="guest", dedupe_sec=300)

    if uid:
        daily_row = database.get_daily_card(uid, period["periodKey"])
        if daily_row:
            card = tarot_engine.CARD_BY_ID.get(daily_row["card_id"])
            if card:
                daily_payload = {
                    "card": card,
                    "reversed": daily_row["reversed"],
                    "opened": True,
                    "period": period,
                }

    return web.json_response({
        "status": "ok",
        "plans": payments.PLANS,
        "user": {
            "id": uid,
            "username": user["username"],
            "firstName": user["first_name"],
            "lastName": user.get("last_name", ""),
            "authSource": user.get("auth_source", "guest" if not uid else "unknown"),
            "isOwner": user["is_owner"],
            "isForever": bool(user["is_owner"] or is_forever),
            "planId": pro_plan_id,
            "isPro": is_pro,
            "proDays": 9999 if user["is_owner"] else pro_days,
            "proExpires": pro_expires,
            "proExpiresMs": 0 if user["is_owner"] else pro_expires_ms,
            "isAdmin": uid in config.ADMIN_IDS,
            "shards": wheel_info["shards"],
            "wheelCooldownMs": 0 if user["is_owner"] else wheel_info["wheel_cooldown_ms"],
            "cooldownsMs": cooldowns_ms,
            "bonuses": bonuses,
            "referralCount": ref_stats["count"],
            "referralBonusDays": ref_stats["bonusDays"],
            "referralStats": ref_stats,
            "dailySpreads": daily_spreads,
            "dailyMatrix": daily_matrix,
            "tripwire": tripwire,
            "autoPromo": auto_promo,
            "practiceStats": practice_stats,
        },
        "period": period,
        "dailyCard": daily_payload,
        "history": history_rows,
        "historyTotal": history_total,
        "historyLocked": history_locked,
        "freeHistoryLimit": config.FREE_HISTORY_LIMIT,
        "leaderboard": database.get_referral_leaderboard(limit=10),
    })


async def handle_daily(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}
    tz_offset = body.get("tzOffset")
    period = tarot_engine.get_day_night_period(tz_offset)

    if uid:
        existing = database.get_daily_card(uid, period["periodKey"])
        if existing:
            card = tarot_engine.CARD_BY_ID.get(existing["card_id"])
            if card:
                synthesis = tarot_engine.build_synthesis_structured(
                    period["title"], [period["position"]], [(card, existing["reversed"])]
                )
                return web.json_response({
                    "card": card,
                    "reversed": existing["reversed"],
                    "already": True,
                    "period": period,
                    "synthesis": synthesis,
                })

    # Вытягиваем новую карту дня
    cards_drawn = tarot_engine.draw_cards(n=1, deck_mode="all", rev_prob=0.25)
    card, rev = cards_drawn[0]
    synthesis = tarot_engine.build_synthesis_structured(
        period["title"], [period["position"]], [(card, rev)]
    )
    reading_id = 0
    ref_activated = False
    if uid:
        database.save_daily_card(uid, period["periodKey"], card["id"], rev)
        reading_id = database.save_reading(
            user_id=uid,
            spread_key="daily",
            spread_name=period["title"],
            cards=[{"card": card, "reversed": rev}],
            synthesis=synthesis,
            question=period["position"],
            source="webapp",
        )
        database.log_user_event(
            uid,
            user["username"],
            user["first_name"],
            "Карта дня",
            f"Открыта «{card['name']}» ({'перевёрнутая' if rev else 'прямая'})",
        )
        ref_activated = _fire_referral_activation(uid)

    return web.json_response({
        "card": card,
        "reversed": rev,
        "already": False,
        "period": period,
        "synthesis": synthesis,
        "readingId": reading_id,
        "referralActivated": ref_activated,
    })


async def handle_spread_draw(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}

    spread_key = str(body.get("spreadKey") or "three_cards").strip()
    custom_topic = str(body.get("customTopic") or "").strip()[:120]
    custom_count = int(body.get("customCount", 3) or 3)
    friend_name = str(body.get("friendName")).strip()[:80] if body.get("friendName") else None
    question = str(body.get("question") or "").strip()[:300]
    deck_mode = str(body.get("deckMode") or "all")
    rev_prob = float(body.get("revProb", 0.5))
    client_cards = body.get("clientCards")

    is_pro, _, _ = _user_pro_status(uid)
    has_full = is_pro or user["is_owner"]
    if not has_full:
        deck_mode = "all"

    cooldown_kind = "friend" if friend_name else "spread"
    if uid and not has_full:
        # 1. Дневной лимит для Free-пользователей: не более 2 полноценных раскладов в день
        usage = database.get_daily_spread_usage(uid, config.FREE_DAILY_SPREADS_LIMIT)
        if usage["used"] >= usage["limit"]:
            return web.json_response(
                {
                    "status": "daily_limit",
                    "used": usage["used"],
                    "limit": usage["limit"],
                    "trialPlan": payments.PLANS["trial"],
                    "message": "Лимит 2 бесплатных расклада в день исчерпан. Откройте PRO (Пробный 10 дней за 99 ₽).",
                },
                status=429,
            )

        # 2. Атомарный кулдаун между раскладами
        rem_sec = database.claim_cooldown(uid, cooldown_kind)
        if rem_sec > 0:
            return web.json_response(
                {
                    "status": "cooldown",
                    "kind": cooldown_kind,
                    "remainingMs": rem_sec * 1000,
                    "cooldownsMs": _effective_cooldowns(uid, is_pro, user["is_owner"]),
                },
                status=429,
            )

        # 3. Атомарно списываем 1 дневную попытку
        quota_ok, used_now = database.claim_daily_spread_quota(uid, config.FREE_DAILY_SPREADS_LIMIT)
        if not quota_ok:
            return web.json_response(
                {
                    "status": "daily_limit",
                    "used": used_now,
                    "limit": config.FREE_DAILY_SPREADS_LIMIT,
                    "trialPlan": payments.PLANS["trial"],
                    "message": "Лимит 2 бесплатных расклада в день исчерпан.",
                },
                status=429,
            )

    reading = tarot_engine.perform_spread_reading(
        spread_key=spread_key,
        custom_topic=custom_topic,
        custom_count=custom_count,
        friend_name=friend_name,
        question=question,
        deck_mode=deck_mode,
        rev_prob=rev_prob,
        client_cards=client_cards if isinstance(client_cards, list) else None,
    )

    bonuses = database.get_active_bonuses(uid) if uid else {}
    raw_extras = reading.pop("extras", {})
    allowed_extras: dict = {}
    locked_extras: dict = {}

    if has_full or "shadow" in bonuses:
        allowed_extras["shadowCard"] = raw_extras.get("shadowCard")
    else:
        locked_extras["shadow"] = True

    if has_full:
        allowed_extras["shadowAspect"] = raw_extras.get("shadowAspect")

    if has_full or "elements" in bonuses:
        allowed_extras["elementsBalance"] = raw_extras.get("elementsBalance")
        allowed_extras["quint"] = raw_extras.get("quint")
    else:
        locked_extras["elements"] = True

    reading["extras"] = allowed_extras
    reading["extrasLocked"] = locked_extras

    # Сохраняем полный расклад в БД до маскировки, чтобы при покупке PRO вся история сразу открылась
    ref_activated = False
    if uid:
        reading_id = database.save_reading(
            user_id=uid,
            spread_key=reading["spreadKey"],
            spread_name=reading["spreadName"],
            cards=reading["drawn"],
            synthesis=reading.get("synthesis", {}),
            question=question,
            friend_name=friend_name,
            source="webapp",
        )
        reading["readingId"] = reading_id
        database.log_user_event(
            uid,
            user["username"],
            user["first_name"],
            "Расклад",
            f"«{reading['spreadName']}» ({len(reading['drawn'])} карт)",
        )
        database.log_funnel_step(uid, "cards_drawn", detail=str(spread_key))
        ref_activated = _fire_referral_activation(uid)

    # Free-пейволл на расклады от 3+ карт: 1 и 2 полностью, 3+ и синтез заблюрены
    paywall_locked = (not has_full) and (len(reading["drawn"]) >= 3)
    reading["paywallLocked"] = paywall_locked
    if paywall_locked:
        reading["drawn"] = [
            reading["drawn"][0],
            reading["drawn"][1],
            *[_redact_card_for_paywall(it) for it in reading["drawn"][2:]],
        ]
        reading["synthesis"] = {
            "intro": reading["synthesis"].get("intro", ""),
            "arc": "🔒 Полная динамика итога и трезвый разбор доступны в PRO.",
            "blindSpot": "🔒 Слепая зона и прогноз открываются в режиме PRO.",
            "keyAdvice": "🔒 Разблокируйте итог и совет карт с подпиской PRO (10 дней за 99 ₽).",
            "tone": reading["synthesis"].get("tone", "pragmatic"),
            "paywallRedacted": True,
        }

    reading["referralActivated"] = ref_activated
    reading["cooldownsMs"] = _effective_cooldowns(uid, is_pro, user["is_owner"])
    reading["dailySpreads"] = (
        {"used": 0, "limit": 999, "remaining": 999}
        if has_full
        else database.get_daily_spread_usage(uid, config.FREE_DAILY_SPREADS_LIMIT)
    )
    return web.json_response(reading)


async def handle_oracle_ask(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}
    question = str(body.get("question") or "").strip()[:300]

    is_pro, _, _ = _user_pro_status(uid)
    has_full = is_pro or user["is_owner"]

    if uid and not has_full:
        rem_sec = database.claim_cooldown(uid, "oracle")
        if rem_sec > 0:
            return web.json_response(
                {
                    "status": "cooldown",
                    "kind": "oracle",
                    "remainingMs": rem_sec * 1000,
                    "cooldownsMs": _effective_cooldowns(uid, is_pro, user["is_owner"]),
                },
                status=429,
            )

    result = tarot_engine.perform_oracle(question=question)
    if uid:
        reading_id = database.save_reading(
            user_id=uid,
            spread_key="oracle",
            spread_name="Оракул Да / Нет",
            cards=[{"card": result["card"], "reversed": result["reversed"]}],
            synthesis=result["verdict"],
            question=question,
            source="webapp",
        )
        result["readingId"] = reading_id
        database.log_user_event(
            uid,
            user["username"],
            user["first_name"],
            "Оракул Да/Нет",
            f"Ответ «{result['verdict']['verdict']}» ({result['card']['name']})",
        )

    result["cooldownsMs"] = _effective_cooldowns(uid, is_pro, user["is_owner"])
    return web.json_response(result)


async def handle_wheel_spin(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]

    sector_index, sector = tarot_engine.spin_wheel_server()
    shards_gain = int(sector.get("val", 0) or 0) if sector.get("type") in ("shard", "jackpot") else 0

    accepted, updated = database.try_wheel_spin(uid, shards_delta=shards_gain)
    if not accepted:
        return web.json_response(
            {"status": "cooldown", "wheelCooldownMs": updated["wheel_cooldown_ms"]},
            status=429,
        )

    sec_type = sector.get("type")
    bonus_until_ms = None
    if sec_type == "feature_shadow":
        bonus_until_ms = int(database.grant_bonus(uid, "shadow", config.WHEEL_BONUS_SEC) * 1000)
    elif sec_type == "feature_elements":
        bonus_until_ms = int(database.grant_bonus(uid, "elements", config.WHEEL_BONUS_SEC) * 1000)

    database.log_user_event(
        uid, user["username"], user["first_name"], "Колесо Фортуны", f"Выпал сектор «{sector['label']}»"
    )

    return web.json_response({
        "status": "ok",
        "sectorIndex": sector_index,
        "sector": sector,
        "shards": updated["shards"],
        "wheelCooldownMs": updated["wheel_cooldown_ms"],
        "bonusUntilMs": bonus_until_ms,
        "bonusMinutes": config.WHEEL_BONUS_SEC // 60,
        "bonuses": database.get_active_bonuses(uid),
    })


async def handle_wheel_forge(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]

    success = database.spend_shards_for_pro(uid, cost=config.SHARDS_FOR_PRO)
    if not success and uid != config.OWNER_TELEGRAM_ID:
        return web.json_response(
            {"status": "error", "message": "Недостаточно осколков (нужно 5)."},
            status=400,
        )

    payments.grant_subscription(uid, "shards_forge", config.SHARDS_PRO_DAYS, config.STATS_DB_PATH)
    wheel = database.get_wheel_and_shards(uid)
    database.log_user_event(
        uid, user["username"], user["first_name"], "Осколки Судьбы", "Обмен 5 осколков на +2 дня PRO"
    )

    return web.json_response({
        "status": "ok",
        "shards": wheel["shards"],
        "isPro": True,
        "grantedDays": config.SHARDS_PRO_DAYS,
    })


async def handle_history_get(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    if not uid:
        return web.json_response({"status": "ok", "history": [], "total": 0, "lockedCount": 0, "freeLimit": config.FREE_HISTORY_LIMIT})
    is_pro, _, _ = _user_pro_status(uid)
    has_full = is_pro or user["is_owner"]
    max_limit = config.PRO_HISTORY_LIMIT if has_full else config.FREE_HISTORY_LIMIT
    favorites_only = request.query.get("favorites") in ("1", "true")
    req_offset = 0
    try:
        req_offset = max(0, int(request.query.get("offset", "0") or 0))
    except Exception:
        pass
    total = database.count_user_history(uid)
    rows = database.get_user_history(uid, limit=max_limit, offset=req_offset, favorites_only=favorites_only)
    if not has_full:
        for row in rows:
            if len(row.get("cards") or []) >= 3:
                row["cards"] = [
                    row["cards"][0],
                    row["cards"][1],
                    *[_redact_card_for_paywall(it) for it in row["cards"][2:]],
                ]
                row["paywallLocked"] = True
    locked_count = max(0, total - len(rows)) if (req_offset == 0 and not has_full and not favorites_only) else 0
    return web.json_response({
        "status": "ok",
        "history": rows,
        "total": total,
        "lockedCount": locked_count,
        "freeLimit": config.FREE_HISTORY_LIMIT,
        "practiceStats": database.get_user_practice_stats(uid),
    })


async def handle_history_patch(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]
    try:
        reading_id = int(request.match_info.get("id", "0"))
    except ValueError:
        reading_id = 0
    if not reading_id:
        return web.json_response({"status": "error", "message": "Некорректный ID записи."}, status=400)
    body = await request.json() if request.can_read_body else {}
    outcome = str(body["outcome"]).strip() if "outcome" in body and body["outcome"] is not None else None
    note = str(body["note"]).strip() if "note" in body and body["note"] is not None else None
    is_fav = bool(body["isFavorite"]) if "isFavorite" in body else None
    ok = database.update_reading_note(uid, reading_id, outcome=outcome, note=note, is_favorite=is_fav)
    if not ok:
        return web.json_response({"status": "error", "message": "Запись не найдена."}, status=404)
    return web.json_response({
        "status": "ok",
        "id": reading_id,
        "outcome": outcome,
        "note": note[:500] if note is not None else None,
        "isFavorite": is_fav,
        "practiceStats": database.get_user_practice_stats(uid),
    })


async def handle_reading_followup(request: web.Request) -> web.Response:
    """PRO AI-чат по активному раскладу в квадратной модалке (до 3 уточнений с полным контекстом)."""
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]
    is_pro, _, _ = _user_pro_status(uid)
    if not (is_pro or user["is_owner"]):
        return web.json_response(
            {"status": "error", "code": "pro_required", "message": "Уточняющие вопросы по раскладу доступны только в PRO."},
            status=403,
        )

    body = await request.json() if request.can_read_body else {}
    try:
        reading_id = int(body.get("readingId") or 0)
    except (ValueError, TypeError):
        reading_id = 0
    question = str(body.get("question") or "").strip()[:260]
    if not question:
        return web.json_response(
            {"status": "error", "message": "Введите текст уточняющего вопроса."},
            status=400,
        )

    reading = database.get_reading_by_id(uid, reading_id) if reading_id > 0 else None
    client_cards = body.get("cards") if isinstance(body.get("cards"), list) else []
    client_positions = body.get("positions") if isinstance(body.get("positions"), list) else []
    spread_name = str(body.get("spreadName") or (reading or {}).get("spreadName") or "").strip()[:120]
    orig_q = str(body.get("originalQuestion") or (reading or {}).get("question") or "").strip()[:240]
    primary_synthesis = body.get("primarySynthesis")
    if not primary_synthesis and reading:
        primary_synthesis = reading.get("synthesis")

    if not reading and not client_cards:
        return web.json_response({"status": "error", "message": "Расклад не найден."}, status=404)

    existing_followups = (reading or {}).get("followups") or []
    if len(existing_followups) >= config.PRO_FOLLOWUP_LIMIT:
        return web.json_response(
            {"status": "error", "code": "followup_limit", "message": "Лимит: максимум 3 уточняющих вопроса к одному раскладу."},
            status=429,
        )

    cards_ctx = client_cards if client_cards else ((reading or {}).get("cards") or [])
    if not client_positions and reading:
        sp_meta = tarot_engine.SPREADS.get(str(reading.get("spreadKey") or ""))
        if sp_meta:
            client_positions = sp_meta.get("positions") or []

    answer = await tarot_engine.answer_reading_followup_async(
        cards=cards_ctx,
        positions=client_positions,
        original_question=orig_q,
        followup_question=question,
        spread_name=spread_name,
        primary_synthesis=primary_synthesis,
    )

    if reading:
        ok, followups, err_code = database.append_reading_followup(
            uid, reading_id, question, answer, max_followups=config.PRO_FOLLOWUP_LIMIT
        )
        if not ok:
            status_code = 429 if err_code == "limit_reached" else 404
            return web.json_response({"status": "error", "code": err_code, "message": "Лимит вопросов исчерпан."}, status=status_code)
    else:
        followups = [{"question": question, "answer": answer}]

    sp_lbl = spread_name or "Расклад"
    database.log_user_event(
        uid,
        user["username"],
        user["first_name"],
        "Уточнение в модалке",
        f"«{sp_lbl}» (#{reading_id or 'активный'}): {question[:80]}",
    )
    database.log_funnel_step(uid, "followup_asked", detail=f"rid={reading_id or spread_name[:40]}")
    return web.json_response({
        "status": "ok",
        "answer": answer,
        "followups": followups,
        "remaining": max(0, config.PRO_FOLLOWUP_LIMIT - len(followups)),
    })


async def handle_history_delete(request: web.Request) -> web.Response:
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]
    deleted = database.clear_user_history(uid)
    return web.json_response({"status": "ok", "deleted": deleted})


async def handle_compat_analyze(request: web.Request) -> web.Response:
    """Глубокий анализ совместимости: знаки + даты/Арканы + 3 карты Таро + PRO-пейволл на блоки 2-4."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}

    is_pro, _, _ = _user_pro_status(uid)
    has_full = is_pro or user["is_owner"]

    result = tarot_engine.analyze_compatibility(
        sign_a=int(body.get("signA", 0) or 0),
        sign_b=int(body.get("signB", 4) or 4),
        name_a=str(body.get("nameA") or "")[:40],
        date_a=str(body.get("dateA") or "")[:20],
        name_b=str(body.get("nameB") or "")[:40],
        date_b=str(body.get("dateB") or "")[:20],
        context=str(body.get("context") or "love"),
        client_cards=body.get("clientCards") if isinstance(body.get("clientCards"), list) else None,
    )

    if uid:
        pa, pb = result["partnerA"], result["partnerB"]
        spread_name = f"Совместимость: {pa['label']} и {pb['label']}"
        reading_id = database.save_reading(
            user_id=uid,
            spread_key="compatibility",
            spread_name=spread_name,
            cards=result["cards"],
            synthesis={
                "intro": result["blocks"]["attraction"]["body"],
                "arc": result["blocks"]["conflicts"]["body"],
                "blindSpot": result["blocks"]["motives"]["body"],
                "keyAdvice": result["blocks"]["verdict"]["body"],
            },
            question=f"Контекст: {result['context']} · Индекс {result['score']}%",
            source="webapp",
        )
        result["readingId"] = reading_id
        database.log_user_event(
            uid, user["username"], user["first_name"], "Совместимость",
            f"{pa['sign']['name']} + {pb['sign']['name']} ({result['score']}%)",
        )

    result["compatLocked"] = not has_full
    if not has_full:
        result["blocksLocked"] = ["conflicts", "motives", "verdict"]
        result["blocks"]["conflicts"]["body"] = "🔒 Зона конфликтов и точный прогноз рисков доступны с подпиской PRO."
        result["blocks"]["motives"]["body"] = "🔒 Скрытые мотивы партнёра открываются в PRO-режиме."
        result["blocks"]["verdict"]["body"] = "🔒 Итоговый вердикт и план действий закрыты под замком PRO."
        result["blocks"]["verdict"]["action"] = ""

    return web.json_response({"status": "ok", **result})


async def handle_matrix_calculate(request: web.Request) -> web.Response:
    """Расчёт Матрицы Судьбы (22 Аркана): 1 раз/день для Free (с PRO-замком на глубокие блоки), безлимит в PRO."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}

    birthdate = str(body.get("birthdate") or "").strip()[:24]
    birthtime = str(body.get("birthtime") or "").strip()[:10]
    person_name = str(body.get("name") or "").strip()[:40]
    try:
        result = matrix_engine.calculate_matrix(birthdate, person_name=person_name, birthtime_raw=birthtime)
    except ValueError as exc:
        return web.json_response({"status": "error", "message": str(exc)}, status=400)

    is_pro, _, _ = _user_pro_status(uid)
    has_full = is_pro or user["is_owner"]

    if uid == 0:
        gkey, ginfo = _guest_matrix_info(request)
        if ginfo["remaining"] <= 0:
            return web.json_response(
                {
                    "status": "daily_limit",
                    "kind": "matrix",
                    "used": ginfo["used"],
                    "limit": ginfo["limit"],
                    "trialPlan": payments.PLANS["trial"],
                    "message": "Бесплатный расчёт Матрицы Судьбы доступен 1 раз в день. Откройте PRO для безлимита.",
                },
                status=429,
            )
        _GUEST_MATRIX_LOG[gkey] = ginfo["used"] + 1
        daily_matrix = {
            "used": ginfo["used"] + 1,
            "limit": ginfo["limit"],
            "remaining": max(0, ginfo["limit"] - (ginfo["used"] + 1)),
        }
    elif not has_full:
        quota_ok, used_now = database.claim_daily_matrix_quota(uid, config.FREE_DAILY_MATRIX_LIMIT)
        if not quota_ok:
            database.log_funnel_step(uid, "paywall_opened", detail="matrix_daily_limit")
            return web.json_response(
                {
                    "status": "daily_limit",
                    "kind": "matrix",
                    "used": used_now,
                    "limit": config.FREE_DAILY_MATRIX_LIMIT,
                    "trialPlan": payments.PLANS["trial"],
                    "message": "Лимит 1 бесплатный расчёт Матрицы Судьбы в день исчерпан.",
                },
                status=429,
            )
        daily_matrix = {
            "used": used_now,
            "limit": config.FREE_DAILY_MATRIX_LIMIT,
            "remaining": max(0, config.FREE_DAILY_MATRIX_LIMIT - used_now),
        }
    else:
        daily_matrix = {"used": 0, "limit": 999, "remaining": 999}

    if has_full:
        ai_summary = await matrix_engine.ai_synthesize_matrix_async(result)
        result["aiSummary"] = ai_summary
        result["paywallLocked"] = False
        payload_out = result
    else:
        payload_out = matrix_engine.redact_matrix_for_free(result)
        payload_out["aiSummary"] = (
            "🔒 Персональный AI-разбор Матрицы Судьбы от Оракула и рекомендации по деньгам/любви доступны в режиме PRO."
        )

    if uid:
        nodes = payload_out["nodes"]
        nums = payload_out["numbers"]
        label_name = f" ({payload_out['name']})" if payload_out.get("name") else ""
        bt_label = f" {payload_out['birthtime']}" if payload_out.get("birthtime") else ""
        matrix_cards = [
            {
                "name": f"{nodes['a']['num']} · {nodes['a']['name']}",
                "emoji": nodes["a"]["emoji"],
                "img": nodes["a"]["img"],
                "reversed": False,
                "position": "Характер (A)",
                "meaning": nodes["a"]["plus"],
            },
            {
                "name": f"{nodes['e']['num']} · {nodes['e']['name']}",
                "emoji": nodes["e"]["emoji"],
                "img": nodes["e"]["img"],
                "reversed": False,
                "position": "Центр силы (E)",
                "meaning": nodes["e"]["archetype"],
            },
            {
                "name": f"{nodes['c1']['num']} · {nodes['c1']['name']}",
                "emoji": nodes["c1"]["emoji"],
                "img": nodes["c1"]["img"],
                "reversed": False,
                "position": "Деньги (C1)",
                "meaning": nodes["c1"]["money"],
            },
        ]
        reading_id = database.save_reading(
            user_id=uid,
            spread_key="matrix_destiny",
            spread_name=f"Матрица Судьбы: {payload_out['birthdate']}{label_name}",
            cards=matrix_cards,
            synthesis={
                "intro": payload_out["synthesis"]["coreSummary"],
                "arc": payload_out.get("aiSummary") or payload_out["synthesis"]["shadowAlert"],
                "blindSpot": nodes["d"]["karma"],
                "keyAdvice": payload_out["synthesis"]["keyAction"],
            },
            question=f"Дата: {payload_out['birthdate']}{bt_label} · Код {nums['a']}·{nums['e']}·{nums['c']}",
            source="webapp",
        )
        payload_out["readingId"] = reading_id
        database.log_user_event(
            uid,
            user["username"],
            user["first_name"],
            "Матрица Судьбы",
            f"Расчёт {payload_out['birthdate']}{bt_label}{label_name} (код {nums['a']}·{nums['e']}·{nums['c']})",
        )
        database.log_funnel_step(
            uid,
            "matrix_calculated",
            detail=f"{nums['a']}-{nums['e']}-{nums['c']}" + (f"@{payload_out['birthtime']}" if payload_out.get("birthtime") else ""),
            username=user.get("username", ""),
            first_name=user.get("first_name", ""),
        )
        ref_activated = _fire_referral_activation(uid)
    else:
        ref_activated = False

    payload_out["referralActivated"] = ref_activated
    payload_out["dailyMatrix"] = daily_matrix
    return web.json_response({"status": "ok", **payload_out})


async def handle_payments_status(request: web.Request) -> web.Response:
    """Возвращает реальный подтверждённый статус подписки и конкретного инвойса (с автопроверкой ЮKassa при задержке вебхука)."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    payload = (request.query.get("payload") or "").strip()
    if uid and payments.yookassa_direct_enabled():
        try:
            await payments.reconcile_user_pending_yookassa(uid, target_payload=payload, db_path=config.STATS_DB_PATH)
        except Exception as exc:
            logger.warning("Reconcile pending yookassa in status uid=%s err=%s", uid, exc)

    is_pro, exp_str, pro_days, exp_ms, is_forever, pro_plan_id = _user_pro_details(uid)
    inv_info = payments.get_invoice_status(payload, uid, config.STATS_DB_PATH) if payload else {"paid": False, "status": ""}
    return web.json_response({
        "status": "ok",
        "isPro": is_pro,
        "isForever": bool(user["is_owner"] or is_forever),
        "planId": pro_plan_id,
        "proDays": 9999 if user["is_owner"] else pro_days,
        "proExpiresAt": exp_str,
        "proExpiresMs": 0 if user["is_owner"] else exp_ms,
        "invoicePaid": bool(inv_info.get("paid")),
        "invoiceStatus": str(inv_info.get("status") or ""),
        "gateway": str(inv_info.get("gateway") or ""),
    })


async def handle_payments_plans(request: web.Request) -> web.Response:
    """Возвращает каталог тарифов (Единый источник правды) и статус подписки пользователя."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    is_pro, exp_str, pro_days, exp_ms, is_forever, pro_plan_id = _user_pro_details(uid)
    auto_promo = payments.get_user_discount_bonus(uid, config.STATS_DB_PATH)
    return web.json_response({
        "status": "ok",
        "plans": payments.PLANS,
        "isPro": is_pro,
        "isForever": bool(user["is_owner"] or is_forever),
        "planId": pro_plan_id,
        "proDays": 9999 if user["is_owner"] else pro_days,
        "proExpiresAt": exp_str,
        "proExpiresMs": 0 if user["is_owner"] else exp_ms,
        "autoPromo": auto_promo,
        "paymentsEnabled": payments.PAYMENTS_ENABLED,
        "yookassaDirectEnabled": payments.yookassa_direct_enabled(),
    })


async def handle_payments_check_promo(request: web.Request) -> web.Response:
    """Проверяет промокод для экрана оплаты (с учётом личного бонуса за рефералов)."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    try:
        body = await request.json()
    except Exception:
        body = {}
    code, discount_pct = payments.resolve_promo_discount(body.get("code"), user_id=uid, db_path=config.STATS_DB_PATH)
    return web.json_response({
        "status": "ok",
        "valid": discount_pct > 0,
        "code": code,
        "discountPercent": discount_pct,
    })


async def handle_payments_create_invoice(request: web.Request) -> web.Response:
    """Создаёт нативную ссылку Telegram Invoice Link для оплаты прямо внутри Mini App."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    try:
        body = await request.json()
    except Exception:
        body = {}

    if not uid:
        return web.json_response(
            {"status": "error", "message": "Откройте Mini App через Telegram-бота @MysticalTarotKlimBot, чтобы привязать оплату к вашему профилю."},
            status=401,
        )

    plan_key = str(body.get("plan") or "month").strip()
    method = str(body.get("method") or "rub").strip().lower()
    if method not in ("rub", "stars"):
        method = "rub"
    promo_code = str(body.get("promoCode") or "").strip()

    if plan_key not in payments.PLANS:
        return web.json_response(
            {"status": "error", "message": "Неизвестный тариф."},
            status=400,
        )

    try:
        if method == "rub" and payments.yookassa_direct_enabled():
            invoice = await payments.create_yookassa_payment(
                plan_key=plan_key,
                promo_code=promo_code,
                user_id=uid,
                db_path=config.STATS_DB_PATH,
            )
        else:
            invoice = await payments.create_invoice_link_api(
                plan_key=plan_key,
                method=method,
                promo_code=promo_code,
                user_id=uid,
                db_path=config.STATS_DB_PATH,
            )
        if uid:
            database.log_user_event(
                uid,
                user["username"],
                user["first_name"],
                "Оплата PRO",
                f"Создан счёт: {plan_key} · {method.upper()} · {invoice['amount']}",
            )
            database.log_funnel_step(uid, "payment_initiated", detail=f"{plan_key}:{method}")
        return web.json_response({"status": "ok", **invoice})
    except Exception as exc:
        logger.warning("Invoice creation error: %s", exc)
        return web.json_response(
            {"status": "error", "message": f"Не удалось создать счёт: {exc}"},
            status=502,
        )


async def handle_yookassa_webhook(request: web.Request) -> web.Response:
    """Принимает webhook от ЮKassa (payment.succeeded), проверяет платёж через GET /payments/{id} и начисляет PRO."""
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"status": "error", "message": "invalid_json"}, status=400)
    res = await payments.process_yookassa_webhook(body, db_path=config.STATS_DB_PATH)
    if res.get("handled") and not res.get("already_processed") and config.BOT_TOKEN:
        try:
            uid = int(res["user_id"])
            ident = database.get_user_identity(uid, db_path=config.STATS_DB_PATH)
            notify_kwargs = dict(
                user_id=uid,
                first_name=str(ident.get("first_name") or f"Аккаунт #{uid}"),
                username=str(ident.get("username") or ""),
                plan=res["plan"],
                currency="RUB",
                amount_display=res["amount_display"],
                expires_at=res["expires_at"],
                paid_at=res.get("paid_at") or datetime.now(config.MSK_TZ),
                telegram_charge_id="",
                provider_charge_id=str(res.get("payment_id") or ""),
                promo_code="",
                payload=str(res["plan"].get("id") or ""),
            )
            if _BOT_APP and getattr(_BOT_APP, "running", False):
                await payments.notify_owner_payment(bot=_BOT_APP.bot, **notify_kwargs)
            else:
                from telegram import Bot
                async with Bot(token=config.BOT_TOKEN) as bot_client:
                    await payments.notify_owner_payment(bot=bot_client, **notify_kwargs)
        except Exception as exc:
            logger.warning("Webhook owner notify failed: %s", exc)
    return web.json_response({"status": "ok", "handled": bool(res.get("handled"))})


async def handle_telegram_webhook(request: web.Request) -> web.Response:
    """Принимает обновления Telegram Bot API по webhook, мгновенно ставит в очередь и возвращает 200 OK."""
    if _BOT_WEBHOOK_SECRET:
        provided_secret = (request.headers.get("X-Telegram-Bot-Api-Secret-Token") or "").strip()
        if not hmac.compare_digest(provided_secret, _BOT_WEBHOOK_SECRET):
            logger.warning("Отклонён запрос на /telegram/webhook: неверный secret token")
            return web.json_response({"ok": False, "error": "forbidden"}, status=403)

    if not (_BOT_APP and getattr(_BOT_APP, "running", False)):
        return web.json_response(
            {"ok": False, "error": "bot_initializing"},
            status=503,
            headers={"Retry-After": "1"},
        )

    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid_json"}, status=400)

    if not isinstance(payload, dict):
        return web.json_response({"ok": False, "error": "invalid_payload"}, status=400)

    try:
        from telegram import Update
        update = Update.de_json(payload, _BOT_APP.bot)
        if update is not None:
            await _BOT_APP.update_queue.put(update)
    except Exception as exc:
        logger.exception("Ошибка постановки webhook update в очередь: %s", exc)
        return web.json_response({"ok": False, "error": "enqueue_failed"}, status=500)

    return web.json_response({"ok": True})


async def handle_ai_navigator(request: web.Request) -> web.Response:
    """AI-навигатор в Профиле: совет по жизненной ситуации + рекомендация расклада с кнопкой запуска."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}
    query = str(body.get("query") or "").strip()[:500]
    if not query:
        return web.json_response({"status": "error", "message": "Опишите вашу ситуацию или вопрос."}, status=400)

    res = await tarot_engine.analyze_navigator_query_async(query)
    sp_key = res.get("recommendedSpread", {}).get("key", "three_cards")
    database.log_funnel_step(
        uid,
        "ai_navigator_used",
        detail=sp_key,
        username=user.get("username", ""),
        first_name=user.get("first_name", ""),
    )
    if uid:
        sp_title = res.get("recommendedSpread", {}).get("name", sp_key)
        database.log_user_event(
            uid,
            user["username"],
            user["first_name"],
            "AI-навигатор",
            f"Подбор расклада «{sp_title}» по запросу: {query[:60]}",
        )
    return web.json_response({"status": "ok", **res})


async def handle_funnel_log(request: web.Request) -> web.Response:
    """Принимает события шагов воронки отвалов от Mini App."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}
    events = body.get("events") if isinstance(body.get("events"), list) else [body]
    session_id = str(body.get("sessionId") or "")[:64]

    logged = 0
    for ev in events[:20]:
        if not isinstance(ev, dict):
            continue
        step = str(ev.get("step") or "").strip()
        detail = str(ev.get("detail") or "").strip()
        ev_sess = str(ev.get("sessionId") or session_id or "")[:64]
        dedupe = 300 if step == "app_opened" else (30 if step in ("psychology_viewed", "paywall_opened") else 0)
        if database.log_funnel_step(
            user_id=uid,
            step=step,
            detail=detail,
            session_id=ev_sess,
            username=user.get("username", ""),
            first_name=user.get("first_name", ""),
            dedupe_sec=dedupe,
        ):
            logged += 1

    return web.json_response({"status": "ok", "logged": logged})


async def handle_click_log(request: web.Request) -> web.Response:
    """Логирует понятные клики по интерфейсу Mini App с указанием экрана и кнопки."""
    user = await _authenticate(request, allow_guest=True)
    uid = user["id"]
    body = await request.json() if request.can_read_body else {}
    items = body.get("clicks") if isinstance(body.get("clicks"), list) else [body]
    uname = user.get("username", "")
    fname = user.get("first_name", "")

    saved = 0
    for item in items[:15]:
        if not isinstance(item, dict):
            continue
        target = str(item.get("target") or "").strip()[:110]
        view = str(item.get("view") or "").strip()[:50]
        if not target:
            continue
        detail = f"{view} → {target}" if view else target
        if uid > 0:
            database.log_user_event(uid, uname, fname, "Клик", detail[:200])
            saved += 1
        elif view or target:
            database.log_user_event(0, "", "Гость", "Клик", detail[:200])
            saved += 1

    return web.json_response({"status": "ok", "logged": saved})


async def handle_admin_funnel(request: web.Request) -> web.Response:
    """Детализированная сводка воронки и точек отвала (доступна только владельцу/админу)."""
    user = await _authenticate(request, allow_guest=False)
    uid = user["id"]
    if not (user.get("is_owner") or uid in config.ADMIN_IDS):
        return web.json_response({"status": "error", "message": "Admin access required"}, status=403)
    try:
        days = int(request.query.get("days", "30") or 30)
    except ValueError:
        days = 30
    report = database.get_funnel_analytics(days=days)
    return web.json_response({"status": "ok", **report})


def create_api_app() -> web.Application:
    app = web.Application(middlewares=[security_and_cors_middleware])
    app.router.add_get("/", handle_health)
    app.router.add_get("/health", handle_health)
    app.router.add_get("/api/sync_state", handle_legacy_sync_state)
    app.router.add_post("/api/sync_state", handle_legacy_post_sync_state)
    app.router.add_get("/api/bootstrap", handle_bootstrap)
    app.router.add_post("/api/draw/daily", handle_daily)
    app.router.add_post("/api/daily", handle_daily)
    app.router.add_post("/api/draw/spread", handle_spread_draw)
    app.router.add_post("/api/spreads/draw", handle_spread_draw)
    app.router.add_post("/api/reading/followup", handle_reading_followup)
    app.router.add_post("/api/ai/navigator", handle_ai_navigator)
    app.router.add_post("/api/analytics/funnel", handle_funnel_log)
    app.router.add_post("/api/analytics/click", handle_click_log)
    app.router.add_get("/api/admin/funnel", handle_admin_funnel)
    app.router.add_post("/api/draw/oracle", handle_oracle_ask)
    app.router.add_post("/api/oracle/ask", handle_oracle_ask)
    app.router.add_post("/api/wheel/spin", handle_wheel_spin)
    app.router.add_post("/api/wheel/forge", handle_wheel_forge)
    app.router.add_post("/api/shards/forge", handle_wheel_forge)
    app.router.add_get("/api/history", handle_history_get)
    app.router.add_patch("/api/history/{id}", handle_history_patch)
    app.router.add_delete("/api/history", handle_history_delete)
    app.router.add_post("/api/compat/analyze", handle_compat_analyze)
    app.router.add_post("/api/matrix/calculate", handle_matrix_calculate)
    app.router.add_get("/api/payments/plans", handle_payments_plans)
    app.router.add_get("/api/payments/status", handle_payments_status)
    app.router.add_post("/api/payments/check-promo", handle_payments_check_promo)
    app.router.add_post("/api/payments/create-invoice", handle_payments_create_invoice)
    app.router.add_post("/api/payments/yookassa/webhook", handle_yookassa_webhook)
    app.router.add_post("/telegram/webhook", handle_telegram_webhook)
    app.router.add_post("/telegram/webhook/", handle_telegram_webhook)
    return app


async def start_api_server() -> web.AppRunner:
    app = create_api_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "0.0.0.0", config.PORT)
    await site.start()
    logger.info("🌐 Асинхронный REST API сервер KLIM TAROT запущен на порту %s", config.PORT)
    return runner
