const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildArtistMap, canonicalArtist, cleanTitle, displayKey } = require('./clean-names');

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const IGNORED_DIRECTORY_NAMES = new Set(['Служебные', 'Восстановленные', 'node_modules']);

// Порядок «как в ВК»: свежие добавленные сверху. Файлы не хранят дату добавления,
// поэтому порядок берётся из снятого когда-то дампа моей музыки ВК (data/vk-order.json),
// а пользовательские файлы, добавленные позже, встают в начало по времени изменения.
async function loadVkOrder(root, extraPaths = []) {
  const candidates = [
    ...extraPaths,
    path.join(root, 'Служебные', 'vk-order.json'),
    path.join(__dirname, 'data', 'vk-order.json'),
  ];
  for (const file of candidates) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      if (Array.isArray(raw.order) && raw.order.length) return raw.order;
    } catch { /* файла нет — играем без него */ }
  }
  return null;
}

function normalizeText(value) {
  return value.trim().replace(/\s+/g, ' ');
}

function parseFilename(fileName) {
  const withoutExtension = path.basename(fileName, path.extname(fileName));
  const separator = withoutExtension.indexOf(' - ');
  if (separator === -1) {
    return { artist: 'Неизвестный исполнитель', title: normalizeText(withoutExtension) };
  }
  return {
    artist: normalizeText(withoutExtension.slice(0, separator)) || 'Неизвестный исполнитель',
    title: normalizeText(withoutExtension.slice(separator + 3)) || withoutExtension,
  };
}

function makeId(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 16);
}

async function walk(directory, root, tracks, options = {}) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      await walk(fullPath, root, tracks, options);
      continue;
    }
    const extension = path.extname(entry.name).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(extension)) continue;

    const relativePath = path.relative(root, fullPath);
    const pathParts = relativePath.split(path.sep);
    const parsed = parseFilename(entry.name);
    const topFolder = pathParts[0] || '';
    let playlist = 'Все треки';
    let collection = 'other';
    if (topFolder === 'Моя музыка') {
      collection = 'myMusic';
      playlist = 'Моя музыка';
    } else if (topFolder === 'Плейлисты') {
      collection = 'playlist';
      playlist = pathParts[1] || 'Без названия';
    } else if (options.singleFolderName) {
      playlist = options.singleFolderName;
    }

    const stat = await fs.stat(fullPath);
    tracks.push({
      id: makeId(fullPath),
      filePath: fullPath,
      url: pathToFileURL(fullPath).href,
      fileName: entry.name,
      relativePath,
      artist: parsed.artist,
      title: parsed.title,
      playlist,
      collection,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
}

function dedupeTracks(tracks) {
  const seen = new Map();
  const out = [];
  for (const track of tracks) {
    const key = displayKey(track.artist, track.title);
    const prev = seen.get(key);
    if (prev) {
      // Отдаём предпочтение оригиналу из «Моя музыка», а не копии из плейлиста:
      // у оригинала есть позиция в порядке ВК.
      const prevRank = prev.collection === 'myMusic' ? 0 : 1;
      const trackRank = track.collection === 'myMusic' ? 0 : 1;
      if (trackRank < prevRank || (trackRank === prevRank && titleQuality(track.title) > titleQuality(prev.title))) {
        const addedOrder = prev.addedOrder;
        const index = out.indexOf(prev);
        Object.assign(prev, {
          artist: track.artist,
          title: track.title,
          rawArtist: track.rawArtist,
          rawTitle: track.rawTitle,
          filePath: track.filePath,
          url: track.url,
          fileName: track.fileName,
          relativePath: track.relativePath,
          playlist: track.playlist,
          collection: track.collection,
          addedOrder: track.addedOrder ?? addedOrder,
        });
        if (index !== -1) out[index] = prev;
      }
      continue;
    }
    seen.set(key, track);
    out.push(track);
  }
  return out;
}

function titleQuality(value) {
  const words = String(value).split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const capitalized = words.filter((word) => /^[A-ZА-ЯЁ0-9$]/.test(word)).length;
  return capitalized / words.length;
}

async function scanLibrary(rootDirectory, options = {}) {
  const root = path.resolve(rootDirectory);
  const extraOrderPaths = Array.isArray(options.orderPaths) ? options.orderPaths : [];
  const tracks = [];
  const rootEntries = await fs.readdir(root, { withFileTypes: true });
  const hasStructuredFolders = rootEntries.some((entry) => entry.isDirectory() && ['Моя музыка', 'Плейлисты'].includes(entry.name));

  if (hasStructuredFolders) {
    for (const folderName of ['Моя музыка', 'Плейлисты']) {
      const folder = path.join(root, folderName);
      try {
        await walk(folder, root, tracks);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  } else {
    await walk(root, root, tracks, { singleFolderName: path.basename(root) });
  }

  // Sort alpha as a stable base for other views. VK order is applied separately
  // to the dedicated "Моя музыка" collection in the renderer.
  tracks.sort((a, b) => `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, 'ru'));

  // Один и тот же исполнитель может быть записан по-разному ($UICIDEBOY$, $uicideboy$,
  // Suicideboys). Собираем каноничное написание по всей библиотеке и применяем ко всем.
  const artistMap = buildArtistMap(tracks.map((track) => track.artist));
  for (const track of tracks) {
    track.rawArtist = track.artist;
    track.rawTitle = track.title;
    track.artist = canonicalArtist(track.artist, artistMap);
    track.title = cleanTitle(track.title, track.artist) || track.rawTitle;
  }

  const vkOrder = await loadVkOrder(root, extraOrderPaths);
  if (vkOrder) {
    const rank = new Map(vkOrder.map((fileName, index) => [fileName.toLocaleLowerCase(), index]));
    const myMusicTracks = tracks.filter((track) => track.collection === 'myMusic');
    for (const track of myMusicTracks) {
      track.addedOrder = rank.get(track.fileName.toLocaleLowerCase()) ?? null;
    }
  }

  const uniqueTracks = dedupeTracks(tracks);
  const orderedUniqueTracks = [...uniqueTracks].sort((a, b) => {
    if (a.collection === 'myMusic' && b.collection === 'myMusic') {
      const ao = a.addedOrder ?? Number.MAX_SAFE_INTEGER;
      const bo = b.addedOrder ?? Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return b.filePath.localeCompare(a.filePath, 'en');
    }
    return `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, 'ru');
  });
  const playlistCounts = new Map();
  for (const track of tracks) {
    playlistCounts.set(track.playlist, (playlistCounts.get(track.playlist) || 0) + 1);
  }

  return {
    root,
    totalOccurrences: tracks.length,
    tracks,
    uniqueTracks: orderedUniqueTracks,
    hasVkOrder: Boolean(vkOrder),
    playlists: [...playlistCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
  };
}

module.exports = { AUDIO_EXTENSIONS, parseFilename, scanLibrary };
