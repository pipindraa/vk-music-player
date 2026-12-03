'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readId3, readFlac } = require('../music-tags');

// Синтетический ID3v2.3: рамки TIT2 и TPE1 в UTF-16 с BOM.
function frame(id, text) {
  const body = Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

function id3(frames) {
  const body = Buffer.concat(frames);
  const head = Buffer.alloc(10);
  head.write('ID3', 0, 'latin1');
  head[3] = 3;
  head[6] = (body.length >> 21) & 0x7f;
  head[7] = (body.length >> 14) & 0x7f;
  head[8] = (body.length >> 7) & 0x7f;
  head[9] = body.length & 0x7f;
  return Buffer.concat([head, body]);
}

test('reads artist and title from an ID3v2.3 tag', () => {
  const buffer = id3([frame('TPE1', 'Linkin Park'), frame('TIT2', 'Numb')]);
  assert.deepEqual(readId3(buffer), { artist: 'Linkin Park', title: 'Numb' });
});

test('falls back to null for files without a tag', () => {
  assert.equal(readId3(Buffer.from('not an mp3 at all')), null);
});

// FLAC: заголовок и один блок VORBIS_COMMENT с TITLE/ARTIST.
test('reads artist and title from a FLAC vorbis comment', () => {
  const vendor = Buffer.from('test', 'utf8');
  const comments = ['ARTIST=Кино', 'TITLE=Звезда по имени Солнце'].map((line) => Buffer.from(line, 'utf8'));
  const parts = [];
  const vendorLength = Buffer.alloc(4);
  vendorLength.writeUInt32LE(vendor.length);
  parts.push(vendorLength, vendor);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(comments.length);
  parts.push(count);
  for (const comment of comments) {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(comment.length);
    parts.push(length, comment);
  }
  const body = Buffer.concat(parts);
  const blockHead = Buffer.alloc(4);
  blockHead[0] = 0x84; // last block, type 4
  blockHead[1] = (body.length >> 16) & 0xff;
  blockHead[2] = (body.length >> 8) & 0xff;
  blockHead[3] = body.length & 0xff;
  const buffer = Buffer.concat([Buffer.from('fLaC', 'latin1'), blockHead, body]);
  assert.deepEqual(readFlac(buffer), { title: 'Звезда по имени Солнце', artist: 'Кино' });
});

// Сканирование: «01. Song.mp3» без тегов остаётся «Неизвестным исполнителем»,
// но с тегами получает настоящие имя и название.
test('scanner uses tags only when the filename has no artist', async () => {
  const { scanLibrary } = require('../music-library');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-tags-'));
  await fs.writeFile(
    path.join(root, '01. Song.mp3'),
    id3([frame('TPE1', 'Radiohead'), frame('TIT2', 'Creep')]),
  );
  const library = await scanLibrary(root);
  assert.equal(library.tracks.length, 1);
  assert.equal(library.tracks[0].artist, 'Radiohead');
  assert.equal(library.tracks[0].title, 'Creep');
  await fs.rm(root, { recursive: true, force: true });
});
