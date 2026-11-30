const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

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
  const seen = new Set();
  return tracks.filter((track) => {
    const key = `${track.artist.toLocaleLowerCase()}\u0000${track.title.toLocaleLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
