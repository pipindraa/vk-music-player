const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildArtistMap, canonicalArtist, cleanTitle, displayKey, partKey, songKey, splitArtists } = require('./clean-names');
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

// Хвост « (2)», « (3)» — это не часть названия, а номер копии, который добавил
// проводник или ВК. Без него «Song (2).mp3» считался отдельным треком.
const COPY_SUFFIX = / \((\d+)\)$/u;

function copyBaseName(fileName) {
  const extension = path.extname(fileName);
  const stem = path.basename(fileName, extension);
  if (!COPY_SUFFIX.test(stem)) return null;
  return `${stem.replace(COPY_SUFFIX, '')}${extension}`;
}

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
  const cleaned = stripTrackNumber(withoutExtension.replace(COPY_SUFFIX, ''));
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
      // Инод и устройство: два имени могут указывать на одни и те же байты
      // (жёсткая ссылка). Для списка это один трек, а не два.
      dev: stat.dev,
      ino: stat.ino,
    });
  }
}

function dedupeTracks(tracks) {
  const out = [];
  const byKey = new Map();
  const byFile = new Map();
  const byTitle = new Map();

  // Строка, которую поглотила другая: остаётся на месте (индексы уже разошлись
  // по картам), но в итоговый список не попадает.
  const visible = (index) => {
    const row = index === undefined ? undefined : out[index];
    return row && !row.hidden ? row : undefined;
  };

  // Один трек может лежать на диске несколькими именами:
  //   • точная копия («Song.mp3» и «Song.mp3» в двух папках);
  //   • жёсткая ссылка (два имени — одни байты);
  //   • та же запись, скачанная с другим списком фитов («A - Song» и
  //     «A, B - Song»): звук тот же, размер отличается на байты тега.
  // Во всех трёх случаях в списке должна быть одна строка, иначе «первые
  // треки» в «Моей музыке» — это мусорные копии без места в порядке ВК.
  const merge = (index, track) => {
    const prev = out[index];
    if (!prev) {
      out.push(track);
      return out.length - 1;
    }
    const winner = fileRank(track) < fileRank(prev) ? track : prev;
    const loser = winner === track ? prev : track;
    // Пометка «другая версия» переживает склейку. Если строка — версия, места
    // в порядке ВК у неё нет: `??` подставлял номер основной строки, и версия
    // вставала рядом с оригиналом (так «Meet Mr. NICEGUY (версия 2)» оказалась
    // третьей в списке).
    const altVersion = winner.altVersion ?? loser.altVersion;
    const altBase = winner.altBase ?? loser.altBase;
    // Поля объединяем на самом объекте-победителе: дальше сканер дописывает
    // ему `playlists` и `inMyMusic`, и копия потеряла бы эти правки.
    Object.assign(winner, {
      // Порядок ВК и принадлежность подборкам не должны теряться из-за того,
      // что «главным» оказалось другое имя файла.
      addedOrder: altVersion ? null : (winner.addedOrder ?? loser.addedOrder),
      inMyMusic: winner.inMyMusic || loser.inMyMusic,
      inVk: winner.inVk || loser.inVk,
      altVersion,
      altBase,
    });
    out[index] = winner;
    return index;
  };

  // Строка «другая версия»: файл остаётся доступным, но в порядке ВК не стоит.
  // Номер версии проставим в конце — по порядку, без дыр.
  const pushVersion = (extra) => {
    out.push({ ...extra, addedOrder: null, altVersion: 1, altBase: extra.title });
    return out.length - 1;
  };

  // Обходим сначала «настоящие» имена, потом копии « (2)»: иначе копия,
  // встреченная раньше по алфавиту, занимала место трека, а файл без номера
  // приезжал позже, склеивался с её строкой и сам превращался в «версию».
  // Сортировка устойчивая, поэтому файлы одного ранга идут как раньше.
  const ordered = [...tracks].sort((a, b) => fileRank(a) - fileRank(b));

  for (const track of ordered) {
    // Пустой ключ (не распознано ни исполнителя, ни названия) не должен
    // склеивать разные файлы в один трек: тогда идентификатор — путь.
    const key = track.key || displayKey(track.artist, track.title);
    const identity = key === '\u0000' ? `id:${track.id}` : key;

    // 1. Те же байты под любым именем: точная копия или жёсткая ссылка. Это
    //    всегда одна строка, даже если до этого файл уже был «версией».
    const fileId = fileIdentity(track);
    const sameFileIndex = fileId === null ? undefined : byFile.get(fileId);
    if (sameFileIndex !== undefined) {
      merge(sameFileIndex, track);
      continue;
    }

    // 2. Тот же ключ и тот же размер — та же запись под другим именем.
    const sameKey = byKey.get(identity);
    const primary = visible(sameKey);
    if (sameKey !== undefined && primary && primary.size === track.size) {
      merge(sameKey, track);
      continue;
    }

    // 3. То же название, тот же исполнитель (один список фитов — часть
    //    другого) и практически тот же размер: та же запись.
    const index = sameSongIndex(byTitle, out, track);
    if (index !== undefined) {
      merge(index, track);
      continue;
    }

    // Одинаковый ключ, но реально разные байты — это другая запись той же
    // песни: другой рип, другая длина, иногда ускоренная версия. Прятать её
    // нельзя (файл лежит на диске, человек должен иметь к нему доступ), но и
    // стоять в порядке ВК она не должна: в ВК это один трек, и вторая строка
    // сдвигала бы все «первые треки». Показываем её в конце списка.
    //
    // Место в порядке ВК достаётся файлу с «правильным» именем, а не тому, что
    // раньше попался при обходе: иначе «Song (2).mp3» вставал на место трека,
    // а «Song.mp3» уезжал в конец.
    if (sameKey !== undefined && primary) {
      if (fileRank(track) < fileRank(primary)) {
        // Новый файл главнее: он встаёт на место трека, а прежний становится
        // версией. Старую строку не выбрасываем — на её индексы уже смотрят
        // byFile/byTitle, поэтому просто прячем и добавляем новую.
        const previous = { ...primary };
        Object.assign(track, {
          addedOrder: primary.addedOrder ?? null,
          inMyMusic: primary.inMyMusic || track.inMyMusic,
          inVk: primary.inVk || track.inVk,
        });
        out[sameKey] = track;
        primary.hidden = true;
        if (fileId !== null) byFile.set(fileId, sameKey);
        pushVersion(previous);
      } else {
        const versionIndex = pushVersion(track);
        if (fileId !== null) byFile.set(fileId, versionIndex);
      }
      continue;
    }

    out.push(track);
    byKey.set(identity, out.length - 1);
    if (fileId !== null) byFile.set(fileId, out.length - 1);
    const titleKey = identityTitle(identity);
    if (titleKey) {
      if (!byTitle.has(titleKey)) byTitle.set(titleKey, []);
      byTitle.get(titleKey).push(out.length - 1);
    }
  }
  // Номера версий — в порядке появления, без дыр: «(версия 2)», «(версия 3)».
  const versionNumbers = new Map();
  const result = [];
  for (const track of out) {
    if (track.hidden) continue;
    if (track.altBase !== undefined) {
      const base = track.altVersion === 1 ? track.altBase : track.title;
      const number = (versionNumbers.get(base) || 1) + 1;
      versionNumbers.set(base, number);
      track.altVersion = number;
      track.title = `${track.altBase} (версия ${number})`;
      delete track.altBase;
    }
    result.push(track);
  }
  return result;
}

function unionNames(left, right) {
  const names = [...(left || [])];
  for (const name of right || []) if (!names.includes(name)) names.push(name);
  return names;
}

function sameFile(a, b) {
  return Boolean(a?.ino && b?.ino) && a.dev === b.dev && a.ino === b.ino;
}

function fileIdentity(track) {
  // Инод уникален только внутри тома; файлов без инода (сетевые шары)
  // не склеиваем по «пустому» значению.
  return track.ino ? `${track.dev}\u0000${track.ino}` : null;
}

function identityTitle(identity) {
  const at = identity.indexOf('\u0000');
  return at === -1 ? '' : identity.slice(at + 1);
}

// Почти одно и то же по звуку: разница в байтах — это тег с картинкой или
// другим списком фитов, а не другая запись. Разные рипы отличаются на проценты,
// а не на сотню байт.
const ALIAS_BYTES = 128;

function sameSongIndex(byTitle, out, track) {
  const titleKey = identityTitle(track.key || displayKey(track.artist, track.title));
  if (!titleKey) return undefined;
  const candidates = byTitle.get(titleKey);
  if (!candidates) return undefined;
  const artistParts = splitArtists(track.artist).map(partKey).filter((part) => part.length > 1);
  if (!artistParts.length) return undefined;
  for (const index of candidates) {
    const other = out[index];
    if (!other || other.hidden) continue;
    const otherParts = splitArtists(other.artist).map(partKey).filter((part) => part.length > 1);
    if (!otherParts.length) continue;
    const [small, big] = artistParts.length <= otherParts.length
      ? [artistParts, otherParts]
      : [otherParts, artistParts];
    if (!small.every((part) => big.includes(part))) continue;
    if (Math.abs((other.size || 0) - (track.size || 0)) > ALIAS_BYTES) continue;
    return index;
  }
  return undefined;
}

// Какой из двух файлов «главнее». Копии с номером « (2)» — мусорные имена:
// настоящие почти всегда называются как в ВК, без номера.
function fileRank(track) {
  if (isMyMusicFile(track.filePath) !== true) return 3;
  return copyBaseName(track.fileName) ? 1 : 0;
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

  const uniqueTracks = dedupeTracks(tracks);
  // «Моя музыка» — это ровно порядок ВК и ничего после него. Место в порядке
  // есть только у строки с номером `addedOrder`: у «версии» (второй файл той же
  // песни) и у файла, которого в ВК нет, номера нет. Раньше такие строки
  // сваливались в конец «Моей музыки», и под последним треком ВК шёл хвост из
  // 49 файлов — человек спрашивал, что это. Теперь они живут в разделе «Не в ВК».
  //
  // Порядок ВК может быть неизвестен целиком (новая папка, ещё не было синка):
  // тогда делить не на что и вся библиотека остаётся в «Моей музыке».
  //
  // «Не в ВК» — треки, у которых нет места в порядке ВК. Обычный локальный файл
  // попадает сюда, только если он не живёт в подборке: там он и так виден.
  // «Версия» — всегда сюда: подборка показывает основной файл той же песни,
  // а второй файл иначе было бы не найти.
  // Ключи, которые человек добавил в «Мою музыку» вручную (из чужой подборки
  // или из «Не в ВК»). Хранятся в my-music.json и приходят сюда готовыми.
  const manualRank = new Map();
  for (const key of Array.isArray(options.myMusicKeys) ? options.myMusicKeys : []) {
    if (typeof key !== 'string' || !key || key === '\u0000' || manualRank.has(key)) continue;
    manualRank.set(key, manualRank.size);
  }
  for (const track of uniqueTracks) {
    const vkInOrder = !hasVk || typeof track.addedOrder === 'number';
    const manualIndex = track.key && track.key !== '\u0000' ? manualRank.get(track.key) : undefined;
    track.inVkOrder = vkInOrder;
    // Ручное добавление не трогает файл и не зависит от ВК: трек просто
    // начинает считаться частью «Моей музыки». Убирается так же — файл остаётся.
    track.manualInMyMusic = manualIndex !== undefined;
    // Свежедобавленные ручные треки идут в начало раздела: иначе после
    // добавления из чужого плейлиста трек терялся бы в конце списка. В ВК
    // такого трека нет, поэтому addedOrder у него пустой и это не конфликтует.
    track.manualOrder = track.manualInMyMusic && !vkInOrder ? manualIndex - manualRank.size : null;
    track.inMyMusic = vkInOrder || track.manualInMyMusic;
    const keepForPlaylist = Boolean(track.altVersion) ? false : inPlaylist(track);
    // Ручной трек уже в «Моей музыке», поэтому в «Не в ВК» он не дублируется.
    track.notInVk = hasVk && !track.inMyMusic && !keepForPlaylist;
  }
  const orderRank = (track) => {
    if (typeof track.manualOrder === 'number') return track.manualOrder;
    if (typeof track.addedOrder === 'number') return track.addedOrder;
    return Number.MAX_SAFE_INTEGER;
  };
  const orderedUniqueTracks = [...uniqueTracks].sort((a, b) => {
    const ao = orderRank(a);
    const bo = orderRank(b);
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
    // Считаем так же, как показывает список подборки: все треки библиотеки,
    // чей ключ есть в составе (включая альтернативные версии с тем же ключом).
    const memberKeys = new Set(Array.isArray(playlist.trackIds) ? playlist.trackIds : []);
    const count = uniqueTracks.filter((track) => track.key && track.key !== '\u0000' && memberKeys.has(track.key)).length;
    playlists.push({
      name,
      count,
      collection: 'playlist',
      // Порядок треков как в ВК: интерфейс показывает подборку в этом порядке.
      trackIds: Array.isArray(playlist.trackIds) ? [...playlist.trackIds] : [],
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