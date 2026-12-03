const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PlaylistStore, normalizeName, uniqueFileName } = require('../playlists');
const { scanLibrary } = require('../music-library');

async function makeLibrary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'чужой'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'мой'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'aaaaaaaaaa');
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - two.mp3'), 'bbbbbbbbbb');
  await fs.writeFile(path.join(root, 'Плейлисты', 'чужой', 'other - foreign.mp3'), 'cccccccccc');
  await fs.writeFile(path.join(root, 'Плейлисты', 'мой', 'existing - song.mp3'), 'dddddddddd');
  return root;
}

// Пользователь уже отметил «мой» как свой — так это и приходит из настроек.
async function makeStore(root, editable = ['мой']) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-data-'));
  await fs.writeFile(path.join(userData, 'playlists.json'), JSON.stringify({ editable }), 'utf8');
  return { store: new PlaylistStore({ libraryRoot: root, userDataDir: userData }), userData };
}

async function cleanup(root, userData) {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(userData, { recursive: true, force: true });
}

test('copies a track into a playlist and keeps the original', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);

  const results = await store.addTracks('мой', [path.join(root, 'Моя музыка', 'artist - one.mp3')]);
  assert.equal(results[0].state, 'added');

  const copied = await fs.readFile(path.join(root, 'Плейлисты', 'мой', 'artist - one.mp3'), 'utf8');
  assert.equal(copied, 'aaaaaaaaaa');
  const original = await fs.readFile(path.join(root, 'Моя музыка', 'artist - one.mp3'), 'utf8');
  assert.equal(original, 'aaaaaaaaaa');

  // Повторное добавление того же файла ничего не копирует.
  const again = await store.addTracks('мой', [path.join(root, 'Моя музыка', 'artist - one.mp3')]);
  assert.equal(again[0].state, 'already');

  await cleanup(root, userData);
});

test('refuses to write into a foreign playlist', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);
  await assert.rejects(
    () => store.addTracks('чужой', [path.join(root, 'Моя музыка', 'artist - one.mp3')]),
    /чужой плейлист/,
  );
  await assert.rejects(
    () => store.removeTrack('чужой', path.join(root, 'Плейлисты', 'чужой', 'other - foreign.mp3')),
    /чужой плейлист/,
  );
  await cleanup(root, userData);
});

test('rejects files outside the library and non-audio files', async () => {
  const root = await makeLibrary();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-outside-'));
  await fs.writeFile(path.join(outside, 'x.mp3'), 'xx');
  await fs.writeFile(path.join(root, 'Моя музыка', 'note.txt'), 'text');
  const { store, userData } = await makeStore(root);

  const results = await store.addTracks('мой', [
    path.join(outside, 'x.mp3'),
    path.join(root, 'Моя музыка', 'note.txt'),
  ]);
  assert.equal(results.every((item) => item.state === 'failed'), true);

  await cleanup(root, userData);
  await fs.rm(outside, { recursive: true, force: true });
});

test('gives a copy its own name instead of overwriting', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);

  const results = await store.addTracks('мой', [path.join(root, 'Моя музыка', 'artist - one.mp3')]);
  // В «моём» уже лежит existing - song.mp3; имя не конфликтует, но копия одна.
  assert.equal(results[0].state, 'added');

  const clash = await store.addTracks('мой', [path.join(root, 'Плейлисты', 'мой', 'existing - song.mp3')]);
  // Файл уже в этой папке — второй раз не кладём.
  assert.equal(clash[0].state, 'already');

  await cleanup(root, userData);
});

test('keeps an existing file when a same-named track comes from elsewhere', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root);
  // Тот же файл по имени, но другой размер — значит, это другая запись.
  await fs.writeFile(path.join(root, 'Моя музыка', 'existing - song.mp3'), 'zzzzzzzzzzzz');

  const results = await store.addTracks('мой', [path.join(root, 'Моя музыка', 'existing - song.mp3')]);
  assert.equal(results[0].file, 'existing - song (2).mp3');
  assert.equal(await fs.readFile(path.join(root, 'Плейлисты', 'мой', 'existing - song.mp3'), 'utf8'), 'dddddddddd');

  await cleanup(root, userData);
});

test('scanner marks stored playlists as editable', async () => {
  const root = await makeLibrary();
  const library = await scanLibrary(root, { editablePlaylists: ['мой'] });
  const byName = new Map(library.playlists.map((item) => [item.name, item]));
  assert.equal(byName.get('мой').editable, true);
  assert.equal(byName.get('чужой').editable, false);
  assert.equal(byName.get('Моя музыка').editable, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('creates a new playlist and marks it editable', async () => {
  const root = await makeLibrary();
  const { store, userData } = await makeStore(root, []);
  const created = await store.create('новый');
  assert.equal(created.name, 'новый');
  assert.equal(await store.isEditable('новый'), true);
  assert.equal((await fs.stat(path.join(root, 'Плейлисты', 'новый'))).isDirectory(), true);
  await assert.rejects(() => store.create('новый'), /уже есть/);
  await cleanup(root, userData);
});

test('imports a file from outside the library when explicitly allowed', async () => {
  const root = await makeLibrary();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-outside-'));
  await fs.writeFile(path.join(outside, 'foreign - song.mp3'), 'eeeeeeeeee');
  const { store, userData } = await makeStore(root);

  const denied = await store.addTracks('мой', [path.join(outside, 'foreign - song.mp3')]);
  assert.equal(denied[0].state, 'failed');

  const allowed = await store.addTracks('мой', [path.join(outside, 'foreign - song.mp3')], { allowExternal: true });
  assert.equal(allowed[0].state, 'added');
  assert.equal(await fs.readFile(path.join(root, 'Плейлисты', 'мой', 'foreign - song.mp3'), 'utf8'), 'eeeeeeeeee');

  await cleanup(root, userData);
  await fs.rm(outside, { recursive: true, force: true });
});

test('scanner lists an empty new playlist so it can be filled', async () => {
  const root = await makeLibrary();
  const library = await scanLibrary(root, { editablePlaylists: ['мой', 'пустой'] });
  const empty = library.playlists.find((item) => item.name === 'пустой');
  assert.equal(empty?.count, 0);
  assert.equal(empty?.editable, true);
  await fs.rm(root, { recursive: true, force: true });
});

// Список подборок по умолчанию — это библиотека автора. На чужом компьютере
// таких папок нет: пустые «в машину» и «вайб» на 0 треков не должны появляться.
test('default playlists are dropped when their folders do not exist', async () => {
  const root = await makeLibrary();
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-userdata-'));
  const store = new PlaylistStore({ libraryRoot: root, userDataDir: userData });
  const state = await store.state();
  assert.deepEqual(state.editable, []);
  await fs.mkdir(path.join(root, 'Плейлисты', 'в машину'), { recursive: true });
  const second = new PlaylistStore({ libraryRoot: root, userDataDir: userData });
  assert.deepEqual((await second.state()).editable, ['в машину']);
  await cleanup(root, userData);
});

test('normalizes names and file collisions', () => {
  assert.equal(normalizeName('  мой / плейлист  '), 'мой плейлист');
  assert.throws(() => normalizeName('Служебные'), /служебная/);
  assert.throws(() => normalizeName('   '), /пустое/);
  assert.equal(uniqueFileName('a.mp3', new Set(['a.mp3'])), 'a (2).mp3');
  assert.equal(uniqueFileName('a.mp3', new Set(['a.mp3', 'a (2).mp3'])), 'a (3).mp3');
});
