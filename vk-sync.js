'use strict';

// Синхронизация «Моя музыка» из VK: читаем список записей через audio.get,
// скачиваем только то, чего нет локально, и раскладываем файлы
// «Исполнитель - Название.mp3» в папку библиотеки. Обложка берётся из самой
// записи VK и сохраняется в общий кэш плеера.

const fs = require('node:fs/promises');
const path = require('node:path');
const { stripJunk, partKey, cleanTitle } = require('./clean-names');

const API_VERSION = '5.199';
const API_URL = 'https://api.vk.com/method/';
const REQUEST_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const PAGE_SIZE = 200;
const MAX_AUDIO = 10000;
// После синхронизации перепроверяем, что каждая запись ВК действительно нашлась
// на диске. Иначе «990 из 994» остаётся на совести памяти о прошлых прогонах:
// файл могли переименовать, и расхождение всплывёт только через месяц.
const VERIFY_FILES = true;
const UA = 'MoyaMuzyka/1.0 (local music player)';

// VK отвечает на эти коды понятной причиной; остальное показываем как есть.
const VK_ERRORS = {
  5: 'Сессия ВК истекла — войдите в ВК заново в плеере (карточка VK → «Войти»).',
  6: 'Слишком много запросов к ВК. Подождите пару минут.',
  14: 'ВК требует капчу: запросы выглядят подозрительно. Подождите и повторите позже.',
  15: 'Доступ к аудио закрыт.',
  18: 'Страница удалена или доступ к ней запрещён.',
  27: 'Ключ доступа приложения недействителен.',
  28: 'Авторизация не удалась, токен недействителен.',
  29: 'Превышен лимит запросов к ВК. Попробуйте позже.',
  30: 'Токен недействителен — войдите в ВК заново.',
  200: 'Доступ запрещён: у сессии нет прав на аудио.',
};

class VkError extends Error {
  constructor(code, message, method) {
    super(message);
    this.name = 'VkError';
    this.code = code;
    this.method = method;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callApi(method, params, token, baseUrl = API_URL) {
  const url = new URL(baseUrl + method);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  url.searchParams.set('access_token', token);
  url.searchParams.set('v', API_VERSION);

  let response;
  try {
    response = await fetchWithTimeout(url.toString(), { headers: { 'user-agent': UA } });
  } catch (error) {
    throw new VkError(0, `Нет связи с ВК: ${error?.message || 'запрос не прошёл'}`, method);
  }
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VkError(0, 'ВК вернул не JSON — похоже, запрос перехвачен или блокируется провайдером.', method);
  }
  if (data.error) {
    const code = Number(data.error.error_code) || 0;
    const message = VK_ERRORS[code] || data.error.error_msg || `Ошибка ВК ${code}`;
    throw new VkError(code, message, method);
  }
  return data.response;
}

// Превью альбома из записи ВК, от крупного к мелкому. Пустой список означает,
// что у записи нет обложки и её надо искать в каталогах.
function albumThumbs(audio) {
  return [
    audio?.album?.thumb?.photo_1200,
    audio?.album?.thumb?.photo_600,
    audio?.album?.thumb?.photo_270,
  ].filter(Boolean);
}

// Имя файла: как в прошлой синхронизации — «Исполнитель - Название.mp3».
function safeFileName(artist, title) {
  let base = `${stripJunk(artist) || 'Неизвестный исполнитель'} - ${stripJunk(title) || 'Без названия'}`;
  base = base
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  // Windows: имя файла не длиннее 255 байт, оставляем запас под « (2)».
  if (Buffer.byteLength(base, 'utf8') > 200) base = base.slice(0, 120).trim();
  return `${base}.mp3`;
}

// Ключ «этот же трек» — без учёта регистра, знаков и служебных приписок.
function trackKey(artist, title) {
  return partKey(stripJunk(artist) || '') + '\u0000' + partKey(stripJunk(title) || '');
}

function audioId(audio) {
  return `${audio.owner_id}_${audio.id}`;
}

// VK отдаёт даты в секундах; свежие записи идут сверху, как в приложении.
function sortByDate(list) {
  return [...list].sort((a, b) => (Number(b.date) || 0) - (Number(a.date) || 0));
}

function uniqueBy(list, getId) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = getId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

function splitFileName(fileName) {
  const stem = fileName.replace(/\.[^.]+$/, '');
  const separator = stem.indexOf(' - ');
  if (separator === -1) return { artist: '', title: stem };
  return { artist: stem.slice(0, separator), title: stem.slice(separator + 3) };
}

class VkSync {
  constructor({ libraryRoot, userDataDir, coverCache, onEvent, apiBase } = {}) {
    this.libraryRoot = libraryRoot;
    this.userDataDir = userDataDir;
    this.coverCache = coverCache || null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    // Адрес API вынесен в поле, чтобы тесты могли подставить локальный сервер.
    this.apiBase = apiBase || API_URL;
    this.statePath = path.join(userDataDir, 'vk-sync.json');
    this.targetDir = path.join(libraryRoot, 'Моя музыка');
    this.state = null;
    this.running = null;
  }

  async loadState() {
    if (this.state) return this.state;
    try {
      const raw = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      this.state = {
        // audio-id -> имя файла, который мы уже положили на диск.
        files: raw.files && typeof raw.files === 'object' ? raw.files : {},
        // audio-id, которые скачал именно плеер: только их можно удалять.
        managed: Array.isArray(raw.managed) ? raw.managed : [],
        order: Array.isArray(raw.order) ? raw.order : [],
        lastSyncAt: raw.lastSyncAt || null,
        lastError: raw.lastError || null,
      };
    } catch {
      this.state = { files: {}, managed: [], order: [], lastSyncAt: null, lastError: null };
    }
    return this.state;
  }

  async persist() {
    const state = await this.loadState();
    await fs.mkdir(this.userDataDir, { recursive: true });
    const tmp = `${this.statePath}.tmp`;
    const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 1);
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, this.statePath).catch(() => fs.writeFile(this.statePath, payload, 'utf8'));
  }

  emit(patch) {
    try { this.onEvent(patch); } catch { /* окно могли закрыть */ }
  }

  // Токен передаётся аргументом и не хранится в этом модуле.
  async listAudio(token) {
    const collected = [];
    let reportedCount = null;
    for (let offset = 0; offset < MAX_AUDIO; offset += PAGE_SIZE) {
      const page = await callApi('audio.get', { count: PAGE_SIZE, offset }, token, this.apiBase);
      const items = Array.isArray(page?.items) ? page.items : Array.isArray(page) ? page : [];
      if (typeof page?.count === 'number') reportedCount = page.count;
      if (!items.length) break;
      collected.push(...items);
      if (items.length < PAGE_SIZE) break;
      if (reportedCount !== null && collected.length >= reportedCount) break;
    }
    return uniqueBy(collected, audioId);
  }

  async listDirectory() {
    try {
      const names = await fs.readdir(this.targetDir);
      return names.filter((name) => /\.mp3$/i.test(name));
    } catch {
      return [];
    }
  }

  // Сопоставляет записи ВК с файлами на диске: ключ трека и имя файла.
  async plan(token) {
    const state = await this.loadState();
    const records = sortByDate(await this.listAudio(token));
    const files = await this.listDirectory();

    const byName = new Map(files.map((name) => [name.toLocaleLowerCase(), name]));
    const byKey = new Map();
    for (const name of files) {
      const parsed = splitFileName(name);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000' && !byKey.has(key)) byKey.set(key, name);
    }

    const present = [];
    const missing = [];
    for (const audio of records) {
      const key = audioId(audio);
      const artist = audio.artist || '';
      const title = audio.title || '';
      const expected = safeFileName(artist, title);
      const remembered = state.files[key];
      const found = [
        remembered,
        expected,
        byKey.get(trackKey(artist, title)),
      ].find((name) => name && byName.has(name.toLocaleLowerCase()));
      if (found) {
        present.push({ key, artist, title, file: byName.get(found.toLocaleLowerCase()), audio });
        continue;
      }
      missing.push({ key, artist, title, expected, audio });
    }

    // Раньше качали сами, а из ВК запись пропала — значит её удалили.
    const currentKeys = new Set(records.map(audioId));
    const managedFiles = state.managed
      .filter((key) => !currentKeys.has(key))
      .map((key) => ({ key, file: state.files[key] }))
      .filter((item) => item.file && byName.has(item.file.toLocaleLowerCase()));

    return { records, present, missing, removed: managedFiles };
  }

  async download(url, targetPath) {
    const response = await fetchWithTimeout(url, { headers: { 'user-agent': UA } }, DOWNLOAD_TIMEOUT_MS);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length < 20000) throw new Error('ВК отдал слишком маленький файл');
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.part`;
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, targetPath);
    return buffer.length;
  }

  // Обложка из VK: у записи есть превью альбома. Кладём в тот же кэш,
  // из которого берёт картинки плеер, — трек появляется сразу с обложкой.
  async syncCover(audio) {
    if (!this.coverCache) return false;
    const candidates = albumThumbs(audio);
    // Без превью в записи ВК обложку ищет сам кэш по названию (iTunes/Deezer).
    // Считать это неудачей синхронизации нельзя — иначе счётчик всегда «0 из 24».
    if (!candidates.length) return false;
    // Ключ должен совпасть с тем, что покажет плеер: он чистит название от
    // приписок и повторов, поэтому сохраняем обложку под тем же видом.
    const artist = stripJunk(audio.artist) || 'Неизвестный исполнитель';
    const title = cleanTitle(stripJunk(audio.title), artist) || 'Без названия';
    for (const candidate of candidates) {
      try {
        const response = await fetchWithTimeout(candidate, { headers: { 'user-agent': UA } }, REQUEST_TIMEOUT_MS * 2);
        if (!response.ok) continue;
        const type = response.headers.get('content-type') || '';
        if (!/^image\//.test(type)) continue;
        const buffer = Buffer.from(await response.arrayBuffer());
        const saved = await this.coverCache.put(artist, title, buffer, {
          artist,
          title,
          album: audio.album?.title || '',
          source: 'vk',
        });
        return Boolean(saved);
      } catch { /* пробуем следующий размер */ }
    }
    return false;
  }

  async syncCovers(items, limit = 24) {
    const prepared = items.slice(0, limit);
    if (!prepared.length) return 0;
    let done = 0;
    let cursor = 0;
    let failed = 0;
    let skipped = 0;
    const worker = async () => {
      while (cursor < prepared.length) {
        const item = prepared[cursor];
        cursor += 1;
        // Порядок: превью ВК → каталоги iTunes/Deezer (общий кэш плеера).
        const ok = (await this.syncCover(item.audio || item))
          || await this.syncCoverFromCatalog(item);
        if (ok) done += 1;
        else if (!albumThumbs(item.audio || item).length) skipped += 1;
        else failed += 1;
        this.emit({ type: 'cover', done, failed, skipped, total: prepared.length });
      }
    };
    // Четыре параллельных запроса — достаточно быстро и не выглядит как флуд.
    await Promise.all(Array.from({ length: 4 }, worker));
    return done;
  }

  // У записи нет превью ВК — ищем обложку по исполнителю и названию.
  async syncCoverFromCatalog(item) {
    if (!this.coverCache) return false;
    if (albumThumbs(item.audio || item).length) return false;
    const artist = item.artist || stripJunk(item.audio?.artist) || '';
    const title = item.title || cleanTitle(stripJunk(item.audio?.title), artist) || '';
    if (!artist || !title) return false;
    try {
      const saved = await this.coverCache.get(artist, title);
      return Boolean(saved);
    } catch {
      return false;
    }
  }

  run(token, options = {}) {
    if (this.running) return this.running;
    this.running = this.#run(token, options).finally(() => { this.running = null; });
    return this.running;
  }

  async #run(token, { downloadFiles = true, coverLimit = 24 } = {}) {
    const state = await this.loadState();
    this.emit({ type: 'start' });
    const plan = await this.plan(token);
    const summary = {
      total: plan.records.length,
      present: plan.present.length,
      missing: plan.missing.length,
      downloaded: 0,
      covers: 0,
      removed: 0,
      failed: [],
      lastSyncAt: new Date().toISOString(),
    };
    this.emit({ type: 'plan', ...summary });

    // Итоговое имя файла: если такое имя уже занято другим треком, добавляем « (2)».
    const usedNames = new Set((await this.listDirectory()).map((name) => name.toLocaleLowerCase()));
    const pickName = (wanted) => {
      const stem = wanted.replace(/\.mp3$/i, '');
      let candidate = wanted;
      let counter = 2;
      while (usedNames.has(candidate.toLocaleLowerCase())) {
        candidate = `${stem} (${counter}).mp3`;
        counter += 1;
      }
      usedNames.add(candidate.toLocaleLowerCase());
      return candidate;
    };

    const downloaded = [];
    let skippedNoUrl = 0;
    if (downloadFiles) {
      // Заранее знаем, у кого нет ссылки: прогресс не должен обещать скачивание.
      const withoutUrl = new Set(plan.missing.filter((item) => !item.audio.url).map((item) => item.key));
      for (let index = 0; index < plan.missing.length; index += 1) {
        const item = plan.missing[index];
        this.emit({
          type: 'progress',
          index: index + 1,
          total: plan.missing.length,
          artist: item.artist,
          title: item.title,
          noUrl: withoutUrl.has(item.key),
        });
        // Архивные записи («Аудиозаписи») бывают без прямой ссылки.
        if (!item.audio.url) {
          skippedNoUrl += 1;
          continue;
        }
        try {
          const name = pickName(item.expected);
          const target = path.join(this.targetDir, name);
          await this.download(item.audio.url, target);
          state.files[item.key] = name;
          if (!state.managed.includes(item.key)) state.managed.push(item.key);
          summary.downloaded += 1;
          downloaded.push({ ...item, file: name });
          await this.persist();
        } catch (error) {
          summary.failed.push({ artist: item.artist, title: item.title, reason: error.message });
          this.emit({ type: 'failed', artist: item.artist, title: item.title, reason: error.message });
        }
      }
    }
    summary.noUrl = skippedNoUrl;

    // Уже лежащие на диске треки запоминаем, но НЕ помечаем «своими»:
    // если их уберут из ВК, файлы пользователя останутся на месте.
    for (const item of plan.present) {
      if (!state.files[item.key]) state.files[item.key] = item.file;
    }
    await this.persist();

    // Порядок «как в ВК»: на первом месте реально существующий файл, если он есть.
    state.order = plan.records.map((audio) => {
      const key = audioId(audio);
      const hit = plan.present.find((item) => item.key === key);
      if (hit) return hit.file;
      const done = downloaded.find((item) => item.key === key);
      return done ? done.file : null;
    });

    // Обложки: свежие записи важнее всего, их и обрабатываем первыми.
    // Уже закэшированные и те, где поиск однажды не дал результата, не трогаем —
    // лимит тратится только на новые. Иначе редкие треки без обложки каждый
    // прогон занимают весь лимит, и свежие записи остаются без картинки.
    if (this.coverCache) {
      const candidates = [];
      for (const audio of plan.records) {
        const key = audioId(audio);
        const item = plan.present.find((entry) => entry.key === key) || downloaded.find((entry) => entry.key === key);
        if (!item) continue;
        const artist = stripJunk(item.artist) || 'Неизвестный исполнитель';
        const title = cleanTitle(stripJunk(item.title), artist) || 'Без названия';
        if (await this.coverCache.has(artist, title)) continue;
        candidates.push({ audio, artist, title });
        if (candidates.length >= coverLimit) break;
      }
      if (candidates.length) summary.covers = await this.syncCovers(candidates, coverLimit);
    }

    // Удалённые в ВК убираем только если файл скачал сам плеер.
    if (downloadFiles && plan.removed.length) {
      for (const item of plan.removed) {
        const target = path.join(this.targetDir, item.file);
        try {
          await fs.unlink(target);
          summary.removed += 1;
          state.managed = state.managed.filter((key) => key !== item.key);
          delete state.files[item.key];
        } catch { /* файла уже нет — не страшно */ }
      }
      await this.persist();
    }

    // Самопроверка: каждая запись ВК должна найтись на диске. Память о прошлых
    // прогонах могла устареть — файл переименовали или перенесли.
    if (VERIFY_FILES && downloadFiles) {
      summary.unverified = await this.#verify(plan.records, state.files);
    }

    state.lastSyncAt = summary.lastSyncAt;
    state.lastError = summary.failed.length
      ? `Не скачалось: ${summary.failed.length}`
      : null;
    await this.persist();
    await this.writeOrder(state.order);

    this.emit({ type: 'done', ...summary });
    return summary;
  }

  // Сверка «список ВК против диска»: смотрим только реально существующие имена.
  // Возвращает записи, которых на диске нет.
  //
  // remembered — то же, что в plan(): имя, под которым эта запись уже лежит.
  // Без него подмена файла (запись ВК называется иначе, чем файл на диске)
  // считается пропажей, и синхронизация каждый раз обещает скачать её заново,
  // хотя план её уже нашёл.
  async #verify(records, remembered = {}) {
    const names = await this.listDirectory();
    const byName = new Set(names.map((name) => name.toLocaleLowerCase()));
    const byKey = new Set();
    for (const name of names) {
      const parsed = splitFileName(name);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000') byKey.add(key);
    }
    const unverified = [];
    for (const audio of records) {
      const artist = audio.artist || '';
      const title = audio.title || '';
      const expected = safeFileName(artist, title);
      const saved = remembered[audioId(audio)];
      if (byName.has(expected.toLocaleLowerCase())) continue;
      if (saved && byName.has(saved.toLocaleLowerCase())) continue;
      if (byKey.has(trackKey(artist, title))) continue;
      unverified.push({
        id: audioId(audio),
        artist,
        title,
        reason: audio.url ? 'missing' : 'no-url',
      });
    }
    return unverified;
  }

  // Порядок «как в ВК» для сканера библиотеки: новые записи сверху.
  async writeOrder(order) {
    const files = order.filter(Boolean);
    if (!files.length) return;
    const payload = {
      version: 2,
      source: 'vk-sync',
      builtAt: new Date().toISOString(),
      order: files,
    };
    const targets = [path.join(this.userDataDir, 'vk-order.json')];
    const serviceDir = path.join(this.libraryRoot, 'Служебные');
    try {
      await fs.access(this.libraryRoot);
      targets.push(path.join(serviceDir, 'vk-order.json'));
    } catch { /* библиотеку могли отключить */ }
    for (const target of targets) {
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, JSON.stringify(payload), 'utf8');
      } catch { /* нет прав — плеер прочитает из userData */ }
    }
  }
}

module.exports = {
  VkSync,
  VkError,
  audioId,
  callApi,
  safeFileName,
  sortByDate,
  trackKey,
  splitFileName,
  VK_ERRORS,
};
