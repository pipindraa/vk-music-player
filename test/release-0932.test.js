'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('подборки: порядок треков как в ВК и своя сортировка', async () => {
  const library = await fs.readFile(path.join(root, 'music-library.js'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');

  // База отдаёт интерфейсу trackIds в порядке ВК (а не теряет его).
  assert.match(library, /trackIds: Array\.isArray\(playlist\.trackIds\) \? \[\.\.\.playlist\.trackIds\] : \[\]/);
  // В подборке по умолчанию — «Как в ВК»: сортируем по trackIds подборки.
  assert.match(renderer, /playlistSort: localStorage\.getItem\('playlistSortMode'\) \|\| 'vk'/);
  assert.match(renderer, /function currentSort\(\)/);
  assert.match(renderer, /const order = new Map\(\(info\?\.trackIds \|\| \[\]\)\.map\(\(key, index\) => \[key, index\]\)\)/);
  assert.match(renderer, /function playlistTracksInOrder\(name\)/);
  assert.match(renderer, /SORT_LABELS = \{ vk: 'Как в ВК'/);
  // Свой выпадающий список сортировки вместо системного <select>.
  assert.match(html, /id="sort-select-button"/);
  assert.match(html, /id="sort-select-menu"/);
  assert.match(html, /data-sort-value="vk"/);
  assert.match(html, /Как в ВК/);
  assert.doesNotMatch(html, /<select id="sort-select"/);
});

test('ВК: аккуратные запросы без лишней нагрузки на аккаунт', async () => {
  const sync = await fs.readFile(path.join(root, 'vk-sync.js'), 'utf8');
  const login = await fs.readFile(path.join(root, 'vk-login.js'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');

  // API получает браузерный User-Agent, а не «MoyaMuzyka/1.0», и паузы между запросами.
  assert.match(sync, /const UA = 'Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/);
  assert.doesNotMatch(sync, /MoyaMuzyka\/1\.0/);
  assert.match(sync, /API_MIN_INTERVAL_MS = 900/);
  assert.match(sync, /if \(isWebApi\)/);
  assert.match(sync, /WEB_API_URL = 'https:\/\/web\.api\.vk\.ru\/method\/'/);
  assert.match(sync, /url\.searchParams\.set\('client_id', '6287487'\)/);
  assert.match(sync, /url\.searchParams\.set\('v', '5\.289'\)/);
  assert.match(sync, /await fetchWithTimeout\(url\.toString\(\), options, REQUEST_TIMEOUT_MS, signal, fetchImpl\)/);
  assert.match(login, /this\.httpFetch/);
  assert.doesNotMatch(login, /MoyaMuzyka\/1\.0/);
  assert.match(login, /sec-fetch-site/);
  // Окно входа не дёргает web_token каждые 1.8 секунды.
  assert.match(login, /Date\.now\(\) - lastCheck < 5000/);
  assert.match(login, /setInterval\(\(\) => \{ if \(!win\.isDestroyed\(\)\) check\(\); \}, 5000\)/);
  assert.doesNotMatch(login, /\}, 1800\)/);
  // Автосинхронизация при запуске — не чаще раза в 3 часа.
  assert.match(main, /Date\.now\(\) - lastAt < 3 \* 60 \* 60_000/);
  assert.match(main, /runVkSync\(\{ downloadFiles: true, playlists: false \}\)/);
});

test('интерфейс 0.9.32: подборки, иконки, обложки, сортировка, скроллбары и иконка приложения', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const ico = await fs.stat(path.join(root, 'build', 'icon.ico'));

  // Плитки подборок: при наведении — изменить, слушать, перемешать.
  assert.match(renderer, /function playlistTileMarkup\(playlist\)/);
  assert.match(renderer, /data-playlist-action="edit"/);
  assert.match(renderer, /data-playlist-action="play"/);
  assert.match(renderer, /data-playlist-action="shuffle"/);
  assert.match(renderer, /playListAction|data-playlist-action/);
  assert.match(renderer, /playCollection\(list, kind === 'shuffle'\)/);
  assert.match(css, /\.tile-hover\s*\{/);
  assert.match(css, /\.tile-action-play\s*\{/);
  assert.match(css, /\.playlist-tile:hover \.tile-action/);

  // Убраны подсказка о перетаскивании, крестик очереди и кнопка смены темы.
  assert.doesNotMatch(html, /Перетаскивайте плитки/);
  assert.doesNotMatch(html, /page-hint/);
  assert.doesNotMatch(html, /id="clear-queue"/);
  assert.doesNotMatch(html, /id="theme-toggle"/);
  assert.doesNotMatch(html, /id="mini-theme"/);
  assert.doesNotMatch(renderer, /#clear-queue/);
  assert.doesNotMatch(renderer, /#theme-toggle'\)\.addEventListener/);
  assert.doesNotMatch(renderer, /#mini-theme'\)\?\.addEventListener/);

  // Поиск: SVG-лупа и Ctrl+F вместо Ctrl+K.
  assert.match(html, /class="search-icon"/);
  assert.match(html, /<kbd>Ctrl F<\/kbd>/);
  assert.doesNotMatch(html, /Ctrl K|⌕/);
  assert.match(renderer, /event\.key\.toLowerCase\(\) === 'f'/);
  assert.doesNotMatch(renderer, /event\.key\.toLowerCase\(\) === 'k'/);

  // Иконки действий с треком — SVG, корзина заметная и красная.
  assert.match(renderer, /track-action track-action-reveal/);
  assert.match(renderer, /track-action track-action-delete/);
  assert.match(renderer, /track-action track-action-add/);
  assert.doesNotMatch(renderer, /📂|🗑/);
  assert.match(css, /\.track-actions \.track-action-delete\s*\{[^}]*color:#ff9b9b/);
  assert.match(css, /\.track-actions button svg\s*\{[^}]*width:18px/);

  // Громкость: нормальные SVG-иконки и в плеере, и в сторис.
  assert.match(html, /class="volume-icon"/);
  assert.match(html, /class="volume-icon volume-icon-high"/);
  assert.match(css, /\.volume-icon\s*\{/);
  assert.match(html, /class="story-sound-on"/);
  assert.match(html, /class="story-sound-off"/);
  assert.match(renderer, /button\.classList\.toggle\('sound-off', !on\)/);
  assert.doesNotMatch(html, /🔊|🔇|⌁/);

  // Кнопки ВК разнесены, а не слиплись.
  assert.match(css, /\.vk-pick,\.vk-cancel,\.vk-primary\{[^}]*margin-top:8px/);

  // Сгенерированные обложки вместо буквы на однотонном фоне.
  assert.match(renderer, /function generatedCoverUrl\(seed\)/);
  assert.match(renderer, /function generatedCoverMarkup\(seed\)/);
  assert.match(renderer, /GENERATED_COVER_PALETTES/);
  assert.match(renderer, /const variant = Math\.floor\(hash \/ GENERATED_COVER_PALETTES\.length\) % 6/);
  assert.match(renderer, /variant === 4/);
  assert.match(renderer, /art-placeholder art-generated/);
  assert.match(renderer, /generatedCoverMarkup\(`track:/);
  assert.match(renderer, /generatedCoverMarkup\(`playlist:/);
  assert.match(renderer, /generatedCoverMarkup\(`artist:/);
  assert.match(css, /\.generated-cover\s*\{/);

  // Кастомные скроллбары.
  assert.match(css, /::-webkit-scrollbar\s*\{/);
  assert.match(css, /::-webkit-scrollbar-thumb\s*\{/);
  assert.match(css, /::-webkit-scrollbar-thumb:hover/);
  assert.match(css, /scrollbar-color:color-mix/);

  // Иконка приложения и настройка сборки.
  assert.ok(ico.size > 10_000, 'build/icon.ico должен существовать');
  assert.equal(pkg.build.win.icon, 'build/icon.ico');
  assert.match(css, /\.custom-select-menu\s*\{/);
  assert.match(css, /@keyframes sortMenuIn/);
});
