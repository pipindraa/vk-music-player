const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PlaylistStore, normalizeName, uniqueFileName, keyFor } = require('../playlists');
const { scanLibrary } = require('../music-library');

async function makeLibrary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'aaaaaaaaaa');
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - two.mp3'), 'bbbbbbbbbb');
  await fs.writeFile(path.join(root, 'Моя музыка', 'other - foreign.mp3'), 'cccccccccc');
  return root;
}

async function makeStore(root, playlists = [{ name: 'мой', editable: true }]) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-data-'));
  await fs.writeFile(
    path.join(userData, 'playlists.json'),
    JSON.stringify({ version: 2, playlists: playlists.map((item) => ({ trackIds: [], ...item })) }),
    'utf8',
  );
  return { store: new PlaylistStore({ libraryRoot: root, userDataDir: userData }), userData };
}

async function cleanup(root, userData) {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(userData, { recursive: true, force: true });
}

test('добавляет трек в подборку по ключу и не копирует файл', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);
  const key = keyFor('artist', 'one');

  const result = await store.addKeys('мой', [key]);
  assert.equal(result.added, 1);

  // Папки подборки больше нет: файл остался один, в «Моей музыке».
  await assert.rejects(() => fs.stat(path.join(root, 'Плейлисты', 'мой')));
  assert.equal(await fs.readFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'utf8'), 'aaaaaaaaaa');

  // Повторное добавление того же ключа ничего не удваивает.
  const again = await store.addKeys('мой', [key]);
  assert.equal(again.already, 1);
  const stored = (await store.state()).playlists.find((item) => item.name === 'мой');
  assert.deepEqual(stored.trackIds, [key]);

  await cleanup(root, userData);
});

test('удаление из подборки не трогает файл', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);
  const key = keyFor('artist', 'one');
  await store.addKeys('мой', [key]);

  const result = await store.removeKeys('мой', [key]);
  assert.equal(result.removed, 1);
  assert.equal(await fs.readFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'utf8'), 'aaaaaaaaaa');

  await cleanup(root, userData);
});

test('чужой плейлист менять нельзя', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, [
    { name: 'мой', editable: true },
    { name: 'чужой', editable: false },
  ]);
  await assert.rejects(() => store.addKeys('чужой', [keyFor('artist', 'one')]), /чужой плейлист/);
  await assert.rejects(() => store.removeKeys('чужой', ['x']), /чужой плейлист/);
  await cleanup(root, userData);
});

test('создание, переименование и удаление подборки', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, []);
  const created = await store.create('новый');
  assert.equal(created.name, 'новый');
  assert.equal(await store.isEditable('новый'), true);
  await assert.rejects(() => store.create('новый'), /уже есть/);

  await store.addKeys('новый', [keyFor('artist', 'one')]);
  const renamed = await store.rename('новый', 'переименованный');
  assert.equal(renamed.name, 'переименованный');
  const stored = (await store.state()).playlists.find((item) => item.name === 'переименованный');
  assert.deepEqual(stored.trackIds, [keyFor('artist', 'one')]);

  await store.remove('переименованный');
  assert.equal((await store.state()).playlists.length, 0);
  // Файл музыки остаётся на месте.
  assert.equal(await fs.readFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'utf8'), 'aaaaaaaaaa');

  await cleanup(root, userData);
});

test('подборку из ВК можно убрать из плеера, треки не трогаются', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, []);
  await store.syncFromVk('чоткая музыка', [keyFor('artist', 'one')], { vkId: 53, vkKey: '433141315_53', owner: { name: 'Даня' } });
  assert.equal(await store.isEditable('чоткая музыка'), false);
  const result = await store.forget('чоткая музыка');
  assert.equal(result.name, 'чоткая музыка');
  assert.equal(result.vkId, '53');
  assert.equal(result.vkKey, '433141315_53');
  assert.equal((await store.state()).playlists.length, 0);
  assert.equal(await fs.readFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'utf8'), 'aaaaaaaaaa');
  await cleanup(root, userData);
});

test('старый формат { editable } читается как список подборок', async () => {
  const root = await makeLibrary();
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-data-'));
  await fs.writeFile(path.join(userData, 'playlists.json'), JSON.stringify({ editable: ['в машину', 'вайб'] }), 'utf8');
  const store = new PlaylistStore({ libraryRoot: root, userDataDir: userData });
  const state = await store.state();
  assert.deepEqual(state.playlists.map((item) => item.name), ['в машину', 'вайб']);
  assert.equal(state.playlists.every((item) => item.editable), true);
  await cleanup(root, userData);
});

// Подборка из ВК — зеркало состава: удалённое в ВК должно уйти и из плеера,
// иначе синхронизация ничего бы не меняла после первого раза.
test('подборка ВК заменяет состав, а своя — только дополняется', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, [
    { name: 'из вк', editable: false, trackIds: [keyFor('artist', 'old')] },
    { name: 'своя', editable: true, trackIds: [keyFor('artist', 'mine')] },
  ]);

  await store.syncFromVk('из вк', [keyFor('artist', 'one'), keyFor('artist', 'two')]);
  let stored = (await store.state()).playlists.find((item) => item.name === 'из вк');
  assert.deepEqual(stored.trackIds, [keyFor('artist', 'one'), keyFor('artist', 'two')]);

  // В ВК остался один трек — лишний из подборки уходит.
  await store.syncFromVk('из вк', [keyFor('artist', 'one')]);
  stored = (await store.state()).playlists.find((item) => item.name === 'из вк');
  assert.deepEqual(stored.trackIds, [keyFor('artist', 'one')]);

  // Свою подборку синхронизация не чистит: ручные треки остаются.
  await store.syncFromVk('своя', [keyFor('artist', 'two')]);
  stored = (await store.state()).playlists.find((item) => item.name === 'своя');
  assert.deepEqual(stored.trackIds, [keyFor('artist', 'mine'), keyFor('artist', 'two')]);

  await cleanup(root, userData);
});

test('переименование подборки в ВК не плодит вторую плитку', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, []);

  // Подборка приходит из ВК со своим id.
  await store.syncFromVk('любимое', [keyFor('artist', 'one')], { vkId: 10, mine: false });
  // В ВК её переименовали: id тот же, название новое, состав пополнился.
  await store.syncFromVk('любимое 💜', [keyFor('artist', 'one'), keyFor('artist', 'two')], { vkId: 10, mine: false });

  const state = await store.state();
  const named = state.playlists.filter((item) => item.name.startsWith('любимое'));
  assert.equal(named.length, 1, 'должна остаться одна подборка, а не две');
  assert.equal(named[0].name, 'любимое 💜', 'название должно обновиться на новое из ВК');
  assert.deepEqual(named[0].trackIds, [keyFor('artist', 'one'), keyFor('artist', 'two')]);

  // Повторный синк без изменений тоже ничего не добавляет.
  await store.syncFromVk('любимое 💜', [keyFor('artist', 'one')], { vkId: 10, mine: false });
  assert.equal((await store.state()).playlists.length, 1);

  await cleanup(root, userData);
});

test('импорт файла снаружи кладёт его в «Мою музыку» и в подборку', async () => {
  const root = await makeLibrary();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-outside-'));
  await fs.writeFile(path.join(outside, 'foreign - song.mp3'), 'eeeeeeeeee');
  const { store, userData } = await makeStore(root);

  // Внешний файл без разрешения — отказ.
  const denied = await store.importFiles('мой', [path.join(outside, 'foreign - song.mp3')]);
  assert.equal(denied.failed.length, 1);

  const allowed = await store.importFiles('мой', [path.join(outside, 'foreign - song.mp3')], { allowExternal: true });
  assert.equal(allowed.added, 1);
  assert.equal(await fs.readFile(path.join(root, 'Моя музыка', 'foreign - song.mp3'), 'utf8'), 'eeeeeeeeee');
  const stored = (await store.state()).playlists.find((item) => item.name === 'мой');
  assert.deepEqual(stored.trackIds, [keyFor('foreign', 'song')]);

  await cleanup(root, userData);
  await fs.rm(outside, { recursive: true, force: true });
});

test('сканер берёт состав подборок из базы, а не из папок', async () => {
  const root = await makeLibrary();
  const playlists = [
    { name: 'мой', editable: true, trackIds: [keyFor('artist', 'one'), keyFor('artist', 'two')] },
    { name: 'чужой', editable: false, trackIds: [keyFor('нет', 'такого')] },
    { name: 'пустой', editable: true, trackIds: [] },
  ];
  const library = await scanLibrary(root, { playlists });
  const byName = new Map(library.playlists.map((item) => [item.name, item]));

  assert.equal(byName.get('Моя музыка').count, 3);
  assert.equal(byName.get('Моя музыка').editable, false);
  assert.equal(byName.get('мой').count, 2);
  assert.equal(byName.get('мой').editable, true);
  // Трек из базы, которого нет на диске, в счётчик не попадает.
  assert.equal(byName.get('чужой').count, 0);
  assert.equal(byName.get('пустой').count, 0);

  // У каждого трека есть список подборок, где он состоит.
  const one = library.tracks.find((track) => track.fileName === 'artist - one.mp3');
  assert.deepEqual(one.playlists, ['мой']);

  await fs.rm(root, { recursive: true, force: true });
});

test('нормализация имён и коллизий', () => {
  assert.equal(normalizeName('  мой / плейлист  '), 'мой плейлист');
  assert.throws(() => normalizeName('Служебные'), /служебная/);
  assert.throws(() => normalizeName('   '), /пустое/);
  assert.equal(uniqueFileName('a.mp3', new Set(['a.mp3'])), 'a (2).mp3');
  assert.equal(uniqueFileName('a.mp3', new Set(['a.mp3', 'a (2).mp3'])), 'a (3).mp3');
  // Ключ не зависит от регистра и приписок сайтов.
  assert.equal(keyFor('Artist', 'One'), keyFor('artist', 'one'));
});

test('порядок подборок меняется перетаскиванием и сохраняется', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, []);
  await store.create('первый');
  await store.create('второй');
  await store.create('третий');

  const result = await store.reorder(['третий', 'первый']);
  assert.equal(result.changed, true);
  assert.deepEqual(result.order, ['третий', 'первый', 'второй']);

  // После перезагрузки с диска порядок тот же.
  const fresh = new PlaylistStore({ libraryRoot: root, userDataDir: userData });
  const state = await fresh.state();
  assert.deepEqual(state.playlists.map((item) => item.name), ['третий', 'первый', 'второй']);

  // Неизвестные имена игнорируются, лишние подборки остаются в конце.
  const again = await store.reorder(['второй', 'нет такого']);
  assert.deepEqual(again.order, ['второй', 'третий', 'первый']);
  const same = await store.reorder(['второй', 'третий', 'первый']);
  assert.equal(same.changed, false);

  await cleanup(root, userData);
});

test('перетаскивание плиток включает сортировку', async () => {
  const files = await fs.readFile(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
  assert.match(files, /draggable="true" data-open-playlist=/);
  assert.match(files, /window\.musicAPI\.reorderPlaylists\(names\)/);
});
