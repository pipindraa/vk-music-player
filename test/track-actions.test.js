'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { removeTrackFile } = require('../track-actions');
const { loadDeletions, rememberDeletion, activeKeys } = require('../deletions');

async function makeLibrary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-actions-'));
  const library = path.join(root, 'library');
  const dir = path.join(library, 'Моя музыка');
  await fs.mkdir(dir, { recursive: true });
  return { root, library, dir };
}

test('удаление переносит файл в «Восстановленные», а не стирает его', async () => {
  const { root, library, dir } = await makeLibrary();
  try {
    const file = path.join(dir, 'A - One.mp3');
    await fs.writeFile(file, 'music-bytes');

    const result = await removeTrackFile(library, file);
    assert.equal(result.state, 'ok');
    // В библиотеке файла больше нет, но байты остались в резервной папке.
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    assert.match(result.backup, /Восстановленные/);
    assert.match(result.backup, /Удалённые/);
    assert.equal(await fs.readFile(result.backup, 'utf8'), 'music-bytes');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('удалить файл вне папки музыки нельзя', async () => {
  const { root, library } = await makeLibrary();
  try {
    const outside = path.join(root, 'чужой.mp3');
    await fs.writeFile(outside, 'x');
    const result = await removeTrackFile(library, outside);
    assert.equal(result.state, 'error');
    assert.equal(result.code, 'outside');
    // Файл на месте: защита не пропустила путь наружу.
    assert.ok((await fs.stat(outside)).isFile());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('не аудиофайл удалить нельзя даже внутри библиотеки', async () => {
  const { root, library, dir } = await makeLibrary();
  try {
    const notes = path.join(dir, 'заметки.txt');
    await fs.writeFile(notes, 'x');
    const result = await removeTrackFile(library, notes);
    assert.equal(result.state, 'error');
    assert.equal(result.code, 'not-audio');
    assert.ok((await fs.stat(notes)).isFile());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('память удалений переживает перезапуск и снимается, когда файл вернулся', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-deleted-'));
  try {
    const userData = path.join(root, 'userdata');
    await rememberDeletion(userData, { key: 'a\u0000one', file: 'A - One.mp3' });
    await rememberDeletion(userData, { key: 'b\u0000two', file: 'B - Two.mp3' });

    const loaded = await loadDeletions(userData);
    assert.deepEqual(Object.keys(loaded.keys).sort(), ['a\u0000one', 'b\u0000two']);

    // Файл «B - Two» снова на диске: запрет для него больше не действует.
    const active = activeKeys(loaded, new Set(['b\u0000two']));
    assert.deepEqual([...active], ['a\u0000one']);

    // Без списка файлов действуют все запреты.
    const all = activeKeys(loaded, null);
    assert.equal(all.size, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('повторное удаление обновляет запись, а не плодит дубли', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-deleted-'));
  try {
    const userData = path.join(root, 'userdata');
    await rememberDeletion(userData, { key: 'a\u0000one', file: 'A - One.mp3' });
    await rememberDeletion(userData, { key: 'a\u0000one', file: 'A - One (2).mp3' });
    const loaded = await loadDeletions(userData);
    assert.equal(Object.keys(loaded.keys).length, 1);
    assert.equal(loaded.keys['a\u0000one'].file, 'A - One (2).mp3');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
