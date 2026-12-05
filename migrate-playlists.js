'use strict';

// Одноразовая миграция старых папок «Плейлисты» в новую модель:
// вся музыка — в «Моей музыке», подборки — состав в playlists.json.
//
// Ничего уникального не теряется:
//   • файл, которого нет в «Моей музыке», переносится туда;
//   • копия, байты которой уже есть в «Моей музыке» (жёсткая ссылка или тот же
//     SHA-256), удаляется — те же байты остаются доступны по другому пути;
//   • другая версия трека (другое содержимое) переносится с суффиксом « (2)».
//
// По умолчанию ничего не меняет, только печатает отчёт. Запись — с --apply.
// Манифест всех действий сохраняется рядом в userData.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { scanLibrary, parseFilename } = require('./music-library');
const { songKey } = require('./clean-names');
const { PlaylistStore } = require('./playlists');

const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : null;
const APPLY = process.argv.includes('--apply');
const PLAYLISTS_DIR = 'Плейлисты';
const MY_MUSIC_DIR = 'Моя музыка';
const DEFAULT_EDITABLE = ['в машину', 'вайб', 'старость', 'трунь трунь 1.1', 'eternal prime'];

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

// Свободное имя в «Моей музыке»: «Артист - Трек (2).mp3».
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

function keyOf(filePath) {
  const parsed = parseFilename(filePath);
  const key = songKey(parsed.artist, parsed.title);
  return key === '\u0000' ? '' : key;
}

async function main() {
  const root = ROOT || await guessRoot();
  if (!root) throw new Error('Укажите корень библиотеки аргументом.');
  const myMusicDir = path.join(root, MY_MUSIC_DIR);
  const playlistsDir = path.join(root, PLAYLISTS_DIR);

  const library = await scanLibrary(root, { playlists: [] });
  const myMusic = new Map(); // key -> [{filePath, stat}]
  const playlistFiles = new Map(); // folder -> [{filePath, key, stat}]
  for (const track of library.tracks) {
    const relative = path.relative(root, track.filePath);
    const top = relative.split(path.sep)[0];
    if (top === PLAYLISTS_DIR) {
      const folder = relative.split(path.sep)[1] || '';
      if (!playlistFiles.has(folder)) playlistFiles.set(folder, []);
      playlistFiles.get(folder).push({ filePath: track.filePath, key: keyOf(track.filePath), stat: await fs.stat(track.filePath) });
      continue;
    }
    if (top !== MY_MUSIC_DIR) continue;
    const key = keyOf(track.filePath);
    if (!myMusic.has(key)) myMusic.set(key, []);
    myMusic.get(key).push({ filePath: track.filePath, stat: await fs.stat(track.filePath) });
  }

  // Состав подборок — по ключам до всякого перемещения.
  const membership = new Map();
  for (const [folder, files] of playlistFiles) {
    const keys = [...new Set(files.map((file) => file.key).filter(Boolean))];
    membership.set(folder, keys);
  }

  const actions = [];
  const keptByInode = new Map();
  const canonicalByKey = new Map();
  for (const [key, files] of myMusic) {
    const canonical = files[0];
    canonicalByKey.set(key, canonical);
    keptByInode.set(`${canonical.stat.dev}:${canonical.stat.ino}`, canonical);
  }
  const taken = new Set();
  for (const files of myMusic.values()) for (const file of files) taken.add(path.basename(file.filePath).toLocaleLowerCase());

  const report = {
    root,
    apply: APPLY,
    playlists: {},
    moved: 0,
    movedBytes: 0,
    removedDuplicates: 0,
    removedBytes: 0,
    differentVersions: 0,
    failed: [],
  };

  for (const [folder, files] of playlistFiles) {
    // Канонический файл на каждую группу ключа: из «Моей музыки», а если там
    // нет — первый уникальный по иноду файл из папок подборок.
    const groups = new Map();
    for (const file of files) {
      const groupKey = file.key || `id:${file.filePath}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(file);
    }
    const folderStats = { files: files.length, moved: 0, removed: 0, different: 0, failed: 0 };
    for (const [groupKey, group] of groups) {
      let canonical = canonicalByKey.get(groupKey) || null;
      const inodes = new Set();
      if (canonical) inodes.add(`${canonical.stat.dev}:${canonical.stat.ino}`);
      for (const file of group) {
        const inode = `${file.stat.dev}:${file.stat.ino}`;
        if (inode === `${canonical?.stat.dev}:${canonical?.stat.ino}`) {
          // Жёсткая ссылка на уже существующий файл: байты общие, место не освобождается.
          actions.push({ action: 'remove', file: file.filePath, reason: 'hardlink', keep: canonical.filePath });
          report.removedDuplicates += 1;
          folderStats.removed += 1;
          continue;
        }
        if (canonical && canonical.stat.size === file.stat.size) {
          const [a, b] = await Promise.all([sha256(canonical.filePath), sha256(file.filePath)]);
          if (a === b) {
            actions.push({ action: 'remove', file: file.filePath, reason: 'same-content', keep: canonical.filePath });
            report.removedDuplicates += 1;
            report.removedBytes += file.stat.size;
            folderStats.removed += 1;
            continue;
          }
        }
        if (!canonical) {
          canonical = file;
          canonicalByKey.set(groupKey, canonical);
          const target = path.join(myMusicDir, uniqueName(path.basename(file.filePath), taken));
          taken.add(path.basename(target).toLocaleLowerCase());
          actions.push({ action: 'move', file: file.filePath, target });
          report.moved += 1;
          report.movedBytes += file.stat.size;
          folderStats.moved += 1;
          continue;
        }
        // Другая версия того же трека: сохраняем под отдельным именем.
        const target = path.join(myMusicDir, uniqueName(path.basename(file.filePath), taken));
        taken.add(path.basename(target).toLocaleLowerCase());
        actions.push({ action: 'move', file: file.filePath, target, reason: 'different-version' });
        report.differentVersions += 1;
        report.moved += 1;
        report.movedBytes += file.stat.size;
        folderStats.moved += 1;
        folderStats.different += 1;
      }
    }
    report.playlists[folder] = { ...folderStats, keys: membership.get(folder).length };
  }

  // Пустые старые папки (только если после переноса в них ничего не осталось).
  if (APPLY) {
    await fs.mkdir(myMusicDir, { recursive: true });
    for (const action of actions) {
      try {
        if (action.action === 'move') {
          await fs.mkdir(path.dirname(action.target), { recursive: true });
          await fs.rename(action.file, action.target).catch(async () => {
            await fs.copyFile(action.file, action.target);
            await fs.rm(action.file, { force: true });
          });
        } else if (action.action === 'remove') {
          await fs.rm(action.file, { force: true });
        }
      } catch (error) {
        report.failed.push({ ...action, message: error?.message || String(error) });
      }
    }
    // Состав подборок в базу плеера.
    const store = new PlaylistStore({ libraryRoot: root, userDataDir: require('node:os').homedir() + '/AppData/Roaming/vk-music-player' });
    for (const [folder, keys] of membership) {
      await store.ensure(folder, { editable: DEFAULT_EDITABLE.includes(folder), keys });
    }
    await store.save();
    // Убираем пустые папки подборок.
    for (const folder of playlistFiles.keys()) {
      const dir = path.join(playlistsDir, folder);
      try {
        const left = await fs.readdir(dir);
        if (!left.length) await fs.rmdir(dir);
      } catch { /* уже нет */ }
    }
    try {
      const left = await fs.readdir(playlistsDir);
      if (!left.length) await fs.rmdir(playlistsDir);
    } catch { /* уже нет */ }
    const manifestPath = path.join(require('node:os').tmpdir(), `playlist-migration-${Date.now()}.json`);
    await fs.writeFile(manifestPath, JSON.stringify({ at: new Date().toISOString(), report, actions }, null, 1), 'utf8');
    report.manifest = manifestPath;
  }

  console.log(JSON.stringify({
    root,
    apply: APPLY,
    moved: report.moved,
    movedGB: +(report.movedBytes / 1e9).toFixed(2),
    removedDuplicates: report.removedDuplicates,
    differentVersions: report.differentVersions,
    failed: report.failed.length,
    playlists: report.playlists,
    manifest: report.manifest || null,
  }, null, 1));
  if (!APPLY) console.log('\nЭто предпросмотр. Для записи запустите с --apply.');
}

async function guessRoot() {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(require('node:os').homedir(), 'AppData', 'Roaming', 'vk-music-player', 'settings.json'), 'utf8'));
    return settings.libraryPath || null;
  } catch {
    return null;
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
