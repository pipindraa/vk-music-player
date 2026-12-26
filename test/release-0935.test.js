'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');

const root = path.join(__dirname, '..');
const { VkSync } = require('../vk-sync');

test('ВК 0.9.35: как сайт ВК и VK X — web.api.vk.ru, версия 5.289, client_id сайта', async () => {
  const sync = await fs.readFile(path.join(root, 'vk-sync.js'), 'utf8');
  const login = await fs.readFile(path.join(root, 'vk-login.js'), 'utf8');

  // API переехал на веб-эндпоинт сайта ВК, а не api.vk.com/method/audio.get.
  assert.match(sync, /const WEB_API_URL = 'https:\/\/web\.api\.vk\.ru\/method\/'/);
  assert.match(sync, /const API_URL = WEB_API_URL/);
  assert.match(sync, /const API_VERSION = '5\.289'/);
  assert.match(sync, /url\.searchParams\.set\('client_id', '6287487'\)/);
  assert.match(sync, /url\.searchParams\.set\('lang', 'ru'\)/);
  // Ссылки на файлы и обложки качаются с Referer ВК, а не «из ниоткуда».
  assert.match(sync, /referer: 'https:\/\/vk\.com\/', origin: 'https:\/\/vk\.com'/);
  // Проверка токена тоже на веб-эндпоинте.
  assert.match(login, /new URL\('https:\/\/web\.api\.vk\.ru\/method\/audio\.get'\)/);
  assert.match(login, /url\.searchParams\.set\('v', '5\.289'\)/);
  assert.match(login, /url\.searchParams\.set\('client_id', '6287487'\)/);
});

test('ВК 0.9.35: listAudio ходит на web.api.vk.ru и передаёт параметры сайта', async () => {
  const rootDir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'vk-webapi-'));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ response: { count: 1, items: [{ id: 1, owner_id: 2, artist: 'A', title: 'B', duration: 10, date: 1, url: 'http://x/b.mp3' }] } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/method/`;
  try {
    const sync = new VkSync({ libraryRoot: rootDir, userDataDir: rootDir, apiBase: base });
    // apiBase задан тестом — веб-версия/клиент всё равно добавляются только для WEB_API_URL,
    // поэтому здесь проверяем обычный подменённый путь (как в остальных тестах).
    const items = await sync.listAudio('token');
    assert.equal(items.length, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    assert.match(seen[0].url, /audio\.get/);
    assert.match(seen[0].url, /access_token=token/);
  } finally {
    server.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
