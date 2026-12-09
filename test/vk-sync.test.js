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
  callApi,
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
  assert.equal(error.blocked, false);
  assert.equal(error.restoreUrl, null);
});

test('VkError отличает блокировку аккаунта от истёкшего токена', () => {
  // ВК отвечает кодом 5 в обоих случаях; различает их только ban_info.
  const blocked = new VkError(5, 'user is blocked', 'audio.get', {
    blocked: true,
    restoreUrl: 'https://m.vk.com/login?act=blocked&api_hash=abc',
  });
  assert.equal(blocked.code, 5);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.restoreUrl, 'https://m.vk.com/login?act=blocked&api_hash=abc');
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

test('папка подборки: запрещённые Windows символы заменяются', () => {
  const sync = new VkSync({ libraryRoot: 'C:/lib', userDataDir: 'C:/data' });
  assert.equal(sync.folderForPlaylist('Loli in early 20s / Rory in early 20s'), 'Loli in early 20s _ Rory in early 20s');
  assert.equal(sync.folderForPlaylist('mode: субисабойс'), 'mode_ субисабойс');
  assert.equal(sync.folderForPlaylist('  вайб  '), 'вайб');
  assert.equal(sync.folderForPlaylist(''), 'Без названия');
});

test('синхронизация подборок: файлы в «Моей музыке», память подборки отдельная', async () => {
  const { root, library, userData } = await makeWorkspace(['A - One.mp3']);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 200, artist: 'A', title: 'One', date: 20, url: 'http://x' },
    ]);
    sync.listPlaylists = async () => ([
      { id: 30, owner_id: 1, title: 'чоткая музыка', count: 2 },
    ]);
    sync.listPlaylistAudio = async () => ([
      { owner_id: 1, id: 900, artist: 'X', title: 'Hit', date: 90, url: 'http://p1' },
      { owner_id: 1, id: 901, artist: 'Y', title: 'Miss', date: 80 },
    ]);
    sync.download = async (url, target) => { await fs.writeFile(target, 'p'.repeat(30000)); return 30000; };

    const summary = await sync.run('token', { ownerId: 1 });
    assert.equal(summary.playlists.length, 1);
    const entry = summary.playlists[0];
    assert.equal(entry.folder, 'чоткая музыка');
    assert.equal(entry.total, 2);
    assert.equal(entry.downloaded, 1);
    assert.equal(entry.noUrl, 1);

    // Отдельной папки подборки больше нет: файл лёг в общую «Мою музыку».
    await assert.rejects(() => fs.stat(path.join(library, 'Плейлисты', 'чоткая музыка')));
    assert.deepEqual((await fs.readdir(path.join(library, 'Моя музыка'))).sort(), ['A - One.mp3', 'X - Hit.mp3']);
    // Ключи подборки считаются из записей ВК, включая архивные без ссылки:
    // в подборке они числятся, просто скачать их нечего.
    assert.deepEqual(entry.keys.sort(), ['x\u0000hit', 'y\u0000miss']);

    // Память подборки отдельная: «Моя музыка» её не видит.
    const state = await sync.loadState();
    assert.deepEqual(Object.keys(state.playlists), ['чоткая музыка']);
    assert.equal(state.playlists['чоткая музыка'].files['1_900'], 'X - Hit.mp3');
    assert.deepEqual(state.playlists['чоткая музыка'].managed, ['1_900']);
    assert.equal(state.files['1_900'], undefined);
    assert.deepEqual(state.managed, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('пропавший из подборки ВК трек не удаляет общий файл', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const folder = path.join(library, 'Моя музыка');
    await fs.writeFile(path.join(folder, 'Manual - Keep.mp3'), 'mine');
    // Этот файл качал плеер для подборки, но ВК его из подборки убрал.
    await fs.writeFile(path.join(folder, 'Gone - Track.mp3'), 'downloaded');

    const sync = makeSync(library, userData, []);
    sync.listPlaylists = async () => ([{ id: 55, owner_id: 1, title: 'вайб', count: 1 }]);
    sync.listPlaylistAudio = async () => ([
      { owner_id: 1, id: 100, artist: 'Manual', title: 'Keep', date: 10, url: 'http://k' },
    ]);
    const state = await sync.loadState();
    state.playlists['вайб'] = { files: { '1_777': 'Gone - Track.mp3' }, managed: ['1_777'] };
    await sync.persist();

    const summary = await sync.run('token', { ownerId: 1 });
    assert.equal(summary.playlists[0].present, 1);
    // В общей папке удалять нельзя: файл может быть нужен «Моей музыке».
    assert.equal(summary.playlists[0].removed, 0);
    assert.deepEqual((await fs.readdir(folder)).sort(), ['Gone - Track.mp3', 'Manual - Keep.mp3']);
    const after = await sync.loadState();
    assert.deepEqual(after.playlists['вайб'], { files: { '1_100': 'Manual - Keep.mp3' }, managed: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('без ownerId подборки не запрашиваются', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, []);
    let called = false;
    sync.listPlaylists = async () => { called = true; return []; };
    const summary = await sync.run('token');
    assert.equal(called, false);
    assert.deepEqual(summary.playlists, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('одна песня двумя записями ВК скачивается одним файлом', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'Кишлак', title: 'Эй', duration: 150, date: 30, url: 'http://a' },
      { owner_id: 1, id: 200, artist: 'Кишлак', title: 'Эй', duration: 150, date: 20, url: 'http://b' },
      // Другая длительность — другая версия, её оставляем отдельным файлом.
      { owner_id: 1, id: 100, artist: 'Кишлак', title: 'Эй', duration: 210, date: 10, url: 'http://c' },
    ]);
    sync.download = async (url, target) => { await fs.writeFile(target, 'x'.repeat(30000)); return 30000; };

    const summary = await sync.run('token');
    assert.equal(summary.total, 2);
    assert.equal(summary.downloaded, 2);
    assert.deepEqual((await fs.readdir(path.join(library, 'Моя музыка'))).sort(), ['Кишлак - Эй (2).mp3', 'Кишлак - Эй.mp3']);

    const state = await sync.loadState();
    // Запись-дубль смотрит на файл близнеца, а не на свой.
    assert.equal(state.files['1_200'], state.files['1_300']);
    assert.equal(state.files['1_100'], 'Кишлак - Эй (2).mp3');

    // Повторный прогон ничего не докачивает: дубль уже знает про общий файл.
    const again = await sync.run('token');
    assert.equal(again.downloaded, 0);
    assert.equal(again.missing, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('удаление записи не сносит файл, нужный её дублю', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    await fs.writeFile(path.join(dir, 'Кишлак - Эй.mp3'), 'x'.repeat(30000));
    const sync = makeSync(library, userData, [
      // В ВК осталась только одна из двух одинаковых записей.
      { owner_id: 1, id: 300, artist: 'Кишлак', title: 'Эй', duration: 150, date: 30, url: 'http://a' },
    ]);
    const state = await sync.loadState();
    state.files = { '1_300': 'Кишлак - Эй.mp3', '1_200': 'Кишлак - Эй.mp3' };
    state.managed = ['1_200', '1_300'];
    await sync.persist();

    const summary = await sync.run('token');
    assert.equal(summary.removed, 0);
    assert.equal(summary.downloaded, 0);
    assert.deepEqual(await fs.readdir(dir), ['Кишлак - Эй.mp3']);
    const after = await sync.loadState();
    assert.deepEqual(after.managed, ['1_300']);
    assert.equal(after.files['1_200'], undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('неполный список ВК не удаляет живые файлы', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    await fs.writeFile(path.join(dir, 'A - One.mp3'), 'one');
    await fs.writeFile(path.join(dir, 'B - Two.mp3'), 'two');

    const sync = makeSync(library, userData, []);
    // ВК ответил только частью списка: count=5, а записей пришло одна.
    sync.listAudio = async () => {
      const records = [{ owner_id: 1, id: 300, artist: 'A', title: 'One', date: 30, url: 'http://x' }];
      records.complete = false;
      records.reported = 5;
      return records;
    };
    const state = await sync.loadState();
    state.files = { '1_300': 'A - One.mp3', '1_200': 'B - Two.mp3' };
    state.managed = ['1_200'];
    await sync.persist();

    const summary = await sync.run('token');
    assert.equal(summary.removed, 0);
    // Файл, которого не было в неполном ответе, остался на месте.
    assert.deepEqual((await fs.readdir(dir)).sort(), ['A - One.mp3', 'B - Two.mp3']);
    const after = await sync.loadState();
    assert.deepEqual(after.managed, ['1_200']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('пагинация дочитывает список, если ВК отдаёт короткую страницу', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = new VkSync({ libraryRoot: library, userDataDir: userData });
    // Первая страница короче PAGE_SIZE, но count говорит: записей 300.
    const pages = [
      { count: 300, items: Array.from({ length: 120 }, (_, i) => ({ owner_id: 1, id: i + 1 })) },
      { count: 300, items: Array.from({ length: 180 }, (_, i) => ({ owner_id: 1, id: i + 121 })) },
    ];
    let calls = 0;
    sync.apiBase = 'http://stub';
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      calls += 1;
      const body = pages[Math.min(calls - 1, pages.length - 1)];
      return { ok: true, text: async () => JSON.stringify({ response: body }) };
    };
    try {
      const records = await sync.listAudio('token');
      assert.equal(records.length, 300);
      assert.equal(records.complete, true);
      assert.ok(calls >= 2);
    } finally {
      global.fetch = originalFetch;
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('автор-сообщество догружается по «клубному» id', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = new VkSync({ libraryRoot: library, userDataDir: userData });
    const AUTHOR = 2000440382;
    // extended-список: author нет в groups, только сама подборка.
    sync.listAudio = async () => [];
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async (url) => {
      const href = String(url);
      calls.push(href);
      if (href.includes('audio.getPlaylists')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            response: {
              count: 1,
              items: [{
                id: 53, owner_id: 433141315, title: 'чоткая музыка', count: 0,
                original: { owner_id: AUTHOR, access_key: 'key' },
                photo: {},
              }],
              profiles: [], groups: [],
            },
          }),
        };
      }
      if (href.includes('groups.getById')) {
        // ВК отдаёт имя только для «клубного» id без приставки.
        assert.match(href, /group_ids=440382\b/);
        return {
          ok: true,
          text: async () => JSON.stringify({
            response: { groups: [{ id: 440382, name: 'Встреча выпуска!', photo_200: 'http://p' }], profiles: [] },
          }),
        };
      }
      throw new Error(`неожиданный запрос: ${href}`);
    };
    try {
      const list = await sync.listPlaylists('token', 433141315);
      assert.equal(list.length, 1);
      const author = list.people.get(AUTHOR);
      assert.equal(author?.name, 'Встреча выпуска!');
      assert.equal(author?.photo_200, 'http://p');
    } finally {
      global.fetch = originalFetch;
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('блокировка аккаунта разбирается из ответа ВК, а не как истёкший токен', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    text: async () => JSON.stringify({
      error: {
        error_code: 5,
        error_msg: 'User authorization failed: user is blocked.',
        ban_info: {
          member_name: 'Kirill',
          message: 'Your account has been blocked',
          restore_url: 'https://m.vk.com/login?act=blocked&api_hash=abc',
        },
      },
    }),
  });
  try {
    await assert.rejects(
      () => callApi('audio.get', { count: 1 }, 'token', 'http://stub/'),
      (error) => {
        assert.equal(error.code, 5);
        assert.equal(error.blocked, true);
        assert.equal(error.restoreUrl, 'https://m.vk.com/login?act=blocked&api_hash=abc');
        return true;
      },
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('массовое исчезновение треков удаляется только со второго прогона', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    const files = Array.from({ length: 20 }, (_, i) => `A - T${i}.mp3`);
    for (const file of files) await fs.writeFile(path.join(dir, file), 'x');

    const sync = makeSync(library, userData, []);
    // ВК отдал только один трек из двадцати — похоже на сбой, а не на чистку.
    sync.listAudio = async () => {
      const records = [{ owner_id: 1, id: 1, artist: 'A', title: 'T0', date: 1, url: 'http://x' }];
      records.complete = true;
      return records;
    };
    const state = await sync.loadState();
    state.files = Object.fromEntries(files.map((file, i) => [`1_${i + 1}`, file]));
    state.managed = files.map((_, i) => `1_${i + 1}`);
    await sync.persist();

    const first = await sync.run('token');
    assert.equal(first.removed, 0);
    assert.equal(first.withheld, 19);
    assert.equal((await fs.readdir(dir)).length, 20);

    // Тот же ответ второй раз — это уже подтверждённая чистка.
    const second = await sync.run('token');
    assert.equal(second.removed, 19);
    assert.deepEqual(await fs.readdir(dir), ['A - T0.mp3']);
    // Убранные файлы не стёрты: они в «Восстановленные/Убрано из ВК».
    const restored = await fs.readdir(path.join(library, 'Восстановленные'));
    assert.equal(restored.length, 1);
    assert.match(restored[0], /^Убрано из ВК/);
    const parked = await fs.readdir(path.join(library, 'Восстановленные', restored[0], 'Моя музыка'));
    assert.equal(parked.length, 19);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('разные треки с одинаковым именем файла не затирают друг друга', async () => {  // «A/B» и «A:B» дают одинаковое имя файла после чистки запрещённых символов.
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 200, artist: 'A/B', title: 'Track', duration: 180, date: 20, url: 'http://a' },
      { owner_id: 2, id: 100, artist: 'A:B', title: 'Track', duration: 205, date: 10, url: 'http://b' },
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

// --- Подмена файла: в имени трека лежала другая запись ----------------------

// Минимальный CBR-файл нужной длительности: probeDuration читает настоящие
// кадры MPEG, поэтому для проверки длительности нужен настоящий mp3-заголовок.
const FRAME_SECONDS = 1152 / 44100;
const FRAME_BYTES = 417; // 128 кбит/с, 44.1 кГц, без padding

function mp3OfSeconds(seconds) {
  const frames = Math.max(1, Math.round(seconds / FRAME_SECONDS));
  const frame = Buffer.alloc(FRAME_BYTES);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const parts = [];
  for (let i = 0; i < frames; i += 1) parts.push(frame);
  return Buffer.concat(parts);
}

async function writeMp3(directory, name, seconds) {
  await fs.writeFile(path.join(directory, name), mp3OfSeconds(seconds));
}

test('файл с чужим звуком под именем ВК меняется местами с копией', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    // Под каноническим именем лежит другая запись (134 с), правильная — в копии.
    await writeMp3(dir, 'shadowraze - mode alohadance.mp3', 134);
    await writeMp3(dir, 'shadowraze - mode alohadance (2).mp3', 90);
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 382, artist: 'shadowraze', title: 'mode alohadance', duration: 90, date: 10 },
    ]);

    const summary = await sync.run('token');
    assert.equal(summary.downloaded, 0, 'обе записи уже на диске — качать нечего');
    assert.equal(summary.swapped, 1);

    // Настоящий трек встал на своё имя, старая запись — в копию с номером.
    const canonical = await sync.probeDuration(path.join(dir, 'shadowraze - mode alohadance.mp3'));
    const copy = await sync.probeDuration(path.join(dir, 'shadowraze - mode alohadance (2).mp3'));
    assert.ok(Math.abs(canonical - 90) < 2, `ожидали 90 с, получили ${canonical}`);
    assert.ok(copy > 130, `старая запись должна остаться, получили ${copy}`);
    assert.deepEqual((await fs.readdir(dir)).sort(), [
      'shadowraze - mode alohadance (2).mp3',
      'shadowraze - mode alohadance.mp3',
    ]);

    // Память синка указывает на правильный файл.
    const state = await sync.loadState();
    assert.equal(state.files['1_382'], 'shadowraze - mode alohadance.mp3');

    // Второй прогон ничего не переставляет и не качает.
    const again = await sync.run('token');
    assert.equal(again.swapped, 0);
    assert.equal(again.downloaded, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('без подходящей копии трек перекачивается, старый файл уходит в «Восстановленные»', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    await writeMp3(dir, 'A - Song.mp3', 200);
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 7, artist: 'A', title: 'Song', duration: 120, date: 10, url: 'http://x' },
    ]);
    sync.download = async (url, target) => {
      const bytes = mp3OfSeconds(120);
      await fs.writeFile(target, bytes);
      return bytes.length;
    };

    const summary = await sync.run('token');
    assert.equal(summary.downloaded, 1);
    assert.equal(summary.parkedStale, 1);

    // Под именем трека — правильная запись, а не перезапись старой.
    const actual = await sync.probeDuration(path.join(dir, 'A - Song.mp3'));
    assert.ok(Math.abs(actual - 120) < 2, `ожидали 120 с, получили ${actual}`);

    // Старая запись не удалена: она в «Восстановленные».
    const restored = path.join(library, 'Восстановленные');
    const batches = await fs.readdir(restored);
    assert.equal(batches.length, 1);
    const parked = await fs.readdir(path.join(restored, batches[0]));
    assert.deepEqual(parked, ['A - Song.mp3']);
    const parkedDuration = await sync.probeDuration(path.join(restored, batches[0], 'A - Song.mp3'));
    assert.ok(parkedDuration > 190, `старый файл должен сохраниться, получили ${parkedDuration}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('план тоже не считает чужой файл найденным треком', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    await writeMp3(dir, 'A - Song.mp3', 200);
    await writeMp3(dir, 'A - Song (2).mp3', 120);
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 7, artist: 'A', title: 'Song', duration: 120, date: 10 },
    ]);
    const plan = await sync.plan('token');
    assert.equal(plan.missing.length, 0);
    assert.equal(plan.present.length, 1);
    assert.equal(plan.present[0].file, 'A - Song (2).mp3');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// --- Авторы подборок --------------------------------------------------------

test('автор подборки берётся из original, а не из владельца-пользователя', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = new VkSync({ libraryRoot: library, userDataDir: userData });
    sync.apiBase = 'http://stub';
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        response: {
          count: 3,
          items: [
            // Своя подборка: автора ВК отдельно не присылает.
            { id: 57, owner_id: 433141315, title: 'eternal prime', count: 1, permissions: { edit: true } },
            // Сохранённая чужая: owner_id — пользователь, автор — в original.
            {
              id: 49, owner_id: 433141315, title: 'asd', count: 1,
              original: { playlist_id: 118, owner_id: 437147603, access_key: 'k' },
              followed: { playlist_id: 49, owner_id: 433141315 },
              permissions: { edit: false },
            },
            // Автор — сообщество без имени: подпись не должна остаться пустой.
            {
              id: 53, owner_id: 433141315, title: 'чоткая музыка', count: 1,
              original: { playlist_id: 3, owner_id: 2000440382, access_key: 'k' },
              permissions: { edit: false },
            },
          ],
          profiles: [
            { id: 433141315, first_name: 'Кирилл', last_name: 'Чижевский', photo_200: 'https://p/me.jpg' },
            { id: 437147603, first_name: 'Timur', last_name: 'Leonov', photo_200: 'https://p/timur.jpg' },
          ],
          groups: [],
        },
      }),
    });
    let list;
    try {
      list = await sync.listPlaylists('token', 433141315);
    } finally {
      global.fetch = originalFetch;
    }
    assert.equal(list.length, 3);
    assert.equal(list.people.get(437147603).first_name, 'Timur');
    assert.equal(list.people.get(433141315).last_name, 'Чижевский');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('подборка получает имя автора, а не «Моя»/«Из ВК»', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const sync = makeSync(library, userData, []);
    sync.listPlaylists = async () => {
      const list = [
        { id: 57, owner_id: 1, title: 'вайб', count: 0, permissions: { edit: true } },
        {
          id: 49, owner_id: 1, title: 'asd', count: 0,
          original: { playlist_id: 118, owner_id: 42, access_key: 'k' },
          permissions: { edit: false },
        },
        {
          id: 53, owner_id: 1, title: 'чоткая музыка', count: 0,
          original: { playlist_id: 3, owner_id: 77, access_key: 'k' },
          permissions: { edit: false },
        },
      ];
      list.people = new Map([
        [1, { id: 1, first_name: 'Кирилл', last_name: 'Чижевский', photo_200: 'https://p/me.jpg' }],
        [42, { id: 42, first_name: 'Timur', last_name: 'Leonov', photo_200: 'https://p/t.jpg' }],
      ]);
      return list;
    };
    sync.listPlaylistAudio = async () => [];

    const summary = await sync.run('token', { ownerId: 1 });
    const byName = new Map(summary.playlists.map((item) => [item.folder, item]));

    assert.deepEqual(byName.get('вайб').owner, {
      id: 1, name: 'Кирилл Чижевский', photo: 'https://p/me.jpg',
    });
    assert.equal(byName.get('вайб').mine, true);

    assert.deepEqual(byName.get('asd').owner, {
      id: 42, name: 'Timur Leonov', photo: 'https://p/t.jpg',
    });
    assert.equal(byName.get('asd').mine, false, 'чужая подборка не «моя»');

    // Сообщество без имени: подпись понятная, а не пустая строка.
    assert.equal(byName.get('чоткая музыка').owner.name, 'Автор подборки');
    assert.equal(byName.get('чоткая музыка').owner.id, 77);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// --- Две версии одной песни не отбирают имя друг у друга ---------------------

test('две разные версии песни делят имя без перестановок', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    // Под именем трека уже лежит версия на 135 с — она и есть хозяин имени.
    await writeMp3(dir, 'Flawed Mangoes - Dramamine.mp3', 135);
    await writeMp3(dir, 'Flawed Mangoes - Dramamine (2).mp3', 206);
    const first = makeSync(library, userData, [
      // Две РАЗНЫЕ записи ВК с одинаковыми исполнителем и названием.
      { owner_id: 1, id: 10, artist: 'Flawed Mangoes', title: 'Dramamine', duration: 135, date: 20 },
      { owner_id: 1, id: 11, artist: 'Flawed Mangoes', title: 'Dramamine', duration: 206, date: 10 },
    ]);

    const summary = await first.run('token');
    assert.equal(summary.swapped, 0, 'версии не должны меняться местами');
    assert.equal(summary.parkedStale, 0, 'ни один файл не должен уезжать в «Восстановленные»');

    // Оба файла на месте и с прежними длинами.
    const a = await first.probeDuration(path.join(dir, 'Flawed Mangoes - Dramamine.mp3'));
    const b = await first.probeDuration(path.join(dir, 'Flawed Mangoes - Dramamine (2).mp3'));
    assert.ok(Math.abs(a - 135) < 2, `первый файл должен остаться 135 с, получили ${a}`);
    assert.ok(Math.abs(b - 206) < 2, `второй файл должен остаться 206 с, получили ${b}`);

    // И следующий прогон тоже ничего не трогает.
    const again = await first.run('token');
    assert.equal(again.swapped, 0);
    assert.equal(again.downloaded, 0);
    assert.equal(again.parkedStale, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('подборки: версия чужой подборки не отбирает имя у «Моей музыки»', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    await writeMp3(dir, 'Vague003 - drowning (sped up).mp3', 98);
    await writeMp3(dir, 'Vague003 - drowning (sped up) (2).mp3', 66);
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 5, artist: 'Vague003', title: 'drowning (sped up)', duration: 98, date: 20 },
    ]);
    sync.listPlaylists = async () => {
      const list = [{ id: 77, owner_id: 1, title: 'asd', count: 1, permissions: { edit: false } }];
      list.people = new Map([[1, { id: 1, first_name: 'Кирилл', last_name: 'Чижевский' }]]);
      return list;
    };
    // В подборке лежит ДРУГАЯ версия той же песни (66 с).
    sync.listPlaylistAudio = async () => ([
      { owner_id: 2, id: 66, artist: 'Vague003', title: 'drowning (sped up)', duration: 66, date: 10 },
    ]);

    const summary = await sync.run('token', { ownerId: 1 });
    assert.equal(summary.swapped, 0, 'имя «Моей музыки» не должно переезжать в подборку');
    assert.equal(summary.parkedStale, 0);

    const main = await sync.probeDuration(path.join(dir, 'Vague003 - drowning (sped up).mp3'));
    assert.ok(Math.abs(main - 98) < 2, `главный файл должен остаться 98 с, получили ${main}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// --- Удалённое человеком не возвращается ------------------------------------

test('удалённую песню синхронизация не скачивает заново', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    const { rememberDeletion } = require('../deletions');
    const { songKey } = require('../clean-names');
    // Человек удалил трек, который всё ещё лежит в ВК.
    await rememberDeletion(userData, { key: songKey('A', 'One'), file: 'A - One.mp3' });
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'A', title: 'One', duration: 90, date: 30, url: 'http://x' },
      { owner_id: 1, id: 301, artist: 'B', title: 'Two', duration: 90, date: 20, url: 'http://y' },
    ]);
    let downloads = 0;
    sync.download = async (url, target) => {
      downloads += 1;
      await fs.writeFile(target, 'bytes');
      return 5;
    };

    const summary = await sync.run('token');
    // Скачался только второй трек, удалённый пропущен.
    assert.equal(downloads, 1);
    assert.equal(summary.deleted, 1);
    assert.deepEqual(await fs.readdir(dir), ['B - Two.mp3']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('план не считает удалённую песню пропавшей', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const { rememberDeletion } = require('../deletions');
    const { songKey } = require('../clean-names');
    await rememberDeletion(userData, { key: songKey('A', 'One'), file: 'A - One.mp3' });
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'A', title: 'One', duration: 90, date: 30, url: 'http://x' },
      { owner_id: 1, id: 301, artist: 'B', title: 'Two', duration: 90, date: 20, url: 'http://y' },
    ]);

    const plan = await sync.plan('token');
    assert.deepEqual(plan.missing.map((item) => item.key), ['1_301']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('вернувшийся файл снимает запрет на скачивание', async () => {
  const { root, library, userData } = await makeWorkspace([]);
  try {
    const dir = path.join(library, 'Моя музыка');
    const { rememberDeletion } = require('../deletions');
    const { songKey } = require('../clean-names');
    await rememberDeletion(userData, { key: songKey('A', 'One'), file: 'A - One.mp3' });
    // Человек вернул файл из «Восстановленных»: песня снова нормальная.
    await fs.writeFile(path.join(dir, 'A - One.mp3'), 'returned');
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 300, artist: 'A', title: 'One', duration: 90, date: 30, url: 'http://x' },
    ]);

    const summary = await sync.run('token');
    assert.equal(summary.deleted, 0);
    assert.equal(summary.missing, 0);
    assert.equal(summary.downloaded, 0);
    assert.deepEqual(await fs.readdir(dir), ['A - One.mp3']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// --- Уже скачанное не качается заново ---------------------------------------
//
// Человек может заранее скопировать музыку: в корень выбранной папки, в свою
// подпапку, или выбрать папкой саму «Мою музыку». Раньше синк смотрел только
// в «Мою музыку», не узнавал такие файлы и качал весь список заново поверх них.

test('музыка лежит в корне выбранной папки — повторно не качается', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-sync-flat-'));
  const library = path.join(root, 'library');
  const userData = path.join(root, 'userdata');
  await fs.mkdir(library, { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  try {
    // Файл лежит прямо в выбранной папке, без подпапки «Моя музыка».
    await fs.writeFile(path.join(library, 'A - One.mp3'), 'x'.repeat(40000));

    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 10, artist: 'A', title: 'One', duration: 100, date: 30, url: 'http://a' },
    ]);
    let downloads = 0;
    sync.download = async (url, target) => {
      downloads += 1;
      await fs.writeFile(target, 'y'.repeat(40000));
      return 40000;
    };

    const summary = await sync.run('token');
    assert.equal(downloads, 0, 'файл уже на диске — качать нечего');
    assert.equal(summary.present, 1);
    assert.equal(summary.downloaded, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('папкой выбрана сама «Моя музыка» — файлы находятся, а не качаются заново', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-sync-self-'));
  const library = path.join(root, 'Моя музыка');
  const userData = path.join(root, 'userdata');
  await fs.mkdir(library, { recursive: true });
  await fs.mkdir(userData, { recursive: true });
  try {
    await fs.writeFile(path.join(library, 'A - One.mp3'), 'x'.repeat(40000));

    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 10, artist: 'A', title: 'One', duration: 100, date: 30, url: 'http://a' },
    ]);
    let downloads = 0;
    sync.download = async (url, target) => {
      downloads += 1;
      await fs.writeFile(target, 'y'.repeat(40000));
      return 40000;
    };

    const summary = await sync.run('token');
    assert.equal(downloads, 0, 'не должно появляться «Моя музыка/Моя музыка»');
    assert.equal(summary.present, 1);
    // Вложенной папки нет — иначе файлы легли бы в неё.
    await assert.rejects(() => fs.stat(path.join(library, 'Моя музыка')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('имя файла с длинным тире и номером трека узнаётся', async () => {
  const { root, library, userData } = await makeWorkspace(['A - One.mp3']);
  try {
    const dir = path.join(library, 'Моя музыка');
    // Имена, которые понимает сканер библиотеки, но раньше не понимал синк.
    await fs.rm(path.join(dir, 'A - One.mp3'), { force: true });
    await fs.writeFile(path.join(dir, '01. A — One.mp3'), 'x'.repeat(40000));

    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 10, artist: 'A', title: 'One', duration: 100, date: 30, url: 'http://a' },
    ]);
    let downloads = 0;
    sync.download = async (url, target) => {
      downloads += 1;
      await fs.writeFile(target, 'y'.repeat(40000));
      return 40000;
    };

    const summary = await sync.run('token');
    assert.equal(downloads, 0, 'это тот же трек, файл уже есть');
    assert.equal(summary.present, 1);
    assert.equal(summary.downloaded, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('вход в ВК при пустой памяти не перекачивает уже лежащую музыку', async () => {
  const { root, library, userData } = await makeWorkspace(['A - One.mp3', 'B - Two.mp3']);
  try {
    // Свежая установка или вход в другой аккаунт: памяти синка нет вообще.
    const sync = makeSync(library, userData, [
      { owner_id: 1, id: 10, artist: 'A', title: 'One', duration: 100, date: 30, url: 'http://a' },
      { owner_id: 1, id: 11, artist: 'B', title: 'Two', duration: 110, date: 20, url: 'http://b' },
    ]);
    let downloads = 0;
    sync.download = async (url, target) => {
      downloads += 1;
      await fs.writeFile(target, 'y'.repeat(40000));
      return 40000;
    };

    const summary = await sync.run('token');
    assert.equal(downloads, 0, 'файлы уже на диске — качать нечего');
    assert.equal(summary.present, 2);
    assert.equal(summary.downloaded, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
