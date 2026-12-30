'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('0.9.38: «Выйти из ВК» не роняет главный процесс (fs/promises вместо callback-API)', async () => {
  const login = await fs.readFile(path.join(root, 'vk-login.js'), 'utf8');
  const main = await fs.readFile(path.join(root, 'main.js'), 'utf8');

  // Обычный node:fs требует callback у rm/mkdir/... — await fs.rm(...) без
  // callback валится в главном процессе окном «callback is not a function».
  assert.match(login, /const fs = require\('node:fs\/promises'\)/);
  assert.doesNotMatch(login, /require\('node:fs'\)/);
  assert.match(login, /await fs\.rm\(this\.sessionPath, \{ recursive: true, force: true \}\)/);

  // Кнопка-шестерёнка при активном входе вызывает выход, а выход чистит и
  // сессию сайта, и Android-вход, и файл токена.
  assert.match(main, /ipcMain\.handle\('vk:logout', async \(\) => \{[\s\S]*?vkLogin\.clear\(\)[\s\S]*?vkAndroid\.clear\(\)[\s\S]*?saveVkToken\(''\)/);

  // Во всех модулях главного процесса, где fs используется асинхронно через
  // await, это должна быть promises-версия.
  const files = await fs.readdir(root);
  for (const name of files.filter((file) => file.endsWith('.js'))) {
    const source = await fs.readFile(path.join(root, name), 'utf8');
    if (!/await fs\.\w+\(/.test(source)) continue;
    const importsPromises = /require\('node:fs\/promises'\)/.test(source);
    const usesSyncOnly = !/await fs\.\w+\(/.test(source);
    assert.ok(importsPromises || usesSyncOnly, `${name}: асинхронный fs без node:fs/promises`);
  }
});
