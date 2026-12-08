'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { migratePlaylistFolders, hasPlaylistFolders } = require('../library-migration');

async function makeLibrary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-migrate-'));
  const library = path.join(root, 'library');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(library, 'Плейлисты', 'в машину'), { recursive: true });
  return { root, library };
}

test('файл из старой папки подборки переезжает в «Мою музыку»', async () => {
  const { root, library } = await makeLibrary();
  try {
    const source = path.join(library, 'Плейлисты', 'в машину', 'A - One.mp3');
    await fs.writeFile(source, 'one-bytes');

    const report = await migratePlaylistFolders(library);
    assert.equal(report.moved.length, 1);
    assert.deepEqual(report.failed, []);
    assert.equal(await fs.readFile(path.join(library, 'Моя музыка', 'A - One.mp3'), 'utf8'), 'one-bytes');
    // Старой папки больше нет — «папки на каждый плейлист» не остаётся.
    await assert.rejects(fs.stat(path.join(library, 'Плейлисты')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('точная копия уезжает в «Восстановленные», а не удаляется', async () => {
  const { root, library } = await makeLibrary();
  try {
    const myMusic = path.join(library, 'Моя музыка', 'A - One.mp3');
    await fs.writeFile(myMusic, 'same-bytes');
    const copy = path.join(library, 'Плейлисты', 'в машину', 'A - One.mp3');
    await fs.writeFile(copy, 'same-bytes');

    const report = await migratePlaylistFolders(library);
    assert.equal(report.moved.length, 0);
    assert.equal(report.copies.length, 1);
    assert.ok(report.backupDir.includes('Восстановленные'));

    // В «Моей музыке» одна строка, копия лежит в резерве с теми же байтами.
    const saved = path.join(report.backupDir, 'Плейлисты', 'в машину', 'A - One.mp3');
    assert.equal(await fs.readFile(saved, 'utf8'), 'same-bytes');
    assert.equal(await fs.readFile(myMusic, 'utf8'), 'same-bytes');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('жёсткая ссылка считается той же копией', async () => {
  const { root, library } = await makeLibrary();
  try {
    const myMusic = path.join(library, 'Моя музыка', 'A - One.mp3');
    await fs.writeFile(myMusic, 'hardlink-bytes');
    await fs.link(myMusic, path.join(library, 'Плейлисты', 'в машину', 'A - One.mp3'));

    const report = await migratePlaylistFolders(library);
    assert.equal(report.moved.length, 0);
    assert.equal(report.copies.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('другая версия песни сохраняется под номером, а не затирает файл', async () => {
  const { root, library } = await makeLibrary();
  try {
    await fs.writeFile(path.join(library, 'Моя музыка', 'A - One.mp3'), 'first-version');
    await fs.writeFile(path.join(library, 'Плейлисты', 'в машину', 'A - One.mp3'), 'second-version-longer');

    const report = await migratePlaylistFolders(library);
    assert.equal(report.moved.length, 1);
    assert.equal(await fs.readFile(path.join(library, 'Моя музыка', 'A - One.mp3'), 'utf8'), 'first-version');
    assert.equal(await fs.readFile(path.join(library, 'Моя музыка', 'A - One (2).mp3'), 'utf8'), 'second-version-longer');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('dryRun ничего не трогает, но показывает план', async () => {
  const { root, library } = await makeLibrary();
  try {
    const source = path.join(library, 'Плейлисты', 'в машину', 'A - One.mp3');
    await fs.writeFile(source, 'bytes');

    const report = await migratePlaylistFolders(library, { dryRun: true });
    assert.equal(report.moved.length, 1);
    assert.ok((await fs.stat(source)).isFile());
    await assert.rejects(fs.stat(path.join(library, 'Моя музыка', 'A - One.mp3')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('пустые старые папки убираются, структура «Моя музыка» не страдает', async () => {
  const { root, library } = await makeLibrary();
  try {
    assert.equal(await hasPlaylistFolders(library), true);
    await migratePlaylistFolders(library);
    assert.equal(await hasPlaylistFolders(library), false);
    assert.ok((await fs.stat(path.join(library, 'Моя музыка'))).isDirectory());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
