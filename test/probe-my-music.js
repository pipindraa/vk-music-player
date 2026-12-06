// Что реально показывает интерфейс в разделе «Моя музыка»: первые строки,
// выбранная сортировка и порядок. Запуск:
//   node node_modules/electron/cli.js <этот файл>
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { scanLibrary } = require('C:\\Users\\kiril\\vk-music-player\\music-library');

const root = 'C:\\Users\\kiril\\vk-music-player';
const USER_DATA = path.join(process.env.APPDATA || '', 'vk-music-player');
app.setPath('userData', USER_DATA);

const stub = (channel, value) => ipcMain.handle(channel, async () => (typeof value === 'function' ? value() : value));

app.whenReady().then(async () => {
  const settings = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'settings.json'), 'utf8'));
  const LIBRARY = settings.libraryPath;
  const store = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'playlists.json'), 'utf8'));
  const library = await scanLibrary(LIBRARY, {
    playlists: store.playlists,
    orderPaths: [path.join(USER_DATA, 'vk-order.json')],
  });

  stub('settings:get', { libraryPath: LIBRARY });
  stub('library:scan', library);
  stub('loudness:get', {});
  stub('app:version', '0.9.2');
  stub('playlists:state', { state: 'ok', playlists: store.playlists });
  stub('covers:get', null);
  stub('covers:playlist', null);
  stub('covers:manual', false);
  stub('vk:status', { connected: false });
  stub('update:state', {});
  stub('update:token-get', '');
  stub('window:set-mini', true);

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(root, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(root, 'src', 'index.html'));
  await new Promise((r) => setTimeout(r, 2500));

  const out = await win.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const res = { sortMode: localStorage.getItem('sortMode') };
    document.querySelector('.nav-item[data-view="myMusic"]').click();
    await sleep(900);
    const rows = [...document.querySelectorAll('#track-list .track-row')];
    res.count = rows.length;
    res.first = rows.slice(0, 15).map((r) => ({
      title: (r.querySelector('.track-title') || {}).textContent || '',
      artist: (r.querySelector('.track-artist') || {}).textContent || '',
      hasCover: Boolean(r.querySelector('img')),
      coverSrc: (r.querySelector('img') || {}).src || '',
    }));
    const select = document.querySelector('#sort-select');
    res.sortSelect = select ? select.value : null;
    res.heading = (document.querySelector('#list-meta') || {}).textContent || '';
    // Проверим также «Убрать дубликаты» real IPC недоступен — только текст заметки.
    return res;
  })()`);
  console.log(JSON.stringify(out, null, 1));
  app.quit();
}).catch((error) => { console.error(error); app.quit(); });
