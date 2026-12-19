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

  // На каждом слайде свой звук, числа набегают, есть подписи «любимый трек».
  assert.match(renderer, /sound: topTrack/);
  assert.match(renderer, /sound: artistFav \|\| topTrack/);
  assert.match(renderer, /sound: playlistFav \|\| fallbackSound/);
  assert.match(renderer, /data-count=/);
  assert.match(renderer, /любимый трек у тебя/);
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
