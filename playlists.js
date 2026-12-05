'use strict';

// Пополнение плейлистов. Файл трека копируется в папку подборки, оригинал
// остаётся на месте. Писать разрешено только в свои подборки: чужие
// перенесённые плейлисты открываются только для чтения, иначе один клик
// мог бы испортить чужой порядок и состав.

const fs = require('node:fs/promises');
const path = require('node:path');
const { sha256 } = require('./dedupe');

const PLAYLISTS_DIR = 'Плейлисты';
const MY_MUSIC_DIR = 'Моя музыка';
const SERVICE_DIR = 'Служебные';

// Подборки, которые пользователь собрал сам. Это лишь список по умолчанию,
// который переносится с компьютера автора: на чужой машине таких папок нет, и
// пустые записи в меню «Куда» были бы мусором. Реально существующими их делает
// PlaylistStore.load(): имя остаётся, только если папка подборки есть на диске.
const DEFAULT_EDITABLE = ['в машину', 'вайб', 'старость', 'трунь трунь 1.1', 'eternal prime'];

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const RESERVED_NAMES = new Set(['.', '..', MY_MUSIC_DIR, SERVICE_DIR, PLAYLISTS_DIR]);

class PlaylistError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PlaylistError';
    this.code = code;
  }
}

function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Папка библиотеки ещё не выбрана. path.join('', 'Плейлисты') — это
// относительный путь, то есть запись в текущий каталог процесса. Молча писать
// туда нельзя, поэтому явная ошибка вместо «оно где-то создалось».
function assertLibraryRoot(root) {
  if (!root) throw new PlaylistError('no-folder', 'Сначала выберите папку с музыкой.');
}

// Имя подборки становится именем папки, поэтому всё, чем Windows ломает путь,
// заменяем пробелом. Точки в конце Windows молча отбрасывает — убираем сами.
function normalizeName(value) {
  const name = String(value || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .trim();
  if (!name) throw new PlaylistError('name', 'Название плейлиста пустое.');
  if (name.length > 60) throw new PlaylistError('name', 'Название длиннее 60 символов.');
  if (RESERVED_NAMES.has(name)) throw new PlaylistError('name', `«${name}» — служебная папка, так плейлист назвать нельзя.`);
  return name;
}

// «Исполнитель - Трек (2).mp3»: не перезаписываем чужой файл с тем же именем.
function uniqueFileName(fileName, taken) {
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

// Кладём трек в подборку жёсткой ссылкой: на диске байты остаются одни, а путь
// появляется в обеих папках. Если ссылку сделать нельзя (другой диск, другая
// файловая система), откатываемся на обычную копию — трек важнее экономии.
async function placeFile(source, target) {
  try {
    await fs.link(source, target);
    return 'linked';
  } catch {
    await fs.copyFile(source, target);
    return 'copied';
  }
}

class PlaylistStore {
  constructor({ libraryRoot, userDataDir } = {}) {
    this.libraryRoot = libraryRoot;
    this.userDataDir = userDataDir;
    this.configPath = path.join(userDataDir, 'playlists.json');
    this.cache = null;
  }

  get playlistsRoot() {
    return path.join(this.libraryRoot, PLAYLISTS_DIR);
  }

  async load() {
    if (this.cache) return this.cache;
    let editable = [...DEFAULT_EDITABLE];
    try {
      const raw = JSON.parse(await fs.readFile(this.configPath, 'utf8'));
      if (Array.isArray(raw.editable)) {
        editable = raw.editable.filter((name) => typeof name === 'string' && name.trim());
      }
    } catch { /* файла ещё нет — работаем со списком по умолчанию */ }
    // Список по умолчанию описывает библиотеку автора. На чужом компьютере
    // таких папок нет, и «в машину» на 0 треков только сбивала бы с толку:
    // оставляем лишь подборки, которые реально существуют.
    const existing = await this.#existingPlaylists(editable);
    if (existing.length !== editable.length) editable = existing;
    this.cache = { editable };
    return this.cache;
  }

  async #existingPlaylists(names) {
    const result = [];
    // Папка библиотеки ещё не выбрана: относительный «Плейлисты» здесь ничего
    // не значит, и проверять нечего.
    if (!this.libraryRoot) return result;
    for (const name of names) {
      try {
        const stat = await fs.stat(path.join(this.playlistsRoot, name));
        if (stat.isDirectory()) result.push(name);
      } catch { /* папки нет — подборки нет */ }
    }
    return result;
  }

  async save() {
    const state = await this.load();
    await fs.mkdir(this.userDataDir, { recursive: true });
    const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 1);
    const tmp = `${this.configPath}.tmp`;
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, this.configPath).catch(() => fs.writeFile(this.configPath, payload, 'utf8'));
  }

  async state() {
    const { editable } = await this.load();
    return { editable: [...editable], directory: this.playlistsRoot };
  }

  async isEditable(name) {
    const { editable } = await this.load();
    return editable.includes(name);
  }

  async requireEditable(name) {
    const clean = normalizeName(name);
    if (!(await this.isEditable(clean))) {
      throw new PlaylistError('readonly', `«${clean}» — чужой плейлист, менять его нельзя.`);
    }
    return clean;
  }

  async create(name) {
    assertLibraryRoot(this.libraryRoot);
    const clean = normalizeName(name);
    const { editable } = await this.load();
    if (editable.includes(clean)) throw new PlaylistError('exists', `Плейлист «${clean}» уже есть.`);
    const directory = path.join(this.playlistsRoot, clean);
    try {
      await fs.access(directory);
      throw new PlaylistError('exists', `Плейлист «${clean}» уже есть на диске.`);
    } catch (error) {
      if (error instanceof PlaylistError) throw error;
    }
    await fs.mkdir(directory, { recursive: true });
    editable.push(clean);
    await this.save();
    return { name: clean, editable: [...editable] };
  }

  async addTracks(name, filePaths, { allowExternal = false } = {}) {
    const playlist = await this.requireEditable(name);
    const directory = path.join(this.playlistsRoot, playlist);
    const files = Array.isArray(filePaths) ? filePaths : [filePaths];
    if (!files.length) return [];

    await fs.mkdir(directory, { recursive: true });
    const entries = await fs.readdir(directory);
    const taken = new Set(entries.map((entry) => entry.toLocaleLowerCase()));
    const sizes = new Map();
    for (const entry of entries) {
      try {
        const stat = await fs.stat(path.join(directory, entry));
        sizes.set(entry.toLocaleLowerCase(), stat.size);
      } catch { /* файл исчез между чтениями — не страшно */ }
    }

    const results = [];
    for (const filePath of files) {
      const source = path.resolve(String(filePath || ''));
      const fileName = path.basename(source);
      try {
        if (!isInside(this.libraryRoot, source) && !allowExternal) {
          throw new PlaylistError('outside', 'Этот файл лежит вне библиотеки.');
        }
        if (!AUDIO_EXTENSIONS.has(path.extname(source).toLowerCase())) {
          throw new PlaylistError('type', 'Это не аудиофайл.');
        }
        if (path.resolve(path.dirname(source)) === path.resolve(directory)) {
          results.push({ file: fileName, state: 'already' });
          continue;
        }
        const stat = await fs.stat(source);
        // Тот же файл уже скопирован (имя и размер совпали) — второй раз не кладём.
        const existingSize = sizes.get(fileName.toLocaleLowerCase());
        if (existingSize !== undefined && existingSize === stat.size) {
          results.push({ file: fileName, state: 'already' });
          continue;
        }
        // Уже лежит в этой подборке под другим именем — сравниваем содержимое,
        // а не имя: переименованная копия не должна появляться второй раз.
        const duplicate = await this.#sameContentIn(directory, source);
        if (duplicate) {
          results.push({ file: duplicate, state: 'already' });
          continue;
        }
        const target = uniqueFileName(fileName, taken);
        const how = await placeFile(source, path.join(directory, target));
        taken.add(target.toLocaleLowerCase());
        sizes.set(target.toLocaleLowerCase(), stat.size);
        results.push({ file: target, state: 'added', how });
      } catch (error) {
        results.push({
          file: fileName,
          state: 'failed',
          message: error instanceof PlaylistError ? error.message : (error?.message || String(error)),
        });
      }
    }
    return results;
  }

  // Есть ли в папке другой файл с тем же содержимым. Размер уже должен
  // совпасть, поэтому хеш считается только для совпавших по размеру.
  async #sameContentIn(directory, source) {
    let entries;
    try {
      entries = await fs.readdir(directory);
    } catch {
      return null;
    }
    const sourceStat = await fs.stat(source);
    let sourceHash = null;
    for (const entry of entries) {
      const candidate = path.join(directory, entry);
      let stat;
      try {
        stat = await fs.stat(candidate);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size !== sourceStat.size) continue;
      try {
        sourceHash ||= await sha256(source);
        if (await sha256(candidate) === sourceHash) return entry;
      } catch { /* нечитаемый файл — просто пропускаем */ }
    }
    return null;
  }

  async removeTrack(name, filePath) {
    const playlist = await this.requireEditable(name);
    const directory = path.join(this.playlistsRoot, playlist);
    const target = path.resolve(String(filePath || ''));
    if (!isInside(directory, target)) {
      throw new PlaylistError('outside', 'Этот файл не из папки плейлиста.');
    }
    await fs.rm(target, { force: true });
    return { file: path.basename(target) };
  }
}

module.exports = {
  DEFAULT_EDITABLE,
  PlaylistError,
  PlaylistStore,
  isInside,
  normalizeName,
  placeFile,
  uniqueFileName,
};
