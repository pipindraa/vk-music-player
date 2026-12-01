'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { VkSync } = require('../vk-sync');

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-e2e-'));
  const library = path.join(root, 'library');
  const userData = path.join(root, 'userdata');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  return { root, library, userData };
}

test('full sync cycle: downloads from stub, writes order, caches cover from VK thumb', async (t) => {
  const { root, library, userData } = await makeWorkspace();

  // Prepare fake media bytes
  const fakeMp3 = Buffer.alloc(30000, 0x41); // 'A'
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.alloc(5000, 0x22)]); // tiny jpeg header-ish stub

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/method/audio.get') {
      // Return one new track with url pointing to our /track.mp3 and cover to /cover.jpg
      const payload = {
        response: {
          count: 1,
          items: [
            {
              id: 999,
              owner_id: 1,
              artist: 'Test Artist',
              title: 'Test Song',
              date: 1700000000,
              url: 'http://127.0.0.1:PORT_PLACEHOLDER/track.mp3'.replace('PORT_PLACEHOLDER', String(server.address().port)),
              album: {
                title: 'Test Album',
                thumb: {
                  photo_600: 'http://127.0.0.1:PORT_PLACEHOLDER/cover.jpg'.replace('PORT_PLACEHOLDER', String(server.address().port)),
                },
              },
            },
          ],
        },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (u.pathname === '/track.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(fakeMp3);
      return;
    }
    if (u.pathname === '/cover.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(fakeJpg);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((r) => server.close(r)));

  const apiBase = `http://127.0.0.1:${server.address().port}/method/`;

  // Minimal cover cache stub: mimic the real CoverCache API used by VkSync
  const savedCovers = [];
  const coverCache = {
    async has() { return false; },
    async put(artist, title, buffer, meta) {
      savedCovers.push({ artist, title, size: buffer.length, meta });
      return { file: 'fake.jpg' };
    },
  };

  const sync = new VkSync({
    libraryRoot: library,
    userDataDir: userData,
    coverCache,
    apiBase,
  });

  const summary = await sync.run('fake-token', { downloadFiles: true, coverLimit: 24 });

  try {
    assert.equal(summary.total, 1);
    assert.equal(summary.downloaded, 1);
    assert.equal(summary.failed.length, 0);

    // File downloaded
    const files = await fs.readdir(path.join(library, 'Моя музыка'));
    assert.deepEqual(files, ['Test Artist - Test Song.mp3']);

    const stat = await fs.stat(path.join(library, 'Моя музыка', 'Test Artist - Test Song.mp3'));
    assert.equal(stat.size, fakeMp3.length);

    // vk-order.json written to userData
    const orderPath = path.join(userData, 'vk-order.json');
    const order = JSON.parse(await fs.readFile(orderPath, 'utf8'));
    assert.equal(order.source, 'vk-sync');
    assert.deepEqual(order.order, ['Test Artist - Test Song.mp3']);

    // Cover was saved via put()
    assert.equal(savedCovers.length, 1);
    assert.equal(savedCovers[0].artist, 'Test Artist');
    assert.equal(savedCovers[0].title, 'Test Song');
    assert.equal(savedCovers[0].meta.source, 'vk');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});