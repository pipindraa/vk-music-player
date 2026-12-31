'use strict';

// VK Микс — персональный поток новых треков, как в VK X и официальном
// приложении ВК. VK X закрыт, но работает через тот же официальный
// Android-протокол, что и вход из 0.9.37: api.vk.ru/method/, v=8.154,
// device_id и токен приложения (client_id 2274003).
//
// Методы ВК:
//   audio.getStreamMixSettings { mix_id }              -> { settings: { title, ... } } | []
//   audio.getStreamMixAudios   { mix_id, append, count } -> [Audio]
//   audio.getById              { audios: "owner_id_audio_id" } -> [Audio]
//
// mix_id: `common` — общий микс, `my_music` — по своей музыке, либо id из
// каталожного пакета audio_stream_mixes. `append` — номер порции потока:
// порции бесконечные, пока ВК их отдаёт.
//
// Проверено на живом ВК: общий микс приходит очень мелкими порциями по 2–3
// трека, сколько бы ни просили в count, а append 2 и дальше отвечает
// «internal error». Зато каждый повторный вызов (append 0 или 1) отдаёт новую
// порцию свежих треков. Поэтому плеер сам собирает горсть из нескольких
// порций подряд (см. loadMix в renderer.js).
//
// Ссылки на треки в ответе временные, а поле url часто указывает на HLS
// (.m3u8), который Chromium не играет. Поэтому берём прямой mp3/aac из
// audio_streams, скачиваем трек в кэш (userData/mix-cache) и уже оттуда
// играем как обычный файл: так работают перемотка и выравнивание громкости.
// Понравившийся трек можно сохранить в «Мою музыку» — файл ляжет в
// библиотеку рядом с остальными.

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { androidApiCall, ANDROID_HEADERS } = require('./vk-android');
const { stripJunk, cleanTitle, songKey } = require('./clean-names');
const { parseFilename } = require('./music-library');
const { safeFileName } = require('./vk-sync');
const { addMyMusicKeys } = require('./my-music');

const MIX_ID = 'common';
const MIX_COUNT = 20;
const MIX_MAX_COUNT = 50;
const MY_MUSIC_DIR = 'Моя музыка';
const CACHE_DIR = 'mix-cache';
// Сколько скачанных треков микс хранит в кэше. Остальные удаляются при
// следующей загрузке: прослушанное «в фоне» не должно занимать гигабайты.
const CACHE_KEEP = 60;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MIN_AUDIO_BYTES = 20000;

const isHttp = (value) => /^https?:\/\//i.test(String(value || ''));

// HLS (.m3u8) Chromium сам не проигрывает, а mp3/aac из audio_streams — обычные
// файлы, которые можно и играть, и скачивать.
function looksLikeHls(url) {
  return /\.m3u8(\?|$)/i.test(String(url || ''));
}

function streamUrlOf(audio) {
  const streams = Array.isArray(audio?.audio_streams) ? audio.audio_streams : [];
  for (const type of ['mp3', 'aac', 'aac_low']) {
    for (const entry of streams) {
      if (!entry || entry.type !== type) continue;
      for (const value of [entry.url, entry.fallback_url]) {
        if (isHttp(value) && !looksLikeHls(value)) return String(value);
      }
    }
  }
  const direct = audio?.url;
  if (isHttp(direct) && !looksLikeHls(direct)) return String(direct);
  return '';
}

// Обложка записи: у каталога это album.thumb, у audio.* бывает просто thumb.
function coverThumbOf(audio) {
  const thumbs = [audio?.album?.thumb, audio?.thumb, audio?.album_thumb].filter(Boolean);
  for (const thumb of thumbs) {
    for (const key of ['photo_270', 'photo_300', 'photo_600', 'photo_1200', 'photo_200', 'photo_100']) {
      const value = thumb?.[key];
      if (isHttp(value)) return String(value);
    }
  }
  return '';
}

// Запись ВК -> трек для экрана «Микс». Ключ считается из «сырых» artist/title,
// как у сканера библиотеки, чтобы сохранённый файл нашёлся по тому же ключу.
function normalizeMixAudio(audio) {
  if (!audio || typeof audio !== 'object') return null;
  const ownerId = Number(audio.owner_id);
  const audioId = Number(audio.id);
  if (!Number.isFinite(ownerId) || !Number.isFinite(audioId)) return null;
  const rawArtist = String(audio.artist || audio.performer || '').trim();
  const rawTitle = String(audio.title || '').trim();
  if (!rawTitle) return null;
  const artist = stripJunk(rawArtist) || 'Неизвестный исполнитель';
  const title = cleanTitle(stripJunk(rawTitle), artist) || stripJunk(rawTitle) || rawTitle;
  return {
    id: `mix:${ownerId}_${audioId}`,
    mix: true,
    ownerId,
    audioId,
    accessKey: String(audio.access_key || ''),
    artist,
    title,
    duration: Number(audio.duration) || 0,
    cover: coverThumbOf(audio),
    streamUrl: streamUrlOf(audio),
    key: songKey(rawArtist, rawTitle),
  };
}

function normalizeMixAudios(response) {
  const list = Array.isArray(response)
    ? response
    : Array.isArray(response?.items)
      ? response.items
      : Array.isArray(response?.audios)
        ? response.audios
        : [];
  return list.map(normalizeMixAudio).filter(Boolean);
}

// Заголовок микса из getStreamMixSettings. ВК отдаёт либо { settings: {...} },
// либо пустой массив — это не поломка, а «без настроек».
// ВК иногда отдаёт вместо названия микса подпись служебной кнопки настройки
// («Настроить VK Микс») — показывать её как заголовок странно, считаем, что
// названия нет.
const SERVICE_MIX_TITLES = new Set(['настроить vk микс', 'configure vk mix']);

function mixTitleOf(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return '';
  const settings = response.settings && typeof response.settings === 'object' && !Array.isArray(response.settings)
    ? response.settings
    : response;
  const title = String(settings?.title || '').trim();
  return SERVICE_MIX_TITLES.has(title.toLocaleLowerCase()) ? '' : title;
}

// Трек из renderer обратно в главный процесс: только числа и строки, никаких
// путей на диске — renderer не должен уметь указать, куда писать файл.
function normalizeMixPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const ownerId = Number(payload.ownerId);
  const audioId = Number(payload.audioId);
  if (!Number.isFinite(ownerId) || !Number.isFinite(audioId)) return null;
  const artist = String(payload.artist || '').trim() || 'Неизвестный исполнитель';
  const title = String(payload.title || '').trim();
  if (!title) return null;
  const url = String(payload.streamUrl || payload.url || '');
  return {
    ownerId,
    audioId,
    accessKey: String(payload.accessKey || ''),
    artist,
    title,
    // В renderer url уже может быть локальным кэшем (file://) — его не берём.
    url: isHttp(url) && !looksLikeHls(url) ? url : '',
    cover: String(payload.cover || ''),
  };
}

class VkMix {
  constructor({ token = '', deviceId = '', libraryRoot = '', userDataDir = '', fetchImpl = null, fileFetch = null, apiCall = null } = {}) {
    this.token = token;
    this.deviceId = deviceId;
    this.libraryRoot = libraryRoot || '';
    this.userDataDir = userDataDir || '';
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
    // Запасной загрузчик файлов (session.fetch Chromium). Обычный fetch из
    // Node качает ссылки VK напрямую, но если конкретный CDN его не пускает —
    // пробуем через сетевой стек Chromium.
    this.fileFetch = typeof fileFetch === 'function' ? fileFetch : null;
    // Подмена вызова API для тестов; в приложении — androidApiCall.
    this.apiCall = typeof apiCall === 'function' ? apiCall : null;
  }

  async call(method, params) {
    if (this.apiCall) return this.apiCall(method, params);
    return androidApiCall(
      method,
      params,
      this.token,
      this.deviceId,
      this.fetchImpl ? { fetchImpl: this.fetchImpl } : {},
    );
  }

  async fetchTitle(mixId = MIX_ID) {
    try {
      return mixTitleOf(await this.call('audio.getStreamMixSettings', { mix_id: mixId }));
    } catch {
      // Заголовок — украшение: пустой ответ или ошибка не должны ломать микс.
      return '';
    }
  }

  // Одна порция потока. append — номер порции (0, 1, 2, ...), nextAppend —
  // что просить в следующий раз. Заголовок — украшение: просим его
  // параллельно с порцией, чтобы не ждать лишние пару секунд до первых треков.
  async fetchPortion({ mixId = MIX_ID, append = 0, count = MIX_COUNT, withTitle = false } = {}) {
    const id = String(mixId || MIX_ID).trim() || MIX_ID;
    const index = Math.max(0, Math.floor(Number(append) || 0));
    const limit = Math.min(MIX_MAX_COUNT, Math.max(1, Math.floor(Number(count) || MIX_COUNT)));
    const [title, response] = await Promise.all([
      withTitle ? this.fetchTitle(id) : '',
      this.call('audio.getStreamMixAudios', { mix_id: id, append: index, count: limit }),
    ]);
    const tracks = normalizeMixAudios(response);
    return { mixId: id, append: index, nextAppend: index + 1, title, tracks };
  }

  // Свежая ссылка на поток, когда старая истекла (audio.getById).
  async refreshUrl(track) {
    const ownerId = Number(track?.ownerId);
    const audioId = Number(track?.audioId);
    if (!Number.isFinite(ownerId) || !Number.isFinite(audioId)) return '';
    const ref = `${ownerId}_${audioId}${track.accessKey ? `_${track.accessKey}` : ''}`;
    const response = await this.call('audio.getById', { audios: ref });
    const list = normalizeMixAudios(response);
    const hit = list.find((item) => item.ownerId === ownerId && item.audioId === audioId) || list[0];
    return hit?.streamUrl || '';
  }

  async #fetchOnce(url, target, fetchImpl) {
    const headers = { ...ANDROID_HEADERS, referer: 'https://vk.com/', origin: 'https://vk.com' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, { headers, signal: controller.signal });
      if (!response.ok) throw new Error(`ВК ответил ${response.status} на ссылку трека.`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length < MIN_AUDIO_BYTES) throw new Error('ВК отдал слишком маленький файл — ссылка устарела.');
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.part`;
      await fs.writeFile(tmp, buffer);
      try {
        await fs.rename(tmp, target);
      } catch {
        await fs.copyFile(tmp, target);
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
      return buffer.length;
    } finally {
      clearTimeout(timer);
    }
  }

  // Скачивание файла. Обычный fetch из Node не зависит от CORS и качает ссылки
  // VK напрямую; если CDN его не пустил (редко), повторяем через Chromium.
  async fetchToFile(url, target) {
    const fetchers = [this.fetchImpl || fetch];
    if (this.fileFetch && this.fileFetch !== this.fetchImpl) fetchers.push(this.fileFetch);
    let lastError = null;
    for (const fetchImpl of fetchers) {
      try {
        return await this.#fetchOnce(url, target, fetchImpl);
      } catch (error) {
        lastError = error;
        if (error?.name === 'AbortError') break;
      }
    }
    if (lastError?.name === 'AbortError') throw new Error('ВК не ответил вовремя — попробуйте ещё раз.');
    throw lastError || new Error('Не удалось скачать трек из ВК.');
  }

  // Скачать трек: сначала по ссылке из порции; если она истекла или ВК не дал
  // прямой поток — один-два раза обновляем через audio.getById.
  async downloadWithFallback(track, target) {
    let url = isHttp(track?.url) && !looksLikeHls(track.url) ? String(track.url) : '';
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!url) {
        try {
          url = await this.refreshUrl(track);
        } catch (error) {
          lastError = lastError || error;
          url = '';
        }
      }
      if (!url) break;
      try {
        return await this.fetchToFile(url, target);
      } catch (error) {
        lastError = error;
        url = '';
      }
    }
    throw lastError || new Error('ВК не отдал ссылку на этот трек — попробуйте позже.');
  }

  async #pruneCache(dir, keepName) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^mix-\d+_\d+\.mp3$/.test(entry.name)) continue;
      try {
        const stat = await fs.stat(path.join(dir, entry.name));
        files.push({ name: entry.name, mtimeMs: stat.mtimeMs });
      } catch { /* файл исчез — не мешает */ }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = new Set([keepName, ...files.slice(0, CACHE_KEEP).map((file) => file.name)]);
    for (const file of files) {
      if (keep.has(file.name)) continue;
      // Файл может сейчас играть: Windows не даст его удалить — тихо пропускаем.
      await fs.rm(path.join(dir, file.name), { force: true }).catch(() => {});
    }
  }

  // Проигрывание: трек кладётся в кэш и отдаётся как file:// — тот же путь,
  // что у локальной музыки (перемотка, громкость, обложки работают как везде).
  async cacheTrack(track) {
    if (!this.userDataDir) throw new Error('Нет папки данных плеера.');
    if (!track || !Number.isFinite(Number(track.ownerId)) || !Number.isFinite(Number(track.audioId))) {
      throw new Error('Некорректный трек.');
    }
    const dir = path.join(this.userDataDir, CACHE_DIR);
    const name = `mix-${Number(track.ownerId)}_${Number(track.audioId)}.mp3`;
    const target = path.join(dir, name);
    let cached = false;
    try {
      const stat = await fs.stat(target);
      cached = stat.size >= MIN_AUDIO_BYTES;
    } catch {
      cached = false;
    }
    if (cached) {
      const now = new Date();
      await fs.utimes(target, now, now).catch(() => {});
    } else {
      await this.downloadWithFallback(track, target);
      await this.#pruneCache(dir, name).catch(() => {});
    }
    return { state: 'ok', url: pathToFileURL(target).href, file: target, cached };
  }

  // Сохранение в библиотеку: файл ложится в «Мою музыку» (туда же, куда качает
  // синхронизация), а его ключ дописывается в my-music.json — трек сразу виден
  // в «Моей музыке». С addToMyMusic: false файл остаётся в библиотеке, но в
  // раздел «Моя музыка» не записывается: так трек из микса кладут только в
  // плейлист.
  async downloadTrack(track, { addToMyMusic = true } = {}) {
    if (!this.libraryRoot) throw new Error('Сначала выберите папку с музыкой.');
    const dir = path.basename(path.resolve(this.libraryRoot)).toLocaleLowerCase() === MY_MUSIC_DIR.toLocaleLowerCase()
      ? this.libraryRoot
      : path.join(this.libraryRoot, MY_MUSIC_DIR);
    const fileName = safeFileName(track.artist, track.title);
    const target = path.join(dir, fileName);
    const parsed = parseFilename(fileName);
    const key = songKey(parsed.artist || '', parsed.title || '');
    let already = false;
    try {
      const stat = await fs.stat(target);
      already = stat.size >= MIN_AUDIO_BYTES;
    } catch {
      already = false;
    }
    if (!already) {
      // Уже качали в кэш для прослушивания — копируем, ВК второй раз не дёргаем.
      let copied = false;
      if (this.userDataDir) {
        const cached = path.join(this.userDataDir, CACHE_DIR, `mix-${Number(track.ownerId)}_${Number(track.audioId)}.mp3`);
        try {
          const stat = await fs.stat(cached);
          if (stat.size >= MIN_AUDIO_BYTES) {
            await fs.mkdir(dir, { recursive: true });
            const tmp = `${target}.part`;
            await fs.copyFile(cached, tmp);
            try { await fs.rename(tmp, target); } catch { await fs.copyFile(tmp, target); await fs.rm(tmp, { force: true }).catch(() => {}); }
            copied = true;
          }
        } catch { copied = false; }
      }
      if (!copied) {
        await fs.mkdir(dir, { recursive: true });
        await this.downloadWithFallback(track, target);
      }
    }
    if (addToMyMusic && this.userDataDir && key && key !== '\u0000') {
      await addMyMusicKeys(this.userDataDir, [key]).catch(() => {});
    }
    return { state: 'ok', key, file: target, fileName, already, artist: track.artist, title: track.title };
  }
}

module.exports = {
  VkMix,
  normalizeMixAudio,
  normalizeMixAudios,
  normalizeMixPayload,
  streamUrlOf,
  coverThumbOf,
  mixTitleOf,
  looksLikeHls,
  MIX_ID,
  MIX_COUNT,
  CACHE_DIR,
};
