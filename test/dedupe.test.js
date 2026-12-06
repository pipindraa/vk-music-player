const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { dedupeLibrary, sha256 } = require('../dedupe');

async function makeLibrary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-dedupe-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'вайб'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'в машину'), { recursive: true });
  await fs.mkdir(path.join(root, 'Служебные'), { recursive: true });
  return root;
}

const BODY = Buffer.alloc(4096, 7);

test('одинаковые файлы в разных плейлистах склеиваются в один', async () => {
  const root = await makeLibrary();
  try {
    const main = path.join(root, 'Моя музыка', 'A - One.mp3');
    const first = path.join(root, 'Плейлисты', 'вайб', 'A - One.mp3');
    const second = path.join(root, 'Плейлисты', 'в машину', 'A - One.mp3');
    for (const file of [main, first, second]) await fs.writeFile(file, BODY);

    const report = await dedupeLibrary(root);
    assert.equal(report.linked, 2);
    assert.equal(report.freedBytes, BODY.length * 2);
    assert.equal(report.groups.length, 1);
    // «Моя музыка» — оригинал: именно она остаётся настоящим файлом.
    assert.equal(report.groups[0].keep, main);

    const stats = await Promise.all([main, first, second].map((file) => fs.stat(file)));
    assert.equal(stats[0].ino, stats[1].ino);
    assert.equal(stats[1].ino, stats[2].ino);
    assert.equal(stats[0].nlink, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('dryRun только считает и ничего не меняет', async () => {
  const root = await makeLibrary();
  try {
    const main = path.join(root, 'Моя музыка', 'B - Two.mp3');
    const copy = path.join(root, 'Плейлисты', 'вайб', 'B - Two.mp3');
    for (const file of [main, copy]) await fs.writeFile(file, BODY);
    const before = await fs.stat(copy);

    const report = await dedupeLibrary(root, { dryRun: true });
    assert.equal(report.dryRun, true);
    assert.equal(report.linked, 0);
    assert.equal(report.groups.length, 1);
    assert.equal(report.freedBytes, BODY.length);

    const after = await fs.stat(copy);
    assert.equal(after.ino, before.ino);
    assert.notEqual(after.ino, (await fs.stat(main)).ino);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('разные файлы с одинаковым именем не склеиваются', async () => {
  const root = await makeLibrary();
  try {
    const main = path.join(root, 'Моя музыка', 'C - Three.mp3');
    const other = path.join(root, 'Плейлисты', 'вайб', 'C - Three.mp3');
    await fs.writeFile(main, Buffer.alloc(4096, 1));
    await fs.writeFile(other, Buffer.alloc(4096, 2));

    const report = await dedupeLibrary(root);
    assert.equal(report.groups.length, 0);
    assert.equal(report.linked, 0);
    assert.equal(report.sameNameDifferentContent, 1);
    assert.notEqual((await fs.stat(main)).ino, (await fs.stat(other)).ino);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('повторный прогон ничего не находит и не трогает файлы', async () => {
  const root = await makeLibrary();
  try {
    const main = path.join(root, 'Моя музыка', 'D - Four.mp3');
    const copy = path.join(root, 'Плейлисты', 'вайб', 'D - Four.mp3');
    for (const file of [main, copy]) await fs.writeFile(file, BODY);
    await dedupeLibrary(root);

    const again = await dedupeLibrary(root);
    assert.equal(again.groups.length, 0);
    assert.equal(again.linked, 0);
    assert.equal(again.freedBytes, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('служебные папки не участвуют в склейке', async () => {
  const root = await makeLibrary();
  try {
    const main = path.join(root, 'Моя музыка', 'E - Five.mp3');
    const service = path.join(root, 'Служебные', 'E - Five.mp3');
    for (const file of [main, service]) await fs.writeFile(file, BODY);

    const report = await dedupeLibrary(root);
    assert.equal(report.scanned, 1);
    assert.equal(report.groups.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('суффикс «(2)» в имени файла отбрасывается перед разбором исполнителя и названия', async () => {
  const root = await makeLibrary();
  try {
    const files = [
      path.join(root, 'Моя музыка', 'A - One.mp3'),
      path.join(root, 'Моя музыка', 'A - One (2).mp3'),
      path.join(root, 'Моя музыка', 'A - One (3).mp3'),
    ];
    for (const file of files) await fs.writeFile(file, BODY);

    const report = await dedupeLibrary(root, { dryRun: true });
    assert.equal(report.groups.length, 1);
    assert.equal(report.groups[0].replace.length, 2);
    assert.deepEqual(new Set(report.groups[0].replace), new Set(files.filter((file) => file !== report.groups[0].keep)));
    assert.equal(report.freedBytes, BODY.length * 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('копию «(2)» переносим в «Восстановленные» только тогда, когда она звучит так же', async () => {
  const root = await makeLibrary();
  try {
    const base = path.join(root, 'Моя музыка', 'A - One.mp3');
    const exact = path.join(root, 'Моя музыка', 'A - One (2).mp3');
    const other = path.join(root, 'Моя музыка', 'A - One (3).mp3');
    await fs.writeFile(base, BODY);
    await fs.writeFile(exact, BODY);
    // Другая версия того же трека: своё содержимое, свой размер.
    await fs.writeFile(other, Buffer.alloc(5000, 9));

    const preview = await dedupeLibrary(root, { dryRun: true });
    assert.deepEqual(preview.copies, [exact]);
    assert.deepEqual(preview.copiesKept, [other]);
    assert.equal(preview.copiesBytes, BODY.length);
    assert.ok(await fs.stat(exact));

    const report = await dedupeLibrary(root);
    assert.deepEqual(report.copiesMoved.map((item) => item.file), [exact]);
    assert.equal(report.copiesBytes, BODY.length);
    // Копия не удалена — она в бэкапе, и файл на прежнем месте освободился.
    await assert.rejects(fs.stat(exact));
    const moved = path.join(report.copiesDir, 'Моя музыка', 'A - One (2).mp3');
    assert.equal((await fs.stat(moved)).size, BODY.length);
    // Другая версия осталась в библиотеке — её никто не тронул.
    assert.equal((await fs.stat(other)).size, 5000);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sha256 считает содержимое, а не имя', async () => {
  const root = await makeLibrary();
  try {
    const one = path.join(root, 'Моя музыка', 'one.mp3');
    const two = path.join(root, 'Моя музыка', 'two.mp3');
    await fs.writeFile(one, 'same');
    await fs.writeFile(two, 'same');
    assert.equal(await sha256(one), await sha256(two));
    await fs.writeFile(two, 'different');
    assert.notEqual(await sha256(one), await sha256(two));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
