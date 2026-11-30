'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Хранилище предрассчитанной громкости треков (в дБFS по RMS).
// Считается один раз в рендерере и переиспользуется, чтобы при каждом запуске
// ничего не пересчитывать.

class LoudnessStore {
  constructor(directory) {
    this.file = path.join(directory, 'loudness.json');
    this.data = null;
    this.dirty = false;
  }

  async load() {
    if (this.data) return this.data;
    try {
      this.data = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch {
      this.data = {};
    }
    return this.data;
  }

  async get() {
    return this.load();
  }

  async setMany(entries) {
    const data = await this.load();
    let changed = 0;
    for (const [key, value] of Object.entries(entries || {})) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (data[key] === value) continue;
      data[key] = value;
      changed += 1;
    }
    if (!changed) return 0;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fs.rename(tmp, this.file).catch(async () => {
      await fs.writeFile(this.file, JSON.stringify(data), 'utf8');
    });
    return changed;
  }
}

module.exports = { LoudnessStore };
