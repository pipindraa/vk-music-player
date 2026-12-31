'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { PlaylistStore, keyFor } = require('../playlists');

async function makeStore(playlists = []) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-playlist-0943-'));
  const library = path.join(userData, 'library');
  await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
  await fs.writeFile(
    path.join(userData, 'playlists.json'),
    JSON.stringify({ version: 2, playlists: playlists.map((item) => ({ trackIds: [], ...item })) }),
    'utf8',
  );
  return { store: new PlaylistStore({ libraryRoot: library, userDataDir: userData }), userData };
}

test('0.9.43: своя подборка из ВК снова редактируемая — видна в «В плейлист»', async () => {
  const { store, userData } = await makeStore([
    // Старая база: своя подборка из ВК лежала только для чтения.
    { name: 'sc', editable: false, vkId: 59, trackIds: [keyFor('artist', 'one')] },
    { name: 'asd', editable: false, vkId: 49, trackIds: [] },
  ]);
  try {
    // В ВК в свою подборку добавили ещё трек.
    await store.syncFromVk('sc', [keyFor('artist', 'one'), keyFor('artist', 'two')], { vkId: 59, mine: true });
    const sc = (await store.state()).playlists.find((item) => item.name === 'sc');
    assert.equal(sc.editable, true, 'своя подборка должна стать редактируемой');
    assert.equal(sc.mine, true);
    // Состав дополняется, старые ключи не теряются.
    assert.deepEqual(sc.trackIds, [keyFor('artist', 'one'), keyFor('artist', 'two')]);

    // Чужая подборка остаётся только для чтения.
    await store.syncFromVk('asd', [keyFor('artist', 'one')], { vkId: 49, mine: false });
    const asd = (await store.state()).playlists.find((item) => item.name === 'asd');
    assert.equal(asd.editable, false);

    // В свою подборку можно класть треки из плеера.
    const added = await store.addKeys('sc', [keyFor('artist', 'three')]);
    assert.equal(added.added, 1);
  } finally {
    await fs.rm(userData, { recursive: true, force: true });
  }
});

test('0.9.43: ensure() делает новую свою подборку ВК редактируемой, чужую — нет', async () => {
  const { store, userData } = await makeStore();
  try {
    await store.ensure('новая', { keys: [], meta: { vkId: 70, mine: true } });
    await store.ensure('чужая', { keys: [], meta: { vkId: 71, mine: false } });
    const state = await store.state();
    const own = state.playlists.find((item) => item.name === 'новая');
    const foreign = state.playlists.find((item) => item.name === 'чужая');
    assert.equal(own.editable, true);
    assert.equal(own.mine, true);
    assert.equal(foreign.editable, false);
  } finally {
    await fs.rm(userData, { recursive: true, force: true });
  }
});

test('0.9.43: подборки ВК подтягиваются сами (список + состав своих) и без перезапуска', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /async function rememberVkList\(/);
  assert.match(main, /async function refreshVkPlaylistsMeta\(/);
  // Новая своя подборка создаётся, а чужие пустые плитки не плодятся.
  assert.match(main, /if \(!known && info\.mine !== true\) continue;/);
  // Снятые галочкой подборки не возвращаются.
  assert.match(main, /if \(off\.has\(info\.key\) \|\| off\.has\(String\(info\.vkId\)\)\) continue;/);
  // Состав своих подборок догружается запросом, файлы не качаются.
  assert.match(main, /const keys = \[\.\.\.new Set\(items\.map\(\(item\) => keyOf\(item\.artist, item\.title\)\)\.filter\(Boolean\)\)\];/);
  // Запуск: список подборок обновляется при каждом старте.
  assert.match(main, /refreshVkPlaylistsMeta\(resolved\.token, resolved\.userId, libraryRoot\)/);
  // Возврат в окно: подтягиваем новые подборки, но не чаще раза в 5 минут.
  assert.match(main, /app\.on\('browser-window-focus',[\s\S]*?5 \* 60_000[\s\S]*?refreshVkPlaylistsMeta\(/);
  // keyOf экспортируется из vk-sync.
  const sync = await fs.readFile(path.join(root, 'vk-sync.js'), 'utf8');
  assert.match(sync, /audioId,\n  keyOf,/);
});

test('0.9.43: кнопка «К треку» показывает играющий трек в списке', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  assert.match(html, /id="current-locate"/);
  assert.match(renderer, /function findRenderedRow\(track\)/);
  assert.match(renderer, /function goToCurrentTrack\(\)/);
  assert.match(renderer, /#current-locate'\)\?\.addEventListener\('click', goToCurrentTrack\)/);
  // Строки рисуются порциями: дорисовываем до нужной.
  assert.match(renderer, /while \(state\.renderedCount <= index && state\.renderedCount < list\.length\) appendTracksChunk\(\);/);
  // Трек Микса ищется в #mix-list, обычный — в #track-list.
  assert.match(renderer, /#mix-list \[data-track-id=/);
  assert.match(renderer, /#track-list \[data-track-id=/);
  // Прокрутка к центру (своя анимация) и подсветка строки.
  assert.match(renderer, /function scrollRowToCenter\(row\)/);
  assert.match(renderer, /scroller\.scrollTop = from \+ \(target - from\) \* eased;/);
  assert.match(renderer, /scrollRowToCenter\(row\);/);
  assert.match(css, /\.track-row\.located/);
});
