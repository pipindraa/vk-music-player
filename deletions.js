'use strict';

// Память об удалённых треках.
//
// Удаление файла без этой памяти бессмысленно: ночная синхронизация видит, что
// записи ВК нет на диске, и просто скачивает её заново. Здесь хранится ключ
// песни (тот же, что у библиотеки и подборок), поэтому «удалил» значит «больше
// не скачивать», даже если запись всё ещё лежит в ВК.
//
// Ключ — песня, а не файл: у одной песни бывает две версии. Пока на диске
// остаётся хотя бы один файл с этим ключом, синхронизация удаление не
// применяет — иначе удаление копии «(2)» уносило бы и основную запись.

const fs = require('node:fs/promises');
const path = require('node:path');

const FILE = 'deleted-tracks.json';

function deletionsPath(userDataDir) {
  return path.join(userDataDir, FILE);
}

async function loadDeletions(userDataDir) {
  try {
    const raw = JSON.parse(await fs.readFile(deletionsPath(userDataDir), 'utf8'));
    const keys = raw && typeof raw.keys === 'object' && raw.keys ? raw.keys : {};
    return { version: 1, keys };
  } catch {
    return { version: 1, keys: {} };
  }
}

async function saveDeletions(userDataDir, state) {
  await fs.mkdir(userDataDir, { recursive: true });
  const target = deletionsPath(userDataDir);
  const tmp = `${target}.tmp`;
  const payload = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 1);
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, target).catch(() => fs.writeFile(target, payload, 'utf8'));
}

// Запоминает, что песню удалили. Имя файла сохраняем для отчёта и для
// «вернуть»: по ключу всегда понятно, какую именно песню не качать.
async function rememberDeletion(userDataDir, { key, file, at = new Date().toISOString() }) {
  if (!key) return null;
  const state = await loadDeletions(userDataDir);
  state.keys[key] = { file: file || '', at };
  await saveDeletions(userDataDir, state);
  return state.keys[key];
}

// Ключи, которые сейчас действуют: если файл с тем же ключом снова появился
// (человек вернул его проводником или скачал сам), запрет снимается.
function activeKeys(state, presentKeys) {
  const out = new Set();
  for (const key of Object.keys(state?.keys || {})) {
    if (!presentKeys || !presentKeys.has(key)) out.add(key);
  }
  return out;
}

module.exports = {
  deletionsPath,
  loadDeletions,
  rememberDeletion,
  activeKeys,
};
