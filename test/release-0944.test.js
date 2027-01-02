'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('0.9.44: у кнопок «Сейчас играет» только иконки — подписи не переносятся', async () => {
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  // Подписей-слов внутри кнопок больше нет, но подсказки остались.
  assert.doesNotMatch(html, /class="current-action-label"/);
  assert.doesNotMatch(html, /id="current-add-playlist"[^>]*>.*?<\/svg><span>/);
  assert.match(html, /id="current-add-playlist"[^>]*title="Добавить в плейлист"[^>]*aria-label="Добавить в плейлист"/);
  assert.match(html, /id="current-toggle-my-music"[^>]*aria-label="Добавить в «Мою музыку»"/);
  assert.match(html, /id="current-locate"[^>]*aria-label="Перейти к текущему треку в списке"/);
  // Рендерер больше не пишет слова в кнопки — только title/aria-label.
  assert.doesNotMatch(renderer, /current-action-label/);
  assert.match(renderer, /myButton\.setAttribute\('aria-label', myButton\.title\);/);
  // Кнопки-значки одного размера, в том числе в маленьком плеере.
  assert.match(css, /\.current-action \{ display:inline-flex; align-items:center; justify-content:center; width:34px; height:34px; padding:0;/);
  assert.match(css, /body\.mini \.current-action \{ width:30px; height:30px; \}/);
});

test('0.9.44: «К треку» подсвечивает именно играющий трек и не оставляет старую подсветку', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');

  // Подсветка снимается, когда трек сменился (следующий, очередь, Микс).
  assert.match(renderer, /function clearLocatedHighlight\(\)/);
  assert.match(renderer, /if \(state\.locatedId && state\.locatedId !== track\.id\) clearLocatedHighlight\(\);/);
  assert.match(renderer, /goToCurrentTrack\.timer = setTimeout\(clearLocatedHighlight, 2400\);/);

  // Играющая строка ищется только в списках, а не в карточках «Главной».
  assert.match(renderer, /#track-list \.track-row\.playing, #mix-list \.track-row\.playing/);
  assert.match(renderer, /const row = document\.querySelector\(`#track-list \[data-track-id="\$\{id\}"\], #mix-list \[data-track-id="\$\{id\}"\]`\);/);

  // Строка трека ищется сначала по id: дубль-файл с тем же ключом не перебьёт.
  assert.match(renderer, /let index = list\.findIndex\(\(item\) => item\.id === track\.id\);\s*if \(index === -1 && track\.key\) index = list\.findIndex\(\(item\) => item\.key === track\.key\);/);

  // Трек Микса всегда листается по Миксу: «следующий» не уезжает в «Мою музыку».
  assert.match(renderer, /if \(track\.mix && !state\.contextTracks\.some\(\(item\) => item\.mix\)\) \{\s*state\.contextTracks = \[\.\.\.state\.mix\.tracks\];/);
});
