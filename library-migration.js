'use strict';

// Автоматическая уборка старых папок подборок.
//
// До 0.9 файлы лежали так: «Моя музыка» + «Плейлисты/<название>» с копиями.
// Синхронизация теперь кладёт всё в «Мою музыку», а старые папки не видит —
// поэтому после обновления она честно считала, что файлов нет, и качала всю
// библиотеку заново. Эта миграция убирает причину.
//
// Ничего не стирается:
//   • файл, которого нет в «Моей музыке», переносится туда (имя не меняется,
//     при совпадении получает « (2)»);
//   • копия, чьи байты уже есть в «Моей музыке» (та же жёсткая ссылка или тот
//     же SHA-256), уезжает в «Восстановленные/Копии <дата>» — байты остаются
//     доступны по прежнему пути;
//   • пустые папки удаляются, чтобы «папки на каждый плейлист» больше не было.
//
// Состав подборок не трогаем: он и так живёт в playlists.json.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MY_MUSIC_DIR = 'Моя музыка';
const PLAYLISTS_DIR = 'Плейлисты';
const RESTORED_DIR = 'Восстановленные';
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);

function isAudio(name) {
  return AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase());
}

async function listFiles(directory) {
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
      out.push(...await listFiles(full));
      continue;
    }
    if (entry.isFile() && isAudio(entry.name)) out.push(full);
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

function uniqueName(fileName, taken) {
  const extension = path.extname(fileName);
  const stem = path.basename(fileName, extension);
  let candidate = fileName;
  let counter = 2;
  while (taken.has(candidate.toLocaleLowerCase())) {
    candidate = `${stem} (${counter})${extension}`;
    counter += 1;
  }
  return candidate;
}

function backupDirFor(root, now = new Date()) {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return path.join(root, RESTORED_DIR, `Копии ${stamp}`);
}

async function moveFile(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch {
    await fs.copyFile(from, to);
    await fs.unlink(from);
  }
}

async function removeEmptyDirs(directory, root) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await removeEmptyDirs(path.join(directory, entry.name), root);
  }
  if (path.resolve(directory) === path.resolve(root)) return;
  try {
    const left = await fs.readdir(directory);
    if (!left.length) await fs.rmdir(directory);
  } catch { /* уже нет или не пусто */ }
}

// Есть ли что убирать. Дешёвая проверка — её вызывают перед каждым сканом.
async function hasPlaylistFolders(root) {
  const dir = path.join(root, PLAYLISTS_DIR);
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.some((entry) => entry.isDirectory() || isAudio(entry.name));
  } catch {
    return false;
  }
}

// Возвращает отчёт: сколько перенесено в «Мою музыку» и сколько копий
// отправлено в «Восстановленные». Ничего не делает, если папок уже нет.
async function migratePlaylistFolders(root, { now = new Date(), dryRun = false } = {}) {
  const library = path.resolve(root);
  const playlistsDir = path.join(library, PLAYLISTS_DIR);
  const myMusicDir = path.join(library, MY_MUSIC_DIR);
  const report = {
    state: 'ok',
    moved: [],
    copies: [],
    failed: [],
    backupDir: '',
  };
  if (!await hasPlaylistFolders(library)) return report;

  const sources = await listFiles(playlistsDir);
  if (!sources.length) {
    // Пустые папки — тоже «папка на каждый плейлист». Убираем без файлов.
    if (!dryRun) await removeEmptyDirs(playlistsDir, library);
    return report;
  }

  // Что уже есть в «Моей музыке»: по иноду и по размеру (хеш считаем только
  // при совпадении размера — иначе это дорого на 3000 файлов).
  const mine = await listFiles(myMusicDir);
  const byInode = new Map();
  const bySize = new Map();
  for (const file of mine) {
    try {
      const stat = await fs.stat(file);
      byInode.set(`${stat.dev}:${stat.ino}`, file);
      if (!bySize.has(stat.size)) bySize.set(stat.size, []);
      bySize.get(stat.size).push({ file, hash: null });
    } catch { /* файл исчез */ }
  }
  const taken = new Set(mine.map((file) => path.basename(file).toLocaleLowerCase()));
  const backupDir = backupDirFor(library, now);

  const sameContent = async (file, stat) => {
    const candidates = bySize.get(stat.size);
    if (!candidates?.length) return null;
    const hash = await sha256(file);
    for (const candidate of candidates) {
      if (!candidate.hash) candidate.hash = await sha256(candidate.file);
      if (candidate.hash === hash) return candidate.file;
    }
    return null;
  };

  for (const source of sources) {
    const relative = path.relative(library, source);
    try {
      const stat = await fs.stat(source);
      const inode = `${stat.dev}:${stat.ino}`;
      const twin = byInode.get(inode) || await sameContent(source, stat);
      if (twin) {
        // Те же байты уже есть в «Моей музыке»: копию — в резерв, ничего не теряем.
        report.copies.push({ file: source, keep: twin });
        if (!dryRun) {
          await moveFile(source, path.join(backupDir, relative));
        }
        continue;
      }
      const target = path.join(myMusicDir, uniqueName(path.basename(source), taken));
      taken.add(path.basename(target).toLocaleLowerCase());
      report.moved.push({ file: source, target });
      if (!dryRun) {
        await moveFile(source, target);
        // Новый файл сам может стать «двойником» для следующей копии.
        byInode.set(inode, target);
        if (!bySize.has(stat.size)) bySize.set(stat.size, []);
        bySize.get(stat.size).push({ file: target, hash: null });
      }
    } catch (error) {
      report.failed.push({ file: source, message: error?.message || String(error) });
    }
  }

  if (!dryRun) {
    await removeEmptyDirs(playlistsDir, library);
    if (report.copies.length) report.backupDir = backupDir;
  }
  return report;
}

module.exports = { migratePlaylistFolders, hasPlaylistFolders, backupDirFor };
