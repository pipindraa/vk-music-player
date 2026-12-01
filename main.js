'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell, Menu, protocol, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { autoUpdater } = require('electron-updater');
const { scanLibrary } = require('./music-library');
const { VkSync } = require('./vk-sync');
const { CoverCache } = require('./covers');
const { LoudnessStore } = require('./loudness-store');

const DEFAULT_LIBRARY = 'D:\\Media\\Музыка';
// Репозиторий приватный, поэтому автоскачивание релиза может быть недоступно.
// В этом случае приложение открывает страницу релизов в браузере.
const RELEASES_URL = 'https://github.com/pipindraa/vk-music-player/releases/latest';
let mainWindow = null;
let coverCache = null;
let loudnessStore = null;
let vkSync = null;
// Синхронизация идёт в фоне: окно может быть закрыто, результат дописываем в settings.
let syncJob = null;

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
    return JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function saveSettings(settings) {
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
}

// Токен ВК лежит в файле рядом с настройками, но в settings.json его не кладём:
// settings отдаётся в рендерер целиком.
async function readVkToken() {
  try {
    return (await fs.readFile(path.join(app.getPath('userData'), 'vk-token.txt'), 'utf8')).trim();
  } catch {
    return '';
  }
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

// Внутренний релиз VK отдаёт ссылки со сроком жизни, поэтому перед загрузкой
// список читаем заново, а не храним ссылки с прошлого раза.
function normalizeLibraryRoot(root) {
  return root || DEFAULT_LIBRARY;
}

function createSync(libraryRoot) {
  vkSync = new VkSync({
    libraryRoot: normalizeLibraryRoot(libraryRoot),
    userDataDir: app.getPath('userData'),
    coverCache,
    onEvent: (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:sync-status', payload);
      }
    },
  });
  return vkSync;
}

async function runVkSync(options = {}) {
  if (syncJob) return syncJob;
  const token = await readVkToken();
  if (!token) return { state: 'no-token' };
  const settings = await readSettings();
  const sync = createSync(settings.libraryPath);
  syncJob = (async () => {
    try {
      const summary = await sync.run(token, options);
      await saveSettings({
        ...settings,
        lastVkSync: {
          at: summary.lastSyncAt,
          downloaded: summary.downloaded,
          covers: summary.covers,
          removed: summary.removed,
          failed: summary.failed.length,
          noUrl: summary.noUrl || 0,
        },
      });
      return { state: 'ok', summary };
    } catch (error) {
      const message = error?.message || String(error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vk:sync-status', { type: 'error', message, code: error?.code ?? null });
      }
      const fresh = await readSettings();
      await saveSettings({ ...fresh, lastVkSync: { at: new Date().toISOString(), error: message } });
      return { state: 'error', message, code: error?.code ?? null };
    } finally {
      syncJob = null;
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
    title: 'Моя музыка',
    autoHideMenuBar: true,
    menuBarVisible: false,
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
  const settings = await readSettings();
  const token = await readVkToken();
  return {
    libraryPath: settings.libraryPath || DEFAULT_LIBRARY,
    vk: {
      hasToken: Boolean(token),
      tokenHint: maskToken(token),
      lastSync: settings.lastVkSync || null,
    },
  };
});

ipcMain.handle('library:scan', async (_event, requestedPath) => {
  const settings = await readSettings();
  const libraryPath = requestedPath || settings.libraryPath || DEFAULT_LIBRARY;
  const token = await readVkToken();
  const result = await scanLibrary(libraryPath, {
    // Порядок из синхронизации главнее дампа: он снят с живого ВК.
    orderPaths: token ? [path.join(app.getPath('userData'), 'vk-order.json')] : [],
  });
  await saveSettings({ ...settings, libraryPath });
  if (vkSync) vkSync.libraryRoot = libraryPath;
  return result;
});

ipcMain.handle('vk:token-set', async (_event, token) => {
  const saved = await saveVkToken(token);
  if (!saved) return { state: 'cleared' };
  // Сразу проверяем токен на живом запросе, чтобы не хранить мусор.
  try {
    const settings = await readSettings();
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
  const token = await readVkToken();
  if (!token) return { state: 'no-token' };
  try {
    const settings = await readSettings();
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

ipcMain.handle('vk:sync', async () => runVkSync({ downloadFiles: true }));
ipcMain.handle('vk:sync-covers', async () => runVkSync({ downloadFiles: false, coverLimit: 60 }));

ipcMain.handle('library:choose', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Выберите папку с музыкой',
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('library:open-folder', async (_event, filePath) => {
  await shell.showItemInFolder(filePath);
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
    };
  } catch {
    return null;
  }
});

ipcMain.handle('loudness:get', async () => {
  if (!loudnessStore) return {};
  return loudnessStore.get();
});

ipcMain.handle('loudness:set', async (_event, entries) => {
  if (!loudnessStore) return 0;
  return loudnessStore.setMany(entries);
});

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { state: 'dev', message: 'Автообновление работает только в установленном .exe' };
  try {
    const result = await autoUpdater.checkForUpdates();
    return { state: 'ok', version: result?.updateInfo?.version || app.getVersion() };
  } catch (err) {
    const message = err?.message || String(err);
    sendUpdateStatus({ state: 'error', message });
    return { state: 'error', message };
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

ipcMain.handle('vk:open-auth', async () => {
  await shell.openExternal('https://vkhost.github.io/');
  return { state: 'ok' };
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

  protocol.handle('cover', (request) => {
    const url = new URL(request.url);
    const name = path.basename(decodeURIComponent(url.pathname));
    if (!/^[a-f0-9]{16}\.jpg$/.test(name)) {
      return new Response('not found', { status: 404 });
    }
    return net.fetch(pathToFileURL(path.join(cacheDir, name)).toString());
  });

  Menu.setApplicationMenu(null);
  wireAutoUpdater();
  createWindow();
  if (app.isPackaged) {
    setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 4000);
  }
  // Автосинхронизация при запуске: только если токен уже сохранён.
  setTimeout(() => {
    readVkToken().then((token) => {
      if (!token || syncJob) return;
      runVkSync({ downloadFiles: true }).then((result) => {
        // Перечитывать библиотеку нужно только когда на диске что-то изменилось.
        const changed = result?.state === 'ok' && (result.summary?.downloaded || result.summary?.removed);
        if (changed && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vk:library-changed', result.summary);
        }
      }).catch(() => {});
    }).catch(() => {});
  }, 2500);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
