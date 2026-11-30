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
