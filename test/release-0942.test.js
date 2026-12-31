'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const { VkMix } = require('../vk-mix');
const { loadMyMusic } = require('../my-music');

const MP3 = Buffer.alloc(30000, 5);

function audioResponse(data) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => (Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(JSON.stringify(data))),
  };
}

test('0.9.42: трек из Микса для плейлиста скачивается в библиотеку, но не в «Мою музыку»', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vk-mix-playlist-'));
  try {
    const library = path.join(dir, 'library');
    const userData = path.join(dir, 'userdata');
    await fs.mkdir(path.join(library, 'Моя музыка'), { recursive: true });
    await fs.mkdir(userData, { recursive: true });
    let downloads = 0;
    const mix = new VkMix({
      token: 't',
      deviceId: 'd',
      libraryRoot: library,
      userDataDir: userData,
      fetchImpl: async () => { downloads += 1; return audioResponse(MP3); },
    });
    const track = { ownerId: 7, audioId: 5, artist: 'Kino', title: 'Zvezda po imeni Solntse', url: 'https://cdn/a.mp3' };

    const result = await mix.downloadTrack(track, { addToMyMusic: false });
    assert.equal(result.state, 'ok');
    assert.equal(downloads, 1);
    assert.equal(result.file, path.join(library, 'Моя музыка', 'Kino - Zvezda po imeni Solntse.mp3'));
    assert.equal((await fs.readFile(result.file)).length, MP3.length);
    // Файл в библиотеке есть, а в my-music.json его ключа нет.
    assert.ok(result.key);
    assert.equal((await loadMyMusic(userData)).keys.includes(result.key), false);

    // По умолчанию (сердечко) ключ в «Мою музыку» по-прежнему дописывается.
    const saved = await mix.downloadTrack({ ...track, audioId: 6, title: 'Gruppa Krovi' });
    assert.equal(saved.state, 'ok');
    assert.equal((await loadMyMusic(userData)).keys.includes(saved.key), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('0.9.42: main.js передаёт в vk-mix-save флаг «не в Мою музыку»', async () => {
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /const myMusic = payload\?\.myMusic !== false;/);
  assert.match(main, /mix\.downloadTrack\(track, \{ addToMyMusic: myMusic \}\)/);
});

test('0.9.42: трек Микса кладётся в плейлист без «Моей музыки», сердечко убирает из «Моей музыки»', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');

  // Трек Микса ищется и в библиотеке, и в списке микса.
  assert.match(renderer, /function findMixTrack\(id\) \{\s*return state\.mix\.tracks\.find\(\(track\) => track\.id === id\) \|\| null;/);
  assert.match(renderer, /function findAnyTrack\(id\) \{\s*return findTrack\(id\) \|\| findMixTrack\(id\);/);
  assert.match(renderer, /function openPlaylistMenu\(\{ trackIds = \[\], anchor = null \} = \{\}\) \{[\s\S]*?const track = findAnyTrack\(ids\[0\]\);/);
  assert.match(renderer, /const track = findAnyTrack\(state\.playlistMenu\.trackId\);\s*if \(!track\) return;[\s\S]{0,900}?const member = playlistMember\(name, track\);/);

  // Добавление в плейлист: файл из Микса сначала скачивается (myMusic: false),
  // и только потом ключ пишется в подборку.
  assert.match(renderer, /async function ensureMixTrackFile\(track\) \{/);
  assert.match(renderer, /myMusic: false,/);
  assert.match(renderer, /if \(!member && track\.mix && !mixHasFile\(track\)\) \{[\s\S]*?ensureMixTrackFile\(track\)[\s\S]*?window\.musicAPI\.addToPlaylist\(name, \[track\.key\]\)/);
  assert.match(renderer, /const tracks = \[\.\.\.state\.pick\.selected\]\.map\(\(id\) => findAnyTrack\(id\)\)\.filter\(Boolean\);/);
  assert.match(renderer, /tracks\.filter\(\(item\) => item\.mix && item\.key && !mixHasFile\(item\)\)/);

  // В панели «Сейчас играет» и в строке микса есть «В плейлист».
  assert.match(renderer, /addButton\.disabled = !track;/);
  assert.doesNotMatch(renderer, /if \(state\.current\.mix\) \{\s*showToast\('Сначала сохраните трек/);
  assert.match(renderer, /data-mix-add="\$\{escapeHtml\(track\.id\)\}"/);
  assert.match(renderer, /const add = event\.target\.closest\('\[data-mix-add\]'\);\s*if \(add\) \{ openPlaylistMenu\(\{ trackIds: \[add\.dataset\.mixAdd\], anchor: add \}\); return; \}/);

  // Сердечко Микса — переключатель: сохранённый трек можно убрать из «Моей
  // музыки» (файл остаётся), а если файл уже в библиотеке — только пометить.
  assert.match(renderer, /function mixRowMarkup\(track\) \{[\s\S]*?const saved = Boolean\(mixSavedTrack\(track\)\);[\s\S]*?data-mix-save="\$\{escapeHtml\(track\.id\)\}"[^>]*\$\{saving \? 'disabled' : ''\}/);
  assert.doesNotMatch(renderer, /data-mix-save="\$\{escapeHtml\(track\.id\)\}"[^>]*\$\{saving \|\| saved \? 'disabled' : ''\}/);
  assert.match(renderer, /if \(saved\) \{[\s\S]*?removeFromMyMusic\?\.\(\[track\.key\]\)/);
  assert.match(renderer, /else if \(hasFile\) \{[\s\S]*?addToMyMusic\?\.\(\[track\.key\]\)/);
  assert.match(renderer, /const hasFile = Boolean\(saved\) \|\| mixHasFile\(track\);\s*const saving = state\.mix\.saving === track\.id;\s*myButton\.disabled = saving;/);

  // «Моя музыка» в меню плейлиста для трека Микса — тоже переключатель.
  assert.match(renderer, /const inMy = isMix \? Boolean\(mixSavedTrack\(track\)\) : \(fromVk \|\| manual\);/);
  assert.match(renderer, /const locked = isMix \? noKey : \(fromVk \|\| noKey\);/);
  assert.match(renderer, /if \(track\.mix\) \{\s*const wasSaved = Boolean\(mixSavedTrack\(track\)\);\s*await saveMixTrack\(track\.id\);/);
});

test('0.9.42: переключение треков в Миксе не глючит — одна загрузка на трек, играет только последний выбор, соседние треки качаются заранее', async () => {
  const renderer = await fs.readFile(path.join(root, 'src', 'renderer.js'), 'utf8');

  // Одна загрузка на трек: повторный клик ждёт уже идущую.
  assert.match(renderer, /const mixCacheTasks = new Map\(\);/);
  assert.match(renderer, /const running = mixCacheTasks\.get\(track\.id\);\s*if \(running\) return running;/);
  assert.match(renderer, /mixCacheTasks\.set\(track\.id, task\);/);

  // Номер переключения: «доехавшая» старая загрузка не перебивает новую.
  assert.match(renderer, /let mixPlaySeq = 0;/);
  assert.match(renderer, /const seq = \+\+mixPlaySeq;/);
  // Курсор ставится сразу, до загрузки: быстрые клики «вперёд/назад» во время
  // загрузки считаются уже от выбранного трека и не теряются.
  assert.match(renderer, /state\.mixCursor = track\.id;\s*const ok = await cacheMixTrack\(track\);\s*if \(!ok \|\| seq !== mixPlaySeq\) \{/);
  assert.match(renderer, /const mixBase = state\.mixCursor \|\| state\.current\?\.id;\s*const baseIndex = source\.findIndex\(\(track\) => track\.id === mixBase\);\s*const from = baseIndex === -1 \? index : baseIndex;\s*const next = from \+ direction;/);
  // Любой обычный запуск трека тоже отменяет незавершённые переключения микса.
  assert.match(renderer, /mixPlaySeq \+= 1;\s*\/\/[^\n]*\n\s*state\.mixCursor = track\.mix \? track\.id : '';\s*state\.current = track;/);
  // continueMix не прыгает через трек, если пока грузилась порция человек уже
  // нажал «следующий/предыдущий».
  assert.match(renderer, /const cursorBefore = state\.mixCursor;\s*await loadMix\(\);[\s\S]{0,600}?if \(state\.mixCursor !== cursorBefore\) return;/);

  // Соседние треки качаются заранее — «следующий/предыдущий» переключаются сразу.
  assert.match(renderer, /function prefetchMixAudio\(\) \{/);
  assert.match(renderer, /for \(const track of tracks\.slice\(index \+ 1, index \+ 3\)\) \{\s*if \(track\.mix && !track\.cached\) cacheMixTrack\(track, \{ quiet: true \}\)/);
  assert.match(renderer, /if \(track\.mix\) \{\s*prefetchMix\(\);\s*prefetchMixAudio\(\);\s*\}/);
  assert.match(renderer, /if \(state\.current\?\.mix\) prefetchMixAudio\(\);/);
});
