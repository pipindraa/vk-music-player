const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildArtistMap, canonicalArtist, cleanTitle, displayKey, songKey } = require('./clean-names');
const { readAudioTags } = require('./music-tags');

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const IGNORED_DIRECTORY_NAMES = new Set(['Служебные', 'Восстановленные', 'node_modules']);
const MY_MUSIC_DIR = 'Моя музыка';
// Старые папки подборок. Музыку из них показываем, но подборкой больше не
// считаем: состав подборок теперь живёт в playlists.json.
const PLAYLISTS_DIR = 'Плейлисты';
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

// Состав подборок из базы: ключ трека -> имена подборок. Один и тот же трек
// может лежать в нескольких подборках, и это нормально: файл всё равно один.
function membershipFrom(playlists) {
  const membership = new Map();
  for (const playlist of Array.isArray(playlists) ? playlists : []) {
    const name = String(playlist?.name || '').trim();
    if (!name) continue;
    for (const key of Array.isArray(playlist.trackIds) ? playlist.trackIds : []) {
      if (!membership.has(key)) membership.set(key, []);
      const names = membership.get(key);
      if (!names.includes(name)) names.push(name);
    }
  }
  return membership;
}

async function walk(directory, root, tracks, options = {}) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) continue;
      if (options.skipNames?.has(entry.name)) continue;
      await walk(fullPath, root, tracks, options);
      continue;
    }
    const extension = path.extname(entry.name).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(extension)) continue;

    const relativePath = path.relative(root, fullPath);
    const parsed = parseFilename(entry.name);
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
    // Вся музыка — это одна библиотека. Старые копии из «Плейлисты» тоже
    // считаются музыкой: они либо совпадут с треком из «Моей музыки» и
    // схлопнутся, либо доедут до неё миграцией.
    tracks.push({
      id: makeId(fullPath),
      filePath: fullPath,
      url: pathToFileURL(fullPath).href,
      fileName: entry.name,
      relativePath,
      artist,
      title,
      playlist: 'Моя музыка',
      collection: 'myMusic',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  }
}

function dedupeTracks(tracks) {
  const seen = new Map();
  const out = [];
  const versions = new Map();
  for (const track of tracks) {
    // Пустой ключ (не распознано ни исполнителя, ни названия) не должен
    // склеивать разные файлы в один трек: тогда идентификатор — путь.
    const key = track.key || displayKey(track.artist, track.title);
    const identity = key === '\u0000' ? `id:${track.id}` : key;
    const index = seen.get(identity);
    if (index === undefined) {
      seen.set(identity, out.length);
      out.push(track);
      continue;
    }
    const prev = out[index];
    // Одинаковый ключ, но разный размер — это другая версия: ремикс, обрезка
    // или другой рип. Прятать её за первой нельзя, иначе файл пропадает из
    // плеера, хотя лежит на диске. Показываем отдельной строкой с пометкой.
    if (prev.size !== track.size) {
      const number = (versions.get(identity) || 1) + 1;
      versions.set(identity, number);
      out.push({ ...track, title: `${track.title} (версия ${number})` });
      continue;
    }
    // Байт-в-байт копия (чаще всего после миграции папок): одна строка.
    // Предпочитаем файл из «Моей музыки» — это постоянное место трека.
    const prevRank = isMyMusicFile(prev.filePath) ? 0 : 1;
    const trackRank = isMyMusicFile(track.filePath) ? 0 : 1;
    if (trackRank < prevRank || (trackRank === prevRank && titleQuality(track.title) > titleQuality(prev.title))) {
      out[index] = {
        ...track,
        addedOrder: track.addedOrder ?? prev.addedOrder,
      };
    }
  }
  return out;
}

// Лежит ли файл в «Моей музыке» (или в корне обычной папки) — то есть это
// основное место трека, а не старая копия из папки подборки.
function isMyMusicFile(filePath) {
  return !filePath.split(/[\\/]/).includes(PLAYLISTS_DIR);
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
  // Две старые папки обходим по отдельности, чтобы «Плейлисты» не попали в
  // «Мою музыку» второй раз через общий обход корня.
  const skipNames = new Set([MY_MUSIC_DIR, PLAYLISTS_DIR]);
  for (const folderName of [MY_MUSIC_DIR, PLAYLISTS_DIR]) {
    const folder = path.join(root, folderName);
    try {
      await walk(folder, root, tracks);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  // Песни прямо в корне или в обычных подпапках — тоже музыка: в структуре
  // «Моя музыка»/«Плейлисты» их никто не копировал, но пропадать они не должны.
  await walk(root, root, tracks, { skipNames });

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
    // Ключ трека — идентификатор в базе подборок. Считается от исходного имени,
    // поэтому не зависит от того, какие ещё исполнители есть в библиотеке.
    track.key = songKey(track.rawArtist, track.rawTitle);
  }

  const vkOrder = await loadVkOrder(root, extraOrderPaths);
  // Порядок «как в ВК» привязываем к ключу трека, а не к имени файла: при
  // скачивании имя могло получиться короче записи ВК («Aquakey - Nausicaä»
  // против «Aquakey feat. … - Nausicaä»), и по имени такие файлы выпадали
  // из порядка, хотя трек на месте. Ключ не зависит от имени файла.
  let vkOrderKeys = null;
  if (vkOrder) {
    vkOrderKeys = [];
    const seen = new Set();
    for (const fileName of vkOrder) {
      const parsed = parseFilename(fileName);
      const key = songKey(parsed.artist, parsed.title);
      if (!key || key === '\u0000' || seen.has(key)) continue;
      seen.add(key);
      vkOrderKeys.push(key);
    }
    const rank = new Map(vkOrderKeys.map((key, index) => [key, index]));
    for (const track of tracks) {
      track.addedOrder = track.key && track.key !== '\u0000'
        ? (rank.get(track.key) ?? null)
        : null;
    }
  }

  // Деление «Моя музыка / плейлисты» после того, как все файлы лежат в одной
  // папке. Физически папка одна, поэтому принадлежность берётся не из пути:
  //   • «Моя музыка» — треки из «Моей музыки» ВК (порядок vk-order) плюс всё,
  //     что не входит ни в одну подборку (иначе такие файлы пропали бы из UI);
  //   • подборка — состав из базы, как и раньше.
  // Ключи считаем из имён файлов порядка ВК: имя могло измениться при
  // скачивании, а ключ трека — нет.
  const vkKeySet = new Set();
  if (vkOrder) {
    for (const fileName of vkOrder) {
      const parsed = parseFilename(fileName);
      const key = songKey(parsed.artist, parsed.title);
      if (key && key !== '\u0000') vkKeySet.add(key);
    }
  }
  const membership = membershipFrom(options.playlists);
  const inPlaylist = (track) => Boolean(track.key && track.key !== '\u0000' && membership.has(track.key));
  for (const track of tracks) {
    track.inVk = Boolean(track.key && track.key !== '\u0000' && vkKeySet.has(track.key));
  }
  // Если ни один файл не совпал с порядком ВК (чужая папка, старый дамп), то
  // делить нечего: «Моя музыка» — это вся библиотека, как раньше.
  const hasVk = tracks.some((track) => track.inVk);
  for (const track of tracks) {
    // Трек, который есть в ВК, остаётся в «Моей музыке», даже если он ещё и в
    // подборке: в ВК подборка не убирает трек из «Моей музыки».
    track.inMyMusic = !hasVk || track.inVk || !inPlaylist(track);
  }

  const uniqueTracks = dedupeTracks(tracks);
  const orderedUniqueTracks = [...uniqueTracks].sort((a, b) => {
    const ao = a.addedOrder ?? Number.MAX_SAFE_INTEGER;
    const bo = b.addedOrder ?? Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, 'ru');
  });
  // Состав подборок приходит из базы (playlists.json), а не из папок.
  const keyCounts = new Map();
  for (const track of uniqueTracks) {
    // Пустой ключ подборке не принадлежит: у такого трека нет стабильного имени.
    if (!track.key || track.key === '\u0000') continue;
    keyCounts.set(track.key, (keyCounts.get(track.key) || 0) + 1);
  }
  // Каждому треку — список подборок, в которых он состоит. Интерфейсу этого
  // достаточно, чтобы показать трек в подборке без копий файлов.
  for (const track of tracks) {
    track.playlists = track.key && track.key !== '\u0000' ? (membership.get(track.key) || []) : [];
  }
  const playlists = [];
  const seenNames = new Set();
  for (const playlist of Array.isArray(options.playlists) ? options.playlists : []) {
    const name = String(playlist?.name || '').trim();
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    // Считаем только треки, которые реально есть в библиотеке.
    const count = (playlist.trackIds || []).filter((key) => keyCounts.has(key)).length;
    playlists.push({
      name,
      count,
      collection: 'playlist',
      editable: playlist.editable !== false,
      // Чьи подборки и как они выглядят: без этого все подборки выглядели
      // одинаково, и человек не отличал свои от чужих.
      owner: playlist.owner || null,
      cover: playlist.cover || '',
      mine: playlist.mine ?? (playlist.editable !== false),
    });
  }
  // «Моя музыка» — отдельный раздел: сначала треки из ВК, потом всё, что не
  // входит ни в одну подборку. Треки, которые лежат только в подборках, здесь
  // не показываются — иначе раздел снова стал бы всей папкой.
  playlists.unshift({
    name: MY_MUSIC_DIR,
    count: uniqueTracks.filter((track) => track.inMyMusic !== false).length,
    collection: 'myMusic',
    editable: false,
    owner: null,
    cover: '',
    mine: true,
  });

  return {
    root,
    totalOccurrences: tracks.length,
    tracks,
    uniqueTracks: orderedUniqueTracks,
    hasVkOrder: Boolean(vkOrder),
    playlists,
  };
}

module.exports = { AUDIO_EXTENSIONS, parseFilename, scanLibrary };