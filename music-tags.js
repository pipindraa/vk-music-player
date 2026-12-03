'use strict';

// Мини-читалка тегов без зависимостей. Нужна для чужих библиотек: файлы там
// часто названы «01. Song.mp3» или «track05.mp3», и исполнитель есть только
// внутри файла. Без него плеер показывал «Неизвестный исполнитель», а обложки
// ищутся по паре «исполнитель + название» — то есть не находились вообще.
//
// Читаем только то, что нужно, и никогда не падаем: битый тег — не повод
// терять трек, вызывающий код остаётся с именем файла.

const fs = require('node:fs/promises');

const MAX_TAG_BYTES = 1024 * 1024;
const FLAC_PROBE_BYTES = 256 * 1024;

function decodeText(buffer, encoding) {
  if (!buffer.length) return '';
  if (encoding === 1 || encoding === 2) {
    // UTF-16 с BOM (1) или без него, big-endian (2).
    let body = buffer;
    if (encoding === 1) {
      if (buffer[0] === 0xff && buffer[1] === 0xfe) body = buffer.subarray(2);
      else if (buffer[0] === 0xfe && buffer[1] === 0xff) {
        const swapped = Buffer.from(buffer.subarray(2));
        swapped.swap16?.();
        body = swapped;
      }
    } else {
      const swapped = Buffer.from(buffer);
      swapped.swap16?.();
      body = swapped;
    }
    return body.toString('utf16le');
  }
  if (encoding === 3) return buffer.toString('utf8');
  return buffer.toString('latin1');
}

function clean(value) {
  return String(value || '')
    .replace(/\u0000+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function syncSafe(buffer, at) {
  return (buffer[at] << 21) | (buffer[at + 1] << 14) | (buffer[at + 2] << 7) | buffer[at + 3];
}

// ID3v2: кадры TIT2 (название) и TPE1 (исполнитель). Версии 2.2, 2.3, 2.4.
function readId3(buffer) {
  if (buffer.length < 10 || buffer.toString('latin1', 0, 3) !== 'ID3') return null;
  const version = buffer[3];
  const flags = buffer[5];
  // Сжатые/зашифрованные теги не разбираем: проще остаться с именем файла.
  if (flags & 0x40) return null;
  const size = Math.min(syncSafe(buffer, 6), buffer.length - 10);
  let at = 10;
  const end = 10 + size;
  const headerSize = version === 2 ? 6 : 10;
  const idLength = version === 2 ? 3 : 4;
  const found = {};
  let guard = 0;
  while (at + headerSize <= end && guard < 200) {
    guard += 1;
    const id = buffer.toString('latin1', at, at + idLength);
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let frameSize;
    if (version === 2) {
      frameSize = (buffer[at + 3] << 16) | (buffer[at + 4] << 8) | buffer[at + 5];
    } else if (version === 4) {
      frameSize = syncSafe(buffer, at + 4);
    } else {
      frameSize = buffer.readUInt32BE(at + 4);
    }
    if (frameSize <= 0 || at + headerSize + frameSize > end) break;
    const body = buffer.subarray(at + headerSize, at + headerSize + frameSize);
    const key = id === 'TIT2' || id === 'TT2' ? 'title' : id === 'TPE1' || id === 'TP1' ? 'artist' : null;
    if (key && !found[key]) {
      const encoding = body[0];
      found[key] = clean(decodeText(body.subarray(1), encoding));
    }
    at += headerSize + frameSize;
    if (found.title && found.artist) break;
  }
  return found.title || found.artist ? found : null;
}

// FLAC: блок VORBIS_COMMENT (тип 4) с TITLE и ARTIST.
function readFlac(buffer) {
  if (buffer.toString('latin1', 0, 4) !== 'fLaC') return null;
  let at = 4;
  const found = {};
  let guard = 0;
  while (at + 4 <= buffer.length && guard < 64) {
    guard += 1;
    const type = buffer[at] & 0x7f;
    const last = Boolean(buffer[at] & 0x80);
    const length = (buffer[at + 1] << 16) | (buffer[at + 2] << 8) | buffer[at + 3];
    const body = buffer.subarray(at + 4, at + 4 + length);
    if (type === 4 && body.length > 8) {
      let pos = 0;
      const vendorLength = body.readUInt32LE(pos);
      pos += 4 + vendorLength;
      if (pos + 4 <= body.length) {
        const count = body.readUInt32LE(pos);
        pos += 4;
        for (let i = 0; i < count && pos + 4 <= body.length; i += 1) {
          const itemLength = body.readUInt32LE(pos);
          pos += 4;
          const entry = body.subarray(pos, pos + itemLength).toString('utf8');
          pos += itemLength;
          const eq = entry.indexOf('=');
          if (eq === -1) continue;
          const key = entry.slice(0, eq).toUpperCase();
          const value = clean(entry.slice(eq + 1));
          if (key === 'TITLE' && !found.title) found.title = value;
          if (key === 'ARTIST' && !found.artist) found.artist = value;
        }
      }
    }
    at += 4 + length;
    if (last) break;
  }
  return found.title || found.artist ? found : null;
}

async function readAudioTags(filePath) {
  let handle = null;
  try {
    handle = await fs.open(filePath, 'r');
    const head = Buffer.alloc(10);
    const { bytesRead } = await handle.read(head, 0, 10, 0);
    const prefix = head.subarray(0, bytesRead);
    if (prefix.length >= 10 && prefix.toString('latin1', 0, 3) === 'ID3') {
      // Тег может быть большим из-за вложенной обложки: читаем ровно его.
      const size = syncSafe(prefix, 6);
      const length = Math.min(10 + size, MAX_TAG_BYTES);
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, 0);
      return readId3(buffer.subarray(0, read.bytesRead));
    }
    // FLAC и прочее: теги в начале файла, мегабайт читать незачем.
    const chunk = Buffer.alloc(FLAC_PROBE_BYTES);
    const read = await handle.read(chunk, 0, FLAC_PROBE_BYTES, 0);
    return readFlac(chunk.subarray(0, read.bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

module.exports = { readAudioTags, readId3, readFlac, clean };
