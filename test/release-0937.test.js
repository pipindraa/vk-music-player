'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const {
  VkAndroidLogin, probeAndroidToken, parseLoginResponse, createDeviceId, maskLogin,
  ANDROID_HEADERS, ANDROID_UA, ANDROID_CLIENT_ID, ANDROID_API_VERSION, OAUTH_URL,
} = require('../vk-android');

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
    arrayBuffer: async () => Buffer.from(JSON.stringify(data)),
    headers: { get: () => 'application/json' },
  };
}

test('ВК 0.9.37: Android-вход шлёт пароль в официальном формате ВК и не хранит его', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-android-'));
  try {
    const seen = [];
    const fetchImpl = async (url, options = {}) => {
      seen.push({ url: String(url), options });
      if (String(url) === OAUTH_URL) {
        return jsonResponse({ access_token: 'vk1.a.APPTOKEN', user_id: 4242, expires_in: 86400 });
      }
      if (String(url).includes('/method/audio.get')) {
        return jsonResponse({ response: { count: 7, items: [{ id: 1, owner_id: 4242 }] } });
      }
      throw new Error('unexpected url ' + url);
    };
    const login = new VkAndroidLogin({ userDataDir: dir, fetchImpl });
    await login.init();
    assert.equal(login.hasToken(), false);

    const result = await login.login({ login: '+79990001122', password: 'secret-pass' });
    assert.equal(result.state, 'ok');
    assert.equal(result.userId, 4242);
    assert.equal(result.total, 7);
    assert.equal(login.hasToken(), true);

    // Пароль ушёл в ВК формой с client_id официального Android-приложения.
    const auth = seen.find((call) => call.url === OAUTH_URL);
    assert.ok(auth, 'запрос на oauth/token');
    assert.equal(auth.options.method, 'POST');
    const form = new URLSearchParams(auth.options.body);
    assert.equal(form.get('grant_type'), 'password');
    assert.equal(form.get('client_id'), ANDROID_CLIENT_ID);
    assert.equal(form.get('client_secret'), 'hHbZxrka2uZ6jB1inYsH');
    assert.equal(form.get('username'), '+79990001122');
    assert.equal(form.get('password'), 'secret-pass');
    assert.equal(form.get('scope'), 'all');
    assert.equal(form.get('device_id'), login.deviceId);
    assert.equal(auth.options.headers['user-agent'], ANDROID_UA);
    assert.equal(auth.options.headers['x-vk-android-client'], 'new');
    assert.equal(auth.options.headers.origin, 'https://id.vk.ru');
    assert.match(login.deviceId, /^[0-9a-f]{16}:[0-9a-f]{22}$/);

    // Проверка токена — audio.get на api.vk.ru с версией 8.154 и device_id.
    const probe = seen.find((call) => call.url.includes('/method/audio.get'));
    assert.ok(probe);
    assert.equal(probe.options.method, 'POST');
    assert.equal(probe.options.headers['x-vk-android-client'], 'new');
    const probeForm = new URLSearchParams(probe.options.body);
    assert.equal(probeForm.get('access_token'), 'vk1.a.APPTOKEN');
    assert.equal(probeForm.get('v'), ANDROID_API_VERSION);
    assert.equal(probeForm.get('device_id'), login.deviceId);
    assert.equal(probeForm.get('count'), '1');

    // На диске — только токен, device_id и подсказка логина; пароля нет.
    const stored = await fs.readFile(path.join(dir, 'vk-android.json'), 'utf8');
    assert.ok(!stored.includes('secret-pass'));
    assert.ok(stored.includes('vk1.a.APPTOKEN'));
    assert.ok(stored.includes(login.deviceId));
    assert.ok(stored.includes(maskLogin('+79990001122')));
    assert.doesNotMatch(stored, /\+79990001122/);

    // Повторный запуск: вход и device_id сохраняются, device_id не меняется.
    const again = new VkAndroidLogin({ userDataDir: dir, fetchImpl });
    await again.init();
    assert.equal(again.hasToken(), true);
    assert.equal(again.state.userId, 4242);
    assert.equal(again.deviceId, login.deviceId);
    // После перезапуска токен один раз проверяется в ВК, дальше берётся из кэша.
    const first = await again.ensureToken();
    assert.equal(first.ok, true);
    assert.equal(first.token, 'vk1.a.APPTOKEN');
    const cached = await again.ensureToken();
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.equal(cached.token, 'vk1.a.APPTOKEN');

    // Выход стирает токен, но не device_id.
    await again.clear();
    assert.equal(again.hasToken(), false);
    const third = new VkAndroidLogin({ userDataDir: dir, fetchImpl });
    await third.init();
    assert.equal(third.hasToken(), false);
    assert.equal(third.deviceId, login.deviceId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ВК 0.9.37: 2FA, капча, флуд и блокировка разбираются по-человечески', async () => {
  // need_validation с phone_mask и validation_type.
  const twofa = parseLoginResponse({
    error: 'need_validation',
    error_description: 'Need validation',
    validation_type: '2fa_sms',
    phone_mask: '+7 *** ***-12-34',
    validation_sid: 'sid-1',
  });
  assert.equal(twofa.state, '2fa');
  assert.equal(twofa.validationType, '2fa_sms');
  assert.equal(twofa.phoneMask, '+7 *** ***-12-34');
  assert.equal(twofa.sid, 'sid-1');

  // Капча в API-формате.
  const captcha = parseLoginResponse({
    error: { error_code: 14, error_msg: 'Captcha needed', captcha: { captcha_sid: 'cap1', captcha_img: 'https://x/c.png' } },
  });
  assert.equal(captcha.state, 'captcha');
  assert.equal(captcha.captchaSid, 'cap1');
  assert.equal(captcha.captchaImg, 'https://x/c.png');

  // Флуд-контроль (ошибка 9) — не «неверный пароль», а «попробуйте позже».
  const flood = parseLoginResponse({ error: '9;Flood control', error_description: 'Too many attempts' });
  assert.equal(flood.state, 'error');
  assert.equal(flood.kind, 'flood');
  assert.ok(flood.message.length > 0);

  // Неверный пароль.
  const bad = parseLoginResponse({ error: 'invalid_grant', error_description: 'Invalid username or password' });
  assert.equal(bad.state, 'error');
  assert.equal(bad.kind, 'credentials');

  // Блокировка: ban_info в ответе API.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-ban-'));
  try {
    const fetchImpl = async (url, options = {}) => {
      const form = new URLSearchParams(options.body);
      if (String(url) === OAUTH_URL) {
        if (form.get('code') !== '12345') {
          return jsonResponse({ error: 'need_validation', validation_type: '2fa', phone_mask: '+7 ***' });
        }
        return jsonResponse({ access_token: 'tok', user_id: 1, expires_in: 3600 });
      }
      // Проверка токена после входа: ВК закрыл музыку (ban_info).
      return jsonResponse({
        error: {
          error_code: 5,
          error_msg: 'User authorization failed',
          ban_info: { restore_url: 'https://vk.ru/restore?x=1' },
        },
      });
    };
    const login = new VkAndroidLogin({ userDataDir: dir, fetchImpl });
    await login.init();
    const step1 = await login.login({ login: '79990001122', password: 'p' });
    assert.equal(step1.state, '2fa');
    assert.equal(login.hasToken(), false);

    // Второй шаг: пароль берётся из памяти формы, с кодом 2FA.
    const step2 = await login.login({ code: '12345' });
    assert.equal(step2.state, 'blocked');
    assert.equal(step2.blocked, true);
    assert.equal(step2.restoreUrl, 'https://vk.ru/restore?x=1');
    assert.equal(login.hasToken(), false, 'заблокированный токен не сохраняем');
    // Ошибка сети/таймаут — понятное сообщение.
    const offline = new VkAndroidLogin({
      userDataDir: dir,
      fetchImpl: async () => { throw new Error('ECONNRESET'); },
    });
    await offline.init();
    const net = await offline.login({ login: 'x', password: 'y' });
    assert.equal(net.state, 'error');
    assert.match(net.message, /Нет связи с ВК/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ВК 0.9.37: синхронизация в Android-режиме ходит на api.vk.ru с v=8.154 и device_id', async () => {
  const http = require('node:http');
  const { VkSync } = require('../vk-sync');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-android-sync-'));
  const library = path.join(dir, 'library');
  const userData = path.join(dir, 'userdata');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.startsWith('/method/audio.get')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ response: { count: 1, items: [{ id: 1, owner_id: 7, artist: 'A', title: 'B', duration: 10, date: 1, url: '' }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ response: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/method/`;
    const sync = new VkSync({
      libraryRoot: library,
      userDataDir: userData,
      apiBase: 'https://example.invalid/never',
      androidDeviceId: '0123456789abcdef:0123456789abcdef012345',
      androidApiBase: base,
    });
    const list = await sync.listAudio('vk1.a.TOKEN');
    assert.equal(list.length, 1);
    const call = seen.find((item) => item.url.startsWith('/method/audio.get'));
    assert.ok(call, 'audio.get ушёл на Android-адрес');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['x-vk-android-client'], 'new');
    assert.match(call.headers['user-agent'], /^VKAndroidApp\/8\.154/);
    const body = new URLSearchParams(call.body);
    assert.equal(body.get('access_token'), 'vk1.a.TOKEN');
    assert.equal(body.get('v'), '8.154');
    assert.equal(body.get('device_id'), '0123456789abcdef:0123456789abcdef012345');
    assert.equal(body.get('lang'), 'ru');
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ВК 0.9.37: основной вход — официальное приложение, сессия сайта и токен остались запасными', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const preload = await fs.readFile(path.join(root, 'preload.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');
  const android = await fs.readFile(path.join(root, 'vk-android.js'), 'utf8');

  // Android-вход проверяется первым в resolveVkToken, остальные — запасные.
  assert.match(main, /if \(vkAndroid\?\.hasToken\(\)\) \{/);
  assert.match(main, /source: 'android'/);
  assert.match(main, /ipcMain\.handle\('vk:android-login'/);
  assert.match(main, /ipcMain\.handle\('vk:android-captcha'/);
  assert.match(main, /androidDeviceId: native\?\.deviceId \|\| null/);
  assert.match(preload, /vkAndroidLogin: \(payload\) => ipcRenderer\.invoke\('vk:android-login', payload\)/);
  // Автозапуск синхронизации работает и с Android-входом.
  assert.match(main, /!vkAndroid\.hasToken\(\)/);

  // Форма входа и запасные способы в окне.
  assert.match(html, /id="vk-android-login"/);
  assert.match(html, /id="vk-android-password" type="password"/);
  assert.match(html, /id="vk-android-code"/);
  assert.match(html, /id="vk-android-login-start"/);
  assert.match(html, /Войти через сайт ВК \(запасной способ\)/);
  assert.match(renderer, /function submitVkAndroidLogin/);
  assert.match(renderer, /result\?\.state === '2fa'/);
  assert.match(renderer, /result\?\.state === 'captcha'/);
  assert.match(renderer, /function showVkAndroidCaptcha/);
  assert.match(css, /\.vk-android-form/);
  // Пароль нигде не пишется на диск: в файле входа только токен/device_id.
  assert.doesNotMatch(android, /password[^\n]*JSON\.stringify/i);
  assert.match(android, /const OAUTH_URL = 'https:\/\/api\.vk\.ru\/oauth\/token'/);
  assert.match(android, /const CLIENT_ID = '2274003'/);
  assert.match(android, /const API_VERSION = '8\.154'/);
  assert.equal(ANDROID_CLIENT_ID, '2274003');
  assert.equal(ANDROID_API_VERSION, '8.154');
  assert.equal(ANDROID_HEADERS.origin, 'https://id.vk.ru');
  assert.ok(createDeviceId().includes(':'));
});
