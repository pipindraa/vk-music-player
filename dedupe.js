'use strict';

// Один трек — одна физическая копия.
//
// Раньше каждая подборка была отдельной папкой, и трек, лежащий в «Моей музыке»
// и в трёх плейлистах, занимал место четыре раза. Теперь одинаковые файлы
// заменяются жёсткими ссылками: на диске байты хранятся один раз, а путь к ним
// есть в каждой папке. Для проводника и плеера это обычные файлы — удаление
// одного пути не трогает остальные.
//
// Решение принимается только по содержимому: одинаковый размер и одинаковый
// SHA-256. Совпадение имён ничего не доказывает — под одним именем часто лежат
// разные рипы, и склеивать их нельзя.

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');

const MY_MUSIC_DIR = 'Моя музыка';
const PLAYLISTS_DIR = 'Плейлисты';
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);

function isAudio(name) {
  return AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase());
}

// Какие папки обходить. Служебные и «Восстановленные» не трогаем: это не
// библиотека, а место, куда плеер складывает своё.
async function audioFilesIn(directory, options = {}) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (options.skipFolders?.includes(entry.name)) continue;
      out.push(...await audioFilesIn(full, options));
      continue;
    }
    if (!entry.isFile() || !isAudio(entry.name)) continue;
    out.push(full);
  }
  return out;
}

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

// Какая копия остаётся «настоящей». «Моя музыка» — оригинал с порядком ВК,
// поэтому её файл главнее. Если трека там нет, берём путь, который раньше
// всех по алфавиту: результат должен быть одинаковым от запуска к запуску.
function rank(file) {
  return file.includes(`${path.sep}${MY_MUSIC_DIR}${path.sep}`) ? 0 : 1;
}

function prefer(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? a : b;
  return a.localeCompare(b, 'ru') <= 0 ? a : b;
}

// Заменяет target жёсткой ссылкой на source. Через временный путь: fs.link не
// умеет перезаписывать, а rename поверх существующего файла умеет.
async function relink(source, target) {
  const temp = `${target}.dedupe-${process.pid}`;
  await fs.rm(temp, { force: true });
  await fs.link(source, temp);
  try {
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Один и тот же файл, «видимый» по нескольким путям: жёсткие ссылки имеют общий
// номер инода и общий счётчик ссылок. Такие пути уже не занимают места.
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// Старые копии « (2)», « (3)»: файловые менеджеры и ВК добавляют номер к имени,
// когда рядом уже лежит файл с таким же именем. Настоящий файл — тот, что без
// номера; лишнюю копию переносим в «Восстановленные».
//
// Но переносим только те, что звучат так же. Проверка на реальной библиотеке
// показала: из 39 копий «точные дубли» — единицы, а остальные оказались другой
// записью под тем же названием (другая длина, другой битрейт). Убрать такую
// копию — значит выкинуть из плеера целую версию трека, поэтому её оставляем.
const COPIES_DIR = 'Восстановленные';

function copyBaseName(fileName) {
  const extension = path.extname(fileName);
  const stem = path.basename(fileName, extension);
  const match = stem.match(/^(.*) \((\d+)\)$/u);
  if (!match || !match[1].trim()) return null;
  return `${match[1]}${extension}`;
}

function sameContent(a, b, digests) {
  if (!a || !b) return false;
  if (a.dev === b.dev && a.ino === b.ino) return true;
  if (a.size !== b.size) return false;
  return Boolean(digests.get(a.file) && digests.get(a.file) === digests.get(b.file));
}

function numberedCopies(files, stats, digests) {
  const byDirectory = new Map();
  for (const file of files) {
    const directory = path.dirname(file);
    if (!byDirectory.has(directory)) byDirectory.set(directory, new Map());
    byDirectory.get(directory).set(path.basename(file).toLocaleLowerCase(), file);
  }
  const copies = [];
  const kept = [];
  for (const file of files) {
    const baseName = copyBaseName(path.basename(file));
    if (!baseName) continue;
    const siblings = byDirectory.get(path.dirname(file));
    const base = siblings?.get(baseName.toLocaleLowerCase());
    if (!base) continue;
    const copyStat = stats.get(file);
    const baseStat = stats.get(base);
    if (sameContent(
      { ...copyStat, file },
      { ...baseStat, file: base },
      digests,
    )) {
      copies.push({ file, base });
    } else {
      kept.push({ file, base, size: copyStat?.size || 0 });
    }
  }
  return { copies, kept };
}

// Куда переносить. Внутри «Восстановленных» сохраняем исходный путь, чтобы
// одинаковые имена из разных подпапок не столкнулись.
function copiesBackupDir(root, now = new Date()) {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return path.join(root, COPIES_DIR, `Копии ${stamp}`);
}

async function moveCopies(root, copies, report, dryRun) {
  if (!copies.length) return;
  const destination = copiesBackupDir(root);
  report.copiesDir = destination;
  report.copiesBytes = 0;
  for (const { file } of copies) {
    let size = 0;
    try { size = (await fs.stat(file)).size; } catch { continue; }
    if (dryRun) {
      report.copiesBytes += size;
      continue;
    }
    const target = path.join(destination, path.relative(root, file));
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(file, target);
      report.copiesMoved.push({ file, target });
      report.copiesBytes += size;
    } catch (error) {
      report.failed.push({ file, message: error?.message || String(error) });
    }
  }
}

// Основная операция.
//
// dryRun=true ничего не меняет, а только считает: этим пользуется интерфейс,
// чтобы показать «можно освободить N ГБ» до нажатия.
async function dedupeLibrary(libraryRoot, { dryRun = false } = {}) {
  const root = path.resolve(libraryRoot);
  const files = [];
  for (const directory of [path.join(root, MY_MUSIC_DIR), path.join(root, PLAYLISTS_DIR)]) {
    files.push(...await audioFilesIn(directory));
  }

  const stats = new Map();
  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      if (stat.isFile()) stats.set(file, stat);
    } catch { /* файл исчез между чтениями */ }
  }

  const report = {
    scanned: stats.size,
    groups: [],
    linked: 0,
    freedBytes: 0,
    skippedVolume: 0,
    skippedChanged: 0,
    sameNameDifferentContent: 0,
    copies: [],
    copiesMoved: [],
    copiesBytes: 0,
    copiesDir: '',
    copiesKept: [],
    failed: [],
  };

  // Сначала группируем по размеру: у разных треков размер почти всегда разный,
  // поэтому хешировать весь диск не приходится.
  const bySize = new Map();
  for (const [file, stat] of stats) {
    if (!stat.size) continue;
    if (!bySize.has(stat.size)) bySize.set(stat.size, []);
    bySize.get(stat.size).push(file);
  }

  // Хеш считаем ровно один раз на файл. Он нужен и для склейки, и для отчёта
  // «одно имя — разное содержимое».
  const digests = new Map();
  const byHash = new Map();
  for (const [size, group] of bySize) {
    if (group.length < 2) continue;
    for (const file of group) {
      let digest;
      try {
        digest = await sha256(file);
      } catch {
        continue;
      }
      digests.set(file, digest);
      const key = `${size}\u0000${digest}`;
      if (!byHash.has(key)) byHash.set(key, []);
      byHash.get(key).push(file);
    }
  }

  for (const [, group] of byHash) {
    if (group.length < 2) continue;
    const keep = group.reduce((best, file) => prefer(best, file), null);
    const keepStat = stats.get(keep);
    const size = keepStat.size;
    // Пути могут быть уже склеены между собой — тогда освобождать нечего.
    const distinct = group.filter((file) => !sameFile(stats.get(file), keepStat));
    if (!distinct.length) continue;

    const entry = {
      size,
      digest: digests.get(keep),
      keep,
      replace: [],
      freedBytes: 0,
    };

    if (dryRun) {
      // Даже в предпросмотре не обещаем то, что не сможем сделать: между
      // дисками жёсткая ссылка невозможна.
      entry.replace = distinct.filter(
        (target) => path.parse(target).root.toLowerCase() === path.parse(keep).root.toLowerCase(),
      );
      entry.freedBytes = size * entry.replace.length;
    } else {
      for (const target of distinct) {
        // Жёсткая ссылка возможна только внутри одного тома.
        if (path.parse(target).root.toLowerCase() !== path.parse(keep).root.toLowerCase()) {
          report.skippedVolume += 1;
          continue;
        }
        try {
          // Между сканированием и заменой файл могли изменить: тогда старые байты
          // терять нельзя, ссылку не делаем.
          const before = stats.get(target);
          const now = await fs.stat(target);
          if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
            report.skippedChanged += 1;
            continue;
          }
          await relink(keep, target);
          entry.replace.push(target);
          entry.freedBytes += size;
          report.linked += 1;
        } catch (error) {
          report.failed.push({ file: target, message: error?.message || String(error) });
        }
      }
    }

    report.freedBytes += entry.freedBytes;
    if (entry.replace.length) report.groups.push(entry);
  }

  // Одно имя — разное содержимое. Это не дубликаты, а разные версии трека; их
  // трогать нельзя, но полезно посчитать: человек может ждать, что и они
  // склеятся, и решить, что кнопка не работает.
  const byName = new Map();
  for (const [file, stat] of stats) {
    // Файловые менеджеры и ВК добавляют «(2)», «(3)» к имени каждой новой
    // копии. Для диагностики это одно базовое имя, даже если номера оказались
    // в конце или перед расширением.
    const key = path.basename(file)
      .replace(/\s*\(\d+\)(?=\.[^.]+$)/u, '')
      .replace(/\s+/g, ' ')
      .toLocaleLowerCase();
    const identity = `${stat.size}\u0000${digests.get(file) || ''}`;
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key).add(identity);
  }
  for (const identities of byName.values()) {
    if (identities.size > 1) report.sameNameDifferentContent += 1;
  }

  // Копии « (2)»/« (3)» — второй ожидаемый вид «дубликатов». Точные копии
  // убираем в «Восстановленные» (бэкап, а не удаление). Копии, которые звучат
  // иначе, не трогаем: это другая версия трека, и человек должен её слышать.
  const { copies: exactCopies, kept: keptCopies } = numberedCopies([...stats.keys()], stats, digests);
  report.copies = exactCopies.map(({ file }) => file);
  report.copiesKept = keptCopies.map(({ file }) => file);
  await moveCopies(root, exactCopies, report, dryRun);

  report.groups = report.groups.filter((entry) => entry.replace.length);
  report.dryRun = dryRun;
  return report;
}

module.exports = {
  audioFilesIn,
  dedupeLibrary,
  isAudio,
  relink,
  sha256,
};
