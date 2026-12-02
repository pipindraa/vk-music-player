'use strict';

// Поиск обложек по названию/исполнителю в открытых каталогах (iTunes, Deezer)
// с локальным кэшем на диске. Сеть используется только при первом запросе трека.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const TIMEOUT_MS = 7000;
const UA = 'MoyaMuzyka/1.0 (local music player)';

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[$]/g, 's')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(value) {
  return normalize(value).split(' ').filter((token) => token.length > 1);
}

function overlap(a, b) {
  const left = new Set(tokens(a));
  const right = new Set(tokens(b));
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const token of left) if (right.has(token)) hit += 1;
  return hit / Math.min(left.size, right.size);
}

function isGoodMatch(queryArtist, queryTitle, hit) {
  const artist = normalize(hit.artist);
  const title = normalize(hit.title);
  const qa = normalize(queryArtist);
  const qt = normalize(queryTitle);
  if (!title || !artist) return false;

  const titleOk = title === qt || title.includes(qt) || qt.includes(title) || overlap(title, qt) >= 0.75;
  if (!titleOk) return false;

  // «Six Zuñi» не должен получить обложку «Marimba Orquesta La Voz de Zunil».
  const artistOk = artist === qa || artist.includes(qa) || qa.includes(artist) || overlap(artist, qa) >= 0.6;
  return artistOk;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': UA, accept: 'application/json' },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchImage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS * 2);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { 'user-agent': UA } });
    if (!response.ok) return null;
    const type = response.headers.get('content-type') || '';
    if (!/^image\//.test(type)) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 2000) return null;
    return buffer;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function queryVariants(artist, title) {
  const cleanTitle = String(title || '').replace(/\s*[\[(][^\])]*[\])]\s*$/g, '').trim();
  const variants = [
    `${artist} ${cleanTitle}`,
    `${artist} ${title}`,
  ];
  // «A feat. B» — ищем и по основному исполнителю.
  const primary = String(artist || '').split(/\s*(?:,|&|feat\.?|ft\.?|\bx\b)\s*/i)[0].trim();
  if (primary && primary !== artist) variants.push(`${primary} ${cleanTitle}`);
  if (cleanTitle !== title) variants.push(primary ? `${primary} ${title}` : title);
  return [...new Set(variants.filter(Boolean))];
}

async function searchItunes(query) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=8`;
  const data = await fetchJson(url);
  if (!data?.results) return [];
  return data.results.map((item) => ({
    source: 'itunes',
    artist: item.artistName || '',
    title: item.trackName || '',
    album: item.collectionName || '',
    art: (item.artworkUrl100 || '').replace(/\/100x100bb/, '/600x600bb').replace('100x100', '600x600'),
  }));
}

async function searchDeezer(query) {
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=8`;
  const data = await fetchJson(url);
  if (!data?.data) return [];
  return data.data.map((item) => ({
    source: 'deezer',
    artist: item.artist?.name || '',
    title: item.title || '',
    album: item.album?.title || '',
    art: item.album?.cover_xl || item.album?.cover_big || item.album?.cover_medium || '',
  }));
}

function rank(queryArtist, queryTitle, hits) {
  let best = null;
  let bestScore = -1;
  for (const hit of hits) {
    if (!hit.art || !isGoodMatch(queryArtist, queryTitle, hit)) continue;
    const score = overlap(hit.title, queryTitle) * 2 + overlap(hit.artist, queryArtist);
    if (score > bestScore) {
      bestScore = score;
      best = hit;
    }
  }
  return best;
}

class CoverCache {
  constructor(directory) {
    this.directory = directory;
    this.indexPath = path.join(directory, 'index.json');
    // Промахи храним рядом с индексом, чтобы они переживали перезапуск.
    // Иначе редкие треки без обложки каждый запуск заново тратят лимит поиска,
    // и новые треки обложек не получают.
    this.missesPath = path.join(directory, 'misses.json');
    this.index = null;
    this.inflight = new Map();
    // Треки, для которых обложку уже искали и не нашли — чтобы не долбить сеть.
    this.misses = null;
    this.missesSaved = new Set();
  }

  async load() {
    if (this.index) return this.index;
    try {
      this.index = JSON.parse(await fs.readFile(this.indexPath, 'utf8'));
    } catch {
      this.index = {};
    }
    return this.index;
  }

  async loadMisses() {
    if (this.misses) return this.misses;
    try {
      const raw = JSON.parse(await fs.readFile(this.missesPath, 'utf8'));
      const list = Array.isArray(raw?.keys) ? raw.keys : [];
      this.misses = new Set(list.filter((key) => typeof key === 'string'));
    } catch {
      this.misses = new Set();
    }
    return this.misses;
  }

  // Отдельный файл, чтобы не раздувать индекс обложек и не терять промахи при
  // записи индекса. Храним не больше 5000 записей: старые можно поискать снова.
  async persistMisses() {
    const misses = await this.loadMisses();
    const keys = [...misses].slice(-5000);
    this.misses = new Set(keys);
    await fs.mkdir(this.directory, { recursive: true });
    const tmp = `${this.missesPath}.tmp`;
    const payload = JSON.stringify({ version: 1, keys, updatedAt: new Date().toISOString() });
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, this.missesPath).catch(async () => {
      await fs.writeFile(this.missesPath, payload, 'utf8');
    });
  }

  async markMiss(key) {
    const misses = await this.loadMisses();
    if (misses.has(key)) return;
    misses.add(key);
    this.missesSaved.add(key);
    await this.persistMisses().catch(() => {});
  }

  async persist() {
    await fs.mkdir(this.directory, { recursive: true });
    const tmp = `${this.indexPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.index), 'utf8');
    await fs.rename(tmp, this.indexPath).catch(async () => {
      await fs.writeFile(this.indexPath, JSON.stringify(this.index), 'utf8');
    });
  }

  static key(artist, title) {
    return crypto.createHash('sha1').update(`${normalize(artist)}|${normalize(title)}`).digest('hex').slice(0, 16);
  }

  // Сохраняет уже скачанную обложку (например, из VK) в том же кэше.
  async put(artist, title, buffer, meta = {}) {
    if (!buffer || buffer.length < 2000) return null;
    const index = await this.load();
    const key = CoverCache.key(artist, title);
    await fs.mkdir(this.directory, { recursive: true });
    const file = `${key}.jpg`;
    const target = path.join(this.directory, file);
    await fs.writeFile(target, buffer);
    index[key] = {
      file,
      artist: meta.artist || artist,
      title: meta.title || title,
      album: meta.album || '',
      source: meta.source || 'manual',
    };
    this.misses?.delete(key);
    await this.persist();
    return { file: target, artist: index[key].artist, album: index[key].album, cached: false };
  }

  // Кэш обложки есть? Промахи учитываются отдельно: у трека без обложки
  // поиск уже выполнялся, и повторять его каждый запуск бессмысленно.
  async has(artist, title) {
    const index = await this.load();
    const key = CoverCache.key(artist, title);
    const cached = index[key];
    if (!cached) return (await this.loadMisses()).has(key);
    try {
      await fs.access(path.join(this.directory, cached.file));
      return true;
    } catch {
      delete index[key];
      return false;
    }
  }

  // Обложку уже искали и не нашли — синхронизации не нужно тратить на это лимит.
  async isMiss(artist, title) {
    return (await this.loadMisses()).has(CoverCache.key(artist, title));
  }

  // Только кэш, без обращения к сети: нужно, чтобы быстро найти обложку
  // для плейлиста среди его треков.
  async peek(artist, title) {
    const index = await this.load();
    const key = CoverCache.key(artist, title);
    const cached = index[key];
    if (!cached) return null;
    const file = path.join(this.directory, cached.file);
    try {
      await fs.access(file);
      return { file, artist: cached.artist, album: cached.album, cached: true };
    } catch {
      delete index[key];
      return null;
    }
  }

  async get(artist, title) {
    const index = await this.load();
    const key = CoverCache.key(artist, title);
    const cached = index[key];
    if (cached) {
      const file = path.join(this.directory, cached.file);
      try {
        await fs.access(file);
        return { file, artist: cached.artist, album: cached.album, cached: true };
      } catch {
        delete index[key];
      }
    }
    if ((await this.loadMisses()).has(key)) return null;
    if (this.inflight.has(key)) return this.inflight.get(key);

    const task = this.lookup(artist, title, key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  async lookup(artist, title, key) {
    const queries = queryVariants(artist, title);
    let hit = null;
    for (const query of queries) {
      const [itunes, deezer] = await Promise.all([searchItunes(query), searchDeezer(query)]);
      hit = rank(artist, title, [...itunes, ...deezer]);
      if (hit) break;
    }
    if (!hit) {
      await this.markMiss(key);
      return null;
    }

    const buffer = await fetchImage(hit.art);
    if (!buffer) {
      await this.markMiss(key);
      return null;
    }

    await fs.mkdir(this.directory, { recursive: true });
    const file = `${key}.jpg`;
    const target = path.join(this.directory, file);
    await fs.writeFile(target, buffer);
    const index = await this.load();
    index[key] = { file, artist: hit.artist, title: hit.title, album: hit.album, source: hit.source };
    this.misses?.delete(key);
    await this.persist();
    return { file: target, artist: hit.artist, album: hit.album, cached: false };
  }
}

module.exports = { CoverCache, isGoodMatch, normalize, overlap };
