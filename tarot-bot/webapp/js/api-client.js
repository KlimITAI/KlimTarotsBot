/**
 * HTTP API клиент KLIM TAROT Mini App.
 * Автоматически прикрепляет Telegram WebApp initData и UID для HMAC-SHA256 проверки на сервере.
 */

function resolveApiBase() {
  if (typeof window !== 'undefined') {
    if (window.KLIM_API_BASE) {
      return String(window.KLIM_API_BASE).replace(/\/+$/, '');
    }
    try {
      const qs = new URLSearchParams(window.location.search).get('api');
      if (qs) return qs.replace(/\/+$/, '');
    } catch (_) {}
    const meta = document.querySelector('meta[name="api-base"]')?.getAttribute('content');
    if (meta) return meta.replace(/\/+$/, '');
    if (window.location.hostname.endsWith('github.io')) {
      return 'https://klimtarotsbot.onrender.com';
    }
  }
  return '';
}

const API_BASE = resolveApiBase();
const REQUEST_TIMEOUT_MS = 22000;

function _extractHashInitDataRaw() {
  try {
    const hash = window.location.hash || '';
    const m = hash.match(/tgWebAppData=([^&]+)/);
    if (m && m[1]) {
      return decodeURIComponent(m[1]);
    }
  } catch (_) {}
  return '';
}

function _extractUserIdFromInitDataRaw(raw) {
  try {
    if (!raw) return '';
    const sp = new URLSearchParams(raw);
    const uStr = sp.get('user');
    if (uStr) {
      const parsed = JSON.parse(uStr);
      if (parsed && parsed.id) return String(parsed.id);
    }
  } catch (_) {}
  return '';
}

function getInitData() {
  const sdkRaw = window.Telegram?.WebApp?.initData || '';
  if (sdkRaw) return sdkRaw;
  return _extractHashInitDataRaw();
}

function getLiveTelegramUid(initDataRaw = '') {
  try {
    const u = window.Telegram?.WebApp?.initDataUnsafe?.user;
    if (u && u.id) return String(u.id);
    const idFromRaw = _extractUserIdFromInitDataRaw(initDataRaw || getInitData());
    if (idFromRaw) return idFromRaw;
  } catch (_) {}
  return '';
}

function getBotSignedAuth(liveUid = '') {
  try {
    const params = new URLSearchParams(window.location.search);
    const qUid = params.get('uid');
    const qTs = params.get('ts');
    const qSig = params.get('sig');
    if (qUid && qTs && qSig) {
      if (liveUid && qUid !== liveUid) {
        try { sessionStorage.removeItem('klim_tarot_bot_auth'); } catch (_) {}
        return '';
      }
      const token = `${qUid}.${qTs}.${qSig}`;
      try { sessionStorage.setItem('klim_tarot_bot_auth', token); } catch (_) {}
      return token;
    }
    const cached = sessionStorage.getItem('klim_tarot_bot_auth');
    if (cached && cached.split('.').length === 3) {
      const cachedUid = cached.split('.')[0];
      if (liveUid && cachedUid !== liveUid) {
        try { sessionStorage.removeItem('klim_tarot_bot_auth'); } catch (_) {}
        return '';
      }
      return cached;
    }
  } catch (_) {}
  return '';
}

function getFallbackUid(initDataRaw = '') {
  try {
    const live = getLiveTelegramUid(initDataRaw);
    if (live) return live;
    const qs = new URLSearchParams(window.location.search).get('uid');
    if (qs) return qs;
  } catch (_) {}
  return '';
}

async function request(method, path, body = null, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const initData = getInitData();
  const liveUid = getLiveTelegramUid(initData);
  const botAuth = getBotSignedAuth(liveUid);
  const uid = getFallbackUid(initData);

  const headers = {
    'Accept': 'application/json',
  };
  if (initData) {
    headers['Authorization'] = `tma ${initData}`;
    headers['X-Telegram-Init-Data'] = initData;
  }
  // Всегда передаём X-Bot-Auth как резерв при истёкшем initData (убрана взаимная блокировка!)
  if (botAuth) {
    headers['X-Bot-Auth'] = botAuth;
  }
  if (uid) {
    headers['X-Dev-User-Id'] = uid;
  }
  try {
    const u = window.Telegram?.WebApp?.initDataUnsafe?.user;
    if (u && (u.username || u.first_name)) {
      const hint = u.username ? `@${u.username}` : u.first_name;
      headers['X-Client-Hint'] = encodeURIComponent(String(hint).slice(0, 48));
    }
  } catch (_) {}
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }

  const sep = path.includes('?') ? '&' : '?';
  const url = uid && !initData && !botAuth
    ? `${API_BASE}${path}${sep}uid=${encodeURIComponent(uid)}`
    : `${API_BASE}${path}`;

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data.code || data.error || 'http_error';
      err.data = data;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error('Сервер просыпается после паузы — повторите запрос через пару секунд.');
      timeoutErr.name = 'AbortError';
      timeoutErr.code = 'timeout';
      throw timeoutErr;
    }
    if (!err?.status && err instanceof TypeError) {
      const netErr = new Error('Слабое соединение с сервером — проверьте интернет и повторите.');
      netErr.code = 'network_error';
      throw netErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function apiBootstrap() {
  const tzOffset = -new Date().getTimezoneOffset();
  const url = `/api/bootstrap?tzOffset=${encodeURIComponent(tzOffset)}`;
  try {
    return await request('GET', url, null, 26000);
  } catch (err) {
    if (err?.name === 'AbortError' || !err?.status) {
      await new Promise((r) => setTimeout(r, 1200));
      return request('GET', url, null, 28000);
    }
    throw err;
  }
}

export function apiDrawDaily() {
  const tzOffset = -new Date().getTimezoneOffset();
  return request('POST', '/api/draw/daily', { tzOffset });
}

export function apiDrawSpread(payload) {
  return request('POST', '/api/draw/spread', payload);
}

export function apiAskOracle(payload) {
  return request('POST', '/api/draw/oracle', payload);
}

export function apiGetHistory(offset = 0, favoritesOnly = false) {
  return request('GET', `/api/history?offset=${encodeURIComponent(offset)}&favorites=${favoritesOnly ? 1 : 0}`);
}

export function apiUpdateHistoryNote(readingId, outcome, note = undefined, isFavorite = undefined) {
  const payload = {};
  if (outcome !== undefined) payload.outcome = outcome;
  if (note !== undefined) payload.note = note;
  if (isFavorite !== undefined) payload.isFavorite = Boolean(isFavorite);
  return request('PATCH', `/api/history/${encodeURIComponent(readingId)}`, payload);
}

export function apiAskReadingFollowup(readingOrId, question = '') {
  if (readingOrId && typeof readingOrId === 'object') {
    return request('POST', '/api/reading/followup', readingOrId);
  }
  return request('POST', '/api/reading/followup', { readingId: readingOrId, question });
}

export function apiAskNavigator(query) {
  return request('POST', '/api/ai/navigator', { query });
}

export function apiLogFunnel(step, detail = '', sessionId = '') {
  return request('POST', '/api/analytics/funnel', { step, detail, sessionId }, 6000);
}

export function apiLogClicks(clicks = []) {
  return request('POST', '/api/analytics/click', { clicks }, 5000);
}

export function apiGetAdminFunnel(days = 30) {
  return request('GET', `/api/admin/funnel?days=${encodeURIComponent(days)}`);
}

export function apiClearHistory() {
  return request('DELETE', '/api/history');
}

export function apiCompatAnalyze(payload) {
  return request('POST', '/api/compat/analyze', payload);
}

export function apiCalculateMatrix(payload) {
  return request('POST', '/api/matrix/calculate', payload, 24000);
}

export function apiSpinWheel() {
  return request('POST', '/api/wheel/spin', {});
}

export function apiForgeShards() {
  return request('POST', '/api/wheel/forge', {});
}

export function apiGetPaymentPlans() {
  return request('GET', '/api/payments/plans');
}

export function apiPaymentStatus(payload = '') {
  const qs = payload ? `?payload=${encodeURIComponent(String(payload))}` : '';
  return request('GET', `/api/payments/status${qs}`);
}

export function apiCheckPromo(code) {
  return request('POST', '/api/payments/check-promo', { code });
}

export function apiCreateInvoice({ plan, method = 'rub', promoCode = '' }) {
  return request('POST', '/api/payments/create-invoice', { plan, method, promoCode }, 20000);
}
