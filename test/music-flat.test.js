'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { scanLibrary } = require('../music-library');

// Человек выбрал папку с музыкой и создал в плеере первый плейлист. Плеер
// создаёт «Плейлисты/<имя>», и библиотека становится «структурной» — но песни,
// лежавшие в корне, не должны из-за этого исчезнуть.
test('songs in the root survive after the first playlist is created', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-flat-'));
  await fs.writeFile(path.join(root, 'artist - song.mp3'), 'audio');
  const before = await scanLibrary(root);
  assert.equal(before.tracks.length, 1);

  await fs.mkdir(path.join(root, 'Плейлисты', 'мой'), { recursive: true });
  await fs.writeFile(path.join(root, 'Плейлисты', 'мой', 'other - track.mp3'), 'audio');

  const after = await scanLibrary(root);
  const files = after.tracks.map((track) => track.fileName).sort();
  assert.deepEqual(files, ['artist - song.mp3', 'other - track.mp3']);
  // Трек из корня остаётся «Моей музыкой», трек из подборки — подборкой.
  assert.equal(after.tracks.find((t) => t.fileName === 'artist - song.mp3').collection, 'myMusic');
  assert.equal(after.tracks.find((t) => t.fileName === 'other - track.mp3').playlist, 'мой');

  await fs.rm(root, { recursive: true, force: true });
});

// И наоборот: обычная папка с альбомами внутри не должна давать дублей,
// если в ней появились «Моя музыка»/«Плейлисты».
test('structured library does not duplicate tracks from its own folders', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-dup-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'мой'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'мой', 'artist - song.mp3'), 'audio');

  const library = await scanLibrary(root);
  // Два вхождения (одно и то же в двух местах) — так и задумано.
  assert.equal(library.tracks.length, 2);
  assert.equal(new Set(library.tracks.map((t) => t.filePath)).size, 2);

  await fs.rm(root, { recursive: true, force: true });
});
