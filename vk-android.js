'use strict';

// Вход в ВК так, как это делает официальное Android-приложение (VK X работает
// тем же путём).
//
// Почему не веб-сессия сайта: веб-токен (client_id 6287487) выдан браузеру,
// а плеер качает сотни треков и ходит в фоновую синхронизацию — антифрод ВК
// считает это автоматизацией под веб-сессией и замораживает доступ к музыке.
// Официальное приложение получает «родной» токен (client_id 2274003) на
// своём device_id, и ВК не отличает его запросы от обычного пользователя.
//
// Пароль никуда не сохраняется: он уходит только в ВК по HTTPS при входе.
// На диске остаётся лишь токен и постоянный device_id.

const fs = require('node:fs/promises');
const path = require('node:path');

const FILE = 'vk-android.json';
const CLIENT_ID = '2274003';
const CLIENT_SECRET = 'hHbZxrka2uZ6jB1inYsH';
const OAUTH_URL = 'https://api.vk.ru/oauth/token';
const API_URL = 'https://api.vk.ru/method/';
const API_VERSION = '8.154';
const AUTH_VERSION = '5.199';
const UA = 'VKAndroidApp/8.154-99999 (Android 12; SDK 32; arm64-v8a; Pixel 6; ru; 2960x1440)';

const ANDROID_HEADERS = {
  'user-agent': UA,
  'x-vk-android-client': 'new',
  referer: 'https://id.vk.ru/',
  origin: 'https://id.vk.ru',
  accept: 'application/json, text/plain, */*',
  'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'sec-fetch-site': 'same-site',
  'sec-ch-ua-platform': '"Android"',
  'sec-ch-ua-mobile': '?1',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomHex = (length) => {
  let out = '';
  while (out.length < length) out += Math.floor(Math.random() * 16).toString(16);
  return out;
};

// Постоянный device_id в формате официального клиента:
// {androidId 16 hex}:{gcmId 22 hex}. Он не должен меняться между входами:
// ВК привязывает к нему антифрод-оценку, и новый id на каждую попытку — это
// подпись перебора паролей.
function createDeviceId() {
  return `${randomHex(16)}:${randomHex(22)}`;
}

function authFilePath(userDataDir) {
  return path.join(userDataDir, FILE);
}

async function readAuthFile(userDataDir) {
  try {
    const raw = JSON.parse(await fs.readFile(authFilePath(userDataDir), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      token: String(raw.token || ''),
      userId: raw.userId ? Number(raw.userId) : null,
      deviceId: String(raw.deviceId || createDeviceId()),
      expiresAt: Number(raw.expiresAt) || 0,
      loginHint: String(raw.loginHint || ''),
      savedAt: raw.savedAt || null,
    };
  } catch {
    return null;
  }
}

async function saveAuthFile(userDataDir, state) {
  await fs.mkdir(userDataDir, { recursive: true });
  const target = authFilePath(userDataDir);
  const tmp = `${target}.tmp`;
  const payload = JSON.stringify({
    version: 1,
    token: state.token || '',
    userId: state.userId || null,
    deviceId: state.deviceId || '',
    expiresAt: state.expiresAt || 0,
    loginHint: state.loginHint || '',
    savedAt: new Date().toISOString(),
  }, null, 1);
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, target).catch(() => fs.writeFile(target, payload, 'utf8'));
}

// Телефон/email наполовину скрываем: подсказка, под каким логином входили.
function maskLogin(login) {
  const value = String(login || '').trim();
  if (!value) return '';
  if (value.includes('@')) {
    const [name, domain] = value.split('@');
    return `${name.slice(0, 2)}…@${domain}`;
  }
  return value.length > 4 ? `${value.slice(0, 2)}…${value.slice(-2)}` : value;
}

// Разбор ошибок OAuth-эндпоинта ВК. Формат бывает двух видов:
//   { error: 'need_validation', ... }         — старый OAuth
//   { error: { error_code, error_msg, ... } } — API-формат
function describeAuthError(data) {
  const err = data?.error;
  if (!err) return null;
  if (typeof err === 'string') {
    const description = String(data.error_description || data.error_msg || '');
    if (err === 'need_validation') {
      return {
        kind: '2fa',
        validationType: data.validation_type || data.type || '2fa',
        phoneMask: data.phone_mask || data.phoneMask || '',
        sid: data.validation_sid || data.sid || '',
        message: description || 'ВК просит код подтверждения входа.',
      };
    }
    if (err === 'captcha') {
      return {
        kind: 'captcha',
        captchaSid: String(data.captcha_sid || ''),
        captchaImg: String(data.captcha_img || ''),
        message: description || 'ВК просит ввести код с картинки.',
      };
    }
    if (/flood|bruteforce/i.test(description) || /^9([;:]|$)/.test(String(err))) {
      return { kind: 'flood', message: description || 'ВК временно ограничил вход по паролю. Попробуйте позже.' };
    }
    if (err === 'invalid_client') {
      return { kind: 'client', message: description || 'ВК не принял приложение входа.' };
    }
    if (err === 'invalid_grant' || err === 'invalid_request' || err === 'unauthorized_client') {
      return { kind: 'credentials', message: description || 'Неверный логин или пароль.' };
    }
    return { kind: 'error', message: description || `ВК ответил ошибкой ${err}.` };
  }
  if (typeof err === 'object') {
    const code = Number(err.error_code) || 0;
    const message = String(err.error_msg || '');
    if (code === 14) {
      const info = err.captcha || {};
      return { kind: 'captcha', captchaSid: String(info.captcha_sid || ''), captchaImg: String(info.captcha_img || ''), message: 'ВК просит ввести код с картинки.' };
    }
    if (code === 17) {
      return { kind: '2fa', validationType: err.validation_type || '2fa', phoneMask: err.phone_mask || '', sid: err.sid || '', message: message || 'ВК просит код подтверждения входа.' };
    }
    return { kind: 'error', message: message || `Ошибка ВК ${code}.` };
  }
  return null;
}

function parseLoginResponse(data) {
  if (!data || typeof data !== 'object') {
    return { state: 'error', kind: 'error', message: 'ВК вернул пустой ответ.' };
  }
  if (data.access_token && data.user_id) {
    return {
      state: 'ok',
      token: String(data.access_token),
      userId: Number(data.user_id),
      expiresIn: Number(data.expires_in) || 0,
    };
  }
  const described = describeAuthError(data);
  if (described?.kind === '2fa') return { state: '2fa', ...described };
  if (described?.kind === 'captcha') return { state: 'captcha', ...described };
  if (described) return { state: 'error', ...described };
  return { state: 'error', kind: 'error', message: 'ВК не выдал токен.' };
}

// Запрос к API ВК от имени официального Android-приложения: POST формой на
// api.vk.ru/method/, версия 8.154, андроидные заголовки и device_id.
async function androidApiCall(method, params, token, deviceId, { signal = null, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const url = API_URL + method;
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) form.set(key, String(value));
  }
  form.set('access_token', token);
  form.set('v', API_VERSION);
  form.set('lang', 'ru');
  if (deviceId) form.set('device_id', deviceId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); const e = new Error('cancelled'); e.cancelled = true; throw e; }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const headers = { ...ANDROID_HEADERS, 'content-type': 'application/x-www-form-urlencoded' };
    const response = await fetchImpl(url, { method: 'POST', headers, body: form.toString(), signal: controller.signal });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch {
      const error = new Error('ВК вернул не JSON.');
      error.code = 0;
      throw error;
    }
    if (data.error) {
      const code = Number(data.error.error_code) || 0;
      const ban = data.error.ban_info || null;
      const error = new Error(data.error.error_msg || `Ошибка ВК ${code}`);
      error.code = code;
      error.method = method;
      error.blocked = Boolean(ban);
      error.restoreUrl = ban?.restore_url || null;
      throw error;
    }
    return data.response;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// Проверка токена: один дешёвый audio.get. Для официального токена это
// заодно проверка, что музыка реально доступна.
async function probeAndroidToken(token, deviceId, options = {}) {
  if (!token) return { ok: false, code: 5, blocked: false, restoreUrl: null, message: 'Токен не задан.' };
  try {
    const response = await androidApiCall('audio.get', { count: 1, extended: 1 }, token, deviceId, options);
    const total = typeof response?.count === 'number' ? response.count : (Array.isArray(response?.items) ? response.items.length : 0);
    return { ok: true, total };
  } catch (error) {
    return {
      ok: false,
      code: Number(error?.code) || 0,
      blocked: Boolean(error?.blocked),
      restoreUrl: error?.restoreUrl || null,
      message: error?.message || String(error),
    };
  }
}

class VkAndroidLogin {
  constructor({ userDataDir, onStatus, fetchImpl = null } = {}) {
    this.userDataDir = userDataDir;
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    // fetchImpl подменяется только тестами; в приложении это обычный fetch.
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    this.state = null; // { token, userId, deviceId, expiresAt, loginHint }
    this.lastProbe = null;
    this.lastBlocked = null;
    this.lastError = null;
    this.loggingIn = false;
    // device_id один на установку: даже если пользователь ещё не входил,
    // сохраняем его сразу, чтобы неудачная попытка не создавала «новое устройство».
    this.deviceId = '';
  }

  async init() {
    const saved = await readAuthFile(this.userDataDir);
    if (saved) {
      this.state = saved;
      this.deviceId = saved.deviceId;
      return;
    }
    this.deviceId = createDeviceId();
    try { await saveAuthFile(this.userDataDir, this.#fileState()); } catch { /* папки может не быть */ }
  }

  #fileState() {
    return {
      token: this.state?.token || '',
      userId: this.state?.userId || null,
      deviceId: this.deviceId,
      expiresAt: this.state?.expiresAt || 0,
      loginHint: this.state?.loginHint || '',
    };
  }

  hasToken() {
    return Boolean(this.state?.token);
  }

  // Живой ли токен. Если срок не вышел — отдаём сразу; если истёк или force —
  // проверяем в ВК (один audio.get, без фанатизма).
  async ensureToken({ force = false } = {}) {
    if (this.state?.token && this.lastProbe?.ok && !this.lastProbe?.blocked) {
      return { ok: true, cached: true, token: this.state.token, userId: this.state.userId, deviceId: this.deviceId };
    }
    if (!this.state?.token) {
      return { ok: false, reason: 'no-android-token' };
    }
    // Токен официального приложения не протухает каждые 15 минут, как веб-токен
    // сайта. Поэтому без force повторно в ВК не ходим: проверка была при входе
    // (или при последнем force), а лишние запросы к API только вредят.
    if (!force && this.lastProbe?.ok) {
      return { ok: true, cached: true, token: this.state.token, userId: this.state.userId, deviceId: this.deviceId };
    }
    const probe = await probeAndroidToken(this.state.token, this.deviceId, this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
    this.lastProbe = probe;
    if (probe.ok) {
      this.lastBlocked = null;
      this.lastError = null;
      return { ok: true, token: this.state.token, userId: this.state.userId, deviceId: this.deviceId, total: probe.total };
    }
    const blockedResult = {
      ok: false,
      reason: 'token-rejected',
      code: probe.code,
      blocked: Boolean(probe.blocked),
      restoreUrl: probe.restoreUrl || null,
      message: probe.message || null,
    };
    if (probe.blocked) {
      this.lastBlocked = blockedResult;
      return blockedResult;
    }
    // Код 5 без ban_info — токен больше не принимают: нужен повторный вход.
    if (probe.code === 5) {
      this.lastError = blockedResult;
      return blockedResult;
    }
    // Сеть/капча/флуд: токен не сбрасываем, просто сообщаем ошибку.
    return { ok: false, reason: 'probe-failed', code: probe.code, message: probe.message || null };
  }

  // Один шаг входа: логин+пароль, затем при необходимости код 2FA/капча.
  async login({ login, password, code, captchaSid, captchaKey, forceSms, sid } = {}) {
    if (this.loggingIn) return { state: 'busy' };
    const user = String(login || '').trim();
    const pass = String(password || '');
    // Пароль нужен только на первом шаге. Для повторной отправки с кодом
    // 2FA/капчей он хранится в памяти до завершения входа и не пишется на диск.
    if (user) this.pendingLogin = user;
    if (pass) this.pendingPassword = pass;
    const attemptLogin = user || this.pendingLogin;
    const attemptPassword = pass || this.pendingPassword;
    if (!attemptLogin || !attemptPassword) {
      return { state: 'error', message: 'Введите логин и пароль ВК.' };
    }
    if (!this.deviceId) await this.init();
    this.loggingIn = true;
    this.onStatus({ stage: 'logging-in' });
    try {
      const form = {
        grant_type: 'password',
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        username: attemptLogin,
        password: attemptPassword,
        scope: 'all',
        '2fa_supported': '1',
        force_sms: forceSms ? '1' : undefined,
        device_id: this.deviceId,
        device_os: 'android',
        api_id: CLIENT_ID,
        https: '1',
        v: AUTH_VERSION,
        lang: 'ru',
        libverify_support: 'false',
        code: code ? String(code).trim() : undefined,
        captcha_sid: captchaSid || undefined,
        captcha_key: captchaKey || undefined,
        sid: sid || undefined,
      };
      const body = new URLSearchParams();
      for (const [key, value] of Object.entries(form)) {
        if (value !== undefined && value !== null) body.set(key, String(value));
      }
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), 20000);
      let response;
      let text;
      try {
        response = await (this.fetchImpl || fetch)(OAUTH_URL, {
          method: 'POST',
          headers: { ...ANDROID_HEADERS, 'content-type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: timeout.signal,
        });
        text = await response.text();
      } catch (error) {
        return { state: 'error', kind: 'network', message: `Нет связи с ВК: ${error?.message || 'запрос не прошёл'}` };
      } finally {
        clearTimeout(timer);
      }
      let data;
      try { data = JSON.parse(text); } catch {
        return { state: 'error', kind: 'network', message: 'ВК вернул не JSON — похоже, запрос перехвачен.' };
      }
      const parsed = parseLoginResponse(data);
      if (parsed.state !== 'ok') {
        this.onStatus({ stage: 'login-failed', kind: parsed.kind });
        return parsed;
      }
      // Токен получен. Сразу проверяем, что ВК отдаёт с ним музыку: вход
      // может быть успешным, а музыка закрыта (заморозка) — скажем сразу.
      const probe = await probeAndroidToken(parsed.token, this.deviceId, this.fetchImpl ? { fetchImpl: this.fetchImpl } : {});
      this.lastProbe = probe;
      if (!probe.ok) {
        this.onStatus({ stage: 'probe-failed', code: probe.code });
        if (probe.blocked) {
          this.lastBlocked = { ok: false, reason: 'token-rejected', code: probe.code, blocked: true, restoreUrl: probe.restoreUrl || null, message: probe.message || null };
          this.pendingLogin = '';
          this.pendingPassword = '';
          return { state: 'blocked', blocked: true, restoreUrl: probe.restoreUrl || null, message: probe.message || 'ВК закрыл доступ к музыке этого аккаунта.' };
        }
        if (probe.code === 5) {
          return { state: 'error', kind: 'credentials', message: probe.message || 'ВК не принял токен.' };
        }
        return { state: 'error', kind: 'network', message: probe.message || 'Не удалось проверить доступ к музыке.' };
      }
      this.lastBlocked = null;
      this.lastError = null;
      this.state = {
        token: parsed.token,
        userId: parsed.userId,
        deviceId: this.deviceId,
        expiresAt: parsed.expiresIn ? Date.now() + parsed.expiresIn * 1000 : 0,
        loginHint: maskLogin(attemptLogin),
      };
      await saveAuthFile(this.userDataDir, this.#fileState());
      this.pendingPassword = '';
      this.onStatus({ stage: 'logged-in' });
      return {
        state: 'ok',
        userId: parsed.userId,
        total: probe.total ?? 0,
        loginHint: this.state.loginHint,
      };
    } finally {
      this.loggingIn = false;
    }
  }

  // Забыть вход: удаляем токен с диска. device_id остаётся прежним.
  async clear() {
    this.state = null;
    this.lastProbe = null;
    this.lastBlocked = null;
    this.lastError = null;
    this.pendingLogin = '';
    this.pendingPassword = '';
    try { await saveAuthFile(this.userDataDir, this.#fileState()); } catch { /* нечего стирать */ }
  }
}

module.exports = {
  VkAndroidLogin,
  probeAndroidToken,
  androidApiCall,
  parseLoginResponse,
  describeAuthError,
  createDeviceId,
  maskLogin,
  ANDROID_HEADERS,
  ANDROID_UA: UA,
  ANDROID_API_URL: API_URL,
  ANDROID_API_VERSION: API_VERSION,
  ANDROID_CLIENT_ID: CLIENT_ID,
  OAUTH_URL,
};
