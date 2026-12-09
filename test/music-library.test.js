const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseFilename, scanLibrary } = require('../music-library');
const { keyFor } = require('../playlists');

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
  // Подборки теперь только из базы; «Моя музыка» — единственный раздел.
  assert.deepEqual(library.playlists.map((item) => item.name), ['Моя музыка']);

  await fs.rm(root, { recursive: true, force: true });
});

// Обычная папка с песнями — самый частый случай на чужом компьютере: никаких
// «Моя музыка»/«Плейлисты» внутри нет, просто куча mp3. Всё это должно попасть
// именно в «Мою музыку», а не в безымянную подборку с именем папки.
test('a plain folder of songs becomes my music', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Альбом'), { recursive: true });
  await fs.writeFile(path.join(root, 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Альбом', 'other - track.mp3'), 'audio');

  const library = await scanLibrary(root);
  assert.equal(library.tracks.length, 2);
  assert.equal(library.tracks.every((track) => track.collection === 'myMusic'), true);
  assert.equal(library.tracks.every((track) => track.playlist === 'Моя музыка'), true);
  // Отдельных подборок в меню быть не должно: это одна библиотека.
  assert.deepEqual(library.playlists.map((item) => item.name), ['Моя музыка']);

  await fs.rm(root, { recursive: true, force: true });
});

// Один и тот же трек лежит и в «Моей музыке», и в старой папке подборки.
// В списке он должен быть один раз, но подборок у него может быть несколько —
// уже из базы.
test('dedupe keeps one row while track stays in its playlists', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.mkdir(path.join(root, 'Плейлисты', 'night-drive'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'night-drive', 'artist - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Плейлисты', 'night-drive', 'other - track.mp3'), 'audio');

  const library = await scanLibrary(root, {
    playlists: [
      { name: 'night-drive', editable: true, trackIds: [keyFor('artist', 'song'), keyFor('other', 'track')] },
    ],
  });
  assert.equal(library.tracks.length, 3);
  assert.equal(library.uniqueTracks.length, 2);
  assert.equal(library.tracks.length, 3);
  assert.equal(new Set(library.tracks.map((track) => track.filePath)).size, 3);
  assert.deepEqual(
    library.playlists.map((item) => `${item.name}:${item.count}`),
    ['Моя музыка:2', 'night-drive:2'],
  );
  const song = library.uniqueTracks.find((track) => track.fileName === 'artist - song.mp3');
  assert.deepEqual(song.playlists, ['night-drive']);

  await fs.rm(root, { recursive: true, force: true });
});

// В ВК один трек — одна строка. На диске под тем же названием иногда лежат две
// записи (другой рип, ускоренная версия). Вторая строка не должна занимать
// место трека в порядке ВК: иначе «первые треки» съезжают на мусорные копии.
test('вторая запись той же песни не занимает место в порядке ВК', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'a - one.mp3'), Buffer.alloc(4000, 1));
  await fs.writeFile(path.join(root, 'Моя музыка', 'a - two.mp3'), Buffer.alloc(4000, 2));
  // Другой рип того же трека: другое содержимое и размер.
  await fs.writeFile(path.join(root, 'Моя музыка', 'a - one (2).mp3'), Buffer.alloc(5000, 3));
  const order = path.join(root, 'order.json');
  await fs.writeFile(order, JSON.stringify({ order: ['a - one.mp3', 'a - two.mp3'] }), 'utf8');

  const library = await scanLibrary(root, { orderPaths: [order] });
  assert.equal(library.uniqueTracks.length, 3);

  const first = library.uniqueTracks.find((track) => track.fileName === 'a - one.mp3');
  const alt = library.uniqueTracks.find((track) => track.fileName === 'a - one (2).mp3');
  // Порядок ВК у основной записи, у второй — нет: она уезжает в конец.
  assert.equal(first.addedOrder, 0);
  assert.equal(alt.addedOrder, null);
  assert.match(alt.title, /\(версия 2\)$/);
  // Файл не спрятан: он остаётся в библиотеке и открывается.
  assert.ok(alt.filePath);

  await fs.rm(root, { recursive: true, force: true });
});
// Копия « (2)» по алфавиту идёт раньше имени без номера. Если обходить файлы
// в порядке сканирования, копия занимала место трека, а настоящий файл
// склеивался с её строкой и терял метку версии — в списке появлялись две
// одинаковые строки «mode alohadance» без «(версия)».
test('копия «(2)» не отбирает место у файла без номера, даже если идёт первой', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  const music = path.join(root, 'Моя музыка');
  await fs.writeFile(path.join(music, 'a - one.mp3'), Buffer.alloc(4000, 1));
  // Другая версия песни под копийным именем — она идёт раньше по алфавиту.
  await fs.writeFile(path.join(music, 'a - one (2).mp3'), Buffer.alloc(5000, 2));
  // Жёсткая ссылка на главный файл: те же байты ещё под одним именем.
  await fs.link(path.join(music, 'a - one.mp3'), path.join(music, 'a - one (3).mp3'));
  const order = path.join(root, 'order.json');
  await fs.writeFile(order, JSON.stringify({ order: ['a - one.mp3'] }), 'utf8');

  const library = await scanLibrary(root, { orderPaths: [order] });
  // Жёсткая ссылка склеилась с главным файлом, копия-версия осталась одна.
  assert.equal(library.uniqueTracks.length, 2);

  const main = library.uniqueTracks.find((track) => track.fileName === 'a - one.mp3');
  const alt = library.uniqueTracks.find((track) => track.fileName === 'a - one (2).mp3');
  assert.equal(main.addedOrder, 0);
  assert.equal(main.altVersion, undefined);
  assert.equal(alt.addedOrder, null);
  assert.equal(alt.altVersion, 2);
  assert.match(alt.title, /\(версия 2\)$/);

  await fs.rm(root, { recursive: true, force: true });
});

// «Meet Mr. NICEGUY» в реальной библиотеке: копия « (2)» и жёсткая ссылка на неё
// « (3)» — обе не те байты, что у основного файла. При склейке «(2)» и «(3)»
// метка версии терялась, и версия вставала в порядок ВК рядом с оригиналом.
test('жёсткая ссылка версии не превращает её в основную строку', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  try {
    const music = path.join(root, 'Моя музыка');
    await fs.mkdir(music, { recursive: true });
    await fs.writeFile(path.join(music, 'a - one.mp3'), Buffer.alloc(4000, 1));
    // Другая версия под копийным именем и жёсткая ссылка на неё же.
    await fs.writeFile(path.join(music, 'a - one (2).mp3'), Buffer.alloc(5000, 2));
    await fs.link(path.join(music, 'a - one (2).mp3'), path.join(music, 'a - one (3).mp3'));
    const order = path.join(root, 'order.json');
    await fs.writeFile(order, JSON.stringify({ order: ['a - one.mp3'] }), 'utf8');

    const library = await scanLibrary(root, { orderPaths: [order] });
    // Копия и её жёсткая ссылка — одна строка.
    assert.equal(library.uniqueTracks.length, 2);

    const main = library.uniqueTracks.find((track) => track.fileName === 'a - one.mp3');
    const alt = library.uniqueTracks.find((track) => track.altVersion);
    assert.equal(main.addedOrder, 0);
    // Версия не занимает место в порядке ВК, иначе она встаёт второй строкой.
    assert.equal(alt.addedOrder, null);
    assert.equal(alt.altVersion, 2);
    assert.match(alt.title, /\(версия 2\)$/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('«Моя музыка» — ровно порядок ВК, остальное уходит в «Не в ВК»', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  await fs.mkdir(path.join(root, 'Моя музыка'), { recursive: true });
  await fs.writeFile(path.join(root, 'Моя музыка', 'vk - track.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Моя музыка', 'loose - song.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Моя музыка', 'pl - only.mp3'), 'audio');
  await fs.writeFile(path.join(root, 'Моя музыка', 'vk - also.mp3'), 'audio');
  // Порядок ВК — отдельный файл, как его пишет синхронизация.
  const order = path.join(root, 'order.json');
  await fs.writeFile(order, JSON.stringify({ order: ['vk - track.mp3', 'vk - also.mp3'] }), 'utf8');

  const library = await scanLibrary(root, {
    orderPaths: [order],
    playlists: [{
      name: 'моя подборка',
      editable: true,
      trackIds: [keyFor('pl', 'only'), keyFor('vk', 'also')],
    }],
  });
  const myMusic = library.uniqueTracks.filter((track) => track.inMyMusic !== false).map((track) => track.fileName).sort();
  // В «Моей музыке» только то, у чего есть место в порядке ВК. Трек из ВК
  // остаётся здесь, даже если он ещё и в подборке.
  assert.deepEqual(myMusic, ['vk - also.mp3', 'vk - track.mp3']);
  // Всё остальное — в отдельном разделе, а не хвостом под последним треком ВК.
  // Трек, который живёт только в подборке, сюда не дублируется: он виден в ней.
  const local = library.uniqueTracks.filter((track) => track.notInVk).map((track) => track.fileName).sort();
  assert.deepEqual(local, ['loose - song.mp3']);
  assert.equal(library.uniqueTracks.find((track) => track.fileName === 'loose - song.mp3').inMyMusic, false);
  assert.equal(library.uniqueTracks.find((track) => track.fileName === 'pl - only.mp3').notInVk, false);

  await fs.rm(root, { recursive: true, force: true });
});

test('вторая версия песни из подборки видна в «Не в ВК»', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-player-'));
  try {
    const music = path.join(root, 'Моя музыка');
    await fs.mkdir(music, { recursive: true });
    // Основной файл песни есть в ВК, он же лежит в подборке.
    await fs.writeFile(path.join(music, 'a - one.mp3'), 'first-version');
    await fs.writeFile(path.join(music, 'a - one (2).mp3'), 'second-version-different');
    const order = path.join(root, 'order.json');
    await fs.writeFile(order, JSON.stringify({ order: ['a - one.mp3'] }), 'utf8');

    const library = await scanLibrary(root, {
      orderPaths: [order],
      playlists: [{ name: 'подборка', editable: true, trackIds: [keyFor('a', 'one')] }],
    });
    // Подборка показывает основной файл, но второй никуда не девается — он
    // в «Не в ВК», иначе до него было бы не добраться.
    const alt = library.uniqueTracks.find((track) => track.altVersion);
    assert.ok(alt, 'версия должна существовать');
    assert.equal(alt.notInVk, true);
    assert.equal(alt.inMyMusic, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
