'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CoverCache, artistExact, artistRelated, baseTitle, isGoodMatch, matchKind, queryVariants, titleTypo, translit } = require('../covers');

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
  assert.ok(saved.version >= 2);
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

test('artistRelated считает одного автора одним, а разные имена — разными', () => {
  assert.equal(artistRelated('$uicideboy$', '$uicideboy$'), true);
  assert.equal(artistRelated('$uicideboy$ x germ', '$uicideboy$'), true);
  assert.equal(artistRelated('ом', 'автостопом по фазе сна'), false);
  // Для каталогов сравнение строже: однословное имя не тянется к двусловному.
  assert.equal(artistExact('bones', 'bones owens'), false);
  assert.equal(artistExact('Bones', 'BONES'), true);
  assert.equal(artistExact('Егор Крид', 'Егор Крид'), true);
});

test('опечатка в названии и перепутанные поля распознаются отдельно от точного', () => {
  assert.equal(matchKind('$uicideboy$', 'Carollton', hit('$uicideboy$', 'Carrollton')), 'typo');
  assert.equal(matchKind('Justin Bieber', 'Sorry', hit('Justin Bieber', 'Sorry')), 'exact');
  assert.equal(matchKind('Her', 'The American Dawn', hit('The American Dawn', 'Her')), 'swapped');
  // Разные короткие названия не должны считаться опечаткой.
  assert.equal(titleTypo('mama', 'mami'), false);
});
