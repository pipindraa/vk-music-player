'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { scanLibrary } = require('../music-library');
const { keyFor } = require('../playlists');

// Вся музыка лежит в одной папке, подборки — это состав в базе. Новый
// плейлист не создаёт папку и не копирует файлы.
test('создание подборки не создаёт папку и не теряет треки', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-flat-'));
  await fs.writeFile(path.join(root, 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'other - track.mp3'), 'audio');

  const before = await scanLibrary(root);
  assert.equal(before.tracks.length, 2);

  // Подборка живёт только в базе: на диске ничего не появляется.
  await fs.mkdir(path.join(root, 'Плейлисты'), { recursive: true }).catch(() => {});
  const after = await scanLibrary(root, {
    playlists: [{ name: 'мой', editable: true, trackIds: [keyFor('artist', 'song')] }],
  });
  assert.equal(after.tracks.length, 2);
  assert.equal(after.playlists.find((item) => item.name === 'мой')?.count, 1);
  assert.deepEqual(
    after.tracks.find((track) => track.fileName === 'artist - song.mp3')?.playlists,
    ['мой'],
  );

  await fs.rm(root, { recursive: true, force: true });
});

// Старая структура с папками подборок: файлы всё равно считаются музыкой, но
// подборками уже не являются.
test('старые папки подборок не дают дублей и не становятся подборками', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-dup-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'мой'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'мой', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'мой', 'other - track.mp3'), 'audio');

  const library = await scanLibrary(root);
  // Два физических файла, но уникальных треков два, а не три.
  assert.equal(library.tracks.length, 3);
  assert.equal(library.uniqueTracks.length, 2);
  // Подборка «мой» без базы не появляется вовсе.
  assert.deepEqual(library.playlists.map((item) => item.name), ['Моя музыка']);
  // Из двух копий в списке остаётся файл из «Моей музыки».
  assert.equal(
    library.uniqueTracks.find((track) => track.fileName === 'artist - song.mp3').filePath,
    path.join(root, 'Моя музыка', 'artist - song.mp3'),
  );

  await fs.rm(root, { recursive: true, force: true });
});
