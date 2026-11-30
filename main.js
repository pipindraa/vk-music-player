const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { autoUpdater } = require('electron-updater');
const { scanLibrary } = require('./music-library');

const DEFAULT_LIBRARY = 'D:\\Media\\Музыка';
let mainWindow = null;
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
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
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

app.whenReady().then(() => {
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
