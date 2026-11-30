const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildArtistMap, canonicalArtist, cleanTitle, displayKey } = require('./clean-names');

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const IGNORED_DIRECTORY_NAMES = new Set(['Служебные', 'Восстановленные', 'node_modules']);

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
      // Из двух написаний оставляем то, где больше заглавных букв в начале слов.
      if (titleQuality(track.title) > titleQuality(prev.title)) {
        Object.assign(prev, {
          artist: track.artist,
          title: track.title,
          rawArtist: track.rawArtist,
          rawTitle: track.rawTitle,
        });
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

async function scanLibrary(rootDirectory) {
  const root = path.resolve(rootDirectory);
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
  tracks.sort((a, b) => `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, 'ru'));

  const uniqueTracks = dedupeTracks(tracks);
  const playlistCounts = new Map();
  for (const track of tracks) {
    playlistCounts.set(track.playlist, (playlistCounts.get(track.playlist) || 0) + 1);
  }

  return {
    root,
    totalOccurrences: tracks.length,
    tracks,
    uniqueTracks,
    playlists: [...playlistCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
  };
}

module.exports = { AUDIO_EXTENSIONS, parseFilename, scanLibrary };
