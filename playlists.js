'use strict';

// Плейлисты — это список треков, а не папки с копиями. Вся музыка лежит в
// одной папке «Моя музыка», а принадлежность к подборке хранится здесь:
// в playlists.json у каждой подборки есть массив ключей треков. Ключ считается
// из исполнителя и названия (displayKey) и не зависит от пути файла, поэтому
// переименование или перенос файла не ломает состав подборки.
//
// Писать разрешено только в свои подборки. Чужие (перенесённые) открываются
// только для чтения: один клик не должен менять чужой порядок и состав.

const fs = require('node:fs/promises');
const path = require('node:path');
const { parseFilename } = require('./music-library');
const { songKey } = require('./clean-names');

const VERSION = 2;
const MY_MUSIC_DIR = 'Моя музыка';
const PLAYLISTS_DIR = 'Плейлисты';
const SERVICE_DIR = 'Служебные';
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.aac']);
const RESERVED_NAMES = new Set(['.', '..', MY_MUSIC_DIR, SERVICE_DIR, PLAYLISTS_DIR]);

// Старый формат: { editable: [...] } — только имена папок, без состава.
// Новый: { version: 2, playlists: [{ name, editable, trackIds }] }.
function fromLegacy(raw) {
  const editable = Array.isArray(raw?.editable) ? raw.editable : [];
  return {
    version: VERSION,
    playlists: editable
      .filter((name) => typeof name === 'string' && name.trim())
      .map((name) => ({ name: String(name).trim(), editable: true, trackIds: [] })),
  };
}

function normalizeKey(key) {
  return String(key || '').trim();
}

function normalizeKeys(keys) {
  return [...new Set((Array.isArray(keys) ? keys : [keys]).map(normalizeKey).filter(Boolean))];
}

// Чьи это подборки и как они выглядят. ВК отдаёт владельца и обложку вместе с
// подборкой, и без них человек не отличает свои подборки от чужих, а лицом
// подборки становится случайный трек. Поля необязательные: старые базы (и
// базы с другого компьютера) приходят без них — тогда остаётся только имя.
function normalizeOwner(value) {
  const owner = value && typeof value === 'object' ? value : {};
  const id = Number(owner.id);
  const name = String(owner.name || '').trim();
  const photo = String(owner.photo || '').trim();
  if (!Number.isFinite(id) && !name && !photo) return null;
  return {
    id: Number.isFinite(id) ? id : null,
    name: name.slice(0, 120),
    // Ссылки бывают длинными, но не бесконечными: мусор в базе не нужен.
    photo: /^https?:\/\//i.test(photo) ? photo.slice(0, 500) : '',
  };
}

// Обложка подборки из ВК: адрес картинки, а не файл. Локальный кэш заполнит
// main-процесс, когда картинку действительно понадобится показать.
function normalizeCover(value) {
  const cover = String(value || '').trim();
  return /^https?:\/\//i.test(cover) ? cover.slice(0, 500) : '';
}

// id подборки ВК у чужих подборок бывает отрицательным, поэтому знак важен.
function normalizeVkId(value) {
  const id = Number(value);
  return Number.isFinite(id) && id !== 0 ? String(id) : '';
}

function normalisePlaylist(item) {
  const editable = item.editable !== false;
  return {
    name: item.name.trim(),
    editable,
    // «Моя» подборка (владелец — сам человек, а не сообщество): в неё можно
    // класть треки из плеера, поэтому она редактируемая. В старых базах поля
    // нет — тогда считаем «своей» всё, что и так редактируемое.
    mine: item.mine === undefined ? editable : Boolean(item.mine),
    trackIds: normalizeKeys(item.trackIds || []),
    owner: normalizeOwner(item.owner),
    cover: normalizeCover(item.cover),
    // id подборки ВК: по нему подборку узнают после переименования.
    // vkKey — полный ключ «владелец_подборка» для списка синхронизации:
    // убранная из плеера подборка не должна вернуться при автозапуске.
    vkId: normalizeVkId(item.vkId),
    vkKey: String(item.vkKey || '').trim().slice(0, 80),
  };
}

class PlaylistError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PlaylistError';
    this.code = code;
  }
}

// Имя подборки попадает в JSON и в интерфейс. Служебные имена запрещены, чтобы
// «Моя музыка» не превратилась в подборку с треками.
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

// Ключ трека по паре «исполнитель + название». Неизвестные (пустые) названия
// ключа не дают: иначе разные безымянные файлы слились бы в один трек.
function keyFor(artist, title) {
  if (!String(artist || '').trim() || !String(title || '').trim()) return '';
  const key = songKey(artist, title);
  return key === '\u0000' ? '' : key;
}

class PlaylistStore {
  constructor({ libraryRoot, userDataDir } = {}) {
    this.libraryRoot = libraryRoot;
    this.userDataDir = userDataDir;
    this.configPath = path.join(userDataDir, 'playlists.json');
    this.cache = null;
  }

  get myMusicDir() {
    return path.join(this.libraryRoot, MY_MUSIC_DIR);
  }

  async load() {
    if (this.cache) return this.cache;
    let raw = null;
    try {
      raw = JSON.parse(await fs.readFile(this.configPath, 'utf8'));
    } catch { /* файла ещё нет — пустая база */ }
    let data;
    if (raw && typeof raw === 'object' && Array.isArray(raw.playlists)) {
      data = {
        version: VERSION,
        playlists: raw.playlists
          .filter((item) => item && typeof item.name === 'string' && item.name.trim())
          .map((item) => normalisePlaylist(item)),
      };
    } else if (raw && typeof raw === 'object') {
      data = fromLegacy(raw);
    } else {
      data = { version: VERSION, playlists: [] };
    }
    // Одно имя — одна подборка, регистр не важен.
    const seen = new Set();
    data.playlists = data.playlists.filter((item) => {
      const key = item.name.toLocaleLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.cache = data;
    return data;
  }

  async save() {
    const state = await this.load();
    await fs.mkdir(this.userDataDir, { recursive: true });
    const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 1);
    const tmp = `${this.configPath}.tmp`;
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, this.configPath).catch(() => fs.writeFile(this.configPath, payload, 'utf8'));
  }

  // То, что нужно библиотеке: имена, редактируемость и ключи состава.
  async state() {
    const { playlists } = await this.load();
    return {
      playlists: playlists.map((item) => ({ ...item, trackIds: [...item.trackIds] })),
    };
  }

  find(name) {
    const wanted = String(name || '').trim().toLocaleLowerCase();
    return this.cache?.playlists.find((item) => item.name.toLocaleLowerCase() === wanted) || null;
  }

  // Та же подборка ВК после переименования: id не меняется, название — да.
  findByVkId(vkId) {
    const wanted = normalizeVkId(vkId);
    if (!wanted) return null;
    return this.cache?.playlists.find((item) => normalizeVkId(item.vkId) === wanted) || null;
  }

  async isEditable(name) {
    await this.load();
    return Boolean(this.find(name)?.editable);
  }

  async requireEditable(name) {
    const clean = normalizeName(name);
    await this.load();
    const playlist = this.find(clean);
    if (!playlist) throw new PlaylistError('missing', `Плейлиста «${clean}» больше нет.`);
    if (!playlist.editable) throw new PlaylistError('readonly', `«${clean}» — чужой плейлист, менять его нельзя.`);
    return playlist;
  }

  async create(name) {
    const clean = normalizeName(name);
    await this.load();
    if (this.find(clean)) throw new PlaylistError('exists', `Плейлист «${clean}» уже есть.`);
    const playlist = { name: clean, editable: true, mine: true, trackIds: [], owner: null, cover: '' };
    this.cache.playlists.push(playlist);
    await this.save();
    return { name: clean, editable: true };
  }

  // Переименование и удаление самой подборки: файлы музыки не трогаем.
  async rename(oldName, newName) {
    const playlist = await this.requireEditable(oldName);
    const clean = normalizeName(newName);
    const clash = this.find(clean);
    if (clash && clash !== playlist) throw new PlaylistError('exists', `Плейлист «${clean}» уже есть.`);
    playlist.name = clean;
    await this.save();
    return { name: clean };
  }

  async remove(name) {
    const playlist = await this.requireEditable(name);
    this.cache.playlists = this.cache.playlists.filter((item) => item !== playlist);
    await this.save();
    return { name: playlist.name };
  }

  // Убрать из плеера любую подборку, включая синхронизированную из ВК.
  // Файлы музыки не трогаем: пропадает только плитка и состав подборки.
  // vkId возвращаем, чтобы вызывающий код не дал синхронизации вернуть её.
  async forget(name) {
    await this.load();
    const wanted = String(name || '').trim().toLocaleLowerCase();
    const playlist = this.cache.playlists.find((item) => item.name.toLocaleLowerCase() === wanted);
    if (!playlist) throw new PlaylistError('missing', `Плейлиста «${String(name || '').trim()}» больше нет.`);
    this.cache.playlists = this.cache.playlists.filter((item) => item !== playlist);
    await this.save();
    return { name: playlist.name, vkId: playlist.vkId || '', vkKey: playlist.vkKey || '' };
  }

  // Порядок плиток в плеере: человек сам решает, какая подборка первая.
  // В списке имён могут прийти только показанные подборки; остальные
  // (например, только что появившаяся из ВК) встают в конец как были.
  async reorder(names) {
    await this.load();
    const wanted = [];
    for (const value of Array.isArray(names) ? names : []) {
      const name = String(value || '').trim().toLocaleLowerCase();
      if (!name || wanted.includes(name)) continue;
      wanted.push(name);
    }
    const byName = new Map(this.cache.playlists.map((item) => [item.name.toLocaleLowerCase(), item]));
    const ordered = [];
    for (const name of wanted) {
      const playlist = byName.get(name);
      if (playlist) { ordered.push(playlist); byName.delete(name); }
    }
    const rest = this.cache.playlists.filter((item) => !ordered.includes(item));
    const next = [...ordered, ...rest];
    const changed = next.some((item, index) => item !== this.cache.playlists[index]);
    if (changed) {
      this.cache.playlists = next;
      await this.save();
    }
    return { changed, order: next.map((item) => item.name) };
  }

  // Добавление по ключам треков: ничего не копируется, файл остаётся один.
  async addKeys(name, keys) {
    const playlist = await this.requireEditable(name);
    const incoming = normalizeKeys(keys);
    const have = new Set(playlist.trackIds);
    let added = 0;
    for (const key of incoming) {
      if (have.has(key)) continue;
      have.add(key);
      playlist.trackIds.push(key);
      added += 1;
    }
    if (added) await this.save();
    return { added, already: incoming.length - added };
  }

  // Удаление из подборки: файл на диске остаётся, трек просто перестаёт быть
  // её частью. Если трек нужен другой подборке — там он и останется.
  async removeKeys(name, keys) {
    const playlist = await this.requireEditable(name);
    const remove = new Set(normalizeKeys(keys));
    const before = playlist.trackIds.length;
    playlist.trackIds = playlist.trackIds.filter((key) => !remove.has(key));
    const removed = before - playlist.trackIds.length;
    if (removed) await this.save();
    return { removed };
  }

  // Файлы не из библиотеки: кладём их в общую «Мою музыку» и добавляем ключ в
  // подборку. Имя не перезаписываем, расширение проверяем.
  async importFiles(name, filePaths, { allowExternal = false } = {}) {
    const playlist = await this.requireEditable(name);
    const files = (Array.isArray(filePaths) ? filePaths : [filePaths])
      .map((filePath) => path.resolve(String(filePath || '')))
      .filter(Boolean);
    if (!files.length) return { added: 0, already: 0, failed: [] };

    const directory = this.myMusicDir;
    await fs.mkdir(directory, { recursive: true });
    const entries = await fs.readdir(directory);
    const taken = new Set(entries.map((entry) => entry.toLocaleLowerCase()));

    const keys = [];
    const failed = [];
    let already = 0;
    for (const source of files) {
      const fileName = path.basename(source);
      try {
        if (!allowExternal && !this.#insideLibrary(source)) {
          throw new PlaylistError('outside', 'Этот файл лежит вне библиотеки.');
        }
        if (!AUDIO_EXTENSIONS.has(path.extname(source).toLowerCase())) {
          throw new PlaylistError('type', 'Это не аудиофайл.');
        }
        const parsed = parseFilename(fileName);
        const key = keyFor(parsed.artist, parsed.title);
        if (!key) throw new PlaylistError('key', 'Не удалось понять исполнителя и название.');
        if (playlist.trackIds.includes(key)) { already += 1; continue; }
        await fs.stat(source);
        const existing = entries.find((entry) => entry.toLocaleLowerCase() === fileName.toLocaleLowerCase());
        // Уже лежит в «Моей музыке» или этот же файл и есть источник: не копируем.
        const samePlace = path.resolve(directory) === path.resolve(path.dirname(source));
        if (existing || samePlace) {
          keys.push(key);
          continue;
        }
        const target = uniqueFileName(fileName, taken);
        await fs.copyFile(source, path.join(directory, target));
        taken.add(target.toLocaleLowerCase());
        entries.push(target);
        keys.push(key);
      } catch (error) {
        failed.push({
          file: fileName,
          message: error instanceof PlaylistError ? error.message : (error?.message || String(error)),
        });
      }
    }
    const result = await this.addKeys(playlist.name, keys);
    return { added: result.added, already: already + result.already, failed };
  }

  #insideLibrary(target) {
    if (!this.libraryRoot) return false;
    const relative = path.relative(path.resolve(this.libraryRoot), path.resolve(target));
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  async setEditable(names) {
    await this.load();
    const wanted = new Set(
      (Array.isArray(names) ? names : [])
        .map((name) => String(name || '').trim())
        .filter(Boolean),
    );
    for (const playlist of this.cache.playlists) {
      playlist.editable = wanted.has(playlist.name);
    }
    await this.save();
    return this.state();
  }

  // Помощник для миграции: создаёт запись, если её нет, и сливает ключи.
  // Подборка, созданная самим человеком в ВК (meta.mine), — своя: она сразу
  // редактируемая, её можно пополнять из плеера.
  async ensure(name, { editable = false, keys = [], meta = {} } = {}) {
    const clean = normalizeName(name);
    await this.load();
    let playlist = this.findByVkId(meta.vkId) || this.find(clean);
    const own = meta.mine === true;
    if (!playlist) {
      playlist = { name: clean, editable: editable || own, mine: own, trackIds: [], owner: null, cover: '', vkId: normalizeVkId(meta.vkId) };
      this.cache.playlists.push(playlist);
    } else if (own && !playlist.editable) {
      playlist.editable = true;
    }
    const have = new Set(playlist.trackIds);
    for (const key of normalizeKeys(keys)) {
      if (!have.has(key)) { have.add(key); playlist.trackIds.push(key); }
    }
    this.applyVkMeta(playlist, meta);
    return playlist;
  }

  // Синхронизация подборки из ВК: состав заменяется целиком, чтобы удалённое
  // в ВК уходило и из плеера. Свою (редактируемую) подборку так не трогаем:
  // в ней могут быть треки, добавленные вручную.
  //
  // Подборку ищем по id ВК, а не только по названию: человек переименовывает
  // подборку в ВК (добавил эмодзи, поправил регистр) — иначе появлялась вторая
  // плитка, а старая оставалась с прошлым составом.
  async syncFromVk(name, keys, meta = {}) {
    const clean = normalizeName(name);
    await this.load();
    let playlist = this.findByVkId(meta.vkId) || this.find(clean);
    // Своя подборка из ВК (владелец — сам человек) редактируемая: в неё можно
    // класть треки из плеера, поэтому она видна в меню «В плейлист». Чужие
    // подборки остаются только для чтения.
    const own = meta.mine === true;
    if (!playlist) {
      playlist = { name: clean, editable: own, mine: own, trackIds: [], owner: null, cover: '', vkId: normalizeVkId(meta.vkId) };
      this.cache.playlists.push(playlist);
    } else if (own && !playlist.editable) {
      // Старые базы хранили свои подборки из ВК только для чтения — чиним.
      playlist.editable = true;
    }
    if (playlist.editable) {
      // Свою подборку только дополняем: удаление из ВК не должно стирать
      // треки, которые человек добавил в неё вручную. Имя берём своё — оно
      // могло быть переименовано в плеере.
      const result = await this.addKeys(playlist.name, keys);
      this.applyVkMeta(playlist, meta);
      await this.save();
      return result;
    } else if (playlist.name !== clean) {
      // Та же подборка, но в ВК её переименовали. Меняем подпись на месте:
      // старая плитка не должна остаться призраком.
      const clash = this.find(clean);
      if (!clash || clash === playlist) playlist.name = clean;
    }
    playlist.trackIds = normalizeKeys(keys);
    this.applyVkMeta(playlist, meta);
    await this.save();
    return { added: playlist.trackIds.length, already: 0 };
  }

  // Автор и обложка приходят с каждой синхронизацией: у своих подборок автор —
  // сам человек, у чужих — владелец из ВК. Не затираем данные, которых в этот
  // раз ВК не прислал.
  applyVkMeta(playlist, meta = {}) {
    if (!playlist || typeof playlist !== 'object') return;
    if (meta.owner !== undefined) playlist.owner = normalizeOwner(meta.owner);
    if (meta.cover !== undefined) playlist.cover = normalizeCover(meta.cover);
    if (meta.mine !== undefined) playlist.mine = Boolean(meta.mine);
    // id подборки ВК: по нему подборку узнают после переименования.
    const vkId = normalizeVkId(meta.vkId);
    if (vkId) playlist.vkId = vkId;
    const vkKey = String(meta.vkKey || '').trim().slice(0, 80);
    if (vkKey) playlist.vkKey = vkKey;
  }
}

module.exports = {
  PlaylistError,
  PlaylistStore,
  keyFor,
  normalizeName,
  uniqueFileName,
};
