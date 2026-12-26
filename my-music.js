'use strict';

// Ручное добавление треков в «Мою музыку».
//
// Чужие плейлисты ВК менять нельзя, а трек из них может понравиться. Раньше
// такой трек жил только в чужой подборке: в «Мою музыку» его было не добавить.
// Здесь хранится список ключей песен, которые человек добавил сам, — файл на
// диске не копируется и не переносится, меняется только состав раздела.
//
// Ключ — тот же, что у базы подборок: исполнитель + название. Он переживает
// переименование файла и перенос папки библиотеки.

const fs = require('node:fs/promises');
const path = require('node:path');

const FILE = 'my-music.json';
const VERSION = 1;

function myMusicPath(userDataDir) {
  return path.join(userDataDir, FILE);
}

// Пустой ключ (`\u0000`) у файла без исполнителя и названия — его записать
// нельзя, дубликаты убираем, порядок сохраняем.
function cleanKeys(keys) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(keys) ? keys : []) {
    const key = String(raw || '');
    if (!key || key === '\u0000' || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

async function loadMyMusic(userDataDir) {
  try {
    const raw = JSON.parse(await fs.readFile(myMusicPath(userDataDir), 'utf8'));
    return { version: VERSION, keys: cleanKeys(raw?.keys) };
  } catch {
    // Нет файла — список пуст, это обычное состояние до первого добавления.
    return { version: VERSION, keys: [] };
  }
}

async function saveMyMusic(userDataDir, state) {
  await fs.mkdir(userDataDir, { recursive: true });
  const target = myMusicPath(userDataDir);
  const tmp = `${target}.tmp`;
  const payload = JSON.stringify(
    { version: VERSION, keys: cleanKeys(state.keys), updatedAt: new Date().toISOString() },
    null,
    1,
  );
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, target).catch(() => fs.writeFile(target, payload, 'utf8'));
}

// Записи в файл должны идти по одной: два быстрых клика не должны затирать
// изменения друг друга.
let queue = Promise.resolve();
function serialize(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

// Новый трек встаёт в начало списка: в «Моей музыке» только что добавленный
// трек должен быть виден сразу, а не теряться в конце тысяч строк.
async function addMyMusicKeys(userDataDir, keys) {
  return serialize(async () => {
    const incoming = cleanKeys(keys);
    const state = await loadMyMusic(userDataDir);
    const have = new Set(state.keys);
    const fresh = incoming.filter((key) => !have.has(key));
    if (!fresh.length) return { changed: false, keys: state.keys, added: 0 };
    state.keys = [...fresh, ...state.keys];
    await saveMyMusic(userDataDir, state);
    return { changed: true, keys: state.keys, added: fresh.length };
  });
}

// Убрать из «Моей музыки»: файл остаётся на месте, трек просто снова виден
// только в своей подборке (или в «Не в ВК»).
async function removeMyMusicKeys(userDataDir, keys) {
  return serialize(async () => {
    const remove = new Set(cleanKeys(keys));
    const state = await loadMyMusic(userDataDir);
    const next = state.keys.filter((key) => !remove.has(key));
    if (next.length === state.keys.length) {
      return { changed: false, keys: state.keys, removed: 0 };
    }
    const removed = state.keys.length - next.length;
    state.keys = next;
    await saveMyMusic(userDataDir, state);
    return { changed: true, keys: state.keys, removed };
  });
}

module.exports = {
  FILE,
  myMusicPath,
  loadMyMusic,
  addMyMusicKeys,
  removeMyMusicKeys,
  cleanKeys,
};
