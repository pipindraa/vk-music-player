const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildArtistMap, canonicalArtist, cleanTitle, displayKey } = require('./clean-names');
const { readAudioTags } = require('./music-tags');

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const IGNORED_DIRECTORY_NAMES = new Set(['Служебные', 'Восстановленные', 'node_modules']);
const UNKNOWN_ARTIST = 'Неизвестный исполнитель';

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

// Файлы с чужого компьютера редко названы ровно «Исполнитель - Название».
// Бывает номер трека впереди («01. …», «01 - …») и длинное тире вместо дефиса.
// Без этого половина коллекции попадала бы в «Неизвестного исполнителя».
const TRACK_NUMBER = /^\d{1,3}\s*[.)]\s+(.+)$/;
const TRACK_NUMBER_DASH = /^\d{1,3}\s+[-–—]\s+(.+)$/;
const SEPARATORS = [' - ', ' – ', ' — ', ' − '];

function stripTrackNumber(value) {
  const match = value.match(TRACK_NUMBER) || value.match(TRACK_NUMBER_DASH);
  return match ? match[1] : value;
}

// Дефис в названии тоже встречается («Jay-Z»), поэтому делим по первому
// разделителю, окружённому пробелами, а не по любому тире.
function splitArtistTitle(value) {
  let at = -1;
  let width = 0;
  for (const separator of SEPARATORS) {
    const index = value.indexOf(separator);
    if (index !== -1 && (at === -1 || index < at)) {
      at = index;
      width = separator.length;
    }
  }
  if (at === -1) return null;
  return {
    artist: normalizeText(value.slice(0, at)),
    title: normalizeText(value.slice(at + width)),
  };
}

function parseFilename(fileName) {
  const withoutExtension = path.basename(fileName, path.extname(fileName));
  const cleaned = stripTrackNumber(withoutExtension);
  const split = splitArtistTitle(cleaned);
  if (!split) {
    return { artist: UNKNOWN_ARTIST, title: normalizeText(cleaned) };
  }
  return {
    artist: split.artist || UNKNOWN_ARTIST,
    title: split.title || cleaned,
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
      // В структурном режиме папки «Моя музыка» и «Плейлисты» уже обойдены:
      // второй проход по ним дал бы каждый трек дважды.
      if (options.skipStructured && ['Моя музыка', 'Плейлисты'].includes(entry.name)) continue;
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
    } else if (options.singleFolderName || options.rootAsMyMusic) {
      // Обычная папка с песнями, без раскладки «Моя музыка»/«Плейлисты»:
      // это и есть «Моя музыка» целиком. Иначе раздел «Моя музыка» был бы
      // пустым, а все треки лежали бы в одной безымянной подборке.
      collection = 'myMusic';
      playlist = 'Моя музыка';
    }

    const stat = await fs.stat(fullPath);
    // Теги — запасной вариант, а не замена. В библиотеке, где имя файла уже
    // «Исполнитель - Название», теги часто содержат мусор («Lavf58.20.100»),
    // и доверять им вместо имени нельзя. А вот «01. Song.mp3» без тегов
    // бесполезен: ни человеку, ни поиску обложек.
    let artist = parsed.artist;
    let title = parsed.title;
    if (options.readTags !== false && parsed.artist === UNKNOWN_ARTIST) {
      const tags = await readAudioTags(fullPath);
      if (tags?.artist) artist = normalizeText(tags.artist);
      if (tags?.title) title = normalizeText(tags.title);
    }
    tracks.push({
      id: makeId(fullPath),
      filePath: fullPath,
      url: pathToFileURL(fullPath).href,
      fileName: entry.name,
      relativePath,
      artist,
      title,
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
    const index = seen.get(key);
    if (index === undefined) {
      seen.set(key, out.length);
      out.push(track);
      continue;
    }
    // Отдаём предпочтение оригиналу из «Моя музыка», а не копии из плейлиста:
    // у оригинала есть позиция в порядке ВК.
    const prev = out[index];
    const prevRank = prev.collection === 'myMusic' ? 0 : 1;
    const trackRank = track.collection === 'myMusic' ? 0 : 1;
    if (trackRank < prevRank || (trackRank === prevRank && titleQuality(track.title) > titleQuality(prev.title))) {
      // Заменяем запись новой, а не меняем исходный объект: он остаётся в
      // списке «все вхождения» и принадлежит своему разделу. Иначе файл
      // «переезжает» в чужой плейлист и попадает в список дважды.
      out[index] = {
        ...track,
        addedOrder: track.addedOrder ?? prev.addedOrder,
      };
    }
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
    // Песни, лежащие прямо в корне или в его обычных подпапках, тоже
    // принадлежат человеку: в структуре «Моя музыка»/«Плейлисты» их никто не
    // копировал, но пропадать из плеера они не должны.
    await walk(root, root, tracks, { skipStructured: true, rootAsMyMusic: true });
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
  // «Свои» подборки пользователя можно пополнять, чужие перенесённые — только
  // слушать. Список приходит из настроек плеера.
  const editable = new Set(Array.isArray(options.editablePlaylists) ? options.editablePlaylists : []);
  // Только что созданный плейлист ещё пуст: в подсчёте по файлам его нет, но
  // выбрать его целью нужно сразу, поэтому добавляем нулевую запись.
  for (const name of editable) {
    if (!playlistCounts.has(name)) playlistCounts.set(name, 0);
  }

  return {
    root,
    totalOccurrences: tracks.length,
    tracks,
    uniqueTracks: orderedUniqueTracks,
    hasVkOrder: Boolean(vkOrder),
    playlists: [...playlistCounts.entries()]
      .map(([name, count]) => ({
        name,
        count,
        collection: name === 'Моя музыка' ? 'myMusic' : 'playlist',
        editable: name !== 'Моя музыка' && editable.has(name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
  };
}

module.exports = { AUDIO_EXTENSIONS, parseFilename, scanLibrary };
