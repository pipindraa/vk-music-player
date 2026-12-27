'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { VkSync } = require('../vk-sync');

test('ВК 0.9.34: запросы идут через Chromium-сессию входа, а не Node fetch', async () => {
  const sync = await fs.readFile(path.join(root, 'vk-sync.js'), 'utf8');
  const login = await fs.readFile(path.join(root, 'vk-login.js'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');

  // VkSync умеет принимать fetchImpl (session.fetch) и передаёт его во все запросы.
  assert.match(sync, /function pickFetch\(fetchImpl\)/);
  assert.match(sync, /constructor\(\{ libraryRoot, userDataDir, coverCache, onEvent, apiBase, fetchImpl,/);
  assert.match(sync, /async function callApi\(method, params, token, baseUrl = API_URL, signal = null, fetchImpl = null, androidDeviceId = null\)/);
  assert.match(sync, /await fetchWithTimeout\(url\.toString\(\), options, REQUEST_TIMEOUT_MS, signal, fetchImpl\)/);
  assert.match(sync, /const headers = this\.androidDeviceId\s*\n?\s*\? \{ \.\.\.ANDROID_HEADERS, referer: 'https:\/\/vk\.com\/', origin: 'https:\/\/vk\.com' \}/);
  assert.match(sync, /await fetchWithTimeout\(url, \{ headers \}, DOWNLOAD_TIMEOUT_MS, signal, this\.androidDeviceId \? null : this\.fetchImpl\)/);

  // Вход: UA с настоящей версией Chromium и общий session.fetch без ручного Cookie.
  assert.match(login, /const CHROME_MAJOR = String\(process\.versions\.chrome/);
  assert.match(login, /this\.session\.setUserAgent\(UA, 'ru-RU,ru;q=0\.9,en;q=0\.8'\)/);
  assert.match(login, /this\.session\.fetch\(url, \{ credentials: 'include', \.\.\.options \}\)/);
  assert.match(login, /this\.httpFetch = /);
  assert.match(login, /await this\.httpFetch\(TOKEN_URL,/);
  assert.match(login, /await probeToken\(result\.token, this\.httpFetch\)/);
  assert.doesNotMatch(login, /#vkCookieHeader/);
  assert.doesNotMatch(login, /headers:\s*\{\s*\n\s*cookie,/);

  // main передаёт сессионный fetch в синхронизацию и не ходит в ВК при открытии настроек.
  assert.match(main, /fetchImpl: native \? null : \(vkLogin\?\.httpFetch \|\| null\)/);
  assert.doesNotMatch(main, /if \(hasSession\) await vkLogin\.ensureToken/);
});

test('ВК 0.9.34: меньше и реже автоматических запросов', async () => {
  const sync = await fs.readFile(path.join(root, 'vk-sync.js'), 'utf8');
  const login = await fs.readFile(path.join(root, 'vk-login.js'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');

  // Пауза между запросами к API выросла и стала с разбросом.
  assert.match(sync, /API_MIN_INTERVAL_MS = 900/);
  assert.match(sync, /API_JITTER_MS = 500/);
  assert.match(sync, /Math\.floor\(Math\.random\(\) \* API_JITTER_MS\)/);
  // Паузы между скачиванием треков и не больше двух обложек параллельно.
  assert.match(sync, /await sleep\(220 \+ Math\.floor\(Math\.random\(\) \* 280\)\)/);
  assert.match(sync, /Array\.from\(\{ length: 2 \}, worker\)/);
  // Автосинхронизация при запуске — не чаще раза в 3 часа, и только «Моя музыка».
  assert.match(main, /Date\.now\(\) - lastAt < 3 \* 60 \* 60_000/);
  assert.match(main, /runVkSync\(\{ downloadFiles: true, playlists: false \}\)/);
  // Окно входа делает паузу после отказа токена, а не просит новый каждые 5 сек.
  assert.match(login, /nextAttemptAt = Date\.now\(\) \+ 20_000/);
  // Перепроверка заблокированного доступа при возврате в окно — не чаще раза в 30 сек.
  assert.match(renderer, /vkRecheckAt < 30_000/);
});

test('ВК 0.9.34: VkSync действительно использует переданный fetchImpl', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, text: async () => JSON.stringify({ response: { count: 0, items: [] } }) };
  };
  const sync = new VkSync({
    libraryRoot: path.join(root, 'no-library'),
    userDataDir: path.join(root, 'no-userdata'),
    apiBase: 'http://stub/',
    fetchImpl,
  });
  const result = await sync.listAudio('token');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /audio\.get/);
  assert.equal(calls[0].options.headers['user-agent'], undefined, 'UA задаёт сессия, а не ручной заголовок');
  assert.equal(calls[0].options.headers.origin, 'https://vk.com');
  assert.equal(result.complete, true);
});
