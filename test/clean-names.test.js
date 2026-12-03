'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanText, buildArtistMap, canonicalArtist, partKey, splitArtists } = require('../clean-names');

test('убирает приписки сайтов из названия', () => {
  assert.equal(cleanText('я схавал опиат [vk.com_reuploads]'), 'я схавал опиат');
  assert.equal(cleanText('Недоволен [mp3uk.net]'), 'Недоволен');
  assert.equal(cleanText('Last Valentines [433141315_456240757]'), 'Last Valentines');
  assert.equal(cleanText('Я бы спел тебе да не умею петь (Muzish.net)'), 'Я бы спел тебе да не умею петь');
});

test('убирает приписки из имени исполнителя', () => {
  assert.equal(cleanText('FACE (vk.com_reuploads TEST version)'), 'FACE');
  assert.equal(cleanText('$uicideboy$ - $UICIDEBOY$ x GERM - I DREAM OF CHROME (Lyric Video)'), '$uicideboy$ - $UICIDEBOY$ x GERM - I DREAM OF CHROME');
});

test('убирает дубли названия', () => {
  assert.equal(
    cleanText('Six Lines, Two Dragons, and a Messiah Six Lines, Two Dragons, and a Messiah'),
    'Six Lines, Two Dragons, and a Messiah',
  );
});

test('приводит все написания $uicideboy$ к одному', () => {
  const map = buildArtistMap(['$uicideboy$', '$UICIDEBOY$', 'Suicideboys', 'Lil Peep']);
  const canon = canonicalArtist('$UICIDEBOY$', map);
  assert.equal(canonicalArtist('Suicideboys', map), canon);
  assert.equal(canonicalArtist('$uicideboy$', map), canon);
  assert.equal(canonicalArtist('Lil Peep', map), 'Lil Peep');
});

test('не склеивает разных исполнителей', () => {
  assert.notEqual(partKey('Lil Peep'), partKey('Lil Tracy'));
  assert.notEqual(partKey('Pouya'), partKey('Pouyaa'));
  const map = buildArtistMap(['RAMIREZ', 'Ramirez']);
  assert.equal(canonicalArtist('RAMIREZ', map), 'Ramirez');
  assert.equal(canonicalArtist('Ramirez', map), 'Ramirez');
});

test('сохраняет фиты и списки артистов', () => {
  const map = buildArtistMap(['$uicideboy$', 'GERM', '$UICIDEBOY$ x GERM']);
  assert.equal(canonicalArtist('$uicideboy$ x GERM', map), '$uicideboy$ x GERM');
  assert.equal(canonicalArtist('$UICIDEBOY$ x GERM', map), '$uicideboy$ x GERM');
});

test('не трогает нормальные названия', () => {
  assert.equal(cleanText('Супермаркет'), 'Супермаркет');
  assert.equal(cleanText('Bad Guy (Remastered)'), 'Bad Guy (Remastered)');
  assert.equal(cleanText('Kill Yourself (Part III)'), 'Kill Yourself (Part III)');
});

test('диакритика не мешает узнать тот же трек', () => {
  // cafuné на диске оказался «cafune» — без нормализации ключ терял «é» целиком.
  assert.equal(partKey('cafuné'), partKey('cafune'));
  assert.equal(partKey('Beyoncé'), partKey('Beyonce'));
  assert.equal(partKey('Motörhead'), partKey('Motorhead'));
});

// Старый ARTIST_SPLIT съедал «feat» без точки, точка оставалась в начале
// следующего исполнителя: из «A feat. FEDUK» получалось ". FEDUK", и в карте
// побеждали имена с ведущей точкой (10 треков показывались как «. Feduk»).
test('feat. не оставляет точку в имени следующего исполнителя', () => {
  assert.deepEqual(splitArtists('A feat. FEDUK'), ['A', 'FEDUK']);
  assert.deepEqual(splitArtists('Miyagi feat. Andy Panda'), ['Miyagi', 'Andy Panda']);
  assert.deepEqual(splitArtists('Sean Paul feat Dua Lipa'), ['Sean Paul', 'Dua Lipa']);
  assert.deepEqual(splitArtists('X ft. Y'), ['X', 'Y']);

  const map = buildArtistMap(['A feat. FEDUK', 'FEDUK', 'Benjamingotbenz']);
  const dotted = [...map.values()].filter((form) => form.startsWith('.'));
  assert.deepEqual(dotted, []);
  assert.equal(canonicalArtist('FEDUK', map), 'FEDUK');
  assert.equal(canonicalArtist('A feat. FEDUK', map), 'A feat. FEDUK');
});

// «x» — разделитель только отдельным словом. \b считает границей точку, поэтому
// \bx\b резал «x.x» на «» и «.x», и от исполнителя оставалась точка.
test('икс внутри имени не считается разделителем', () => {
  assert.deepEqual(splitArtists('x.x'), ['x.x']);
  assert.deepEqual(splitArtists('$uicideboy$ x GERM'), ['$uicideboy$', 'GERM']);
  assert.deepEqual(splitArtists('Три дня дождя х Молчат Дома'), ['Три дня дождя', 'Молчат Дома']);
  assert.deepEqual(splitArtists('Nirvana x'), ['Nirvana x']);
});
