'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { VkMix } = require('../vk-mix');

const MP3 = Buffer.alloc(30000, 3);

function okResponse(data) {
  return { ok: true, status: 200, arrayBuffer: async () => (Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(JSON.stringify(data))) };
}

test('0.9.40: вход переживает перезапуск и обновление, а не только запуск', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  // settings:get не отвечает раньше, чем прочитан vk-android.json: иначе
  // интерфейс после перезапуска показывает «Не подключён» при живом входе.
  assert.match(main, /let vkAndroidReady = Promise\.resolve\(\)/);
  assert.match(main, /async function waitVkAndroid\(\)/);
  assert.match(main, /ipcMain\.handle\('settings:get', async \(\) => \{\r?\n  await waitVkAndroid\(\);/);
  assert.match(main, /async function resolveVkToken\(\{ force = false \} = \{\}\) \{\r?\n  await waitVkAndroid\(\);/);
  assert.match(main, /vkAndroidReady = vkAndroid\.init\(\)/);
  assert.match(main, /ipcMain\.handle\('vk:logout', async \(\) => \{[\s\S]*?vkLogin\.clear\(\)[\s\S]*?vkAndroid\.clear\(\)[\s\S]*?saveVkToken\(''\)/);
});

test('0.9.40: Микс работает через веб-сессию и отдаёт state=ok', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  // Веб-сессия — такой же допустимый вход для микса, как и приложение ВК.
  assert.match(main, /const isSession = resolved\.source === 'session'/);
  assert.match(main, /callApi\(method, params, resolved\.token, undefined, null, isSession \? vkLogin\.httpFetch : null\)/);
  assert.match(main, /else if \(isSession\) fresh = await vkLogin\.ensureToken/);
  // IPC возвращает обычный конверт { state: 'ok', ...portion }, а не голую порцию:
  // иначе renderer считал успешную загрузку ошибкой «ВК не отдал микс».
  assert.match(main, /return result\?\.state \? result : \{ state: 'ok', \.\.\.result \}/);
});

test('0.9.40: файлы микса качает Node fetch, Chromium — только запасной путь', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-mix-fetch-'));
  try {
    const calls = [];
    const mix = new VkMix({
      token: 't',
      deviceId: 'd',
      userDataDir: dir,
      // Основной загрузчик «сломан» так же, как session.fetch в Chromium.
      fetchImpl: async (url) => { calls.push('node'); throw new Error('net::ERR_FAILED'); },
      fileFetch: async (url) => { calls.push('chromium'); return okResponse(MP3); },
    });
    const target = path.join(dir, 'track.mp3');
    const size = await mix.fetchToFile('https://cdn/x.mp3', target);
    assert.equal(size, MP3.length);
    assert.deepEqual(calls, ['node', 'chromium']);
    assert.equal((await fs.readFile(target)).length, MP3.length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
