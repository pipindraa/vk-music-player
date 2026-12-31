'use strict';

// Синхронизация «Моя музыка» из VK: читаем список записей через audio.get,
// скачиваем только то, чего нет локально, и раскладываем файлы
// «Исполнитель - Название.mp3» в папку библиотеки. Обложка берётся из самой
// записи VK и сохраняется в общий кэш плеера.

const fs = require('node:fs/promises');
const path = require('node:path');
const { audioFilesIn, relink, sha256 } = require('./dedupe');
const { stripJunk, partKey, cleanTitle, songKey } = require('./clean-names');
const { loadDeletions, activeKeys } = require('./deletions');
const { deletedBackupDir } = require('./track-actions');
const { ANDROID_API_URL, ANDROID_API_VERSION, ANDROID_HEADERS, ANDROID_UA } = require('./vk-android');

// Веб-эндпоинт музыкального сайта ВК (web.api.vk.ru, версия 5.289, client_id
// сайта) вместо api.vk.com/method/audio.get: обычный API ВК считает
// «сторонним клиентом» и замораживает за него аккаунты. Тот же протокол
// используют VK X и сам сайт vk.ru.
const API_VERSION = '5.289';
const REQUEST_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const PAGE_SIZE = 200;
const MAX_AUDIO = 10000;
// После синхронизации перепроверяем, что каждая запись ВК действительно нашлась
// на диске. Иначе «990 из 994» остаётся на совести памяти о прошлых прогонах:
// файл могли переименовать, и расхождение всплывёт только через месяц.
const VERIFY_FILES = true;
// Тот же браузерный User-Agent, что и у окна входа, причём с настоящей
// версией Chromium из Electron: если написать «Chrome/131», а client hints и
// TLS-отпечаток будут от Chromium 142, ВК увидит подделку. Плюс пауза с
// разбросом между запросами к API, чтобы не долбить его пачкой.
const CHROME_MAJOR = String(process.versions.chrome || '131').split('.')[0];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROME_MAJOR + '.0.0.0 Safari/537.36';
const API_MIN_INTERVAL_MS = 900;
const API_JITTER_MS = 500;
let lastApiCallAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Все запросы к ВК идут через сетевой стек Chromium (session.fetch из окна
// входа), а не через Node fetch. У Node другой TLS/HTTP2-отпечаток, и ВК
// замечает, что «браузерный» токен используется не браузером — за этим
// следует заморозка аккаунта. Здесь только выбор реализации: в тестах —
// обычный fetch (его подменяют заглушкой), в приложении — session.fetch.
function pickFetch(fetchImpl) {
  return typeof fetchImpl === 'function' ? fetchImpl : fetch;
}
// Имя основной папки библиотеки. Человек может выбрать папкой и её саму —
// тогда новые файлы должны лечь рядом с музыкой, а не во вложенную копию.
const MY_MUSIC_DIR = 'Моя музыка';
const PLAYLISTS_DIR = 'Плейлисты';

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
  constructor(code, message, method, extra = {}) {
    super(message);
    this.name = 'VkError';
    this.code = code;
    this.method = method;
    // Код 5 ВК отдаёт и на просроченный токен, и на блокировку аккаунта.
    // Во втором случае в ответе есть ban_info: тогда понятно, что повторный
    // вход не поможет.
    this.blocked = Boolean(extra.blocked);
    this.restoreUrl = extra.restoreUrl || null;
  }
}

// Синхронизацию остановил человек. Отдельный класс, чтобы не путать с ошибкой
// сети: при остановке скачанное сохраняется, а не откатывается.
class SyncCancelledError extends Error {
  constructor() {
    super('Синхронизация остановлена');
    this.name = 'SyncCancelledError';
    this.cancelled = true;
  }
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new SyncCancelledError();
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS, signal = null, fetchImpl = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await pickFetch(fetchImpl)(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// Дочитать тело ответа с возможностью остановки: fetch не всегда будит
// arrayBuffer() при обрыве, если сервер уже прислал часть файла.
async function readBody(response, signal = null) {
  if (!signal) return Buffer.from(await response.arrayBuffer());
  throwIfCancelled(signal);
  return await new Promise((resolve, reject) => {
    const onAbort = () => reject(new SyncCancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    response.arrayBuffer().then(
      (buffer) => { signal.removeEventListener('abort', onAbort); resolve(Buffer.from(buffer)); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

// Запрос от имени официального Android-приложения ВК: POST формой, версия
// 8.154, андроидные заголовки, device_id. Идёт через обычный fetch (как само
// Android-приложение), без браузерной сессии: куки сайта тут только мешают.
async function androidApiCall(url, form, method, signal, fetchImpl = null) {
  // Та же вежливая пауза, что и для веб-API: не долбим ВК пачкой.
  const wait = API_MIN_INTERVAL_MS + Math.floor(Math.random() * API_JITTER_MS) - (Date.now() - lastApiCallAt);
  if (wait > 0) await sleep(wait);
  throwIfCancelled(signal);
  lastApiCallAt = Date.now();
  const headers = { ...ANDROID_HEADERS, 'content-type': 'application/x-www-form-urlencoded' };
  let response;
  try {
    response = await fetchWithTimeout(url, { method: 'POST', headers, body: form.toString() }, REQUEST_TIMEOUT_MS, signal, fetchImpl);
  } catch (error) {
    if (signal?.aborted) throw new SyncCancelledError();
    throw new VkError(0, `Нет связи с ВК: ${error?.message || 'запрос не прошёл'}`, method);
  }
  throwIfCancelled(signal);
  const text = signal
    ? (await readBody(response, signal)).toString('utf8')
    : await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VkError(0, 'ВК вернул не JSON — похоже, запрос перехвачен или блокируется провайдером.', method);
  }
  if (data.error) {
    const code = Number(data.error.error_code) || 0;
    const message = VK_ERRORS[code] || data.error.error_msg || `Ошибка ВК ${code}`;
    const ban = data.error.ban_info || null;
    throw new VkError(code, message, method, {
      blocked: Boolean(ban),
      restoreUrl: ban?.restore_url || null,
    });
  }
  return data.response;
}

// Веб-эндпоинт музыкального сайта ВК: именно им пользуется сам сайт vk.ru.
// Обычный api.vk.com/method/audio.get считается «сторонним клиентом» и ВК
// замораживает за него аккаунты. Сайт шлёт POST на web.api.vk.ru с версией
// 5.289 и client_id веб-клиента; этот же протокол используют VK X и другие
// живые клиенты. Тесты по-прежнему подменяют baseUrl и идут через callApi.
const WEB_API_URL = 'https://web.api.vk.ru/method/';
const API_URL = WEB_API_URL;

async function callApi(method, params, token, baseUrl = API_URL, signal = null, fetchImpl = null, androidDeviceId = null) {
  const base = baseUrl || API_URL;
  const isWebApi = base === WEB_API_URL;
  // Официальное Android-приложение: POST формой на api.vk.ru/method/ с
  // версией 8.154, андроидными заголовками и device_id. Этот путь не ловит
  // заморозки, потому что для ВК это обычный клиент, а не браузер с токеном.
  const isAndroidApi = Boolean(androidDeviceId);
  if (isAndroidApi) {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== null) form.set(key, String(value));
    }
    form.set('access_token', token);
    form.set('v', ANDROID_API_VERSION);
    form.set('lang', 'ru');
    form.set('device_id', androidDeviceId);
    throwIfCancelled(signal);
    return androidApiCall(base + method, form, method, signal, fetchImpl);
  }
  const url = new URL(base + method);
  const fields = { ...(params || {}) };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  url.searchParams.set('access_token', token);
  if (isWebApi) {
    // Как сам сайт ВК: GET на web.api.vk.ru с версией 5.289 и client_id веб-клиента.
    url.searchParams.set('v', '5.289');
    url.searchParams.set('client_id', '6287487');
    url.searchParams.set('lang', 'ru');
  } else {
    url.searchParams.set('v', API_VERSION);
  }
  throwIfCancelled(signal);
  // Вежливая пауза с разбросом только для настоящего API (в тестах — локальный сервер).
  if (isWebApi) {
    const wait = API_MIN_INTERVAL_MS + Math.floor(Math.random() * API_JITTER_MS) - (Date.now() - lastApiCallAt);
    if (wait > 0) await sleep(wait);
    throwIfCancelled(signal);
    lastApiCallAt = Date.now();
  }

  // Через session.fetch UA и язык уже заданы у сессии: подменять их вручную
  // нельзя, Chromium всё равно добавит свои client hints и получится разнобой.
  const viaSession = typeof fetchImpl === 'function';
  const headers = {
    accept: 'application/json, text/plain, */*',
    origin: 'https://vk.com',
    referer: 'https://vk.com/',
  };
  if (!viaSession) {
    headers['user-agent'] = UA;
    headers['accept-language'] = 'ru-RU,ru;q=0.9,en;q=0.8';
  }

  let response;
  const options = { headers };
  try {
    response = await fetchWithTimeout(url.toString(), options, REQUEST_TIMEOUT_MS, signal, fetchImpl);
  } catch (error) {
    if (signal?.aborted) throw new SyncCancelledError();
    throw new VkError(0, `Нет связи с ВК: ${error?.message || 'запрос не прошёл'}`, method);
  }
  throwIfCancelled(signal);
  const text = signal
    ? (await readBody(response, signal)).toString('utf8')
    : await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VkError(0, 'ВК вернул не JSON — похоже, запрос перехвачен или блокируется провайдером.', method);
  }
  if (data.error) {
    const code = Number(data.error.error_code) || 0;
    const message = VK_ERRORS[code] || data.error.error_msg || `Ошибка ВК ${code}`;
    const ban = data.error.ban_info || null;
    throw new VkError(code, message, method, {
      blocked: Boolean(ban),
      restoreUrl: ban?.restore_url || null,
    });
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

// Ключ трека для базы подборок: тот же, что у сканера библиотеки. Считается
// из записи ВК, поэтому подборка совпадает с файлом на диске независимо от
// того, как файл назвался при скачивании.
function keyOf(artist, title) {
  const key = songKey(artist || '', title || '');
  return key === '\u0000' ? '' : key;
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

// Разбор имени файла. Раньше имя делилось только по « - », поэтому файлы с
// длинным тире («Art — Song»), с номером трека впереди («01. Art - Song») или
// с подчёркиванием считались «неизвестным исполнителем». Синк не узнавал в них
// уже скачанный трек и качал его заново при каждом удобном случае.
//
// Правила те же, что у сканера библиотеки (music-library.js): иначе плеер
// показывает трек, а синк считает, что файла нет.
const NAME_SEPARATORS = [' - ', ' – ', ' — ', ' − '];

function splitFileName(fileName) {
  let stem = fileName.replace(/\.[^.]+$/, '');
  // Номер трека впереди: «01. Art - Song», «1) Art - Song», «01 - Art - Song».
  stem = stem.replace(/^\d{1,3}\s*[.)]\s+/, '').replace(/^\d{1,3}\s+[-–—−]\s+(?=.*\s[-–—−]\s)/, '');
  let at = -1;
  let width = 0;
  for (const separator of NAME_SEPARATORS) {
    const index = stem.indexOf(separator);
    if (index !== -1 && (at === -1 || index < at)) {
      at = index;
      width = separator.length;
    }
  }
  if (at === -1) return { artist: '', title: stem };
  return {
    artist: stem.slice(0, at).trim(),
    title: stem.slice(at + width).trim(),
  };
}

class VkSync {
  // Какое audio-id владеет главным именем файла в текущем прогоне. Нужно,
  // чтобы две разные версии одной песни не отбирали имя друг у друга.
  #nameOwners = null;

  constructor({ libraryRoot, userDataDir, coverCache, onEvent, apiBase, fetchImpl, androidDeviceId, androidFetch, androidApiBase } = {}) {
    this.libraryRoot = libraryRoot;
    this.userDataDir = userDataDir;
    this.coverCache = coverCache || null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    // Адрес API вынесен в поле, чтобы тесты могли подставить локальный сервер.
    this.apiBase = apiBase || API_URL;
    // В приложении сюда приходит session.fetch окна входа: запросы уходят
    // из того же Chromium-сеанса с его куки и отпечатком. В тестах — null.
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    // Вход через официальное Android-приложение: тогда запросы идут на
    // api.vk.ru/method/ с версией 8.154, андроидными заголовками и тем же
    // device_id, что у входа. Это не ловит заморозку веб-сессии.
    this.androidDeviceId = androidDeviceId || null;
    this.androidFetch = typeof androidFetch === 'function' ? androidFetch : null;
    // Адрес Android-API вынесен отдельно: в тестах это локальный сервер,
    // в приложении — api.vk.ru/method/.
    this.androidApiBase = androidApiBase || ANDROID_API_URL;
    this.statePath = path.join(userDataDir, 'vk-sync.json');
    this.state = null;
    this.running = null;
  }

  // Параметры запроса к API для текущего режима входа. Обычный fetch (без
  // браузерной сессии) уходит только в Android-режиме: там ВК ждёт запрос
  // от приложения, а не от сайта.
  #apiOptions() {
    if (this.androidDeviceId) {
      // fetchImpl в Android-режиме — заглушка тестов, в приложении его нет:
      // официальное приложение ходит обычным fetch, без браузерной сессии.
      return [this.androidApiBase, this.signal, this.androidFetch, this.androidDeviceId];
    }
    return [this.apiBase, this.signal, this.fetchImpl];
  }

  // Папки считаются от корня библиотеки каждый раз: корень может смениться
  // через «Выбрать папку», и запомненный путь стал бы врать.
  //
  // Если человек выбрал папкой саму «Мою музыку» (а музыка лежит именно там),
  // нельзя лезть в «Моя музыка/Моя музыка»: синк не видел бы уже скачанные
  // файлы и заново качал весь список. Тогда корнем считаем её саму.
  get targetDir() {
    if (this.isMyMusicRoot) return this.libraryRoot;
    return path.join(this.libraryRoot, MY_MUSIC_DIR);
  }

  get isMyMusicRoot() {
    return path.basename(path.resolve(this.libraryRoot)).toLocaleLowerCase() === MY_MUSIC_DIR.toLocaleLowerCase();
  }

  get playlistsDir() {
    return path.join(this.libraryRoot, PLAYLISTS_DIR);
  }

  async loadState() {
    if (this.state) return this.state;
    try {
      const raw = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      this.state = {
        // audio-id -> имя файла, который мы уже положили на диск.
        files: raw.files && typeof raw.files === 'object' ? raw.files : {},
        // audio-id -> настоящая длительность файла. ВК присылает её неточно
        // (у «Kerosene» 168 с против 192 с в самом файле), поэтому сверять
        // надо с тем, что реально скачано, иначе синк каждый раз считает
        // хороший файл чужим и качает его заново.
        durations: raw.durations && typeof raw.durations === 'object' ? raw.durations : {},
        // audio-id, которые скачал именно плеер: только их можно удалять.
        managed: Array.isArray(raw.managed) ? raw.managed : [],
        order: Array.isArray(raw.order) ? raw.order : [],
        // Плейлисты ВК: отдельная память на каждую подборку, потому что один
        // и тот же трек лежит в нескольких папках под разными именами.
        playlists: raw.playlists && typeof raw.playlists === 'object' ? raw.playlists : {},
        // Отложенные массовые удаления: ключи, которые ВК «потерял» в прошлый
        // раз. Удаляем только когда тот же список придёт второй раз подряд.
        pending: raw.pending && typeof raw.pending === 'object'
          ? { files: raw.pending.files || '', playlists: raw.pending.playlists || {} }
          : { files: '', playlists: {} },
        lastSyncAt: raw.lastSyncAt || null,
        lastError: raw.lastError || null,
      };
    } catch {
      this.state = {
        files: {}, durations: {}, managed: [], order: [], playlists: {},
        pending: { files: '', playlists: {} }, lastSyncAt: null, lastError: null,
      };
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
  //
  // ВК иногда отдаёт страницу короче запрошенной, хотя count говорит, что записей
  // больше. Останавливаться на «пришло меньше 200» нельзя: тогда список молча
  // обрывается на середине, и синхронизация решает, что остальные треки удалили.
  // Идём по offset до исчерпания count и помечаем результат: complete = false
  // означает «список неполный, удалять по нему ничего нельзя».
  async listAudio(token) {
    const collected = [];
    let reportedCount = null;
    let failed = false;
    for (let offset = 0; offset < MAX_AUDIO;) {
      throwIfCancelled(this.signal);
      let page;
      try {
        page = await callApi('audio.get', { count: PAGE_SIZE, offset }, token, ...this.#apiOptions());
      } catch (error) {
        if (error?.cancelled || this.signal?.aborted) throw new SyncCancelledError();
        failed = true;
        break;
      }
      const items = Array.isArray(page?.items) ? page.items : Array.isArray(page) ? page : [];
      if (typeof page?.count === 'number') reportedCount = page.count;
      if (!items.length) break;
      collected.push(...items);
      offset += items.length;
      if (reportedCount !== null && offset >= reportedCount) break;
    }
    const unique = uniqueBy(collected, audioId);
    unique.complete = !failed && (reportedCount === null || collected.length >= reportedCount);
    unique.reported = reportedCount;
    return unique;
  }

  // Все подборки пользователя. Чужие плейлисты ВК сюда не приходят: запрос идёт
  // по owner_id, то есть только по своим.
  async listPlaylists(token, ownerId) {
    if (!ownerId) return [];
    const collected = [];
    // extended=1 просит ВК прислать владельцев подборок одним ответом. Без него
    // у записи есть только owner_id, а имя автора приходится угадывать — из-за
    // этого все подборки выглядели как «Моя» или «Из ВК».
    const people = new Map();
    let offset = 0;
    for (let page = 0; page < 20; page += 1) {
      throwIfCancelled(this.signal);
      const response = await callApi('audio.getPlaylists', {
        owner_id: ownerId, count: PAGE_SIZE, offset, extended: 1, fields: 'photo_200',
      }, token, ...this.#apiOptions());
      for (const person of Array.isArray(response?.profiles) ? response.profiles : []) {
        people.set(Number(person.id), person);
      }
      for (const group of Array.isArray(response?.groups) ? response.groups : []) {
        // У сообществ owner_id в API отрицательный, а в extended — обычный id.
        people.set(-Number(group.id), { ...group, isGroup: true });
        people.set(Number(group.id), { ...group, isGroup: true });
      }
      const items = Array.isArray(response?.items) ? response.items : [];
      if (!items.length) break;
      collected.push(...items);
      offset += items.length;
      if (typeof response?.count === 'number' && offset >= response.count) break;
      if (items.length < PAGE_SIZE) break;
    }
    const list = uniqueBy(collected, (playlist) => `${playlist.owner_id}_${playlist.id}`);
    // Владельцы едут вместе со списком: основной код берёт их по id.
    list.people = people;
    await this.fillMissingOwners(token, list);
    throwIfCancelled(this.signal);
    return list;
  }

  // Короткое описание подборки для выбора перед синхронизацией и для интерфейса.
  playlistInfo(playlist, list, ownerId) {
    const authorId = Number(playlist.original?.owner_id ?? playlist.owner_id);
    const author = list?.people?.get(authorId)
      || (playlist.original ? null : list?.people?.get(playlist.owner_id))
      || null;
    const ownerName = [author?.first_name || author?.name, author?.last_name]
      .filter(Boolean).join(' ').trim();
    return {
      key: `${playlist.owner_id}_${playlist.id}`,
      vkId: Number.isFinite(Number(playlist.id)) ? Number(playlist.id) : null,
      title: playlist.title || 'Без названия',
      folder: this.folderForPlaylist(playlist.title),
      count: Number(playlist.count) || 0,
      owner: {
        id: Number.isFinite(authorId) ? authorId : null,
        name: ownerName || 'Автор подборки',
        photo: author?.photo_200 || author?.photo_100 || '',
      },
      cover: playlist.photo?.photo_600 || playlist.photo?.photo_300
        || playlist.photo?.photo_270 || playlist.photo_recommended?.photo_600
        || playlist.photo_recommended?.photo_300 || playlist.photo_recommended?.photo_270
        || playlist.photo_recommended?.photo_200 || playlist.photo?.photo_200 || '',
      mine: authorId === Number(ownerId) && !playlist.original,
    };
  }

  // Догрузить авторов, которых ВК не прислал в extended-ответе.
  //
  // У чужой подборки автор — сообщество, и его owner_id содержит приставку
  // 2 000 000 000 (например 2000440382). В extended-списке такого автора нет,
  // а groups.getById по полному id отдаёт запись с ПУСТЫМ именем: ВК ждёт
  // «клубный» id без приставки (440382). Без этой догрузки чужая подборка
  // подписана безликим «Автор подборки», хотя имя у сообщества есть.
  //
  // Имя автора — украшение, а не данные: любую ошибку здесь глотаем, чтобы
  // синхронизация музыки не падала из-за подписи.
  async fillMissingOwners(token, list) {
    const people = list.people || new Map();
    const wanted = new Set();
    for (const playlist of list) {
      const authorId = Number(playlist.original?.owner_id ?? playlist.owner_id);
      if (!Number.isFinite(authorId) || people.has(authorId)) continue;
      wanted.add(authorId);
    }
    if (!wanted.size) return;

    const GROUP_PREFIX = 2_000_000_000;
    const groupIds = [];
    const userIds = [];
    for (const id of wanted) {
      if (id >= GROUP_PREFIX) groupIds.push(id - GROUP_PREFIX);
      else if (id < 0) groupIds.push(-id);
      else userIds.push(id);
    }
    const rememberGroup = (group) => {
      if (!group?.id) return;
      const id = Number(group.id);
      // Одно сообщество под тремя видами id: extended, «клубный» и с приставкой.
      const value = { ...group, isGroup: true };
      people.set(id, value);
      people.set(-id, value);
      if (id < GROUP_PREFIX) people.set(GROUP_PREFIX + id, value);
    };

    try {
      if (groupIds.length) {
        const response = await callApi('groups.getById', {
          group_ids: groupIds.join(','), fields: 'photo_200',
        }, token, ...this.#apiOptions());
        const groups = Array.isArray(response?.groups) ? response.groups
          : Array.isArray(response) ? response : [];
        for (const group of groups) rememberGroup(group);
      }
      if (userIds.length) {
        const response = await callApi('users.get', {
          user_ids: userIds.join(','), fields: 'photo_200',
        }, token, ...this.#apiOptions());
        for (const person of Array.isArray(response) ? response : []) {
          if (person?.id) people.set(Number(person.id), person);
        }
      }
    } catch {
      // Не смогли — подборка останется с «Автор подборки». Это не повод
      // прерывать синхронизацию.
    }
  }

  // Треки одной подборки. access_key нужен для чужого плейлиста; для своего
  // ВК отдаёт и без него, поэтому передаём как есть — undefined просто не уйдёт.
  // Пагинация — как в listAudio(): до исчерпания count, без ранней остановки.
  async listPlaylistAudio(token, playlist) {
    const collected = [];
    let reportedCount = null;
    let failed = false;
    for (let offset = 0; offset < MAX_AUDIO;) {
      throwIfCancelled(this.signal);
      let page;
      try {
        page = await callApi('audio.get', {
          owner_id: playlist.owner_id,
          playlist_id: playlist.id,
          access_key: playlist.access_key,
          count: PAGE_SIZE,
          offset,
        }, token, ...this.#apiOptions());
      } catch (error) {
        if (error?.cancelled || this.signal?.aborted) throw new SyncCancelledError();
        failed = true;
        break;
      }
      const items = Array.isArray(page?.items) ? page.items : Array.isArray(page) ? page : [];
      if (typeof page?.count === 'number') reportedCount = page.count;
      if (!items.length) break;
      collected.push(...items);
      offset += items.length;
      if (reportedCount !== null && offset >= reportedCount) break;
    }
    // declared — сколько ВК заявил в самой подборке (playlist.count). Если
    // реально пришло меньше, список неполный: удалять по нему нельзя.
    const declared = typeof playlist.count === 'number' ? playlist.count : reportedCount;
    const unique = uniqueBy(collected, audioId);
    unique.complete = !failed && (declared === null || collected.length >= declared);
    unique.reported = declared;
    return unique;
  }

  // Имя папки подборки на диске: у Windows запрещены \ / : * ? " < > |, а «/»
  // в названии ВК («Loli in early 20s / Rory in early 20s») уже превращён в «_».
  folderForPlaylist(title) {
    const cleaned = String(title || '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.+$/, '');
    return cleaned || 'Без названия';
  }

  async listDirectoryIn(directory) {
    try {
      const names = await fs.readdir(directory);
      return names.filter((name) => /\.mp3$/i.test(name));
    } catch {
      return [];
    }
  }

  // Файлы всей библиотеки: «Моя музыка», старые «Плейлисты» и всё, что человек
  // положил прямо в выбранную папку или в свои подпапки. Человек может заранее
  // скопировать музыку куда угодно внутри библиотеки — синк обязан увидеть эти
  // файлы, иначе он скачает всё заново поверх уже имеющегося.
  async #libraryFiles() {
    if (this.libraryFiles && this.libraryFilesRoot === this.libraryRoot) return this.libraryFiles;
    const skip = new Set(['Восстановленные', 'Служебные']);
    const out = new Map();
    const walk = async (directory) => {
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (skip.has(entry.name)) continue;
          await walk(full);
          continue;
        }
        if (!/\.mp3$/i.test(entry.name)) continue;
        // Имя -> путь. Одно и то же имя в разных папках: оставляем «Мою музыку».
        const lower = entry.name.toLocaleLowerCase();
        const previous = out.get(lower);
        if (!previous || this.#isMainPath(full)) out.set(lower, full);
      }
    };
    await walk(this.libraryRoot);
    this.libraryFiles = out;
    this.libraryFilesRoot = this.libraryRoot;
    return out;
  }

  // Лежит ли файл в основной папке библиотеки (а не в старой папке подборки).
  #isMainPath(filePath) {
    const main = path.resolve(this.targetDir).toLocaleLowerCase();
    return path.resolve(path.dirname(filePath)).toLocaleLowerCase() === main;
  }

  // Длительность mp3 в секундах, без внешних программ: читаем первые кадры и
  // считаем, сколько сэмплов они содержат. Битые/нечитаемые файлы дают 0 —
  // тогда сравнение по длительности не срабатывает, и трек скачивается как
  // раньше (хуже только повторная копия, а не потеря трека).
  async probeDuration(filePath) {
    let handle;
    try {
      handle = await fs.open(filePath, 'r');
    } catch {
      return 0;
    }
    try {
      const head = Buffer.alloc(10);
      await handle.read(head, 0, 10, 0);
      let offset = 0;
      // ID3v2: размер синхробезопасный, по семь бит на байт.
      if (head.subarray(0, 3).toString('latin1') === 'ID3') {
        offset = 10 + ((head[6] & 0x7f) << 21) + ((head[7] & 0x7f) << 14) + ((head[8] & 0x7f) << 7) + (head[9] & 0x7f);
      }
      const BITRATES = [
        [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG1
        [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], // MPEG2/2.5
      ];
      const RATES = [
        [44100, 48000, 32000], // MPEG1
        [22050, 24000, 16000], // MPEG2
        [11025, 12000, 8000], // MPEG2.5
      ];
      const chunk = Buffer.alloc(16384);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead < 4) return 0;

      let frames = 0;
      let samplesPerFrame = 576;
      let rate = 0;
      let consumed = 0;
      let position = 0;
      while (position + 4 <= bytesRead) {
        const a = chunk[position];
        const b = chunk[position + 1];
        if (a === 0xff && (b & 0xe0) === 0xe0) {
          const versionBits = (b >> 3) & 0x03;
          const layerBits = (b >> 1) & 0x03;
          const versionIndex = versionBits === 3 ? 0 : versionBits === 2 ? 1 : versionBits === 0 ? 2 : -1;
          // Layer III (биты 01), MPEG1/2/2.5 — то, что лежит в mp3-файлах ВК.
          if (versionIndex >= 0 && layerBits === 1) {
            const bitrate = BITRATES[versionBits === 3 ? 0 : 1][(chunk[position + 2] >> 4) & 0x0f];
            const frameRate = RATES[versionIndex][(chunk[position + 2] >> 2) & 0x03] || 0;
            const padding = (chunk[position + 2] >> 1) & 0x01;
            if (bitrate && frameRate) {
              const frameSamples = versionBits === 3 ? 1152 : 576;
              const frameLength = Math.floor(((versionBits === 3 ? 144 : 72) * bitrate * 1000) / frameRate) + padding;
              if (frameLength >= 4) {
                if (!rate) { rate = frameRate; samplesPerFrame = frameSamples; }
                // Xing/Info лежит в первом кадре и знает точное число кадров —
                // это точнее, чем считать по среднему размеру кадра (VBR).
                if (!frames) {
                  const mono = ((chunk[position + 3] >> 6) & 0x03) === 3;
                  const sideInfo = versionBits === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
                  const tagAt = position + 4 + sideInfo;
                  const tag = chunk.toString('latin1', tagAt, tagAt + 4);
                  if (tag === 'Xing' || tag === 'Info') {
                    const flags = chunk.readUInt32BE(tagAt + 4);
                    if (flags & 0x01) {
                      const totalFrames = chunk.readUInt32BE(tagAt + 8);
                      if (totalFrames > 0) return (totalFrames * frameSamples) / frameRate;
                    }
                  }
                }
                frames += 1;
                consumed += frameLength;
                position += frameLength;
                continue;
              }
            }
          }
        }
        position += 1;
      }
      if (!frames || !rate || !consumed) return 0;
      // Без Xing-заголовка считаем по среднему кадру: для CBR это точно, для
      // VBR — в пределах тех же двух процентов, что и допуск сравнения.
      const size = (await handle.stat()).size;
      let audioBytes = size - offset;
      // ID3v1 в конце файла: 128 байт тега, они не звук.
      const tail = Buffer.alloc(3);
      if (size > 128) {
        await handle.read(tail, 0, 3, size - 128).catch(() => {});
        if (tail.toString('latin1') === 'TAG') audioBytes -= 128;
      }
      const totalFrames = audioBytes / (consumed / frames);
      return (totalFrames * samplesPerFrame) / rate;
    } catch {
      return 0;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // Сопоставляет записи ВК с файлами на диске: ключ трека и имя файла.
  // directory по умолчанию — «Моя музыка»; для подборки передаётся её папка.
  async plan(token, options = {}) {
    // Без корня библиотеки targetDir был бы относительным путём: план читал бы
    // файлы из рабочего каталога приложения и врал про «уже скачано».
    if (!this.libraryRoot) throw new VkError(0, 'Сначала выберите папку с музыкой.', 'plan');
    // Список файлов библиотеки — свежий на каждый вызов: файлы могли появиться
    // или исчезнуть с прошлого раза.
    this.libraryFiles = null;
    this.libraryFilesRoot = null;
    const state = await this.loadState();
    const directory = options.directory || this.targetDir;
    const remembered = options.remembered || state.files;
    const managed = options.managed || state.managed;
    const durations = options.durations || state.durations || {};
    const records = sortByDate(await this.listAudio(token));
    const files = await this.listDirectoryIn(directory);

    const byName = new Map(files.map((name) => [name.toLocaleLowerCase(), name]));
    const byKey = new Map();
    for (const name of files) {
      const parsed = splitFileName(name);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000' && !byKey.has(key)) byKey.set(key, name);
    }

    const present = [];
    const missing = [];
    // Удалённые человеком песни: они не «пропали», их просто не надо качать.
    const deletions = await loadDeletions(this.userDataDir).catch(() => ({ keys: {} }));
    const onDisk = new Set();
    for (const name of [...files, ...(await this.#libraryFiles()).keys()]) {
      const parsed = splitFileName(name);
      const key = keyOf(parsed.artist, parsed.title);
      if (key) onDisk.add(key);
    }
    const deletedKeys = activeKeys(deletions, onDisk);
    // Треки, лежащие в других папках библиотеки (человек скопировал музыку
    // заранее в корень или в свою подпапку): план тоже должен их видеть.
    const elsewhere = await this.#libraryFiles();
    const elsewhereByKey = new Map();
    for (const [lower, full] of elsewhere) {
      const parsed = splitFileName(lower);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000' && !elsewhereByKey.has(key)) elsewhereByKey.set(key, full);
    }
    // Та же сверка, что и в #syncFolder: имя файла ещё не доказывает, что в нём
    // лежит нужная запись. Если под именем ВК другая песня, а верная — в копии
    // « (2)», план должен считать трек найденным (под копией).
    const durationCache = new Map();
    const durationOf = async (name) => {
      const lower = name.toLocaleLowerCase();
      if (!durationCache.has(lower)) {
        let seconds = 0;
        try {
          seconds = Number(await this.probeDuration(path.join(directory, name))) || 0;
        } catch { seconds = 0; }
        durationCache.set(lower, seconds);
      }
      return durationCache.get(lower);
    };
    const sameSong = (audio, fileDuration) => {
      if (!fileDuration) return false;
      // Проверенная длина файла точнее, чем duration из ВК.
      const known = Number(durations[audioId(audio)]);
      const reference = known > 0 ? known : Number(audio.duration) || 0;
      if (!reference) return false;
      return Math.abs(reference - fileDuration) <= Math.max(2, reference * 0.02);
    };
    const matching = async (audio, names) => {
      const known = Number(durations[audioId(audio)]);
      let named = null;
      for (const name of names) {
        const actual = name && byName.get(name.toLocaleLowerCase());
        if (!actual) continue;
        // Проверенной длины ещё нет — доверяем имени (иначе первый прогон
        // после обновления перекачал бы полбиблиотеки из-за неточной duration).
        if (!known) return actual;
        if (!(await durationOf(actual))) return actual;
        if (sameSong(audio, await durationOf(actual))) return actual;
        named ||= actual;
      }
      // Ни одно имя не совпало: возможно, трек лежит в копии « (2)».
      if (named && known) {
        const twin = await findTwin(audio);
        if (twin) return twin;
      }
      // Копии нет, а длина не сошлась: при большой разнице это другая запись.
      const reference = Number(audio.duration) || 0;
      if (named && known && reference > 0
        && Math.abs(reference - (await durationOf(named))) > Math.max(20, reference * 0.2)) {
        return null;
      }
      return named;
    };
    const findTwin = async (audio) => {
      const stem = safeFileName(audio.artist || '', audio.title || '').replace(/\.mp3$/i, '');
      for (const [lower, name] of byName) {
        const base = lower.replace(/\.mp3$/i, '');
        const match = base.match(/^(.*) \(\d+\)$/);
        if (!match || match[1] !== stem.toLocaleLowerCase()) continue;
        if (sameSong(audio, await durationOf(name))) return name;
      }
      return null;
    };
    // Одна песня = один файл, даже если ВК отдаёт её несколькими записями.
    throwIfCancelled(this.signal);
    const seenUnits = new Set();
    for (const audio of records) {
      const key = audioId(audio);
      const artist = audio.artist || '';
      const title = audio.title || '';
      const unit = `${trackKey(artist, title)}\u0000${audio.duration ?? ''}`;
      if (seenUnits.has(unit)) continue;
      seenUnits.add(unit);
      const expected = safeFileName(artist, title);
      const saved = remembered[key];
      // Песню удалил человек: она не пропала и качать её заново не надо.
      if (deletedKeys.has(keyOf(artist, title))) continue;
      const found = await matching(audio, [
        saved,
        expected,
        byKey.get(trackKey(artist, title)),
      ]);
      if (found) {
        // Копия « (2)» с верной длиной важнее: под главным именем может
        // лежать другая запись (другая версия песни или чужой рип).
        const twin = await findTwin(audio);
        const fileDuration = await durationOf(found);
        const reference = Number(audio.duration) || 0;
        const mismatch = reference > 0 && fileDuration > 0
          && Math.abs(reference - fileDuration) > Math.max(20, reference * 0.2);
        const file = twin && mismatch ? twin : found;
        present.push({ key, artist, title, file, audio });
        continue;
      }
      const twin = await findTwin(audio);
      if (twin) {
        present.push({ key, artist, title, file: twin, audio });
        continue;
      }
      // Трек лежит в другой папке библиотеки — он скачан, качать нечего.
      const elsewherePath = elsewhereByKey.get(trackKey(artist, title));
      if (elsewherePath) {
        const fileDuration = Number(await this.probeDuration(elsewherePath)) || 0;
        const known = Number(durations[key]) > 0 ? Number(durations[key]) : Number(audio.duration) || 0;
        const fits = !fileDuration || !known || Math.abs(known - fileDuration) <= Math.max(5, known * 0.1);
        if (fits) {
          present.push({ key, artist, title, file: path.basename(elsewherePath), audio });
          if (fileDuration > 0) durations[key] = fileDuration;
          continue;
        }
      }
      missing.push({ key, artist, title, expected, audio });
    }

    // Раньше качали сами, а из ВК запись пропала — значит её удалили.
    const currentKeys = new Set(records.map(audioId));
    const managedFiles = managed
      .filter((key) => !currentKeys.has(key))
      .map((key) => ({ key, file: remembered[key] }))
      .filter((item) => item.file && byName.has(item.file.toLocaleLowerCase()));

    return { records, present, missing, removed: managedFiles };
  }

  async download(url, targetPath) {
    const signal = this.signal || null;
    throwIfCancelled(signal);
    let response;
    try {
      // Referer/Origin: ссылки на файлы и обложки ВК отдаёт и по прямым
      // ссылкам, и из приложения, но с заголовками клиента надёжнее.
      const headers = this.androidDeviceId
        ? { ...ANDROID_HEADERS, referer: 'https://vk.com/', origin: 'https://vk.com' }
        : this.fetchImpl
          ? { referer: 'https://vk.com/', origin: 'https://vk.com' }
          : { 'user-agent': UA, referer: 'https://vk.com/' };
      response = await fetchWithTimeout(url, { headers }, DOWNLOAD_TIMEOUT_MS, signal, this.androidDeviceId ? null : this.fetchImpl);
    } catch (error) {
      if (signal?.aborted) throw new SyncCancelledError();
      throw error;
    }
    if (signal?.aborted) throw new SyncCancelledError();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = await readBody(response, signal);
    // Файл мог докачаться в момент остановки: на диск его уже не кладём.
    throwIfCancelled(signal);
    if (buffer.length < 20000) throw new Error('ВК отдал слишком маленький файл');
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.part`;
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, targetPath);
    return buffer.length;
  }

  // Тот же трек уже лежит в библиотеке (например, в «Моей музыке» или в другой
  // подборке) — заменяем свежескачанный файл жёсткой ссылкой на него. Место на
  // диске не тратится, а путь в этой папке остаётся. Сравнение только по
  // содержимому: одинаковое имя ничего не доказывает.
  async reuseExisting(targetPath) {
    const index = await this.#sizeIndex();
    let stat;
    try {
      stat = await fs.stat(targetPath);
    } catch {
      return false;
    }
    const candidates = (index.get(stat.size) || []).filter((file) => file !== targetPath);
    if (!candidates.length) return false;
    let targetHash = null;
    for (const candidate of candidates) {
      try {
        targetHash ||= await sha256(targetPath);
        if (await sha256(candidate) !== targetHash) continue;
        // Ссылка возможна только в пределах одного тома.
        if (path.parse(candidate).root.toLowerCase() !== path.parse(targetPath).root.toLowerCase()) continue;
        await relink(candidate, targetPath);
        return true;
      } catch { /* нечитаемый файл — переходим к следующему */ }
    }
    return false;
  }

  // Размеры всех файлов библиотеки: считается один раз за прогон. Сначала
  // отсекаем по размеру, поэтому хешировать весь диск не приходится.
  async #sizeIndex() {
    // Индекс привязан к корню библиотеки: после «Выбрать папку» старые пути
    // указывали бы в чужое место.
    if (this.sizeIndex && this.sizeIndexRoot === this.libraryRoot) return this.sizeIndex;
    const index = new Map();
    const files = [
      ...await audioFilesIn(this.targetDir),
      ...await audioFilesIn(this.playlistsDir),
    ];
    for (const file of files) {
      try {
        const stat = await fs.stat(file);
        if (!index.has(stat.size)) index.set(stat.size, []);
        index.get(stat.size).push(file);
      } catch { /* файл исчез */ }
    }
    this.sizeIndex = index;
    this.sizeIndexRoot = this.libraryRoot;
    // Новые файлы этого прогона должны попадать в индекс, иначе второй
    // плейлист с тем же треком снова скачает полную копию.
    return index;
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
        throwIfCancelled(this.signal);
        const coverHeaders = this.androidDeviceId
          ? { ...ANDROID_HEADERS, referer: 'https://vk.com/' }
          : this.fetchImpl
            ? { referer: 'https://vk.com/' }
            : { 'user-agent': UA, referer: 'https://vk.com/' };
        const response = await fetchWithTimeout(candidate, { headers: coverHeaders }, REQUEST_TIMEOUT_MS * 2, this.signal, this.androidDeviceId ? null : this.fetchImpl);
        if (!response.ok) continue;
        const type = response.headers.get('content-type') || '';
        if (!/^image\//.test(type)) continue;
        // Обложку, выбранную человеком вручную, ВК не перезаписывает: это его
        // решение, а не «устаревшая картинка».
        if (this.coverCache.isManual && await this.coverCache.isManual(artist, title)) return true;
        const buffer = await readBody(response, this.signal);
        const saved = await this.coverCache.put(artist, title, buffer, {
          artist,
          title,
          album: audio.album?.title || '',
          source: 'vk',
        });
        return Boolean(saved);
      } catch (error) {
        if (error?.cancelled || this.signal?.aborted) throw new SyncCancelledError();
        /* пробуем следующий размер */
      }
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
        throwIfCancelled(this.signal);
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
    // Два параллельных запроса — достаточно быстро и не выглядит как флуд.
    await Promise.all(Array.from({ length: 2 }, worker));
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
    // Хозяева имён пересчитываются на каждый прогон: библиотека могла
    // измениться, и запоминать их между запусками нельзя.
    this.#nameOwners = null;
    // Обход библиотеки тоже: за прошлый прогон файлы могли скачаться, переехать
    // или исчезнуть. Устаревший список заставил бы качать уже скачанное.
    this.libraryFiles = null;
    this.libraryFilesRoot = null;
    // Сигнал остановки живёт весь прогон: по нему прерываются запросы к ВК
    // и скачивание файлов.
    this.signal = options.signal || null;
    this.running = this.#run(token, options).finally(() => {
      this.running = null;
      this.signal = null;
    });
    return this.running;
  }

  // Скачивание одной папки: «Моя музыка» или подборка. Общая часть вынесена
  // сюда, чтобы обе синхронизации вели себя одинаково — имена, память о файлах,
  // удаление только своего, самопроверка.
  //
  // shared=true означает, что папка общая с библиотекой: удалять из неё файлы
  // по составу подборки нельзя, иначе трек пропал бы из «Моей музыки».
  async #syncFolder({ records, directory, remembered, managed, durations = {}, pending = null, downloadFiles, coverLimit, label, summary, shared = false, existingMeta = null, deletedKeys = null }) {
    throwIfCancelled(this.signal);
    const local = {
      records: sortByDate(records),
      present: [],
      missing: [],
      removed: [],
      // Имена, под которыми лежала другая запись, а настоящая — в копии « (2)».
      swaps: [],
    };
    const byName = new Map((await this.listDirectoryIn(directory)).map((name) => [name.toLocaleLowerCase(), name]));
    const byKey = new Map();
    for (const name of byName.values()) {
      const parsed = splitFileName(name);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000' && !byKey.has(key)) byKey.set(key, name);
    }
    // Файлы, лежащие в других папках библиотеки (человек скопировал музыку
    // заранее — в корень выбранной папки или в свою подпапку). Их тоже считаем
    // скачанными: иначе синк качает всё заново и плодит копии.
    const elsewhere = await this.#libraryFiles();
    const elsewhereByKey = new Map();
    for (const [lower, full] of elsewhere) {
      const inDirectory = path.dirname(full).toLocaleLowerCase() === path.resolve(directory).toLocaleLowerCase();
      if (inDirectory) continue;
      const parsed = splitFileName(lower);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000' && !elsewhereByKey.has(key)) elsewhereByKey.set(key, full);
    }
    // ВК хранит одну и ту же песню несколькими записями (разные id, одинаковые
    // исполнитель, название и длительность). В папке такая песня должна лежать
    // одним файлом: вторую запись запоминаем как ссылку на первый файл, а не
    // качаем ещё раз как « (2)». Разная длительность — это другая версия
    // (remix/slowed/обрезка), её оставляем отдельным файлом.
    const unitOf = (audio) => `${trackKey(audio.artist || '', audio.title || '')}\u0000${audio.duration ?? ''}`;
    const byUnit = new Map();
    const aliasOf = new Map();
    for (const audio of local.records) {
      const unit = unitOf(audio);
      const first = byUnit.get(unit);
      if (first) { aliasOf.set(audioId(audio), audioId(first)); continue; }
      byUnit.set(unit, audio);
    }
    // Длительности файлов, которые уже лежат рядом: «Буерак - Культ тела (2)»
    // от старых прогонов — это тот же трек, что и «Культ тела.mp3», и качать
    // третий раз его не нужно. Считать длительность каждого файла дорого, поэтому
    // читаем только у имён-кандидатов: «Исполнитель - Название» и «… (2)» к нему.
    const durationCache = new Map();
    const durationOf = async (name) => {
      const lower = name.toLocaleLowerCase();
      if (!durationCache.has(lower)) {
        let seconds = 0;
        try {
          seconds = Number(await this.probeDuration(path.join(directory, name))) || 0;
        } catch { seconds = 0; }
        durationCache.set(lower, seconds);
      }
      return durationCache.get(lower);
    };
    const sameSong = (audio, fileDuration) => {
      if (!fileDuration) return false;
      // Если у этой записи уже есть проверенная длительность файла (её измерили
      // после скачивания), сравниваем с ней, а не с duration из ВК: ВК врёт на
      // секунды и десятки секунд, и из-за этого каждый синк перекачивал
      // нормальные файлы.
      const known = Number(durations[audioId(audio)]);
      const reference = known > 0 ? known : Number(audio.duration) || 0;
      if (!reference) return false;
      const diff = Math.abs(reference - fileDuration);
      return diff <= Math.max(2, reference * 0.02);
    };
    // Есть ли у записи проверенная длина (её измерили после скачивания).
    const hasKnownDuration = (audio) => Number(durations[audioId(audio)]) > 0;
    // Файл, который уже есть в папке под видом « (2)»/« (3)»: тот же
    // исполнитель и название, та же длительность. Такой файл переиспользуем,
    // а не качаем ещё одну копию.
    const numberedTwins = async (audio) => {
      const stem = safeFileName(audio.artist || '', audio.title || '').replace(/\.mp3$/i, '');
      const found = [];
      // Номер копии стоит до расширения: «Song (2).mp3», а не «Song.mp3 (2)».
      for (const [lower, name] of byName) {
        const base = lower.replace(/\.mp3$/i, '');
        const match = base.match(/^(.*) \(\d+\)$/);
        if (!match || match[1] !== stem.toLocaleLowerCase()) continue;
        found.push(name);
      }
      return found;
    };
    const findNumberedTwin = async (audio) => {
      for (const name of await numberedTwins(audio)) {
        if (sameSong(audio, await durationOf(name))) return name;
      }
      return null;
    };
    // Имя «Исполнитель - Название.mp3» могло достаться другой записи: старый
    // файл с тем же именем остался от прошлого прогона, а настоящий трек лёг
    // рядом как «… (2)». Без сверки длительности плеер потом играет «(2)» под
    // чужим именем — именно так вместо shadowraze звучала другая песня.
    // Возвращаем: файл с верной длиной (если он есть) и файл под именем ВК
    // (если он занят другой записью).
    const pickMatchingFile = async (audio, names) => {
      let named = null;
      for (const name of names) {
        if (!name) continue;
        const actual = byName.get(name.toLocaleLowerCase());
        if (!actual) continue;
        const fileDuration = await durationOf(actual);
        if (!fileDuration) return { file: actual, stale: null };
        if (sameSong(audio, fileDuration)) return { file: actual, stale: null };
        if (!named) named = actual;
      }
      return { file: null, stale: named };
    };
    // Удалённые человеком песни: файл уже в «Восстановленных», и скачивать их
    // заново нельзя. Дубли внутри ВК этим же ключом тоже не трогаем — иначе
    // удалённая песня вернулась бы под другим audio-id.
    if (deletedKeys && deletedKeys.size) {
      local.deleted = [];
      local.records = local.records.filter((audio) => {
        if (!deletedKeys.has(keyOf(audio.artist || '', audio.title || ''))) return true;
        local.deleted.push({ key: audioId(audio), artist: audio.artist || '', title: audio.title || '' });
        return false;
      });
      summary.deleted = (summary.deleted || 0) + local.deleted.length;
    }
    const unique = local.records.filter((audio) => !aliasOf.has(audioId(audio)));
    // У главного имени «Исполнитель - Название.mp3» должен быть ровно один
    // хозяин на весь прогон. Причина: это имя могут носить РАЗНЫЕ записи ВК
    // (разные версии песни — Dramamine 135 с и 206 с, Moonlight 135 и 147) и
    // лежать в разных подборках. Если каждая подборка тянет имя себе, файлы
    // меняются местами и уезжают в «Восстановленные» каждую ночь.
    //
    // Хозяин — запись, чья длина совпадает с файлом, уже лежащим под именем:
    // тогда после первого прогона выбор закрепляется. Если не совпала ничья,
    // хозяином становится запись с наименьшим id (повторяемо, неслучайно).
    // Первая подборка в списке при этом не важнее последней.
    const nameOwners = (this.#nameOwners ||= new Map());
    const byExpected = new Map();
    for (const audio of unique) {
      const name = safeFileName(audio.artist || '', audio.title || '').toLocaleLowerCase();
      if (!byExpected.has(name)) byExpected.set(name, []);
      byExpected.get(name).push(audio);
    }
    for (const [name, candidates] of byExpected) {
      if (nameOwners.has(name)) continue;
      const current = byName.get(name);
      const currentDuration = current ? await durationOf(current) : 0;
      const owner = (currentDuration > 0
        ? candidates.find((audio) => sameSong(audio, currentDuration))
        : null)
        || candidates.reduce((best, audio) => (
          String(audioId(audio)) < String(audioId(best)) ? audio : best
        ));
      nameOwners.set(name, audioId(owner));
    }
    for (const audio of unique) {
      throwIfCancelled(this.signal);
      const key = audioId(audio);
      const artist = audio.artist || '';
      const title = audio.title || '';
      const expected = safeFileName(artist, title);
      const expectedKey = expected.toLocaleLowerCase();
      const saved = remembered[key];
      const claimedByAnother = nameOwners.get(expectedKey) !== key;
      // Проверяем не только «файл с таким именем существует», но и «в нём
      // лежит именно эта запись». Раньше имя побеждало длительность, и подмена
      // файла оставалась незамеченной.
      const names = [saved, expected, byKey.get(trackKey(artist, title))]
        .filter((name) => name && byName.has(name.toLocaleLowerCase()))
        .map((name) => byName.get(name.toLocaleLowerCase()));
      const match = await pickMatchingFile(audio, names);
      // Копия « (2)» с верной длиной. Она — доказательство: только тогда
      // можно трогать файлы. ВК врёт про длительность на секунды и десятки
      // секунд, поэтому «не совпало» само по себе ничего не доказывает.
      const twin = await findNumberedTwin(audio);
      // Настоящая длина файла, который сейчас лежит под главным именем.
      const fileUnderName = match.stale ? await durationOf(match.stale) : 0;
      if (match.file) {
        local.present.push({ key, artist, title, file: match.file, audio });
        if (!hasKnownDuration(audio)) {
          const measured = await durationOf(match.file);
          if (measured > 0) durations[key] = measured;
        }
        continue;
      }
      // Трек уже лежит в другой папке библиотеки (человек скопировал музыку
      // заранее). Считаем его скачанным: файл на месте, качать нечего.
      // Проверяем длительность, если она известна: под тем же именем могла
      // лежать другая версия песни.
      const elsewherePath = elsewhereByKey.get(trackKey(artist, title));
      if (elsewherePath) {
        const fileDuration = Number(await this.probeDuration(elsewherePath)) || 0;
        const known = Number(durations[key]) > 0 ? Number(durations[key]) : Number(audio.duration) || 0;
        const fits = !fileDuration || !known || Math.abs(known - fileDuration) <= Math.max(5, known * 0.1);
        if (fits) {
          const name = path.basename(elsewherePath);
          local.present.push({ key, artist, title, file: name, audio, elsewhere: elsewherePath });
          if (fileDuration > 0) durations[key] = fileDuration;
          continue;
        }
      }
      if (twin && !claimedByAnother) {
        // Копия совпадает с длиной ВК, а файл под именем — нет. Значит имя
        // держит чужая запись, а настоящая лежит в копии: меняем местами.
        local.swaps.push({ key, audio, stale: match.stale, twin });
        local.present.push({ key, artist, title, file: twin, audio });
        const measured = await durationOf(twin);
        if (measured > 0) durations[key] = measured;
        continue;
      }
      if (match.stale) {
        // Копии нет, длина под именем с ВК не сошлась. Если у записи уже есть
        // проверенная длина и она другая — это правда другая версия песни
        // (например, 147 с против 135 с). Такое имя не отбираем: у него есть
        // хозяин, а эта версия просто живёт под своим именем файла.
        const reference = Number(audio.duration) || 0;
        const huge = reference > 0 && Math.abs(reference - fileUnderName) > Math.max(20, reference * 0.2);
        if (claimedByAnother || (hasKnownDuration(audio) && !sameSong(audio, fileUnderName))) {
          // Своей записи на диске нет — но чужой файл не трогаем.
          local.missing.push({ key, artist, title, expected, audio, stale: null });
          continue;
        }
        if (huge) {
          local.missing.push({ key, artist, title, expected, audio, stale: match.stale });
          continue;
        }
        local.present.push({ key, artist, title, file: match.stale, audio });
        if (fileUnderName > 0) durations[key] = fileUnderName;
        continue;
      }
      local.missing.push({ key, artist, title, expected, audio, stale: null });
    }
    // Все записи, включая дубли: иначе запись-дубль попадёт в «удалённые» и
    // синхронизация снесёт файл, которым пользуется её же близнец.
    //
    // Удаляем только по полному списку. Если ВК отдал его наполовину (сеть,
    // лимит страниц), «записи нет в текущем списке» не значит «её удалили»:
    // иначе один неудачный запрос сносит сотни живых файлов.
    const currentKeys = new Set(local.records.map(audioId));
    local.complete = records.complete !== false;
    const candidates = (local.complete ? managed : [])
      .filter((key) => !currentKeys.has(key))
      .map((key) => ({ key, file: remembered[key] }))
      .filter((item) => item.file && byName.has(item.file.toLocaleLowerCase()));
    // Массовое «исчезновение» — почти всегда сбой ответа, а не чистка плейлиста.
    // Сразу удаляем только то, что похоже на ручную правку. Если под нож идёт
    // больше десятой части подборки (и хотя бы пять файлов), первый прогон
    // только запоминает список, а удаляет второй — если ВК повторит тот же ответ.
    const tooMany = candidates.length > 5 && candidates.length > managed.length / 10;
    const fingerprint = candidates.map((item) => item.key).sort().join(',');
    const agreed = pending && pending.keys === fingerprint;
    local.removed = tooMany && !agreed ? [] : candidates;
    if (pending) {
      if (tooMany && !agreed) pending.keys = fingerprint;
      else pending.keys = '';
    }
    if (tooMany && !agreed) {
      local.withheld = candidates.length;
      summary.withheld = (summary.withheld || 0) + candidates.length;
      this.emit({ type: 'removal-held', playlist: label || null, count: candidates.length });
    }

    summary.total += unique.length;
    summary.present += local.present.length;
    summary.missing += local.missing.length;

    // Нужное имя занято другой записью, а настоящая лежит в копии « (2)».
    // Меняем имена местами — иначе плеер будет играть чужой трек под именем ВК.
    // Если же имя свободно, просто переносим копию на каноническое имя.
    // Ни один файл не теряется: занятое имя получает старая запись.
    const placedFile = new Map();
    if (downloadFiles && local.swaps.length) {
      for (const swap of local.swaps) {
        const expected = safeFileName(swap.audio.artist || '', swap.audio.title || '');
        const expectedTaken = byName.has(expected.toLocaleLowerCase());
        const twinPath = path.join(directory, swap.twin);
        const expectedPath = path.join(directory, expected);
        try {
          if (expectedTaken && swap.twin.toLocaleLowerCase() !== expected.toLocaleLowerCase()) {
            const temp = path.join(directory, `.swap-${process.pid}-${swap.key}.mp3`);
            await fs.rename(twinPath, temp);
            await fs.rename(expectedPath, twinPath);
            await fs.rename(temp, expectedPath);
          } else if (!expectedTaken) {
            await fs.rename(twinPath, expectedPath);
          }
          placedFile.set(swap.key, expected);
          summary.swapped = (summary.swapped || 0) + 1;
          this.emit({ type: 'swap', artist: swap.audio.artist || '', title: swap.audio.title || '', playlist: label || null });
        } catch (error) {
          summary.failed.push({
            artist: swap.audio.artist || '',
            title: swap.audio.title || '',
            reason: `Не удалось поменять файлы местами: ${error?.message || error}`,
            playlist: label || null,
          });
        }
      }
      // Имя трека на диске изменилось — память синка должна знать новое.
      for (const item of local.present) {
        const renamed = placedFile.get(item.key);
        if (renamed) item.file = renamed;
      }
    }

    // Папки подборки может ещё не быть: она появляется вместе с первым файлом.
    if (downloadFiles && local.missing.some((item) => item.audio.url)) {
      await fs.mkdir(directory, { recursive: true });
    }

    const usedNames = new Set(byName.keys());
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
    // Файл, который встал на место другой записи, не выбрасываем, а уносим в
    // «Восстановленные»: имя трека теперь носит правильная запись, а старая
    // остаётся на диске (её всё ещё можно послушать).
    const backupDir = path.join(this.libraryRoot, 'Восстановленные', `Заменённые ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
    const parkStale = async (staleName) => {
      if (!staleName) return;
      const from = path.join(directory, staleName);
      try {
        await fs.mkdir(backupDir, { recursive: true });
        await fs.rename(from, path.join(backupDir, staleName));
        summary.parkedStale = (summary.parkedStale || 0) + 1;
      } catch { /* файл мог исчезнуть — не страшно */ }
    };
    if (downloadFiles) {
      const withoutUrl = new Set(local.missing.filter((item) => !item.audio.url).map((item) => item.key));
      for (let index = 0; index < local.missing.length; index += 1) {
        throwIfCancelled(this.signal);
        const item = local.missing[index];
        this.emit({
          type: 'progress',
          index: index + 1,
          total: local.missing.length,
          artist: item.artist,
          title: item.title,
          playlist: label || null,
          noUrl: withoutUrl.has(item.key),
        });
        // Архивные записи («Аудиозаписи») бывают без прямой ссылки.
        if (!item.audio.url) {
          skippedNoUrl += 1;
          continue;
        }
        try {
          // Имя занято другой записью: освобождаем его, унося старый файл в
          // «Восстановленные». Перезапись «на месте» потеряла бы прежний трек.
          if (item.stale) {
            await parkStale(item.stale);
            usedNames.delete(item.stale.toLocaleLowerCase());
          }
          const name = pickName(item.expected);
          const target = path.join(directory, name);
          // Пауза между файлами: качать сотни треков без остановки — верный
          // способ попасть под антифрод ВК. В тестах (локальный сервер) пауза
          // не нужна.
          if (this.apiBase === API_URL || this.androidDeviceId) await sleep(220 + Math.floor(Math.random() * 280));
          await this.download(item.audio.url, target);
          // Уже есть в библиотеке (чаще всего — в «Моей музыке») — оставляем
          // путь, но байты не дублируем.
          await this.reuseExisting(target).catch(() => false);
          // Новый файл должен попасть в индекс размеров: следующий плейлист с
          // этим же треком найдёт его и не скачает вторую полную копию.
          try {
            const stat = await fs.stat(target);
            const bucket = (this.sizeIndex ||= new Map()).get(stat.size);
            if (bucket) bucket.push(target);
            else this.sizeIndex.set(stat.size, [target]);
          } catch { /* индекс обновится в следующий раз */ }
          remembered[item.key] = name;
          if (!managed.includes(item.key)) managed.push(item.key);
          // Запоминаем настоящую длину файла: следующий прогон будет сверяться
          // с ней, а не с неточной duration из ВК.
          try {
            const measured = Number(await this.probeDuration(target)) || 0;
            if (measured > 0) durations[item.key] = measured;
          } catch { /* не смогли измерить — сверимся по ВК */ }
          summary.downloaded += 1;
          downloaded.push({ ...item, file: name });
          await this.persist();
        } catch (error) {
          // Остановка — не ошибка файла: выходим из цикла сразу, уже
          // скачанное остаётся на диске и в памяти.
          if (error?.cancelled || this.signal?.aborted) throw error?.cancelled ? error : new SyncCancelledError();
          summary.failed.push({ artist: item.artist, title: item.title, reason: error.message, playlist: label || null });
          this.emit({ type: 'failed', artist: item.artist, title: item.title, reason: error.message, playlist: label || null });
        }
      }
    }
    summary.noUrl += skippedNoUrl;

    // Уже лежащие на диске треки запоминаем, но НЕ помечаем «своими»:
    // если их уберут из ВК, файлы пользователя останутся на месте.
    for (const item of local.present) {
      // Перестановка имён уже поменяла файл, под которым живёт трек.
      if (placedFile.has(item.key)) remembered[item.key] = placedFile.get(item.key);
      else if (!remembered[item.key]) remembered[item.key] = item.file;
    }
    // Запись-дубль запоминает тот же файл, что и её близнец: иначе на следующем
    // прогоне она снова покажется отсутствующей и sync опять скачает « (2)».
    for (const [alias, first] of aliasOf) {
      if (remembered[first]) remembered[alias] = remembered[first];
    }
    await this.persist();

    // Удалённые в ВК убираем только если файл скачал сам плеер. Файл, на
    // который ссылается другая живая запись (дубль), не трогаем никогда.
    //
    // В общей папке удалять нельзя: тот же файл может быть нужен «Моей музыке»
    // или другой подборке. Такие записи просто забываются в памяти.
    if (downloadFiles && local.removed.length) {
      const aliveFiles = new Set(Object.entries(remembered)
        .filter(([key]) => currentKeys.has(key))
        .map(([, file]) => String(file || '').toLocaleLowerCase()));
      const removedDir = deletedBackupDir(this.libraryRoot, new Date(), 'Убрано из ВК');
      for (const item of local.removed) {
        if (shared || aliveFiles.has(String(item.file || '').toLocaleLowerCase())) {
          // Запись убрали, но файл общий или нужен близнецу: забываем только ключ.
          const managedIndex = managed.indexOf(item.key);
          if (managedIndex >= 0) managed.splice(managedIndex, 1);
          delete remembered[item.key];
          continue;
        }
        // Файл НЕ стираем: уносим в «Восстановленные/Убрано из ВК <дата>».
        // Раньше здесь был unlink, и всё, что человек убрал из «Моей музыки» ВК,
        // исчезало с диска без следа. Теперь файл можно вернуть обратно.
        const target = path.join(directory, item.file);
        try {
          const destination = path.join(removedDir, path.relative(this.libraryRoot, target));
          await fs.mkdir(path.dirname(destination), { recursive: true });
          try {
            await fs.rename(target, destination);
          } catch {
            await fs.copyFile(target, destination);
            await fs.unlink(target);
          }
          summary.removed += 1;
          summary.parkedRemoved = (summary.parkedRemoved || 0) + 1;
          const managedIndex = managed.indexOf(item.key);
          if (managedIndex >= 0) managed.splice(managedIndex, 1);
          delete remembered[item.key];
        } catch { /* файла уже нет — не страшно */ }
      }
      await this.persist();
    }

    // Самопроверка: каждая запись ВК должна найтись на диске. Память о прошлых
    // прогонах могла устареть — файл переименовали или перенесли.
    if (VERIFY_FILES && downloadFiles) {
      for (const item of await this.#verifyIn(directory, local.records, remembered)) {
        summary.unverified.push(label ? { ...item, playlist: label } : item);
      }
    }

    return { plan: local, downloaded };
  }

  async #run(token, { downloadFiles = true, coverLimit = 24, ownerId = null, playlists = true, excludePlaylists = [] } = {}) {
    const state = await this.loadState();
    this.emit({ type: 'start' });
    throwIfCancelled(this.signal);
    const records = await this.listAudio(token);
    throwIfCancelled(this.signal);
    // Песни, удалённые человеком: их не качаем. Запрет действует, пока файла
    // с тем же ключом нет на диске: вернули файл из «Восстановленных» —
    // песня снова обычная и встаёт на своё место в порядке ВК.
    const deletions = await loadDeletions(this.userDataDir).catch(() => ({ keys: {} }));
    let deletedKeys = null;
    if (Object.keys(deletions.keys || {}).length) {
      const onDisk = new Set();
      // Не только «Моя музыка»: человек мог положить вернувшийся файл в корень
      // выбранной папки или в свою подпапку.
      for (const name of (await this.#libraryFiles()).keys()) {
        const parsed = splitFileName(name);
        const key = keyOf(parsed.artist, parsed.title);
        if (key) onDisk.add(key);
      }
      deletedKeys = activeKeys(deletions, onDisk);
    }
    const summary = {
      total: 0,
      present: 0,
      missing: 0,
      downloaded: 0,
      covers: 0,
      removed: 0,
      // Записи, пропущенные потому, что их удалил человек.
      deleted: 0,
      // Файлы, чьё имя держала другая запись: настоящая встала на своё место.
      swapped: 0,
      // Старые файлы, унесённые в «Восстановленные» вместо перезаписи.
      parkedStale: 0,
      // Файлы, убранные из ВК: не стёрты, а унесены в «Убрано из ВК».
      parkedRemoved: 0,
      failed: [],
      unverified: [],
      noUrl: 0,
      playlists: [],
      skippedPlaylists: [],
      lastSyncAt: new Date().toISOString(),
    };
    const excluded = new Set(Array.isArray(excludePlaylists) ? excludePlaylists.map(String) : []);

    try {
    const myMusic = await this.#syncFolder({
      records,
      directory: this.targetDir,
      remembered: state.files,
      managed: state.managed,
      durations: state.durations,
      pending: { get keys() { return state.pending.files; }, set keys(v) { state.pending.files = v; } },
      downloadFiles,
      coverLimit,
      label: null,
      summary,
      deletedKeys,
    });
    this.emit({ type: 'plan', ...summary });

    // Порядок «как в ВК»: на первом месте реально существующий файл, если он есть.
    // Дубль-запись находит файл своего близнеца по той же паре «песня + длительность»,
    // иначе такая запись выпадала бы из порядка и трек уезжал в конец списка.
    //
    // Неполный список порядок не переписывает: иначе один сбой сети оставил бы
    // в настройках обрезанный порядок, и «Моя музыка» потеряла бы треки.
    if (myMusic.plan.complete) {
      const orderByUnit = new Map();
      const rememberOrder = (audio, file) => {
        const unit = `${trackKey(audio.artist || '', audio.title || '')}\u0000${audio.duration ?? ''}`;
        if (!orderByUnit.has(unit)) orderByUnit.set(unit, file);
      };
      for (const item of myMusic.plan.present) rememberOrder(item.audio, item.file);
      for (const item of myMusic.downloaded) rememberOrder(item.audio, item.file);
      state.order = myMusic.plan.records.map((audio) => {
        const unit = `${trackKey(audio.artist || '', audio.title || '')}\u0000${audio.duration ?? ''}`;
        return orderByUnit.get(unit) || null;
      });
    }

    // Обложки: свежие записи важнее всего, их и обрабатываем первыми.
    // Уже закэшированные и те, где поиск однажды не дал результата, не трогаем —
    // лимит тратится только на новые.
    if (this.coverCache) {
      const candidates = [];
      for (const audio of myMusic.plan.records) {
        const key = audioId(audio);
        const item = myMusic.plan.present.find((entry) => entry.key === key) || myMusic.downloaded.find((entry) => entry.key === key);
        if (!item) continue;
        const artist = stripJunk(item.artist) || 'Неизвестный исполнитель';
        const title = cleanTitle(stripJunk(item.title), artist) || 'Без названия';
        if (await this.coverCache.has(artist, title)) continue;
        candidates.push({ audio, artist, title });
        if (candidates.length >= coverLimit) break;
      }
      if (candidates.length) summary.covers = await this.syncCovers(candidates, coverLimit);
    }

    // Подборки ВК. Файлы качаются в ту же «Мою музыку», а состав подборки
    // записывается в базу против её названия. Отдельных папок больше нет:
    // один трек — один файл, сколько бы подборок его ни содержали.
    if (playlists && ownerId) {
      throwIfCancelled(this.signal);
      let list = [];
      try {
        list = await this.listPlaylists(token, ownerId);
      } catch (error) {
        if (error?.cancelled || this.signal?.aborted) throw error;
        summary.playlistError = error?.message || String(error);
      }
      for (const playlist of list) {
        throwIfCancelled(this.signal);
        const info = this.playlistInfo(playlist, list, ownerId);
        // Подборки, которые человек снял галочкой, не трогаем вовсе: не качаем
        // и не обновляем их состав — всё, что уже было в плеере, остаётся.
        // Старые записи могли сохранить только id подборки — понимаем и его.
        if (excluded.has(info.key) || excluded.has(String(playlist.id))) {
          summary.skippedPlaylists.push({ key: info.key, title: info.title });
          continue;
        }
        const folder = info.folder;
        const meta = { owner: info.owner, cover: info.cover, mine: info.mine };
        // directory — общая папка музыки; folder остаётся ключом памяти, чтобы
        // прошлые прогоны не пришлось сбрасывать.
        const directory = this.targetDir;
        const memory = state.playlists[folder] && typeof state.playlists[folder] === 'object'
          ? state.playlists[folder]
          : { files: {}, managed: [] };
        state.playlists[folder] = memory;
        if (!memory.files) memory.files = {};
        if (!Array.isArray(memory.managed)) memory.managed = [];
        let items = [];
        try {
          items = await this.listPlaylistAudio(token, playlist);
        } catch (error) {
          summary.playlists.push({
            title: playlist.title, folder, total: playlist.count || 0, present: 0,
            missing: 0, downloaded: 0, failed: 1, noUrl: 0, error: error?.message || String(error),
          });
          summary.failed.push({ artist: '', title: playlist.title, reason: error?.message || String(error), playlist: folder });
          continue;
        }
        const before = { total: summary.total, present: summary.present, missing: summary.missing, downloaded: summary.downloaded, noUrl: summary.noUrl, removed: summary.removed, failed: summary.failed.length };
        this.emit({ type: 'playlist-start', playlist: playlist.title, folder, total: items.length });
        const pendingKeys = { get keys() { return state.pending.playlists[folder] || ''; }, set keys(v) { state.pending.playlists[folder] = v; } };
        let synced = null;
        try {
          throwIfCancelled(this.signal);
          synced = await this.#syncFolder({
            records: items,
            directory,
            remembered: memory.files,
            managed: memory.managed,
            // Длительности общие на всю библиотеку: трек один и тот же файл.
            durations: state.durations,
            pending: pendingKeys,
            downloadFiles,
            coverLimit,
            label: folder,
            summary,
            shared: true,
            deletedKeys,
          });
        } catch (error) {
          if (error?.cancelled || this.signal?.aborted) throw error;
          summary.failed.push({ artist: '', title: playlist.title, reason: error?.message || String(error), playlist: folder });
        }
        throwIfCancelled(this.signal);
        // Состав подборки в базу: ключи считаются из самих записей ВК, поэтому
        // не зависят от того, скачался файл или нет.
        const keys = [...new Set(items.map((item) => keyOf(item.artist, item.title)).filter(Boolean))];
        // Автор и обложка едут в summary вместе с составом: main-процесс
        // положит их в базу подборок, откуда их берёт интерфейс.
        summary.playlists.push({
          title: playlist.title,
          folder,
          // id подборки ВК: база хранит его, чтобы переименование в ВК не
          // создавало вторую плитку рядом со старой.
          vkId: Number.isFinite(Number(playlist.id)) ? Number(playlist.id) : null,
          // Полный ключ «владелец_подборка» — по нему подборка узнаётся в
          // списке синхронизации, даже если её убрали из плеера.
          vkKey: info.key,
          owner: meta.owner,
          cover: meta.cover,
          mine: meta.mine,
          total: summary.total - before.total,
          present: summary.present - before.present,
          missing: summary.missing - before.missing,
          downloaded: summary.downloaded - before.downloaded,
          removed: summary.removed - before.removed,
          noUrl: summary.noUrl - before.noUrl,
          failed: summary.failed.length - before.failed,
          keys,
          complete: Boolean(synced) && items.length > 0 && items.complete !== false
            && summary.failed.length === before.failed,
        });
        this.emit({ type: 'playlist-done', playlist: playlist.title, folder, ...summary.playlists[summary.playlists.length - 1] });
      }
    }
    state.lastSyncAt = summary.lastSyncAt;
    state.lastError = summary.failed.length
      ? `Не скачалось: ${summary.failed.length}`
      : null;
    await this.persist();
    await this.writeOrder(state.order);

    this.emit({ type: 'done', ...summary });
    return summary;
    } catch (error) {
      if (!error?.cancelled) throw error;
      // Остановка по кнопке: не теряем уже скачанное — память и порядок
      // сохраняем, интерфейсу говорим «остановлено».
      summary.cancelled = true;
      state.lastSyncAt = summary.lastSyncAt;
      state.lastError = summary.failed.length
        ? `Не скачалось: ${summary.failed.length}`
        : null;
      await this.persist();
      await this.writeOrder(state.order);
      this.emit({ type: 'cancelled', ...summary });
      return summary;
    }
  }

  // Сверка «список ВК против диска»: смотрим только реально существующие имена.
  // Возвращает записи, которых на диске нет.
  //
  // remembered — то же, что в plan(): имя, под которым эта запись уже лежит.
  // Без него подмена файла (запись ВК называется иначе, чем файл на диске)
  // считается пропажей, и синхронизация каждый раз обещает скачать её заново,
  // хотя план её уже нашёл.
  async #verifyIn(directory, records, remembered = {}) {
    const names = await this.listDirectoryIn(directory);
    const byName = new Set(names.map((name) => name.toLocaleLowerCase()));
    const byKey = new Set();
    const addKey = (name) => {
      const parsed = splitFileName(name);
      const key = trackKey(parsed.artist, parsed.title);
      if (key !== '\u0000') byKey.add(key);
    };
    for (const name of names) addKey(name);
    // Файлы из других папок библиотеки — тоже доказательство, что трек на месте.
    for (const lower of (await this.#libraryFiles()).keys()) {
      byName.add(lower);
      addKey(lower);
    }
    const unverified = [];
    // Дубли одной песни (одинаковые исполнитель, название и длительность) —
    // это одна запись на диске, поэтому и проверяем её один раз.
    const seenUnits = new Set();
    for (const audio of records) {
      const artist = audio.artist || '';
      const title = audio.title || '';
      const expected = safeFileName(artist, title);
      const saved = remembered[audioId(audio)];
      const unit = `${trackKey(artist, title)}\u0000${audio.duration ?? ''}`;
      if (seenUnits.has(unit)) continue;
      seenUnits.add(unit);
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
  keyOf,
  callApi,
  safeFileName,
  sortByDate,
  trackKey,
  splitFileName,
  VK_ERRORS,
};
