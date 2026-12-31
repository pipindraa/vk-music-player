'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const {
  VkMix, normalizeMixAudio, normalizeMixAudios, normalizeMixPayload,
  streamUrlOf, coverThumbOf, mixTitleOf, looksLikeHls,
} = require('../vk-mix');
const { parseFilename } = require('../music-library');
const { songKey } = require('../clean-names');
const { loadMyMusic } = require('../my-music');

const MP3 = Buffer.alloc(30000, 7);

function audioResponse(data) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => (Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(JSON.stringify(data))),
  };
}

test('VK Микс 0.9.39: запись ВК превращается в трек, HLS не берём, mp3 из audio_streams важнее', () => {
  assert.equal(looksLikeHls('https://x/y.m3u8?extra=1'), true);
  assert.equal(looksLikeHls('https://x/y.mp3'), false);

  const raw = {
    id: 55, owner_id: 7, artist: 'Kino ', title: 'Gruppa Krovi (vk.com_reuploads)',
    duration: 300, access_key: 'ak',
    url: 'https://cdn/track.m3u8',
    audio_streams: [
      { type: 'hls_ts', url: 'https://cdn/a.m3u8', fallback_url: 'https://cdn/b.m3u8' },
      { type: 'aac', url: 'https://cdn/aac', fallback_url: 'https://cdn/aac2' },
      { type: 'mp3', url: '', fallback_url: 'https://cdn/mp3-fallback' },
    ],
    album: { title: 'Album', thumb: { photo_270: 'https://img/270.jpg', photo_600: 'https://img/600.jpg' } },
  };
  const track = normalizeMixAudio(raw);
  assert.equal(track.id, 'mix:7_55');
  assert.equal(track.mix, true);
  assert.equal(track.ownerId, 7);
  assert.equal(track.audioId, 55);
  assert.equal(track.accessKey, 'ak');
  assert.equal(track.streamUrl, 'https://cdn/mp3-fallback');
  assert.equal(track.cover, 'https://img/270.jpg');
  assert.equal(track.duration, 300);
  // Ключ — тот же, что посчитает сканер библиотеки для сохранённого файла.
  const parsed = parseFilename('Kino - Gruppa Krovi.mp3');
  assert.equal(track.key, songKey(parsed.artist, parsed.title));

  // Только HLS и пустой url — прямой ссылки нет, её попросим через audio.getById.
  assert.equal(streamUrlOf({ url: 'https://cdn/x.m3u8', audio_streams: [{ type: 'hls_ts', url: 'https://cdn/y.m3u8' }] }), '');
  // audio.getPopular / каталог: обложка бывает в thumb.
  assert.equal(coverThumbOf({ thumb: { photo_300: 'https://img/t.jpg' } }), 'https://img/t.jpg');
  // Записи без id/названия отбрасываются.
  assert.equal(normalizeMixAudio({ id: 1, owner_id: 2, title: '' }), null);
  assert.equal(normalizeMixAudios([raw, null, { id: 'x', owner_id: 2, title: 'X' }]).length, 1);
  // Массив и обёртка items/audios — один и тот же разбор.
  assert.equal(normalizeMixAudios({ items: [raw] }).length, 1);
  assert.equal(normalizeMixAudios({ audios: [raw] }).length, 1);

  // Заголовок микса: объект, пустой массив или строка не ломают разбор.
  assert.equal(mixTitleOf({ settings: { title: 'Для вас' } }), 'Для вас');
  assert.equal(mixTitleOf([]), '');
  assert.equal(mixTitleOf(null), '');
  assert.equal(mixTitleOf({ settings: { title: 'Микс дня' } }), 'Микс дня');

  // В главный процесс уходят только числа/строки; локальный file:// не принимаем.
  const payload = normalizeMixPayload({ ...track, streamUrl: 'https://cdn/a.mp3' });
  assert.equal(payload.ownerId, 7);
  assert.equal(payload.url, 'https://cdn/a.mp3');
  assert.equal(normalizeMixPayload({ ...track, streamUrl: 'file:///C:/secret.mp3' }).url, '');
  assert.equal(normalizeMixPayload({ ownerId: 'x' }), null);
});

test('VK Микс 0.9.39: порции просим у ВК по append, заголовок — один раз', async () => {
  const calls = [];
  const mix = new VkMix({
    token: 'vk1.a.T',
    deviceId: '0123456789abcdef:0123456789abcdef012345',
    apiCall: async (method, params) => {
      calls.push({ method, params });
      if (method === 'audio.getStreamMixSettings') return { settings: { title: 'Микс для вас' } };
      if (method === 'audio.getStreamMixAudios') {
        return [{ id: 10 + params.append, owner_id: 7, artist: 'A', title: `Song ${params.append}`, url: 'https://cdn/a.mp3' }];
      }
      return [];
    },
  });
  const first = await mix.fetchPortion({ append: 0, count: 10, withTitle: true });
  assert.equal(first.title, 'Микс для вас');
  assert.equal(first.nextAppend, 1);
  assert.equal(first.tracks.length, 1);
  assert.equal(first.tracks[0].id, 'mix:7_10');
  assert.deepEqual(calls.map((call) => call.method), ['audio.getStreamMixSettings', 'audio.getStreamMixAudios']);
  assert.equal(calls[1].params.mix_id, 'common');
  assert.equal(calls[1].params.append, 0);
  assert.equal(calls[1].params.count, 10);

  const second = await mix.fetchPortion({ append: 1, count: 10 });
  assert.equal(second.nextAppend, 2);
  assert.equal(second.tracks[0].id, 'mix:7_11');
  // Без withTitle настройки повторно не дёргаем.
  assert.equal(calls.filter((call) => call.method === 'audio.getStreamMixSettings').length, 1);
  // count ограничен разумным максимумом.
  await mix.fetchPortion({ append: 2, count: 500 });
  assert.equal(calls.at(-1).params.count, 50);
});

test('VK Микс 0.9.39: трек скачивается в кэш плеера, ссылка обновляется через audio.getById', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-mix-cache-'));
  try {
    const fetched = [];
    const apiCalls = [];
    const mix = new VkMix({
      token: 'vk1.a.T',
      deviceId: '0123456789abcdef:0123456789abcdef012345',
      userDataDir: dir,
      apiCall: async (method, params) => {
        apiCalls.push({ method, params });
        if (method === 'audio.getById') {
          return [{ id: 5, owner_id: 7, artist: 'A', title: 'B', url: 'https://cdn/fresh.m3u8', audio_streams: [{ type: 'mp3', url: 'https://cdn/fresh.mp3' }] }];
        }
        return [];
      },
      fetchImpl: async (url, options) => {
        fetched.push({ url: String(url), headers: options.headers });
        if (String(url).includes('expired')) return { ok: false, status: 410 };
        return audioResponse(MP3);
      },
    });

    // Ссылка из порции истекла (410) — просим свежую через audio.getById и качаем её.
    const track = { ownerId: 7, audioId: 5, artist: 'A', title: 'B', url: 'https://cdn/expired.mp3', accessKey: 'ak' };
    const result = await mix.cacheTrack(track);
    assert.equal(result.state, 'ok');
    assert.equal(result.cached, false);
    assert.match(result.url, /^file:\/\/\//);
    const saved = await fs.readFile(result.file);
    assert.equal(saved.length, MP3.length);
    assert.equal(fetched.length, 2);
    assert.equal(fetched[1].url, 'https://cdn/fresh.mp3');
    // Запрос ссылки — официальным Android-форматом: owner_id_id_access_key.
    assert.equal(apiCalls[0].method, 'audio.getById');
    assert.equal(apiCalls[0].params.audios, '7_5_ak');
    assert.match(fetched[1].headers['user-agent'], /^VKAndroidApp\/8\.154/);

    // Второй раз трек уже в кэше: ВК не дёргаем.
    const again = await mix.cacheTrack(track);
    assert.equal(again.state, 'ok');
    assert.equal(again.cached, true);
    assert.equal(fetched.length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('VK Микс 0.9.39: «сохранить» кладёт файл в «Мою музыку» и ключ в my-music.json', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-mix-save-'));
  try {
    const library = path.join(dir, 'library');
    const userData = path.join(dir, 'userdata');
    await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
    await fs.mkdir(userData, { recursive: true });
    // Трек уже слушали — лежит в кэше: в ВК за файлом не идём.
    await fs.mkdir(path.join(userData, 'mix-cache'), { recursive: true });
    await fs.writeFile(path.join(userData, 'mix-cache', 'mix-7_5.mp3'), MP3);

    let downloads = 0;
    const mix = new VkMix({
      token: 'vk1.a.T',
      deviceId: '0123456789abcdef:0123456789abcdef012345',
      libraryRoot: library,
      userDataDir: userData,
      fetchImpl: async () => { downloads += 1; return audioResponse(MP3); },
    });
    const track = { ownerId: 7, audioId: 5, artist: 'Kino', title: 'Zvezda po imeni Solntse' };
    const result = await mix.downloadTrack(track);
    assert.equal(result.state, 'ok');
    assert.equal(result.already, false);
    assert.equal(downloads, 0, 'файл взят из кэша прослушивания');
    assert.equal(result.fileName, 'Kino - Zvezda po imeni Solntse.mp3');
    assert.equal(result.file, path.join(library, 'Моя музыка', 'Kino - Zvezda po imeni Solntse.mp3'));
    assert.equal((await fs.readFile(result.file)).length, MP3.length);

    const parsed = parseFilename(result.fileName);
    assert.equal(result.key, songKey(parsed.artist, parsed.title));
    const manual = await loadMyMusic(userData);
    assert.ok(manual.keys.includes(result.key), 'ключ дописан в my-music.json');

    // Повторное сохранение: файл на месте, ВК не дёргаем, ключ не дублируется.
    const twice = await mix.downloadTrack(track);
    assert.equal(twice.already, true);
    assert.equal(downloads, 0);
    assert.equal((await loadMyMusic(userData)).keys.filter((key) => key === result.key).length, 1);

    // Без выбранной папки сохранять некуда — честная ошибка.
    const noFolder = new VkMix({ token: 't', deviceId: 'd', libraryRoot: '', userDataDir: userData });
    await assert.rejects(() => noFolder.downloadTrack(track), /папку с музыкой/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('VK Микс 0.9.39: раздел «Микс» в меню, официальный протокол и сохранение в «Мою музыку»', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const preload = await fs.readFile(path.join(root, 'preload.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

  // Раздел в левом меню и своя страница.
  assert.match(html, /data-view="mix"[^>]*>[\s\S]*?Микс<\/button>/);
  assert.match(html, /id="mix-page"/);
  assert.match(html, /id="mix-list"/);
  assert.match(html, /id="mix-play"/);
  assert.match(html, /id="mix-more"/);
  assert.match(css, /\.mix-page/);

  // Главный процесс: Android-вход и сохранённая веб-сессия поддерживаются,
  // один повтор при ошибке 5, сохранение в «Мою музыку» и сброс кэша сканов.
  assert.match(main, /const \{ VkMix, normalizeMixPayload \} = require\('\.\/vk-mix'\)/);
  assert.match(main, /const isSession = resolved\.source === 'session'/);
  assert.match(main, /const apiCall = isAndroid/);
  assert.match(main, /ipcMain\.handle\('vk:mix'/);
  assert.match(main, /ipcMain\.handle\('vk:mix-track'/);
  assert.match(main, /ipcMain\.handle\('vk:mix-save'/);
  assert.match(main, /outcome\.error\.code === 5/);
  assert.match(main, /libraryScanCache = \{ at: 0, path: '', library: null \}/);
  assert.match(main, /sync\.syncCover\(/);

  // Модуль ходит официальным Android-протоколом и не хранит токен на диске.
  const vkMix = await fs.readFile(path.join(root, 'vk-mix.js'), 'utf8');
  assert.match(vkMix, /audio\.getStreamMixAudios/);
  assert.match(vkMix, /audio\.getStreamMixSettings/);
  assert.match(vkMix, /audio\.getById/);
  assert.match(vkMix, /require\('\.\/vk-android'\)/);
  assert.match(vkMix, /addMyMusicKeys/);
  assert.match(vkMix, /const fs = require\('node:fs\/promises'\)/);

  // Мост renderer -> main.
  assert.match(preload, /vkMix: \(payload\) => ipcRenderer\.invoke\('vk:mix', payload\)/);
  assert.match(preload, /vkMixTrack: \(track\) => ipcRenderer\.invoke\('vk:mix-track', track\)/);
  assert.match(preload, /vkMixSave: \(track\) => ipcRenderer\.invoke\('vk:mix-save', track\)/);

  // Renderer: раздел, бесконечный поток, сохранение, сердечко в «Сейчас играет».
  assert.match(renderer, /function renderMix\(/);
  assert.match(renderer, /function loadMix\(/);
  assert.match(renderer, /function playMixTrack\(/);
  assert.match(renderer, /function continueMix\(/);
  assert.match(renderer, /function saveMixTrack\(/);
  assert.match(renderer, /function mixSavedTrack\(/);
  assert.match(renderer, /state\.view === 'mix'\) openMix\(\)/);
  assert.match(renderer, /if \(track\.mix\) \{[\s\S]*?saveMixTrack\(track\.id\)/);
  // С 0.9.42 трек Микса тоже уходит в плейлист (файл при этом скачивается в
  // библиотеку, но в «Мою музыку» не записывается): кнопка не блокируется.
  assert.match(renderer, /addButton\.disabled = !track;/);
  assert.doesNotMatch(renderer, /addButton\.disabled = !track \|\| isMix/);

  // Новый модуль попадёт в установщик.
  assert.ok(pkg.build.files.includes('vk-mix.js'));
  assert.equal(pkg.version, '0.9.43');
});
