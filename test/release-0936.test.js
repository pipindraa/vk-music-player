'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { scanLibrary } = require('../music-library');
const { keyFor } = require('../playlists');
const { loadMyMusic, addMyMusicKeys, removeMyMusicKeys, myMusicPath } = require('../my-music');

test('0.9.36: ручная «Моя музыка» хранится в userData и переживает перезапуск', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'my-music-store-'));
  try {
    // До первого добавления файла нет — список пуст, без ошибки.
    assert.deepEqual((await loadMyMusic(dir)).keys, []);

    const first = await addMyMusicKeys(dir, [keyFor('pl', 'only'), keyFor('loose', 'song'), keyFor('pl', 'only'), '', '\u0000']);
    assert.equal(first.changed, true);
    assert.equal(first.added, 2);
    // Новый трек встаёт в начало списка.
    assert.deepEqual(first.keys, [keyFor('pl', 'only'), keyFor('loose', 'song')]);

    // Два быстрых добавления не должны затирать друг друга.
    const [a, b] = await Promise.all([
      addMyMusicKeys(dir, [keyFor('a', 'one')]),
      addMyMusicKeys(dir, [keyFor('b', 'two')]),
    ]);
    assert.ok(a.changed && b.changed);

    const stored = JSON.parse(await fs.readFile(myMusicPath(dir), 'utf8'));
    assert.equal(stored.keys.length, 4);
    const loaded = await loadMyMusic(dir);
    assert.deepEqual(loaded.keys, stored.keys);

    const removed = await removeMyMusicKeys(dir, [keyFor('pl', 'only')]);
    assert.equal(removed.changed, true);
    assert.equal(removed.removed, 1);
    assert.ok(!removed.keys.includes(keyFor('pl', 'only')));

    // Повторное удаление — не ошибка и не переписывает файл.
    const again = await removeMyMusicKeys(dir, [keyFor('pl', 'only')]);
    assert.equal(again.changed, false);
    assert.equal(again.removed, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('0.9.36: трек из чужого плейлиста добавляется в «Мою музыку» и не теряет файл', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'my-music-scan-'));
  try {
    const userData = path.join(dir, 'userData');
    const library = path.join(dir, 'library');
    const music = path.join(library, 'Моя музыка');
    await fs.mkdir(music, { recursive: true });
    await fs.writeFile(path.join(music, 'vk - track.mp3'), 'vk-audio');
    await fs.writeFile(path.join(music, 'pl - only.mp3'), 'pl-audio');
    await fs.writeFile(path.join(music, 'loose - song.mp3'), 'loose-audio');
    const order = path.join(userData, 'vk-order.json');
    await fs.mkdir(userData, { recursive: true });
    await fs.writeFile(order, JSON.stringify({ order: ['vk - track.mp3'] }), 'utf8');
    // Чужая подборка: её состав менять нельзя, но трек из неё добавить в «Мою музыку» нужно.
    const playlists = [{
      name: 'чужая подборка',
      editable: false,
      mine: false,
      trackIds: [keyFor('pl', 'only')],
    }];

    await addMyMusicKeys(userData, [keyFor('pl', 'only'), keyFor('loose', 'song')]);
    const manual = await loadMyMusic(userData);
    const scanned = await scanLibrary(library, { orderPaths: [order], playlists, myMusicKeys: manual.keys });

    const byFile = (name) => scanned.uniqueTracks.find((track) => track.fileName === name);
    const foreign = byFile('pl - only.mp3');
    const loose = byFile('loose - song.mp3');
    const vk = byFile('vk - track.mp3');

    // Трек из чужой подборки теперь в «Моей музыке» — вручную, без копии файла.
    assert.equal(foreign.inMyMusic, true);
    assert.equal(foreign.manualInMyMusic, true);
    assert.equal(foreign.inVkOrder, false);
    assert.equal(foreign.notInVk, false);
    // Свежедобавленные ручные треки идут первыми, затем порядок ВК.
    assert.equal(foreign.manualOrder, -2);
    assert.equal(loose.manualOrder, -1);
    assert.equal(vk.inVkOrder, true);
    assert.equal(vk.manualInMyMusic, false);
    assert.equal(vk.manualOrder, null);
    assert.deepEqual(
      scanned.uniqueTracks.slice(0, 3).map((track) => track.fileName),
      ['pl - only.mp3', 'loose - song.mp3', 'vk - track.mp3'],
    );
    // Счётчик раздела учитывает ручные треки.
    assert.equal(scanned.playlists.find((item) => item.collection === 'myMusic').count, 3);

    // Убрали ручную пометку — трек снова только в чужой подборке, файл на месте.
    await removeMyMusicKeys(userData, [keyFor('pl', 'only')]);
    const after = await scanLibrary(library, {
      orderPaths: [order],
      playlists,
      myMusicKeys: (await loadMyMusic(userData)).keys,
    });
    const foreignAfter = after.uniqueTracks.find((track) => track.fileName === 'pl - only.mp3');
    assert.equal(foreignAfter.inMyMusic, false);
    assert.equal(foreignAfter.manualInMyMusic, false);
    assert.equal(foreignAfter.manualOrder, null);
    assert.equal(foreignAfter.notInVk, false);
    assert.deepEqual(
      after.uniqueTracks.filter((track) => track.inMyMusic !== false).map((track) => track.fileName).sort(),
      ['loose - song.mp3', 'vk - track.mp3'],
    );
    // Файлы на диске не тронуты.
    for (const name of ['vk - track.mp3', 'pl - only.mp3', 'loose - song.mp3']) {
      assert.ok((await fs.stat(path.join(music, name))).size > 0);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('0.9.36: «Сейчас играет» умеет добавлять трек в плейлист и в «Мою музыку»', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const preload = await fs.readFile(path.join(root, 'preload.js'), 'utf8');
  const store = await fs.readFile(path.join(root, 'my-music.js'), 'utf8');

  // Кнопки стоят в панели «Сейчас играет» между названием и управлением.
  const info = html.indexOf('class="current-info"');
  const actions = html.indexOf('id="current-actions"');
  const controls = html.indexOf('class="player-controls"');
  assert.ok(info > 0 && actions > info && controls > actions);
  assert.match(html, /id="current-add-playlist"/);
  assert.match(html, /id="current-toggle-my-music"/);
  assert.match(html, /id="current-add-playlist"[^>]*aria-label="Добавить в плейлист"/);
  // С 0.9.44 на кнопках только иконки: подписи переносились на вторую строку.
  assert.doesNotMatch(html, /class="current-action-label"/);
  assert.match(css, /\.current-actions\s*\{/);
  assert.match(css, /body\.mini \.current-actions/);

  // Клик по панели открывает меню плейлиста для играющего трека.
  assert.match(renderer, /openPlaylistMenu\(\{ trackIds: \[state\.current\.id\], anchor: event\.currentTarget \}\)/);
  assert.match(renderer, /musicAPI\.addToMyMusic\(\[track\.key\]\)/);
  assert.match(renderer, /musicAPI\.removeFromMyMusic\(\[track\.key\]\)/);
  // Сердечко есть и в строках трека, и в меню «Добавить в плейлист».
  assert.match(renderer, /data-my-music="\$\{track\.id\}"/);
  assert.match(renderer, /data-menu-my-music="1"/);
  assert.match(renderer, /function myMusicMenuRow/);
  assert.match(renderer, /function updateCurrentActions/);
  // Кнопки обновляются при старте трека, восстановлении и пересканировании.
  assert.match(renderer, /updateCurrentActions\(\);/);
  assert.match(renderer, /refreshCurrentTrack\(\);/);
  // Действия ищут трек в каноническом списке: у сырых строк из tracks нет
  // пометок «Моя музыка», и сердечко не увидело бы, что трек уже добавлен.
  assert.match(renderer, /function findTrack\(id\) \{\s*return state\.library\?\.uniqueTracks\.find/);

  // Ручное добавление не удаляет и не копирует файлы: только ключи в my-music.json.
  assert.doesNotMatch(store, /unlink|rename\(.*(mp3|audio)/);
  assert.match(store, /const FILE = 'my-music\.json'/);

  // Main: скан получает ручные ключи, IPC пишут их и сбрасывают кэш скана.
  assert.match(main, /const manual = await loadMyMusic\(app\.getPath\('userData'\)\)/);
  assert.match(main, /myMusicKeys: manual\.keys/);
  assert.match(main, /ipcMain\.handle\('my-music:add'/);
  assert.match(main, /ipcMain\.handle\('my-music:remove'/);
  assert.match(preload, /addToMyMusic: \(keys\) => ipcRenderer\.invoke\('my-music:add', keys\)/);
  assert.match(preload, /removeFromMyMusic: \(keys\) => ipcRenderer\.invoke\('my-music:remove', keys\)/);
});
