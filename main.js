'use strict';

const { app, BrowserWindow, dialog, ipcMain, shell, Menu, protocol, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { pathToFileURL } = require('node:url');
const { autoUpdater } = require('electron-updater');
const { scanLibrary } = require('./music-library');
const { CoverCache } = require('./covers');
const { LoudnessStore } = require('./loudness-store');

const DEFAULT_LIBRARY = 'D:\\Media\\Музыка';
// Репозиторий приватный, поэтому автоскачивание релиза может быть недоступно.
// В этом случае приложение открывает страницу релизов в браузере.
const RELEASES_URL = 'https://github.com/pipindraa/vk-music-player/releases/latest';
let mainWindow = null;
let coverCache = null;
let loudnessStore = null;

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
  const debugLog = path.join(app.getPath('temp'), 'moya-debug.log');
  const logLine = (text) => { try { fsSync.appendFileSync(debugLog, `${new Date().toISOString()} ${text}\n`); } catch {} };
  mainWindow.webContents.on('console-message', (event, level, message, line, source) => {
    const text = event?.message ?? message;
    const src = event?.sourceId ?? source;
    const lvl = event?.level ?? level;
    const lineNo = event?.lineNumber ?? line;
    logLine(`[renderer:${lvl}] ${text} (${src}:${lineNo})`);
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => logLine(`[did-fail-load] ${code} ${desc}`));
  mainWindow.webContents.on('render-process-gone', (_e, details) => logLine(`[render-gone] ${JSON.stringify(details)}`));
  mainWindow.webContents.on('preload-error', (_e, p, err) => logLine(`[preload-error] ${p} ${err?.stack || err}`));
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'))
    .then(() => logLine('[load] ok'))
    .catch((err) => logLine(`[load] ${err?.message}`));
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      const info = await mainWindow.webContents.executeJavaScript(
        `JSON.stringify({
          errors: window.__errors || null,
          trap: typeof window.__trap,
          scripts: [...document.scripts].map(s => s.src.split('/').pop()),
          rows: document.querySelectorAll('.track-row').length,
          nav: document.querySelectorAll('.nav-item').length,
          bodyLen: document.body.innerHTML.length,
          api: typeof window.musicAPI,
          css: [...document.styleSheets].length,
          ready: document.readyState,
        })`,
      );
      logLine(`[probe] ${info}`);
    } catch (err) {
      logLine(`[probe-fail] ${err?.message}`);
    }
    if (process.env.MOYA_CAPTURE) {
      setTimeout(async () => {
        try {
          const late = await mainWindow.webContents.executeJavaScript(
            `JSON.stringify({ rows: document.querySelectorAll('.track-row').length, hero: document.querySelector('#hero-subtitle')?.textContent, err: window.__errors })`,
          );
          logLine(`[late] ${late}`);
          const image = await mainWindow.webContents.capturePage();
          fsSync.writeFileSync(process.env.MOYA_CAPTURE, image.toPNG());
          logLine(`[capture] ${process.env.MOYA_CAPTURE} ${image.getSize().width}x${image.getSize().height}`);
        } catch (err) {
          logLine(`[capture-fail] ${err?.message}`);
        }
      }, 9000);
    }
    if (process.env.MOYA_SMOKE) {
      setTimeout(async () => {
        try {
          const { script } = require('./test/smoke-script');
          const result = await mainWindow.webContents.executeJavaScript(script);
          logLine(`[smoke] ${result}`);
        } catch (err) {
          logLine(`[smoke-fail] ${err?.message}`);
        } finally {
          app.quit();
        }
      }, 12000);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('settings:get', async () => {
  const settings = await readSettings();
  return { libraryPath: settings.libraryPath || DEFAULT_LIBRARY };
});

ipcMain.handle('library:scan', async (_event, requestedPath) => {
  const settings = await readSettings();
  const libraryPath = requestedPath || settings.libraryPath || DEFAULT_LIBRARY;
  const result = await scanLibrary(libraryPath);
  await saveSettings({ ...settings, libraryPath });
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
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
