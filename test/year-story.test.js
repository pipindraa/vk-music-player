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
