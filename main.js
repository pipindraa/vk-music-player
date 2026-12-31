'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell, Menu, protocol, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { autoUpdater } = require('electron-updater');
const { scanLibrary, parseFilename } = require('./music-library');
const { songKey } = require('./clean-names');
const { VkSync, callApi, keyOf } = require('./vk-sync');
const { VkLogin, probeToken } = require('./vk-login');
const { VkAndroidLogin, probeAndroidToken, ANDROID_UA } = require('./vk-android');
const { CoverCache } = require('./covers');
const { LoudnessStore } = require('./loudness-store');
const { PlaylistStore, PlaylistError } = require('./playlists');
const { dedupeLibrary } = require('./dedupe');
const { removeTrackFile } = require('./track-actions');
const { rememberDeletion } = require('./deletions');
const { loadMyMusic, addMyMusicKeys, removeMyMusicKeys } = require('./my-music');
const { VkMix, normalizeMixPayload } = require('./vk-mix');
const { migratePlaylistFolders } = require('./library-migration');

// Путь по умолчанию пуст: библиотека появляется, только когда человек сам
// выбрал папку. Раньше здесь стоял путь компьютера автора — на чужой машине
// плеер при первом запуске показывал несуществующую папку.
const DEFAULT_LIBRARY = '';
// Репозиторий публичный: релизы читаются анонимно, токен не обязателен.
// Токен, если его вставить, просто повышает лимит запросов к GitHub и даёт
// доступ к приватному фиду — на проверку обновлений он больше не влияет.
const RELEASES_URL = 'https://github.com/pipindraa/vk-music-player/releases/latest';
const GITHUB_OWNER = 'pipindraa';
const GITHUB_REPO = 'vk-music-player';
let mainWindow = null;
let coverCache = null;
let loudnessStore = null;
let vkSync = null;
let playlistStore = null;
// null — итог ещё не известен; true/false — применился ли приватный фид.
let updateFeedPrivate = null;
// Синхронизация идёт в фоне: окно может быть закрыто, результат дописываем в settings.
let syncJob = null;
// Кнопка «Остановить»: этим сигналом прерываются запросы и скачивание.
let syncAbort = null;
// Вход ВК: окно VK ID + сессия в отдельной партиции куки.
let vkLogin = null;
// Вход как в официальном Android-приложении (логин + пароль): даёт «родной»
// токен, который ВК не принимает за сторонний клиент.
let vkAndroid = null;
// Инициализация авторизации должна завершиться до первого settings:get.
// Иначе после перезапуска/обновления renderer успевал увидеть «Не подключён»,
// пока vk-android.json ещё читался с диска.
let vkAndroidReady = Promise.resolve();

async function waitVkAndroid() {
  await vkAndroidReady.catch(() => {});
  return vkAndroid;
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:status', payload);
  }
}

function wireAutoUpdater() {
  autoUpdater.on('checking-for-update', () => sendUpdateStatus({ state: 'checking' }));
  autoUpdater.on('update-available', (info) => sendUpdateStatus({ state: 'available', version: info.version }));
  autoUpdater.on('update-not-available', (info) => sendUpdateStatus({ state: 'none', version: info?.version || app.getVersion() }));
  autoUpdater.on('download-progress', (p) => sendUpdateStatus({ state: 'downloading', percent: Math.round(p.percent || 0), transferred: p.transferred, total: p.total }));
  autoUpdater.on('update-downloaded', (info) => sendUpdateStatus({ state: 'downloaded', version: info.version }));
  autoUpdater.on('error', (err) => sendUpdateStatus({ state: 'error', message: err?.message || String(err) }));
}

async function readSettings() {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
    // Старые версии считали в missing и записи без ссылки. Если сохранённые
    // числа совпадают, то все «пропавшие» были недоступными, и настоящих
    // пропаж нет: иначе карточка после разблокировки снова скажет про 19.
    const last = settings?.lastVkSync;
    if (last && Number(last.missing) > 0 && Number(last.missing) === Number(last.noUrl)) {
      last.missing = 0;
    }
    return settings;
  } catch {
    return {};
  }
}

// Токен GitHub для обновлений: только чтение релизов приватного репозитория.
// Хранится отдельно от settings.json и никогда не уходит в рендерер целиком.
async function readGithubToken() {
  try {
    return (await fs.readFile(path.join(app.getPath('userData'), 'github-token.txt'), 'utf8')).trim();
  } catch {
    return '';
  }
}

async function saveGithubToken(token) {
  const file = path.join(app.getPath('userData'), 'github-token.txt');
  const value = String(token || '').trim();
  if (!value) {
    await fs.rm(file, { force: true });
    return '';
  }
  await fs.writeFile(file, value, 'utf8');
  return value;
}

// Фид обновлений. Репозиторий публичный, поэтому токен не нужен вообще —
// обновления проверяются анонимно, как у обычного пользователя. Токен, если
// его когда-нибудь вставят, просто даёт более высокий лимит запросов к GitHub.
async function applyUpdateFeed() {
  const token = await readGithubToken();
  updateFeedPrivate = false;
  if (!token) {
    // Публичный фид: адрес берётся из app-update.yml, который кладёт сборка.
    autoUpdater.setFeedURL({ provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO });
    return true;
  }
  autoUpdater.setFeedURL({
    provider: 'github',
    owner: GITHUB_OWNER,
    repo: GITHUB_REPO,
    private: true,
    token,
  });
  updateFeedPrivate = true;
  return true;
}

async function saveSettings(settings) {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
}

// Токен ВК лежит в файле рядом с настройками, но в settings.json его не кладём:
// settings отдаётся в рендерер целиком.
// Файл — запасной путь для ручной вставки: веб-токен живёт ~15 минут, поэтому
// основной источник — сессия ВК, которую держит vk-login.js.
async function readVkToken() {
  try {
    return (await fs.readFile(path.join(app.getPath('userData'), 'vk-token.txt'), 'utf8')).trim();
  } catch {
    return '';
  }
}

// Токен для запросов: сначала вход через официальное Android-приложение, потом
// живая сессия сайта, потом файл.
//
// Android-вход — основной: ВК выдаёт токен как настоящему приложению и не
// замораживает музыку. Сессия сайта осталась запасной, чтобы после обновления
// старый вход не пропал.
async function resolveVkToken({ force = false } = {}) {
  await waitVkAndroid();
  if (vkAndroid?.hasToken()) {
    const native = await vkAndroid.ensureToken({ force });
    if (native.ok) {
      return {
        token: native.token,
        source: 'android',
        userId: native.userId || null,
        deviceId: native.deviceId || null,
      };
    }
    if (native.blocked) {
      return {
        token: '',
        source: 'android-blocked',
        userId: vkAndroid.state?.userId || null,
        blocked: true,
        restoreUrl: native.restoreUrl || null,
        message: native.message || null,
      };
    }
  }
  if (vkLogin) {
    const live = await vkLogin.ensureToken({ force });
    if (live.ok) return { token: live.token, source: 'session', userId: vkLogin.userId || live.userId || null };
    // Сессия может быть живой, а музыка закрыта блокировкой аккаунта. Это не
    // «нет входа»: важно вернуть причину, иначе плеер предложит войти заново,
    // хотя вход есть и не поможет.
    if (live.blocked) {
      return {
        token: '',
        source: 'session-blocked',
        userId: vkLogin.userId || null,
        blocked: true,
        restoreUrl: live.restoreUrl || null,
        message: live.message || null,
      };
    }
  }
  const fileToken = await readVkToken();
  if (fileToken) return { token: fileToken, source: 'file', userId: vkLogin?.userId || null };
  return { token: '', source: 'none', userId: null };
}

// Файл с токеном мог остаться с прошлой версии — веб-токен живёт 15 минут.
// Чтобы карточка VK не показывала «Подключён» при мёртвом токене, проверяем.
let fileTokenCheck = { token: '', at: 0, ok: false };
async function isFileTokenLive() {
  const token = await readVkToken();
  if (!token) return false;
  if (fileTokenCheck.token === token && Date.now() - fileTokenCheck.at < 60_000) return fileTokenCheck.ok;
  const probe = await probeToken(token, vkLogin?.httpFetch || null);
  fileTokenCheck = { token, at: Date.now(), ok: probe.ok };
  return probe.ok;
}

async function saveVkToken(token) {
  const file = path.join(app.getPath('userData'), 'vk-token.txt');
  const value = String(token || '').trim();
  if (!value) {
    await fs.rm(file, { force: true });
    return '';
  }
  await fs.writeFile(file, value, 'utf8');
  return value;
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 12) return '••••';
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

// Кэш последнего сканирования библиотеки: обложки плейлистов запрашиваются
// пачкой, и каждому запросу незачем заново обходить диск.
let libraryScanCache = { at: 0, path: '', library: null };

// Внутренний релиз VK отдаёт ссылки со сроком жизни, поэтому перед загрузкой
// список читаем заново, а не храним ссылки с прошлого раза.
function normalizeLibraryRoot(root) {
  return root || DEFAULT_LIBRARY;
}

function createSync(libraryRoot) {
  const root = normalizeLibraryRoot(libraryRoot);
  // Если вход выполнен через официальное Android-приложение — запросы идут
  // его протоколом (api.vk.ru, v=8.154, device_id), иначе — веб-сессией.
  const native = vkAndroid?.hasToken() ? vkAndroid : null;
  vkSync = new VkSync({
    libraryRoot: root,
    userDataDir: app.getPath('userData'),
    coverCache,
    // Все запросы к ВК идут через Chromium-сессию входа: тот же TLS/HTTP2-
    // отпечаток и куки, что у окна ВК, а не из Node fetch.
    fetchImpl: native ? null : (vkLogin?.httpFetch || null),
    androidDeviceId: native?.deviceId || null,
    onEvent: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:sync-status', payload);
      }
    },
  });
  return vkSync;
}

// Состав подборки ВК -> ключи треков. Ключи уже посчитаны синхронизацией из
// самих записей ВК, поэтому подборка совпадёт с файлами даже там, где имя
// файла при скачивании отличалось от названия записи.
async function rememberVkPlaylists(summary) {
  if (!Array.isArray(summary?.playlists)) return;
  const settings = await readSettings();
  if (!normalizeLibraryRoot(settings.libraryPath)) return;
  const store = playlistsFor(settings.libraryPath);
  for (const entry of summary.playlists) {
    // Имя в базе — то же, что ключ памяти синхронизации (`folder`). Иначе
    // подборка «Loli in early 20s / Rory in early 20s» заводилась бы второй
    // записью рядом с уже существующей, где «/» заменён на «_».
    const name = entry?.folder || entry?.title;
    if (!name || !Array.isArray(entry.keys)) continue;
    // Кто владелец и какая обложка — приходит с каждой синхронизацией из ВК.
    // vkId — тот же: по нему подборку узнают после переименования в ВК.
    const meta = { owner: entry.owner, cover: entry.cover, mine: entry.mine, vkId: entry.vkId, vkKey: entry.vkKey };
    try {
      if (entry.complete) await store.syncFromVk(name, entry.keys, meta);
      else if (entry.keys.length) await store.ensure(name, { editable: false, keys: entry.keys, meta });
    } catch (error) {
      // Служебное имя («Моя музыка») или слишком длинное: подборку не заводим,
      // но остальные подборки и сама синхронизация должны пройти.
      summary.playlistError = summary.playlistError
        || `Подборка «${name}» не сохранена: ${error?.message || error}`;
    }
  }
  await store.save();
}

// Запомнить подборки из списка ВК без скачивания треков: имя, владелец,
// обложка, id. Новая СВОЯ подборка (mine) сразу появляется в плеере, и она
// редактируемая — её видно в меню «В плейлист», как и в самом ВК. Чужие
// подборки только обновляют уже существующие плитки: пустых плиток не плодим.
// Возвращает true, если в базе что-то поменялось (новая подборка или права).
async function rememberVkList(sync, list, ownerId, libraryRoot, off = new Set()) {
  const root = normalizeLibraryRoot(libraryRoot);
  if (!root || !Array.isArray(list) || !list.length) return false;
  const store = playlistsFor(root);
  await store.load();
  const before = new Map((await store.state()).playlists.map((item) => [item.name, item]));
  for (const playlist of list) {
    const info = sync.playlistInfo(playlist, list, ownerId);
    const name = info.folder || info.title;
    if (!name) continue;
    // Снятые галочкой подборки не возвращаем: человек их убрал из плеера.
    if (off.has(info.key) || off.has(String(info.vkId))) continue;
    const known = store.findByVkId(info.vkId) || store.find(name);
    if (!known && info.mine !== true) continue;
    try {
      await store.ensure(name, {
        editable: info.mine === true,
        keys: [],
        meta: { owner: info.owner, cover: info.cover, mine: info.mine, vkId: info.vkId, vkKey: info.key },
      });
    } catch { /* служебное имя («Моя музыка») — пропускаем */ }
  }
  await store.save();
  const after = (await store.state()).playlists;
  return after.some((item) => {
    const old = before.get(item.name);
    return !old
      || Boolean(old.editable) !== Boolean(item.editable)
      || String(old.vkId || '') !== String(item.vkId || '');
  });
}

// Лёгкое обновление подборок ВК: один запрос списка, без скачивания треков.
// Свои подборки (mine), которых ещё нет в базе или в которых стало больше
// треков, чем в плеере, догружаем составом — без файлов и без кнопки
// «Синхронизировать». Чужие подборки только запоминаем.
async function refreshVkPlaylistsMeta(token, ownerId, libraryRoot) {
  if (!token || !ownerId) return false;
  const sync = createSync(libraryRoot);
  const list = await sync.listPlaylists(token, ownerId);
  const settings = await readSettings();
  const off = new Set(Array.isArray(settings.vkPlaylistsOff) ? settings.vkPlaylistsOff.map(String) : []);
  const changed = await rememberVkList(sync, list, ownerId, libraryRoot, off);
  try {
    const store = playlistsFor(libraryRoot);
    const known = (await store.state()).playlists;
    let imported = false;
    for (const playlist of list) {
      const info = sync.playlistInfo(playlist, list, ownerId);
      if (!info.mine || !info.folder) continue;
      if (off.has(info.key) || off.has(String(info.vkId))) continue;
      const saved = known.find((item) => (info.vkId && String(item.vkId || '') === String(info.vkId))
        || item.name === info.folder);
      const want = Number(info.count) || 0;
      // Состав только дополняем, поэтому «в плеере уже не меньше» — не трогаем.
      if (saved && saved.trackIds.length >= want) continue;
      let items = [];
      try {
        items = await sync.listPlaylistAudio(token, playlist);
      } catch { continue; }
      if (!Array.isArray(items) || !items.length) continue;
      const keys = [...new Set(items.map((item) => keyOf(item.artist, item.title)).filter(Boolean))];
      if (!keys.length) continue;
      await store.syncFromVk(info.folder, keys, {
        owner: info.owner, cover: info.cover, mine: true, vkId: info.vkId, vkKey: info.key,
      });
      imported = true;
    }
    if (imported) await store.save();
    return changed || imported;
  } catch {
    return changed;
  }
}

// Пустой итог остановленной синхронизации (когда прервали ещё до скачивания).
function cancelledSyncSummary() {
  return {
    cancelled: true, total: 0, present: 0, missing: 0, downloaded: 0, covers: 0,
    removed: 0, failed: [], unverified: [], noUrl: 0, playlists: [],
    lastSyncAt: new Date().toISOString(),
  };
}

async function runVkSync(rawOptions = {}) {
  if (syncJob) return syncJob;
  const settings = await readSettings();
  // Снятые галочкой подборки хранятся в настройках: автозапуск при старте
  // тоже должен их пропускать, а не качать всё заново.
  const options = Array.isArray(rawOptions.excludePlaylists)
    ? rawOptions
    : { ...rawOptions, excludePlaylists: Array.isArray(settings.vkPlaylistsOff) ? settings.vkPlaylistsOff : [] };
  // Скачивать некуда: папка ещё не выбрана. Это не ошибка ВК, и подсказка
  // должна вести к выбору папки, а не к повторному входу.
  if (!normalizeLibraryRoot(settings.libraryPath)) {
    return { state: 'no-folder', message: 'Сначала выберите папку с музыкой.' };
  }
  // Кнопка «Остановить» работает с самого начала, даже пока ждём токен ВК.
  const controller = new AbortController();
  syncAbort = controller;
  const signal = controller.signal;
  const releaseAbort = () => { if (syncAbort === controller) syncAbort = null; };
  const resolved = await Promise.race([
    resolveVkToken(),
    new Promise((resolve) => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    }),
  ]);
  if (signal.aborted || !resolved) {
    releaseAbort();
    const summary = cancelledSyncSummary();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vk:sync-status', { type: 'cancelled', ...summary });
    }
    return { state: 'cancelled', summary };
  }
  let token = resolved.token;
  // Аккаунт заблокирован: не «нет входа», а «ВК закрыл доступ к музыке».
  if (!token && resolved.blocked) {
    releaseAbort();
    return {
      state: 'blocked',
      message: resolved.message || 'ВК заблокировал доступ к музыке для этого аккаунта.',
      restoreUrl: resolved.restoreUrl || null,
    };
  }
  if (!token) {
    releaseAbort();
    return { state: 'no-token' };
  }
  const sync = createSync(settings.libraryPath);
  // Старые папки подборок убираем и здесь: синхронизация ищет файлы только в
  // «Моей музыке». Иначе после обновления она скачала бы всю библиотеку заново,
  // хотя файлы лежат рядом — в «Плейлистах».
  await migrateOldFolders(settings.libraryPath);
  sync.sizeIndex = null;
  // Подборки запрашиваются по owner_id: без него ВК отдаст только «Мою музыку».
  const ownerId = resolved.userId || null;
  const syncOptions = { ...options, signal };
  syncJob = (async () => {
    try {
      let summary;
      try {
        summary = await sync.run(token, { ...syncOptions, ownerId });
      } catch (error) {
        // Остановка во время получения токена — не повод повторять запрос.
        if (signal.aborted) throw error;
        // Токен входа мог истечь между запуском и запросом: обновляем и пробуем
        // ещё раз один раз — пользователю не нужно ничего делать. Блокировку не
        // повторяем: свежий токен того же аккаунта получит тот же отказ.
        if (error?.blocked || error?.code !== 5) throw error;
        if (resolved.source === 'android') {
          const fresh = await vkAndroid.ensureToken({ force: true });
          if (!fresh.ok) throw error;
          token = fresh.token;
          summary = await sync.run(token, { ...syncOptions, ownerId });
        } else if (resolved.source === 'session') {
          const fresh = await vkLogin.ensureToken({ force: true });
          if (!fresh.ok) throw error;
          token = fresh.token;
          summary = await sync.run(token, { ...syncOptions, ownerId: fresh.userId || ownerId });
        } else {
          throw error;
        }
      }
      // Подборки ВК теперь не копия папок, а состав в базе плеера.
      try {
        await rememberVkPlaylists(summary);
      } catch (error) {
        summary.playlistError = summary.playlistError || (error?.message || String(error));
      }
      await saveSettings({
        ...settings,
        lastVkSync: {
          at: summary.lastSyncAt,
          downloaded: summary.downloaded,
          covers: summary.covers,
          removed: summary.removed,
          // Файлы, где имя трека держала другая запись: настоящая встала на
          // своё имя, старая осталась версией/в «Восстановленных».
          swapped: summary.swapped || 0,
          parkedStale: summary.parkedStale || 0,
          // Убранные из ВК файлы унесены в «Восстановленные/Убрано из ВК».
          parkedRemoved: summary.parkedRemoved || 0,
          failed: summary.failed.length,
          noUrl: summary.noUrl || 0,
          // Записи ВК, которых после синхронизации нет на диске. Пустой список —
          // значит «всё на месте», и это видно из настроек, а не только из лога.
          //
          // Считаем только записи со ссылкой: у архивных `content_restricted`
          // скачать нечего, они уже учтены в noUrl и пропагандой «нет на диске»
          // быть не должны — иначе автозапуск каждый раз пугает девятнадцатью.
          missing: Array.isArray(summary.unverified)
            ? summary.unverified.filter((item) => item.reason !== 'no-url').length
            : null,
          playlists: Array.isArray(summary.playlists)
            ? summary.playlists.map((item) => ({
              title: item.title,
              folder: item.folder,
              total: item.total,
              present: item.present,
              missing: item.missing,
              downloaded: item.downloaded,
              failed: item.failed,
            }))
            : [],
        },
      });
      return { state: summary.cancelled ? 'cancelled' : 'ok', summary };
    } catch (error) {
      if (error?.cancelled || signal.aborted) {
        const summary = cancelledSyncSummary();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vk:sync-status', { type: 'cancelled', ...summary });
        }
        return { state: 'cancelled', summary };
      }
      const message = error?.message || String(error);
      // Блокировка аккаунта приходит не при получении токена, а на первом же
      // запросе к музыке. Отдаём её отдельным состоянием, чтобы UI вёл на
      // восстановление доступа, а не предлагал войти заново.
      if (error?.blocked) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vk:sync-status', {
            type: 'blocked',
            message,
            restoreUrl: error.restoreUrl || null,
          });
        }
        const fresh = await readSettings();
        await saveSettings({ ...fresh, lastVkSync: { at: new Date().toISOString(), error: message } });
        return { state: 'blocked', message, restoreUrl: error.restoreUrl || null };
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:sync-status', { type: 'error', message, code: error?.code ?? null });
      }
      const fresh = await readSettings();
      await saveSettings({ ...fresh, lastVkSync: { at: new Date().toISOString(), error: message } });
      return { state: 'error', message, code: error?.code ?? null };
    } finally {
      syncJob = null;
      releaseAbort();
    }
  })();
  return syncJob;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#0e1118',
    icon: app.isPackaged ? undefined : path.join(__dirname, 'build', 'icon.png'),
    title: 'Моя музыка',
    autoHideMenuBar: true,
    menuBarVisible: false,
    // Своя тонкая полоса заголовка вместо системной: кнопки окна остаются
    // родные, а цвет полосы подгоняется под тему плеера.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#141923', symbolColor: '#f3f6fc', height: 34 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      spellcheck: false,
      enableWebSQL: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('settings:get', async () => {
  await waitVkAndroid();
  const settings = await readSettings();
  const fileToken = await readVkToken();
  const sessionState = vkLogin ? await vkLogin.restore() : 'empty';
  const hasSession = sessionState === 'restored';
  // Настройки не повод ходить в ВК: карточка показывает состояние сессии.
  // Токен и проверка блокировки случаются только при синхронизации/входе,
  // чтобы запуск плеера не создавал фоновый запрос к ВК.
  // Файл с токеном мог остаться от прошлой версии и уже истечь — тогда
  // «Подключён» вводил бы в заблуждение.
  const fileLive = !hasSession && fileToken ? await isFileTokenLive() : false;
  const github = await readGithubToken();
  // Вход через официальное Android-приложение: он главнее сессии сайта.
  const android = vkAndroid && vkAndroid.hasToken() ? vkAndroid : null;
  const androidBlocked = Boolean(android && vkAndroid.lastProbe && !vkAndroid.lastProbe.ok && vkAndroid.lastProbe.blocked);
  return {
    libraryPath: settings.libraryPath || DEFAULT_LIBRARY,
    vk: {
      hasSession,
      hasAndroid: Boolean(android),
      androidHint: android?.state?.loginHint || '',
      // Вход через приложение — тоже вход, даже если сессии сайта нет.
      hasToken: Boolean(android) || hasSession || fileLive,
      tokenHint: android ? (android.state.loginHint ? `приложение ВК · ${android.state.loginHint}` : 'приложение ВК') : (fileLive ? maskToken(fileToken) : ''),
      // Сессия живая, но ВК не пускает к музыке: это не «не подключён».
      blocked: androidBlocked || Boolean(!android && hasSession && vkLogin?.lastProbe?.blocked),
      restoreUrl: (androidBlocked ? vkAndroid.lastProbe.restoreUrl : vkLogin?.lastProbe?.restoreUrl) || null,
      lastSync: settings.lastVkSync || null,
    },
    updates: {
      hasToken: Boolean(github),
      tokenHint: maskToken(github),
    },
  };
});

// Пустая библиотека для папки, которой нет. Это обычное состояние на новом
// компьютере: путь по умолчанию (D:\Media\Музыка) существует только у автора.
// Без этого плеер при первом запуске показывал ENOENT вместо «выберите папку».
function emptyLibrary(root, playlists = []) {
  return {
    root,
    folderMissing: true,
    totalOccurrences: 0,
    tracks: [],
    uniqueTracks: [],
    hasVkOrder: false,
    playlists: [
      { name: 'Моя музыка', count: 0, collection: 'myMusic', editable: false, owner: null, cover: '', mine: true },
      ...playlists
        .filter((item) => item?.name)
        .map((item) => ({
          name: item.name,
          count: 0,
          collection: 'playlist',
          editable: item.editable !== false,
          owner: item.owner || null,
          cover: item.cover || '',
          mine: item.mine ?? (item.editable !== false),
        })),
    ],
  };
}

// Скан библиотеки с запасным путём: папки может ещё не быть. Ловим только
// «нет каталога», остальные ошибки (права, битый диск) должны быть видны.
//
// Перед сканом убираем старые папки подборок: версия до 0.9 складывала копии
// в «Плейлисты/<название>», а синхронизация ищет файлы только в «Моей музыке».
// Без переноса она считала всю библиотеку отсутствующей и качала её заново.
async function migrateOldFolders(libraryPath) {
  if (!libraryPath) return null;
  try {
    const report = await migratePlaylistFolders(libraryPath);
    if (report.moved.length || report.copies.length) {
      console.log(`[library] старые папки подборок: перенесено ${report.moved.length}, копий в «Восстановленные» ${report.copies.length}`);
    }
    return report;
  } catch (error) {
    console.error('[library] не удалось убрать старые папки подборок:', error?.message || error);
    return null;
  }
}

async function scanLibrarySafe(libraryPath, playlists) {
  // Пустой путь — папка ещё не выбрана. path.resolve('') дал бы рабочий каталог
  // процесса, и плеер показал бы файлы из папки установки.
  if (!libraryPath) return emptyLibrary('', playlists);
  await migrateOldFolders(libraryPath);
  try {
    // Треки, которые человек сам добавил в «Мою музыку» (например, из чужого
    // плейлиста): список лежит в userData и не зависит от входа в ВК.
    const manual = await loadMyMusic(app.getPath('userData'));
    return await scanLibrary(libraryPath, {
      // Порядок из синхронизации главнее дампа: он снят с живого ВК.
      // Файл локальный, поэтому подключаем его всегда — без входа в ВК он тоже нужен.
      orderPaths: [path.join(app.getPath('userData'), 'vk-order.json')],
      myMusicKeys: manual.keys,
      playlists,
    });
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    return emptyLibrary(libraryPath, playlists);
  }
}

ipcMain.handle('library:scan', async (_event, requestedPath) => {
  const settings = await readSettings();
  const libraryPath = requestedPath || settings.libraryPath || DEFAULT_LIBRARY;
  const playlists = playlistsFor(libraryPath);
  const stored = await playlists.load();
  // Путь запомнили, но папки ещё нет: это не ошибка, а первый запуск.
  const result = await scanLibrarySafe(libraryPath, stored.playlists);
  await saveSettings({ ...settings, libraryPath });
  if (vkSync) vkSync.libraryRoot = libraryPath;
  libraryScanCache = { at: Date.now(), path: libraryPath, library: result };
  return result;
});

// Вход в ВК: окно ВК открывается поверх плеера. Результат — готовый токен
// сессии, поэтому после входа синхронизация доступна сразу.
ipcMain.handle('vk:login', async () => {
  if (!vkLogin) return { state: 'error', message: 'Вход ВК недоступен.' };
  try {
    const result = await vkLogin.login();
    if (!result.ok) {
      // Вход мог пройти, но ВК всё равно не даёт музыку (блокировка). Тогда
      // предлагать «попробуйте ещё раз» бессмысленно — нужна разблокировка.
      if (result.blocked) {
        return {
          state: 'blocked',
          message: 'ВК пустил в аккаунт, но закрыл доступ к музыке. Восстановите доступ на сайте ВК.',
          restoreUrl: result.restoreUrl || null,
        };
      }
      return {
        state: result.reason === 'closed' ? 'cancelled' : 'error',
        message: result.reason === 'closed' ? '' : 'ВК не подтвердил вход. Попробуйте ещё раз.',
      };
    }
    return { state: 'ok', total: result.total, hasToken: true, tokenHint: 'сессия ВК' };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

ipcMain.handle('vk:login-cancel', () => {
  if (vkLogin) vkLogin.close();
  return { state: 'ok' };
});

ipcMain.handle('vk:logout', async () => {
  if (vkLogin) await vkLogin.clear();
  if (vkAndroid) await vkAndroid.clear();
  await saveVkToken('');
  return { state: 'ok' };
});

// Вход как в официальном Android-приложении ВК: логин + пароль (или код 2FA,
// или капча на следующем шаге). Пароль не сохраняется — только токен и
// постоянный device_id в vk-android.json.
ipcMain.handle('vk:android-login', async (_event, payload = {}) => {
  if (!vkAndroid) return { state: 'error', message: 'Вход ВК недоступен.' };
  try {
    const result = await vkAndroid.login(payload || {});
    // Вход через приложение отменяет старую веб-сессию: токены разных
    // клиентов одновременно ни к чему и только путают выбор источника.
    if (result?.state === 'ok' && vkLogin) await vkLogin.clear().catch(() => {});
    if (result?.state === 'ok') await saveVkToken('');
    return result;
  } catch (error) {
    return { state: 'error', kind: 'network', message: error?.message || String(error) };
  }
});

ipcMain.handle('vk:android-state', async () => {
  if (!vkAndroid) return { hasToken: false };
  return {
    hasToken: vkAndroid.hasToken(),
    loginHint: vkAndroid.state?.loginHint || '',
    userId: vkAndroid.state?.userId || null,
    deviceId: vkAndroid.deviceId || null,
  };
});

// Картинка капчи для входа через приложение. ВК отдаёт её по captcha_img в
// ответе; если её нет — запрашиваем отдельно, как это делает официальный клиент.
ipcMain.handle('vk:android-captcha', async (_event, sid) => {
  if (!sid) return { state: 'error', message: 'Нет идентификатора капчи.' };
  try {
    const url = `https://api.vk.ru/captcha.php?s=1&sid=${encodeURIComponent(sid)}`;
    const response = await fetch(url, { headers: { 'user-agent': ANDROID_UA } });
    if (!response.ok) return { state: 'error', message: `ВК ответил ${response.status}.` };
    const type = response.headers.get('content-type') || 'image/jpeg';
    const buffer = Buffer.from(await response.arrayBuffer());
    return { state: 'ok', sid, img: `data:${type.split(';')[0]};base64,${buffer.toString('base64')}` };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

ipcMain.handle('vk:token-set', async (_event, token) => {
  const saved = await saveVkToken(token);
  if (!saved) return { state: 'cleared' };
  const settings = await readSettings();
  // Папка ещё не выбрана: проверять токен на плане нельзя, а стирать из-за
  // этого рабочий токен — тем более. Сохраняем и проверим при синхронизации.
  if (!normalizeLibraryRoot(settings.libraryPath)) {
    return { state: 'ok', hasToken: true, tokenHint: maskToken(saved), needFolder: true };
  }
  // Сразу проверяем токен на живом запросе, чтобы не хранить мусор.
  try {
    const sync = createSync(settings.libraryPath);
    const plan = await sync.plan(saved);
    return {
      state: 'ok',
      hasToken: true,
      tokenHint: maskToken(saved),
      total: plan.records.length,
      present: plan.present.length,
      missing: plan.missing.length,
      removed: plan.removed.length,
    };
  } catch (error) {
    await saveVkToken('');
    return { state: 'error', message: error?.message || String(error) };
  }
});

ipcMain.handle('vk:token-clear', async () => {
  await saveVkToken('');
  return { state: 'ok' };
});

ipcMain.handle('vk:sync-preview', async () => {
  const { token } = await resolveVkToken();
  if (!token) return { state: 'no-token' };
  try {
    const settings = await readSettings();
    if (!normalizeLibraryRoot(settings.libraryPath)) {
      return { state: 'no-folder', message: 'Сначала выберите папку с музыкой.' };
    }
    const sync = createSync(settings.libraryPath);
    const plan = await sync.plan(token);
    return {
      state: 'ok',
      total: plan.records.length,
      present: plan.present.length,
      missing: plan.missing.length,
      removed: plan.removed.length,
    };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error), code: error?.code ?? null };
  }
});

// Список подборок ВК для выбора перед синхронизацией. Галочка «включена» —
// подборка не в списке снятых в настройках.
ipcMain.handle('vk:playlists', async () => {
  const resolved = await resolveVkToken();
  if (!resolved.token) return { state: 'no-token' };
  try {
    const settings = await readSettings();
    if (!normalizeLibraryRoot(settings.libraryPath)) {
      return { state: 'no-folder', message: 'Сначала выберите папку с музыкой.' };
    }
    const sync = createSync(settings.libraryPath);
    const ownerId = resolved.userId || null;
    const list = await sync.listPlaylists(resolved.token, ownerId);
    const off = new Set(Array.isArray(settings.vkPlaylistsOff) ? settings.vkPlaylistsOff.map(String) : []);
    return {
      state: 'ok',
      playlists: list.map((playlist) => {
        const info = sync.playlistInfo(playlist, list, ownerId);
        return { ...info, enabled: !off.has(info.key) && !off.has(String(info.vkId)) };
      }),
    };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

// Остановить идущую синхронизацию: прерываем текущий запрос/скачивание.
ipcMain.handle('vk:sync-cancel', () => {
  if (syncAbort) syncAbort.abort();
  return { state: 'ok', running: Boolean(syncJob) };
});

ipcMain.handle('vk:sync', async (_event, options = {}) => {
  let exclude = null;
  if (Array.isArray(options?.excludePlaylists)) {
    exclude = [...new Set(options.excludePlaylists.map(String))];
    const fresh = await readSettings();
    await saveSettings({ ...fresh, vkPlaylistsOff: exclude });
  }
  return runVkSync(exclude ? { downloadFiles: true, excludePlaylists: exclude } : { downloadFiles: true });
});
ipcMain.handle('vk:sync-covers', async () => runVkSync({ downloadFiles: false, coverLimit: 60 }));

// ---- VK Микс --------------------------------------------------------------
// Как в VK X: тот же официальный Android-протокол (токен приложения, v=8.154,
// device_id), порции треков по номеру append. Ссылки ВК временные, поэтому
// трек сначала качается в кэш плеера, а «сохранить» кладёт файл в «Мою музыку».

// Один вход для всех запросов микса. Основной путь — Android-токен, но VK Mix
// также работает с уже сохранённой веб-сессией: пользователь не обязан заново
// вводить пароль только ради раздела «Микс».
async function runMixTask(task) {
  const resolved = await resolveVkToken();
  if (!resolved.token) {
    if (resolved.blocked) {
      return {
        state: 'blocked',
        message: resolved.message || 'ВК закрыл доступ к музыке этого аккаунта.',
        restoreUrl: resolved.restoreUrl || null,
      };
    }
    return { state: 'no-token', message: 'Войдите в ВК, чтобы слушать Микс.' };
  }
  const settings = await readSettings();
  const isAndroid = resolved.source === 'android' && resolved.deviceId;
  const isSession = resolved.source === 'session' && typeof vkLogin?.httpFetch === 'function';
  // Веб-сессия ходит тем же web.api.vk.ru/v5.289, что и синхронизация.
  // Android-режим оставляем на androidApiCall из vk-mix.js.
  const apiCall = isAndroid
    ? null
    : (method, params) => callApi(method, params, resolved.token, undefined, null, isSession ? vkLogin.httpFetch : null);
  const mix = new VkMix({
    token: resolved.token,
    deviceId: resolved.deviceId || '',
    libraryRoot: normalizeLibraryRoot(settings.libraryPath),
    userDataDir: app.getPath('userData'),
    // Файлы качаем обычным fetch из Node; Chromium — только запасной путь.
    fileFetch: isSession ? vkLogin.httpFetch : null,
    apiCall,
  });
  const attempt = async () => {
    try {
      return { value: await task(mix) };
    } catch (error) {
      return { error };
    }
  };
  let outcome = await attempt();
  if (outcome.error && outcome.error.code === 5 && !outcome.error.blocked) {
    let fresh = null;
    if (isAndroid) fresh = await vkAndroid.ensureToken({ force: true }).catch(() => null);
    else if (isSession) fresh = await vkLogin.ensureToken({ force: true }).catch(() => null);
    if (fresh?.ok) {
      mix.token = fresh.token;
      if (!isAndroid) {
        mix.apiCall = (method, params) => callApi(method, params, fresh.token, undefined, null, isSession ? vkLogin.httpFetch : null);
      }
      outcome = await attempt();
    }
  }
  if (!outcome.error) return outcome.value;
  const error = outcome.error;
  if (error.blocked) {
    return { state: 'blocked', message: error.message || 'ВК закрыл доступ к музыке этого аккаунта.', restoreUrl: error.restoreUrl || null };
  }
  return { state: 'error', message: error?.message || String(error), code: error?.code ?? null };
}

ipcMain.handle('vk:mix', async (_event, payload = {}) => {
  const append = Math.max(0, Math.floor(Number(payload?.append) || 0));
  const result = await runMixTask((mix) => mix.fetchPortion({
    mixId: payload?.mixId || 'common',
    append,
    count: payload?.count,
    // Заголовок микса просим, только когда renderer явно попросил (первый
    // заход после сброса), а не на каждой порции.
    withTitle: payload?.withTitle === undefined ? !append : Boolean(payload.withTitle),
  }));
  return result?.state ? result : { state: 'ok', ...result };
});

// Трек для прослушивания: скачать в кэш плеера и отдать file:// ссылку.
ipcMain.handle('vk:mix-track', async (_event, payload = {}) => {
  const track = normalizeMixPayload(payload);
  if (!track) return { state: 'error', message: 'Некорректный трек.' };
  return runMixTask((mix) => mix.cacheTrack(track));
});

// Сохранить трек в «Мою музыку»: файл ляжет в библиотеку, ключ — в my-music.json.
// С myMusic: false файл тоже скачивается в библиотеку, но в «Мою музыку» не
// записывается — так трек из Микса кладут только в плейлист.
ipcMain.handle('vk:mix-save', async (_event, payload = {}) => {
  const settings = await readSettings();
  const root = normalizeLibraryRoot(settings.libraryPath);
  if (!root) return { state: 'no-folder', message: 'Сначала выберите папку с музыкой.' };
  const track = normalizeMixPayload(payload);
  if (!track) return { state: 'error', message: 'Некорректный трек.' };
  const myMusic = payload?.myMusic !== false;
  const result = await runMixTask((mix) => mix.downloadTrack(track, { addToMyMusic: myMusic }));
  if (result?.state === 'ok') {
    libraryScanCache = { at: 0, path: '', library: null };
    // Обложка из ВК — в общий кэш, чтобы сохранённый трек сразу был с картинкой.
    if (track.cover) {
      try {
        const sync = createSync(root);
        await sync.syncCover({
          artist: result.artist,
          title: result.title,
          album: { title: '', thumb: { photo_600: track.cover } },
        });
      } catch { /* без обложки трек всё равно на месте */ }
    }
  }
  return result;
});

ipcMain.handle('library:choose', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Выберите папку с музыкой',
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('library:open-folder', async (_event, filePath) => {
  if (!filePath) return { state: 'error', message: 'Не выбран файл.' };
  shell.showItemInFolder(filePath);
  return { state: 'ok' };
});

ipcMain.handle('covers:get', async (_event, artist, title) => {
  if (!coverCache) return null;
  try {
    const hit = await coverCache.get(artist, title);
    if (!hit) return null;
    return {
      url: `cover://art/${encodeURIComponent(path.basename(hit.file))}`,
      artist: hit.artist,
      album: hit.album,
      manual: await coverCache.isManual(artist, title).catch(() => false),
    };
  } catch {
    return null;
  }
});

// Ручная обложка: человек выбирает картинку с диска, она сохраняется в тот же
// кэш под тем же ключом «исполнитель + название». Синхронизация с ВК потом
// увидит готовую обложку и не станет перезаписывать её своей.
ipcMain.handle('covers:set', async (_event, artist, title) => {
  if (!coverCache) return { state: 'error', message: 'Кэш обложек недоступен.' };
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выбрать обложку',
    properties: ['openFile'],
    filters: [{ name: 'Картинки', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'] }],
  });
  if (result.canceled || !result.filePaths[0]) return { state: 'cancelled' };
  const file = result.filePaths[0];
  try {
    const stat = await fs.stat(file);
    // 20 МБ — уже не обложка, а фотография в полном разрешении. Ограничение
    // защищает кэш от случайно выбранного огромного файла.
    if (stat.size > 20 * 1024 * 1024) {
      return { state: 'error', message: 'Файл больше 20 МБ — выберите картинку поменьше.' };
    }
    const buffer = await fs.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const saved = await coverCache.put(artist, title, buffer, {
      artist,
      title,
      source: 'manual',
      ext,
      minBytes: 1,
    });
    if (!saved) return { state: 'error', message: 'Не получилось прочитать картинку.' };
    return { state: 'ok', url: `cover://art/${encodeURIComponent(path.basename(saved.file))}` };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

// «Вернуть автоматическую»: убираем ручную картинку, следующий запрос ищет
// обложку в каталогах заново.
ipcMain.handle('covers:reset', async (_event, artist, title) => {
  if (!coverCache) return { state: 'error', message: 'Кэш обложек недоступен.' };
  try {
    await coverCache.forget(artist, title);
    return { state: 'ok' };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

// Дешёвая проверка без похода в сеть: обложка поставлена вручную?
ipcMain.handle('covers:manual', async (_event, artist, title) => {
  if (!coverCache) return false;
  try {
    return await coverCache.isManual(artist, title);
  } catch {
    return false;
  }
});

// Обложка плейлиста из ВК: качаем картинку подборки один раз в общий кэш
// обложек под отдельным ключом «playlist:…», дальше она отдаётся с диска.
// Отдельный префикс не даёт обложке подборки перезаписать обложку трека.
async function playlistCoverFromVk(coverUrl, name) {
  if (!coverUrl || !coverCache) return null;
  const index = await coverCache.load();
  // Ключ и файл с префиксом «pl-»: маска протокола cover:// допускает ровно
  // такой формат, и обложка подборки не перепутается с обложкой трека.
  const key = `pl-${CoverCache.key(name, 'vk-cover')}`;
  const cached = index[key];
  if (cached) {
    const file = path.join(coverCache.directory, cached.file);
    try {
      await fs.access(file);
      return { url: `cover://art/${encodeURIComponent(path.basename(file))}` };
    } catch {
      delete index[key];
    }
  }
  try {
    const response = await net.fetch(coverUrl, {
      headers: { 'User-Agent': 'MoyaMuzyka/1.0 (local music player)' },
    });
    if (!response.ok) return null;
    const type = (response.headers.get('content-type') || '').toLowerCase();
    const ext = type.includes('png') ? '.png' : type.includes('webp') ? '.webp' : type.includes('gif') ? '.gif' : '.jpg';
    const buffer = Buffer.from(await response.arrayBuffer());
    // Обложки меньше килобайта не бывают: мусор в кэш не берём.
    if (buffer.length < 1024) return null;
    await fs.mkdir(coverCache.directory, { recursive: true });
    const file = `${key}${ext}`;
    await fs.writeFile(path.join(coverCache.directory, file), buffer);
    index[key] = { file, artist: name, title: '', source: 'playlist' };
    await coverCache.persist();
    return { url: `cover://art/${encodeURIComponent(file)}` };
  } catch {
    // Сеть недоступна — плитка покажет запасную картинку, не ошибку.
    return null;
  }
}

// Обложка плейлиста: своя из ВК главнее всего, затем картинка трека из него —
// сначала из кэша, затем из сети по первым трекам.
ipcMain.handle('covers:playlist', async (_event, playlistName) => {
  if (!coverCache) return null;
  let vkCover = '';
  let tracks = [];
  try {
    const settings = await readSettings();
    const store = playlistsFor(settings.libraryPath || DEFAULT_LIBRARY);
    const playlists = (await store.load()).playlists;
    const wanted = String(playlistName || '').toLocaleLowerCase();
    const playlist = playlists.find((item) => item.name === playlistName)
      || playlists.find((item) => item.name.toLocaleLowerCase() === wanted);
    vkCover = playlist?.cover || '';
    const library = await scannedLibrary();
    tracks = (library.tracks || []).filter(
      (track) => (track.playlists || []).includes(playlistName) || track.playlist === playlistName,
    );
  } catch {
    return null;
  }

  const fromVk = await playlistCoverFromVk(vkCover, playlistName);
  if (fromVk) return fromVk;

  if (!tracks.length) return null;
  const cached = await libraryCoverFromCache(tracks);
  if (cached) return cached;

  // Кэша нет — ищем по первым трекам плейлиста, не дольше нескольких попыток.
  for (const track of tracks.slice(0, 4)) {
    const hit = await coverCache.get(track.artist, track.title);
    if (hit) return { url: `cover://art/${encodeURIComponent(path.basename(hit.file))}`, artist: hit.artist, album: hit.album };
  }
  return null;
});

// Обложки плейлистов просят все подряд при старте; сканировать библиотеку
// на каждый плейлист незачем — держим результат до изменения каталога.
async function scannedLibrary() {
  const settings = await readSettings();
  const libraryPath = settings.libraryPath || DEFAULT_LIBRARY;
  const fresh = libraryScanCache.library
    && libraryScanCache.path === libraryPath
    && Date.now() - libraryScanCache.at < 120_000;
  if (fresh) return libraryScanCache.library;
  const stored = await playlistsFor(libraryPath).load();
  const library = await scanLibrarySafe(libraryPath, stored.playlists);
  libraryScanCache = { at: Date.now(), path: libraryPath, library };
  return library;
}

async function libraryCoverFromCache(tracks) {
  if (!coverCache) return null;
  for (const track of tracks) {
    const hit = await coverCache.peek(track.artist, track.title);
    if (hit) return { url: `cover://art/${encodeURIComponent(path.basename(hit.file))}`, artist: hit.artist, album: hit.album };
  }
  return null;
}

ipcMain.handle('loudness:get', async () => {
  if (!loudnessStore) return {};
  return loudnessStore.get();
});

ipcMain.handle('loudness:set', async (_event, entries) => {
  if (!loudnessStore) return 0;
  return loudnessStore.setMany(entries);
});

// Один трек — одна физическая копия. dryRun только считает, сколько можно
// освободить: интерфейс спрашивает это до нажатия, чтобы цифра была видна.
ipcMain.handle('library:dedupe', async (_event, options = {}) => {
  const settings = await readSettings();
  const libraryPath = settings.libraryPath || DEFAULT_LIBRARY;
  if (!libraryPath) return { state: 'no-folder' };
  try {
    const report = await dedupeLibrary(libraryPath, { dryRun: Boolean(options.dryRun) });
    if (!options.dryRun) {
      libraryScanCache = { at: 0, path: '', library: null };
      // После склейки размеры на диске изменились — следующий прогон синка
      // должен увидеть новые файлы, а не помнить старые.
      if (vkSync) vkSync.sizeIndex = null;
    }
    return { state: 'ok', ...report };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

ipcMain.handle('app:version', () => app.getVersion());

// ---- Удаление трека --------------------------------------------------------
//
// Файл не стирается: он уезжает в «Восстановленные/Удалённые <дата>», а ключ
// песни запоминается, чтобы ночная синхронизация не скачала её заново.
// Удалить можно только то, что реально лежит в библиотеке.
ipcMain.handle('library:delete-track', async (_event, { filePath, key } = {}) => {
  const settings = await readSettings();
  const libraryPath = settings.libraryPath || DEFAULT_LIBRARY;
  if (!libraryPath) return { state: 'no-folder', message: 'Сначала выберите папку с музыкой.' };
  if (!filePath) return { state: 'error', code: 'no-path', message: 'Не выбран файл.' };
  try {
    const result = await removeTrackFile(libraryPath, filePath);
    if (result.state !== 'ok') return result;
    // Запоминаем запрет только после того, как файл реально переехал.
    if (key) await rememberDeletion(app.getPath('userData'), { key, file: filePath });
    libraryScanCache = { at: 0, path: '', library: null };
    // Размеры на диске изменились: следующий прогон синка должен увидеть это.
    if (vkSync) vkSync.sizeIndex = null;
    return { state: 'ok', file: result.file, backup: result.backup, backupDir: result.backupDir };
  } catch (error) {
    return { state: 'error', code: 'io', message: error?.message || String(error) };
  }
});

// ---- Плейлисты -------------------------------------------------------------

function playlistsFor(libraryPath) {
  const root = normalizeLibraryRoot(libraryPath);
  if (!playlistStore || playlistStore.libraryRoot !== root) {
    playlistStore = new PlaylistStore({ libraryRoot: root, userDataDir: app.getPath('userData') });
  }
  return playlistStore;
}

async function currentPlaylistStore() {
  const settings = await readSettings();
  return playlistsFor(settings.libraryPath);
}

function playlistFailure(error) {
  if (error instanceof PlaylistError) return { state: 'error', code: error.code, message: error.message };
  return { state: 'error', code: 'io', message: error?.message || String(error) };
}

ipcMain.handle('playlists:state', async () => {
  try {
    return { state: 'ok', ...(await (await currentPlaylistStore()).state()) };
  } catch (error) {
    return playlistFailure(error);
  }
});

// Список подборок, которые пользователь разрешил менять, — после пересканирования
// библиотека сама пометит их как редактируемые.
ipcMain.handle('playlists:editable', async (_event, names) => {
  try {
    const store = await currentPlaylistStore();
    const result = await store.setEditable(names);
    libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

ipcMain.handle('playlists:create', async (_event, name) => {
  try {
    const created = await (await currentPlaylistStore()).create(name);
    libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...created };
  } catch (error) {
    return playlistFailure(error);
  }
});

ipcMain.handle('playlists:rename', async (_event, oldName, newName) => {
  try {
    const result = await (await currentPlaylistStore()).rename(oldName, newName);
    libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

ipcMain.handle('playlists:remove', async (_event, name) => {
  try {
    const store = await currentPlaylistStore();
    let result;
    if (await store.isEditable(name)) {
      result = await store.remove(name);
    } else {
      // Подборка из ВК: убираем плитку и запоминаем её снятой с синхронизации,
      // иначе автозапуск при следующем старте вернул бы её обратно.
      result = await store.forget(name);
      const offKey = result.vkKey || (result.vkId ? String(result.vkId) : '');
      if (offKey) {
        const fresh = await readSettings();
        const off = new Set(Array.isArray(fresh.vkPlaylistsOff) ? fresh.vkPlaylistsOff.map(String) : []);
        off.add(offKey);
        await saveSettings({ ...fresh, vkPlaylistsOff: [...off] });
      }
    }
    libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

// Порядок подборок: перетаскивание плиток в разделе «Плейлисты».
ipcMain.handle('playlists:reorder', async (_event, names) => {
  try {
    const result = await (await currentPlaylistStore()).reorder(names);
    if (result.changed) libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

// Длительности треков для «Итогов года»: берём из состояния синхронизации
// (там они уже есть для скачанных из ВК). Для остальных треков длительность
// подставит сам плеер, когда трек играет.
ipcMain.handle('stats:durations', async () => {
  const durations = {};
  try {
    const settings = await readSettings();
    const libraryPath = settings.libraryPath || DEFAULT_LIBRARY;
    if (!normalizeLibraryRoot(libraryPath)) return { state: 'ok', durations };
    const sync = createSync(libraryPath);
    const state = await sync.loadState();
    const files = state?.files && typeof state.files === 'object' ? state.files : {};
    const known = state?.durations && typeof state.durations === 'object' ? state.durations : {};
    for (const [id, fileName] of Object.entries(files)) {
      const seconds = Number(known[id]);
      if (!fileName || !Number.isFinite(seconds) || seconds <= 0) continue;
      const parsed = parseFilename(fileName);
      const key = songKey(parsed.artist, parsed.title);
      if (!key || key === '\u0000') continue;
      const rounded = Math.round(seconds);
      if (!(durations[key] >= rounded)) durations[key] = rounded;
    }
  } catch {
    // Нет файла синхронизации — не страшно, обойдёмся средним значением.
  }
  return { state: 'ok', durations };
});

// Добавление — только запись ключа в базу: файл музыки остаётся один.
ipcMain.handle('playlists:add', async (_event, name, keys) => {
  try {
    const result = await (await currentPlaylistStore()).addKeys(name, keys);
    if (result.added) libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

// Треки не из библиотеки: пользователь выбирает файлы сам в системном окне,
// плеер кладёт их в общую «Мою музыку» и записывает в подборку.
ipcMain.handle('playlists:pick-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Выберите аудиофайлы',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Аудио', extensions: ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'aac', 'webm'] }],
  });
  return { state: result.canceled ? 'cancelled' : 'ok', files: result.canceled ? [] : result.filePaths };
});

ipcMain.handle('playlists:add-files', async (_event, name, filePaths) => {
  try {
    const store = await currentPlaylistStore();
    const result = await store.importFiles(name, filePaths, { allowExternal: true });
    if (result.added) libraryScanCache = { at: 0, path: '', library: null };
    return {
      state: result.failed.length ? 'partial' : 'ok',
      added: result.added,
      already: result.already,
      failed: result.failed,
    };
  } catch (error) {
    return playlistFailure(error);
  }
});

ipcMain.handle('playlists:remove-track', async (_event, name, keys) => {
  try {
    const result = await (await currentPlaylistStore()).removeKeys(name, keys);
    libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return playlistFailure(error);
  }
});

// Ручное «в Мою музыку»: запоминаем ключи песен в userData. Файлы на диске не
// копируются и не трогаются — меняется только состав раздела.
ipcMain.handle('my-music:add', async (_event, keys) => {
  try {
    const result = await addMyMusicKeys(app.getPath('userData'), keys);
    if (result.changed) libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

ipcMain.handle('my-music:remove', async (_event, keys) => {
  try {
    const result = await removeMyMusicKeys(app.getPath('userData'), keys);
    if (result.changed) libraryScanCache = { at: 0, path: '', library: null };
    return { state: 'ok', ...result };
  } catch (error) {
    return { state: 'error', message: error?.message || String(error) };
  }
});

// Полоса заголовка под цвет темы: фон, цвет значков и высота.
ipcMain.handle('window:set-titlebar', (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || !options) return { state: 'error' };
  try {
    win.setTitleBarOverlay({
      color: String(options.color || '#141923'),
      symbolColor: String(options.symbolColor || '#f3f6fc'),
      height: 34,
    });
    return { state: 'ok' };
  } catch {
    return { state: 'error' };
  }
});

// Маленький режим: окно сжимается до размеров плеера, полный набор разделов
// скрывается. Обычные размеры запоминаются, чтобы вернуть всё как было.
let normalBounds = null;
ipcMain.handle('window:set-mini', (event, enabled) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { state: 'error' };
  if (enabled) {
    if (!normalBounds) normalBounds = win.getBounds();
    win.setMinimumSize(320, 470);
    // Без animate=true: анимация размера занимает ~200 мс и выглядит как тормоз.
    win.setSize(380, 620);
    win.center();
  } else {
    if (normalBounds) {
      win.setBounds(normalBounds);
      normalBounds = null;
    } else {
      win.setSize(1440, 900);
    }
    win.setMinimumSize(1080, 680);
  }
  return { state: 'ok' };
});

ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { state: 'dev', message: 'Автообновление работает только в установленном .exe' };
  // Фид доступен всегда: публичный репозиторий не требует токена.
  await applyUpdateFeed();
  try {
    const result = await autoUpdater.checkForUpdates();
    return { state: 'ok', version: result?.updateInfo?.version || app.getVersion() };
  } catch (err) {
    const message = err?.message || String(err);
    // Токен отозван или без доступа — просим вставить заново.
    const authProblem = /404|Bad credentials|Requires authentication|401/.test(message);
    sendUpdateStatus({ state: 'error', message, authProblem });
    return { state: 'error', message, authProblem };
  }
});

ipcMain.handle('update:download', async () => {
  if (!app.isPackaged) return { state: 'dev' };
  try {
    await autoUpdater.downloadUpdate();
    return { state: 'ok' };
  } catch (err) {
    const message = err?.message || String(err);
    sendUpdateStatus({ state: 'error', message });
    return { state: 'error', message };
  }
});

ipcMain.handle('update:install', () => {
  if (!app.isPackaged) return { state: 'dev' };
  autoUpdater.quitAndInstall(false, true);
  return { state: 'ok' };
});

ipcMain.handle('update:open-releases', async () => {
  await shell.openExternal(RELEASES_URL);
  return { state: 'ok' };
});

// Проверка токена: читаем последний релиз приватного репозитория.
// 200 — токен видит репозиторий; 401/404 — неверный или без доступа.
async function probeGithubToken(token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
      {
        signal: controller.signal,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `token ${token}`,
          'user-agent': 'MoyaMuzyka/1.0',
        },
      },
    );
    if (response.status === 200) {
      const data = await response.json();
      return { state: 'ok', tag: data.tag_name || '', name: data.name || '' };
    }
    if (response.status === 401) return { state: 'error', message: 'GitHub не принял токен — проверьте, что скопировали его целиком.' };
    if (response.status === 404) return { state: 'error', message: 'Токен не видит репозиторий. Нужен токен с доступом к pipindraa/vk-music-player.' };
    if (response.status === 403) return { state: 'error', message: 'GitHub ограничил запросы (403). Попробуйте через пару минут.' };
    return { state: 'error', message: `GitHub ответил ${response.status}.` };
  } catch (error) {
    return { state: 'error', message: `Нет связи с GitHub: ${error?.message || 'запрос не прошёл'}` };
  } finally {
    clearTimeout(timer);
  }
}

ipcMain.handle('update:token-get', async () => {
  const token = await readGithubToken();
  return { hasToken: Boolean(token), hint: maskToken(token) };
});

ipcMain.handle('update:token-set', async (_event, token) => {
  const value = String(token || '').trim();
  if (!value) {
    await saveGithubToken('');
    updateFeedPrivate = false;
    // Возвращаемся к стандартному app-update.yml.
    autoUpdater.setFeedURL({ provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO });
    return { state: 'cleared' };
  }
  const probe = await probeGithubToken(value);
  if (probe.state !== 'ok') return probe;
  await saveGithubToken(value);
  await applyUpdateFeed();
  return { state: 'ok', hint: maskToken(value), tag: probe.tag, name: probe.name };
});

ipcMain.handle('update:token-clear', async () => {
  await saveGithubToken('');
  updateFeedPrivate = false;
  autoUpdater.setFeedURL({ provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO });
  return { state: 'ok' };
});

ipcMain.handle('update:open-token', async () => {
  await shell.openExternal('https://github.com/settings/tokens');
  return { state: 'ok' };
});

ipcMain.handle('vk:open-auth', async () => {
  await shell.openExternal('https://vk.ru/');
  return { state: 'ok' };
});

// Восстановление доступа к заблокированному аккаунту. Ссылку даёт сам ВК
// (`ban_info.restore_url`); если её нет, открываем общую страницу помощи.
ipcMain.handle('vk:restore-access', async (_event, url) => {
  const target = typeof url === 'string' && /^https:\/\/([a-z0-9-]+\.)?vk\.(ru|com)\//.test(url)
    ? url
    : 'https://vk.ru/restore';
  await shell.openExternal(target);
  return { state: 'ok' };
});

// Проверка доступа к музыке после возврата с сайта ВК: человек разблокировал
// аккаунт, а плеер должен заметить это сам, без перезапуска.
ipcMain.handle('vk:recheck', async () => {
  if (!vkLogin) return { state: 'error', message: 'Вход ВК недоступен.' };
  // Сначала официальный вход: если он активен, проверяем именно его.
  if (vkAndroid?.hasToken()) {
    const native = await vkAndroid.ensureToken({ force: true });
    if (native.ok) {
      return { state: 'ok', hasToken: true, hasSession: true, hasAndroid: true, total: native.total };
    }
    return {
      state: native.blocked ? 'blocked' : 'no-token',
      blocked: Boolean(native.blocked),
      restoreUrl: native.restoreUrl || null,
    };
  }
  const live = await vkLogin.ensureToken({ force: true });
  if (live.ok) {
    return {
      state: 'ok',
      hasToken: true,
      hasSession: true,
      total: live.total,
    };
  }
  return {
    state: live.blocked ? 'blocked' : 'no-token',
    blocked: Boolean(live.blocked),
    restoreUrl: live.restoreUrl || null,
  };
});

// Обложки читаются через собственный протокол: renderer получает только имя файла
// внутри кэша, выйти за его пределы нельзя.
protocol.registerSchemesAsPrivileged([
  { scheme: 'cover', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: false } },
]);

app.whenReady().then(() => {
  const cacheDir = path.join(app.getPath('userData'), 'covers');
  coverCache = new CoverCache(cacheDir);
  loudnessStore = new LoudnessStore(app.getPath('userData'));
  vkLogin = new VkLogin({
    userDataDir: app.getPath('userData'),
    onStatus: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:login-status', payload);
      }
    },
  });
  vkAndroid = new VkAndroidLogin({
    userDataDir: app.getPath('userData'),
    onStatus: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:login-status', payload);
      }
    },
  });
  vkAndroidReady = vkAndroid.init();
  vkAndroidReady.catch(() => {});

  protocol.handle('cover', (request) => {
    const url = new URL(request.url);
    const name = path.basename(decodeURIComponent(url.pathname));
    // Обложка может быть jpg, png, webp: ручную картинку храним в её настоящем
    // формате, иначе браузер откажется её показывать.
    if (!/^(?:[a-f0-9]{16}|pl-[a-f0-9]{16})\.(jpg|jpeg|png|webp|gif|bmp)$/.test(name)) {
      return new Response('not found', { status: 404 });
    }
    return net.fetch(pathToFileURL(path.join(cacheDir, name)).toString());
  });

  Menu.setApplicationMenu(null);
  wireAutoUpdater();
  createWindow();
  if (app.isPackaged) {
    // Фид публичный: обновления проверяются и без токена. Токен только
    // повышает лимит запросов к GitHub, поэтому проверка от него не зависит.
    applyUpdateFeed().finally(() => {
      setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 4000);
    });
  }
  // Автосинхронизация при запуске: только если вход в ВК уже выполнен.
  // Токен не берём из файла — он живёт 15 минут, а сессия ВК живёт до выхода.
  setTimeout(() => {
    const startAutoSync = async () => {
      // Автосинхронизация при входе через официальное приложение (основной
      // путь) или через живую сессию сайта (запасной):
      // не чаще раза в 3 часа, иначе ВК решит, что это скрипт.
      const state = await vkLogin.restore().catch(() => 'empty');
      if ((!vkAndroid || !vkAndroid.hasToken()) && state !== 'restored') return;
      if (syncJob) return;
      const recentSettings = await readSettings().catch(() => ({}));
      // Список подборок ВК обновляем при каждом запуске: это один дешёвый
      // запрос, зато новая подборка, созданная в ВК, сама появляется в плеере
      // и в меню «В плейлист», без кнопки «Синхронизировать».
      const resolved = await resolveVkToken().catch(() => null);
      const libraryRoot = normalizeLibraryRoot(recentSettings.libraryPath);
      if (resolved?.token && resolved.userId && libraryRoot) {
        const playlistsChanged = await refreshVkPlaylistsMeta(resolved.token, resolved.userId, libraryRoot).catch(() => false);
        if (playlistsChanged && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vk:library-changed', { playlists: true });
        }
      }
      const lastAt = Date.parse(recentSettings.lastVkSync?.at || '');
      if (Number.isFinite(lastAt) && Date.now() - lastAt < 3 * 60 * 60_000) return;
      // Автоматически обновляем только «Мою музыку»: это несколько запросов.
      // Все подборки перебираются лишь по кнопке «Синхронизировать».
      const result = await runVkSync({ downloadFiles: true, playlists: false }).catch(() => null);
      const changed = result?.state === 'ok' && (result.summary?.downloaded || result.summary?.removed);
      if (changed && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:library-changed', result.summary);
      }
    };
    startAutoSync().catch(() => {});
  }, 2500);
  // Новые подборки из ВК подтягиваем и без перезапуска: когда человек
  // возвращается в окно, но не чаще раза в 5 минут — это один запрос списка.
  let vkPlaylistsRefreshAt = 0;
  app.on('browser-window-focus', () => {
    if (Date.now() - vkPlaylistsRefreshAt < 5 * 60_000) return;
    vkPlaylistsRefreshAt = Date.now();
    (async () => {
      const live = await vkLogin.restore().catch(() => 'empty');
      if ((!vkAndroid || !vkAndroid.hasToken()) && live !== 'restored') return;
      if (syncJob) return;
      const settings = await readSettings().catch(() => ({}));
      const root = normalizeLibraryRoot(settings.libraryPath);
      if (!root) return;
      const resolved = await resolveVkToken().catch(() => null);
      if (!resolved?.token || !resolved.userId) return;
      const changed = await refreshVkPlaylistsMeta(resolved.token, resolved.userId, root).catch(() => false);
      if (changed && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:library-changed', { playlists: true });
      }
    })().catch(() => {});
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
