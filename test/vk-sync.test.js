'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  safeFileName,
  sortByDate,
  trackKey,
  splitFileName,
  audioId,
  VkSync,
  VkError,
} = require('../vk-sync');

test('имя файла как в прошлой синхронизации: «Исполнитель - Название.mp3»', () => {
  assert.equal(safeFileName('Freddie Dredd', 'Causing Havoc'), 'Freddie Dredd - Causing Havoc.mp3');
  assert.equal(safeFileName('$uicideboy$', 'DIEMONDS'), '$uicideboy$ - DIEMONDS.mp3');
});

test('недопустимые для Windows символы заменяются, а не теряются', () => {
  assert.equal(safeFileName('AC/DC', 'Back?In:Black'), 'AC_DC - Back_In_Black.mp3');
  assert.ok(!safeFileName('A', 'B'.repeat(400)).includes('\\'));
  assert.ok(safeFileName('A', 'B'.repeat(400)).length < 255);
});

test('служебные приписки не попадают в имя файла', () => {
  assert.equal(
    safeFileName('FACE', 'Недоволен [vk.com_reuploads]'),
    'FACE - Недоволен.mp3',
  );
});

test('пустые поля не ломают имя', () => {
  assert.equal(safeFileName('', ''), 'Неизвестный исполнитель - Без названия.mp3');
});

test('порядок ВК: свежие записи идут первыми', () => {
  const sorted = sortByDate([
    { id: 1, date: 10 },
    { id: 2, date: 30 },
    { id: 3, date: 20 },
  ]);
  assert.deepEqual(sorted.map((item) => item.id), [2, 3, 1]);
});

test('audio-id собирается из владельца и номера', () => {
  assert.equal(audioId({ owner_id: 433141315, id: 456241824 }), '433141315_456241824');
  assert.equal(audioId({ owner_id: -2001173287, id: 134173287 }), '-2001173287_134173287');
});

test('ключ трека игнорирует регистр, приписки и знаки', () => {
  assert.equal(
    trackKey('$UICIDEBOY$', 'DIEMONDS [vk.com_reuploads]'),
    trackKey('$uicideboy$', 'Diemonds'),
  );
  assert.notEqual(trackKey('Nirvana', 'Drain You'), trackKey('Nirvana', 'Rape Me'));
});

test('имя файла разбирается обратно на исполнителя и название', () => {
  assert.deepEqual(splitFileName('shoore - вышел покурить - никто из вас.mp3'), {
    artist: 'shoore',
    title: 'вышел покурить - никто из вас',
  });
  assert.deepEqual(splitFileName('без разделителя.mp3'), { artist: '', title: 'без разделителя' });
});

test('VkError хранит код и понятный текст', () => {
  const error = new VkError(5, 'Токен не принят', 'audio.get');
  assert.equal(error.code, 5);
  assert.equal(error.message, 'Токен не принят');
  assert.equal(error.method, 'audio.get');
});

// --- Планирование синхронизации без сети -------------------------------------

async function makeWorkspace(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-sync-'));
  const library = path.join(root, 'library');
  const userData = path.join(root, 'userdata');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  for (const name of files) {
    await fs.writeFile(path.join(library, 'Моя музыка', name), 'audio');
  }
  return { root, library, userData };
}

function makeSync(library, userData, records) {
  const sync = new VkSync({ libraryRoot: library, userDataDir: userData });
  sync.listAudio = async () => records;
  return sync;
}

test('план: находит уже скачанное, недостающее и удалённое в ВК', async () => {
  const { root, library, userData } = await makeWorkspace(['Freddie Dredd - Causing Havoc.mp3']);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'New Artist', title: 'Fresh', date: 30, url: 'http://x' },
      { owner_id: 1, id: 200, artist: 'Freddie Dredd', title: 'Causing Havoc', date: 20 },
    ]);
    // Этот трек качал сам плеер, но в ВК его уже убрали.
    const state = await sync.loadState();
    state.managed = ['1_100'];
    state.files['1_100'] = 'Old - Gone.mp3';
    await fs.writeFile(path.join(library, 'Моя музыка', 'Old - Gone.mp3'), 'audio');
    await sync.persist();

    const plan = await sync.plan('token');
    assert.equal(plan.records.length, 2);
    assert.deepEqual(plan.present.map((item) => item.key), ['1_200']);
    assert.deepEqual(plan.missing.map((item) => item.key), ['1_300']);
    assert.deepEqual(plan.removed.map((item) => item.key), ['1_100']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('план: файл, переименованный вручную, не скачивается заново', async () => {
  const { root, library, userData } = await makeWorkspace(['new artist - fresh.mp3']);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'New Artist', title: 'Fresh', date: 30, url: 'http://x' },
    ]);
    const plan = await sync.plan('token');
    assert.equal(plan.missing.length, 0);
    assert.equal(plan.present[0].file, 'new artist - fresh.mp3');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('синхронизация пишет порядок ВК для плеера', async () => {
  const { root, library, userData } = await makeWorkspace(['A - One.mp3', 'B - Two.mp3']);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'B', title: 'Two', date: 30 },
      { owner_id: 1, id: 200, artist: 'A', title: 'One', date: 20 },
    ]);
    const summary = await sync.run('token');
    assert.equal(summary.downloaded, 0);

    const order = JSON.parse(await fs.readFile(path.join(userData, 'vk-order.json'), 'utf8'));
    assert.deepEqual(order.order, ['B - Two.mp3', 'A - One.mp3']);
    assert.equal(order.source, 'vk-sync');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ошибка скачивания одного трека не срывает остальные', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'A', title: 'No Link', date: 30 },
      { owner_id: 1, id: 200, artist: 'B', title: 'Broken', date: 20, url: 'http://bad' },
      { owner_id: 1, id: 100, artist: 'C', title: 'Good', date: 10, url: 'http://good' },
    ]);
    sync.download = async (url, target) => {
      if (url === 'http://bad') throw new Error('HTTP 404');
      await fs.writeFile(target, 'x'.repeat(30000));
      return 30000;
    };
    const summary = await sync.run('token');
    assert.equal(summary.downloaded, 1);
    assert.equal(summary.noUrl, 1);
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].title, 'Broken');
    const files = await fs.readdir(path.join(library, 'Моя музыка'));
    assert.deepEqual(files, ['C - Good.mp3']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('разные треки с одинаковым именем файла не затирают друг друга', async () => {
  // «A/B» и «A:B» дают одинаковое имя файла после чистки запрещённых символов.
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 200, artist: 'A/B', title: 'Track', date: 20, url: 'http://a' },
      { owner_id: 2, id: 100, artist: 'A:B', title: 'Track', date: 10, url: 'http://b' },
    ]);
    sync.download = async (url, target) => {
      await fs.writeFile(target, url === 'http://a' ? 'a'.repeat(30000) : 'b'.repeat(30000));
      return 30000;
    };
    const summary = await sync.run('token');
    assert.equal(summary.downloaded, 2);
    const files = (await fs.readdir(path.join(library, 'Моя музыка'))).sort();
    assert.deepEqual(files, ['A_B - Track (2).mp3', 'A_B - Track.mp3']);
    // Второй файл — действительно второй трек, а не перезапись первого.
    const first = await fs.readFile(path.join(library, 'Моя музыка', 'A_B - Track.mp3'), 'utf8');
    const second = await fs.readFile(path.join(library, 'Моя музыка', 'A_B - Track (2).mp3'), 'utf8');
    assert.notEqual(first[0], second[0]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
