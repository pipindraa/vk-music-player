// Временный прогон интерфейса в настоящем Electron: проверяем, что страница
// грузится без ошибок инициализации. Не входит в сборку.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

const root = path.join(__dirname, '..');
const stub = (channel, value) => ipcMain.handle(channel, async () => (typeof value === 'function' ? value() : value));

const tracks = Array.from({ length: 8 }, (_, i) => ({
  id: `t${i}`,
  key: `artist${i}\u0000song${i}`,
  filePath: `D:\\Media\\Музыка\\Моя музыка\\Artist ${i} - Song ${i}.mp3`,
  url: `file:///D:/Media/${i}.mp3`,
  fileName: `Artist ${i} - Song ${i}.mp3`,
  artist: `Artist ${i}`,
  title: `Song ${i}`,
  playlist: 'Моя музыка',
  playlists: i === 0 ? ['вайб'] : [],
  collection: 'myMusic',
  size: 1000 + i,
  mtimeMs: 1000 + i,
}));

stub('settings:get', { libraryPath: 'D:\\Media\\Музыка' });
stub('library:scan', {
  root: 'D:\\Media\\Музыка',
  tracks,
  uniqueTracks: tracks,
  playlists: [
    { name: 'Моя музыка', count: tracks.length, collection: 'myMusic', editable: false },
    { name: 'вайб', count: 1, collection: 'playlist', editable: true },
  ],
  folderMissing: false,
});
stub('loudness:get', {});
stub('app:version', '0.0.0-test');
stub('playlists:state', { state: 'ok', playlists: [{ name: 'вайб', editable: true, trackIds: [] }] });
stub('playlists:create', { state: 'ok', name: 'новый' });
stub('playlists:rename', { state: 'ok', name: 'вайб' });
stub('playlists:remove', { state: 'ok' });
stub('playlists:add', { state: 'ok', added: 1, already: 0 });
stub('playlists:remove-track', { state: 'ok', removed: 1 });
stub('covers:get', null);
stub('covers:playlist', null);
stub('covers:manual', false);
stub('vk:status', { connected: false });
stub('update:state', {});
stub('update:token-get', '');
stub('window:set-mini', true);

app.whenReady().then(async () => {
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
  const consoleErrors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) consoleErrors.push(message);
  });
  await win.loadFile(path.join(root, 'src', 'index.html'));
  await new Promise((r) => setTimeout(r, 2500));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    const rows = () => document.querySelectorAll('#track-list .track-row');

    // Список треков живёт в разделе «Моя музыка», на главной его нет.
    document.querySelector('.nav-item[data-view="myMusic"]').click();
    await sleep(400);
    out.rows = rows().length;

    // 0. Клик по свободному месту строки (не по кнопке) включает трек.
    rows()[4].querySelector('.track-title').click();
    await sleep(300);
    out.rowClickPlaying = document.querySelector('#current-title').textContent;

    // 1. Очередь: кликнули второй трек — в очереди только те, что дальше.
    rows()[1].querySelector('[data-play]').click();
    await sleep(300);
    out.playing = document.querySelector('#current-title').textContent;
    out.queueCount = document.querySelector('#queue-count').textContent;
    out.queueTitles = [...document.querySelectorAll('#queue-list .queue-item strong')].map((n) => n.textContent);
    out.playingInQueue = out.queueTitles.includes(out.playing);

    // 2. Следующий трек: прослушанный не должен вернуться в очередь.
    document.querySelector('#next-track').click();
    await sleep(300);
    const after = document.querySelector('#current-title').textContent;
    out.afterNext = after;
    out.queueAfterNext = [...document.querySelectorAll('#queue-list .queue-item strong')].map((n) => n.textContent);
    out.previousReturned = out.queueAfterNext.includes(out.playing);

    // 3. Меню обложки открывается по карандашу.
    const edit = rows()[3].querySelector('.art-edit');
    out.hasEditButton = Boolean(edit);
    edit?.click();
    await sleep(150);
    out.coverMenuOpen = !document.querySelector('#cover-menu').hidden;
    out.coverActions = [...document.querySelectorAll('#cover-menu [data-cover-action]')].map((n) => n.dataset.coverAction);
    out.resetHidden = document.querySelector('#cover-menu [data-cover-action="reset"]').hidden;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await sleep(100);
    out.coverMenuClosed = document.querySelector('#cover-menu').hidden;

    out.errors = (window.__errors || []).length;
    out.errorList = (window.__errors || []).slice(0, 3);

    // 4. Повторный клик по уже играющей строке ставит паузу, а не начинает заново.
    rows()[1].querySelector('.track-title').click();
    await sleep(300);
    const before = document.querySelector('#current-title').textContent;
    rows()[1].querySelector('.track-title').click();
    await sleep(300);
    out.togglePaused = document.querySelector('audio').paused;
    out.toggleSameTrack = document.querySelector('#current-title').textContent === before;

    // 5. Кнопки «＋» и «♡» не запускают трек — у них свои действия.
    const cur = () => document.querySelector('#current-title').textContent;
    const favBefore = rows()[2].querySelector('[data-favorite]').textContent;
    rows()[2].querySelector('[data-favorite]').click();
    await sleep(200);
    out.favoriteToggled = rows()[2].querySelector('[data-favorite]').textContent !== favBefore;
    out.favoriteKeptTrack = cur() === before;
    rows()[2].querySelector('[data-add-track]').click();
    await sleep(200);
    out.addKeptTrack = cur() === before;
    out.playlistMenuOpen = !document.querySelector('#playlist-menu').hidden;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await sleep(100);

    // 6. Своя подборка: кнопка «Изменить» открывает окно с названием.
    document.querySelector('#playlist-nav [data-playlist="вайб"]').click();
    await sleep(400);
    out.editButtonVisible = !document.querySelector('#playlist-edit').hidden;
    document.querySelector('#playlist-edit').click();
    await sleep(200);
    out.editDialogOpen = Boolean(document.querySelector('#edit-playlist-name'));
    out.editDialogValue = document.querySelector('#edit-playlist-name')?.value || '';
    document.querySelector('[data-edit-cancel]').click();
    await sleep(100);
    out.editDialogClosed = !document.querySelector('#edit-playlist-name');

    return JSON.stringify(out);
  })()`);
  console.log('RESULT ' + result);
  console.log('CONSOLE ' + JSON.stringify(consoleErrors));
  app.quit();
  // Процесс Electron может не выйти из-за висящих обработчиков — завершаем явно.
  setTimeout(() => process.exit(0), 1500).unref();
});
