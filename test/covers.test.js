'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CoverCache, artistExact, artistNameMatch, artistRelated, baseTitle, isGoodMatch, matchKind, queryVariants, titleTypo, translit } = require('../covers');

const hit = (artist, title) => ({ artist, title, art: 'https://example.test/cover.jpg', album: '', source: 'test' });

test('обложка находится при точном совпадении', () => {
  assert.equal(isGoodMatch('Justin Bieber', 'Sorry', hit('Justin Bieber', 'Sorry')), true);
  assert.equal(isGoodMatch('$uicideboy$', 'Carrollton', hit('$uicideboy$', 'Carrollton')), true);
});

test('у ремикса берётся обложка оригинала', () => {
  assert.equal(
    isGoodMatch(
      'Lil Uzi Vert',
      'XO Tour Llif3 part 2 (s7eepy beats remix)',
      hit('Lil Uzi Vert', 'XO TOUR Llif3'),
    ),
    true,
  );
  assert.equal(baseTitle('Song (DJ X Remix)'), 'song');
});

test('кириллица и латиница сравниваются через транслит', () => {
  assert.equal(isGoodMatch('Молчат Дома', 'Судно', hit('Molchat Doma', 'Sudno')), true);
  assert.equal(translit('Привет'), 'privet');
});

test('чужая песня с тем же названием не подходит по исполнителю', () => {
  assert.equal(isGoodMatch('Six Zuni', 'X', hit('Marimba Orquesta La Voz de Zunil', 'X')), false);
});

test('запросы не содержат ремикс-приписок и ведущих точек', () => {
  const variants = queryVariants('. Feduk', 'Закрывай глаза');
  assert.ok(variants.includes('Feduk закрывай глаза'));
  assert.ok(variants.every((query) => !query.includes('.')));
  const remix = queryVariants('Lil Uzi Vert', 'XO Tour Llif3 part 2 (s7eepy beats remix)');
  assert.ok(remix.includes('Lil Uzi Vert xo tour llif3 part 2'));
});

test('старые промахи сбрасываются при новой версии матчера', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  await fs.writeFile(path.join(dir, 'misses.json'), JSON.stringify({ version: 1, keys: ['old'] }), 'utf8');
  const cache = new CoverCache(dir);
  assert.equal(await cache.isMiss('FEDUK', 'Моряк'), false);
  await cache.persistMisses();
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'misses.json'), 'utf8'));
  assert.ok(saved.version >= 3);
  assert.deepEqual(saved.keys, []);
  await fs.rm(dir, { recursive: true, force: true });
});

test('обложка другого трека того же исполнителя подставляется из кэша', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  // Два трека одного исполнителя: у первого есть картинка, второй — «ремикс».
  const file = path.join(dir, 'aaaa.jpg');
  await fs.writeFile(file, Buffer.alloc(4096, 1));
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({
      aaaa: { file: 'aaaa.jpg', artist: 'Lil Uzi Vert', title: 'XO TOUR Llif3', album: '', source: 'deezer' },
    }),
    'utf8',
  );
  const cache = new CoverCache(dir);
  const key = CoverCache.key('Lil Uzi Vert', 'XO TOUR Llif3 (remix)');
  const result = await cache.artistFallback('Lil Uzi Vert', 'XO TOUR Llif3 (remix)', key);
  assert.ok(result);
  assert.ok(result.file.endsWith('aaaa.jpg'));
  // Посторонний исполнитель обложку не получает.
  const other = await cache.artistFallback('Ramirez', 'Some Track', CoverCache.key('Ramirez', 'Some Track'));
  assert.equal(other, null);
  await fs.rm(dir, { recursive: true, force: true });
});

// Фолбэк искал исполнителя подстрокой, и «ом» оказывался внутри слова
// «автостоп-ом»: треку «Автостопом по фазе сна» досталась обложка «ОМ. — Будда».
// Сравнение должно идти по словам, а не по вхождению строки.
test('фолбэк не путает короткое имя исполнителя со словом внутри другого', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  await fs.writeFile(path.join(dir, 'bbbb.jpg'), Buffer.alloc(4096, 1));
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({
      bbbb: { file: 'bbbb.jpg', artist: 'ОМ.', title: 'Будда', album: '', source: 'deezer' },
    }),
    'utf8',
  );
  const cache = new CoverCache(dir);
  const key = CoverCache.key('Автостопом по фазе сна', 'мама, я сияю');
  assert.equal(await cache.artistFallback('Автостопом по фазе сна', 'мама, я сияю', key), null);
  await fs.rm(dir, { recursive: true, force: true });
});

// Фото исполнителя — это его лицо, а не обложка конкретной песни: на всех его
// треках оно уместно. Ограничение «3 разных песни на картинку» для него слишком
// строгое: у артиста с альбомом из 15 треков половина оставалась пустой.
test('фото исполнителя можно использовать на многих его треках', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  await fs.writeFile(path.join(dir, 'cccc.jpg'), Buffer.alloc(4096, 1));
  const index = {
    cccc: { file: 'cccc.jpg', artist: 'FACE', title: 'FACE', album: '', source: 'artist-photo' },
  };
  // Три трека уже получили это фото — для обычной обложки это был бы предел.
  for (const name of ['a', 'b', 'c']) {
    index[name] = { file: 'cccc.jpg', artist: 'FACE', title: 'FACE', album: '', source: 'artist' };
  }
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify(index), 'utf8');
  const cache = new CoverCache(dir);
  const key = CoverCache.key('FACE', 'Рейман');
  const result = await cache.artistFallback('FACE', 'Рейман', key);
  assert.ok(result, 'фото артиста должно подставляться и после трёх копий');
  // Но предел есть: 15 копий — уже перебор.
  const index2 = { dddd: { file: 'dddd.jpg', artist: 'X', title: 'X', album: '', source: 'artist-photo' } };
  for (let i = 0; i < 15; i += 1) index2[`x${i}`] = { file: 'dddd.jpg', artist: 'X', title: 'X', album: '', source: 'artist' };
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  await fs.writeFile(path.join(dir2, 'dddd.jpg'), Buffer.alloc(4096, 1));
  await fs.writeFile(path.join(dir2, 'index.json'), JSON.stringify(index2), 'utf8');
  const cache2 = new CoverCache(dir2);
  assert.equal(await cache2.artistFallback('X', 'Другая песня', CoverCache.key('X', 'Другая песня')), null);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(dir2, { recursive: true, force: true });
});

test('artistRelated считает одного автора одним, а разные имена — разными', () => {
  assert.equal(artistRelated('$uicideboy$', '$uicideboy$'), true);
  assert.equal(artistRelated('$uicideboy$ x germ', '$uicideboy$'), true);
  assert.equal(artistRelated('ом', 'автостопом по фазе сна'), false);
  // Для каталогов сравнение строже: однословное имя не тянется к двусловному.
  assert.equal(artistExact('bones', 'bones owens'), false);
  assert.equal(artistExact('Bones', 'BONES'), true);
  assert.equal(artistExact('Егор Крид', 'Егор Крид'), true);
});

// Фото артиста ищется по имени: в Deezer «Тимати» — это Timati, «Макс Барских» —
// MAX BARSKIH, «Mr.credo» — Mr.Credo. Сравниваем после транслита, но без
// опечаток: «sada»/«Dada» и «Carlos Dreams»/«Carla's Dreams» — разные люди.
test('имя артиста для фото совпадает в транслите, но не по опечатке', () => {
  assert.equal(artistNameMatch('Тимати', 'Timati'), true);
  assert.equal(artistNameMatch('Макс Барских', 'MAX BARSKIH'), true);
  assert.equal(artistNameMatch('Mr.credo', 'Mr.Credo'), true);
  assert.equal(artistNameMatch('GAYAZOV BROTHER', 'GAYAZOV$ BROTHER$'), true);
  assert.equal(artistNameMatch('sada', 'Dada'), false);
  assert.equal(artistNameMatch('Carlos Dreams', "Carla's Dreams"), false);
  assert.equal(artistNameMatch('lfy', 'LFO'), false);
});

test('опечатка в названии и перепутанные поля распознаются отдельно от точного', () => {
  assert.equal(matchKind('$uicideboy$', 'Carollton', hit('$uicideboy$', 'Carrollton')), 'typo');
  assert.equal(matchKind('Justin Bieber', 'Sorry', hit('Justin Bieber', 'Sorry')), 'exact');
  assert.equal(matchKind('Her', 'The American Dawn', hit('The American Dawn', 'Her')), 'swapped');
  // Разные короткие названия не должны считаться опечаткой.
  assert.equal(titleTypo('mama', 'mami'), false);
});

// При бэкфилле лимит Deezer (429) и таймауты попадали в misses.json, и трек
// навсегда оставался без обложки, хотя каталог отвечал на него сразу же.
// Сетевой сбой — не «обложки нет»: промах не пишем.
test('сетевой сбой не записывается как «обложки нет»', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  let calls = 0;
  const failing = async () => {
    calls += 1;
    return { ok: false, status: 429, headers: { get: () => 'application/json' } };
  };
  const cache = new CoverCache(dir, { net: { fetch: failing, delays: [0, 0] } });
  const result = await cache.get('INSTASAMKA', 'JUICY');
  assert.equal(result, null);
  // Запрос повторяли, а не сдались после первого ответа.
  assert.ok(calls > 1, `ожидались повторы, вызовов: ${calls}`);
  // И промах не записан: следующий запуск попробует снова.
  assert.equal(await cache.isMiss('INSTASAMKA', 'JUICY'), false);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'misses.json'), 'utf8').catch(() => '{"keys":[]}'));
  assert.deepEqual(saved.keys, []);
  await fs.rm(dir, { recursive: true, force: true });
});

test('уже скачанное фото артиста переиспользуется, а не качается заново', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  await fs.writeFile(path.join(dir, 'eeee.jpg'), Buffer.alloc(4096, 1));
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({
      eeee: { file: 'eeee.jpg', artist: 'Валентин Стрыкало', title: 'Валентин Стрыкало', album: '', source: 'artist-photo' },
    }),
    'utf8',
  );
  const cache = new CoverCache(dir);
  // Фолбэк отдаёт то же фото без сети — оно же и есть «лицо» артиста.
  const result = await cache.artistFallback('Валентин Стрыкало', 'Яхта, парус', CoverCache.key('Валентин Стрыкало', 'Яхта, парус'));
  assert.ok(result);
  assert.ok(result.file.endsWith('eeee.jpg'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('настоящий промах каталога записывается, а найденная обложка кэшируется', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const jpeg = Buffer.alloc(4096, 7);
  const fakeFetch = async (url) => {
    if (String(url).includes('itunes.apple.com')) {
      return { ok: true, status: 200, json: async () => ({ results: [] }), headers: { get: () => 'application/json' } };
    }
    if (String(url).includes('/search?q=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{
            artist: { name: 'INSTASAMKA' },
            title: 'JUICY',
            album: { title: 'MONEY', cover_xl: 'https://cdn.test/juicy.jpg' },
          }],
        }),
        headers: { get: () => 'application/json' },
      };
    }
    if (String(url).includes('cdn.test')) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => jpeg,
        headers: { get: () => 'image/jpeg' },
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: [] }), headers: { get: () => 'application/json' } };
  };
  const cache = new CoverCache(dir, { net: { fetch: fakeFetch, delays: [0] } });
  const found = await cache.get('INSTASAMKA', 'JUICY');
  assert.ok(found && found.file.endsWith('.jpg'));
  assert.equal((await fs.stat(found.file)).size, jpeg.length);
  // Второй раз — уже из кэша, без сети.
  const again = await cache.get('INSTASAMKA', 'JUICY');
  assert.equal(again.cached, true);

  // А этот трек каталог не знает: промах записывается.
  const missing = await cache.get('Неизвестный исполнитель', 'Трек без обложки');
  assert.equal(missing, null);
  assert.equal(await cache.isMiss('Неизвестный исполнитель', 'Трек без обложки'), true);
  await fs.rm(dir, { recursive: true, force: true });
});

// iTunes иногда отвечает 403 на весь IP. Это не должно ни отменять находку в
// Deezer, ни записывать промах, когда Deezer тоже не ответил.
test('отказ одного каталога не мешает другому и не даёт ложный промах', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const jpeg = Buffer.alloc(4096, 7);
  const answer = (status, body) => ({
    ok: status === 200,
    status,
    json: async () => body,
    arrayBuffer: async () => body,
    headers: { get: () => 'application/json' },
  });
  const onlyDeezer = async (url) => {
    const u = String(url);
    if (u.includes('itunes.apple.com')) return answer(403, null);
    if (u.includes('cdn.test')) {
      return { ok: true, status: 200, arrayBuffer: async () => jpeg, headers: { get: () => 'image/jpeg' } };
    }
    if (u.includes('/search?q=')) {
      return answer(200, { data: [{
        artist: { name: 'FACE' }, title: 'Юморист', album: { title: 'FACE', cover_xl: 'https://cdn.test/f.jpg' },
      }] });
    }
    return answer(200, { data: [] });
  };
  const cache = new CoverCache(dir, { net: { fetch: onlyDeezer, delays: [0] } });
  const found = await cache.get('FACE', 'Юморист');
  assert.ok(found, 'обложка из Deezer должна найтись, несмотря на 403 у iTunes');

  // Теперь оба каталога отказывают: результат — null, но это не промах.
  const bothBlocked = async (url) => answer(403, null);
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const blocked = new CoverCache(dir2, { net: { fetch: bothBlocked, delays: [0] } });
  assert.equal(await blocked.get('FACE', 'Рейман'), null);
  assert.equal(await blocked.isMiss('FACE', 'Рейман'), false);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(dir2, { recursive: true, force: true });
});

// ---- Своя обложка трека ------------------------------------------------------

test('ручная обложка сохраняется в своём формате и помечается как ручная', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-manual-'));
  const cache = new CoverCache(dir);
  const png = Buffer.alloc(5000, 9);
  const saved = await cache.put('Кровосток', 'Гуляй', png, { source: 'manual', ext: '.png', minBytes: 1 });
  assert.ok(saved.file.endsWith('.png'));

  // Расширение должно совпадать с содержимым: PNG с именем .jpg браузер не покажет.
  assert.equal(await cache.isManual('Кровосток', 'Гуляй'), true);
  const hit = await cache.get('Кровосток', 'Гуляй');
  assert.ok(hit.file.endsWith('.png'));
  assert.equal(hit.cached, true);
  await fs.rm(dir, { recursive: true, force: true });
});

test('новая ручная обложка удаляет старый файл другого формата', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-manual-'));
  const cache = new CoverCache(dir);
  const jpg = await cache.put('A', 'B', Buffer.alloc(5000, 1), { source: 'manual', ext: '.jpg', minBytes: 1 });
  const png = await cache.put('A', 'B', Buffer.alloc(5000, 2), { source: 'manual', ext: '.png', minBytes: 1 });
  assert.notEqual(jpg.file, png.file);
  // Старого файла больше нет: иначе он навсегда остался бы мусором в кэше.
  await assert.rejects(() => fs.access(jpg.file));
  assert.equal((await fs.stat(png.file)).size, 5000);
  await fs.rm(dir, { recursive: true, force: true });
});

test('«вернуть автоматическую» убирает и картинку, и запись о ручном выборе', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-manual-'));
  const cache = new CoverCache(dir);
  const saved = await cache.put('A', 'B', Buffer.alloc(5000, 1), { source: 'manual', ext: '.jpg', minBytes: 1 });
  assert.equal(await cache.isManual('A', 'B'), true);
  assert.equal(await cache.forget('A', 'B'), true);
  assert.equal(await cache.isManual('A', 'B'), false);
  await assert.rejects(() => fs.access(saved.file));
  // Следующий запрос пойдёт искать обложку заново, а не вспомнит «не нашли».
  assert.equal(await cache.isMiss('A', 'B'), false);
  await fs.rm(dir, { recursive: true, force: true });
});

// Синхронизация с ВК сохраняла обложку без расширения, и в имени файла
// появлялось «undefined»: протокол отвечал 404, в плеере была битая картинка.
test('обложка из ВК без расширения сохраняется как .jpg, а не undefined', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const cache = new CoverCache(dir);
  const saved = await cache.put('nyan.mp3', 'Меч', Buffer.alloc(4096, 0xff), { source: 'vk' });
  assert.ok(saved);
  assert.ok(saved.file.endsWith('.jpg'));
  const key = CoverCache.key('nyan.mp3', 'Меч');
  const entry = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'))[key];
  assert.equal(entry.file, `${key}.jpg`);
  await fs.rm(dir, { recursive: true, force: true });
});

test('испорченная запись кэша с суффиксом undefined лечится при загрузке', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const key = CoverCache.key('nyan.mp3', 'Меч');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4096, 1)]);
  await fs.writeFile(path.join(dir, `${key}undefined`), jpeg);
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({ [key]: { file: `${key}undefined`, artist: 'nyan.mp3', title: 'Меч', album: '', source: 'vk' } }),
    'utf8',
  );
  const cache = new CoverCache(dir);
  const hit = await cache.peek('nyan.mp3', 'Меч');
  assert.ok(hit);
  assert.equal(path.basename(hit.file), `${key}.jpg`);
  await fs.access(path.join(dir, `${key}.jpg`));
  await assert.rejects(() => fs.access(path.join(dir, `${key}undefined`)));
  const stored = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'));
  assert.equal(stored[key].file, `${key}.jpg`);
  await fs.rm(dir, { recursive: true, force: true });
});

test('параллельные запросы обложек при старте видят уже вылеченную запись', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-covers-'));
  const key = CoverCache.key('nyan.mp3', 'Меч');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4096, 1)]);
  await fs.writeFile(path.join(dir, `${key}undefined`), jpeg);
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({ [key]: { file: `${key}undefined`, artist: 'nyan.mp3', title: 'Меч', album: '', source: 'vk' } }),
    'utf8',
  );
  const cache = new CoverCache(dir);
  const hits = await Promise.all([
    cache.peek('nyan.mp3', 'Меч'),
    cache.peek('nyan.mp3', 'Меч'),
    cache.peek('nyan.mp3', 'Меч'),
  ]);
  for (const hit of hits) {
    assert.ok(hit);
    assert.equal(path.basename(hit.file), `${key}.jpg`);
  }
  await fs.rm(dir, { recursive: true, force: true });
});

