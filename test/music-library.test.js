const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseFilename, scanLibrary } = require('../music-library');

test('parses VK-style artist and title filenames', () => {
  assert.deepEqual(parseFilename('$uicideboy$ - DIEMONDS.mp3'), {
    artist: '$uicideboy$',
    title: 'DIEMONDS',
  });
});

test('keeps titles containing separators after the first one', () => {
  assert.deepEqual(parseFilename('shoore - вышел покурить - никто из вас.mp3'), {
    artist: 'shoore',
    title: 'вышел покурить - никто из вас',
  });
});

test('handles files without artist separator', () => {
  assert.deepEqual(parseFilename('unknown-track.mp3'), {
    artist: 'Неизвестный исполнитель',
    title: 'unknown-track',
  });
});

test('scans structured VK folders and ignores service files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'night-drive'), { recursive: true });
  await fs.mkdir(path.join(root, 'Служебные'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'night-drive', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Служебные', 'internal - copy.mp3'), 'audio');

  const library = await scanLibrary(root);
  assert.equal(library.totalOccurrences, 2);
  assert.equal(library.uniqueTracks.length, 1);
  assert.deepEqual(library.playlists.map((item) => item.name), ['Моя музыка', 'night-drive']);

  await fs.rm(root, { recursive: true, force: true });
});

// Обычная папка с песнями — самый частый случай на чужом компьютере: никаких
// «Моя музыка»/«Плейлисты» внутри нет, просто куча mp3. Всё это должно попасть
// именно в «Мою музыку», а не в безымянную подборку с именем папки.
test('a plain folder of songs becomes my music', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Альбом'), { recursive: true });
  await fs.writeFile(path.join(root, 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Альбом', 'other - track.mp3'), 'audio');

  const library = await scanLibrary(root);
  assert.equal(library.tracks.length, 2);
  assert.equal(library.tracks.every((track) => track.collection === 'myMusic'), true);
  assert.equal(library.tracks.every((track) => track.playlist === 'Моя музыка'), true);
  // Отдельных подборок в меню быть не должно: это одна библиотека.
  assert.deepEqual(library.playlists.map((item) => item.name), ['Моя музыка']);

  await fs.rm(root, { recursive: true, force: true });
});

// Один и тот же трек лежит и в «Моей музыке», и в плейлисте. Дубликат должен
// схлопнуться в uniqueTracks, но не должен переезжать между разделами: раньше
// дедупликация меняла исходную запись, и трек пропадал из своего плейлиста.
test('dedupe keeps every occurrence in its own collection', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'night-drive'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'night-drive', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'night-drive', 'other - track.mp3'), 'audio');

  const library = await scanLibrary(root);
  const myMusic = library.tracks.filter((track) => track.collection === 'myMusic');
  const playlist = library.tracks.filter((track) => track.playlist === 'night-drive');

  assert.equal(myMusic.length, 1);
  assert.equal(playlist.length, 2);
  assert.equal(library.tracks.length, 3);
  assert.equal(new Set(library.tracks.map((track) => track.filePath)).size, 3);
  assert.equal(library.uniqueTracks.length, 2);
  assert.deepEqual(
    library.playlists.map((item) => `${item.name}:${item.count}`),
    ['Моя музыка:1', 'night-drive:2'],
  );

  await fs.rm(root, { recursive: true, force: true });
});
