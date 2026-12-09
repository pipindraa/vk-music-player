'use strict';

// Удаление трека из библиотеки.
//
// Файл никогда не стирается безвозвратно: он переезжает в
// «Восстановленные/Удалённые <дата>» рядом с музыкой. Человек может вернуть
// его обратно проводником, если удалил не то. Ничего не теряется — даже если
// файл был жёсткой ссылкой: остальные ссылки продолжают жить.

const fs = require('node:fs/promises');
const path = require('node:path');

const RESTORED_DIR = 'Восстановленные';
const DELETED_DIR = 'Удалённые';
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);

// Файл должен лежать внутри выбранной папки музыки. Иначе интерфейс мог бы
// попросить удалить что угодно на диске, а плеер — послушно перенести.
function insideLibrary(root, target) {
  if (!root) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function deletedBackupDir(root, now = new Date(), label = DELETED_DIR) {
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return path.join(root, RESTORED_DIR, `${label} ${stamp}`);
}

// Перемещает файл в «Восстановленные» и возвращает путь, куда он лёг.
// Расширение проверяем ещё раз: это защита от «удалить» папку или файл
// настроек, если путь пришёл не от той кнопки.
async function removeTrackFile(libraryRoot, filePath, { now = new Date() } = {}) {
  const root = path.resolve(libraryRoot || '');
  const target = path.resolve(String(filePath || ''));
  if (!insideLibrary(root, target)) {
    return { state: 'error', code: 'outside', message: 'Этот файл лежит вне папки с музыкой.' };
  }
  if (!AUDIO_EXTENSIONS.has(path.extname(target).toLowerCase())) {
    return { state: 'error', code: 'not-audio', message: 'Это не аудиофайл.' };
  }
  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    return { state: 'error', code: 'missing', message: 'Файла уже нет на диске.' };
  }
  if (!stat.isFile()) {
    return { state: 'error', code: 'not-a-file', message: 'Это не файл.' };
  }

  const backupDir = deletedBackupDir(root, now);
  const destination = path.join(backupDir, path.relative(root, target));
  try {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.rename(target, destination);
  } catch (error) {
    // Файл занят (играет) или нет прав: пробуем копию, чтобы всё-таки не
    // потерять его и не оставить библиотеку в подвешенном состоянии.
    try {
      await fs.copyFile(target, destination);
      await fs.unlink(target);
    } catch (second) {
      return {
        state: 'error',
        code: 'io',
        message: second?.message || error?.message || String(second || error),
      };
    }
  }
  return { state: 'ok', file: target, backup: destination, backupDir, size: stat.size };
}

module.exports = { removeTrackFile, deletedBackupDir, insideLibrary };
