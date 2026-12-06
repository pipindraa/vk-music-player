// Ручная проверка интерфейса на настоящей библиотеке (есть ли на диске треки,
// подборки и поиск). Запуск:
//   node node_modules/electron/cli.js test\smoke-real.js
//
// Путь к музыке берётся из настроек приложения, поэтому тест не привязан к
// одной машине. Если библиотеки нет — проверка просто пропускается.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { scanLibrary } = require('../music-library');

const root = path.join(__dirname, '..');
const USER_DATA = path.join(process.env.APPDATA || '', 'vk-music-player');
// Без этого Electron в dev-режиме берёт пустую папку «Electron», и тест не
// видит ни настроек, ни базы подборок настоящего приложения.
app.setPath('userData', USER_DATA);

function libraryFromSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'settings.json'), 'utf8'));
    return settings.libraryPath || '';
  } catch {
    return '';
  }
}

const LIBRARY = libraryFromSettings();

const stub = (channel, value) => ipcMain.handle(channel, async () => (typeof value === 'function' ? value() : value));

app.whenReady().then(async () => {
  try {
    if (!LIBRARY || !fs.existsSync(LIBRARY)) {
      console.log('SKIP библиотека не выбрана в настройках приложения');
      app.quit();
      return;
    }
    const started = Date.now();
    const store = JSON.parse(fs.readFileSync(path.join(USER_DATA, 'playlists.json'), 'utf8'));
    const library = await scanLibrary(LIBRARY, {
      playlists: store.playlists,
      orderPaths: [path.join(USER_DATA, 'vk-order.json')],
    });
    const scanMs = Date.now() - started;

    stub('settings:get', { libraryPath: LIBRARY });
    stub('library:scan', library);
    stub('loudness:get', {});
    stub('app:version', '0.0.0-test');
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
    const errors = [];
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) errors.push(message);
    });
    await win.loadFile(path.join(root, 'src', 'index.html'));
    await new Promise((r) => setTimeout(r, 3000));

    const result = await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      // Раздел «Плейлисты»: плитки с именем и автором.
      document.querySelector('.nav-item[data-view="playlists"]').click();
      await sleep(800);
      const tiles = [...document.querySelectorAll('#playlists-page-grid [data-open-playlist]')];
      out.playlistTiles = tiles.map((n) => n.dataset.openPlaylist);
      out.tileOwners = tiles.map((n) => (n.querySelector('.owner-name') || {}).textContent || '');
      out.tileHasArt = tiles.map((n) => Boolean(n.querySelector('.playlist-cover img, .playlist-cover.art-placeholder')));

      // «Моя музыка» — только треки из ВК, а не вся папка.
      document.querySelector('.nav-item[data-view="myMusic"]').click();
      await sleep(700);
      out.myMusicMeta = document.querySelector('#list-meta').textContent;
      out.myMusicRows = document.querySelectorAll('#track-list .track-row').length;

      // Подборка открывается и показывает свой состав.
      const open = (name) => {
        const tile = [...document.querySelectorAll('#playlists-page-grid [data-open-playlist]')]
          .find((n) => n.dataset.openPlaylist === name);
        if (tile) tile.click();
        return Boolean(tile);
      };
      if (open('вайб')) {
        await sleep(700);
        out.vibeTitle = document.querySelector('#hero-title').textContent;
        out.vibeRows = document.querySelectorAll('#track-list .track-row').length;
        out.editVisible = !document.querySelector('#playlist-edit').hidden;
      }

      if (open('чоткая музыка')) {
        await sleep(900);
        out.foreignRows = document.querySelectorAll('#track-list .track-row').length;
        out.foreignMeta = document.querySelector('#list-meta').textContent;
        out.foreignEditHidden = document.querySelector('#playlist-edit').hidden;
      }

      // Поиск с главной ищет по всей библиотеке, включая треки из подборок.
      document.querySelector('.nav-item[data-view="home"]').click();
      await sleep(400);
      document.querySelector('#search-input').value = 'exodus';
      document.querySelector('#search-input').dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(500);
      out.searchTitles = [...document.querySelectorAll('#track-list .track-title')].map((n) => n.textContent).slice(0, 5);

      // Сердечек в строках больше нет: раздел «Любимые» удалён.
      out.favoriteButtons = document.querySelectorAll('#track-list [data-favorite]').length;

      out.errors = (window.__errors || []).length;
      return JSON.stringify(out);
    })()`);

    console.log('SCAN_MS ' + scanMs);
    console.log('LIB ' + JSON.stringify({ tracks: library.tracks.length, unique: library.uniqueTracks.length, playlists: library.playlists.length }));
    console.log('RESULT ' + result);
    console.log('CONSOLE ' + JSON.stringify(errors));
  } catch (error) {
    console.log('FAIL ' + (error?.stack || error));
  }
  app.quit();
  setTimeout(() => process.exit(0), 1500).unref();
});
