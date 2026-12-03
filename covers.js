'use strict';

// Поиск обложек по названию/исполнителю в открытых каталогах (iTunes, Deezer)
// с локальным кэшем на диске. Сеть используется только при первом запросе трека.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const TIMEOUT_MS = 7000;
const UA = 'MoyaMuzyka/1.0 (local music player)';

// Версия алгоритма поиска. Если матчер изменился, старые промахи перестают
// быть приговором: кэш промахов сбрасывается один раз, и треки ищутся заново.
const MATCH_VERSION = 2;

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

// Транслит нужен только для сравнения, не для ключа кэша: в каталогах один и
// тот же исполнитель записан то кириллицей («Молчат Дома»), то латиницей
// («Molchat Doma»), и без транслита такие пары никогда не совпадают.
const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function translit(value) {
  return normalize(value).split('')
    .map((char) => (TRANSLIT[char] !== undefined ? TRANSLIT[char] : char))
    .join('');
}

function foldedTokens(value) {
  return translit(value).replace(/[^a-z0-9]+/g, ' ').split(' ').filter((token) => token.length > 1);
}

function tokens(value) {
  return normalize(value).split(' ').filter((token) => token.length > 1);
}

function ratio(left, right) {
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const token of left) if (right.has(token)) hit += 1;
  return hit / Math.min(left.size, right.size);
}

function overlap(a, b) {
  return ratio(new Set(tokens(a)), new Set(tokens(b)));
}

// «$uicideboy$» и «$uicideboy$ x GERM» — один и тот же автор, а «ОМ.» и
// «Автостопом по фазе сна» — нет. Поэтому вложенность проверяем по словам,
// а не по подстроке.
function artistRelated(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  const all = Math.min(a.size, b.size);
  return all > 0 && shared / all >= 0.6;
}

// Строгое сравнение для каталогов: «Bones» и «Bones Owens» — разные люди,
// поэтому однословные имена совпадают только полностью.
function artistExact(a, b) {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const ta = new Set(tokens(left));
  const tb = new Set(tokens(right));
  if (ta.size < 2 || tb.size < 2) return false;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared += 1;
  return shared / Math.min(ta.size, tb.size) >= 0.8;
}

function foldedOverlap(a, b) {
  return ratio(new Set(foldedTokens(a)), new Set(foldedTokens(b)));
}

const CYRILLIC = /[а-яё]/i;

function hasCyrillic(value) {
  return CYRILLIC.test(String(value || ''));
}

// Приписки, которые не меняют песню: по ним ищем «базовое» название.
// Сам трек остаётся как есть, но обложку для ремикса логично взять у оригинала.
const VARIANT_WORDS = /\b(remix|rmx|slowed|reverb|nightcore|speed\s?up|sped\s?up|8d|8-bit|8 bit|instrumental|karaoke|cover|prod\.?\s*\S+|loop|extended|version|edit|bootleg|hardstyle|phonk|live|demo|acoustic|mashup|refix|flip)\b/gi;

function baseTitle(value) {
  return normalize(String(value || '').replace(VARIANT_WORDS, ' '));
}

function baseTitleFolded(value) {
  return translit(String(value || '').replace(VARIANT_WORDS, ' '));
}

// Убираем ведущую точку и прочий мусор в начале имени: в файлах встречается
// «. Feduk» после старого бага разбора фитов.
function cleanArtist(value) {
  return String(value || '')
    .replace(/^[\s\-–—_.!,]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGoodMatch(queryArtist, queryTitle, hit) {
  const artist = normalize(hit.artist);
  const title = normalize(hit.title);
  const qa = normalize(cleanArtist(queryArtist));
  const qt = normalize(queryTitle);
  if (!title || !artist || !qt) return false;

  let titleOk = title === qt || title.includes(qt) || qt.includes(title) || overlap(title, qt) >= 0.75;
  if (!titleOk) {
    // Ремикс/слоуэд ищется по обложке оригинала: «Song (DJ X remix)» и «Song».
    const baseQuery = baseTitle(queryTitle);
    const baseHit = baseTitle(hit.title);
    if (baseQuery.length >= 3 && baseHit.length >= 3) {
      titleOk = baseHit === baseQuery
        || baseHit.includes(baseQuery)
        || baseQuery.includes(baseHit)
        || overlap(baseHit, baseQuery) >= 0.8
        || foldedOverlap(baseHit, baseQuery) >= 0.85;
    }
  }
  if (!titleOk) return false;

  // «Six Zuñi» не должен получить обложку «Marimba Orquesta La Voz de Zunil».
  return artistAcceptable(hit.artist, queryArtist);
}

// Допустим ли исполнитель найденной записи. Кириллица и латиница сравниваются
// ещё и в транслите: «Молчат Дома» и «Molchat Doma» — один и тот же автор.
function artistAcceptable(hitArtist, queryArtist) {
  const artist = normalize(hitArtist);
  const qa = normalize(cleanArtist(queryArtist));
  if (!artist || !qa) return false;
  const artistOk = artist === qa
    || artist.includes(qa)
    || qa.includes(artist)
    || overlap(artist, qa) >= 0.6;
  return artistOk || foldedOverlap(hitArtist, queryArtist) >= 0.7;
}

// Расстояние Левенштейна: нужно для опечаток в названиях, которые ВК хранит
// по-своему («Carollton» вместо «Carrollton»).
function distance(a, b) {
  if (a === b) return 0;
  if (!a.length || !b.length) return Math.max(a.length, b.length);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

// Названия «почти совпадают»: разница в 1–2 символа при длине от 5.
// Короткие слова так сравнивать нельзя — «mama» и «mami» это разные песни.
function titleTypo(left, right) {
  const a = normalize(left).replace(/\s+/g, '');
  const b = normalize(right).replace(/\s+/g, '');
  if (!a || !b) return false;
  const length = Math.max(a.length, b.length);
  if (length < 5) return false;
  if (Math.abs(a.length - b.length) > 2) return false;
  return distance(a, b) <= (length >= 10 ? 2 : 1);
}

// Иногда файл назван задом наперёд: «Qween — Bogem Rapsody» вместо
// «Bogem Rapsody — Qween». Такую запись тоже считаем совпадением.
function isSwappedMatch(queryArtist, queryTitle, hit) {
  const artist = normalize(hit.artist);
  const title = normalize(hit.title);
  const qa = normalize(cleanArtist(queryArtist));
  const qt = normalize(queryTitle);
  if (!artist || !title || !qa || !qt) return false;
  return (title === qa || overlap(hit.title, queryArtist) >= 0.85)
    && (artist === qt || overlap(hit.artist, queryTitle) >= 0.85);
}

// Основная проверка с учётом опечаток и перепутанных местами полей.
// exact — точное совпадение, typo — название отличается на пару символов,
// swapped — исполнитель и название в каталоге переставлены.
function matchKind(queryArtist, queryTitle, hit) {
  if (isGoodMatch(queryArtist, queryTitle, hit)) return 'exact';
  if (!hit?.art) return null;
  if (isSwappedMatch(queryArtist, queryTitle, hit)) return 'swapped';
  if (titleTypo(queryTitle, hit.title) && artistAcceptable(hit.artist, queryArtist)) return 'typo';
  return null;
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

function primaryArtist(artist) {
  return String(artist || '').split(/\s*(?:,|&|feat\.?|ft\.?|\bx\b)\s*/i)[0].trim();
}

function queryVariants(artist, title) {
  const cleanTitle = String(title || '').replace(/\s*[\[(][^\])]*[\])]\s*$/g, '').trim();
  const base = baseTitle(title);
  const writer = cleanArtist(artist);
  const primary = primaryArtist(writer);
  const variants = [
    `${writer} ${base || cleanTitle}`,
    `${writer} ${cleanTitle}`,
    `${writer} ${title}`,
  ];
  // «A feat. B» — ищем и по основному исполнителю.
  if (primary && primary !== writer) variants.push(`${primary} ${base || cleanTitle}`, `${primary} ${title}`);
  if (base) variants.push(base);
  return [...new Set(variants.filter(Boolean))];
}

async function searchItunes(query) {
  // Русскоязычные названия лучше ищутся в российском каталоге: глобальный
  // отвечает пусто на «Чика», хотя песня там есть.
  const country = hasCyrillic(query) ? '&country=RU' : '';
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=10${country}`;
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
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=10`;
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

// Обложка альбома, а не конкретного трека: у «Morgenshtern — Cadillac» трек
// в Deezer не находится, а альбом с тем же названием — находится.
async function searchDeezerAlbum(artist, title) {
  const base = baseTitle(title);
  if (!base) return [];
  const url = `https://api.deezer.com/search/album?q=${encodeURIComponent(`${cleanArtist(artist)} ${base}`)}&limit=10`;
  const data = await fetchJson(url);
  const albums = data?.data || [];
  if (!albums.length) return [];
  return albums
    .filter((album) => album.cover_xl && artistExact(album.artist?.name, artist))
    .sort((a, b) => overlap(b.title, base) - overlap(a.title, base))
    .map((album) => ({
      source: 'deezer-album',
      artist: album.artist?.name || '',
      // Название альбома ставим в title: по нему считается релевантность,
      // но в интерфейсе показывается обложка, а не подпись.
      title: base,
      album: album.title || '',
      art: album.cover_xl || album.cover_big || '',
    }));
}

// Фотография исполнителя — резерв на случай, когда о песне в каталогах нет
// ничего: лицо артиста в плитке лучше пустого квадрата. Используется только
// для узнаваемых исполнителей (у малоизвестных вместо «лица» мусор).
async function searchDeezerArtist(artist) {
  const url = `https://api.deezer.com/search/artist?q=${encodeURIComponent(cleanArtist(artist))}&limit=5`;
  const data = await fetchJson(url);
  const list = (data?.data || []).filter((item) => item.picture_xl
    && (item.nb_fan || 0) >= 1000
    && artistExact(item.name, artist));
  if (!list.length) return [];
  list.sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0));
  return list.map((item) => ({
    source: 'deezer-artist',
    artist: item.name || '',
    title: '',
    album: '',
    art: item.picture_xl || item.picture_big || '',
  }));
}

const KIND_BONUS = { exact: 1.5, swapped: 0.6, typo: 0.4 };

function rank(queryArtist, queryTitle, hits) {
  let best = null;
  let bestScore = -1;
  for (const hit of hits) {
    if (!hit.art) continue;
    const kind = matchKind(queryArtist, queryTitle, hit);
    if (!kind) continue;
    const score = KIND_BONUS[kind]
      + overlap(hit.title, queryTitle) * 2
      + overlap(hit.artist, queryArtist)
      + foldedOverlap(hit.title, queryTitle) * 0.5
      + foldedOverlap(hit.artist, queryArtist) * 0.5;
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
    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(this.missesPath, 'utf8'));
    } catch {
      raw = null;
    }
    // Кэш от старого матчера больше не приговор: один раз ищем всё заново.
    const version = Number(raw?.version) || 1;
    const list = version >= MATCH_VERSION && Array.isArray(raw?.keys) ? raw.keys : [];
    this.misses = new Set(list.filter((key) => typeof key === 'string'));
    if (raw && version < MATCH_VERSION) {
      this.missesDirty = true;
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
    const payload = JSON.stringify({ version: MATCH_VERSION, keys, updatedAt: new Date().toISOString() });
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

    // Второй заход: обложка альбома. Она бывает там, где трек не находится, —
    // например, у песен, которые в каталоге есть только в составе пластинки.
    if (!hit) {
      const albums = await searchDeezerAlbum(artist, title);
      if (albums.length) hit = albums[0];
    }

    if (!hit) {
      // Каталог ничего не дал: у ремикса/редкой версии берём обложку другого
      // трека этого же исполнителя — лучше она, чем пустая плитка.
      const fallback = await this.artistFallback(artist, title, key);
      if (fallback) return fallback;
      // Последний шанс — фото исполнителя (только для известных артистов).
      const photos = await searchDeezerArtist(artist);
      if (photos.length) {
        const picture = await fetchImage(photos[0].art);
        if (picture) {
          await fs.mkdir(this.directory, { recursive: true });
          const photoFile = `${key}.jpg`;
          const photoTarget = path.join(this.directory, photoFile);
          await fs.writeFile(photoTarget, picture);
          const photoIndex = await this.load();
          photoIndex[key] = {
            file: photoFile,
            artist: photos[0].artist,
            title: photos[0].artist,
            album: '',
            source: 'artist-photo',
          };
          this.misses?.delete(key);
          await this.persist();
          return { file: photoTarget, artist: photos[0].artist, album: '', cached: false };
        }
      }
      await this.markMiss(key);
      return null;
    }

    const buffer = await fetchImage(hit.art);
    if (!buffer) {
      const fallback = await this.artistFallback(artist, title, key);
      if (fallback) return fallback;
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

  // Обложка другого трека того же исполнителя. Сначала ищем максимально
  // похожее название (ремикс → оригинал), потом просто любую обложку автора.
  // Сеть не трогаем: работаем по уже скачанному кэшу.
  async artistFallback(artist, title, key) {
    const index = await this.load();
    const queryArtist = normalize(cleanArtist(artist));
    if (!queryArtist) return null;
    const base = baseTitle(title);
    const buckets = this.#artistBuckets(index);

    // Точное имя, вложенные варианты («feat.») и частичное совпадение.
    const keys = [queryArtist];
    for (const bucketKey of buckets.keys()) {
      if (bucketKey === queryArtist) continue;
      if (artistRelated(bucketKey, queryArtist)) keys.push(bucketKey);
    }
    if (!keys.length) return null;

    let best = null;
    let bestScore = -1;
    let bestRelated = false;
    for (const bucketKey of keys) {
      if (!bucketKey) continue;
      const entries = buckets.get(bucketKey);
      if (!entries) continue;
      for (const entry of entries) {
        let score = bucketKey === queryArtist ? 4 : 2;
        let related = false;
        if (base) {
          const entryBase = baseTitle(entry.title);
          if (entryBase && (entryBase === base || entryBase.includes(base) || base.includes(entryBase))) {
            score += 3;
            related = true;
          } else {
            score += overlap(entryBase || '', base);
            if (overlap(entryBase || '', base) >= 0.6) related = true;
          }
          if (normalize(entry.title) === normalize(title)) { score += 2; related = true; }
        }
        if (score > bestScore) {
          bestScore = score;
          best = entry;
          bestRelated = related;
        }
      }
    }
    if (!best) return null;
    // Чужое название у того же исполнителя — только если эта картинка ещё не
    // разошлась по десятку треков: иначе список превращается в повторяющийся узор.
    if (!bestRelated && this.#reuseCount(index, best.file) >= 3) return null;

    const target = path.join(this.directory, best.file);
    try {
      await fs.access(target);
    } catch {
      return null;
    }
    index[key] = {
      file: best.file,
      artist: best.artist,
      title: best.title,
      album: best.album || '',
      source: 'artist',
    };
    this.misses?.delete(key);
    await this.persist().catch(() => {});
    return { file: target, artist: best.artist, album: best.album, cached: false };
  }

  // Указатель «нормализованный исполнитель → записи кэша». Пересобирается
  // только когда кэш вырос, чтобы поиск по 2000+ записям не был квадратичным.
  #artistBuckets(index) {
    const size = Object.keys(index).length;
    if (this.artistBuckets && this.artistBucketsSize === size) return this.artistBuckets;
    const buckets = new Map();
    const reuse = new Map();
    for (const entry of Object.values(index)) {
      const name = normalize(entry?.artist);
      if (!name || !entry?.file) continue;
      if (!buckets.has(name)) buckets.set(name, []);
      buckets.get(name).push(entry);
      if (entry.source === 'artist') reuse.set(entry.file, (reuse.get(entry.file) || 0) + 1);
    }
    this.artistBuckets = buckets;
    this.artistBucketsSize = size;
    this.artistReuse = reuse;
    return buckets;
  }

  #reuseCount(index, file) {
    this.#artistBuckets(index);
    return this.artistReuse?.get(file) || 0;
  }
}

module.exports = {
  CoverCache,
  MATCH_VERSION,
  artistAcceptable,
  artistExact,
  artistRelated,
  baseTitle,
  baseTitleFolded,
  cleanArtist,
  distance,
  foldedOverlap,
  hasCyrillic,
  isGoodMatch,
  isSwappedMatch,
  matchKind,
  normalize,
  overlap,
  queryVariants,
  titleTypo,
  translit,
};
