'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('итоги года — событие-сторис, а не постоянная вкладка', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  // В меню и на страницах больше нет постоянного раздела «Итоги года».
  assert.doesNotMatch(html, /data-view="year"/);
  assert.doesNotMatch(html, /id="year-page"/);
  assert.doesNotMatch(renderer, /renderYearPage|year-page|year-tabs/);

  // Зато есть карточка-приглашение на главной и окно-сторис.
  assert.match(html, /id="year-promo"/);
  assert.match(html, /id="year-story"/);
  assert.match(html, /id="year-story-progress"/);
  assert.match(renderer, /function renderYearPromo\(\)/);
  assert.match(renderer, /function openYearStory\(/);
  assert.match(renderer, /function buildYearStorySlides\(report\)/);
  assert.match(renderer, /function closeYearStory\(/);
  assert.match(renderer, /function storyNavigate\(/);
  assert.match(renderer, /setInterval\(yearStoryTick/);
  assert.match(css, /\.year-story-card/);
  assert.match(css, /\.year-promo\s*\{/);

  // Карточка на главной обновляется вместе с главной и не показывается без данных.
  assert.match(renderer, /renderHomeStats\(\);\s*\n\s*renderYearPromo\(\);/);
  assert.match(renderer, /promo\.hidden = true;/);
});

test('в сторис есть все главные слайды года', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  assert.match(renderer, /ТРЕК ГОДА/);
  assert.match(renderer, /ТОП ТРЕКОВ/);
  assert.match(renderer, /ИСПОЛНИТЕЛЬ ГОДА/);
  assert.match(renderer, /ЛЮБИМАЯ ПОДБОРКА/);
  assert.match(renderer, /ПРИКОЛЫ ГОДА/);
  assert.match(renderer, /ПО МЕСЯЦАМ/);
  assert.match(renderer, /data-story-action="replay"/);
});

test('сторис: живое оформление, анимации и фоновая музыка', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  // Разметка: звук, «сейчас играет», фон и летящие нотки.
  assert.match(html, /id="year-story-sound"/);
  assert.match(html, /id="year-story-now"/);
  assert.match(html, /id="year-story-now-text"/);
  assert.match(html, /class="year-story-bg"/);
  assert.match(html, /class="year-story-fx"/);

  // Любимый трек исполнителя и подборки считается в отчёте.
  assert.match(renderer, /favorite: null/);
  assert.match(renderer, /entry\.favorite = \{ track, plays \}/);
  assert.match(renderer, /playlistFavorites/);
  assert.match(renderer, /favorite: playlistFavorites\.get\(name\) \|\| null/);

  // Саундтрек идёт непрерывными блоками по типу слайда, числа набегают.
  assert.match(renderer, /blockForKind/);
  assert.match(renderer, /usedSoundKeys/);
  assert.match(renderer, /storyIntroSound\(\)/);
  assert.match(renderer, /data-count=/);
  assert.match(renderer, /любимый трек у тебя/);
  assert.match(renderer, /function yearFactGlyph\(/);
  assert.match(renderer, /function yearFactIcon\(/);
  assert.match(renderer, /function storyFactArtMarkup\(/);
  assert.match(renderer, /year-story-fact-collage/);
  assert.match(renderer, /topDay\.tracks/);
  assert.match(renderer, /function playStorySound\(/);
  assert.match(renderer, /function stopStorySound\(/);
  assert.match(renderer, /function toggleStorySound\(/);
  assert.match(renderer, /function startStoryCounters\(/);
  assert.match(renderer, /yearStorySound/);
  assert.match(renderer, /loop = true/);
  assert.match(renderer, /closeYearStory\(\{ resumeMain: false \}\)/);
  assert.match(renderer, /resumeMain/);

  // Оформление: дрейфующие пятна, нотки, каскад, рост столбиков, пульс «Новое».
  assert.match(css, /\.year-story-bg i/);
  assert.match(css, /@keyframes storyDrift1/);
  assert.match(css, /@keyframes storyNote/);
  assert.match(css, /@keyframes storyRise/);
  assert.match(css, /@keyframes storyBarGrow/);
  assert.match(css, /@keyframes storyEq/);
  assert.match(css, /\.year-story-card\.paused/);
  assert.match(css, /@keyframes promoPulse/);
  assert.match(css, /\.year-story-now\s*\{/);
  assert.match(css, /\.year-story-fav\s*\{/);
});

test('итоги года 0.9.30: интрига в саундтреке, плитки-бенто, плашка и без сносок', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  // На интро — нейтральная мелодия, а не трек года; дальше блоки по слайдам.
  const blockDefs = renderer.slice(renderer.indexOf('const blockForKind = {'), renderer.indexOf('const usedSoundKeys = new Set()'));
  assert.match(blockDefs, /intro: introTrack/);
  assert.match(blockDefs, /numbers: introTrack/);
  assert.match(blockDefs, /track: topTrack \|\| artistFav \|\| playlistFav \|\| introTrack/);
  assert.match(blockDefs, /artist: artistFav \|\| topTrack/);
  assert.match(blockDefs, /playlist: playlistFav \|\| artistFav/);
  assert.doesNotMatch(renderer, /sound: topTrack,/);
  assert.doesNotMatch(renderer, /sound: fallbackSound,/);

  // Мьют ставит трек на паузу и не сбрасывает позицию.
  const toggleBlock = renderer.slice(renderer.indexOf('function toggleStorySound('), renderer.indexOf('function clearStoryCounters('));
  assert.match(toggleBlock, /storyPlayer\.audio\.pause\(\)/);
  assert.doesNotMatch(toggleBlock, /stopStorySound\(\{ hard: true \}\)/);
  assert.match(toggleBlock, /storyPlayer\.key === key/);
  const playBlock = renderer.slice(renderer.indexOf('function playStorySound('), renderer.indexOf('function toggleStorySound('));
  assert.match(playBlock, /if \(!storySoundOn\(\)\) \{\s*\n\s*if \(storyPlayer\.audio\) storyPlayer\.audio\.pause\(\);/);

  // Плитки-бенто с цветными глифами и коллажем.
  assert.match(renderer, /function yearFactGlyph\(/);
  assert.match(renderer, /viewBox="0 0 48 48"/);
  assert.match(renderer, /year-story-tile-icon/);
  assert.match(renderer, /year-story-fact kind-\$\{fact\.type \|\| 'day'\}/);
  assert.match(renderer, /hero/);
  assert.doesNotMatch(renderer, /🔥|🎤|⏰|📅|⚡|📊/);
  assert.match(css, /\.year-story-tile-icon\s*\{/);
  assert.match(css, /@keyframes storyTileIn/);
  assert.match(css, /@keyframes storyTileInAlt/);
  assert.match(css, /@keyframes storyIconWiggle/);
  assert.match(css, /@keyframes storyTileSheen/);
  assert.match(css, /@keyframes storyCoverPop/);
  assert.match(css, /\.kind-day\s*\{/);
  assert.match(css, /\.kind-heart\s*\{/);
  assert.match(css, /grid-template-columns:repeat\(2, minmax\(0, 1fr\)\)/);

  // «2026» не обрезается: размер от ширины слайда через container query.
  assert.match(css, /container-type:inline-size/);
  assert.match(css, /\.year-story-giant-year\s*\{[^}]*cqw/);
  assert.match(css, /@keyframes storyYearIn/);

  // Плавающая плашка на любой вкладке: показывается, пока не закроют или не откроют.
  assert.match(html, /id="year-toast"/);
  assert.match(html, /id="year-toast-open"/);
  assert.match(html, /id="year-toast-close"/);
  assert.match(renderer, /function renderYearToast\(/);
  assert.match(renderer, /function dismissYearToast\(/);
  assert.match(renderer, /yearStoryDismissed:\$\{year\}/);
  assert.match(renderer, /syncNavState\(\);\s*\n\s*renderYearToast\(\);/);
  const openStory = renderer.slice(renderer.indexOf('function openYearStory('), renderer.indexOf('function closeYearStory('));
  assert.match(openStory, /renderYearToast\(\)/);
  assert.match(css, /\.year-toast\s*\{/);
  assert.match(css, /\.year-toast\[hidden\]/);
  assert.match(css, /body\.mini \.year-toast/);
  assert.match(css, /@keyframes yearToastIn/);

  // Подписи «оценка по длительности треков» больше нигде нет.
  assert.doesNotMatch(renderer, /оценка по длительности|year-story-footnote/);
  assert.doesNotMatch(css, /\.year-story-footnote/);
  assert.match(renderer, /estimated,/);

  // Больше анимаций появления.
  assert.match(css, /@keyframes storyBtnSheen/);
  assert.match(css, /@keyframes storyBadgeIn/);
  assert.match(css, /@keyframes storyNumIn/);
  assert.match(css, /\.year-story-card\.paused \.year-story-tile-icon/);
});

test('итоги года 0.9.31: нейтральное интро, блоки по слайдам, центр и анимации без кружков', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');
  const intro = await fs.stat(path.join(root, 'src', 'assets', 'story-intro.mp3'));

  // Нейтральная мелодия лежит в приложении и звучит только на интро.
  assert.ok(intro.size > 100 * 1024, 'интро-мелодия должна быть в assets');
  assert.match(renderer, /function storyIntroSound\(\)/);
  assert.match(renderer, /assets\/story-intro\.mp3/);
  assert.match(renderer, /key: 'story-intro'/);
  assert.match(renderer, /intro: introTrack/);
  assert.match(renderer, /numbers: introTrack/);

  // На каждом слайде свой kind, и звук совпадает с тем, что на экране.
  assert.match(renderer, /host\.dataset\.kind = slide\.kind/);
  for (const kind of ['intro', 'numbers', 'track', 'top', 'artist', 'playlist', 'facts', 'months', 'final']) {
    assert.match(renderer, new RegExp(`kind: '${kind}'`));
  }
  const assign = renderer.slice(renderer.indexOf('return slides.map((slide) => {'), renderer.indexOf('function storyIntroSound()'));
  assert.match(assign, /blockForKind\[slide\.kind\]/);
  assert.match(assign, /usedSoundKeys\.has\(key\)/);
  assert.match(assign, /sound: currentSound/);

  // Содержимое центрируется по вертикали, а не прижато к верху.
  assert.match(css, /\.year-story-inner\s*\{[^}]*min-height:0;[^}]*margin:auto 0;/);
  assert.doesNotMatch(css, /\.year-story-inner\s*\{[^}]*min-height:100%/);

  // Кружки-кольца вокруг обложек убраны.
  assert.doesNotMatch(css, /storyRing/);
  assert.doesNotMatch(css, /year-story-artwrap::after/);
  assert.doesNotMatch(css, /year-story-cover-wrap::after/);

  // На каждой странице — своя анимация появления.
  for (const keyframe of ['storyKickerIn', 'storyTitleIn', 'storyCoverIn', 'storyRowInLeft', 'storyRowInRight', 'storyFavIn', 'storyBtnPop', 'storyVibeIn', 'storyArtPop', 'storyNumWideIn']) {
    assert.match(css, new RegExp(`@keyframes ${keyframe}`));
  }
  assert.match(css, /\[data-kind="intro"\] \.year-story-headline/);
  assert.match(css, /\[data-kind="numbers"\] \.year-story-num\.wide/);
  assert.match(css, /\[data-kind="track"\] \.year-story-inner > \.year-story-artwrap/);
  assert.match(css, /\[data-kind="top"\] \.year-story-row:nth-child\(even\)/);
  assert.match(css, /\[data-kind="artist"\] \.year-story-fav/);
  assert.match(css, /\[data-kind="playlist"\] \.year-story-inner > \.year-story-cover-wrap/);
  assert.match(css, /\[data-kind="final"\] \.year-story-vibe/);
  assert.match(css, /\.year-story-card\.paused \.year-story-row-art/);
});
