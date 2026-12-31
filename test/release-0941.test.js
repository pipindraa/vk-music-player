'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { VkMix, mixTitleOf } = require('../vk-mix');

test('0.9.41: заголовок-кнопка «Настроить VK Микс» не показывается как название микса', () => {
  assert.equal(mixTitleOf({ settings: { title: 'Настроить VK Микс' } }), '');
  assert.equal(mixTitleOf({ settings: { title: 'Configure VK Mix' } }), '');
  assert.equal(mixTitleOf({ settings: { title: 'Микс дня' } }), 'Микс дня');
  assert.equal(mixTitleOf({ settings: { title: '  Микс для вас  ' } }), 'Микс для вас');
});

test('0.9.41: заголовок микса просим параллельно с порцией и не ждём его, если он не нужен', async () => {
  const calls = [];
  let releaseSettings = null;
  const mix = new VkMix({
    token: 't',
    deviceId: 'd',
    apiCall: async (method, params) => {
      calls.push({ method, params });
      if (method === 'audio.getStreamMixSettings') {
        // Настройки «зависают», пока не придёт порция: если бы порция ждала
        // заголовок, промис не разрешился бы до releaseSettings.
        return new Promise((resolve) => { releaseSettings = () => resolve({ settings: { title: 'Микс для вас' } }); });
      }
      if (method === 'audio.getStreamMixAudios') {
        if (releaseSettings) releaseSettings();
        return [{ id: 10, owner_id: 7, artist: 'A', title: 'Song', url: 'https://cdn/a.mp3' }];
      }
      return [];
    },
  });
  const portion = await mix.fetchPortion({ append: 0, count: 20, withTitle: true });
  assert.equal(portion.title, 'Микс для вас');
  assert.equal(portion.tracks.length, 1);
  assert.deepEqual(calls.map((call) => call.method), ['audio.getStreamMixSettings', 'audio.getStreamMixAudios']);

  // Ошибка настроек не должна ломать порцию: заголовок — украшение.
  const broken = new VkMix({
    token: 't',
    deviceId: 'd',
    apiCall: async (method) => {
      if (method === 'audio.getStreamMixSettings') throw new Error('internal error');
      return [{ id: 11, owner_id: 7, artist: 'A', title: 'Song 2', url: 'https://cdn/b.mp3' }];
    },
  });
  const ok = await broken.fetchPortion({ append: 1, count: 20, withTitle: true });
  assert.equal(ok.title, '');
  assert.equal(ok.tracks.length, 1);
});

test('0.9.41: Микс собирает горсть из нескольких маленьких порций и растёт при «Ещё треки»', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const vkMix = await fs.readFile(path.join(root, 'vk-mix.js'), 'utf8');

  // ВК отдаёт общий микс по 2–3 трека и отвечает «internal error» на append 2+.
  // Renderer просит несколько порций подряд, чередуя рабочие номера 0 и 1,
  // и показывает каждый кусок сразу, не дожидаясь остальных.
  assert.match(renderer, /const MIX_LOAD_TARGET = \d+;/);
  assert.match(renderer, /const MIX_LOAD_CALLS = \d+;/);
  assert.match(renderer, /const append = calls % 2;/);
  assert.match(renderer, /while \(calls < MIX_LOAD_CALLS && added < MIX_LOAD_TARGET\)/);
  assert.match(renderer, /state\.mix\.tracks\.push\(\.\.\.fresh\);/);
  assert.match(renderer, /if \(state\.view === 'mix'\) \{\s*renderMix\(\);\s*updateHeader\(mixTracks\(\)\);/);
  // Заголовок — только на первом запросе после сброса, а не на каждой порции.
  assert.match(renderer, /withTitle: reset && calls === 1/);
  assert.match(main, /withTitle: payload\?\.withTitle === undefined \? !append : Boolean\(payload\.withTitle\)/);
  // В main.js порция по-прежнему одна; сборка — забота renderer.
  assert.match(vkMix, /async fetchPortion\(/);

  // «Ещё треки» не гаснет навсегда из-за одной пустой порции.
  assert.match(renderer, /if \(!fresh\.length\) \{ last = \{ state: 'ok', empty: true \}; break; \}/);
  assert.match(renderer, /state\.mix\.empty \? 'Треки закончились' : '＋ Ещё треки'/);

  // Бесконечный поток без пауз: следующая порция просится заранее, пока играет
  // предпоследние треки, и continueMix дожидается уже идущей загрузки.
  assert.match(renderer, /function prefetchMix\(/);
  assert.match(renderer, /if \(track\.mix\) \{\s*prefetchMix\(\);\s*prefetchMixAudio\(\);\s*\}/);
  assert.match(renderer, /let mixLoadPromise = null;/);
  assert.match(renderer, /if \(mixLoadPromise\) return mixLoadPromise;/);
  assert.match(renderer, /function loadMixPortions\(/);
});

test('0.9.41: шестерёнка ВК открывает окно аккаунта, выход — только кнопкой с подтверждением', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');
  const html = await fs.readFile(path.join(root, 'src', 'index.html'), 'utf8');
  const css = await fs.readFile(path.join(root, 'src', 'styles.css'), 'utf8');

  // Клик по шестерёнке больше не выходит из ВК молча.
  assert.match(renderer, /\$\('#vk-connect'\)\?\.addEventListener\('click', \(\) => \{\s*if \(state\.vk\.blocked\) \{ restoreVkAccess\(\); return; \}\s*openVkModal\(\);\s*\}\);/);
  assert.doesNotMatch(renderer, /if \(state\.vk\.hasToken\) logoutVk\(\);/);
  assert.match(renderer, /connect\.title = 'Аккаунт ВК';/);

  // В окне ВК — строка аккаунта и отдельная кнопка «Выйти из ВК».
  assert.match(html, /id="vk-account-row"/);
  assert.match(html, /id="vk-account-state"/);
  assert.match(html, /id="vk-account-logout"[^>]*>Выйти из ВК<\/button>/);
  assert.match(css, /\.vk-account-row \{/);
  assert.match(renderer, /accountRow\.hidden = !state\.vk\.hasToken;/);
  assert.match(renderer, /\$\('#vk-account-logout'\)\?\.addEventListener\('click', logoutVk\);/);

  // Выход спрашивает подтверждение и ничего не делает при отказе.
  assert.match(renderer, /async function logoutVk\(\) \{\s*\/\/[^\n]*\n\s*if \(state\.vk\.hasToken\) \{\s*const ok = await confirmDialog\(\{\s*title: 'Выйти из ВК\?',[\s\S]*?if \(!ok\) return;\s*\}\s*await window\.musicAPI\.vkLogout\?\.\(\);/);
});
