'use strict';

// Вход в ВК внутри плеера.
//
// Плеер держит собственную сессию ВК в отдельной партиции куки — так же, как это
// делает браузер. Пользователь один раз входит через обычную страницу ВК
// (телефон, почта или QR), после чего доступ уже не истекает: каждый раз, когда
// нужен токен, он берётся из живой сессии через login.vk.ru/?act=web_token.
//
// Почему не просто «вставить токен»: веб-токен ВК живёт ~15 минут и не
// продлевается (проверено: auth.refreshToken выдаёт новый, но тот умирает вместе
// с исходным). Пароль плееру не передаётся — окно входа принадлежит ВК.

const { BrowserWindow, session, shell } = require('electron');
const path = require('node:path');
// Именно promises-версия: у обычного node:fs функции требуют callback, и
// `await fs.rm(путь, { recursive: true })` падал в главном процессе с
// «callback is not a function» (окно ошибки Electron).
const fs = require('node:fs/promises');

// vk.com — единственный клиент, которому ВК отдаёт web_token (остальные
// приложения vkhost заблокированы).
const APP_ID = '6287487';
const LOGIN_URL = 'https://vk.ru/music';
const TOKEN_PAGE = 'https://vk.ru/blank.html';
const TOKEN_URL = `https://login.vk.ru/?act=web_token&version=1&app_id=${APP_ID}`;
const PARTITION = 'persist:vk-session';
const REFRESH_BEFORE_MS = 60_000;

const CHROME_MAJOR = String(process.versions.chrome || '131').split('.')[0];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROME_MAJOR + '.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getVkSession() {
  return session.fromPartition(PARTITION, { cache: true });
}

// Живой ли токен: пробуем audio.get. Код 5 — токен истёк.
//
// ВК отвечает кодом 5 не только на просроченный токен, но и на блокировку
// аккаунта. Это разные вещи: в первом случае помогает новый токен, во втором —
// только восстановление доступа на сайте ВК. Поэтому блокировку вытаскиваем
// отдельно: `ban_info.restore_url` — готовая ссылка на форму восстановления.
async function probeToken(token, fetchImpl = null) {
  if (!token) return { ok: false, code: 5 };
  const url = new URL('https://web.api.vk.ru/method/audio.get');
  url.searchParams.set('count', '1');
  url.searchParams.set('access_token', token);
  url.searchParams.set('v', '5.289');
  url.searchParams.set('client_id', '6287487');
  url.searchParams.set('lang', 'ru');
  const viaSession = typeof fetchImpl === 'function';
  const headers = {
    accept: 'application/json, text/plain, */*',
    origin: 'https://vk.com',
    referer: 'https://vk.com/',
  };
  if (!viaSession) {
    headers['user-agent'] = UA;
    headers['accept-language'] = 'ru-RU,ru;q=0.9,en;q=0.8';
  }
  try {
    const response = await (viaSession ? fetchImpl : fetch)(url, { headers });
    const data = await response.json();
    if (data.error) {
      const ban = data.error.ban_info || null;
      return {
        ok: false,
        code: data.error.error_code,
        message: data.error.error_msg,
        blocked: Boolean(ban),
        restoreUrl: ban?.restore_url || null,
      };
    }
    return { ok: true, total: data.response?.count ?? 0 };
  } catch (error) {
    return { ok: false, code: 0, message: String(error?.message || error) };
  }
}

const TOKEN_SCRIPT = `fetch(${JSON.stringify(TOKEN_URL)}, { credentials: 'include' })
  .then((r) => r.json())
  .then((j) => JSON.stringify({
    type: j.type,
    info: j.error_info || null,
    token: j.data && j.data.access_token ? j.data.access_token : null,
    expires: j.data && j.data.expires ? j.data.expires : null,
    userId: j.data && j.data.user_id ? j.data.user_id : null,
  }))
  .catch((e) => JSON.stringify({ type: 'fetch-error', info: String((e && e.message) || e) }))`;

class VkLogin {
  constructor({ userDataDir, onStatus } = {}) {
    this.userDataDir = userDataDir;
    this.onStatus = onStatus || (() => {});
    this.token = null;
    this.expiresAt = 0;
    this.userId = null;
    this.refreshing = null;
    this.loginWindow = null;
    this.loginResolve = null;
    // Последняя проверка доступа и кэш блокировки: ВК отвечает кодом 5 с
    // ban_info, и это надо показать один раз, а не спрашивать заново.
    this.lastProbe = null;
    this.lastBlocked = null;
    this.blockedUntil = 0;
    this.session = getVkSession();
    // Один и тот же браузерный UA у окна входа, у session.fetch и у запросов
    // к API: с настоящей версией Chromium из Electron, без Electron и имени
    // приложения. Иначе ВК видит несоответствие UA и TLS/client hints.
    try { this.session.setUserAgent(UA, 'ru-RU,ru;q=0.9,en;q=0.8'); } catch { /* старый Electron */ }
    // Запросы через сетевой стек Chromium с куками этой сессии: выглядят так
    // же, как запросы самой страницы ВК (TLS, HTTP/2, client hints, sec-fetch).
    this.httpFetch = (url, options = {}) => this.session.fetch(url, { credentials: 'include', ...options });
    this.sessionPath = path.join(userDataDir || '', 'vk-session');
  }

  // Есть ли уже сессия на диске (пользователь входил раньше).
  // Именно авторизационные куки: обычные remixlang/remixua ВК ставит и без входа.
  async restore() {
    try {
      return (await this.#hasSessionCookie()) ? 'restored' : 'empty';
    } catch {
      return 'empty';
    }
  }

  async #hasSessionCookie() {
    const AUTH_COOKIES = /^(remixsid|remixsid6|remixwebtoken|remixsuid|remixuid)$/;
    const cookies = await this.session.cookies.get({});
    return cookies.some((cookie) => AUTH_COOKIES.test(cookie.name) && String(cookie.value || '').length > 8);
  }

  // Скрытое окно на vk.ru: только из него ВК отдаёт web_token — endpoint
  // проверяет origin, а куки должны прикладываться автоматически.
  // Окно временное: иначе оно считается открытым и не даёт приложению закрыться.
  async #readToken() {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { session: this.session, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    });
    win.webContents.setUserAgent(UA);
    try {
      win.loadURL(TOKEN_PAGE).catch(() => {});

      // Ждём, пока страница действительно станет vk.ru: иначе origin другой и ВК
      // ответит wrong origin.
      const deadline = Date.now() + 15_000;
      let origin = '';
      while (Date.now() < deadline) {
        origin = await win.webContents.executeJavaScript('location.origin').catch(() => '');
        if (origin === 'https://vk.ru') break;
        if (win.isDestroyed()) return { type: 'window-closed' };
        await sleep(250);
      }
      if (origin !== 'https://vk.ru') return { type: 'page-error', info: origin || 'no-origin' };

      const raw = await win.webContents.executeJavaScript(TOKEN_SCRIPT, false).catch((error) => JSON.stringify({ type: 'js-error', info: String(error?.message || error) }));
      try {
        return JSON.parse(raw);
      } catch {
        return { type: 'parse-error', info: String(raw).slice(0, 120) };
      }
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  // Свежий токен из сессии. Результат кэшируется до истечения.
  //
  // Основной путь — обычный HTTP-запрос из main-процесса с куками сессии:
  // скрытое окно ради одного fetch поднимает целый renderer, и при сбое DNS
  // внутри окна (`ERR_NAME_NOT_RESOLVED`) токен не читался, хотя сессия живая.
  // Окно остаётся запасным вариантом, если ВК перестанет принимать куки извне.
  async ensureToken({ force = false } = {}) {
    if (!force && this.token && Date.now() < this.expiresAt - REFRESH_BEFORE_MS) {
      return { ok: true, cached: true, token: this.token };
    }
    // Блокировку не перепроверяем на каждый запрос настроек: ВК не разблокирует
    // аккаунт за секунду, а лишние запросы к API ни к чему. Через минуту — можно.
    if (!force && this.blockedUntil > Date.now()) {
      return this.lastBlocked;
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      let result = await this.#readTokenFromCookies();
      if (!result?.token) result = await this.#readToken();
      if (!result?.token) {
        this.token = null;
        this.expiresAt = 0;
        return { ok: false, reason: result?.info || result?.type || 'unknown' };
      }
      const probe = await probeToken(result.token, this.httpFetch);
      if (!probe.ok) {
        this.token = null;
        this.expiresAt = 0;
        // Блокировка — не повод сбрасывать сессию: после восстановления доступа
        // тот же вход заработает без повторной авторизации. Отдаём её наружу,
        // чтобы UI сказал правду, а не «Не подключён».
        this.lastProbe = probe;
        const blockedResult = {
          ok: false,
          reason: 'token-rejected',
          code: probe.code,
          blocked: Boolean(probe.blocked),
          restoreUrl: probe.restoreUrl || null,
          message: probe.message || null,
        };
        // Запоминаем блокировку на минуту, чтобы getSettings не дёргал ВК при
        // каждом открытии окна. force (кнопка «проверить») это кэш обходит.
        if (probe.blocked) {
          this.lastBlocked = blockedResult;
          this.blockedUntil = Date.now() + 60_000;
        }
        return blockedResult;
      }
      this.lastProbe = probe;
      this.blockedUntil = 0;
      this.lastBlocked = null;
      this.token = result.token;
      this.expiresAt = Number(result.expires) * 1000 || Date.now() + 10 * 60_000;
      this.userId = result.userId || null;
      return { ok: true, token: this.token, total: probe.total, expiresAt: this.expiresAt };
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  // Токен через session.fetch: куки сессии прикладываются автоматически,
  // запрос идёт из Chromium (не из Node fetch с вручную скопированным Cookie).
  async #readTokenFromCookies() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await this.httpFetch(TOKEN_URL, {
        signal: controller.signal,
        headers: {
          accept: 'application/json, text/plain, */*',
          origin: 'https://vk.ru',
          referer: 'https://vk.ru/',
          'sec-fetch-site': 'same-site',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        },
      });
      if (!response.ok) return { type: 'http-error', info: `HTTP ${response.status}` };
      const data = await response.json();
      if (!data?.data?.access_token) {
        return { type: data?.type || 'no-token', info: data?.error_info || null };
      }
      return {
        type: data.type,
        info: data.error_info || null,
        token: data.data.access_token,
        expires: data.data.expires || null,
        userId: data.data.user_id || null,
      };
    } catch (error) {
      return { type: 'fetch-error', info: String(error?.message || error) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Открывает окно входа ВК. Обещание резолвится, когда сессия станет живой
  // (или окно закроют).
  async login() {
    if (this.loginResolve) return { ok: false, reason: 'already-open' };
    this.token = null;
    this.expiresAt = 0;

    const win = new BrowserWindow({
      width: 520,
      height: 760,
      minWidth: 420,
      minHeight: 560,
      show: false,
      autoHideMenuBar: true,
      title: 'Вход ВКонтакте',
      backgroundColor: '#ffffff',
      webPreferences: { session: this.session, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setUserAgent(UA);
    // ВК открывает вспомогательные окна (подтверждение, помощь) — грузим внутри.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\/([a-z0-9-]+\.)?vk\.(ru|com)\//.test(url)) {
        win.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    this.loginWindow = win;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        this.loginResolve = null;
        clearInterval(timer);
        resolve(payload);
      };
      this.loginResolve = finish;

      win.once('ready-to-show', () => win.show());

      // Проверяем сессию после загрузок и по таймеру: VK ID может не менять URL.
      // Не чаще раза в 5 секунд: раньше окно входа могло дёргать web_token и
      // audio.get каждые 1.8 секунды, и ВК принимал это за подозрительную
      // активность (аккаунт уходил в заморозку). Пока идёт проверка, новую не
      // запускаем; одна проверка — не больше двух запросов.
      let lastCheck = 0;
      let checking = false;
      // Если токен не приняли (например, ВК ждёт подтверждения входа), не
      // просим новый каждые 5 секунд: выдерживаем паузу, чтобы не выглядеть
      // как перебор.
      let nextAttemptAt = 0;
      const check = async () => {
        if (settled || checking) return;
        if (Date.now() < nextAttemptAt) return;
        if (Date.now() - lastCheck < 5000) return;
        lastCheck = Date.now();
        checking = true;
        try {
          // Пока нет сессионной куки, ВК всё равно ответит unauthorized — незачем
          // открывать скрытое окно и тратить запросы.
          if (!(await this.#hasSessionCookie())) return;
          const result = await this.ensureToken({ force: true });
          if (result.ok) {
            finish({ ok: true, total: result.total });
            if (!win.isDestroyed()) win.close();
          } else if (result.blocked) {
            // Вход есть, но ВК музыку закрыл. Окно не держим: человеку нужен
            // сайт ВК, а не повторный ввод пароля.
            finish({ ok: false, blocked: true, restoreUrl: result.restoreUrl || null, message: result.message || null });
            if (!win.isDestroyed()) win.close();
          } else if (result.reason === 'token-rejected') {
            nextAttemptAt = Date.now() + 20_000;
            this.onStatus({ stage: 'probe-failed', code: result.code });
          }
        } catch { /* страница ещё не готова — ждём следующий тик */ }
        finally { checking = false; }
      };

      // Проверяем сессию после загрузок и по таймеру: VK ID может не менять URL.
      win.webContents.on('did-finish-load', () => setTimeout(check, 1200));
      const timer = setInterval(() => { if (!win.isDestroyed()) check(); }, 5000);

      win.on('closed', () => {
        this.loginWindow = null;
        finish({ ok: false, reason: 'closed' });
      });

      win.loadURL(LOGIN_URL).catch(() => {});
    });
  }

  close() {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) this.loginWindow.close();
  }

  // Выход: убираем сессию целиком, чтобы ВК действительно забыл вход.
  async clear() {
    this.close();
    try {
      await this.session.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] });
    } catch { /* чистим что получилось */ }
    try {
      await fs.rm(this.sessionPath, { recursive: true, force: true });
    } catch { /* папки может не быть */ }
    this.token = null;
    this.expiresAt = 0;
    this.userId = null;
    this.lastProbe = null;
    this.lastBlocked = null;
    this.blockedUntil = 0;
  }

  // Сохранённый токен из файла (для обратной совместимости с ручной вставкой).
  // Используется, только если сессии нет.
  async ensureTokenOrFile(fallbackToken) {
    const live = await this.ensureToken();
    if (live.ok) return live;
    if (fallbackToken) {
      const probe = await probeToken(fallbackToken, this.httpFetch);
      if (probe.ok) return { ok: true, token: fallbackToken, total: probe.total, fromFile: true };
    }
    return live;
  }
}

module.exports = { VkLogin, probeToken };
