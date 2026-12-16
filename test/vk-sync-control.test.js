'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { VkSync } = require('../vk-sync');

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-ctl-'));
  const library = path.join(root, 'library');
  const userData = path.join(root, 'userdata');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  return { root, library, userData };
}

// Заглушка ВК: «Моя музыка» пустая, две подборки; первая отдаёт медленный
// трек (висит, пока клиент не оборвёт), вторая — быстрый.
async function makeStub() {
  const fakeMp3 = Buffer.alloc(30000, 0x42);
  const pending = [];
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const u = new URL(req.url, base);
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (u.pathname === '/method/audio.get') {
      if (!u.searchParams.get('playlist_id')) {
        json({ response: { count: 0, items: [] } });
        return;
      }
      const playlistId = Number(u.searchParams.get('playlist_id'));
      if (playlistId === 1) {
        json({
          response: {
            count: 1,
            items: [{ id: 11, owner_id: 7, artist: 'Slow', title: 'One', duration: 10, date: 2, url: `${base}/slow.mp3` }],
          },
        });
      } else {
        json({
          response: {
            count: 1,
            items: [{ id: 22, owner_id: 7, artist: 'Fast', title: 'Two', duration: 10, date: 1, url: `${base}/fast.mp3` }],
          },
        });
      }
      return;
    }
    if (u.pathname === '/method/audio.getPlaylists') {
      json({
        response: {
          count: 2,
          items: [
            { id: 1, owner_id: 7, title: 'Долгая', count: 1, photo: { photo_200: '' } },
            { id: 2, owner_id: 7, title: 'Быстрая', count: 1, photo: { photo_200: '' } },
          ],
          profiles: [{ id: 7, first_name: 'Тест', last_name: 'Тестов' }],
        },
      });
      return;
    }
    if (u.pathname === '/fast.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(fakeMp3);
      return;
    }
    if (u.pathname === '/slow.mp3') {
      // Отдаём заголовок и половину — запрос висит до обрыва сигналом.
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.write(fakeMp3.subarray(0, 1000));
      pending.push(res);
      req.on('close', () => { try { res.end(); } catch {} });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${server.address().port}/method/`;
  return {
    apiBase,
    close: () => new Promise((resolve) => {
      for (const res of pending) { try { res.destroy(); } catch {} }
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

test('снятая галочкой подборка не скачивается, остальные качаются', async (t) => {
  const { root, library, userData } = await makeWorkspace();
  const stub = await makeStub();
  t.after(async () => { await stub.close(); await fs.rm(root, { recursive: true, force: true }); });
  const events = [];
  const sync = new VkSync({
    libraryRoot: library, userDataDir: userData, apiBase: stub.apiBase,
    onEvent: (payload) => events.push(payload),
  });
  const summary = await sync.run('token', { downloadFiles: true, ownerId: 7, excludePlaylists: ['7_1'] });
  assert.equal(summary.cancelled, undefined);
  assert.equal(summary.downloaded, 1);
  assert.deepEqual(summary.skippedPlaylists.map((item) => item.title), ['Долгая']);
  assert.deepEqual(summary.playlists.map((item) => item.title), ['Быстрая']);
  const files = await fs.readdir(path.join(library, 'Моя музыка'));
  assert.deepEqual(files, ['Fast - Two.mp3']);
});

test('остановка синхронизации прерывает скачивание и сохраняет уже начатое', async (t) => {
  const { root, library, userData } = await makeWorkspace();
  const stub = await makeStub();
  t.after(async () => { await stub.close(); await fs.rm(root, { recursive: true, force: true }); });
  const controller = new AbortController();
  const events = [];
  const sync = new VkSync({
    libraryRoot: library, userDataDir: userData, apiBase: stub.apiBase,
    onEvent: (payload) => {
      events.push(payload);
      // Как только началось скачивание первой подборки — жмём «Остановить».
      if (payload.type === 'playlist-start' && payload.folder === 'Долгая') controller.abort();
    },
  });
  const summary = await sync.run('token', {
    downloadFiles: true, ownerId: 7, excludePlaylists: ['7_2'], signal: controller.signal,
  });
  assert.equal(summary.cancelled, true);
  assert.equal(summary.downloaded, 0);
  assert.equal(summary.failed.length, 0);
  assert.ok(events.some((payload) => payload.type === 'cancelled'));
  // Недокачанный файл не оставляет мусора на диске.
  const files = await fs.readdir(path.join(library, 'Моя музыка'));
  assert.deepEqual(files, []);
});

test('остановка во время зависшего скачивания обрывает запрос сразу', async (t) => {
  const { root, library, userData } = await makeWorkspace();
  const stub = await makeStub();
  t.after(async () => { await stub.close(); await fs.rm(root, { recursive: true, force: true }); });
  const controller = new AbortController();
  const sync = new VkSync({
    libraryRoot: library, userDataDir: userData, apiBase: stub.apiBase,
    onEvent: (payload) => {
      if (payload.type === 'progress' && payload.playlist) setTimeout(() => controller.abort(), 60);
    },
  });
  const started = Date.now();
  const summary = await sync.run('token', {
    downloadFiles: true, ownerId: 7, excludePlaylists: ['7_2'], signal: controller.signal,
  });
  assert.equal(summary.cancelled, true);
  assert.equal(summary.downloaded, 0);
  assert.ok(Date.now() - started < 5000, 'запрос не должен висеть до таймаута');
  const files = await fs.readdir(path.join(library, 'Моя музыка'));
  assert.deepEqual(files, []);
});
