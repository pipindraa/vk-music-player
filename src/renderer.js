'use strict';

const state = {
  library: null,
  // Открываем сразу «Мою музыку»: это то, за чем человек заходит в плеер.
  // Главная с полками осталась отдельным разделом.
  view: 'myMusic',
  playlist: null,
  artist: null,
  artistFilter: '',
  // «Все» или «Мои» на странице музыкантов.
  artistScope: 'all',
  // Кого человек отслеживает (как «подписки» в ВК). Живёт в localStorage:
  // это вкус, а не часть библиотеки.
  followed: readFollowedArtists(),
  theme: localStorage.getItem('theme') || 'dark',
  search: '',
  // Поиск с главной идёт по всей библиотеке, а не только по «Моей музыке».
  searchAll: false,
  // По умолчанию «Сначала новые»: свежее сверху. В подборках — порядок ВК.
  sort: localStorage.getItem('sortMode') || 'recent',
  playlistSort: localStorage.getItem('playlistSortMode') || 'vk',
  current: null,
  // Трек, к которому только что перешли кнопкой «К треку»: строка подсвечена.
  locatedId: null,
  queue: [],
  // Свои обложки, поставленные вручную: «вернуть автоматическую» показываем
  // только для них.
  manualCovers: new Set(),
  coverMenu: null,
  // Контекст воспроизведения: список треков, по которому листают ⏮/⏭.
  contextTracks: [],
  // Исходный порядок контекста: нужен, чтобы выключение перемешивания
  // вернуло список как в библиотеке, а не случайную последовательность.
  contextNatural: [],
  contextShuffled: false,
  shuffle: localStorage.getItem('shuffle') === '1',
  // Повтор: off — не повторять, all — повторять весь список по кругу,
  // one — крутить один и тот же трек.
  repeat: ['all', 'one'].includes(localStorage.getItem('repeatMode')) ? localStorage.getItem('repeatMode') : 'off',
  recent: JSON.parse(localStorage.getItem('recentTracks') || '[]'),
  // Период для «Вашего топа» на главной: неделя, месяц или всё время.
  playRange: localStorage.getItem('playRange') || 'week',
  // Выбранный год на странице «Итоги года» и длительности треков из ВК
  // (нужны, чтобы оценить минуты за дни до появления учёта времени).
  yearView: localStorage.getItem('yearView') || null,
  knownDurations: null,
  // Списки, по которым листать, если трек запустили с главной.
  homeTop: [],
  homeRecent: [],
  appVersion: null,
  covers: new Map(),
  coverQueue: [],
  coverBusy: 0,
  loudness: null,
  normalize: localStorage.getItem('normalizeLoudness') !== '0',
  vk: {
    hasToken: false,
    hasSession: false,
    hasAndroid: false,
    androidHint: '',
    tokenHint: '',
    // Сессия есть, но ВК закрыл доступ к музыке (блокировка аккаунта).
    blocked: false,
    restoreUrl: null,
    lastSync: null,
    syncing: false,
    cancelling: false,
    status: '',
  },
  // Открытое меню «Добавить в плейлист» у кнопки «＋».
  playlistMenu: null,
  // Курсор переключений Микса: id трека, который играет или вот-вот начнёт.
  mixCursor: '',
  // VK Микс: порции новых треков из ВК. Живут только в памяти на время
  // сеанса: ссылки ВК временные, при новом запуске микс собирается заново.
  mix: {
    tracks: [],
    title: '',
    loading: false,
    caching: '',
    saving: '',
    error: '',
    empty: false,
  },
};

const $ = (selector) => document.querySelector(selector);
const audio = $('#audio');
const audioState = { context: null, gain: null };

// Битое значение в localStorage не должно мешать запуску плеера.
function readFollowedArtists() {
  try {
    const raw = JSON.parse(localStorage.getItem('followedArtists') || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((name) => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${minutes}:${rest}`;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 Б';
  if (value < 1024) return `${Math.round(value)} Б`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} КБ`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} МБ`;
  return `${(value / 1024 ** 3).toFixed(2)} ГБ`;
}

// Простое подтверждение вместо window.confirm: в Electron он блокирует окно
// и выглядит системным, а вопрос про файлы лучше задать в родном оформлении.
function confirmDialog({ title, text, hint = '', confirm = 'OK', cancel = 'Отмена' } = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div><div class="eyebrow">ПОДТВЕРЖДЕНИЕ</div><h2>${escapeHtml(title)}</h2></div>
          <button class="icon-button" data-confirm-cancel title="Закрыть">×</button>
        </div>
        <p class="modal-text">${escapeHtml(text)}</p>
        ${hint ? `<p class="modal-text modal-hint">${escapeHtml(hint)}</p>` : ''}
        <div class="modal-actions">
          <div class="modal-actions-right">
            <button class="secondary-button" data-confirm-cancel>${escapeHtml(cancel)}</button>
            <button class="primary-button" data-confirm-ok>${escapeHtml(confirm)}</button>
          </div>
        </div>
      </div>`;
    const close = (value) => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    function onKey(event) {
      if (event.key === 'Escape') close(false);
      if (event.key === 'Enter') close(true);
    }
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop || event.target.closest('[data-confirm-cancel]')) { close(false); return; }
      if (event.target.closest('[data-confirm-ok]')) close(true);
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
    backdrop.querySelector('[data-confirm-ok]')?.focus();
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' }[char]));
}

function uniqueTracks() {
  return state.library?.uniqueTracks || [];
}

function coverKey(track) {
  return `${track.artist}\u0000${track.title}`;
}

function coverFor(track) {
  return state.covers.get(coverKey(track)) || track?.cover || null;
}

// ---- Сгенерированные обложки -----------------------------------------------
// Если у трека/исполнителя/подборки нет настоящей картинки, вместо скучной
// буквы на однотонном фоне рисуем уникальную абстрактную обложку в духе ВК:
// градиенты, мягкие пятна, волны, орбы и лепестки. Всё детерминировано по
// названию, поэтому одна и та же песня всегда выглядит одинаково.
const generatedCoverCache = new Map();
const GENERATED_COVER_PALETTES = [
  ['#7ed957', '#2eae55', '#0f6b3a', '#e2ff9e'],
  ['#c2ccff', '#8ea2ff', '#5a6cff', '#f0f2ff'],
  ['#1554ff', '#00b7ff', '#1736b8', '#c8f4ff'],
  ['#ff5fc8', '#9b4dff', '#5d2bb8', '#ffd6f2'],
  ['#ffb27a', '#ff7a59', '#c2410c', '#ffe9c9'],
  ['#6a55ff', '#a05cff', '#2a1b7a', '#e2d4ff'],
  ['#00d4c8', '#0096a8', '#0b3d6b', '#b6fff5'],
  ['#ff7a59', '#ff4f8b', '#8e1b5b', '#ffe0b8'],
  ['#25c281', '#0e7a5f', '#0a3d3a', '#c8ffdc'],
  ['#2b3f9e', '#5b4bf0', '#10173f', '#a9bcff'],
  ['#ff3d6e', '#c81d6b', '#5a0f33', '#ffc2d2'],
  ['#0ea5e9', '#2563eb', '#0b1e5b', '#b6f3ff'],
  ['#ffcc33', '#ff8a00', '#b83a0b', '#fff2b8'],
  ['#8be9fd', '#bd93f9', '#44475a', '#ffffff'],
  ['#ff6b6b', '#ffb86c', '#7a2e6b', '#ffe8d6'],
  ['#20bfa0', '#3b82f6', '#1e1b6b', '#d8fff4'],
];

function coverHash(value) {
  let hash = 2166136261 >>> 0;
  const text = String(value || 'cover');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generatedCoverUrl(seed) {
  const key = String(seed || 'cover');
  if (generatedCoverCache.has(key)) return generatedCoverCache.get(key);
  const hash = coverHash(key);
  const p = GENERATED_COVER_PALETTES[hash % GENERATED_COVER_PALETTES.length];
  const variant = Math.floor(hash / GENERATED_COVER_PALETTES.length) % 6;
  const rnd = mulberry32(hash ^ 0x9e3779b9);
  const R = (min, max) => min + (max - min) * rnd();
  let body = '';
  if (variant === 0) {
    body = `<g filter="url(#blur)">
      <circle cx="${R(40, 150)}" cy="${R(40, 170)}" r="${R(90, 140)}" fill="${p[3]}" opacity=".72"/>
      <circle cx="${R(220, 330)}" cy="${R(190, 320)}" r="${R(100, 150)}" fill="${p[0]}" opacity=".8"/>
      <circle cx="${R(220, 330)}" cy="${R(15, 110)}" r="${R(70, 110)}" fill="#ffffff" opacity=".28"/>
      <circle cx="${R(15, 120)}" cy="${R(250, 340)}" r="${R(70, 110)}" fill="${p[2]}" opacity=".6"/>
    </g>
    <circle cx="${R(90, 270)}" cy="${R(90, 270)}" r="${R(50, 90)}" fill="url(#orb)" opacity=".55" filter="url(#blur2)"/>
    <circle cx="${R(110, 250)}" cy="${R(110, 250)}" r="${R(28, 52)}" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="8"/>`;
  } else if (variant === 1) {
    body = `<circle cx="${R(60, 300)}" cy="${R(50, 170)}" r="${R(80, 140)}" fill="${p[3]}" opacity=".55" filter="url(#blur)"/>
    <path d="M-20 245 C 60 ${R(150, 220)} 130 ${R(260, 330)} 210 ${R(190, 250)} S 330 ${R(170, 260)} 380 210 L380 380 L-20 380Z" fill="${p[3]}" opacity=".5"/>
    <path d="M-20 285 C 70 ${R(200, 260)} 150 ${R(300, 350)} 240 ${R(230, 280)} S 340 ${R(210, 280)} 380 260 L380 380 L-20 380Z" fill="${p[0]}" opacity=".62"/>
    <path d="M-20 322 C 80 ${R(260, 300)} 170 340 260 ${R(280, 320)} S 350 290 380 300 L380 380 L-20 380Z" fill="${p[2]}" opacity=".58"/>
    <circle cx="${R(210, 330)}" cy="${R(55, 140)}" r="${R(18, 34)}" fill="#fff" opacity=".5" filter="url(#blur2)"/>`;
  } else if (variant === 2) {
    body = `<circle cx="${R(120, 240)}" cy="${R(110, 230)}" r="${R(95, 135)}" fill="url(#orb)" filter="url(#blur2)"/>
    <circle cx="180" cy="180" r="${R(118, 140)}" fill="none" stroke="${p[3]}" stroke-opacity=".45" stroke-width="10"/>
    <circle cx="180" cy="180" r="${R(148, 168)}" fill="none" stroke="#fff" stroke-opacity=".24" stroke-width="3" stroke-dasharray="4 12"/>
    <g fill="#fff" opacity=".6">${Array.from({ length: 5 }, () => `<circle cx="${R(30, 330).toFixed(1)}" cy="${R(30, 330).toFixed(1)}" r="${R(2, 5).toFixed(1)}"/>`).join('')}</g>`;
  } else if (variant === 3) {
    body = `<g filter="url(#blur)">
      <circle cx="${R(40, 140)}" cy="${R(210, 340)}" r="${R(80, 120)}" fill="${p[0]}" opacity=".8"/>
      <circle cx="${R(230, 340)}" cy="${R(20, 120)}" r="${R(70, 110)}" fill="${p[3]}" opacity=".7"/>
    </g>
    <g fill="url(#orb)" opacity=".82">
      <circle cx="${R(75, 150)}" cy="${R(75, 150)}" r="${R(38, 62)}"/>
      <circle cx="${R(210, 290)}" cy="${R(65, 150)}" r="${R(26, 46)}"/>
      <circle cx="${R(185, 290)}" cy="${R(215, 300)}" r="${R(34, 60)}"/>
      <circle cx="${R(55, 130)}" cy="${R(235, 310)}" r="${R(18, 36)}"/>
    </g>
    <circle cx="${R(115, 245)}" cy="${R(115, 245)}" r="${R(16, 26)}" fill="#fff" opacity=".55"/>`;
  } else if (variant === 4) {
    body = `<g fill="none" stroke-linecap="round" filter="url(#blur2)">
      <path d="M-30 ${R(90, 150)} C 90 ${R(20, 80)} 180 ${R(220, 300)} 390 ${R(170, 260)}" stroke="${p[3]}" stroke-width="${R(46, 70)}" opacity=".68"/>
      <path d="M-30 ${R(220, 290)} C 100 ${R(130, 220)} 230 ${R(300, 350)} 390 ${R(70, 150)}" stroke="${p[0]}" stroke-width="${R(40, 62)}" opacity=".72"/>
      <path d="M-30 ${R(300, 350)} C 120 ${R(240, 300)} 240 ${R(30, 100)} 390 ${R(290, 340)}" stroke="${p[2]}" stroke-width="${R(34, 54)}" opacity=".55"/>
    </g>
    <circle cx="${R(100, 260)}" cy="${R(100, 260)}" r="${R(34, 60)}" fill="#fff" opacity=".3" filter="url(#blur)"/>`;
  } else {
    body = `<g transform="translate(180 180) rotate(${R(0, 90).toFixed(1)})">
      <g filter="url(#blur2)">
        ${[0, 60, 120, 180, 240, 300].map((angle, index) => `<ellipse cx="0" cy="-78" rx="38" ry="86" fill="${index % 2 ? p[0] : p[3]}" opacity="${index % 2 ? '.68' : '.55'}" transform="rotate(${angle})"/>`).join('')}
      </g>
      <circle r="36" fill="url(#orb)"/>
    </g>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 360"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${p[0]}"/><stop offset=".52" stop-color="${p[1]}"/><stop offset="1" stop-color="${p[2]}"/></linearGradient><radialGradient id="orb" cx=".35" cy=".3" r=".78"><stop offset="0" stop-color="#ffffff" stop-opacity=".95"/><stop offset=".45" stop-color="${p[3]}"/><stop offset="1" stop-color="${p[1]}" stop-opacity=".18"/></radialGradient><filter id="blur" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="34"/></filter><filter id="blur2" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="16"/></filter></defs><rect width="360" height="360" fill="url(#bg)"/>${body}<rect width="360" height="360" fill="none" stroke="#ffffff" stroke-opacity=".12" stroke-width="2"/></svg>`;
  const url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  generatedCoverCache.set(key, url);
  return url;
}

function generatedCoverMarkup(seed) {
  return `<img class="generated-cover" src="${generatedCoverUrl(seed)}" alt="" loading="lazy" draggable="false">`;
}

// Search treats "$" as "s": people type "$uicideboy$" as "suicideboys",
// and without this such artists are impossible to find.
function searchKey(value) {
  return String(value)
    .toLocaleLowerCase()
    .replace(/\$/g, 's')
    .replace(/\s+/g, ' ')
    .trim();
}

function searchHaystack(track) {
  return searchKey(`${track.artist} ${track.title} ${(track.playlists || []).join(' ')}`);
}

function isHome() {
  // Активный поиск с главной показывает список результатов вместо плиток.
  return state.view === 'home' && !state.playlist && !state.artist && !(state.searchAll && state.search.trim());
}

// Треки подборки в том порядке, в каком они лежат в ВК (trackIds из базы).
function playlistTracksInOrder(name) {
  const info = playlistInfo(name);
  const keys = Array.isArray(info?.trackIds) ? info.trackIds : [];
  const order = new Map(keys.map((key, index) => [key, index]));
  const byAdded = (track) => (typeof track.addedOrder === 'number' ? track.addedOrder : Number.MAX_SAFE_INTEGER);
  const source = uniqueTracks().filter((track) => trackInPlaylist(track, name));
  if (!keys.length) return source;
  return [...source].sort((a, b) => {
    const ai = order.has(a.key) ? order.get(a.key) : Number.MAX_SAFE_INTEGER;
    const bi = order.has(b.key) ? order.get(b.key) : Number.MAX_SAFE_INTEGER;
    return ai - bi || byAdded(a) - byAdded(b);
  });
}

function currentSort() {
  return state.playlist ? (state.playlistSort || 'vk') : (state.sort || 'recent');
}

const SORT_LABELS = { vk: 'Как в ВК', recent: 'Сначала новые', alpha: 'По алфавиту', artist: 'По исполнителю' };

function renderSortControl() {
  const value = currentSort();
  const label = $('#sort-select-label');
  if (label) label.textContent = SORT_LABELS[value] || SORT_LABELS.recent;
  document.querySelectorAll('#sort-select-menu [data-sort-value]').forEach((option) => {
    const active = option.dataset.sortValue === value;
    option.classList.toggle('active', active);
    option.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function visibleTracks() {
  if (!state.library) return [];
  let source = [];
  // Вся музыка лежит в одной библиотеке, а подборка — это список ключей в
  // базе. Поэтому трек подборки ищется по составу, а не по папке.
  if (state.playlist) source = uniqueTracks().filter((track) => trackInPlaylist(track, state.playlist));
  else if (state.artist) source = uniqueTracks().filter((track) => track.artist === state.artist);
  else if (state.view === 'recent') source = state.recent.map((ref) => findByRef(ref)).filter(Boolean);
  else if (state.view === 'myMusic') source = uniqueTracks().filter((track) => track.inMyMusic !== false);
  else if (state.view === 'notInVk') source = uniqueTracks().filter((track) => track.notInVk);
  else if (state.view === 'settings') source = [];
  else if (state.view === 'playlists') source = uniqueTracks();
  else if (state.view === 'home') source = uniqueTracks();
  else source = uniqueTracks();
  const query = state.search.trim().toLocaleLowerCase();
  if (query) {
    const needle = searchKey(query);
    source = source.filter((track) => searchHaystack(track).includes(needle));
  }
  // Ручные треки «Моей музыки» (manualOrder, отрицательный) встают перед
  // порядком ВК: только что добавленный трек виден сразу наверху раздела.
  const byAdded = (track) => {
    if (typeof track.manualOrder === 'number') return track.manualOrder;
    return typeof track.addedOrder === 'number' ? track.addedOrder : Number.MAX_SAFE_INTEGER;
  };
  const mode = currentSort();
  // «Как в ВК» в подборке — порядок самой подборки, а не порядок «Моей музыки».
  if (mode === 'vk' && state.playlist) {
    const info = playlistInfo(state.playlist);
    const order = new Map((info?.trackIds || []).map((key, index) => [key, index]));
    source = [...source].sort((a, b) => {
      const ai = order.has(a.key) ? order.get(a.key) : Number.MAX_SAFE_INTEGER;
      const bi = order.has(b.key) ? order.get(b.key) : Number.MAX_SAFE_INTEGER;
      return ai - bi || byAdded(a) - byAdded(b);
    });
  } else if (mode === 'artist') source = [...source].sort((a, b) => a.artist.localeCompare(b.artist, 'ru') || a.title.localeCompare(b.title, 'ru'));
  else if (mode === 'alpha') source = [...source].sort((a, b) => `${a.artist} ${a.title}`.localeCompare(`${b.artist} ${b.title}`, 'ru'));
  else source = [...source].sort((a, b) => byAdded(a) - byAdded(b) || (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return source;
}

function pluralTracks(count) {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return 'треков';
  if (mod10 === 1) return 'трек';
  if (mod10 >= 2 && mod10 <= 4) return 'трека';
  return 'треков';
}

// 1 подборка, 2 подборки, 5 подборок. Общий помощник, чтобы «0 подборки»
// не появлялось на пустой библиотеке.
function pluralBy(count, one, few, many) {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

// ---- Статистика прослушиваний ---------------------------------------------
//
// Топ «за неделю» нельзя посчитать задним числом: в истории остаются только
// последние треки без дат. Поэтому каждый запуск трека отмечается здесь —
// по дням. История хранится больше года, чтобы «Итоги года» видели январь
// даже в декабре, а localStorage не растёт бесконечно: старые дни забываются.
const PLAY_LOG_KEY = 'playLogV1';
const PLAY_LOG_DAYS = 400;

// Время прослушивания в секундах: сколько играло, по дням, трекам и часам.
// Пишется отдельно от playLogV1, чтобы не ломать старый формат счётчиков.
const LISTEN_KEY = 'listenTimeV1';
const LISTEN_DAYS = 400;
const DEFAULT_TRACK_SECONDS = 180;

function readListenStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(LISTEN_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { days: {}, durations: {} };
    return {
      days: raw.days && typeof raw.days === 'object' ? raw.days : {},
      durations: raw.durations && typeof raw.durations === 'object' ? raw.durations : {},
    };
  } catch {
    return { days: {}, durations: {} };
  }
}

const listenStore = readListenStore();
let listenDirty = false;
let listenFlushAt = 0;

function saveListenStore() {
  try {
    localStorage.setItem(LISTEN_KEY, JSON.stringify(listenStore));
  } catch { /* переполненное хранилище не должно ломать плеер */ }
}

function flushListenStore() {
  if (!listenDirty) return;
  listenDirty = false;
  listenFlushAt = Date.now();
  const days = Object.keys(listenStore.days).sort();
  while (days.length > LISTEN_DAYS) delete listenStore.days[days.shift()];
  saveListenStore();
}

// Секунды реального воспроизведения: вызывается на каждом шаге timeupdate,
// пока трек играет. Перемотка сюда не попадает — её отсекает обработчик.
function addListenSeconds(seconds) {
  if (!(seconds > 0) || !state.current) return;
  const day = dayStamp();
  const info = listenStore.days[day] || (listenStore.days[day] = { seconds: 0, tracks: {}, hours: {} });
  info.seconds = (Number(info.seconds) || 0) + seconds;
  const key = state.current.key;
  if (key && key !== '\u0000') {
    info.tracks ||= {};
    info.tracks[key] = (Number(info.tracks[key]) || 0) + seconds;
  }
  const hour = String(new Date().getHours());
  info.hours ||= {};
  info.hours[hour] = (Number(info.hours[hour]) || 0) + seconds;
  listenDirty = true;
  if (Date.now() - listenFlushAt > 10000) flushListenStore();
}

function readPlayLog() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLAY_LOG_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { days: {}, totals: {} };
    return {
      days: raw.days && typeof raw.days === 'object' ? raw.days : {},
      totals: raw.totals && typeof raw.totals === 'object' ? raw.totals : {},
    };
  } catch {
    return { days: {}, totals: {} };
  }
}

function savePlayLog(log) {
  try {
    localStorage.setItem(PLAY_LOG_KEY, JSON.stringify(log));
  } catch { /* переполненное хранилище не должно ломать плеер */ }
}

// Дата по местному времени, а не по UTC: иначе трек, включённый в час ночи,
// попадал в статистику вчерашнего дня.
function dayStamp(offsetDays = 0) {
  const date = new Date();
  date.setDate(date.getDate() - offsetDays);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function logPlay(track) {
  const key = track?.key;
  if (!key || key === '\u0000') return;
  const log = readPlayLog();
  const today = dayStamp();
  const bucket = log.days[today] || (log.days[today] = {});
  bucket[key] = (bucket[key] || 0) + 1;
  log.totals[key] = (log.totals[key] || 0) + 1;
  const days = Object.keys(log.days).sort();
  while (days.length > PLAY_LOG_DAYS) delete log.days[days.shift()];
  savePlayLog(log);
}

function playCounts(range) {
  const log = readPlayLog();
  const counts = new Map();
  if (range === 'all') {
    for (const [key, count] of Object.entries(log.totals)) counts.set(key, Number(count) || 0);
    return counts;
  }
  const from = dayStamp(range === 'month' ? 29 : 6);
  for (const [day, bucket] of Object.entries(log.days)) {
    if (day < from) continue;
    for (const [key, count] of Object.entries(bucket)) {
      counts.set(key, (counts.get(key) || 0) + (Number(count) || 0));
    }
  }
  return counts;
}

function rangeLabel(range) {
  if (range === 'month') return 'за месяц';
  if (range === 'all') return 'за всё время';
  return 'за неделю';
}

function playsList(range) {
  const counts = playCounts(range);
  const index = new Map();
  for (const track of uniqueTracks()) {
    if (!index.has(track.key)) index.set(track.key, track);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ track: index.get(key), count }))
    .filter((item) => item.track)
    .sort((a, b) => b.count - a.count
      || `${a.track.artist} ${a.track.title}`.localeCompare(`${b.track.artist} ${b.track.title}`, 'ru'));
}

function sectionTitle() {
  if (state.playlist) return state.playlist;
  if (state.artist) return state.artist;
  if (state.view === 'recent') return 'Недавно слушали';
  if (state.view === 'playlists') return 'Плейлисты';
  if (state.view === 'myMusic') return 'Моя музыка';
  if (state.view === 'mix') return 'Микс';
  if (state.view === 'notInVk') return 'Не в ВК';
  if (state.view === 'artists') return 'Музыканты';
  if (state.view === 'settings') return 'Настройки';
  if (state.searchAll && state.search.trim()) return `Поиск: ${state.search.trim()}`;
  return 'Главная';
}

// Путь в шапке: «Музыка / Музыканты / Кино». Промежуточные шаги кликабельны —
// вернуться к списку музыкантов можно прямо здесь, а не только через меню.
function renderBreadcrumbs() {
  const box = $('#breadcrumbs');
  if (!box) return;
  const crumbs = [{ label: 'Музыка', view: 'home' }];
  if (state.playlist) {
    crumbs.push({ label: 'Плейлисты', view: 'playlists' });
    crumbs.push({ label: state.playlist });
  } else if (state.artist) {
    crumbs.push({ label: 'Музыканты', view: 'artists' });
    crumbs.push({ label: state.artist });
  } else {
    crumbs.push({ label: sectionTitle() });
  }
  box.innerHTML = crumbs.map((crumb, index) => {
    const sep = index ? '<b>/</b>' : '';
    if (index === crumbs.length - 1) {
      return `${sep}<strong id="current-section">${escapeHtml(crumb.label)}</strong>`;
    }
    return `${sep}<button class="crumb-link" data-crumb="${escapeHtml(crumb.view || 'home')}">${escapeHtml(crumb.label)}</button>`;
  }).join('');
}

function goToCrumb(view) {
  state.playlist = null;
  state.artist = null;
  state.search = '';
  state.searchAll = false;
  const input = $('#search-input');
  if (input) input.value = '';
  state.view = view || 'home';
  render();
  document.querySelector('.content')?.scrollTo({ top: 0 });
}

function updateHeader(tracks) {
  const title = sectionTitle();
  const eyebrow = $('#hero-eyebrow');
  const home = isHome();
  $('#list-title').textContent = title;
  $('#list-meta').textContent = `${tracks.length} ${pluralBy(tracks.length, 'композиция', 'композиции', 'композиций')}`;
  $('#hero-title').textContent = title;
  // Кнопка «Отслеживать» есть только на странице музыканта и показывает
  // текущее состояние подписки.
  const followButton = $('#artist-follow');
  if (followButton) {
    followButton.hidden = !state.artist;
    if (state.artist) {
      const followed = state.followed.has(state.artist);
      followButton.textContent = followed ? '★ Вы подписаны' : '☆ Отслеживать';
      followButton.classList.toggle('active', followed);
      followButton.title = followed
        ? 'Музыкант в списке «Мои» на странице музыкантов'
        : 'Добавить музыканта в «Мои»';
    }
  }
  const actions = document.querySelector('.page-actions');
  if (actions) {
    actions.hidden = home
      || (state.view === 'artists' && !state.artist)
      || (state.view === 'playlists' && !state.playlist)
      || state.view === 'settings'
      || state.view === 'mix'
      || Boolean(state.library?.folderMissing);
  }
  if (state.view === 'mix') {
    const total = state.mix.tracks.length;
    const hasVk = Boolean(state.vk.hasToken) && !state.vk.blocked;
    $('#hero-subtitle').textContent = !hasVk
      ? 'Войдите в ВК — и здесь появится поток новых треков'
      : total
        ? `${total} ${pluralTracks(total)} · ${state.mix.title || 'персональный поток'}`
        : 'Новые треки, которые ВК подбирает под ваш вкус';
    if (eyebrow) eyebrow.textContent = 'VK МИКС';
    return;
  }
  if (state.view === 'settings') {
    $('#hero-subtitle').textContent = state.library?.folderMissing
      ? 'Папка с музыкой ещё не выбрана'
      : 'Папка, тема, ВКонтакте и обновления — всё в одном месте';
    if (eyebrow) eyebrow.textContent = 'НАСТРОЙКИ';
    return;
  }
  if (home && state.library) {
    const playlists = realPlaylists().length;
    const artists = artistSummary().length;
    const mine = uniqueTracks().filter((track) => track.inMyMusic !== false).length;
    $('#hero-subtitle').textContent = mine
      ? `${mine} ${pluralTracks(mine)} · ${artists} ${pluralBy(artists, 'музыкант', 'музыканта', 'музыкантов')} · ${playlists} ${pluralBy(playlists, 'подборка', 'подборки', 'подборок')}`
      : 'В выбранной папке пока нет музыки';
    if (eyebrow) eyebrow.textContent = 'ВАША БИБЛИОТЕКА';
    // Сортировка относится к списку треков, на главной его нет.
    return;
  }
  if (state.library?.folderMissing) {
    $('#hero-subtitle').textContent = 'Папка с музыкой ещё не выбрана';
    if (eyebrow) eyebrow.textContent = 'ПЕРВЫЙ ЗАПУСК';
    return;
  }
  if (state.view === 'artists' && !state.artist && state.library) {
    const artists = artistSummary().length;
    const followed = artistSummary().filter((artist) => artist.followed).length;
    $('#hero-subtitle').textContent = followed
      ? `${artists} ${pluralBy(artists, 'музыкант', 'музыканта', 'музыкантов')}, из них ${followed} в «Моих»`
      : `${artists} ${pluralBy(artists, 'музыкант', 'музыканта', 'музыкантов')} в вашей коллекции`;
    if (eyebrow) eyebrow.textContent = 'ВАША БИБЛИОТЕКА';
    return;
  }
  // Считаем только текущий раздел: «Моя музыка» — это не вся библиотека,
  // плейлисты (в том числе чужие) в неё не входят.
  const total = state.library ? tracks.length : 0;
  if (state.library) {
    const kind = state.playlist
      ? 'плейлист'
      : state.artist
        ? 'музыкант'
        : state.view === 'recent'
          ? 'история'
          : state.view === 'myMusic'
            ? 'ваша коллекция'
            : state.view === 'notInVk'
              ? 'нет в ВК'
              : 'вся библиотека';
    $('#hero-subtitle').textContent = state.search
      ? `${total} ${pluralTracks(total)} по запросу «${state.search.trim()}»`
      : `${total} ${pluralTracks(total)} · ${kind}`;
  } else {
    $('#hero-subtitle').textContent = 'Сканируем локальную коллекцию…';
  }
  if (eyebrow) eyebrow.textContent = state.playlist
    ? (playlistInfo(state.playlist)?.editable ? 'МОЙ ПЛЕЙЛИСТ' : 'ПЛЕЙЛИСТ')
    : state.artist
      ? 'МУЗЫКАНТ'
      : 'ВАША БИБЛИОТЕКА';
  // Пополнять можно только свои подборки. У чужой кнопка добавления спрятана,
  // чтобы не обещать того, что плеер не станет делать.
  const addButton = $('#playlist-add');
  const editButton = $('#playlist-edit');
  const purgeButton = $('#playlist-purge');
  const currentPlaylist = state.playlist ? playlistInfo(state.playlist) : null;
  const mine = Boolean(currentPlaylist?.editable);
  if (addButton) addButton.hidden = !mine;
  if (purgeButton) purgeButton.hidden = !currentPlaylist;
  // Свою подборку можно переименовать и удалить, подборку из ВК — убрать из
  // плеера (треки останутся в «Моей музыке», синхронизация её больше не вернёт).
  if (editButton) {
    editButton.hidden = !currentPlaylist;
    editButton.textContent = currentPlaylist ? (mine ? '✎ Изменить' : 'Убрать из плеера') : '✎ Изменить';
    editButton.title = mine ? 'Переименовать или удалить плейлист' : 'Удалить подборку из плеера — треки останутся';
  }
  $('#clear-search').hidden = !state.search;
  // Выпадашка всегда показывает фактическую сортировку.
  renderSortControl();
}

function playlistCoverMarkup(name) {
  const url = state.covers.get(`playlist\u0000${name}`);
  if (url) return `<span class="playlist-cover"><img src="${url}" alt="" loading="lazy" draggable="false"></span>`;
  return `<span class="playlist-cover art-placeholder art-generated">${generatedCoverMarkup(`playlist:${name || ''}`)}</span>`;
}

// Кто автор подборки: у своих — человек, у чужих — владелец из ВК.
// Подпись всегда — имя, а не «Моя»/«Из ВК»: без имени не понять, чья подборка,
// а «Моя» рядом с чужой ничего не объясняет.
function playlistOwnerLabel(playlist) {
  const owner = playlist?.owner;
  const name = String(owner?.name || '').trim();
  const photo = String(owner?.photo || '').trim();
  if (name) return { label: name, photo };
  // Владельца ВК не прислал (старая база или удалённый автор) — честная подметка
  // вместо пустой строки.
  if (playlist?.mine || playlist?.editable) return { label: 'Вы', photo: '' };
  return { label: 'Автор подборки', photo: '' };
}

function playlistOwnerMarkup(playlist) {
  const { label, photo } = playlistOwnerLabel(playlist);
  const avatar = photo
    ? `<img class="owner-photo" src="${escapeHtml(photo)}" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer">`
    : '<span class="owner-photo owner-photo-empty">♫</span>';
  return `<span class="tile-owner">${avatar}<span class="owner-name">${escapeHtml(label)}</span></span>`;
}

// Аватар музыканта живёт в том же кэше обложек. Брать его из состояния, а не
// только подставлять в DOM, обязательно: главная перерисовывается на каждый
// переход, и вставленная картинка иначе пропадала бы до следующей загрузки.
function artistCoverMarkup(name) {
  const url = state.covers.get(`artist\u0000${name}`);
  if (url) return `<span class="artist-art"><img src="${url}" alt="" loading="lazy" draggable="false"></span>`;
  return `<span class="artist-art art-placeholder art-generated">${generatedCoverMarkup(`artist:${name || ''}`)}</span>`;
}

// Плитка подборки как в ВК: при наведении появляются редактирование, Play и
// «Перемешать» (вместо ненужной кнопки «Поделиться»).
function playlistTileMarkup(playlist) {
  const name = escapeHtml(playlist.name);
  const rawName = escapeHtml(playlist.name);
  return `
    <div class="playlist-tile" role="button" tabindex="0" draggable="true" data-open-playlist="${name}" aria-label="${name}">
      <span class="tile-art">
        ${playlistCoverMarkup(playlist.name)}
        <span class="tile-hover">
          ${playlist.editable ? `<button type="button" class="tile-action tile-action-edit" data-playlist-action="edit" data-playlist-name="${rawName}" title="Изменить плейлист" aria-label="Изменить плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4.2L19.4 8.8a2.1 2.1 0 0 0 0-3L18.2 4.6a2.1 2.1 0 0 0-3 0L4 15.8V20Z"/><path d="m13.8 6 4.2 4.2"/></svg></button>` : '<span class="tile-action-spacer" aria-hidden="true"></span>'}
          <button type="button" class="tile-action tile-action-play" data-playlist-action="play" data-playlist-name="${rawName}" title="Слушать плейлист" aria-label="Слушать плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6a.7.7 0 0 0 1.08.6l10.4-6.8a.7.7 0 0 0 0-1.2L9.08 4.6A.7.7 0 0 0 8 5.2Z" fill="currentColor" stroke="none"/></svg></button>
          <button type="button" class="tile-action tile-action-shuffle" data-playlist-action="shuffle" data-playlist-name="${rawName}" title="Перемешать" aria-label="Перемешать"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h3.2c4.6 0 6.6 10 11.2 10H21"/><path d="m18 14 3 3-3 3"/><path d="M3 17h3.2c1.4 0 2.6-.9 3.7-2.1M13.9 9.1C15 7.9 16.2 7 17.4 7H21"/><path d="m18 4 3 3-3 3"/></svg></button>
        </span>
      </span>
      <span class="tile-name">${name}</span>
      ${playlistOwnerMarkup(playlist)}
      <span class="tile-count">${playlist.count} ${pluralTracks(playlist.count)}</span>
    </div>`;
}

// Раздел «Плейлисты»: плитки с обложкой из ВК, автором и числом треков.
function renderPlaylistsPage() {
  const page = $('#playlists-page');
  if (!page) return;
  const active = state.view === 'playlists' && !state.playlist;
  page.hidden = !active;
  if (!active) return;
  const playlists = realPlaylists();
  $('#playlists-total').textContent = `${playlists.length} ${pluralBy(playlists.length, 'плейлист', 'плейлиста', 'плейлистов')}`;
  $('#playlists-page-grid').innerHTML = playlists.map(playlistTileMarkup).join('') || '<div class="shelf-empty">Плейлистов пока нет</div>';
  queuePlaylistCovers();
}

// Настройки — отдельная страница: папка, тема, ВК и обновления. Раньше всё это
// висело внизу бокового меню и отвлекало от музыки.
function renderSettings() {
  const page = $('#settings-page');
  if (!page) return;
  const active = state.view === 'settings';
  page.hidden = !active;
  if (!active) return;
  const path = state.library?.root || 'Папка не выбрана';
  const pathNode = $('#settings-library-path');
  if (pathNode) pathNode.textContent = path;
  renderThemeGrid();
}

function openPlaylist(name) {
  state.playlist = name;
  state.artist = null;
  state.view = 'playlists';
  // Строка поиска не должна незаметно фильтровать открытую подборку.
  state.search = '';
  state.searchAll = false;
  const input = $('#search-input');
  if (input) input.value = '';
  render();
  document.querySelector('.content')?.scrollTo({ top: 0 });
}

function openArtist(name) {
  state.artist = name;
  state.playlist = null;
  // Остаёмся в разделе «Музыканты»: так подсвечено меню, а крошка
  // «Музыканты» ведёт обратно к полному списку.
  state.view = 'artists';
  state.search = '';
  state.searchAll = false;
  const input = $('#search-input');
  if (input) input.value = '';
  render();
  document.querySelector('.content')?.scrollTo({ top: 0 });
}

// «Моя музыка» приходит из сканера как раздел, но в списке подборок ей быть
// незачем: она открывается из левого меню.
function realPlaylists() {
  return (state.library?.playlists || []).filter((playlist) => playlist.name !== 'Моя музыка');
}

// Состоит ли трек в подборке. Состав хранится в базе по ключу трека, поэтому
// проверка не зависит от того, в какой папке лежит файл.
function trackInPlaylist(track, name) {
  if (!track) return false;
  if (Array.isArray(track.playlists) && track.playlists.includes(name)) return true;
  return (state.library?.tracks || []).some(
    (item) => item.key === track.key && (item.playlists || []).includes(name),
  );
}

// Музыканты считаются по «Моей музыке», а не по всей библиотеке: иначе в
// список попадали исполнители из чужих подборок, которых человек не слушает.
// Отслеживаемые (как подписки в ВК) всегда идут первыми.
function artistSummary() {
  const counts = new Map();
  for (const track of uniqueTracks()) {
    if (track.inMyMusic === false) continue;
    const name = (track.artist || '').trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count, followed: state.followed.has(name) }))
    .sort((a, b) => Number(b.followed) - Number(a.followed)
      || b.count - a.count
      || a.name.localeCompare(b.name, 'ru'));
}

function saveFollowed() {
  localStorage.setItem('followedArtists', JSON.stringify([...state.followed]));
}

function toggleFollowArtist(name) {
  const artist = (name || '').trim();
  if (!artist) return;
  const following = !state.followed.has(artist);
  if (following) state.followed.add(artist);
  else state.followed.delete(artist);
  saveFollowed();
  render();
  showToast(following
    ? `«${artist}» теперь в «Моих музыкантах»`
    : `«${artist}» больше не отслеживается`);
}

function renderHome() {
  const home = $('#home-sections');
  if (!home) return;
  home.hidden = !isHome();
  if (!isHome()) return;

  renderHomeStats();
  renderYearPromo();
  renderHomeTop();
  renderHomeTopArtists();
  renderHomeRecent();

  const grid = $('#playlist-grid');
  grid.innerHTML = realPlaylists().map(playlistTileMarkup).join('') || '<div class="shelf-empty">Плейлистов пока нет</div>';

  const artists = artistSummary();
  const visible = artists.slice(0, 12);
  $('#artist-grid').innerHTML = visible.map((artist) => `
    <button class="artist-tile" data-open-artist="${escapeHtml(artist.name)}">
      ${artistCoverMarkup(artist.name)}
      <span class="tile-name">${escapeHtml(artist.name)}</span>
      <span class="tile-count">${artist.count} ${pluralTracks(artist.count)}</span>
    </button>`).join('') || '<div class="shelf-empty">Музыкантов пока нет</div>';
  const more = $('#artists-more');
  if (more) more.hidden = artists.length <= 12;
  queueArtistCovers(visible);
  queuePlaylistCovers();
}

// Верхняя полоса главной: четыре числа о коллекции. Они всегда есть, даже
// когда слушать ещё нечего, — экран не выглядит пустым.
function renderHomeStats() {
  const strip = $('#home-stats');
  if (!strip) return;
  const tracks = uniqueTracks().filter((track) => track.inMyMusic !== false);
  const artists = artistSummary().length;
  const playlists = realPlaylists().length;
  const bytes = (state.library?.tracks || []).reduce((sum, track) => sum + (Number(track.size) || 0), 0);
  const gigabytes = bytes > 0 ? (bytes / 1024 ** 3).toFixed(1).replace('.', ',') : '0';
  strip.innerHTML = `
    <div class="stat-card"><span class="stat-value">${tracks.length}</span><span class="stat-label">${pluralTracks(tracks.length)} в «Моей музыке»</span></div>
    <div class="stat-card"><span class="stat-value">${artists}</span><span class="stat-label">${pluralBy(artists, 'музыкант', 'музыканта', 'музыкантов')}</span></div>
    <div class="stat-card"><span class="stat-value">${playlists}</span><span class="stat-label">${pluralBy(playlists, 'подборка', 'подборки', 'подборок')}</span></div>
    <div class="stat-card"><span class="stat-value">${gigabytes} ГБ</span><span class="stat-label">музыки на диске</span></div>`;
}

// «Ваш топ» — по прослушиваниям за выбранный период. Пока данных нет,
// вместо пустой таблицы показываем, что нужно сделать.
function renderHomeTop() {
  const list = $('#top-tracks');
  if (!list) return;
  const range = state.playRange;
  document.querySelectorAll('[data-play-range]').forEach((button) => {
    button.classList.toggle('active', button.dataset.playRange === range);
  });
  const plays = playsList(range);
  const total = plays.reduce((sum, item) => sum + item.count, 0);
  const note = $('#top-note');
  if (note) {
    note.textContent = total
      ? `${total} ${pluralBy(total, 'прослушивание', 'прослушивания', 'прослушиваний')} ${rangeLabel(range)}`
      : `пока пусто ${rangeLabel(range)}`;
  }
  state.homeTop = plays.slice(0, 5).map((item) => item.track);
  if (!plays.length) {
    list.innerHTML = `
      <div class="home-empty">
        <strong>Здесь появится ваш топ</strong>
        <span>Включите пару треков — и плеер покажет, что вы слушаете чаще всего ${rangeLabel(range)}.</span>
        <button class="secondary-button" data-home-play-all>▶ Включить музыку</button>
      </div>`;
    return;
  }
  list.innerHTML = plays.slice(0, 5).map(({ track, count }, index) => `
    <button class="top-track" data-home-track="${track.id}" data-track-id="${track.id}">
      <span class="top-rank">${index + 1}</span>
      ${artMarkup(track, 'mini-art top-art', { editable: false })}
      <span class="top-text"><strong>${escapeHtml(track.title)}</strong><span>${escapeHtml(track.artist)}</span></span>
      <span class="top-count">${count}</span>
    </button>`).join('');
  queueCoverPrefetch(plays.slice(0, 5).map((item) => item.track));
}

// Соседняя карточка: те же прослушивания, но по музыкантам. Если слушать
// ещё не начали — показываем размер коллекции, чтобы блок не пустовал.
function renderHomeTopArtists() {
  const list = $('#top-artists');
  if (!list) return;
  const plays = playsList(state.playRange);
  const note = $('#top-artists-note');
  let items = [];
  let byPlays = false;
  if (plays.length) {
    byPlays = true;
    const counts = new Map();
    for (const { track, count } of plays) {
      counts.set(track.artist, (counts.get(track.artist) || 0) + count);
    }
    items = [...counts.entries()].map(([name, count]) => ({ name, count }));
  } else {
    items = artistSummary().slice(0, 6).map((artist) => ({ name: artist.name, count: artist.count }));
  }
  items.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
  items = items.slice(0, 6);
  if (note) note.textContent = byPlays ? `по прослушиваниям ${rangeLabel(state.playRange)}` : 'по размеру коллекции';
  if (!items.length) {
    list.innerHTML = '<div class="home-empty"><span>Музыкантов пока нет</span></div>';
    return;
  }
  const max = Math.max(...items.map((item) => item.count), 1);
  list.innerHTML = items.map((item) => `
    <button class="bar-row" data-open-artist="${escapeHtml(item.name)}">
      <span class="bar-name">${escapeHtml(item.name)}</span>
      <span class="bar-count">${item.count}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${Math.max(6, Math.round(item.count / max * 100))}%"></span></span>
    </button>`).join('');
}

// Полка «Недавно слушали»: последние треки из истории, с обложками.
function renderHomeRecent() {
  const block = $('#recent-block');
  const shelf = $('#recent-shelf');
  if (!block || !shelf) return;
  const tracks = state.recent.map((ref) => findByRef(ref)).filter(Boolean).slice(0, 12);
  state.homeRecent = tracks;
  block.hidden = !tracks.length;
  if (!tracks.length) {
    shelf.innerHTML = '';
    return;
  }
  shelf.innerHTML = tracks.map((track) => `
    <button class="recent-card" data-home-track="${track.id}" data-track-id="${track.id}">
      ${artMarkup(track, 'mini-art recent-art', { editable: false })}
      <span class="tile-name">${escapeHtml(track.title)}</span>
      <span class="tile-count">${escapeHtml(track.artist)}</span>
    </button>`).join('');
  queueCoverPrefetch(tracks);
}


// ---- Итоги года -------------------------------------------------------------

const YEAR_MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const YEAR_MONTHS_IN = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'];
const YEAR_WEEKDAYS = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
const UNKNOWN_ARTIST_NAME = 'Неизвестный исполнитель';

// Секунды в человеческом виде: «2 ч 15 мин», «45 минут».
function formatListenTime(seconds) {
  const totalMinutes = Math.round((Number(seconds) || 0) / 60);
  if (totalMinutes < 1) return 'меньше минуты';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours && minutes) return `${hours} ч ${minutes} мин`;
  if (hours) return `${hours} ${pluralBy(hours, 'час', 'часа', 'часов')}`;
  return `${minutes} ${pluralBy(minutes, 'минута', 'минуты', 'минут')}`;
}

function formatDayLabel(day) {
  const date = new Date(`${day}T12:00:00`);
  if (Number.isNaN(date.getTime())) return day;
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

// Длительности из ВК нужны только для оценки минут за старые дни: спрашиваем
// один раз за запуск.
async function ensureKnownDurations() {
  if (state.knownDurations) return;
  state.knownDurations = {};
  try {
    const result = await window.musicAPI.getKnownDurations?.();
    if (result?.durations && typeof result.durations === 'object') state.knownDurations = result.durations;
  } catch { /* без оценок длительности обойдёмся средним значением */ }
  if (state.yearStory) refreshYearStory();
  else if (state.library && isHome()) renderYearPromo();
}

function yearHasData(year) {
  const prefix = `${year}-`;
  if (Object.keys(readPlayLog().days || {}).some((day) => day.startsWith(prefix))) return true;
  return Object.keys(listenStore.days || {}).some((day) => day.startsWith(prefix));
}

function availableYears() {
  const years = new Set([String(new Date().getFullYear())]);
  for (const day of Object.keys(readPlayLog().days || {})) {
    if (/^\d{4}-/.test(day)) years.add(day.slice(0, 4));
  }
  for (const day of Object.keys(listenStore.days || {})) {
    if (/^\d{4}-/.test(day)) years.add(day.slice(0, 4));
  }
  return [...years].sort().reverse();
}

// Сводка за год. Секунды берём из listenTimeV1 (реальное время игры). За дни,
// когда учёта времени ещё не было, минуты оцениваем как «прослушивания ×
// длительность трека», а если длительность неизвестна — по 3 минуты.
function buildYearReport(year) {
  const prefix = `${year}-`;
  const log = readPlayLog();
  const byKey = new Map();
  for (const track of uniqueTracks()) {
    if (track.key && track.key !== '\u0000' && !byKey.has(track.key)) byKey.set(track.key, track);
  }
  const durationOf = (key) => {
    const known = Number(listenStore.durations?.[key] ?? state.knownDurations?.[key]);
    return Number.isFinite(known) && known > 1 ? known : DEFAULT_TRACK_SECONDS;
  };
  const dayKeys = new Set();
  for (const day of Object.keys(log.days || {})) if (day.startsWith(prefix)) dayKeys.add(day);
  for (const day of Object.keys(listenStore.days || {})) if (day.startsWith(prefix)) dayKeys.add(day);

  const playsByKey = new Map();
  const secondsByKey = new Map();
  const months = new Array(12).fill(0);
  const hours = new Array(24).fill(0);
  const weekdays = new Array(7).fill(0);
  const daysList = [];
  let totalSeconds = 0;
  let playsTotal = 0;
  let estimated = false;
  let hasHours = false;

  for (const day of [...dayKeys].sort()) {
    const playsBucket = log.days?.[day] && typeof log.days[day] === 'object' ? log.days[day] : {};
    const info = listenStore.days?.[day] && typeof listenStore.days[day] === 'object' ? listenStore.days[day] : {};
    let seconds = Number(info.seconds) || 0;
    const dayEstimated = !(seconds > 0);
    if (dayEstimated) {
      for (const [key, count] of Object.entries(playsBucket)) {
        seconds += (Number(count) || 0) * durationOf(key);
      }
    }
    let dayPlays = 0;
    for (const [key, count] of Object.entries(playsBucket)) {
      const n = Number(count) || 0;
      if (n <= 0) continue;
      dayPlays += n;
      playsByKey.set(key, (playsByKey.get(key) || 0) + n);
      if (dayEstimated) secondsByKey.set(key, (secondsByKey.get(key) || 0) + n * durationOf(key));
    }
    if (!dayEstimated) {
      for (const [key, sec] of Object.entries(info.tracks || {})) {
        const n = Number(sec) || 0;
        if (n > 0) secondsByKey.set(key, (secondsByKey.get(key) || 0) + n);
      }
    }
    if (dayEstimated && seconds > 0) estimated = true;
    totalSeconds += seconds;
    playsTotal += dayPlays;
    const date = new Date(`${day}T12:00:00`);
    if (seconds > 0 && !Number.isNaN(date.getTime())) {
      months[date.getMonth()] += seconds;
      weekdays[(date.getDay() + 6) % 7] += seconds;
    }
    for (const [hour, sec] of Object.entries(info.hours || {})) {
      const h = Number(hour);
      const n = Number(sec) || 0;
      if (h >= 0 && h < 24 && n > 0) { hours[h] += n; hasHours = true; }
    }
    if (seconds > 0) {
      const dayTracks = Object.entries(playsBucket)
        .map(([key, count]) => ({ track: byKey.get(key), plays: Number(count) || 0 }))
        .filter((item) => item.track && item.plays > 0)
        .sort((a, b) => b.plays - a.plays || a.track.title.localeCompare(b.track.title, 'ru'))
        .slice(0, 4)
        .map((item) => item.track);
      daysList.push({ day, seconds, plays: dayPlays, estimated: dayEstimated, tracks: dayTracks });
    }
  }

  const topTracks = [...playsByKey.entries()]
    .map(([key, plays]) => ({ key, plays, seconds: secondsByKey.get(key) || 0, track: byKey.get(key) }))
    .filter((item) => item.track)
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.track.title.localeCompare(b.track.title, 'ru'))
    .slice(0, 10);

  const artistMap = new Map();
  for (const [key, plays] of playsByKey) {
    const track = byKey.get(key);
    const name = track?.artist || UNKNOWN_ARTIST_NAME;
    const entry = artistMap.get(name) || { name, plays: 0, seconds: 0, favorite: null };
    entry.plays += plays;
    entry.seconds += secondsByKey.get(key) || 0;
    // Любимый трек этого исполнителя у тебя — тот, что включался чаще других.
    if (track && (!entry.favorite || plays > entry.favorite.plays)) {
      entry.favorite = { track, plays };
    }
    artistMap.set(name, entry);
  }
  const topArtists = [...artistMap.values()]
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.name.localeCompare(b.name, 'ru'))
    .slice(0, 10);

  // Подборка: прослушивание засчитывается каждой подборке, в которой состоит
  // трек. «Моя музыка» — не подборка, её сюда не пишем.
  const membership = new Map();
  for (const row of state.library?.tracks || []) {
    if (!row.key || row.key === '\u0000') continue;
    let names = membership.get(row.key);
    if (!names) { names = new Set(); membership.set(row.key, names); }
    for (const name of row.playlists || []) if (name && name !== 'Моя музыка') names.add(name);
  }
  const playlistPlays = new Map();
  const playlistFavorites = new Map();
  for (const [key, plays] of playsByKey) {
    const track = byKey.get(key);
    for (const name of membership.get(key) || []) {
      playlistPlays.set(name, (playlistPlays.get(name) || 0) + plays);
      const current = playlistFavorites.get(name);
      if (track && (!current || plays > current.plays)) playlistFavorites.set(name, { track, plays });
    }
  }
  const topPlaylists = [...playlistPlays.entries()]
    .map(([name, plays]) => ({ name, plays, favorite: playlistFavorites.get(name) || null }))
    .sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name, 'ru'))
    .slice(0, 6);

  const topDay = daysList.reduce((best, item) => (!best || item.seconds > best.seconds ? item : best), null);
  let topHour = -1;
  if (hasHours) {
    let best = 0;
    hours.forEach((sec, hour) => { if (sec > best) { best = sec; topHour = hour; } });
  }
  let topWeekday = -1;
  {
    let best = 0;
    weekdays.forEach((sec, index) => { if (sec > best) { best = sec; topWeekday = index; } });
  }

  // Самая длинная серия дней подряд с музыкой.
  let longestStreak = 0;
  let streak = 0;
  let previous = null;
  for (const item of daysList) {
    const date = new Date(`${item.day}T12:00:00`);
    if (Number.isNaN(date.getTime())) { previous = null; streak = 0; continue; }
    if (previous) {
      const gap = Math.round((date - previous) / 86400000);
      streak = gap === 1 ? streak + 1 : 1;
    } else {
      streak = 1;
    }
    previous = date;
    if (streak > longestStreak) longestStreak = streak;
  }

  return {
    year,
    totalSeconds,
    plays: playsTotal,
    uniqueTracks: playsByKey.size,
    artists: artistMap.size,
    days: daysList.length,
    estimated,
    hasHours,
    hours,
    months,
    weekdays,
    topTracks,
    topArtists,
    topPlaylists,
    topDay,
    daysList,
    topHour,
    topWeekday,
    longestStreak,
    avgDaySeconds: daysList.length ? totalSeconds / daysList.length : 0,
    topTrack: topTracks[0] || null,
    topArtist: topArtists[0] || null,
  };
}

// ---- Итоги года: событие-сторис ---------------------------------------------
//
// «Итоги года» — не постоянный раздел меню, а событие: на главной появляется
// карточка-приглашение, а по клику открывается маленькое вертикальное
// слайдшоу, как сторис в ВК. Слайды листаются сами, с полосками прогресса;
// можно листать стрелками, ставить на паузу и закрыть в любой момент.

const YEAR_STORY_THEMES = ['theme-violet', 'theme-sunset', 'theme-ocean', 'theme-neon', 'theme-ember', 'theme-berry', 'theme-forest', 'theme-midnight'];

// Год, за который уже есть что показать. Свежий год важнее прошлого.
function latestYearWithData() {
  return availableYears().find((year) => {
    const report = buildYearReport(year);
    return report.plays > 0 || report.totalSeconds > 0;
  }) || null;
}

// Маленькие полоски по месяцам прямо на карточке-приглашении.
function promoBarsMarkup(report) {
  const max = Math.max(...report.months, 1);
  return `<span class="year-promo-bars" aria-hidden="true">${report.months
    .map((seconds) => `<span style="height:${seconds > 0 ? Math.max(8, Math.round(seconds / max * 100)) : 5}%"></span>`)
    .join('')}</span>`;
}

// Карточка-приглашение на главной. Пока итогов нет — её не видно: пустое
// событие только мешает.
function renderYearPromo() {
  const promo = $('#year-promo');
  if (!promo) return;
  const year = state.library ? latestYearWithData() : null;
  const report = year ? buildYearReport(year) : null;
  if (!year || !report || (!report.plays && !report.totalSeconds)) {
    promo.hidden = true;
    promo.innerHTML = '';
    return;
  }
  const seen = localStorage.getItem(`yearStorySeen:${year}`) === '1';
  promo.hidden = false;
  promo.dataset.year = year;
  promo.innerHTML = `
    <span class="year-promo-copy">
      <span class="year-promo-kicker">✦ ИТОГИ ${escapeHtml(year)} ГОДА${seen ? '' : '<span class="year-promo-new">Новое</span>'}</span>
      <span class="year-promo-title">Твой год в музыке</span>
      <span class="year-promo-sub">${escapeHtml(formatListenTime(report.totalSeconds))} · ${report.plays} ${pluralBy(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')} · ${report.uniqueTracks} ${pluralTracks(report.uniqueTracks)}</span>
    </span>
    ${promoBarsMarkup(report)}
    <span class="year-promo-go">▶ Смотреть</span>`;
}

// Всплывающая плашка про итоги года. Показывается на любой вкладке, пока
// её не закроют крестиком (запоминаем для этого года) или не откроют сторис.
function renderYearToast() {
  const toast = $('#year-toast');
  if (!toast) return;
  const year = state.library ? latestYearWithData() : null;
  const report = year ? buildYearReport(year) : null;
  const unavailable = !year || !report || (!report.plays && !report.totalSeconds) || !!state.yearStory;
  if (unavailable
    || localStorage.getItem(`yearStorySeen:${year}`) === '1'
    || localStorage.getItem(`yearStoryDismissed:${year}`) === '1') {
    toast.hidden = true;
    return;
  }
  toast.hidden = false;
  toast.dataset.year = year;
  const sub = $('#year-toast-sub');
  if (sub) sub.textContent = `${formatListenTime(report.totalSeconds)} · ${report.plays} ${pluralBy(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}`;
}

function dismissYearToast() {
  const toast = $('#year-toast');
  if (!toast) return;
  const year = toast.dataset.year || latestYearWithData();
  if (year) localStorage.setItem(`yearStoryDismissed:${year}`, '1');
  toast.hidden = true;
}

function yearFactGlyph(type) {
  const glyphs = {
    day: '<circle cx="24" cy="24" r="8.5" fill="currentColor"/><g stroke="currentColor" stroke-width="3.4" stroke-linecap="round"><path d="M24 6.5v5M24 36.5v5M6.5 24h5M36.5 24h5M11.6 11.6l3.5 3.5M32.9 32.9l3.5 3.5M11.6 36.4l3.5-3.5M32.9 15.1l3.5-3.5"/></g>',
    artist: '<rect x="18" y="6.5" width="12" height="21" rx="6" fill="currentColor"/><path d="M12 23a12 12 0 0 0 24 0M24 35v6M16.5 41.5h15" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/>',
    time: '<circle cx="24" cy="24" r="15" fill="currentColor"/><path d="M24 14.5V24l6.2 4.1" fill="none" stroke="var(--tile-accent, #4338aa)" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24" cy="24" r="2.3" fill="var(--tile-accent, #4338aa)"/>',
    weekday: '<rect x="8" y="11" width="32" height="29" rx="6" fill="currentColor"/><path d="M8 20.5h32" stroke="var(--tile-accent, #0f64a8)" stroke-width="3" opacity=".5"/><path d="M16 7v7.5M32 7v7.5" stroke="currentColor" stroke-width="3.4" stroke-linecap="round"/><g fill="var(--tile-accent, #0f64a8)"><circle cx="16" cy="27.5" r="2"/><circle cx="24" cy="27.5" r="2"/><circle cx="32" cy="27.5" r="2"/><circle cx="16" cy="34.5" r="2"/><circle cx="24" cy="34.5" r="2"/></g>',
    streak: '<path d="M25 5c1 8 9 11 9 21a10 10 0 0 1-20 0c0-5 3-8 5-11 .5 3 2 4 3 5 1-6 1-10 3-15Z" fill="currentColor"/><path d="M24 23.5c-2 3-4 5-4 8a4 4 0 0 0 8 0c0-3-2-5-4-8Z" fill="var(--tile-accent, #ffe7a0)"/>',
    avg: '<g fill="currentColor"><rect x="8" y="27" width="7.5" height="13" rx="2.5"/><rect x="20" y="19" width="7.5" height="21" rx="2.5"/><rect x="32" y="10" width="7.5" height="30" rx="2.5"/></g><path d="M35.5 5.5l1.2 2.6 2.6 1.2-2.6 1.2-1.2 2.6-1.2-2.6-2.6-1.2 2.6-1.2Z" fill="var(--tile-accent, #fff3b0)"/>',
    moon: '<path d="M34 31A14 14 0 0 1 17 12a14.5 14.5 0 1 0 17 19Z" fill="currentColor"/><circle cx="33" cy="13" r="2" fill="var(--tile-accent, #ffe7a0)"/><circle cx="39" cy="20" r="1.3" fill="var(--tile-accent, #ffe7a0)"/>',
    sun: '<circle cx="24" cy="24" r="9" fill="currentColor"/><g stroke="currentColor" stroke-width="3.4" stroke-linecap="round"><path d="M24 6v5M24 37v5M6 24h5M37 24h5M11.3 11.3l3.5 3.5M33.2 33.2l3.5 3.5M11.3 36.7l3.5-3.5M33.2 14.8l3.5-3.5"/></g>',
    heart: '<path d="M24 40 11 27a9.5 9.5 0 0 1 13-13.6l.1.1.1-.1A9.5 9.5 0 0 1 37 27L24 40Z" fill="currentColor"/><path d="M17 21.5c0-2.5 1.6-4 3.6-4.2" fill="none" stroke="var(--tile-accent, #ffe7a0)" stroke-width="2.6" stroke-linecap="round"/>',
  };
  const kind = type === 'mic' ? 'artist' : type === 'clock' ? 'time' : type === 'calendar' ? 'weekday' : type === 'flame' ? 'streak' : type === 'chart' ? 'avg' : type;
  return `<svg viewBox="0 0 48 48" aria-hidden="true">${glyphs[kind] || glyphs.day}</svg>`;
}

function yearFactIcon(type) {
  return `<span class="year-story-tile-icon" aria-hidden="true">${yearFactGlyph(type)}</span>`;
}

function storyFactArtMarkup(tracks = []) {
  const items = tracks.slice(0, 4).map((track) => `<span>${artMarkup(track, 'year-story-fact-art', { editable: false })}</span>`).join('');
  return items ? `<span class="year-story-fact-collage" aria-hidden="true">${items}</span>` : '';
}

function yearFacts(report) {
  const facts = [];
  if (report.topDay) {
    facts.push({
      type: 'day',
      value: formatListenTime(report.topDay.seconds),
      title: 'Самый активный день',
      sub: formatDayLabel(report.topDay.day),
      tracks: report.topDay.tracks || [],
    });
  }
  if (report.topArtist) {
    facts.push({
      type: 'artist',
      value: report.topArtist.name,
      title: 'Исполнитель года',
      sub: `${report.topArtist.plays} ${pluralBy(report.topArtist.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}`,
    });
  }
  if (report.hasHours && report.topHour >= 0) {
    facts.push({
      type: 'time',
      value: `${String(report.topHour).padStart(2, '0')}:00`,
      title: 'Любимое время',
      sub: 'чаще всего звучит музыка',
    });
  }
  if (report.topWeekday >= 0) {
    facts.push({
      type: 'weekday',
      value: YEAR_WEEKDAYS[report.topWeekday],
      title: 'Любимый день недели',
      sub: 'когда музыки больше всего',
    });
  }
  if (report.longestStreak > 1) {
    facts.push({
      type: 'streak',
      value: `${report.longestStreak} ${pluralBy(report.longestStreak, 'день', 'дня', 'дней')}`,
      title: 'Серия подряд',
      sub: 'с музыкой без перерыва',
    });
  }
  if (report.days > 0) {
    facts.push({
      type: 'avg',
      value: formatListenTime(report.avgDaySeconds),
      title: 'В среднем за день',
      sub: 'когда музыка звучит',
    });
  }
  return facts;
}

function yearMonthBarsMarkup(report) {
  const max = Math.max(...report.months, 1);
  return report.months.map((seconds, index) => `
    <span class="year-story-month${seconds > 0 ? ' has' : ''}" title="${YEAR_MONTHS[index]}: ${escapeHtml(seconds > 0 ? formatListenTime(seconds) : '—')}">
      <span class="year-story-month-bar"><span style="height:${seconds > 0 ? Math.max(5, Math.round(seconds / max * 100)) : 0}%;animation-delay:${index * 45}ms"></span></span>
      <span class="year-story-month-label">${YEAR_MONTHS[index]}</span>
    </span>`).join('');
}

// Календарь активности: 12 полосок-месяцев, яркость клетки — сколько слушал
// в этот день. Знакомый по итогам года «тепловой» календарь.
function yearCalendarMarkup(report) {
  const active = new Map((report.daysList || []).map((item) => [item.day, item.seconds]));
  const max = Math.max(1, ...active.values());
  const year = report.year;
  const rows = YEAR_MONTHS.map((label, month) => {
    const total = new Date(Number(year), month + 1, 0).getDate();
    const cells = [];
    for (let day = 1; day <= total; day += 1) {
      const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const seconds = active.get(key) || 0;
      if (seconds > 0) {
        const strength = Math.max(30, Math.round(seconds / max * 100));
        const delay = (month * 31 + day) * 3;
        cells.push(`<span class="year-story-heat-day has" style="--h:${strength}%;animation-delay:${delay}ms" title="${escapeHtml(key)}: ${escapeHtml(formatListenTime(seconds))}"></span>`);
      } else {
        cells.push('<span class="year-story-heat-day"></span>');
      }
    }
    return `<span class="year-story-heat-row"><span class="year-story-heat-label">${label}</span><span class="year-story-heat-days">${cells.join('')}</span></span>`;
  }).join('');
  return `<div class="year-story-heat" aria-label="Календарь прослушиваний">${rows}</div>`;
}

// «Вайб года» — шуточный итог в духе персональных подборок из стримингов.
function yearVibe(report) {
  if (!report.plays) return null;
  const hour = report.hasHours && report.topHour >= 0 ? report.topHour : null;
  const artistShare = report.topArtist ? report.topArtist.plays / report.plays : 0;
  if (artistShare >= 0.18) {
    return { type: 'heart', title: 'Верный фанат', text: `${report.topArtist.name} — главный герой года` };
  }
  if (hour !== null && (hour >= 22 || hour < 5)) {
    return { type: 'moon', title: 'Ночной меломан', text: 'музыка чаще всего звучит после 22:00' };
  }
  if (hour !== null && hour >= 5 && hour < 12) {
    return { type: 'sun', title: 'Утренний вайб', text: 'день начинается с любимых треков' };
  }
  if (hour !== null && hour >= 12 && hour < 17) {
    return { type: 'sun', title: 'Дневной ритм', text: 'музыка держит темп в течение дня' };
  }
  if (artistShare >= 0.1) {
    return { type: 'heart', title: 'Преданный слушатель', text: `${report.topArtist.name} — главный герой года` };
  }
  return { type: 'moon', title: 'Вечерний меломан', text: 'музыка чаще всего звучит вечером' };
}

function storyTrackArt(track, className = 'story-row-art') {
  return `<span class="year-story-artwrap" data-track-id="${escapeHtml(track.id)}">${artMarkup(track, `mini-art ${className}`, { editable: false })}</span>`;
}

// Все слайды собираются из уже готового отчёта: так один и тот же расчёт
// кормит и карточку на главной, и само слайдшоу.
function buildYearStorySlides(report) {
  const year = report.year;
  const slides = [];
  const theme = (index) => YEAR_STORY_THEMES[index % YEAR_STORY_THEMES.length];
  // Звук на фоне: трек года, любимый трек главного исполнителя и лучший трек
  // из любимой подборки. На каждом слайде играет тот, что к нему подходит.
  const topTrack = report.topTrack?.track || null;
  const artistFav = report.topArtist?.favorite?.track || null;
  const playlistFav = report.topPlaylists[0]?.favorite?.track || null;
  // Спокойная нейтральная мелодия для интро: звучит до объявления трека года,
  // чтобы не раскрывать главный трек раньше времени.
  const introTrack = storyIntroSound();
  // Саундтрек идёт непрерывными блоками и совпадает с тем, что на экране:
  // интро (0–1) → трек года и топ (2–3) → любимый трек исполнителя (4) →
  // любимый трек подборки и финальные слайды (5–8). Повторы не возвращаются.
  const blockForKind = {
    intro: introTrack,
    numbers: introTrack,
    track: topTrack || artistFav || playlistFav || introTrack,
    top: topTrack || artistFav || playlistFav || introTrack,
    artist: artistFav || topTrack || playlistFav || introTrack,
    playlist: playlistFav || artistFav || topTrack || introTrack,
    facts: playlistFav || artistFav || topTrack || introTrack,
    months: playlistFav || artistFav || topTrack || introTrack,
    final: playlistFav || artistFav || topTrack || introTrack,
  };
  const usedSoundKeys = new Set();
  let currentSound = introTrack;
  const minutes = Math.round(report.totalSeconds / 60);
  const eqMarkup = '<span class="year-story-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';

  if (!report.plays && !report.totalSeconds) {
    return [{
      kind: 'empty',
      theme: 'theme-midnight',
      duration: 0,
      sound: null,
      html: `<div class="year-story-inner center">
        <span class="year-story-kicker">ИТОГИ ${escapeHtml(year)} ГОДА</span>
        <div class="year-story-big-title">Ещё впереди</div>
        <div class="year-story-caption">Включи пару треков — и здесь появится, сколько ты слушал, что было чаще всего и другие приколы.</div>
        <button class="year-story-btn" data-story-action="play-all">▶ Включить музыку</button>
      </div>`,
    }];
  }

  slides.push({
    kind: 'intro',
    theme: theme(0),
    duration: 5600,
    html: `<div class="year-story-inner center">
      <span class="year-story-kicker">ИТОГИ ГОДА</span>
      <div class="year-story-giant-year">${escapeHtml(year)}</div>
      <div class="year-story-headline">${escapeHtml(formatListenTime(report.totalSeconds))}</div>
      <div class="year-story-caption">в музыке · ${report.plays} ${pluralBy(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}</div>
      <div class="year-story-swipe">Листай, чтобы увидеть свой год →</div>
    </div>`,
  });

  slides.push({
    kind: 'numbers',
    theme: theme(1),
    duration: 7400,
    html: `<div class="year-story-inner">
      <span class="year-story-kicker">ЦИФРЫ ГОДА</span>
      <div class="year-story-big-title">Твой год в цифрах</div>
      <div class="year-story-num-grid">
        <div class="year-story-num wide"><strong data-count="${minutes}">${minutes}</strong><span>${pluralBy(minutes, 'минута', 'минуты', 'минут')} прослушано</span></div>
        <div class="year-story-num"><strong data-count="${report.plays}">${report.plays}</strong><span>${pluralBy(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}</span></div>
        <div class="year-story-num"><strong data-count="${report.uniqueTracks}">${report.uniqueTracks}</strong><span>${pluralTracks(report.uniqueTracks)} разных</span></div>
        <div class="year-story-num"><strong data-count="${report.artists}">${report.artists}</strong><span>${pluralBy(report.artists, 'исполнитель', 'исполнителя', 'исполнителей')}</span></div>
        <div class="year-story-num"><strong data-count="${report.days}">${report.days}</strong><span>${pluralBy(report.days, 'день', 'дня', 'дней')} с музыкой</span></div>
      </div>
    </div>`,
  });

  if (report.topTrack) {
    const item = report.topTrack;
    slides.push({
      kind: 'track',
      theme: theme(2),
      duration: 8800,
      html: `<div class="year-story-inner center">
        <span class="year-story-kicker">ТРЕК ГОДА</span>
        ${storyTrackArt(item.track, 'year-story-art')}
        <div class="year-story-big-title">${escapeHtml(item.track.title)}</div>
        <div class="year-story-artist">${escapeHtml(item.track.artist)}</div>
        <div class="year-story-badge">${item.plays} ${pluralBy(item.plays, 'раз', 'раза', 'раз')}${item.seconds > 0 ? ` · ${escapeHtml(formatListenTime(item.seconds))}` : ''}</div>
        <button class="year-story-btn" data-story-action="track" data-story-value="${escapeHtml(item.track.id)}">▶ Слушать</button>
      </div>`,
    });
  }

  if (report.topTracks.length > 1) {
    const rows = report.topTracks.slice(0, 5).map((item, index) => `
      <button class="year-story-row" data-story-action="track" data-story-value="${escapeHtml(item.track.id)}">
        <span class="year-story-rank">${index + 1}</span>
        ${storyTrackArt(item.track)}
        <span class="year-story-row-text"><strong>${escapeHtml(item.track.title)}</strong><span>${escapeHtml(item.track.artist)}</span></span>
        <span class="year-story-row-count">${item.plays} ${pluralBy(item.plays, 'раз', 'раза', 'раз')}</span>
      </button>`).join('');
    slides.push({
      kind: 'top',
      theme: theme(3),
      duration: 9600,
      html: `<div class="year-story-inner">
        <span class="year-story-kicker">ТОП ТРЕКОВ</span>
        <div class="year-story-big-title">Чаще всего включал</div>
        <div class="year-story-rows">${rows}</div>
        <button class="year-story-btn" data-story-action="play-top">▶ Слушать топ-5 года</button>
      </div>`,
    });
  }

  if (report.topArtist) {
    const maxPlays = Math.max(...report.topArtists.map((item) => item.plays), 1);
    const fav = report.topArtist.favorite;
    const rows = report.topArtists.slice(0, 5).map((item, index) => `
      <button class="year-story-row artist" data-story-action="artist" data-story-value="${escapeHtml(item.name)}">
        <span class="year-story-rank">${index + 1}</span>
        <span class="year-story-artist-art">${artistCoverMarkup(item.name)}</span>
        <span class="year-story-row-text"><strong>${escapeHtml(item.name)}</strong><span>${item.plays} ${pluralBy(item.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}</span></span>
        <span class="year-story-row-bar"><span style="width:${Math.max(6, Math.round(item.plays / maxPlays * 100))}%"></span></span>
      </button>`).join('');
    slides.push({
      kind: 'artist',
      theme: theme(4),
      duration: 9000,
      html: `<div class="year-story-inner">
        <span class="year-story-kicker">ИСПОЛНИТЕЛЬ ГОДА</span>
        <div class="year-story-big-title">${escapeHtml(report.topArtist.name)}</div>
        <div class="year-story-caption">${report.topArtist.plays} ${pluralBy(report.topArtist.plays, 'прослушивание', 'прослушивания', 'прослушиваний')} за год</div>
        ${fav ? `<button class="year-story-fav" data-story-action="track" data-story-value="${escapeHtml(fav.track.id)}">
          ${eqMarkup}
          <span class="year-story-fav-text"><span>любимый трек у тебя</span><strong>${escapeHtml(fav.track.title)}</strong></span>
          <span class="year-story-fav-count">${fav.plays} ${pluralBy(fav.plays, 'раз', 'раза', 'раз')}</span>
        </button>` : ''}
        <div class="year-story-rows">${rows}</div>
      </div>`,
    });
  }

  if (report.topPlaylists[0]) {
    const item = report.topPlaylists[0];
    const fav = item.favorite;
    slides.push({
      kind: 'playlist',
      theme: theme(5),
      duration: 7600,
      html: `<div class="year-story-inner center">
        <span class="year-story-kicker">ЛЮБИМАЯ ПОДБОРКА</span>
        <span class="year-story-cover-wrap" data-open-playlist="${escapeHtml(item.name)}" data-playlist="${escapeHtml(item.name)}" data-story-action="playlist" data-story-value="${escapeHtml(item.name)}">
          <span class="tile-art year-story-cover">${playlistCoverMarkup(item.name)}</span>
        </span>
        <div class="year-story-big-title">${escapeHtml(item.name)}</div>
        <div class="year-story-badge">${item.plays} ${pluralBy(item.plays, 'прослушивание', 'прослушивания', 'прослушиваний')}</div>
        ${fav ? `<button class="year-story-fav compact" data-story-action="track" data-story-value="${escapeHtml(fav.track.id)}">
          ${eqMarkup}
          <span class="year-story-fav-text"><span>чаще всего из неё</span><strong>${escapeHtml(fav.track.title)}</strong></span>
        </button>` : ''}
        <button class="year-story-btn ghost" data-story-action="playlist" data-story-value="${escapeHtml(item.name)}">Открыть подборку</button>
      </div>`,
    });
  }

  const facts = yearFacts(report);
  if (facts.length) {
    slides.push({
      kind: 'facts',
      theme: theme(6),
      duration: 9000,
      html: `<div class="year-story-inner">
        <span class="year-story-kicker">ПРИКОЛЫ ГОДА</span>
        <div class="year-story-big-title">Самое заметное</div>
        <div class="year-story-facts">${facts.slice(0, 5).map((fact, index) => `
          <div class="year-story-fact kind-${fact.type || 'day'}${index === 0 ? ' hero' : ''}" style="animation-delay:${index * 90}ms">
            ${yearFactIcon(fact.type)}
            <span class="year-story-fact-text">
              <strong>${escapeHtml(fact.title)}</strong>
              <span class="year-story-fact-value">${escapeHtml(fact.value)}</span>
              <span class="year-story-fact-sub">${escapeHtml(fact.sub)}</span>
            </span>
            ${index === 0 && fact.tracks?.length ? storyFactArtMarkup(fact.tracks) : ''}
          </div>`).join('')}</div>
      </div>`,
    });
  }

  if (report.months.some((seconds) => seconds > 0)) {
    const bestMonth = report.months.indexOf(Math.max(...report.months));
    slides.push({
      kind: 'months',
      theme: theme(7),
      duration: 8400,
      html: `<div class="year-story-inner">
        <span class="year-story-kicker">ПО МЕСЯЦАМ</span>
        <div class="year-story-big-title">Как шёл год</div>
        <div class="year-story-months">${yearMonthBarsMarkup(report)}</div>
        <div class="year-story-caption">Больше всего музыки — в ${YEAR_MONTHS_IN[bestMonth]}</div>
        ${yearCalendarMarkup(report)}
      </div>`,
    });
  }

  slides.push({
    kind: 'final',
    theme: theme(8),
    duration: 0,
    html: `<div class="year-story-inner center">
      <span class="year-story-kicker">ИТОГИ ${escapeHtml(year)} ГОДА</span>
      <div class="year-story-headline">Это был твой год</div>
      <div class="year-story-caption">${escapeHtml(formatListenTime(report.totalSeconds))} · ${report.plays} ${pluralBy(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')} · ${report.uniqueTracks} ${pluralTracks(report.uniqueTracks)}</div>
      ${(() => { const vibe = yearVibe(report); return vibe ? `<div class="year-story-vibe kind-${vibe.type}">${yearFactIcon(vibe.type)}<span><span>ТВОЙ ВАЙБ ГОДА</span><strong>${vibe.title}</strong><span>${vibe.text}</span></span></div>` : ''; })()}
      ${report.topTrack ? `<button class="year-story-btn" data-story-action="track" data-story-value="${escapeHtml(report.topTrack.track.id)}">▶ Слушать трек года</button>` : ''}
      <button class="year-story-btn ghost" data-story-action="close">Закрыть</button>
      <button class="year-story-replay" data-story-action="replay">↺ Смотреть ещё раз</button>
    </div>`,
  });

  // Звук выбираем по типу слайда: блоки идут подряд и не повторяются.
  return slides.map((slide) => {
    const candidate = blockForKind[slide.kind] || currentSound;
    const key = candidate.key || candidate.id || candidate.url;
    if (!usedSoundKeys.has(key)) {
      usedSoundKeys.add(key);
      currentSound = candidate;
    }
    return { ...slide, sound: currentSound };
  });
}

function storyIntroSound() {
  return {
    key: 'story-intro',
    title: 'Спокойная мелодия',
    artist: 'Итоги года',
    url: new URL('./assets/story-intro.mp3', window.location.href).href,
  };
}

function loadYearStory(year) {
  const story = state.yearStory;
  if (!story) return;
  const report = buildYearReport(year);
  story.year = year;
  story.report = report;
  story.slides = buildYearStorySlides(report);
  story.index = Math.min(story.index || 0, story.slides.length - 1);
  const yearButton = $('#year-story-year');
  if (yearButton) {
    yearButton.hidden = false;
    yearButton.disabled = (story.years?.length || 0) <= 1;
    yearButton.textContent = year;
    yearButton.title = (story.years?.length || 0) > 1 ? 'Сменить год' : `Итоги ${year} года`;
  }
  queueCoverPrefetch(report.topTracks.map((item) => item.track));
  if (report.topDay?.tracks?.length) queueCoverPrefetch(report.topDay.tracks);
  if (report.topArtists.length) queueArtistCovers(report.topArtists.slice(0, 6).map((artist) => ({ name: artist.name })));
  queuePlaylistCovers();
}

// Фоновая музыка сторис: отдельный Audio, чтобы не сбивать основной плеер
// и статистику прослушиваний. Громкость плавно нарастает и затухает.
const STORY_VOLUME = 0.4;
const storyPlayer = { audio: null, key: '', fadeTimer: 0, token: 0, countersTimer: 0, countersToken: 0 };

function storySoundOn() {
  return localStorage.getItem('yearStorySound') !== 'off';
}

function updateStorySoundButton() {
  const button = $('#year-story-sound');
  if (!button) return;
  const on = storySoundOn();
  button.classList.toggle('sound-off', !on);
  button.title = on ? 'Выключить фоновую музыку' : 'Включить фоновую музыку';
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function updateStoryNow(track, on) {
  const chip = $('#year-story-now');
  const text = $('#year-story-now-text');
  if (!chip || !text) return;
  const visible = !!on && !!track && storySoundOn() && !!state.yearStory;
  if (!visible) {
    chip.hidden = true;
    text.textContent = '';
    return;
  }
  text.textContent = `${track.artist || 'Без исполнителя'} — ${track.title || ''}`;
  chip.hidden = false;
}

function fadeStoryVolume(from, to, done) {
  const audioEl = storyPlayer.audio;
  if (!audioEl) { if (done) done(); return; }
  clearInterval(storyPlayer.fadeTimer);
  const token = ++storyPlayer.token;
  const startedAt = Date.now();
  const duration = 320;
  audioEl.volume = Math.max(0, Math.min(1, from));
  storyPlayer.fadeTimer = setInterval(() => {
    if (token !== storyPlayer.token || !storyPlayer.audio || storyPlayer.audio !== audioEl) {
      clearInterval(storyPlayer.fadeTimer);
      return;
    }
    const ratio = Math.min(1, (Date.now() - startedAt) / duration);
    audioEl.volume = Math.max(0, Math.min(1, from + (to - from) * ratio));
    if (ratio >= 1) {
      clearInterval(storyPlayer.fadeTimer);
      if (done) done();
    }
  }, 40);
}

function stopStorySound({ hard = false } = {}) {
  const audioEl = storyPlayer.audio;
  clearInterval(storyPlayer.fadeTimer);
  storyPlayer.token += 1;
  storyPlayer.key = '';
  updateStoryNow(null, false);
  if (!audioEl) return;
  const finish = () => {
    audioEl.pause();
    try { audioEl.removeAttribute('src'); audioEl.load(); } catch {}
  };
  if (hard) {
    finish();
    storyPlayer.audio = null;
    return;
  }
  fadeStoryVolume(audioEl.volume, 0, finish);
}

function playStorySound(track, { force = false } = {}) {
  const story = state.yearStory;
  if (!story) return;
  if (!track || !track.url) {
    stopStorySound({ hard: true });
    return;
  }
  // Звук выключен кнопкой: не сбрасываем трек, а просто держим на паузе —
  // после включения он продолжится с того же места.
  if (!storySoundOn()) {
    if (storyPlayer.audio) storyPlayer.audio.pause();
    updateStoryNow(null, false);
    return;
  }
  const key = track.key || track.id || track.url;
  if (!force && key === storyPlayer.key && storyPlayer.audio) {
    const existing = storyPlayer.audio;
    if (!story.paused && existing.paused) {
      existing.play().catch(() => {});
      fadeStoryVolume(existing.volume, STORY_VOLUME);
    }
    updateStoryNow(track, true);
    return;
  }
  clearInterval(storyPlayer.fadeTimer);
  storyPlayer.token += 1;
  const audioEl = storyPlayer.audio || new Audio();
  storyPlayer.audio = audioEl;
  storyPlayer.key = key;
  audioEl.loop = true;
  audioEl.preload = 'auto';
  const sameSource = audioEl.getAttribute('src') === track.url && !force;
  if (!sameSource) {
    audioEl.src = track.url;
    audioEl.currentTime = 0;
  }
  audioEl.volume = force || sameSource ? 0 : Math.min(STORY_VOLUME, Math.max(0, audioEl.volume));
  const start = () => {
    if (storyPlayer.audio !== audioEl) return;
    if (story?.paused) {
      if (storyPlayer.key === key) audioEl.volume = STORY_VOLUME;
      return;
    }
    audioEl.play().then(() => {
      if (storyPlayer.audio === audioEl && storyPlayer.key === key) fadeStoryVolume(audioEl.volume, STORY_VOLUME);
    }).catch(() => {});
  };
  try {
    if (audioEl.readyState >= 1) start();
    else {
      audioEl.addEventListener('loadedmetadata', start, { once: true });
      audioEl.load();
    }
  } catch {}
  updateStoryNow(track, true);
}

function toggleStorySound() {
  const on = !storySoundOn();
  localStorage.setItem('yearStorySound', on ? 'on' : 'off');
  updateStorySoundButton();
  const story = state.yearStory;
  if (!story) return;
  if (!on) {
    // Пауза, а не сброс: позиция трека сохраняется до повторного включения.
    clearInterval(storyPlayer.fadeTimer);
    storyPlayer.token += 1;
    if (storyPlayer.audio) storyPlayer.audio.pause();
    updateStoryNow(null, false);
    return;
  }
  const slide = story.slides[story.index];
  const track = slide?.sound;
  if (!track) return;
  const key = track.key || track.id || track.url;
  if (storyPlayer.audio && storyPlayer.key === key) {
    const audioEl = storyPlayer.audio;
    if (!story.paused) {
      audioEl.play().catch(() => {});
      fadeStoryVolume(audioEl.volume, STORY_VOLUME);
    }
    updateStoryNow(track, true);
    return;
  }
  playStorySound(track, { force: true });
}

function clearStoryCounters() {
  clearInterval(storyPlayer.countersTimer);
  storyPlayer.countersToken += 1;
}

// Цифры на слайде «в цифрах» набегают от нуля до значения.
function startStoryCounters(host) {
  clearInterval(storyPlayer.countersTimer);
  const token = ++storyPlayer.countersToken;
  const nodes = [...(host?.querySelectorAll('[data-count]') || [])];
  if (!nodes.length) return;
  const targets = nodes.map((node) => ({ node, value: Number(node.dataset.count) || 0 }));
  for (const item of targets) item.node.textContent = '0';
  const startedAt = Date.now();
  const duration = 1100;
  storyPlayer.countersTimer = setInterval(() => {
    if (token !== storyPlayer.countersToken) { clearInterval(storyPlayer.countersTimer); return; }
    const ratio = Math.min(1, (Date.now() - startedAt) / duration);
    const eased = 1 - (1 - ratio) ** 3;
    for (const item of targets) {
      const value = Math.round(item.value * eased);
      item.node.textContent = String(value);
      if (ratio >= 1) item.node.textContent = String(item.value);
    }
    if (ratio >= 1) clearInterval(storyPlayer.countersTimer);
  }, 50);
}

function openYearStory(year) {
  if (!state.library) return;
  const overlay = $('#year-story');
  if (!overlay) return;
  const years = availableYears();
  const chosen = year && years.includes(year)
    ? year
    : (years.find(yearHasData) || String(new Date().getFullYear()));
  if (!state.yearStory) {
    state.yearStory = { index: 0, paused: false, timer: 0, duration: 0, startedAt: 0, remaining: 0, resumeMain: false, soundKey: '' };
  }
  // Пока идёт сторис, основной плеер молчит: на фоне звучит отдельная
  // подборка (трек года, любимый трек исполнителя и т.д.).
  if (audio && !audio.paused) {
    state.yearStory.resumeMain = true;
    audio.pause();
  }
  state.yearStory.years = years;
  state.yearStory.index = 0;
  state.yearView = chosen;
  localStorage.setItem('yearView', chosen);
  localStorage.setItem(`yearStorySeen:${chosen}`, '1');
  overlay.hidden = false;
  document.body.classList.add('year-story-open');
  renderYearToast();
  const progress = $('#year-story-progress');
  if (progress) progress.innerHTML = '';
  loadYearStory(chosen);
  updateStorySoundButton();
  if (progress) {
    progress.innerHTML = state.yearStory.slides.map(() => '<span class="year-story-seg"><span></span></span>').join('');
  }
  storyShowSlide(0);
}

function closeYearStory({ resumeMain = true } = {}) {
  const story = state.yearStory;
  if (story) clearInterval(story.timer);
  clearStoryCounters();
  stopStorySound({ hard: true });
  const shouldResume = resumeMain && !!story?.resumeMain;
  state.yearStory = null;
  const overlay = $('#year-story');
  if (overlay) overlay.hidden = true;
  const card = $('#year-story-card');
  if (card) card.classList.remove('paused');
  document.body.classList.remove('year-story-open');
  // Если до открытия сторис играла музыка — продолжаем с того же места.
  if (shouldResume && state.current && audio.getAttribute('src') && audio.paused) audio.play().catch(() => {});
  if (isHome()) renderYearPromo();
}

function startYearStoryTimer() {
  const story = state.yearStory;
  if (!story) return;
  clearInterval(story.timer);
  const slide = story.slides[story.index];
  story.duration = Math.max(0, Number(slide?.duration) || 0);
  story.remaining = story.duration;
  story.startedAt = Date.now();
  if (story.duration > 0 && !story.paused) story.timer = setInterval(yearStoryTick, 80);
}

// Секундомер по стенным часам, а не по кадрам: слайды листаются вовремя,
// даже если окно на секунду потеряло фокус или свернулось.
function yearStoryTick() {
  const story = state.yearStory;
  if (!story || story.paused) return;
  const elapsed = Date.now() - story.startedAt;
  const ratio = story.duration ? Math.min(1, elapsed / story.duration) : 1;
  const segment = $('#year-story-progress')?.children[story.index]?.querySelector('span');
  if (segment) segment.style.width = `${ratio * 100}%`;
  if (ratio >= 1) {
    storyShowSlide(story.index + 1);
  }
}

function storyShowSlide(index, direction = 'next', { forceSound = false } = {}) {
  const story = state.yearStory;
  if (!story) return;
  const overlay = $('#year-story');
  if (!overlay || overlay.hidden) return;
  if (index < 0) index = 0;
  if (index >= story.slides.length) { closeYearStory(); return; }
  story.index = index;
  const slide = story.slides[index];
  const card = $('#year-story-card');
  if (card) {
    card.className = `year-story-card ${slide.theme || 'theme-violet'}${story.paused ? ' paused' : ''}`;
  }
  const host = $('#year-story-slide');
  if (host) {
    host.dataset.kind = slide.kind || 'generic';
    host.innerHTML = slide.html;
    host.classList.remove('enter', 'from-next', 'from-prev');
    void host.offsetWidth;
    host.classList.add('enter', direction === 'prev' ? 'from-prev' : 'from-next');
  }
  const segments = [...($('#year-story-progress')?.children || [])].map((segment) => segment.querySelector('span'));
  segments.forEach((bar, i) => { if (bar) bar.style.width = i < index ? '100%' : '0%'; });
  const current = segments[index];
  if (current) current.style.width = slide.duration > 0 ? '0%' : '100%';
  const pause = $('#year-story-pause');
  if (pause) {
    pause.disabled = !(slide.duration > 0);
    pause.textContent = story.paused ? '▶' : '❚❚';
    pause.title = story.paused ? 'Продолжить' : 'Пауза';
  }
  startStoryCounters(host);
  playStorySound(slide.sound, { force: forceSound });
  startYearStoryTimer();
}

function storyNavigate(delta) {
  const story = state.yearStory;
  if (!story) return;
  const index = story.index + delta;
  if (index < 0) { storyShowSlide(0, 'prev'); return; }
  if (index >= story.slides.length) { closeYearStory(); return; }
  storyShowSlide(index, delta < 0 ? 'prev' : 'next');
}

function setYearStoryPaused(paused) {
  const story = state.yearStory;
  if (!story) return;
  const slide = story.slides[story.index];
  if (!(slide?.duration > 0) || paused === story.paused) return;
  const pause = $('#year-story-pause');
  if (paused) {
    const elapsed = Date.now() - story.startedAt;
    story.remaining = Math.max(0, story.duration - elapsed);
    story.paused = true;
    clearInterval(story.timer);
    if (storyPlayer.audio) storyPlayer.audio.pause();
  } else {
    story.paused = false;
    story.startedAt = Date.now() - (story.duration - story.remaining);
    story.timer = setInterval(yearStoryTick, 80);
    if (storySoundOn() && storyPlayer.audio) {
      const audioEl = storyPlayer.audio;
      audioEl.play().catch(() => {});
      fadeStoryVolume(audioEl.volume, STORY_VOLUME);
    }
  }
  const card = $('#year-story-card');
  if (card) card.classList.toggle('paused', story.paused);
  if (pause) {
    pause.textContent = story.paused ? '▶' : '❚❚';
    pause.title = story.paused ? 'Продолжить' : 'Пауза';
  }
}

function cycleYearStory() {
  const story = state.yearStory;
  if (!story || (story.years?.length || 0) <= 1) return;
  const at = story.years.indexOf(story.year);
  const next = story.years[(at + 1) % story.years.length];
  state.yearView = next;
  localStorage.setItem('yearView', next);
  localStorage.setItem(`yearStorySeen:${next}`, '1');
  loadYearStory(next);
  storyShowSlide(0, 'next', { forceSound: true });
}

function refreshYearStory() {
  const story = state.yearStory;
  if (!story) return;
  const index = story.index;
  loadYearStory(story.year);
  storyShowSlide(Math.min(index, story.slides.length - 1));
}

function storyPlayTrack(id) {
  const story = state.yearStory;
  const list = story?.report?.topTracks?.map((item) => item.track) || [];
  closeYearStory({ resumeMain: false });
  playTrackById(id, list.length ? list : uniqueTracks());
}

// Раздел «Музыканты»: полный список с фильтром. Сортировка по числу треков —
// так сверху те, кого действительно слушаешь, а не «·» и «@ник». Вкладка «Мои» —
// только отслеживаемые, как подписки в ВК.
function renderArtistsPage() {
  const page = $('#artists-page');
  if (!page) return;
  const active = state.view === 'artists' && !state.artist;
  page.hidden = !active;
  if (!active) return;
  const all = artistSummary();
  const followed = all.filter((artist) => artist.followed);
  const scoped = state.artistScope === 'followed' ? followed : all;
  const needle = searchKey(state.artistFilter);
  const filtered = needle ? scoped.filter((artist) => searchKey(artist.name).includes(needle)) : scoped;
  $('#artists-total').textContent = `${filtered.length} из ${scoped.length}`;
  document.querySelectorAll('[data-artist-scope]').forEach((button) => {
    button.classList.toggle('active', button.dataset.artistScope === state.artistScope);
  });
  $('#artist-list').innerHTML = filtered.map((artist) => `
    <div class="artist-tile artist-card ${artist.followed ? 'is-followed' : ''}" data-open-artist="${escapeHtml(artist.name)}" data-cover-artist="${escapeHtml(artist.name)}">
      <span class="artist-art-wrap">
        ${artistCoverMarkup(artist.name)}
        <button class="artist-follow ${artist.followed ? 'on' : ''}" data-follow-artist="${escapeHtml(artist.name)}" title="${artist.followed ? 'Не отслеживать' : 'Отслеживать'}">${artist.followed ? '★' : '☆'}</button>
      </span>
      <span class="tile-name">${escapeHtml(artist.name)}</span>
      <span class="tile-count">${artist.count} ${pluralTracks(artist.count)}</span>
    </div>`).join('')
    || (state.artistScope === 'followed'
      ? '<div class="shelf-empty">Вы пока ни за кем не следите. Нажмите ☆ у музыканта — он появится здесь.</div>'
      : '<div class="shelf-empty">Никого не нашлось</div>');
  // Первые кружки грузим сразу, остальные — когда до них долистают: иначе
  // открытие «Музыкантов» отправляло бы сотни запросов за обложками.
  queueArtistCovers(filtered.slice(0, 24));
  requestAnimationFrame(loadVisibleArtistCovers);
}

// Ленивая подгрузка аватаров на странице музыкантов: просим обложки только
// для тех кружков, что сейчас в видимой части. Так прокрутка длинного списка
// не превращается в лавину сетевых запросов.
function loadVisibleArtistCovers() {
  if (state.view !== 'artists' || state.artist) return;
  const root = document.querySelector('.content');
  if (!root) return;
  const bounds = root.getBoundingClientRect();
  const names = [];
  for (const tile of document.querySelectorAll('#artist-list [data-cover-artist]')) {
    const box = tile.getBoundingClientRect();
    if (box.bottom < bounds.top - 200 || box.top > bounds.bottom + 200) continue;
    const key = `artist\u0000${tile.dataset.coverArtist}`;
    if (state.covers.has(key) || state.coverMisses?.has(key)) continue;
    names.push({ name: tile.dataset.coverArtist });
  }
  if (names.length) queueArtistCovers(names);
}


// Аватар музыканта — обложка его трека; грузим не больше нескольких, чтобы
// главная не начинала качать сотни картинок при открытии.
function queueArtistCovers(artists) {
  if (!state.library) return;
  for (const artist of artists.slice(0, 30)) {
    const key = `artist\u0000${artist.name}`;
    if (state.covers.has(key) || state.coverMisses?.has(key)) continue;
    const track = state.library.tracks.find((item) => item.artist === artist.name);
    if (!track) continue;
    const known = state.covers.get(coverKey(track));
    if (known) { state.covers.set(key, known); applyArtistCover(key, known); continue; }
    state.coverQueue.push({ ...track, id: `artist:${artist.name}`, artistKey: key });
  }
  pumpCovers();
}

// Обложки-запасные для подборок: лицо подборки задаёт первый трек
// с найденной картинкой. Уже занятые другими подборками картинки
// пропускаем: два одинаковых квадрата в списке выглядят как ошибка.
function usedPlaylistCovers(exceptKey) {
  const used = new Set();
  for (const [key, url] of state.covers) {
    if (!key.startsWith('playlist\u0000') || key === exceptKey) continue;
    used.add(url);
  }
  return used;
}

function queuePlaylistCovers() {
  if (!state.library) return;
  requestPlaylistCovers();
}

// Плейлист без обложки в сессии: main-процесс отдаёт сначала обложку самой
// подборки из ВК, затем ищет по её трекам. Если и там пусто, добираем
// обложку трека в самом рендерере: она уже могла загрузиться для списка.
let playlistCoverJob = null;
function requestPlaylistCovers() {
  if (playlistCoverJob) return;
  playlistCoverJob = (async () => {
    const missing = realPlaylists().filter((playlist) => {
      const key = `playlist\u0000${playlist.name}`;
      return !state.covers.has(key) && !state.coverMisses?.has(key);
    });
    for (const playlist of missing) {
      const key = `playlist\u0000${playlist.name}`;
      try {
        const result = await window.musicAPI.getPlaylistCover(playlist.name);
        // Картинка, уже занятая другой подборкой, здесь не годится.
        if (result?.url && !usedPlaylistCovers(key).has(result.url)) {
          state.covers.set(key, result.url);
          applyPlaylistCover(key, result.url);
          continue;
        }
      } catch { /* сеть могла пропасть — попробуем треки */ }
      // Запасной путь: лицо подборки задаёт первый трек с найденной картинкой.
      const tracks = state.library.tracks.filter((item) => trackInPlaylist(item, playlist.name));
      if (!tracks.length) { (state.coverMisses ||= new Set()).add(key); continue; }
      const used = usedPlaylistCovers(key);
      const known = tracks.find((item) => {
        const url = state.covers.get(coverKey(item));
        return url && !used.has(url);
      });
      if (known) {
        const url = state.covers.get(coverKey(known));
        state.covers.set(key, url);
        applyPlaylistCover(key, url);
        continue;
      }
      state.coverQueue.push({
        ...tracks[0],
        id: `playlist:${playlist.name}`,
        playlistKey: key,
        playlistCandidates: tracks.slice(0, 5),
        playlistIndex: 0,
      });
    }
  })().finally(() => { playlistCoverJob = null; });
}

function artMarkup(track, className = 'mini-art', { editable = true } = {}) {
  const cover = coverFor(track);
  const art = cover
    ? `<img src="${cover}" alt="" loading="lazy" draggable="false">`
    : generatedCoverMarkup(`track:${track.artist || ''}\u0000${track.title || ''}`);
  const edit = editable ? `<button class="art-edit" data-cover-edit="${track.id}" title="Сменить обложку">✎</button>` : '';
  return `<div class="${className}${cover ? '' : ' art-placeholder art-generated'}${editable ? ' art-editable' : ''}">${art}${edit}</div>`;
}

function renderTracks(options = {}) {
  const home = isHome();
  const artistsPage = state.view === 'artists' && !state.artist;
  const playlistsPage = state.view === 'playlists' && !state.playlist;
  const settingsPage = state.view === 'settings';
  const mixPage = state.view === 'mix';
  const listVisible = !home && !artistsPage && !playlistsPage && !settingsPage && !mixPage;
  const toolbar = document.querySelector('.toolbar');
  const section = document.querySelector('.track-section');
  if (toolbar) toolbar.hidden = !listVisible;
  if (section) section.hidden = !listVisible;
  const tracks = visibleTracks();
  updateHeader(tracks);
  // Первый запуск: сортировка и список треков бессмысленны без папки. Прячем
  // панель целиком, чтобы экран не выглядел как «пустая библиотека».
  if (toolbar) toolbar.hidden = !listVisible || Boolean(state.library?.folderMissing);
  if (!listVisible) {
    state.rendered = [];
    state.renderedCount = 0;
    $('#track-list').innerHTML = '';
    return;
  }
  const list = $('#track-list');
  if (!tracks.length) {
    // Пустая папка — не пустая полка: человек уже выбрал папку, но треков в ней
    // нет. Без отдельного текста он будет думать, что плеер не работает.
    const emptyFolder = state.library && !state.library.folderMissing && !state.search;
    list.innerHTML = emptyFolder
      ? '<div class="empty-state"><strong>В этой папке нет музыки</strong><span>Плеер ищет mp3, flac, m4a, wav, ogg и aac. Выберите другую папку, если песни лежат в другом месте.</span><button class="secondary-button" id="pick-folder-empty">Выбрать другую папку</button></div>'
      : `<div class="empty-state"><strong>Здесь пока пусто</strong><span>${state.search ? 'Попробуйте изменить запрос' : 'Выберите раздел слева'}</span></div>`;
    if (emptyFolder) {
      $('#pick-folder-empty')?.addEventListener('click', async () => {
        const folder = await window.musicAPI.chooseFolder();
        if (folder) loadLibrary(folder);
      });
    }
    state.rendered = [];
    return;
  }
  // Держать в DOM тысячи строк незачем: это замедляет любую перерисовку, включая
  // переход в маленький режим. Рисуем первую порцию, остальное дорисовываем
  // по мере прокрутки.
  const previousCount = state.renderedCount || 0;
  state.rendered = tracks;
  state.renderedCount = 0;
  list.innerHTML = '';
  appendTracksChunk();
  // Пополнение плейлиста перерисовывает список целиком. Если этого не сделать,
  // прокрутка отпрыгнет к началу прямо под открытым меню выбора подборки.
  if (options.keepCount && previousCount > TRACK_PAGE) {
    const target = Math.min(previousCount, tracks.length);
    while (state.renderedCount < target) appendTracksChunk();
  }
  // Очистка списка обнуляет высоту, и браузер сбрасывает scrollTop. Возвращаем
  // его вручную — иначе трек, к которому добавляли, уезжает из виду.
  if (options.keepScroll) {
    const scroller = document.querySelector('.content');
    if (scroller) scroller.scrollTop = options.keepScroll;
  }
}

const TRACK_PAGE = 120;

// Сердечко в строке трека: добавить в «Мою музыку» или убрать оттуда.
// У треков из порядка ВК кнопки нет — они и так в «Моей музыке», а их состав
// задаёт синхронизация. Файл при этом не копируется и не удаляется.
function myMusicActionMarkup(track) {
  if (!track || track.inVkOrder) return '';
  const manual = Boolean(track.manualInMyMusic);
  const title = manual ? 'Убрать из «Моей музыки» (файл останется)' : 'Добавить в «Мою музыку»';
  return `<button class="track-action track-action-my ${manual ? 'in' : ''}" data-my-music="${track.id}" title="${title}" aria-label="${title}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.3s-7.6-4.6-7.6-10.1A4.4 4.4 0 0 1 12 7.4a4.4 4.4 0 0 1 7.6 2.8c0 5.5-7.6 10.1-7.6 10.1Z"/></svg></button>`;
}

function appendTracksChunk() {
  const tracks = state.rendered;
  if (!tracks) return;
  const list = $('#track-list');
  const from = state.renderedCount || 0;
  const slice = tracks.slice(from, from + TRACK_PAGE);
  if (!slice.length) return;
  const html = slice.map((track) => `
    <div class="track-row ${state.current?.id === track.id ? 'playing' : ''}${state.locatedId === track.id ? ' located' : ''}" data-track-id="${track.id}">
      <button class="row-play" data-play="${track.id}" title="Слушать">${state.current?.id === track.id && !audio.paused ? '❚❚' : '▶'}</button>
      <div class="track-main">${artMarkup(track)}<div class="track-text"><span class="track-title">${escapeHtml(track.title)}</span><span class="track-artist">${escapeHtml(track.artist)}</span></div></div>
      <span class="track-playlist">${escapeHtml((track.playlists || []).join(', '))}</span>
      <div class="track-actions">
        <button class="track-action track-action-reveal" data-reveal-track="${track.id}" title="Показать файл в проводнике" aria-label="Показать файл в проводнике"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7Z"/><path d="M3.5 10.5h17"/></svg></button>
        <button class="track-action track-action-delete" data-delete-track="${track.id}" title="Удалить трек (файл уедет в «Восстановленные»)" aria-label="Удалить трек"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V4.8h6V7"/><path d="M6.5 7l.8 12.2a1.8 1.8 0 0 0 1.8 1.6h5.8a1.8 1.8 0 0 0 1.8-1.6L17.5 7"/><path d="M10 11v6M14 11v6"/></svg></button>
        ${myMusicActionMarkup(track)}
        <button class="track-action track-action-add" data-add-track="${track.id}" title="Добавить в плейлист" aria-label="Добавить в плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
      </div>
    </div>`).join('');
  list.insertAdjacentHTML('beforeend', html);
  state.renderedCount = from + slice.length;
  // Обложки просим только для тех строк, что уже есть на экране.
  queueCoverPrefetch(slice);
}

// ---- «К треку»: показать играющий трек в списке -----------------------------
// Строка трека в уже отрисованном списке. В библиотеке строки рисуются
// порциями, поэтому сначала дорисовываем порцию с нужным треком.
function findRenderedRow(track) {
  if (!track) return null;
  const id = String(track.id || '');
  if (state.view === 'mix' && !state.playlist && !state.artist) {
    return id ? document.querySelector(`#mix-list [data-track-id="${CSS.escape(id)}"]`) : null;
  }
  if (track.mix) return null;
  const list = state.rendered || [];
  // Сначала ищем ровно этот трек по id, и только потом — «тот же трек» по
  // ключу (у одной песни в библиотеке могут быть дубли-файлы).
  let index = list.findIndex((item) => item.id === track.id);
  if (index === -1 && track.key) index = list.findIndex((item) => item.key === track.key);
  if (index === -1) return null;
  while (state.renderedCount <= index && state.renderedCount < list.length) appendTracksChunk();
  const rowId = String(list[index].id || '');
  return rowId ? document.querySelector(`#track-list [data-track-id="${CSS.escape(rowId)}"]`) : null;
}

// Прокрутка списка к строке по центру. Плавный scrollTo в Electron список не
// двигает, поэтому едем сами: короткая анимация на requestAnimationFrame.
function scrollRowToCenter(row) {
  const scroller = row.closest('.content') || document.querySelector('.content');
  if (!scroller) return;
  const rowRect = row.getBoundingClientRect();
  const boxRect = scroller.getBoundingClientRect();
  const from = scroller.scrollTop;
  const target = Math.max(0, Math.round(from + (rowRect.top - boxRect.top)
    - Math.max(0, (boxRect.height - rowRect.height) / 2)));
  if (Math.abs(target - from) < 2) return;
  const seq = (scrollRowToCenter.seq = (scrollRowToCenter.seq || 0) + 1);
  const start = performance.now();
  const duration = 280;
  // В свёрнутом окне кадры не рисуются: страховочный таймер всё равно довезёт.
  const finish = setTimeout(() => {
    if (scrollRowToCenter.seq === seq) scroller.scrollTop = target;
  }, duration + 80);
  const step = (now) => {
    if (scrollRowToCenter.seq !== seq) { clearTimeout(finish); return; }
    const k = Math.min(1, (now - start) / duration);
    const eased = 1 - (1 - k) ** 3;
    scroller.scrollTop = from + (target - from) * eased;
    if (k < 1) requestAnimationFrame(step);
    else clearTimeout(finish);
  };
  requestAnimationFrame(step);
}

// Снять подсветку «К треку»: класс на строках и таймер.
function clearLocatedHighlight() {
  clearTimeout(goToCurrentTrack.timer);
  goToCurrentTrack.timer = null;
  state.locatedId = null;
  document.querySelectorAll('.track-row.located').forEach((node) => node.classList.remove('located'));
}

// Кнопка «К треку»: прокручивает к играющему треку и подсвечивает его. Если в
// открытом списке его нет — открывает раздел, где он лежит: Микс, «Мою
// музыку» или подборку, чтобы не листать и не искать вручную.
function goToCurrentTrack() {
  const track = state.current;
  if (!track) { showToast('Сейчас ничего не играет'); return; }
  let row = findRenderedRow(track);
  if (!row) {
    if (track.mix) {
      // Трек Микса живёт в разделе «Микс» (поиск по миксу мог его спрятать).
      if (state.view !== 'mix' || state.playlist || state.artist || state.search) {
        state.view = 'mix';
        state.playlist = null;
        state.artist = null;
        state.search = '';
        state.searchAll = false;
        const input = $('#search-input');
        if (input) input.value = '';
        render();
        openMix();
      }
    } else if (track.inMyMusic !== false) {
      // Обычный трек из «Моей музыки».
      if (state.view !== 'myMusic' || state.playlist || state.artist || state.search) {
        state.view = 'myMusic';
        state.playlist = null;
        state.artist = null;
        state.search = '';
        state.searchAll = false;
        const input = $('#search-input');
        if (input) input.value = '';
        render();
      }
    } else if (Array.isArray(track.playlists) && track.playlists.length) {
      // Трек не в «Моей музыке» — открываем подборку, где он состоит.
      openPlaylist(track.playlists[0]);
    } else if (state.view !== 'notInVk' || state.playlist || state.artist || state.search) {
      goToCrumb('notInVk');
    }
    row = findRenderedRow(track);
  }
  if (!row) {
    showToast('Не нашёл этот трек в списке — возможно, его убрали из библиотеки');
    return;
  }
  scrollRowToCenter(row);
  // Подсветка: запоминаем id, чтобы она не пропала, если список перерисуется
  // (например, пока Микс догружает порцию треков).
  state.locatedId = track.id;
  row.classList.remove('located');
  // Перезапуск анимации подсветки, если нажать кнопку дважды подряд.
  void row.offsetWidth;
  row.classList.add('located');
  clearTimeout(goToCurrentTrack.timer);
  goToCurrentTrack.timer = setTimeout(clearLocatedHighlight, 2400);
}

function renderQueue() {
  $('#queue-count').textContent = state.queue.length;
  $('#queue-list').innerHTML = state.queue.length ? state.queue.map((track) => `
    <div class="queue-item" data-queue-id="${track.id}">${artMarkup(track, 'mini-art small', { editable: false })}<div class="queue-item-text"><strong>${escapeHtml(track.title)}</strong><span>${escapeHtml(track.artist)}</span></div><button class="queue-add" data-queue-add="${track.id}" title="Добавить в плейлист" aria-label="Добавить в плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button></div>`).join('') : '<div class="empty-queue">Добавьте трек в очередь</div>';
}

// Один обработчик на список вместо тысячи: строки догружаются по ходу прокрутки,
// и вешать слушатель на каждую было бы и медленно, и wasteful.
function bindTrackListEvents() {
  const list = $('#track-list');
  list.addEventListener('click', (event) => {
    const coverEdit = event.target.closest('[data-cover-edit]');
    if (coverEdit) { event.stopPropagation(); openCoverMenu(coverEdit.dataset.coverEdit, coverEdit); return; }
    const play = event.target.closest('[data-play]');
    if (play) {
      const index = state.rendered?.findIndex((track) => track.id === play.dataset.play) ?? -1;
      if (index >= 0) playOrToggle(play.dataset.play, state.rendered);
      return;
    }
    const add = event.target.closest('[data-add-track]');
    if (add) { openPlaylistMenu({ trackIds: [add.dataset.addTrack], anchor: add }); return; }
    const myMusic = event.target.closest('[data-my-music]');
    if (myMusic) { toggleTrackMyMusic(myMusic.dataset.myMusic); return; }
    // «Показать в проводнике» и «Удалить» стоят до общего клика по строке:
    // иначе нажатие на них запускало бы проигрывание.
    const reveal = event.target.closest('[data-reveal-track]');
    if (reveal) { revealTrack(reveal.dataset.revealTrack); return; }
    const remove = event.target.closest('[data-delete-track]');
    if (remove) { deleteTrack(remove.dataset.deleteTrack); return; }
    // Вся строка включает трек: попасть в маленькую кнопку ▶ неудобно, а
    // промах по строке раньше ничего не делал. Кнопки выше перехватывают клик
    // первыми, поэтому «＋» и карандаш обложки работают как раньше.
    const row = event.target.closest('[data-track-id]');
    if (row) {
      const index = state.rendered?.findIndex((track) => track.id === row.dataset.trackId) ?? -1;
      if (index >= 0) playOrToggle(row.dataset.trackId, state.rendered);
    }
  });
  // Очередь — то же действие: трек из неё тоже можно положить в свой плейлист.
  $('#queue-list').addEventListener('click', (event) => {
    const coverEdit = event.target.closest('[data-cover-edit]');
    if (coverEdit) { event.stopPropagation(); openCoverMenu(coverEdit.dataset.coverEdit, coverEdit); return; }
    const add = event.target.closest('[data-queue-add]');
    if (add) { openPlaylistMenu({ trackIds: [add.dataset.queueAdd], anchor: add }); return; }
    const item = event.target.closest('[data-queue-id]');
    if (item) playFromQueue(item.dataset.queueId);
  });
}

// Догрузка следующей порции, когда до конца списка остаётся один экран.
function bindInfiniteTracks() {
  const scroller = document.querySelector('.content');
  if (!scroller) return;
  scroller.addEventListener('scroll', () => {
    if (state.renderedCount >= (state.rendered?.length || 0)) return;
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 700) return;
    appendTracksChunk();
  }, { passive: true });
}

function render(options = {}) {
  renderHome();
  renderArtistsPage();
  renderPlaylistsPage();
  renderMix();
  renderSettings();
  renderTracks(options);
  renderQueue();
  renderBreadcrumbs();
  syncNavState();
  renderYearToast();
}

// Подсветка навигации должна совпадать с тем, что на экране: внутри раздела
// «Музыканты» остаётся подсвеченным «Музыканты», внутри подборок — «Плейлисты».
function syncNavState() {
  const localCount = uniqueTracks().filter((track) => track.notInVk).length;
  const localItem = document.querySelector('[data-view="notInVk"]');
  if (localItem) localItem.hidden = localCount === 0;
  const localCountNode = $('#not-in-vk-count');
  if (localCountNode) localCountNode.textContent = localCount ? String(localCount) : '';
  document.querySelectorAll('.nav-item').forEach((item) => {
    const view = item.dataset.view;
    if (view === 'home') { item.classList.toggle('active', isHome()); return; }
    if (view === 'artists') { item.classList.toggle('active', state.view === 'artists'); return; }
    if (view === 'playlists') { item.classList.toggle('active', state.view === 'playlists'); return; }
    if (view === 'myMusic' || view === 'recent' || view === 'notInVk') {
      item.classList.toggle('active', !state.playlist && !state.artist && view === state.view);
      return;
    }
    item.classList.toggle('active', view === state.view);
  });
}

// Ищем сначала в каноническом списке (uniqueTracks): там у трека есть свежие
// пометки «Моя музыка»/подборки. В tracks лежат ещё и склеенные копии файлов,
// у которых этих пометок нет, и действие молча работало бы не с тем объектом.
function findTrack(id) {
  return state.library?.uniqueTracks.find((track) => track.id === id)
    || state.library?.tracks.find((track) => track.id === id)
    || null;
}

// ---- Файл трека: показать в проводнике и удалить ---------------------------

// Открыть папку с выделенным файлом. Если файла уже нет (удалён, переименован),
// открываем хотя бы его папку — иначе кнопка молчит и выглядит сломанной.
async function revealTrack(id) {
  const track = findTrack(id);
  if (!track?.filePath) return;
  const result = await window.musicAPI.openInExplorer(track.filePath).catch((error) => ({ state: 'error', message: error.message }));
  if (result?.state === 'error') {
    await confirmDialog({ title: 'Не получилось открыть', text: result.message || 'Проводник не открылся.', cancel: 'Закрыть', confirm: 'Ок' });
  }
}

// Удалить трек: файл не стирается, а переезжает в «Восстановленные/Удалённые».
// Спрашиваем подтверждение — это единственное действие, которое убирает трек
// из библиотеки, и случайное нажатие не должно его выполнять.
async function deleteTrack(id) {
  const track = findTrack(id);
  if (!track?.filePath) return;
  const ok = await confirmDialog({
    title: 'Удалить трек?',
    text: `${track.artist} — ${track.title}`,
    hint: 'Файл не стирается: он переедет в папку «Восстановленные» рядом с музыкой, и его можно будет вернуть. Синхронизация с ВК больше не будет скачивать этот трек заново.',
    confirm: 'Удалить',
  });
  if (!ok) return;
  // Играющий файл Windows не отдаст до остановки. Ставим на паузу заранее,
  // иначе перемещение упадёт на «файл занят».
  const playing = state.current && (state.current.id === track.id || state.current.filePath === track.filePath);
  if (playing) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
  const result = await window.musicAPI.deleteTrack(track.filePath, track.key || trackRef(track))
    .catch((error) => ({ state: 'error', message: error.message }));
  if (result?.state !== 'ok') {
    await confirmDialog({
      title: 'Не получилось удалить',
      text: result?.message || 'Файл не переехал в «Восстановленные».',
      cancel: 'Закрыть',
      confirm: 'Ок',
    });
    if (playing) startTrack(track);
    return;
  }
  // Убираем трек из очереди и «недавнего»: удалённого там быть не должно.
  state.queue = state.queue.filter((item) => item.id !== track.id);
  state.recent = state.recent.filter((ref) => ref !== trackRef(track));
  localStorage.setItem('recentTracks', JSON.stringify(state.recent));
  if (playing) {
    state.current = null;
    $('#current-title').textContent = 'Ничего не играет';
    $('#current-artist').textContent = '';
    setCurrentArt(track, null);
    $('#toggle-play').textContent = '▶';
  }
  // Убираем ровно эту строку, без пересканирования папки. Иначе после каждого
  // удаления список на мгновение очищался и рисовался заново — это и выглядело
  // как «всё обновляется».
  removeTrackLocally(track);
  try {
    const saved = JSON.parse(localStorage.getItem('lastTrack') || 'null');
    if (!saved || saved.key === trackRef(track)) localStorage.removeItem('lastTrack');
  } catch { /* испорченное значение не мешает */ }
  showToast(`«${track.title}» убрано из библиотеки. Файл можно вернуть из «Восстановленных».`);
}

// Удаление одной записи из состояния: строка исчезает сразу, счётчики
// пересчитываются на месте. Полное сканирование тут не нужно — файл уже
// перенесён, а остальная библиотека не изменилась.
function removeTrackLocally(track) {
  const library = state.library;
  if (!library || !track) return;
  const key = track.key;
  const sameFile = (item) => (track.filePath
    ? item.filePath === track.filePath
    : item.id === track.id);
  library.tracks = (library.tracks || []).filter((item) => !sameFile(item));
  const keyStillOnDisk = key ? library.tracks.some((item) => item.key === key) : false;
  if (!keyStillOnDisk) {
    library.uniqueTracks = (library.uniqueTracks || []).filter(
      (item) => item.key !== key && item.id !== track.id,
    );
  }
  const unique = library.uniqueTracks || [];
  for (const playlist of library.playlists || []) {
    playlist.count = playlist.collection === 'myMusic'
      ? unique.filter((item) => item.inMyMusic !== false).length
      : unique.filter((item) => (item.playlists || []).includes(playlist.name)).length;
  }
  state.rendered = (state.rendered || []).filter(
    (item) => item.id !== track.id && (!keyStillOnDisk || item.key !== key),
  );
  // Строку убираем из DOM с короткой анимацией: список и прокрутка остаются
  // на месте, исчезает только удалённая запись.
  const row = document.querySelector(`[data-track-id="${CSS.escape(String(track.id))}"]`);
  if (row) {
    row.classList.add('removing');
    setTimeout(() => row.remove(), 170);
  }
  renderQueue();
  updateHeader(visibleTracks());
  syncNavState();
}

// Ссылка на трек для «истории». Идентификатор файла зависит от
// пути, а ключ — от исполнителя и названия, поэтому после переноса файлов в
// общую папку история не теряется.
function trackRef(track) {
  return track?.key || track?.id || '';
}

function findByRef(ref) {
  if (!ref) return null;
  return uniqueTracks().find((track) => trackRef(track) === ref)
    || state.library?.tracks.find((track) => trackRef(track) === ref)
    || null;
}

// Старые записи хранили id файлов. После первого сканирования переводим их в
// ключи, чтобы они пережили миграцию библиотеки.
function migrateRefs() {
  if (!state.library) return;
  const toKey = (ref) => {
    const byKey = findByRef(ref);
    if (byKey) return trackRef(byKey);
    const byId = state.library.tracks.find((track) => track.id === ref);
    return byId ? trackRef(byId) : ref;
  };
  const recent = [...new Set(state.recent.map(toKey))];
  const changed = recent.join('\u0000') !== state.recent.join('\u0000');
  state.recent = recent;
  if (changed) {
    localStorage.setItem('recentTracks', JSON.stringify(recent));
  }
  // Раздел «Любимые» удалён: старый список из localStorage больше не нужен.
  localStorage.removeItem('favoriteTracks');
}

// ---- Обложки ---------------------------------------------------------------

// Обложки докачиваются порциями и только для того, что реально видно.
function queueCoverPrefetch(tracks) {
  // У треков Микса обложка приходит из ВК вместе с записью — искать её в
  // локальном кэше незачем.
  const missing = tracks.filter((track) => !track.mix && !state.covers.has(coverKey(track)) && !state.coverMisses?.has(coverKey(track)));
  for (const track of missing) {
    if (state.coverQueue.some((item) => item.id === track.id)) continue;
    state.coverQueue.push(track);
  }
  pumpCovers();
}

function pumpCovers() {
  const CONCURRENCY = 4;
  while (state.coverBusy < CONCURRENCY && state.coverQueue.length) {
    const track = state.coverQueue.shift();
    const key = track.playlistKey || track.artistKey || coverKey(track);
    if (state.covers.has(key)) continue;
    state.coverBusy += 1;
    window.musicAPI.getCover(track.artist, track.title)
      .then((result) => {
        const taken = track.playlistKey && result?.url
          ? usedPlaylistCovers(track.playlistKey).has(result.url)
          : false;
        if (result?.url && !taken) {
          state.covers.set(key, result.url);
          // Ручную обложку помним отдельно: для неё доступно «вернуть
          // автоматическую», для найденной в каталоге — нет.
          if (result.manual && !track.playlistKey && !track.artistKey) {
            (state.manualCovers ||= new Set()).add(coverKey(track));
          }
          if (track.playlistKey) {
            applyPlaylistCover(track.playlistKey, result.url);
          } else if (track.artistKey) {
            applyArtistCover(track.artistKey, result.url);
          } else {
            applyCoverToDom(track, result.url);
          }
        } else if (track.playlistCandidates && track.playlistIndex + 1 < track.playlistCandidates.length) {
          // Обложки первого трека нет (или она уже занята другой подборкой) —
          // пробуем следующий трек из того же плейлиста.
          const next = track.playlistCandidates[track.playlistIndex + 1];
          state.coverQueue.push({ ...next, id: track.id, playlistKey: track.playlistKey, playlistCandidates: track.playlistCandidates, playlistIndex: track.playlistIndex + 1 });
        } else {
          (state.coverMisses ||= new Set()).add(key);
        }
      })
      .catch(() => { (state.coverMisses ||= new Set()).add(key); })
      .finally(() => {
        state.coverBusy -= 1;
        pumpCovers();
      });
  }
}

function applyPlaylistCover(key, url) {
  const name = key.split('\u0000')[1];
  const nodes = [...document.querySelectorAll('[data-playlist]')].filter((item) => item.dataset.playlist === name);
  const tiles = [...document.querySelectorAll('[data-open-playlist]')].filter((item) => item.dataset.openPlaylist === name);
  for (const node of nodes) {
    const cover = node.querySelector('.playlist-cover');
    if (cover) {
      cover.classList.remove('art-placeholder');
      cover.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false">`;
    }
  }
  for (const tile of tiles) {
    const art = tile.querySelector('.tile-art .playlist-cover');
    if (art) {
      art.classList.remove('art-placeholder');
      art.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false">`;
    }
  }
}

function applyArtistCover(key, url) {
  const name = key.split('\u0000')[1];
  for (const tile of document.querySelectorAll('[data-open-artist]')) {
    if (tile.dataset.openArtist !== name) continue;
    const art = tile.querySelector('.artist-art');
    if (!art) continue;
    art.classList.remove('art-placeholder');
    art.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false">`;
  }
}

function applyCoverToDom(track, url) {
  const replacement = `<img src="${url}" alt="" loading="lazy" draggable="false">`;
  // Обложка играющего трека — только в плеере. В шапке раздела живёт обложка
  // самого раздела, иначе при смене трека она мигала бы туда-сюда.
  if (state.current?.id === track.id) {
    setCurrentArt(track, url);
  }
  const rows = document.querySelectorAll(`[data-track-id="${track.id}"] .mini-art`);
  rows.forEach((node) => {
    node.classList.remove('art-placeholder');
    const edit = node.querySelector('.art-edit');
    node.innerHTML = replacement;
    if (edit) node.appendChild(edit);
  });
  // В очереди и списке выбора обложку не меняют: там кнопки нет, картинки
  // достаточно. Кнопку не трогаем, если её всё же нет.
  const queueRow = document.querySelector(`[data-queue-id="${track.id}"] .mini-art`);
  if (queueRow) {
    queueRow.classList.remove('art-placeholder');
    const edit = queueRow.querySelector('.art-edit');
    queueRow.innerHTML = replacement;
    if (edit) queueRow.appendChild(edit);
  }
}

// Кнопка «сменить обложку» живёт внутри плитки, поэтому перерисовывать её надо
// вместе с картинкой: простой innerHTML стёр бы саму кнопку.
function setCurrentArt(track, url) {
  const art = $('#current-art');
  if (!art) return;
  const src = url || generatedCoverUrl(track ? `track:${track.artist || ''}\u0000${track.title || ''}` : 'empty');
  art.classList.remove('art-placeholder');
  art.innerHTML = `<img src="${src}" alt=""><button class="art-edit current-edit" id="current-art-edit" title="Сменить обложку" ${state.current ? '' : 'hidden'}>✎</button>`;
}

// ---- Своя обложка трека ------------------------------------------------------

// Маленькое меню на плитке: «выбрать картинку» и «вернуть автоматическую».
// Отдельным окном не делаем — обложку меняют на бегу, из списка.
function openCoverMenu(trackId, anchor) {
  const track = findTrack(trackId);
  const menu = $('#cover-menu');
  if (!track || !menu) return;
  const rect = anchor?.getBoundingClientRect?.();
  state.coverMenu = { trackId, rect: rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null };
  const status = $('#cover-menu-status');
  if (status) { status.textContent = ''; status.className = 'menu-status'; }
  const reset = menu.querySelector('[data-cover-action="reset"]');
  // Показываем «вернуть автоматическую» сразу по памяти сессии, а затем
  // уточняем у кэша: обложка могла быть поставлена в прошлом запуске.
  if (reset) reset.hidden = !state.manualCovers?.has(coverKey(track));
  menu.hidden = false;
  positionCoverMenu();
  setTimeout(() => document.addEventListener('pointerdown', onCoverMenuOutside, true), 0);
  document.addEventListener('keydown', onCoverMenuKey, true);
  window.musicAPI.isManualCover(track.artist, track.title)
    .then((manual) => {
      if (manual) (state.manualCovers ||= new Set()).add(coverKey(track));
      if (state.coverMenu && reset) reset.hidden = !manual;
    })
    .catch(() => {});
}

function positionCoverMenu() {
  const menu = $('#cover-menu');
  const rect = state.coverMenu?.rect;
  if (!menu || !rect) return;
  const width = 250;
  const height = menu.offsetHeight || 140;
  let left = rect.left;
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
  if (left < 8) left = 8;
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.width = `${width}px`;
}

function closeCoverMenu() {
  const menu = $('#cover-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  state.coverMenu = null;
  document.removeEventListener('pointerdown', onCoverMenuOutside, true);
  document.removeEventListener('keydown', onCoverMenuKey, true);
}

function onCoverMenuOutside(event) {
  const menu = $('#cover-menu');
  if (menu && !menu.contains(event.target)) closeCoverMenu();
}

function onCoverMenuKey(event) {
  if (event.key === 'Escape') { event.stopPropagation(); closeCoverMenu(); }
}

function rememberCover(track, url, previous = null) {
  const key = coverKey(track);
  state.covers.set(key, url);
  applyCoverToDom(track, url);
  // Лицо подборки — обложка одного из её треков. Если плитка показывала именно
  // старую картинку этого трека, её тоже надо обновить; чужие обложки не трогаем.
  if (previous) {
    for (const playlist of realPlaylists()) {
      const playlistKey = `playlist\u0000${playlist.name}`;
      if (state.covers.get(playlistKey) !== previous) continue;
      state.covers.set(playlistKey, url);
      applyPlaylistCover(playlistKey, url);
    }
  }
  queueCoverPrefetch([track]);
}

async function setTrackCover(track) {
  const status = $('#cover-menu-status');
  if (status) { status.className = 'menu-status'; status.textContent = 'Открываю файлы…'; }
  try {
    const previous = coverFor(track);
    const result = await window.musicAPI.setCover(track.artist, track.title);
    if (result?.state === 'cancelled') { closeCoverMenu(); return; }
    if (result?.state !== 'ok' || !result.url) {
      if (status) { status.className = 'menu-status error'; status.textContent = result?.message || 'Не получилось.'; }
      return;
    }
    (state.manualCovers ||= new Set()).add(coverKey(track));
    // Имя файла в кэше то же, поэтому добавляем метку времени: иначе браузер
    // покажет закэшированную старую картинку.
    rememberCover(track, `${result.url}?v=${Date.now()}`, previous);
    closeCoverMenu();
  } catch (error) {
    if (status) { status.className = 'menu-status error'; status.textContent = error.message; }
  }
}

async function resetTrackCover(track) {
  const status = $('#cover-menu-status');
  if (status) { status.className = 'menu-status'; status.textContent = 'Возвращаю автоматическую…'; }
  try {
    const result = await window.musicAPI.resetCover(track.artist, track.title);
    if (result?.state !== 'ok') {
      if (status) { status.className = 'menu-status error'; status.textContent = result?.message || 'Не получилось.'; }
      return;
    }
    state.manualCovers?.delete(coverKey(track));
    state.covers.delete(coverKey(track));
    state.coverMisses?.delete(coverKey(track));
    const art = $('#current-art');
    if (state.current?.id === track.id && art) setCurrentArt(track, null);
    const generated = generatedCoverMarkup(`track:${track.artist || ''}\u0000${track.title || ''}`);
    for (const node of document.querySelectorAll(`[data-track-id="${track.id}"] .mini-art`)) {
      const editable = node.classList.contains('art-editable');
      node.classList.add('art-placeholder');
      node.innerHTML = `${generated}${editable ? `<button class="art-edit" data-cover-edit="${track.id}" title="Сменить обложку">✎</button>` : ''}`;
    }
    const queueRow = document.querySelector(`[data-queue-id="${track.id}"] .mini-art`);
    if (queueRow) {
      queueRow.classList.add('art-placeholder');
      queueRow.innerHTML = generated;
    }
    closeCoverMenu();
    // Ищем обложку заново: это и есть «автоматическая».
    queueCoverPrefetch([track]);
  } catch (error) {
    if (status) { status.className = 'menu-status error'; status.textContent = error.message; }
  }
}

function bindCoverMenuEvents() {
  const menu = $('#cover-menu');
  if (!menu) return;
  menu.addEventListener('click', (event) => {
    const action = event.target.closest('[data-cover-action]')?.dataset.coverAction;
    if (!action || !state.coverMenu) return;
    const track = findTrack(state.coverMenu.trackId);
    if (!track) return;
    if (action === 'set') setTrackCover(track);
    if (action === 'reset') resetTrackCover(track);
  });
  $('#current-art')?.addEventListener('click', (event) => {
    if (!state.current) return;
    if (!event.target.closest('.art-edit') && !event.target.closest('.current-edit')) return;
    openCoverMenu(state.current.id, $('#current-art'));
  });
}

// ---- Громкость -------------------------------------------------------------

// Выравнивание по предрасчитанной громкости: каждому треку — своя поправка,
// чтобы не было скачков «тихо-громко» между соседними песнями.
function gainFor(track) {
  if (!state.normalize || !state.loudness) return 1;
  const value = state.loudness[track.id];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  const TARGET = -13.5;            // средняя целевая громкость, dBFS RMS
  const MAX_BOOST = 12;            // не поднимаем тишину до небес
  const MAX_CUT = 18;
  let db = TARGET - value;
  if (db > MAX_BOOST) db = MAX_BOOST;
  if (db < -MAX_CUT) db = -MAX_CUT;
  return Math.pow(10, db / 20);
}

function ensureGainNode() {
  if (audioState.gain) return audioState.gain;
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    const context = new Context();
    const source = context.createMediaElementSource(audio);
    const gain = context.createGain();
    // Мягкий лимитер: поднятые тихие треки не должны клиппинговать.
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 2;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;
    source.connect(gain).connect(limiter).connect(context.destination);
    audioState.context = context;
    audioState.gain = gain;
  } catch {
    audioState.gain = null;
  }
  return audioState.gain;
}

// Громкость применяется к следующему треку сразу, для того же трека — плавно,
// чтобы не было щелчка и внезапного скачка посреди песни.
function applyGain(track, immediate = false) {
  const want = state.normalize ? ensureGainNode() : audioState.gain;
  if (audioState.context?.state === 'suspended') audioState.context.resume().catch(() => {});
  if (!want) return;
  const target = gainFor(track);
  immediate = immediate || !state.current || state.current.id !== track.id;
  if (immediate) {
    want.gain.cancelScheduledValues(audioState.context.currentTime);
    want.gain.value = target;
    return;
  }
  want.gain.setTargetAtTime(target, audioState.context.currentTime, 0.12);
}

function updateNormalizeButton() {
  const button = $('#normalize-toggle');
  if (!button) return;
  button.classList.toggle('active', state.normalize);
  button.setAttribute('aria-pressed', String(state.normalize));
  button.title = state.normalize ? 'Громкость выровнена' : 'Громкость как в файле';
}

// ---- Плеер -----------------------------------------------------------------

// Fisher-Yates: честное перемешивание без смещения sort().
function shuffleList(list) {
  const tracks = [...list];
  for (let i = tracks.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
  }
  return tracks;
}

function playTrackById(id, source = visibleTracks()) {
  const track = source.find((item) => item.id === id) || findTrack(id);
  if (!track) return;
  // Контекст = то, из чего кликнули (весь видимый список/плейлист).
  state.contextTracks = [...source];
  state.contextNatural = [...source];
  state.contextShuffled = false;
  startTrack(track);
}

// Клик по строке (и по её кнопке ▶/❚❚) на уже играющем треке должен ставить
// паузу, а не перематывать в начало: на кнопке для этого и стоит «❚❚».
function playOrToggle(id, source = visibleTracks()) {
  if (state.current?.id === id) {
    // Восстановленный при запуске трек ещё не загружен в <audio>: обычный
    // play() тут молчит, поэтому сначала подставляем файл.
    if (!audio.getAttribute('src')) { startTrack(state.current); return; }
    if (audio.paused) { applyGain(state.current); audio.play().catch(() => {}); }
    else audio.pause();
    return;
  }
  playTrackById(id, source);
}

// Клик по строке очереди не должен начинать заново: контекст уже задан тем
// списком, из которого человек слушает. Меняем только текущий трек.
function playFromQueue(id) {
  const track = state.queue.find((item) => item.id === id) || findTrack(id);
  if (!track) return;
  // Трек Микса ещё не скачан в кэш — обычный запуск увёл бы <audio> в пустоту.
  if (track.mix && !track.url) { playMixTrack(id); return; }
  if (!state.contextTracks.length) {
    state.contextTracks = [...state.queue];
    state.contextNatural = [...state.queue];
  }
  startTrack(track);
}

function startTrack(track) {
  if (!track) return;
  if (track.mix && !track.url) { playMixTrack(track.id); return; }
  // Трек сменился — подсветка «К треку» от прошлого трека уже не актуальна.
  if (state.locatedId && state.locatedId !== track.id) clearLocatedHighlight();
  // Любое переключение отменяет незавершённые «доезжающие» переключения микса.
  mixPlaySeq += 1;
  // Курсор переключений: у трека микса — его id, у обычного — пусто.
  state.mixCursor = track.mix ? track.id : '';
  state.current = track;
  // Трек Микса листается по Миксу, даже если до него играл обычный список:
  // иначе «следующий» после него уезжал в случайный трек «Моей музыки».
  if (track.mix && !state.contextTracks.some((item) => item.mix)) {
    state.contextTracks = [...state.mix.tracks];
    state.contextNatural = [...state.mix.tracks];
    state.contextShuffled = false;
  }
  audio.src = track.url;
  applyGain(track, true);
  audio.play().catch(() => {});
  state.recent = [trackRef(track), ...state.recent.filter((recentRef) => recentRef !== trackRef(track))].slice(0, 30);
  localStorage.setItem('recentTracks', JSON.stringify(state.recent));
  logPlay(track);
  // Последний трек переживает перезапуск: при открытии плеер показывает его,
  // а не пустое «Ничего не играет».
  localStorage.setItem('lastTrack', JSON.stringify({
    key: trackRef(track),
    artist: track.artist,
    title: track.title,
  }));
  $('#current-title').textContent = track.title;
  $('#current-artist').textContent = track.artist;
  setCurrentArt(track, coverFor(track));
  updateCurrentActions();
  $('#toggle-play').textContent = '❚❚';
  // Полный список не перерисовываем: иначе при каждом треке сбрасывалась бы
  // прокрутка и заново рисовались бы сотни строк.
  markPlayingRow();
  rebuildQueue();
  queueCoverPrefetch([track]);
  // Микс бесконечный: свободные треки в запасе просим заранее.
  if (track.mix) {
    prefetchMix();
    prefetchMixAudio();
  }
}

// Вернуть в центральную панель последний трек, но не включать его: человек
// сам решит, продолжать ли. Кнопка ▶ запустит его с начала.
function restoreLastTrack() {
  if (state.current || !state.library) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('lastTrack') || 'null'); } catch { saved = null; }
  if (!saved) return;
  const track = (saved.key && findByRef(saved.key))
    || uniqueTracks().find((item) => item.artist === saved.artist && item.title === saved.title);
  if (!track) return;
  state.current = track;
  $('#current-title').textContent = track.title;
  $('#current-artist').textContent = track.artist;
  setCurrentArt(track, coverFor(track));
  updateCurrentActions();
  $('#toggle-play').textContent = '▶';
  queueCoverPrefetch([track]);
}

// ---- Действия с играющим треком (панель «Сейчас играет») ------------------
// Раньше из панели можно было только слушать: чтобы положить трек в плейлист
// или в «Мою музыку», его приходилось искать в списке. Теперь обе кнопки тут.

// Кнопка «В плейлист» открывает то же меню, что и «＋» в строке трека.
// «В „Мою музыку“» — сердечко: у трека из ВК-порядка оно уже заполнено и
// нажать его нельзя (состав приносит синхронизация), у остальных переключает
// ручную пометку в my-music.json. Файл на диске не трогается.
function updateCurrentActions() {
  const wrap = $('#current-actions');
  if (!wrap) return;
  const track = state.current;
  wrap.hidden = !track;
  const addButton = $('#current-add-playlist');
  const myButton = $('#current-toggle-my-music');
  const isMix = Boolean(track?.mix);
  // «В плейлист» работает и для трека Микса: файл при добавлении скачается в
  // библиотеку сам, а в раздел «Моя музыка» трек не попадёт.
  if (addButton) {
    addButton.disabled = !track;
    addButton.title = isMix
      ? 'Добавить в плейлист (если трека ещё нет в библиотеке, файл скачается)'
      : 'Добавить в плейлист';
  }
  if (!myButton) return;
  if (isMix) {
    // Сердечко у трека Микса — тот же переключатель «Моей музыки», что и у
    // остальных: сохранил → можно убрать (файл останется в библиотеке).
    const saved = mixSavedTrack(track);
    const hasFile = Boolean(saved) || mixHasFile(track);
    const saving = state.mix.saving === track.id;
    myButton.disabled = saving;
    myButton.classList.toggle('in', Boolean(saved));
    myButton.title = saving
      ? 'Сохраняю трек в библиотеку…'
      : saved
        ? 'Убрать из «Моей музыки» (файл останется)'
        : hasFile
          ? 'Добавить в «Мою музыку» (файл уже в библиотеке)'
          : 'Скачать трек из ВК и добавить в «Мою музыку»';
    myButton.setAttribute('aria-label', myButton.title);
    return;
  }
  const fromVk = track?.inVkOrder === true;
  const manual = Boolean(track?.manualInMyMusic);
  myButton.disabled = !track || fromVk;
  myButton.classList.toggle('in', Boolean(track) && (fromVk || manual));
  myButton.title = !track
    ? 'Добавить в «Мою музыку»'
    : fromVk
      ? 'Уже в «Моей музыке» — состав приносит синхронизация ВК'
      : manual
        ? 'Убрать из «Моей музыки» (файл останется)'
        : 'Добавить в «Мою музыку»';
  myButton.setAttribute('aria-label', myButton.title);
}

// После пересканирования объект текущего трека мог пересоздаться: находим его
// заново по ключу, иначе кнопки панели смотрели бы на старый состав подборок.
// Трек Микса не подменяем: его ссылка ведёт в кэш, а в библиотеку он попадёт
// только после «Сохранить».
function refreshCurrentTrack() {
  if (!state.current || !state.library || state.current.mix) return;
  const fresh = findByRef(trackRef(state.current));
  if (fresh) state.current = fresh;
}

// Общее переключение ручной «Моей музыки». Возвращает true, если состав
// изменился (или трек уже в ВК-порядке и менять нечего).
async function applyMyMusicToggle(track) {
  if (!track) return false;
  if (!track.key || track.key === '\u0000') {
    showToast('У этого файла нет исполнителя и названия — в «Мою музыку» его не записать.');
    return false;
  }
  if (track.inVkOrder) return true;
  const manual = Boolean(track.manualInMyMusic);
  const result = manual
    ? await window.musicAPI.removeFromMyMusic([track.key]).catch((error) => ({ state: 'error', message: error.message }))
    : await window.musicAPI.addToMyMusic([track.key]).catch((error) => ({ state: 'error', message: error.message }));
  if (result?.state !== 'ok') {
    showToast(result?.message || 'Не получилось изменить «Мою музыку».');
    return false;
  }
  await loadLibrary({ keepModal: true, keepMenu: true });
  return true;
}

// Клик по сердечку в строке трека.
async function toggleTrackMyMusic(id) {
  const track = findTrack(id);
  if (!track) return;
  const wasManual = Boolean(track.manualInMyMusic);
  if (!(await applyMyMusicToggle(track))) return;
  showToast(wasManual
    ? `«${track.title}» убрана из «Моей музыки»`
    : `«${track.title}» добавлена в «Мою музыку»`);
}

function bindCurrentActions() {
  $('#current-add-playlist')?.addEventListener('click', (event) => {
    if (!state.current) return;
    // Трек Микса тоже можно положить в плейлист: openPlaylistMenu найдёт его
    // среди треков микса, а при добавлении файл скачается в библиотеку.
    openPlaylistMenu({ trackIds: [state.current.id], anchor: event.currentTarget });
  });
  $('#current-locate')?.addEventListener('click', goToCurrentTrack);
  $('#current-toggle-my-music')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const track = state.current;
    if (!track) return;
    // У трека Микса сердечко сохраняет его в «Мою музыку» или убирает оттуда.
    if (track.mix) {
      button.disabled = true;
      await saveMixTrack(track.id);
      updateCurrentActions();
      return;
    }
    const wasManual = Boolean(track.manualInMyMusic);
    button.disabled = true;
    const ok = await applyMyMusicToggle(track);
    if (ok) {
      showToast(wasManual
        ? `«${track.title}» убрана из «Моей музыки»`
        : `«${track.title}» добавлена в «Мою музыку»`);
    }
    // После пересканирования панель уже обновлена; повторяем на случай ошибки,
    // чтобы кнопка не осталась навсегда выключенной.
    updateCurrentActions();
  });
}

// Очередь — только то, что ещё впереди. Прослушанный трек в неё не попадает:
// человек уже его слышал, а очередь отвечает на вопрос «что будет дальше».
function rebuildQueue() {
  const context = state.contextTracks.length ? state.contextTracks : visibleTracks();
  const index = context.findIndex((track) => track.id === state.current?.id);
  state.queue = index >= 0 ? context.slice(index + 1, index + 51) : context.slice(0, 50);
  renderQueue();
}

// Подсветка играющей строки без перерисовки списка. Строки Микса живут в
// отдельном контейнере (#mix-list), поэтому ищем по всему документу.
function markPlayingRow() {
  // Только строки списков (обычного и Микса): в карточках «Главной» тоже есть
  // data-track-id, и подсветка играющего трека могла попасть не туда.
  document.querySelectorAll('#track-list .track-row.playing, #mix-list .track-row.playing').forEach((row) => {
    if (row.dataset.trackId === state.current?.id) return;
    row.classList.remove('playing');
    const button = row.querySelector('.row-play');
    if (button) button.textContent = '▶';
  });
  if (!state.current) return;
  const id = CSS.escape(String(state.current.id));
  const row = document.querySelector(`#track-list [data-track-id="${id}"], #mix-list [data-track-id="${id}"]`);
  if (!row) return;
  row.classList.add('playing');
  const button = row.querySelector('.row-play');
  if (button) button.textContent = audio.paused ? '▶' : '❚❚';
}

function playCollection(collection, shuffle = false) {
  if (!collection.length) return;
  const ordered = shuffle ? shuffleList(collection) : [...collection];
  state.contextTracks = ordered;
  state.contextNatural = [...collection];
  state.contextShuffled = shuffle;
  setShuffle(shuffle, { silent: true });
  playTrackById(ordered[0].id, ordered);
}

function setShuffle(enabled, { silent = false } = {}) {
  state.shuffle = enabled;
  localStorage.setItem('shuffle', enabled ? '1' : '0');
  const button = $('#shuffle-toggle');
  if (button) {
    button.classList.toggle('active', enabled);
    button.title = enabled ? 'Перемешивание включено' : 'Перемешивание выключено';
  }
  if (silent) return;
  if (!state.current) return;
  // Выключение перемешивания возвращает естественный порядок списка, а не
  // тот случайный, что успел накопиться в контексте.
  const base = enabled
    ? (state.contextTracks.length ? state.contextTracks : visibleTracks())
    : (state.contextNatural.length ? state.contextNatural : visibleTracks());
  const rest = shuffleList(base.filter((track) => track.id !== state.current.id));
  state.contextTracks = [state.current, ...rest];
  state.contextNatural = [...base.filter((track) => track.id !== state.current.id)];
  state.contextShuffled = enabled;
  rebuildQueue();
}

const REPEAT_TITLES = {
  off: 'Повтор выключен',
  all: 'Повтор всего списка',
  one: 'Повтор одного трека',
};

function renderRepeatButton() {
  const button = $('#repeat-toggle');
  if (!button) return;
  const mode = state.repeat;
  button.dataset.mode = mode;
  button.classList.toggle('active', mode !== 'off');
  button.title = REPEAT_TITLES[mode];
  button.setAttribute('aria-label', REPEAT_TITLES[mode]);
  button.setAttribute('aria-pressed', String(mode !== 'off'));
}

// Клик переключает по кругу: выключен → весь список → один трек → выключен.
// Так же это устроено в ВК и на других площадках.
function cycleRepeat() {
  const order = { off: 'all', all: 'one', one: 'off' };
  setRepeat(order[state.repeat] || 'all');
}

function setRepeat(mode, { silent = false } = {}) {
  state.repeat = ['all', 'one'].includes(mode) ? mode : 'off';
  localStorage.setItem('repeatMode', state.repeat);
  renderRepeatButton();
  if (!silent) showToast(REPEAT_TITLES[state.repeat]);
}

function nextTrack(direction = 1, { auto = false } = {}) {
  const source = state.contextTracks.length ? state.contextTracks : visibleTracks();
  if (!source.length) return;
  const index = source.findIndex((track) => track.id === state.current?.id);
  if (index === -1) {
    // Текущего нет в контексте (например, очередь очищена) — начинаем с начала.
    playContextTrack(source[0]);
    return;
  }
  // Курсор Микса: id трека, который играет или вот-вот начнёт (пока он
  // качается, state.current ещё старый). У обычных треков его нет.
  // Клики «следующий/предыдущий» во время загрузки не теряются и считаются
  // от курсора: пять быстрых кликов подряд дают ровно пять треков вперёд.
  const mixBase = state.mixCursor || state.current?.id;
  const baseIndex = source.findIndex((track) => track.id === mixBase);
  const from = baseIndex === -1 ? index : baseIndex;
  const next = from + direction;
  // Микс ВК бесконечный: порция кончилась — просим у ВК следующую и играем
  // дальше. Если ВК новых треков не дал, continueMix остановит плеер.
  if (direction > 0 && next >= source.length && (state.current?.mix || state.mixCursor)) {
    continueMix(auto);
    return;
  }
  // Список кончился, а повтор выключен: останавливаемся на последнем треке,
  // а не прыгаем молча в начало.
  if (auto && direction > 0 && next >= source.length && state.repeat === 'off') {
    audio.pause();
    audio.currentTime = 0;
    $('#toggle-play').textContent = '▶';
    markPlayingRow();
    return;
  }
  playContextTrack(source[(next + source.length) % source.length]);
}

// Запуск трека из контекста: трек Микса сначала скачивается в кэш.
function playContextTrack(track) {
  if (!track) return;
  if (track.mix && !track.url) { playMixTrack(track.id); return; }
  startTrack(track);
}

// ---- Маленький плеер ------------------------------------------------------
// Режим только для прослушивания: окно сжимается до размеров плеера, полный
// набор разделов прячется, очередь открывается по кнопке.

function setMini(enabled) {
  document.body.classList.toggle('mini', enabled);
  if (!enabled) document.body.classList.remove('queue-open');
  localStorage.setItem('miniPlayer', enabled ? '1' : '0');
  const toggle = $('#mini-toggle');
  if (toggle) {
    const title = enabled ? 'Развернуть плеер' : 'Маленький плеер';
    toggle.title = title;
    toggle.setAttribute('aria-label', title);
  }
  if (enabled && state.current) {
    $('#current-title').textContent = state.current.title;
    $('#current-artist').textContent = state.current.artist;
  }
  window.musicAPI.setMini?.(enabled).catch(() => {});
}

function initMini() {
  const saved = localStorage.getItem('miniPlayer') === '1';
  if (saved) setMini(true);
  // Одна кнопка «Сейчас играет»: разворачивает и сворачивает маленький плеер.
  const miniToggle = $('#mini-toggle');
  miniToggle?.addEventListener('click', () => setMini(!document.body.classList.contains('mini')));
  $('#mini-queue-toggle')?.addEventListener('click', () => document.body.classList.toggle('queue-open'));
  document.addEventListener('keydown', (event) => {
    // Esc в маленьком режиме сначала закрывает очередь, потом разворачивает плеер.
    if (event.key !== 'Escape' || !document.body.classList.contains('mini')) return;
    if (document.body.classList.contains('queue-open')) document.body.classList.remove('queue-open');
    else setMini(false);
  });
}

// Вызов бывает двух видов: loadLibrary(path) и loadLibrary({ keepModal: true }).
// Второй раньше принимал объект за путь и валил пересканирование.
async function loadLibrary(libraryPath, options = {}) {
  if (libraryPath && typeof libraryPath === 'object') {
    options = libraryPath;
    libraryPath = undefined;
  }
  if (!options.keepModal) $('#track-list').innerHTML = '<div class="loading-state"><div class="spinner"></div><span>Читаем музыку с диска…</span></div>';
  // Позицию прокрутки снимаем до перерисовки: после очистки списка браузер её
  // сбрасывает, и добавить трек «на месте» становится невозможно.
  const scroller = document.querySelector('.content');
  const keepScroll = options.keepMenu && scroller ? scroller.scrollTop : 0;
  try {
    state.library = await window.musicAPI.scanLibrary(libraryPath);
    const libraryPathLabel = state.library.root || 'Папка не выбрана';
    $('#library-path').textContent = libraryPathLabel;
    const settingsPath = $('#settings-library-path');
    if (settingsPath) settingsPath.textContent = libraryPathLabel;
    migrateRefs();
    refreshCurrentTrack();
    restoreLastTrack();
    updateCurrentActions();
    if (state.library.folderMissing) {
      // На главной пустые полки ничего не объясняют, а кнопка выбора папки
      // спрятана внизу слева. Первый запуск открываем на «Моей музыке», где
      // стоит подсказка с кнопкой.
      state.view = 'myMusic';
    }
    render({ keepCount: Boolean(options.keepMenu), keepScroll });
    if (state.library.folderMissing) {
      showMissingFolder();
      return;
    }
    if (options.keepModal && state.pick) renderPlaylistPicks();
    if (options.keepMenu && state.playlistMenu) {
      renderPlaylistMenu();
      positionPlaylistMenu();
    }
  } catch (error) {
    $('#track-list').innerHTML = `<div class="empty-state"><strong>Не удалось открыть библиотеку</strong><span>${escapeHtml(error.message)}</span></div>`;
    $('#hero-subtitle').textContent = 'Выберите правильную папку с музыкой';
  }
}

// Папки с музыкой ещё нет (новый компьютер): это не сбой, а первый шаг.
// Ошибку чтения каталога показывать бессмысленно, нужен путь к своей папке.
function showMissingFolder() {
  const root = state.library?.root || '';
  $('#track-list').innerHTML = `<div class="empty-state">
      <strong>Выберите папку с музыкой</strong>
      <span>Плееру нужна папка на этом компьютере — он ничего не скачивает сам.</span>
      <button class="primary-button" id="pick-folder-inline">Выбрать папку</button>
      ${root ? `<span class="empty-path">Сейчас указана: ${escapeHtml(root)}</span>` : ''}
    </div>`;
  $('#hero-subtitle').textContent = 'Папка с музыкой ещё не выбрана';
  $('#pick-folder-inline')?.addEventListener('click', async () => {
    const folder = await window.musicAPI.chooseFolder();
    if (folder) loadLibrary(folder);
  });
}

document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => {
  state.view = button.dataset.view;
  state.playlist = null;
  state.artist = null;
  state.search = '';
  state.searchAll = false;
  const input = $('#search-input');
  if (input) input.value = '';
  render();
  document.querySelector('.content')?.scrollTo({ top: 0 });
  // Микс собирается при первом открытии раздела. Если вход в ВК уже есть —
  // сразу просим у ВК первую порцию новых треков.
  if (state.view === 'mix') openMix();
}));
// ---- Порядок подборок перетаскиванием --------------------------------------
// Плитки в сетке можно тащить мышкой: новая подборка встаёт на место той,
// над которой её отпустили, и порядок сохраняется в playlists.json.

let playlistDrag = null;
let suppressPlaylistClick = false;

// Порядок применяем в памяти сразу, чтобы плитки не прыгали обратно, пока
// сохраняем его на диск.
function applyPlaylistOrder(names) {
  const list = state.library?.playlists;
  if (!Array.isArray(list) || !Array.isArray(names) || !names.length) return;
  const wanted = new Map(names.map((name, index) => [name, index]));
  const fixed = list.filter((playlist) => playlist.name === 'Моя музыка');
  const rest = list.filter((playlist) => playlist.name !== 'Моя музыка');
  rest.sort((a, b) => {
    const ai = wanted.has(a.name) ? wanted.get(a.name) : Number.MAX_SAFE_INTEGER;
    const bi = wanted.has(b.name) ? wanted.get(b.name) : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });
  state.library.playlists = [...fixed, ...rest];
}

async function savePlaylistOrder(names) {
  const before = realPlaylists().map((playlist) => playlist.name);
  if (names.join('\u0000') === before.join('\u0000')) return;
  applyPlaylistOrder(names);
  renderPlaylistsPage();
  renderHome();
  const result = await window.musicAPI.reorderPlaylists(names).catch((error) => ({ state: 'error', message: error.message }));
  if (result?.state !== 'ok') {
    showToast('Не получилось сохранить порядок подборок');
    await loadLibrary();
  }
}

function finishPlaylistDrag() {
  const drag = playlistDrag;
  playlistDrag = null;
  if (!drag) return;
  drag.tile.classList.remove('dragging');
  const order = [...drag.grid.querySelectorAll('.playlist-tile')]
    .map((tile) => tile.dataset.openPlaylist)
    .filter(Boolean);
  // Браузер может прислать click сразу после drop — не открываем подборку.
  setTimeout(() => { suppressPlaylistClick = false; }, 80);
  savePlaylistOrder(order);
}

function bindPlaylistGrid(grid) {
  if (!grid) return;
  const activate = (action) => {
    const name = action.dataset.playlistName;
    const kind = action.dataset.playlistAction;
    if (!name) return;
    if (kind === 'edit') {
      editPlaylistByName(name);
      return;
    }
    const list = playlistTracksInOrder(name);
    if (!list.length) { showToast('В подборке пока нет треков'); return; }
    playCollection(list, kind === 'shuffle');
    showToast(kind === 'shuffle' ? `Перемешиваю «${name}»` : `Играет «${name}»`);
  };
  grid.addEventListener('click', (event) => {
    if (suppressPlaylistClick) { event.preventDefault(); return; }
    const action = event.target.closest('[data-playlist-action]');
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      activate(action);
      return;
    }
    const tile = event.target.closest('[data-open-playlist]');
    if (tile) openPlaylist(tile.dataset.openPlaylist);
  });
  grid.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.target.closest('[data-playlist-action]')) return;
    const tile = event.target.closest('[data-open-playlist]');
    if (!tile) return;
    event.preventDefault();
    openPlaylist(tile.dataset.openPlaylist);
  });
  grid.addEventListener('dragstart', (event) => {
    if (event.target.closest?.('[data-playlist-action]')) { event.preventDefault(); return; }
    const tile = event.target.closest?.('.playlist-tile');
    if (!tile || !grid.contains(tile)) return;
    playlistDrag = { grid, tile };
    suppressPlaylistClick = true;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', tile.dataset.openPlaylist || '');
    }
    // Класс «тащим» добавляем после старта, чтобы браузер не сделал призрак
    // перетаскивания полупрозрачным.
    requestAnimationFrame(() => tile.classList.add('dragging'));
  });
  grid.addEventListener('dragover', (event) => {
    if (!playlistDrag || playlistDrag.grid !== grid) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.playlist-tile');
    if (!target || target === playlistDrag.tile || !grid.contains(target)) return;
    const tileRect = playlistDrag.tile.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    // В одной строке порядок решает половина плитки по горизонтали, в разных —
    // верх или низ. Так работает и сетка в несколько колонок, и один столбец.
    const sameRow = Math.abs(tileRect.top - rect.top) < rect.height / 2;
    const before = sameRow
      ? event.clientX < rect.left + rect.width / 2
      : event.clientY < rect.top + rect.height / 2;
    const reference = before ? target : target.nextSibling;
    if (reference === playlistDrag.tile) return;
    grid.insertBefore(playlistDrag.tile, reference);
  });
  grid.addEventListener('drop', (event) => {
    if (!playlistDrag || playlistDrag.grid !== grid) return;
    event.preventDefault();
    finishPlaylistDrag();
  });
  grid.addEventListener('dragend', () => {
    if (playlistDrag && playlistDrag.grid === grid) finishPlaylistDrag();
  });
}
bindPlaylistGrid($('#playlist-grid'));
bindPlaylistGrid($('#playlists-page-grid'));

// Всплывающая плашка итогов года: открыть сторис или скрыть насовсем.
$('#year-toast-open')?.addEventListener('click', () => {
  const toast = $('#year-toast');
  openYearStory(toast?.dataset.year || null);
});
$('#year-toast-close')?.addEventListener('click', (event) => {
  event.stopPropagation();
  dismissYearToast();
});
// Итоги года: карточка-приглашение на главной открывает слайдшоу-событие.
$('#year-promo')?.addEventListener('click', () => {
  const promo = $('#year-promo');
  openYearStory(promo?.dataset.year || null);
});
$('#year-story-close')?.addEventListener('click', () => closeYearStory());
$('#year-story-pause')?.addEventListener('click', () => setYearStoryPaused(!state.yearStory?.paused));
$('#year-story-sound')?.addEventListener('click', toggleStorySound);
$('#year-story-prev')?.addEventListener('click', () => storyNavigate(-1));
$('#year-story-next')?.addEventListener('click', () => storyNavigate(1));
$('#year-story-year')?.addEventListener('click', cycleYearStory);
$('#year-story')?.addEventListener('click', (event) => {
  // Клик по тёмному фону вокруг карточки закрывает сторис.
  if (event.target.id === 'year-story') closeYearStory();
});
$('#year-story-card')?.addEventListener('click', (event) => {
  if (!state.yearStory) return;
  if (event.target.closest('button, a, [data-story-action]')) return;
  const rect = event.currentTarget.getBoundingClientRect();
  storyNavigate(event.clientX < rect.left + rect.width * 0.32 ? -1 : 1);
});
$('#year-story-slide')?.addEventListener('click', (event) => {
  const action = event.target.closest('[data-story-action]');
  if (!action) return;
  event.stopPropagation();
  const kind = action.dataset.storyAction;
  const value = action.dataset.storyValue || '';
  if (kind === 'close') closeYearStory();
  else if (kind === 'replay') { loadYearStory(state.yearStory?.year); storyShowSlide(0, 'next', { forceSound: true }); }
  else if (kind === 'track') storyPlayTrack(value);
  else if (kind === 'play-top') {
    const list = (state.yearStory?.report?.topTracks || []).slice(0, 5).map((item) => item.track).filter(Boolean);
    closeYearStory({ resumeMain: false });
    if (list.length) playCollection(list);
  }
  else if (kind === 'artist') { closeYearStory(); openArtist(value); }
  else if (kind === 'playlist') { closeYearStory(); openPlaylist(value); }
  else if (kind === 'play-all') {
    closeYearStory({ resumeMain: false });
    playCollection(uniqueTracks().filter((track) => track.inMyMusic !== false));
  }
});
// Пока открыто слайдшоу, его клавиши важнее глобальных: пробел ставит
// историю на паузу, а не переключает музыку.
document.addEventListener('keydown', (event) => {
  if (!state.yearStory) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeYearStory();
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    event.stopPropagation();
    storyNavigate(1);
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    event.stopPropagation();
    storyNavigate(-1);
  } else if (event.code === 'Space') {
    event.preventDefault();
    event.stopPropagation();
    setYearStoryPaused(!state.yearStory.paused);
  }
}, true);
$('#artist-grid')?.addEventListener('click', (event) => {
  const tile = event.target.closest('[data-open-artist]');
  if (tile) openArtist(tile.dataset.openArtist);
});
$('#artist-list')?.addEventListener('click', (event) => {
  const follow = event.target.closest('[data-follow-artist]');
  if (follow) { event.stopPropagation(); toggleFollowArtist(follow.dataset.followArtist); return; }
  const row = event.target.closest('[data-open-artist]');
  if (row) openArtist(row.dataset.openArtist);
});
$('#top-tracks')?.addEventListener('click', (event) => {
  const all = event.target.closest('[data-home-play-all]');
  if (all) {
    playCollection(uniqueTracks().filter((track) => track.inMyMusic !== false));
    return;
  }
  const button = event.target.closest('[data-home-track]');
  if (button) playTrackById(button.dataset.homeTrack, state.homeTop);
});
$('#top-artists')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-open-artist]');
  if (button) openArtist(button.dataset.openArtist);
});
$('#recent-shelf')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-home-track]');
  if (button) playTrackById(button.dataset.homeTrack, state.homeRecent);
});
$('#top-range')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-play-range]');
  if (!button) return;
  state.playRange = button.dataset.playRange;
  localStorage.setItem('playRange', state.playRange);
  renderHome();
});
$('#recent-more')?.addEventListener('click', () => {
  state.view = 'recent';
  state.playlist = null;
  state.artist = null;
  state.search = '';
  state.searchAll = false;
  render();
});
$('#artist-scope')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-artist-scope]');
  if (!button) return;
  state.artistScope = button.dataset.artistScope;
  renderArtistsPage();
});
$('#artist-follow')?.addEventListener('click', () => {
  if (state.artist) toggleFollowArtist(state.artist);
});
$('#breadcrumbs')?.addEventListener('click', (event) => {
  const crumb = event.target.closest('[data-crumb]');
  if (crumb) goToCrumb(crumb.dataset.crumb);
});
$('#artists-more')?.addEventListener('click', () => {
  // Полный список музыкантов — отдельный раздел, а не разворот тысячи кружков
  // прямо на главной.
  state.artistScope = 'all';
  state.artistFilter = '';
  const filter = $('#artist-filter');
  if (filter) filter.value = '';
  goToCrumb('artists');
});
$('#artist-filter')?.addEventListener('input', (event) => {
  state.artistFilter = event.target.value;
  renderArtistsPage();
});
// Прокрутка «Музыкантов» подгружает аватары следующего ряда.
let artistCoversTimer = null;
document.querySelector('.content')?.addEventListener('scroll', () => {
  if (state.view !== 'artists' || state.artist) return;
  if (artistCoversTimer) return;
  artistCoversTimer = setTimeout(() => {
    artistCoversTimer = null;
    loadVisibleArtistCovers();
  }, 220);
}, { passive: true });
$('#playlist-create-page')?.addEventListener('click', createPlaylistPrompt);
// Поиск с главной ищет по всей библиотеке и показывает результаты списком.
// Условие считается по разделу, а не через isHome(): isHome() уже учитывает
// state.searchAll, и от этого поиск мигал бы между плитками и списком.
$('#search-input').addEventListener('input', (event) => {
  state.search = event.target.value;
  const atHomeRoot = state.view === 'home' && !state.playlist && !state.artist;
  state.searchAll = atHomeRoot && Boolean(state.search.trim());
  render();
});
$('#sort-select')?.addEventListener('click', (event) => {
  const menu = $('#sort-select-menu');
  const button = $('#sort-select-button');
  if (!menu || !button) return;
  const option = event.target.closest('[data-sort-value]');
  if (option) {
    const value = option.dataset.sortValue;
    if (state.playlist) {
      state.playlistSort = value;
      localStorage.setItem('playlistSortMode', value);
    } else {
      state.sort = value;
      localStorage.setItem('sortMode', value);
    }
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    renderSortControl();
    renderTracks();
    return;
  }
  if (event.target.closest('#sort-select-button') || event.target === event.currentTarget) {
    const open = menu.hidden;
    menu.hidden = !open;
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
});
document.addEventListener('click', (event) => {
  const menu = $('#sort-select-menu');
  const button = $('#sort-select-button');
  if (!menu || menu.hidden) return;
  if (event.target.closest('#sort-select')) return;
  menu.hidden = true;
  button?.setAttribute('aria-expanded', 'false');
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const menu = $('#sort-select-menu');
  const button = $('#sort-select-button');
  if (menu && !menu.hidden) {
    menu.hidden = true;
    button?.setAttribute('aria-expanded', 'false');
    button?.focus();
  }
});
$('#clear-search').addEventListener('click', () => {
  $('#search-input').value = '';
  state.search = '';
  state.searchAll = false;
  render();
});
$('#play-all').addEventListener('click', () => playCollection(visibleTracks()));
$('#shuffle-all').addEventListener('click', () => { setShuffle(true); playCollection(visibleTracks(), true); });
$('#shuffle-toggle').addEventListener('click', () => setShuffle(!state.shuffle));
$('#repeat-toggle').addEventListener('click', cycleRepeat);
$('#toggle-play').addEventListener('click', () => {
  if (!state.current) {
    if (state.view === 'mix') { mixPlay(); return; }
    return playCollection(visibleTracks());
  }
  // Восстановленный последний трек ещё не загружен в <audio>: запускаем его.
  if (!audio.getAttribute('src')) { playContextTrack(state.current); return; }
  if (audio.paused) { applyGain(state.current); audio.play(); } else audio.pause();
});
$('#previous-track').addEventListener('click', () => nextTrack(-1));
$('#next-track').addEventListener('click', () => nextTrack(1));
$('#refresh-library').addEventListener('click', () => loadLibrary());
$('#choose-folder').addEventListener('click', async () => { const folder = await window.musicAPI.chooseFolder(); if (folder) loadLibrary(folder); });

// «Убрать дубликаты»: сначала считаем, сколько освободится, и показываем это в
// подтверждении. Только после согласия заменяем лишние копии жёсткими ссылками.
$('#dedupe-tracks').addEventListener('click', async () => {
  const note = $('#dedupe-note');
  const button = $('#dedupe-tracks');
  if (!state.library || state.library.folderMissing) return;
  button.disabled = true;
  if (note) { note.hidden = false; note.textContent = 'Считаю дубликаты…'; }
  try {
    const preview = await window.musicAPI.dedupeLibrary({ dryRun: true });
    if (preview?.state !== 'ok') {
      if (note) note.textContent = preview?.message || 'Не получилось посчитать дубликаты.';
      return;
    }
    // Два разных вида «дубликатов»: точные копии, которые склеиваются жёсткой
    // ссылкой, и старые файлы « (2)»/« (3)», которые переносятся в
    // «Восстановленные». Вторые раньше не считались вовсе — интерфейс писал
    // «дубликатов нет», хотя копий было под сотню.
    const copies = preview.copies?.length || 0;
    const copiesBytes = preview.copiesBytes || 0;
    const keptCopies = preview.copiesKept?.length || 0;
    const free = formatBytes(preview.freedBytes);
    if (!preview.groups.length && !copies) {
      if (note) {
        note.textContent = keptCopies
          ? `Дубликатов нет. Копии «(2)/(3)» есть у ${keptCopies} ${pluralBy(keptCopies, 'трека', 'треков', 'треков')}, но это другие версии (другая длина) — их не убираю.`
          : 'Дубликатов нет — каждый трек уже хранится одним файлом.';
      }
      return;
    }
    const parts = [];
    if (copies) {
      parts.push(`${copies} ${pluralBy(copies, 'копия', 'копии', 'копий')} с «(2)», «(3)» в названии`);
    }
    if (preview.groups.length) {
      parts.push(`${preview.groups.length} ${pluralBy(preview.groups.length, 'группа одинаковых файлов', 'группы одинаковых файлов', 'групп одинаковых файлов')}`);
    }
    const saved = [copies ? formatBytes(copiesBytes) : '', preview.groups.length ? free : '']
      .filter(Boolean).join(' + ');
    // Подтверждение встроенным окном: окно плеера маленькое, а системный
    // диалог выглядит чужеродно.
    const ok = await confirmDialog({
      title: 'Убрать дубликаты?',
      text: `Нашлось: ${parts.join(' и ')}. Освободится ${saved}.`,
      hint: 'Файлы не удаляются: копии «(2)/(3)» переедут в папку «Восстановленные» рядом с музыкой, а одинаковые файлы из разных плейлистов станут одной записью на диске.',
      confirm: 'Убрать',
    });
    if (!ok) { if (note) note.textContent = ''; return; }
    if (note) note.textContent = 'Убираю дубликаты…';
    const result = await window.musicAPI.dedupeLibrary({ dryRun: false });
    if (result?.state !== 'ok') {
      if (note) note.textContent = result?.message || 'Не получилось.';
      return;
    }
    await loadLibrary();
    const done = [];
    if (result.copiesMoved?.length) {
      done.push(`перенесено ${result.copiesMoved.length} ${pluralBy(result.copiesMoved.length, 'копия', 'копии', 'копий')} (${formatBytes(result.copiesBytes)})`);
    }
    if (result.linked) done.push(`склеено ${result.linked} файлов (${formatBytes(result.freedBytes)})`);
    if (note) {
      note.textContent = done.length
        ? `Готово: ${done.join(', ')}.`
        : 'Не получилось ничего убрать — файлы могли измениться.';
      if (result.copiesMoved?.length && result.copiesDir) {
        note.textContent += ` Резервная копия: ${result.copiesDir}`;
      }
    }
  } catch (error) {
    if (note) note.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
// ---- Темы -----------------------------------------------------------------
// Каждая тема — набор CSS-переменных в styles.css. Светлые дополнительно
// получают класс light: на нём держатся правки для белых панелей.
// Названия и палитры — как в списке тем редактора: у каждой темы шесть
// плашек (фон, акцент, зелёный, жёлтый, красный, текст) и своя панель
// «Элементы». colors — те же цвета для мини-панели и кнопок-образцов.
// Своя тема хранится в localStorage: четыре цвета (фон, панели, акцент, текст),
// остальные оттенки считаются из них.
const BUILTIN_THEMES = [
  { id: 'dark', name: "Тёмная", light: false, colors: { bg: '#0c0f15', panel: '#141923', accent: '#5b8cff', accent2: '#81a5ff', text: '#f3f6fc', ok: '#5fcf96', warn: '#d8b25c', err: '#ef8f8f' }, swatches: ['#171e27', '#9abaff', '#5fcf96', '#d8b25c', '#ef8f8f', '#edf3f8'] },
  { id: 'light', name: "Светлая", light: true, colors: { bg: '#edf1f7', panel: '#ffffff', accent: '#356cca', accent2: '#2f55ad', text: '#172033', ok: '#12a065', warn: '#c17d05', err: '#d24545' }, swatches: ['#eef3f8', '#356cca', '#12a065', '#c17d05', '#d24545', '#172333'] },
  { id: 'system', name: "Как в системе", light: false, followsSystem: true, colors: { bg: '#0b0e14', panel: '#0d1017', accent: '#ffb454', accent2: '#e6b450', text: '#bfbdb6', ok: '#aad94c', warn: '#ffb454', err: '#f07178' }, swatches: ['#0d1017', '#ffb454', '#aad94c', '#ffb454', '#f07178', '#bfbdb6'] },
  { id: 'catppuccin', name: "Catppuccin", light: false, colors: { bg: '#1e1e2e', panel: '#181825', accent: '#89b4fa', accent2: '#b4befe', text: '#cdd6f4', ok: '#a6e3a1', warn: '#f9e2af', err: '#f38ba8' }, swatches: ['#1e1e2e', '#89b4fa', '#a6e3a1', '#f9e2af', '#f38ba8', '#cdd6f4'] },
  { id: 'kanagawa', name: "Kanagawa", light: false, colors: { bg: '#1f1f28', panel: '#16161d', accent: '#7e9cd8', accent2: '#957fb8', text: '#dcd7ba', ok: '#76946a', warn: '#dca561', err: '#e46876' }, swatches: ['#1f1f28', '#7e9cd8', '#76946a', '#dca561', '#e46876', '#dcd7ba'] },
  { id: 'nord', name: "Nord", light: false, colors: { bg: '#2e3440', panel: '#292e39', accent: '#88c0d0', accent2: '#81a1c1', text: '#eceff4', ok: '#a3be8c', warn: '#ebcb8b', err: '#bf616a' }, swatches: ['#2e3440', '#88c0d0', '#a3be8c', '#ebcb8b', '#bf616a', '#eceff4'] },
  { id: 'ayu', name: "Ayu", light: false, colors: { bg: '#0b0e14', panel: '#0d1017', accent: '#ffb454', accent2: '#e6b450', text: '#bfbdb6', ok: '#aad94c', warn: '#ffcc66', err: '#f07178' }, swatches: ['#0b0e14', '#ffb454', '#aad94c', '#e6b450', '#f07178', '#bfbdb6'] },
  { id: 'breeze', name: "Breeze", light: false, colors: { bg: '#232629', panel: '#1b1e20', accent: '#3daee9', accent2: '#93ceeb', text: '#eff0f1', ok: '#27ae60', warn: '#f67400', err: '#da4453' }, swatches: ['#232629', '#3daee9', '#27ae60', '#f67400', '#da4453', '#eff0f1'] },
  { id: 'onedark', name: "One Dark", light: false, colors: { bg: '#282c34', panel: '#21252b', accent: '#61afef', accent2: '#56b6c2', text: '#abb2bf', ok: '#98c379', warn: '#e5c07b', err: '#e06c75' }, swatches: ['#282c34', '#61afef', '#98c379', '#e5c07b', '#e06c75', '#abb2bf'] },
  { id: 'dracula', name: "Dracula", light: false, colors: { bg: '#282a36', panel: '#21222c', accent: '#bd93f9', accent2: '#ff79c6', text: '#f8f8f2', ok: '#50fa7b', warn: '#ffb86c', err: '#ff5555' }, swatches: ['#282a36', '#bd93f9', '#50fa7b', '#ffb86c', '#ff5555', '#f8f8f2'] },
  { id: 'tokyonight', name: "Tokyo Night", light: false, colors: { bg: '#1a1b26', panel: '#16161e', accent: '#7aa2f7', accent2: '#bb9af7', text: '#c0caf5', ok: '#9ece6a', warn: '#e0af68', err: '#f7768e' }, swatches: ['#1a1b26', '#7aa2f7', '#9ece6a', '#e0af68', '#f7768e', '#c0caf5'] },
  { id: 'gruvbox', name: "Gruvbox", light: false, colors: { bg: '#282828', panel: '#1d2021', accent: '#fabd2f', accent2: '#83a598', text: '#ebdbb2', ok: '#b8bb26', warn: '#d79921', err: '#fb4934' }, swatches: ['#282828', '#83a598', '#b8bb26', '#fabd2f', '#fb4934', '#ebdbb2'] },
  { id: 'nightowl', name: "Night Owl", light: false, colors: { bg: '#011627', panel: '#01111d', accent: '#82aaff', accent2: '#7fdbca', text: '#d6deeb', ok: '#22da6e', warn: '#ecc48d', err: '#ef5350' }, swatches: ['#011627', '#82aaff', '#22da6e', '#ecc48d', '#ef5350', '#d6deeb'] },
  { id: 'everforest', name: "Everforest", light: false, colors: { bg: '#2d353b', panel: '#272e33', accent: '#a7c080', accent2: '#dbbc7f', text: '#d3c6aa', ok: '#a7c080', warn: '#dbbc7f', err: '#e67e80' }, swatches: ['#2d353b', '#a7c080', '#8da101', '#dbbc7f', '#e67e80', '#d3c6aa'] },
  { id: 'palenight', name: "Material Palenight", light: false, colors: { bg: '#292d3e', panel: '#1e2132', accent: '#82aaff', accent2: '#c792ea', text: '#a6accd', ok: '#c3e88d', warn: '#ffcb6b', err: '#f07178' }, swatches: ['#292d3e', '#82aaff', '#c3e88d', '#ffcb6b', '#f07178', '#a6accd'] },
  { id: 'synthwave', name: "Synthwave '84", light: false, colors: { bg: '#241b2f', panel: '#1e1a2e', accent: '#f97e72', accent2: '#72f1b8', text: '#f4eee4', ok: '#72f1b8', warn: '#ffd319', err: '#fe4450' }, swatches: ['#241b2f', '#f97e72', '#72f1b8', '#ffd319', '#fe4450', '#f8f8f2'] },
  { id: 'horizon', name: "Horizon", light: false, colors: { bg: '#1c1e26', panel: '#16171d', accent: '#e95678', accent2: '#fab795', text: '#e0e0e0', ok: '#29d398', warn: '#fac29a', err: '#ec6a88' }, swatches: ['#1c1e26', '#e95678', '#29d398', '#fab795', '#ec6a88', '#e0e0e0'] },
  { id: 'zenburn', name: "Zenburn", light: false, colors: { bg: '#3f3f3f', panel: '#353535', accent: '#8cd0d3', accent2: '#f0dfaf', text: '#dcdccc', ok: '#7f9f7f', warn: '#f0dfaf', err: '#cc9393' }, swatches: ['#3f3f3f', '#8cd0d3', '#7f9f7f', '#f0dfaf', '#cc9393', '#dcdccc'] },
  { id: 'rosepine', name: "Rosé Pine", light: false, colors: { bg: '#191724', panel: '#1f1d2e', accent: '#c4a7e7', accent2: '#ebbcba', text: '#e0def4', ok: '#9ccfd8', warn: '#f6c177', err: '#eb6f92' }, swatches: ['#191724', '#c4a7e7', '#9ccfd8', '#f6c177', '#eb6f92', '#e0def4'] },
  { id: 'rosepinedawn', name: "Rosé Pine Dawn", light: true, colors: { bg: '#faf4ed', panel: '#fffaf3', accent: '#907aa9', accent2: '#d7827e', text: '#575279', ok: '#56949f', warn: '#ea9d34', err: '#b4637a' }, swatches: ['#faf4ed', '#907aa9', '#56949f', '#ea9d34', '#b4637a', '#575279'] },
  { id: 'vesper', name: "Vesper", light: false, colors: { bg: '#101010', panel: '#0d0d0d', accent: '#ffc799', accent2: '#99ffe4', text: '#ffffff', ok: '#99ffe4', warn: '#ffcbaa', err: '#ff8080' }, swatches: ['#101010', '#ffc799', '#99ffe4', '#ffcbaa', '#ff8080', '#ffffff'] },
  { id: 'solarized', name: "Solarized", light: false, colors: { bg: '#002b36', panel: '#073642', accent: '#268bd2', accent2: '#2aa198', text: '#93a1a1', ok: '#859900', warn: '#b58900', err: '#dc322f' }, swatches: ['#002b36', '#268bd2', '#859900', '#b58900', '#dc322f', '#93a1a1'] },
  { id: 'monokai', name: "Monokai Pro", light: false, colors: { bg: '#2d2a2e', panel: '#221f22', accent: '#ffd866', accent2: '#ff6188', text: '#fcfcfa', ok: '#a9dc76', warn: '#fc9867', err: '#ff6188' }, swatches: ['#2d2a2e', '#a9dc76', '#ffd866', '#fc9867', '#ff6188', '#fcfcfa'] },
  { id: 'github', name: "GitHub", light: false, colors: { bg: '#0d1117', panel: '#010409', accent: '#58a6ff', accent2: '#3fb950', text: '#e6edf3', ok: '#3fb950', warn: '#d29922', err: '#f85149' }, swatches: ['#0d1117', '#58a6ff', '#3fb950', '#d29922', '#f85149', '#e6edf3'] },
];

// Старые id тем (до 0.9.18) переносим в ближайшие новые, чтобы у тех, кто уже
// выбрал тему, после обновления не слетел выбор.
const LEGACY_THEMES = {
  midnight: 'tokyonight', violet: 'dracula', emerald: 'everforest', sunset: 'gruvbox',
  ocean: 'nightowl', graphite: 'onedark', cherry: 'horizon', sepia: 'rosepinedawn',
  rose: 'rosepinedawn', mint: 'everforest', lavender: 'rosepine', peach: 'rosepinedawn',
};

function mixHex(a, b, t) {
  const parse = (hex) => [0, 2, 4].map((i) => parseInt(hex.replace('#', '').slice(i, i + 2), 16));
  const A = parse(a);
  const B = parse(b);
  return '#' + A.map((v, i) => Math.max(0, Math.min(255, Math.round(v + (B[i] - v) * t))).toString(16).padStart(2, '0')).join('');
}

function luminanceOf(hex) {
  const parts = [0, 2, 4].map((i) => parseInt(hex.replace('#', '').slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
}

function customThemeFromColors({ name, bg, panel, accent, text }) {
  const light = luminanceOf(bg) > 0.5;
  const accent2 = light ? mixHex(accent, '#000000', 0.25) : mixHex(accent, '#ffffff', 0.35);
  return {
    id: 'custom',
    name: (name || '').trim() || 'Своя тема',
    light,
    custom: true,
    colors: {
      bg,
      panel,
      accent,
      accent2,
      text,
      ok: light ? '#1f9d75' : '#5fcf96',
      warn: light ? '#b07800' : '#e0b341',
      err: light ? '#d24545' : '#ef6b6b',
    },
    swatches: [bg, accent, light ? '#1f9d75' : '#5fcf96', light ? '#b07800' : '#e0b341', light ? '#d24545' : '#ef6b6b', text],
  };
}

function readCustomTheme() {
  try {
    const raw = JSON.parse(localStorage.getItem('customTheme') || 'null');
    if (!raw || !/^#[0-9a-f]{6}$/i.test(raw.bg || '') || !/^#[0-9a-f]{6}$/i.test(raw.panel || '')
      || !/^#[0-9a-f]{6}$/i.test(raw.accent || '') || !/^#[0-9a-f]{6}$/i.test(raw.text || '')) return null;
    return customThemeFromColors(raw);
  } catch {
    return null;
  }
}

function allThemes() {
  const custom = readCustomTheme();
  return custom ? [...BUILTIN_THEMES, custom] : BUILTIN_THEMES;
}

function themeInfo(id) {
  const mapped = LEGACY_THEMES[id] || id;
  return allThemes().find((theme) => theme.id === mapped) || BUILTIN_THEMES[0];
}

// Своя тема хранит только четыре цвета; остальные переменные считаются из
// них и ставятся прямо на body, поэтому любой набор остаётся читаемым.
function applyCustomVars(theme) {
  const c = theme.colors;
  const light = theme.light;
  const css = document.body.style;
  const set = (name, value) => css.setProperty(name, value);
  const panel2 = mixHex(c.panel, c.text, light ? 0.04 : 0.06);
  const panel3 = mixHex(c.panel, c.text, light ? 0.1 : 0.13);
  const textUi = mixHex(c.text, light ? '#000000' : '#ffffff', light ? 0.1 : 0.2);
  const muted = mixHex(c.text, c.bg, light ? 0.24 : 0.12);
  const muted2 = mixHex(c.text, c.bg, light ? 0.45 : 0.32);
  const pillBg = mixHex(c.bg, c.accent, light ? 0.16 : 0.22);
  const pillText = light ? mixHex(c.accent, '#000000', 0.32) : mixHex(c.accent, '#ffffff', 0.35);
  set('--bg', c.bg);
  set('--panel', c.panel);
  set('--panel-2', panel2);
  set('--panel-3', panel3);
  set('--text', textUi);
  set('--muted', muted);
  set('--muted-2', muted2);
  set('--accent', c.accent);
  set('--accent-2', c.accent2);
  set('--line', hexToRgba(textUi, light ? 0.12 : 0.12));
  set('--shadow', light ? '0 22px 60px rgba(30,40,60,.13)' : '0 22px 60px rgba(0,0,0,.4)');
  set('--pill-bg', pillBg);
  set('--pill-text', pillText);
  set('--soft-button', hexToRgba(c.accent, light ? 0.1 : 0.12));
  set('--soft-button-hover', hexToRgba(c.accent, light ? 0.18 : 0.2));
}

function clearCustomVars() {
  const css = document.body.style;
  for (const name of ['--bg', '--panel', '--panel-2', '--panel-3', '--text', '--muted', '--muted-2', '--accent', '--accent-2', '--line', '--shadow', '--pill-bg', '--pill-text', '--soft-button', '--soft-button-hover']) {
    css.removeProperty(name);
  }
}

// Полоса заголовка окна под цвет темы: фон — как панель, значки — как текст.
function syncTitlebar(theme) {
  const c = theme.colors;
  const bg = theme.custom ? mixHex(c.panel, c.bg, 0.35) : c.panel;
  const fg = theme.custom ? mixHex(c.text, c.bg, theme.light ? 0.35 : 0.15) : c.text;
  document.documentElement.style.setProperty('--titlebar-bg', bg);
  window.musicAPI?.setTitlebar?.({ color: bg, symbolColor: fg }).catch(() => {});
}

function applyTheme(id, { persist = true } = {}) {
  let theme = themeInfo(id);
  state.theme = theme.id;
  // «Как в системе» выбирает тёмную или светлую по настройке Windows.
  const resolved = theme.followsSystem
    ? themeInfo(window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : theme;
  if (resolved.custom) {
    applyCustomVars(resolved);
    document.body.dataset.theme = resolved.light ? 'light' : 'dark';
    document.body.classList.toggle('light', resolved.light);
  } else {
    clearCustomVars();
    document.body.dataset.theme = resolved.id;
    document.body.classList.toggle('light', resolved.light);
  }
  if (persist || theme.id !== id) localStorage.setItem('theme', theme.id);
  syncTitlebar(resolved);
  const button = $('#theme-toggle');
  if (button) {
    button.title = `Тема: ${theme.name}. Нажмите, чтобы сменить`;
    button.textContent = resolved.light ? '☾' : '☼';
  }
  const mini = $('#mini-theme');
  if (mini) {
    mini.title = `Тема: ${theme.name}`;
    mini.textContent = resolved.light ? '☾' : '☼';
  }
  renderThemeGrid();
}

// Кнопка в шапке перебирает темы по кругу, чтобы не открывать настройки ради
// одного клика.
function cycleTheme() {
  const list = allThemes();
  const index = list.findIndex((theme) => theme.id === state.theme);
  applyTheme(list[(index + 1) % list.length].id);
}

function themeSampleVars(theme) {
  const c = theme.colors;
  return `--tp-bg:${c.bg};--tp-panel:${c.panel};--tp-accent:${c.accent};--tp-accent2:${c.accent2};--tp-text:${c.text};--tp-line:${c.ok}33;--tp-ok:${c.ok};--tp-warn:${c.warn};--tp-err:${c.err}`;
}

// Панель «Элементы» справа: в ней видно, как в теме выглядят поле, список,
// кнопки, подписи и сообщение. Наведение на карточку показывает тему здесь
// до применения — так выбор не вслепую.
function renderThemeSample(id) {
  const sample = $('#theme-sample');
  if (!sample) return;
  sample.setAttribute('style', themeSampleVars(themeInfo(id)));
}

function hexToRgba(hex, alpha) {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function renderThemeGrid() {
  const grid = $('#theme-grid');
  if (!grid) return;
  const current = state.theme;
  grid.innerHTML = allThemes().map((theme) => {
    // Шесть плашек как в списке тем редактора: фон, акцент, зелёный,
    // жёлтый, красный и цвет текста. Карточка красится в цвета своей темы,
    // поэтому выбор виден сразу, без применения.
    const strip = theme.swatches
      .map((color) => `<i style="background:${color}"></i>`).join('');
    const style = [
      `--tc-bg:${theme.swatches[0]}`,
      `--tc-accent:${theme.swatches[1]}`,
      `--tc-text:${theme.swatches[5]}`,
      `--tc-line:${hexToRgba(theme.swatches[5], 0.14)}`,
    ].join(';');
    return `
    <button class="theme-card ${theme.id === current ? 'active' : ''}" data-theme-id="${theme.id}" style="${style}" title="${escapeHtml(theme.name)}" aria-pressed="${theme.id === current}">
      <span class="theme-card-head">
        <span class="theme-name">${escapeHtml(theme.name)}</span>
        <span class="theme-check">✓</span>
      </span>
      <span class="theme-strip">${strip}</span>
    </button>`;
  }).join('');
  renderThemeSample(current);
}

function toggleTheme() { cycleTheme(); }

// ---- Всплывающая подсказка ------------------------------------------------
let toastTimer = null;
function showToast(text) {
  const toast = $('#toast');
  if (!toast) return;
  $('#toast-text').textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

$('#toast-close')?.addEventListener('click', () => { $('#toast').hidden = true; });
$('#normalize-toggle')?.addEventListener('click', () => {
  state.normalize = !state.normalize;
  localStorage.setItem('normalizeLoudness', state.normalize ? '1' : '0');
  updateNormalizeButton();
  if (state.current) applyGain(state.current);
});
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); $('#search-input').focus(); }
  if ((event.ctrlKey || event.metaKey) && event.key === 'ArrowRight') { event.preventDefault(); nextTrack(1); }
  if ((event.ctrlKey || event.metaKey) && event.key === 'ArrowLeft') { event.preventDefault(); nextTrack(-1); }
  if (event.code === 'Space' && event.target.tagName !== 'INPUT') { event.preventDefault(); $('#toggle-play').click(); }
});
audio.addEventListener('play', () => { $('#toggle-play').textContent = '❚❚'; markPlayingRow(); });
audio.addEventListener('pause', () => { $('#toggle-play').textContent = '▶'; markPlayingRow(); });
audio.addEventListener('ended', () => {
  // Повтор одного трека: тот же файл с начала, список не трогаем.
  if (state.repeat === 'one' && state.current) {
    audio.currentTime = 0;
    applyGain(state.current, true);
    audio.play().catch(() => {});
    logPlay(state.current);
    flushListenStore();
    return;
  }
  flushListenStore();
  nextTrack(1, { auto: true });
});
let lastPlayPos = null;
audio.addEventListener('loadedmetadata', () => {
  $('#total-time').textContent = formatTime(audio.duration);
  $('#progress').value = 0;
  lastPlayPos = null;
  // Длительность запоминаем для оценки минут в «Итогах года».
  const key = state.current?.key;
  if (key && key !== '\u0000' && Number.isFinite(audio.duration) && audio.duration > 1) {
    listenStore.durations[key] = Math.round(audio.duration * 10) / 10;
    listenDirty = true;
    flushListenStore();
  }
});
audio.addEventListener('timeupdate', () => {
  $('#current-time').textContent = formatTime(audio.currentTime);
  const percent = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
  $('#progress').value = percent;
  // Тонкая полоска видна и в маленьком режиме — по ней понятно, сколько осталось.
  const miniBar = $('#mini-progress-bar');
  if (miniBar) miniBar.style.width = `${percent}%`;
  // Учёт времени: обычный шаг timeupdate меньше секунды, а перемотка даёт
  // большой скачок — в статистику она не попадает.
  if (!audio.paused && !audio.seeking && Number.isFinite(audio.currentTime)) {
    if (lastPlayPos !== null) {
      const delta = audio.currentTime - lastPlayPos;
      if (delta > 0 && delta <= 2) addListenSeconds(delta);
    }
    lastPlayPos = audio.currentTime;
  } else {
    lastPlayPos = null;
  }
});
audio.addEventListener('seeking', () => { lastPlayPos = null; });
audio.addEventListener('playing', () => { lastPlayPos = audio.currentTime; });
audio.addEventListener('pause', () => { lastPlayPos = null; flushListenStore(); });
window.addEventListener('beforeunload', flushListenStore);
$('#progress').addEventListener('input', (event) => { if (audio.duration) audio.currentTime = (Number(event.target.value) / 100) * audio.duration; });
$('#volume').addEventListener('input', (event) => {
  audio.volume = Number(event.target.value);
  localStorage.setItem('volume', event.target.value);
});
$('#volume').value = localStorage.getItem('volume') || '0.8';
audio.volume = Number($('#volume').value);
applyTheme(state.theme, { persist: false });
$('#theme-grid')?.addEventListener('click', (event) => {
  const swatch = event.target.closest('[data-theme-id]');
  if (swatch) applyTheme(swatch.dataset.themeId);
});
// Наведение и фокус показывают тему в панели «Элементы», не применяя её.
$('#theme-grid')?.addEventListener('pointerover', (event) => {
  const card = event.target.closest('[data-theme-id]');
  if (card) renderThemeSample(card.dataset.themeId);
});
$('#theme-grid')?.addEventListener('focusin', (event) => {
  const card = event.target.closest('[data-theme-id]');
  if (card) renderThemeSample(card.dataset.themeId);
});
$('#theme-grid')?.addEventListener('pointerleave', () => renderThemeSample(state.theme));
// Если выбрана «Как в системе», смена светлой/тёмной схемы Windows сразу
// перекрашивает плеер.
window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
  if (state.theme === 'system') applyTheme('system', { persist: false });
});

// ---- Своя тема ------------------------------------------------------------
function customFormValues() {
  return {
    name: $('#custom-theme-name')?.value || '',
    bg: $('#custom-theme-bg')?.value || '#12151c',
    panel: $('#custom-theme-panel')?.value || '#1a1f2b',
    accent: $('#custom-theme-accent')?.value || '#5b8cff',
    text: $('#custom-theme-text')?.value || '#f3f6fc',
  };
}

function updateCustomSample() {
  const sample = $('#custom-theme-sample');
  if (!sample) return;
  const theme = customThemeFromColors(customFormValues());
  sample.setAttribute('style', themeSampleVars(theme));
}

function openCustomThemeModal() {
  const modal = $('#custom-theme-modal');
  if (!modal) return;
  const saved = readCustomTheme();
  const colors = saved ? saved.colors : { bg: '#12151c', panel: '#1a1f2b', accent: '#5b8cff', text: '#f3f6fc' };
  $('#custom-theme-name').value = saved ? saved.name : '';
  $('#custom-theme-bg').value = colors.bg;
  $('#custom-theme-panel').value = colors.panel;
  $('#custom-theme-accent').value = colors.accent;
  $('#custom-theme-text').value = colors.text;
  $('#custom-theme-delete').hidden = !saved;
  $('#custom-theme-status').textContent = '';
  updateCustomSample();
  modal.hidden = false;
  $('#custom-theme-name').focus();
}

function closeCustomThemeModal() {
  const modal = $('#custom-theme-modal');
  if (modal) modal.hidden = true;
}

$('#custom-theme-open')?.addEventListener('click', openCustomThemeModal);
$('#custom-theme-close')?.addEventListener('click', closeCustomThemeModal);
$('#custom-theme-cancel')?.addEventListener('click', closeCustomThemeModal);
$('#custom-theme-modal')?.addEventListener('click', (event) => {
  if (event.target.id === 'custom-theme-modal') closeCustomThemeModal();
});
for (const id of ['#custom-theme-bg', '#custom-theme-panel', '#custom-theme-accent', '#custom-theme-text']) {
  $(id)?.addEventListener('input', updateCustomSample);
}
$('#custom-theme-save')?.addEventListener('click', () => {
  const values = customFormValues();
  // Проверка читаемости: текст на фоне должен быть различим, иначе тема
  // превратится в нечитаемое пятно.
  const contrast = contrastRatio(values.text, values.bg);
  if (contrast < 3) {
    $('#custom-theme-status').textContent = 'Текст почти сливается с фоном — выберите цвет текста контрастнее.';
    return;
  }
  const theme = customThemeFromColors(values);
  localStorage.setItem('customTheme', JSON.stringify({ name: theme.name, bg: values.bg, panel: values.panel, accent: values.accent, text: values.text }));
  closeCustomThemeModal();
  applyTheme('custom');
  showToast(`Тема «${theme.name}» сохранена и применена`);
});
$('#custom-theme-delete')?.addEventListener('click', () => {
  localStorage.removeItem('customTheme');
  closeCustomThemeModal();
  if (state.theme === 'custom') applyTheme('dark');
  else renderThemeGrid();
  showToast('Своя тема удалена');
});

function contrastRatio(a, b) {
  const [l1, l2] = [luminanceOf(a), luminanceOf(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

// Пробел в поле названия не должен запускать воспроизведение.
$('#custom-theme-name')?.addEventListener('keydown', (event) => event.stopPropagation());
$('#custom-theme-modal')?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeCustomThemeModal();
});
setShuffle(state.shuffle, { silent: true });
renderRepeatButton();
ensureKnownDurations();

let updateState = { state: 'idle', version: null, percent: 0, hasToken: false };

function setUpdateUI(patch = {}) {
  updateState = { ...updateState, ...patch };
  const s = updateState;
  const ver = $('#app-version');
  const label = $('#update-state');
  const badge = $('#update-badge');
  const action = $('#update-action');
  const check = $('#update-check');
  const prog = $('#update-progress');
  const bar = $('#update-progress-bar');
  if (ver) ver.textContent = `v${s.installed || state.appVersion || '…'}`;
  if (badge) {
    // Значок только сообщает, что токен сохранён. Он больше не обязателен:
    // релизы публичные, обновления проверяются и без токена.
    badge.hidden = !s.hasToken;
    badge.textContent = '•';
    badge.title = 'Токен GitHub сохранён (не обязателен)';
    badge.classList.toggle('on', Boolean(s.hasToken));
  }
  const map = {
    idle: 'Обновления: не проверялись',
    checking: 'Проверяю обновления…',
    available: `Доступна v${s.version}`,
    none: 'Установлена актуальная версия',
    downloading: `Скачивание… ${s.percent || 0}%`,
    downloaded: `v${s.version} готова к установке`,
    dev: 'Dev-режим: автообновление в .exe',
    'need-token': 'Не удалось проверить обновления',
    error: s.authProblem
      ? 'GitHub не отдал релизы — проверьте сеть'
      : `Ошибка: ${s.message || 'не удалось проверить'}`,
  };
  if (label) label.textContent = map[s.state] || s.state;
  if (prog) prog.hidden = s.state !== 'downloading';
  if (bar) bar.style.width = `${s.percent || 0}%`;
  if (check) check.disabled = s.state === 'checking' || s.state === 'downloading';
  if (action) {
    action.hidden = !['available', 'downloaded', 'error', 'need-token'].includes(s.state);
    action.textContent = s.state === 'downloaded' ? 'Установить' : 'Скачать';
    action.disabled = false;
  }
}

function openUpdateModal() {
  const modal = $('#update-modal');
  if (!modal) return;
  modal.hidden = false;
  const status = $('#update-modal-status');
  status.className = 'modal-status';
  status.textContent = updateState.hasToken
    ? `Токен сохранён: ${updateState.tokenHint}. Вставьте новый, чтобы заменить.`
    : 'Без токена приложение не сможет проверить обновления, но музыка работает как обычно.';
  const input = $('#update-token-input');
  input.value = '';
  setTimeout(() => input.focus(), 30);
}

function closeUpdateModal() {
  const modal = $('#update-modal');
  if (modal) modal.hidden = true;
}

async function saveUpdateToken() {
  const input = $('#update-token-input');
  const status = $('#update-modal-status');
  const button = $('#update-token-save');
  const value = String(input.value || '').trim();
  if (!value) {
    status.className = 'modal-status error';
    status.textContent = 'Вставьте токен — пустое поле ничего не сохранит.';
    return;
  }
  button.disabled = true;
  status.className = 'modal-status';
  status.textContent = 'Проверяю доступ к репозиторию…';
  try {
    const result = await window.musicAPI.updateTokenSet(value);
    if (result?.state === 'ok') {
      setUpdateUI({ hasToken: true, tokenHint: result.hint, state: 'idle' });
      status.className = 'modal-status ok';
      status.textContent = `Токен работает. Последний релиз: ${result.tag || 'найден'}. Теперь можно проверять обновления.`;
      input.value = '';
      setTimeout(closeUpdateModal, 1400);
    } else {
      status.className = 'modal-status error';
      status.textContent = result?.message || 'Токен не принят.';
    }
  } catch (error) {
    status.className = 'modal-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function initUpdates() {
  if (!window.musicAPI.getVersion) return;
  try {
    state.appVersion = await window.musicAPI.getVersion();
    let updates = { hasToken: false, tokenHint: '' };
    try {
      const settings = await window.musicAPI.getSettings();
      if (settings?.updates) updates = settings.updates;
    } catch { /* настройки недоступны — работаем без токена */ }
    setUpdateUI({ state: 'idle', installed: state.appVersion, ...updates });
    window.musicAPI.onUpdateStatus?.((p) => setUpdateUI(p));
    $('#update-check')?.addEventListener('click', async () => {
      setUpdateUI({ state: 'checking' });
      const r = await window.musicAPI.checkForUpdates();
      if (r?.state === 'dev') setUpdateUI({ state: 'dev' });
      else if (r?.state === 'need-token') setUpdateUI({ state: 'need-token', hasToken: false });
      else if (r?.state === 'error') setUpdateUI({ state: 'error', message: r.message, authProblem: r.authProblem });
    });
    $('#update-settings')?.addEventListener('click', openUpdateModal);
    $('#update-modal-close')?.addEventListener('click', closeUpdateModal);
    $('#update-modal-cancel')?.addEventListener('click', closeUpdateModal);
    $('#update-open-token')?.addEventListener('click', () => window.musicAPI.openUpdateToken?.());
    $('#update-open-releases')?.addEventListener('click', () => window.musicAPI.openReleases?.());
    $('#update-token-save')?.addEventListener('click', saveUpdateToken);
    $('#update-token-clear')?.addEventListener('click', async () => {
      await window.musicAPI.updateTokenClear();
      setUpdateUI({ hasToken: false, tokenHint: '', state: 'idle' });
      closeUpdateModal();
    });
    $('#update-modal')?.addEventListener('click', (event) => {
      if (event.target.id === 'update-modal') closeUpdateModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('#update-modal')?.hidden) closeUpdateModal();
    });
    $('#update-action')?.addEventListener('click', async () => {
      if (updateState.state === 'need-token' || updateState.authProblem) {
        // Токен больше не требуется: показываем страницу релизов вместо
        // тупика с вводом токена.
        window.musicAPI.openReleases?.();
      } else if (updateState.state === 'available') {
        setUpdateUI({ state: 'downloading', percent: 0 });
        const r = await window.musicAPI.downloadUpdate();
        if (r?.state === 'error') setUpdateUI({ state: 'error', message: r.message });
      } else if (updateState.state === 'downloaded') {
        await window.musicAPI.installUpdate();
      }
    });
  } catch (e) {
    setUpdateUI({ state: 'error', message: e.message });
  }
}

async function initLoudness() {
  try {
    state.loudness = await window.musicAPI.getLoudness();
  } catch {
    state.loudness = {};
  }
  updateNormalizeButton();
}

// ---- Синхронизация VK ------------------------------------------------------

function formatSyncMoment(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const time = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return `сегодня в ${time}`;
  return `${date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}, ${time}`;
}

function setVkUI(patch = {}) {
  Object.assign(state.vk, patch);
  const label = $('#vk-state');
  const meta = $('#vk-meta');
  const connect = $('#vk-connect');
  const sync = $('#vk-sync');
  const progress = $('#vk-progress');
  const bar = $('#vk-progress-bar');
  const cancel = $('#vk-sync-cancel');
  const pick = $('#vk-pick-playlists');
  if (!label) return;

  if (!state.vk.hasToken || state.vk.blocked) {
    // Два разных «не работает»: входа нет вовсе, или вход есть, но ВК закрыл
    // музыку аккаунту. Второе лечится на сайте ВК, поэтому кнопка ведёт туда,
    // а не в форму входа — иначе пользователь бесконечно входит заново.
    if (state.vk.blocked) {
      label.textContent = 'Доступ закрыт';
      meta.textContent = 'ВК заблокировал доступ к музыке этого аккаунта. Восстановите доступ на сайте ВК, вход сохранится.';
      connect.title = 'Открыть восстановление доступа';
      connect.disabled = state.vk.syncing;
      sync.textContent = 'Восстановить доступ';
      sync.classList.remove('primary-button');
      sync.classList.add('secondary-button');
      sync.disabled = state.vk.syncing || !state.vk.restoreUrl;
    } else {
      label.textContent = 'Не подключён';
      meta.textContent = 'Добавляйте треки в «Мою музыку» ВК — плеер подхватит их сам. Подборки обновляются кнопкой «Синхронизировать».';
      connect.title = 'Войти в ВК';
      connect.disabled = state.vk.syncing;
      sync.textContent = 'Подключить ВК';
      sync.classList.remove('secondary-button');
      sync.classList.add('primary-button');
      sync.disabled = state.vk.syncing;
    }
  } else {
    // Вход через официальное Android-приложение — главный путь; сессия сайта
    // в подписи только как запасной вариант.
    label.textContent = state.vk.syncing
      ? 'Синхронизация…'
      : (state.vk.hasAndroid ? 'Подключён · приложение ВК' : 'Подключён');
    // Шестерёнка открывает окно ВК с данными аккаунта и кнопкой «Выйти из ВК»:
    // случайный клик не должен молча выкидывать из аккаунта.
    connect.title = 'Аккаунт ВК';
    connect.disabled = state.vk.syncing;
    sync.textContent = 'Синхронизировать';
    sync.disabled = state.vk.syncing;
    if (state.vk.status) {
      meta.textContent = state.vk.status;
    } else if (state.vk.lastSync?.error) {
      meta.textContent = state.vk.lastSync.error;
    } else if (state.vk.lastSync) {
      const { downloaded = 0, covers = 0, removed = 0, missing, at } = state.vk.lastSync;
      const parts = [];
      if (downloaded) parts.push(`скачано ${downloaded}`);
      if (covers) parts.push(`обложек ${covers}`);
      if (removed) parts.push(`убрано из ВК ${removed} (в «Восстановленные»)`);
      // missing — сколько записей ВК после сверки не нашлось на диске.
      if (missing) parts.push(`нет на диске ${missing}`);
      meta.textContent = parts.length
        ? `Последняя синхронизация: ${parts.join(', ')}`
        : `Всё на месте · ${formatSyncMoment(at)}`;
    } else {
      meta.textContent = 'Сессия ВК активна, синхронизация ещё не запускалась.';
    }
  }
  if (progress) progress.hidden = !state.vk.syncing;
  if (bar) bar.style.width = `${state.vk.percent || 0}%`;
  // Во время синхронизации главная кнопка превращается в «Остановить».
  if (cancel) {
    cancel.hidden = !state.vk.syncing;
    cancel.disabled = Boolean(state.vk.cancelling);
    cancel.textContent = state.vk.cancelling ? 'Останавливаю…' : 'Остановить синхронизацию';
  }
  if (pick) {
    pick.hidden = !state.vk.hasToken || state.vk.blocked || state.vk.syncing;
  }
}

function openVkModal() {
  const modal = $('#vk-modal');
  if (!modal) return;
  modal.hidden = false;
  const title = $('#vk-modal-title');
  if (title) title.textContent = state.vk.hasToken ? 'ВКонтакте' : 'Подключить «Мою музыку»';
  // Аккаунт, в который уже вошли: показываем его отдельной строкой, а выход
  // прячем за кнопкой с подтверждением — так из ВК не выкинет случайно.
  const accountRow = $('#vk-account-row');
  const accountState = $('#vk-account-state');
  if (accountRow) accountRow.hidden = !state.vk.hasToken;
  if (accountState) {
    accountState.textContent = state.vk.hasAndroid
      ? 'Вход как в официальном приложении ВК. Сессия сохраняется после обновлений.'
      : 'Вход через сайт ВК. Сессия сохраняется после обновлений.';
  }
  const status = $('#vk-modal-status');
  status.className = 'modal-status';
  status.textContent = state.vk.hasToken
    ? 'Вход в ВК выполнен на этом компьютере. Можно войти заново другим способом или отключить сессию.'
    : 'Вход идёт напрямую в ВК по HTTPS — так входит официальное приложение ВК, и ВК не замораживает за это музыку.';
  const input = $('#vk-token-input');
  if (input) input.value = '';
  resetVkAndroidForm();
  const password = $('#vk-android-password');
  if (password) password.value = '';
  const login = $('#vk-android-login');
  if (login && state.vk.hasAndroid && state.vk.androidHint) login.placeholder = `Входили как ${state.vk.androidHint}`;
}

function closeVkModal() {
  const modal = $('#vk-modal');
  if (modal) modal.hidden = true;
}

async function startVkLogin() {
  const status = $('#vk-modal-status');
  const button = $('#vk-login-start');
  if (!status || !button) return;
  button.disabled = true;
  status.className = 'modal-status';
  status.textContent = 'Открываю окно ВКонтакте… Войдите в свой аккаунт.';
  try {
    const result = await window.musicAPI.vkLogin();
    if (result?.state === 'ok') {
      status.className = 'modal-status ok';
      status.textContent = `Готово: ВК отдаёт ${result.total} записей. Плеер теперь сам обновляет доступ.`;
      setVkUI({
        hasToken: true,
        hasSession: true,
        tokenHint: 'сессия ВК',
        status: `В ВК ${result.total} записей`,
      });
      setTimeout(() => {
        closeVkModal();
        // Сразу показываем список подборок: человек сам решает, что качать.
        openVkPlaylistPicker();
      }, 900);
    } else if (result?.state === 'blocked') {
      // Вход прошёл, но ВК закрыл музыку: показываем это прямо в окне и
      // переводим карточку в состояние «доступ закрыт».
      status.className = 'modal-status error';
      status.textContent = result.message || 'ВК закрыл доступ к музыке этого аккаунта.';
      setVkUI({ hasToken: true, blocked: true, restoreUrl: result.restoreUrl || null, syncing: false });
      setTimeout(() => closeVkModal(), 1600);
    } else if (result?.state === 'cancelled') {
      status.className = 'modal-status';
      status.textContent = 'Вход отменён — сессия ВК не изменилась.';
    } else {
      status.className = 'modal-status error';
      status.textContent = result?.message || 'Не удалось войти в ВК.';
    }
  } catch (error) {
    status.className = 'modal-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function logoutVk() {
  // Выход — только осознанно: сначала спрашиваем, потом забываем вход.
  if (state.vk.hasToken) {
    const ok = await confirmDialog({
      title: 'Выйти из ВК?',
      text: 'Плеер забудет вход в ВК. Микс и синхронизация перестанут работать, пока не войдёте снова.',
      confirm: 'Выйти из ВК',
      cancel: 'Остаться',
    });
    if (!ok) return;
  }
  await window.musicAPI.vkLogout?.();
  setVkUI({
    hasToken: false,
    hasSession: false,
    hasAndroid: false,
    androidHint: '',
    blocked: false,
    restoreUrl: null,
    tokenHint: '',
    lastSync: null,
    status: '',
  });
  // Микс без входа в ВК недоступен: забываем и треки, и ошибки прошлого входа.
  resetMixState();
  closeVkModal();
  if (state.view === 'mix') render();
}

// ---- Вход как в официальном Android-приложении ВК ---------------------------
// Логин+пароль уходят прямо в ВК. Если он попросит код 2FA или капчу —
// показываем поле и отправляем ещё раз с тем же логином/паролем (они лежат
// в памяти формы до конца входа).

const vkAndroidForm = { code: false, captchaSid: '', sms: false };

function resetVkAndroidForm() {
  vkAndroidForm.code = false;
  vkAndroidForm.captchaSid = '';
  vkAndroidForm.sms = false;
  const codeRow = $('#vk-android-code-row');
  const capRow = $('#vk-android-captcha-row');
  if (codeRow) codeRow.hidden = true;
  if (capRow) capRow.hidden = true;
  const code = $('#vk-android-code');
  const captcha = $('#vk-android-captcha');
  if (code) code.value = '';
  if (captcha) captcha.value = '';
}

function showVkAndroidCaptcha(sid, imageUrl) {
  vkAndroidForm.captchaSid = sid || '';
  const row = $('#vk-android-captcha-row');
  const img = $('#vk-android-captcha-img');
  if (imageUrl && img) img.src = imageUrl;
  if (row) row.hidden = false;
  // ВК может не прислать картинку (только sid) — тогда запрашиваем её сами.
  if (!imageUrl) refreshVkAndroidCaptcha();
}

async function refreshVkAndroidCaptcha() {
  if (!window.musicAPI.vkAndroidCaptcha) return;
  try {
    const result = await window.musicAPI.vkAndroidCaptcha(vkAndroidForm.captchaSid);
    if (result?.sid) vkAndroidForm.captchaSid = result.sid;
    if (result?.img) $('#vk-android-captcha-img').src = result.img;
  } catch { /* картинка не обязательна */ }
}

async function submitVkAndroidLogin({ sms = false } = {}) {
  const status = $('#vk-modal-status');
  const button = $('#vk-android-login-start');
  const login = $('#vk-android-login');
  const password = $('#vk-android-password');
  const codeInput = $('#vk-android-code');
  const captchaInput = $('#vk-android-captcha');
  if (!status || !button) return;
  if (!login.value.trim() || !password.value) {
    status.className = 'modal-status error';
    status.textContent = 'Введите телефон или email и пароль ВК.';
    (login.value.trim() ? password : login).focus();
    return;
  }
  if (vkAndroidForm.code && !sms && !codeInput.value.trim() && !vkAndroidForm.captchaSid) {
    status.className = 'modal-status error';
    status.textContent = 'Введите код подтверждения из SMS или приложения.';
    codeInput.focus();
    return;
  }
  if (vkAndroidForm.captchaSid && !captchaInput.value.trim()) {
    status.className = 'modal-status error';
    status.textContent = 'Введите код с картинки.';
    captchaInput.focus();
    return;
  }
  button.disabled = true;
  status.className = 'modal-status';
  status.textContent = sms ? 'Прошу ВК прислать код по SMS…' : 'Вхожу в ВК…';
  try {
    const payload = {
      login: login.value,
      password: password.value,
      code: codeInput.value.trim() || undefined,
      captchaSid: vkAndroidForm.captchaSid || undefined,
      captchaKey: captchaInput.value.trim() || undefined,
      forceSms: sms || undefined,
    };
    const result = await window.musicAPI.vkAndroidLogin?.(payload);
    if (result?.state === 'ok') {
      resetVkAndroidForm();
      password.value = '';
      status.className = 'modal-status ok';
      status.textContent = `Готово: ВК отдаёт ${result.total ?? 0} записей. Вход как в официальном приложении — заморозки быть не должно.`;
      setVkUI({
        hasToken: true,
        hasAndroid: true,
        androidHint: result.loginHint || '',
        hasSession: false,
        blocked: false,
        tokenHint: `приложение ВК${result.loginHint ? ` · ${result.loginHint}` : ''}`,
        status: `В ВК ${result.total ?? 0} записей`,
      });
      // Вход появился — Микс можно собирать. Если раздел уже открыт, просим
      // первую порцию сразу, не дожидаясь повторного клика по меню.
      resetMixState();
      if (state.view === 'mix') openMix();
      setTimeout(() => {
        closeVkModal();
        openVkPlaylistPicker();
      }, 900);
      return;
    }
    if (result?.state === 'blocked') {
      status.className = 'modal-status error';
      status.textContent = result.message || 'ВК закрыл доступ к музыке этого аккаунта.';
      setVkUI({ hasToken: true, hasAndroid: true, blocked: true, restoreUrl: result.restoreUrl || null, syncing: false });
      setTimeout(() => closeVkModal(), 1600);
      return;
    }
    if (result?.state === '2fa') {
      vkAndroidForm.code = true;
      const row = $('#vk-android-code-row');
      if (row) row.hidden = false;
      const label = $('#vk-android-code-label');
      if (label) {
        const smsHint = result.validationType === 'sms' || result.validationType === '2fa_sms';
        label.textContent = smsHint
          ? `Код из SMS${result.phoneMask ? ` (${result.phoneMask})` : ''}`
          : (result.phoneMask ? `Код из приложения-аутентификатора или SMS (${result.phoneMask})` : 'Код подтверждения');
      }
      status.className = 'modal-status';
      status.textContent = result.message || 'ВК просит подтвердить вход: введите код.';
      codeInput?.focus();
      return;
    }
    if (result?.state === 'captcha') {
      showVkAndroidCaptcha(result.captchaSid, result.captchaImg);
      status.className = 'modal-status';
      status.textContent = result.message || 'ВК просит ввести код с картинки.';
      captchaInput?.focus();
      return;
    }
    status.className = 'modal-status error';
    status.textContent = result?.message || 'Не удалось войти в ВК.';
  } catch (error) {
    status.className = 'modal-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function saveVkToken() {
  const input = $('#vk-token-input');
  const status = $('#vk-modal-status');
  const button = $('#vk-token-save');
  const value = String(input.value || '').trim();
  if (!value) {
    status.className = 'modal-status error';
    status.textContent = 'Вставьте токен — пустое поле ничего не сохранит.';
    return;
  }
  button.disabled = true;
  status.className = 'modal-status';
  status.textContent = 'Проверяю токен в ВК…';
  try {
    const result = await window.musicAPI.vkSetToken(value);
    if (result?.state === 'ok') {
      setVkUI({
        hasToken: true,
        tokenHint: result.tokenHint,
        status: `В ВК ${result.total} записей · уже есть ${result.present} · к скачиванию ${result.missing}`,
      });
      status.className = 'modal-status ok';
      status.textContent = `Токен работает. Записей в ВК: ${result.total}, из них уже есть локально: ${result.present}, новых: ${result.missing}.`;
      input.value = '';
      setTimeout(closeVkModal, 1200);
    } else {
      status.className = 'modal-status error';
      status.textContent = result?.message || 'Токен не принят.';
    }
  } catch (error) {
    status.className = 'modal-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

// Итог синхронизации словами. Один и тот же текст нужен и кнопке (когда она
// сама ждёт результат), и автозапуску при старте, где ответа кнопки нет.
function vkSummaryStatus(s = {}) {
  const parts = [];
  if (s.downloaded) parts.push(`скачано ${s.downloaded}`);
  if (s.covers) parts.push(`обложек ${s.covers}`);
  // Файлы, где под именем трека лежала другая запись: их починили без
  // перекачки — настоящая запись встала на своё имя.
  if (s.swapped) parts.push(`исправлено файлов ${s.swapped}`);
  // Это не удаление: файлы убраны из ВК и лежат в «Восстановленные/Убрано из ВК».
  if (s.removed) parts.push(`убрано из ВК ${s.removed} (в «Восстановленные»)`);
  if (s.failed?.length) parts.push(`ошибок ${s.failed.length}`);
  // Сверка с диском: показываем только то, что ВК отдаёт со ссылкой, но чего
  // на диске нет. Иначе «без ссылки 186» пугает, хотя 182 из них уже скачаны.
  const missingFiles = Array.isArray(s.unverified)
    ? s.unverified.filter((item) => item.reason !== 'no-url')
    : [];
  if (missingFiles.length) parts.push(`нет на диске ${missingFiles.length}`);
  // Записи без ссылки скачать нельзя никогда (ВК их не отдаёт). Если всё
  // остальное на месте, не выносим это число в итог: иначе каждый запуск
  // встречает одним и тем же «без ссылки 19» без единой возможности что-то сделать.
  if (s.noUrl && (s.downloaded || missingFiles.length)) parts.push(`без ссылки ${s.noUrl}`);
  return {
    status: parts.length ? `Готово: ${parts.join(', ')}` : 'Всё на месте — новых треков нет',
    lastSync: {
      at: s.lastSyncAt,
      downloaded: s.downloaded,
      covers: s.covers,
      removed: s.removed,
      swapped: s.swapped || 0,
      // Только реальные пропажи: записи без ссылки ВК отдать не может.
      missing: missingFiles.length || null,
    },
  };
}

async function startVkSync(options = {}) {
  // Заблокированный аккаунт: единственное полезное действие — восстановление
  // на сайте ВК. Повторные входы и синхронизации ничего не изменят.
  if (state.vk.blocked) { restoreVkAccess(); return; }
  // Кнопка одна на два состояния: без токена она открывает подключение.
  if (!state.vk.hasToken) { openVkModal(); return; }
  if (state.vk.syncing) return;
  setVkUI({ syncing: true, cancelling: false, percent: 0, status: 'Читаю список «Моей музыки» ВК…' });
  const result = await window.musicAPI.vkSync(options);
  if (result?.state === 'blocked') {
    setVkUI({
      syncing: false,
      cancelling: false,
      blocked: true,
      restoreUrl: result.restoreUrl || null,
      status: '',
    });
    return;
  }
  if (result?.state === 'no-token') {
    setVkUI({ hasToken: false, syncing: false, cancelling: false, status: '' });
    return;
  }
  // Папка ещё не выбрана: это первое, что нужно сделать, иначе качать некуда.
  if (result?.state === 'no-folder') {
    setVkUI({ syncing: false, cancelling: false, status: result.message || 'Сначала выберите папку с музыкой.' });
    return;
  }
  if (result?.state === 'cancelled') {
    const s = result.summary || {};
    const done = vkSummaryStatus(s);
    setVkUI({
      syncing: false,
      cancelling: false,
      percent: 0,
      status: `Синхронизация остановлена. ${done.status}`,
      lastSync: done.lastSync,
    });
    if (s.downloaded || s.removed) await loadLibrary();
    return;
  }
  if (result?.state === 'error') {
    setVkUI({ syncing: false, cancelling: false, status: `Ошибка: ${result.message}` });
    return;
  }
  const s = result.summary || {};
  const done = vkSummaryStatus(s);
  setVkUI({ syncing: false, cancelling: false, percent: 100, status: done.status, lastSync: done.lastSync });
  // Если что-то появилось на диске — перечитываем библиотеку.
  if (s.downloaded || s.removed) await loadLibrary();
}

// Выбор подборок перед синхронизацией: «Моя музыка» качается всегда, чужие и
// свои подборки можно снять галочкой — тогда они останутся как есть.
let vkPlaylistChoices = [];

function vkPlaylistRowHtml(item, index) {
  const cover = item.cover
    ? `<img class="vk-playlist-cover" src="${escapeHtml(item.cover)}" alt="" loading="lazy">`
    : '<span class="vk-playlist-cover">♫</span>';
  const owner = item.owner?.name || 'Автор подборки';
  const meta = `${item.mine ? 'Моя подборка' : owner} · ${item.count} ${pluralTracks(item.count)}`;
  return `<label class="vk-playlist-row" for="vk-pl-${index}">
    <input type="checkbox" id="vk-pl-${index}" data-vk-playlist="${escapeHtml(item.key)}"${item.enabled ? ' checked' : ''}>
    ${cover}
    <span class="vk-playlist-text"><b>${escapeHtml(item.title)}</b><i>${escapeHtml(meta)}</i></span>
  </label>`;
}

function updateVkPlaylistSummary() {
  const boxes = [...document.querySelectorAll('#vk-playlist-list input[data-vk-playlist]')];
  const chosen = boxes.filter((box) => box.checked).length;
  const summary = $('#vk-playlists-summary');
  if (summary) {
    summary.textContent = boxes.length
      ? `Выбрано: ${chosen} из ${boxes.length} + «Моя музыка»`
      : 'Только «Моя музыка»';
  }
  return boxes;
}

function closeVkPlaylistPicker() {
  const modal = $('#vk-playlists-modal');
  if (modal) modal.hidden = true;
}

async function openVkPlaylistPicker() {
  if (state.vk.syncing) return;
  if (state.vk.blocked) { restoreVkAccess(); return; }
  if (!state.vk.hasToken) { openVkModal(); return; }
  const modal = $('#vk-playlists-modal');
  const list = $('#vk-playlist-list');
  const status = $('#vk-playlists-status');
  const start = $('#vk-playlists-start');
  if (!modal || !list) return;
  vkPlaylistChoices = [];
  list.innerHTML = '<div class="vk-playlist-empty">Загружаю подборки…</div>';
  status.textContent = '';
  status.className = 'modal-status';
  start.disabled = true;
  $('#vk-playlists-summary').textContent = '';
  modal.hidden = false;
  const result = await window.musicAPI.vkPlaylists?.();
  if (modal.hidden) return;
  if (result?.state !== 'ok') {
    const message = result?.state === 'no-folder'
      ? (result.message || 'Сначала выберите папку с музыкой.')
      : result?.message || 'Не удалось получить подборки из ВК. Можно скачать только «Мою музыку».';
    list.innerHTML = `<div class="vk-playlist-empty">${escapeHtml(message)}</div>`;
    // Подборки не загрузились (сеть/ВК) — «Мою музыку» всё равно можно качать.
    start.disabled = result?.state === 'no-token' || result?.state === 'no-folder';
    return;
  }
  vkPlaylistChoices = Array.isArray(result.playlists) ? result.playlists : [];
  if (!vkPlaylistChoices.length) {
    list.innerHTML = '<div class="vk-playlist-empty">Подборок в ВК нет — скачается только «Моя музыка».</div>';
  } else {
    list.innerHTML = vkPlaylistChoices.map(vkPlaylistRowHtml).join('');
  }
  updateVkPlaylistSummary();
  start.disabled = false;
}

function startVkSyncFromPicker() {
  const boxes = [...document.querySelectorAll('#vk-playlist-list input[data-vk-playlist]')];
  const excludePlaylists = boxes.filter((box) => !box.checked).map((box) => box.dataset.vkPlaylist);
  closeVkPlaylistPicker();
  startVkSync({ excludePlaylists });
}

// Восстановление доступа: открываем форму ВК в системном браузере. Вход при
// этом остаётся в сессии плеера, поэтому после разблокировки ничего заново
// вводить не нужно.
function restoreVkAccess() {
  const url = state.vk.restoreUrl || 'https://vk.ru/restore';
  if (window.musicAPI.vkRestoreAccess) window.musicAPI.vkRestoreAccess(url);
  else window.open(url, '_blank');
}

// Возврат в плеер после разблокировки: перепроверяем доступ один раз. Без этого
// человек разблокирует аккаунт, вернётся, а карточка продолжит говорить
// «Доступ закрыт» до перезапуска.
let vkRecheckAt = 0;
async function recheckVkAccess() {
  if (!state.vk.blocked || !window.musicAPI.vkRecheck) return;
  if (Date.now() - vkRecheckAt < 30_000) return;
  vkRecheckAt = Date.now();
  const result = await window.musicAPI.vkRecheck().catch(() => null);
  if (result?.state === 'ok') {
    setVkUI({
      hasToken: true,
      blocked: false,
      restoreUrl: null,
      status: `В ВК ${result.total} записей — доступ восстановлен`,
    });
  } else if (result?.state === 'blocked') {
    setVkUI({ blocked: true, restoreUrl: result.restoreUrl || state.vk.restoreUrl });
  }
}

function bindVkEvents() {
  window.addEventListener('focus', recheckVkAccess);
  // Шестерёнка: заблокирован — восстановление доступа, иначе — окно ВК.
  // С активной сессией там строка аккаунта и отдельная кнопка «Выйти из ВК»
  // с подтверждением: клик по шестерёнке больше не выкидывает из ВК.
  $('#vk-connect')?.addEventListener('click', () => {
    if (state.vk.blocked) { restoreVkAccess(); return; }
    openVkModal();
  });
  $('#vk-account-logout')?.addEventListener('click', logoutVk);
  // Одна кнопка: без токена открывает подключение, с токеном — список подборок
  // и запуск синхронизации.
  $('#vk-sync')?.addEventListener('click', () => {
    if (state.vk.syncing) return;
    if (state.vk.blocked) { restoreVkAccess(); return; }
    if (!state.vk.hasToken) { openVkModal(); return; }
    openVkPlaylistPicker();
  });
  $('#vk-pick-playlists')?.addEventListener('click', openVkPlaylistPicker);
  $('#vk-sync-cancel')?.addEventListener('click', async () => {
    if (!state.vk.syncing || state.vk.cancelling) return;
    setVkUI({ cancelling: true, status: 'Останавливаю синхронизацию…' });
    await window.musicAPI.vkSyncCancel?.();
  });
  $('#vk-playlists-close')?.addEventListener('click', closeVkPlaylistPicker);
  $('#vk-playlists-cancel')?.addEventListener('click', closeVkPlaylistPicker);
  $('#vk-playlists-start')?.addEventListener('click', startVkSyncFromPicker);
  $('#vk-playlists-all')?.addEventListener('click', () => {
    document.querySelectorAll('#vk-playlist-list input[data-vk-playlist]').forEach((box) => { box.checked = true; });
    updateVkPlaylistSummary();
  });
  $('#vk-playlists-none')?.addEventListener('click', () => {
    document.querySelectorAll('#vk-playlist-list input[data-vk-playlist]').forEach((box) => { box.checked = false; });
    updateVkPlaylistSummary();
  });
  $('#vk-playlist-list')?.addEventListener('change', (event) => {
    if (event.target?.matches?.('input[data-vk-playlist]')) updateVkPlaylistSummary();
  });
  $('#vk-playlists-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'vk-playlists-modal') closeVkPlaylistPicker();
  });
  $('#vk-login-start')?.addEventListener('click', startVkLogin);
  // Вход как в официальном Android-приложении: Enter в любом поле отправляет
  // форму, а шаг с кодом/капчей можно повторить с тем же логином и паролем.
  $('#vk-android-login-start')?.addEventListener('click', () => submitVkAndroidLogin());
  for (const id of ['#vk-android-login', '#vk-android-password', '#vk-android-code', '#vk-android-captcha']) {
    $(id)?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); submitVkAndroidLogin(); }
    });
  }
  $('#vk-android-sms')?.addEventListener('click', async () => {
    vkAndroidForm.sms = true;
    await submitVkAndroidLogin({ sms: true });
    vkAndroidForm.sms = false;
  });
  $('#vk-android-captcha-refresh')?.addEventListener('click', refreshVkAndroidCaptcha);
  $('#vk-modal-close')?.addEventListener('click', closeVkModal);
  $('#vk-modal-cancel')?.addEventListener('click', closeVkModal);
  $('#vk-open-auth')?.addEventListener('click', () => window.musicAPI.vkOpenAuth?.());
  $('#vk-token-save')?.addEventListener('click', saveVkToken);
  $('#vk-token-clear')?.addEventListener('click', logoutVk);
  $('#vk-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'vk-modal') closeVkModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('#vk-modal')?.hidden) {
      closeVkModal();
      window.musicAPI.vkLoginCancel?.();
    }
    if (!$('#vk-playlists-modal')?.hidden) closeVkPlaylistPicker();
  });

  window.musicAPI.onVkLoginStatus?.((payload) => {
    if (!payload) return;
    const status = $('#vk-modal-status');
    if (payload.stage === 'probe-failed' && status) {
      // Код 5 здесь означает блокировку, а не неверный пароль: повторный вход
      // того же аккаунта получит тот же отказ. Говорим об этом прямо.
      status.className = 'modal-status error';
      status.textContent = 'ВК пустил в аккаунт, но закрыл доступ к музыке. Восстановите доступ на сайте ВК — вход сохранится.';
      setVkUI({ hasToken: true, blocked: true, syncing: false });
    }
  });

  window.musicAPI.onVkSyncStatus?.((payload) => {
    if (!payload) return;
    if (payload.type === 'start') {
      setVkUI({ syncing: true, percent: 0, status: 'Читаю список «Моей музыки» ВК…' });
    } else if (payload.type === 'plan') {
      setVkUI({
        syncing: true,
        percent: 0,
        status: payload.missing
          ? `Новых треков: ${payload.missing}. Скачиваю…`
          : 'Новых треков нет — обновляю порядок и обложки…',
      });
    } else if (payload.type === 'playlist-start') {
      // Подборки идут после «Моей музыки»: без этой строки статус выглядел бы
      // так, будто синхронизация всё ещё качает личную музыку.
      setVkUI({
        syncing: true,
        percent: 0,
        status: `Подборка «${payload.playlist}»: ${payload.total} треков`,
      });
    } else if (payload.type === 'playlist-done') {
      const parts = [];
      if (payload.downloaded) parts.push(`скачано ${payload.downloaded}`);
      if (payload.present) parts.push(`на месте ${payload.present}`);
      if (payload.noUrl) parts.push(`без ссылки ${payload.noUrl}`);
      if (payload.failed) parts.push(`ошибок ${payload.failed}`);
      setVkUI({
        syncing: true,
        status: `Подборка «${payload.playlist}»: ${parts.join(', ') || 'без изменений'}`,
      });
    } else if (payload.type === 'progress') {
      const percent = payload.total ? Math.round((payload.index / payload.total) * 100) : 0;
      // Архивные записи ВК ссылки не дают: показываем это честно, а не «качаю».
      const where = payload.playlist ? `«${payload.playlist}» ` : '';
      setVkUI({
        syncing: true,
        percent,
        status: payload.noUrl
          ? `Проверяю ${where}${payload.index} из ${payload.total}: ${payload.artist} — ${payload.title}`
          : `Качаю ${where}${payload.index} из ${payload.total}: ${payload.artist} — ${payload.title}`,
      });
    } else if (payload.type === 'cover') {
      // skipped — записи без превью в ВК: их обложку ищет сам кэш, это не сбой.
      const skipped = payload.skipped ? `, поиском ${payload.skipped}` : '';
      setVkUI({
        syncing: true,
        status: `Обложки: ${payload.done} из ${payload.total}${skipped}`,
      });
    } else if (payload.type === 'removal-held') {
      // Массовое удаление отложено на второй прогон: говорим об этом прямо,
      // иначе файлы останутся на диске без объяснения.
      setVkUI({
        syncing: true,
        status: `Похоже на сбой ВК: ${payload.count} треков будто исчезли. Файлы не удаляю, проверю ещё раз при следующей синхронизации.`,
      });
    } else if (payload.type === 'done') {
      // Автозапуск при старте не ждёт ответа в кнопке: без этой ветки статус
      // оставался бы на последней подборке, будто синхронизация не закончилась.
      const done = vkSummaryStatus(payload);
      setVkUI({ syncing: false, cancelling: false, percent: 100, status: done.status, lastSync: done.lastSync });
    } else if (payload.type === 'cancelled') {
      const done = vkSummaryStatus(payload);
      setVkUI({
        syncing: false,
        cancelling: false,
        percent: 0,
        status: `Синхронизация остановлена. ${done.status}`,
        lastSync: done.lastSync,
      });
    } else if (payload.type === 'blocked') {
      // ВК закрыл музыку аккаунту: это не ошибка сети и не конец токена.
      setVkUI({
        syncing: false,
        blocked: true,
        restoreUrl: payload.restoreUrl || null,
        status: '',
      });
    } else if (payload.type === 'error') {
      setVkUI({ syncing: false, status: `Ошибка: ${payload.message}` });
    }
  });

  window.musicAPI.onVkLibraryChanged?.(() => {
    loadLibrary();
  });
}

async function initVk() {
  try {
    const settings = await window.musicAPI.getSettings();
    if (settings?.vk) setVkUI({ ...settings.vk, syncing: false, status: '' });
    else setVkUI();
  } catch {
    setVkUI();
  }
  bindVkEvents();
}

// ---- VK Микс ----------------------------------------------------------------
// Как в VK X: ВК отдаёт порции новых треков (audio.getStreamMixAudios), мы
// играем их из кэша и даём сохранить понравившиеся в «Мою музыку».

function resetMixState() {
  state.mix.tracks = [];
  state.mix.title = '';
  state.mix.loading = false;
  state.mix.caching = '';
  state.mix.saving = '';
  state.mix.error = '';
  state.mix.empty = false;
}

function openMix() {
  if (state.view !== 'mix') return;
  if (!state.vk.hasToken || state.vk.blocked) { renderMix(); return; }
  if (!state.mix.tracks.length && !state.mix.loading && !state.mix.error) loadMix({ reset: true });
}

// Трек Микса по id: их нет в библиотеке, пока файл не скачан (в «Мою музыку»
// или в плейлист).
function findMixTrack(id) {
  return state.mix.tracks.find((track) => track.id === id) || null;
}

// Трек по id из любого места: библиотека или Микс.
function findAnyTrack(id) {
  return findTrack(id) || findMixTrack(id);
}

// Уже сохранённый в «Мою музыку» трек Микса (ищем по ключу в библиотеке).
function mixSavedTrack(track) {
  if (!track?.mix || !track.key || track.key === '\u0000') return null;
  return uniqueTracks().find((item) => item.key === track.key && item.inMyMusic !== false) || null;
}

// Есть ли файл трека в библиотеке (неважно, в «Моей музыке» он или только в
// плейлисте): по нему видно, нужно ли скачивать трек заново.
function mixHasFile(track) {
  if (!track?.key || track.key === '\u0000') return false;
  return uniqueTracks().some((item) => item.key === track.key);
}

// Видимые треки Микса: поиск по строке сверху работает и здесь.
function mixTracks() {
  const query = state.search.trim().toLocaleLowerCase();
  if (!query) return state.mix.tracks;
  const needle = searchKey(query);
  return state.mix.tracks.filter((track) => searchHaystack(track).includes(needle));
}

function mixRowMarkup(track) {
  const playing = Boolean(state.current) && (state.current.id === track.id || (state.current.mix && track.key && state.current.key === track.key));
  const saved = Boolean(mixSavedTrack(track));
  const hasFile = saved || mixHasFile(track);
  const saving = state.mix.saving === track.id;
  const caching = state.mix.caching === track.id;
  // Сердечко — переключатель: заполнено, если трек в «Моей музыке»; нажатие
  // убирает его оттуда (файл остаётся в библиотеке) или добавляет обратно.
  const title = saving
    ? 'Сохраняю трек в библиотеку…'
    : saved
      ? 'Убрать из «Моей музыки» (файл останется)'
      : hasFile
        ? 'Добавить в «Мою музыку» (файл уже в библиотеке)'
        : 'Скачать в «Мою музыку» — файл ляжет в библиотеку';
  const heart = `<button class="track-action track-action-my ${saved ? 'in' : ''}" data-mix-save="${escapeHtml(track.id)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}" ${saving ? 'disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.3s-7.6-4.6-7.6-10.1A4.4 4.4 0 0 1 12 7.4a4.4 4.4 0 0 1 7.6 2.8c0 5.5-7.6 10.1-7.6 10.1Z"/></svg></button>`;
  const addToPlaylist = `<button class="track-action track-action-add" data-mix-add="${escapeHtml(track.id)}" title="Добавить в плейлист" aria-label="Добавить в плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>`;
  return `
    <div class="track-row mix-row ${playing ? 'playing' : ''}${caching ? ' mix-loading' : ''}${state.locatedId === track.id ? ' located' : ''}" data-track-id="${escapeHtml(track.id)}">
      <button class="row-play" data-mix-play="${escapeHtml(track.id)}" title="Слушать">${playing && !audio.paused ? '❚❚' : (caching ? '…' : '▶')}</button>
      <div class="track-main">${artMarkup(track, 'mini-art', { editable: false })}<div class="track-text"><span class="track-title">${escapeHtml(track.title)}</span><span class="track-artist">${escapeHtml(track.artist)}${caching ? ' · загружаю…' : saving ? ' · сохраняю…' : ''}</span></div></div>
      <span class="track-playlist">${track.duration ? formatTime(track.duration) : ''}</span>
      <div class="track-actions">${heart}${addToPlaylist}</div>
    </div>`;
}

function renderMix() {
  const page = $('#mix-page');
  if (!page) return;
  const active = state.view === 'mix' && !state.playlist && !state.artist;
  page.hidden = !active;
  if (!active) return;
  const list = $('#mix-list');
  const status = $('#mix-status');
  const playBtn = $('#mix-play');
  const moreBtn = $('#mix-more');
  if (!list) return;
  const hasVk = Boolean(state.vk.hasToken) && !state.vk.blocked;
  const all = state.mix.tracks;
  const tracks = mixTracks();
  if (playBtn) playBtn.disabled = !hasVk || !tracks.length || Boolean(state.mix.loading && !all.length);
  if (moreBtn) {
    moreBtn.hidden = !hasVk;
    moreBtn.disabled = state.mix.loading || state.mix.empty || !all.length;
    moreBtn.textContent = state.mix.loading && all.length
      ? 'Загружаю…'
      : state.mix.empty ? 'Треки закончились' : '＋ Ещё треки';
  }
  if (status) {
    if (!hasVk) status.textContent = '';
    else if (state.mix.loading && !all.length) status.textContent = 'Собираю микс из ВК…';
    else if (state.mix.loading) status.textContent = 'Прошу у ВК следующую порцию…';
    else if (all.length) status.textContent = `${tracks.length} ${pluralTracks(tracks.length)}${state.mix.title ? ` · ${state.mix.title}` : ''}`;
    else status.textContent = '';
  }
  if (!hasVk) {
    if (state.vk.blocked) {
      list.innerHTML = `<div class="empty-state"><strong>ВК закрыл доступ к музыке</strong><span>Восстановите доступ на сайте ВК — Микс заработает снова.</span><button class="secondary-button" id="mix-restore">Восстановить доступ</button></div>`;
      $('#mix-restore')?.addEventListener('click', restoreVkAccess);
    } else {
      list.innerHTML = `<div class="empty-state"><strong>Микс — это новые треки из ВК</strong><span>Персональный поток: ВК подбирает песни под ваш вкус и подкидывает новые, пока вы слушаете. Войдите в ВК, как в официальном приложении — и он появится здесь.</span><button class="primary-button" id="mix-login">Подключить ВК</button></div>`;
      $('#mix-login')?.addEventListener('click', openVkModal);
    }
    return;
  }
  if (!all.length) {
    if (state.mix.loading) {
      list.innerHTML = '<div class="loading-state"><div class="spinner"></div><span>Собираю микс…</span></div>';
      return;
    }
    if (state.mix.error) {
      list.innerHTML = `<div class="empty-state"><strong>Микс не загрузился</strong><span>${escapeHtml(state.mix.error)}</span><button class="secondary-button" id="mix-retry">Попробовать снова</button></div>`;
      $('#mix-retry')?.addEventListener('click', () => loadMix({ reset: true }));
      return;
    }
    list.innerHTML = '<div class="empty-state"><strong>Микс пуст</strong><span>ВК не прислал ни одного трека. Попробуйте собрать ещё раз чуть позже.</span><button class="secondary-button" id="mix-retry">Собрать ещё раз</button></div>';
    $('#mix-retry')?.addEventListener('click', () => loadMix({ reset: true }));
    return;
  }
  if (!tracks.length) {
    list.innerHTML = `<div class="empty-state"><strong>Ничего не нашлось</strong><span>В миксе нет треков по запросу «${escapeHtml(state.search.trim())}»</span></div>`;
    return;
  }
  list.innerHTML = tracks.map(mixRowMarkup).join('');
}

// Сколько новых треков добираем за один заход и сколько порций для этого
// просим. ВК отдаёт общий микс по 2–3 трека на вызов, сколько бы ни просили
// в count, а append 2+ отвечает «internal error». Зато повторные вызовы с
// append 0 и 1 каждый раз дают свежие треки — поэтому берём несколько порций
// подряд и показываем треки сразу, как только они пришли.
const MIX_LOAD_TARGET = 12;
const MIX_LOAD_CALLS = 6;
let mixLoadPromise = null;

async function loadMix({ reset = false } = {}) {
  if (mixLoadPromise) return mixLoadPromise;
  mixLoadPromise = loadMixPortions({ reset }).catch(() => {}).finally(() => { mixLoadPromise = null; });
  return mixLoadPromise;
}

async function loadMixPortions({ reset = false } = {}) {
  if (!state.vk.hasToken || state.vk.blocked) { renderMix(); return; }
  if (reset) {
    state.mix.tracks = [];
    state.mix.title = '';
    state.mix.error = '';
    state.mix.empty = false;
  }
  state.mix.loading = true;
  state.mix.error = '';
  if (state.view === 'mix') renderMix();
  const known = new Set(state.mix.tracks.map((track) => track.id));
  let added = 0;
  let calls = 0;
  let last = null;
  while (calls < MIX_LOAD_CALLS && added < MIX_LOAD_TARGET) {
    // Рабочие номера порций общего микса: 0, 1, 0, 1, …
    const append = calls % 2;
    calls += 1;
    let result = null;
    try {
      result = await window.musicAPI.vkMix?.({
        mixId: 'common',
        append,
        count: 20,
        withTitle: reset && calls === 1,
      });
    } catch (error) {
      result = { state: 'error', message: error?.message || String(error) };
    }
    last = result;
    if (result?.state === 'ok') {
      if (result.title) state.mix.title = result.title;
      const fresh = (Array.isArray(result.tracks) ? result.tracks : [])
        .filter((track) => track?.id && !known.has(track.id));
      for (const track of fresh) known.add(track.id);
      if (!fresh.length) { last = { state: 'ok', empty: true }; break; }
      added += fresh.length;
      state.mix.tracks.push(...fresh);
      // Слушаем микс — дописываем порцию и в контекст, чтобы «следующий» пошёл
      // по новым трекам, а не остановился на последнем.
      if (state.contextTracks.some((track) => track.mix)) {
        state.contextTracks.push(...fresh);
        if (state.contextNatural.some((track) => track.mix)) state.contextNatural.push(...fresh);
      }
      if (state.current?.mix) prefetchMixAudio();
      if (state.view === 'mix') {
        renderMix();
        updateHeader(mixTracks());
      }
    } else {
      break;
    }
  }
  state.mix.loading = false;
  if (!last || last.state === 'ok') {
    if (last?.empty) {
      // Закончились треки, только если ВК не дал ни одного нового за весь
      // заход и показать нечего; иначе просто говорим, что новых нет.
      if (!state.mix.tracks.length) state.mix.empty = true;
      else showToast('ВК не прислал новых треков — попробуйте ещё раз');
    }
  } else if (last.state === 'blocked') {
    setVkUI({ blocked: true, restoreUrl: last.restoreUrl || null });
    state.mix.error = last.message || 'ВК закрыл доступ к музыке этого аккаунта.';
  } else if (last.state === 'no-token') {
    setVkUI({ hasToken: false });
    state.mix.error = last.message || 'Войдите в ВК, чтобы слушать Микс.';
  } else if (last.state === 'no-android') {
    state.mix.error = last.message || 'Микс работает после входа через приложение ВК.';
  } else {
    state.mix.error = last.message || 'ВК не отдал микс — попробуйте ещё раз.';
  }
  if (state.view === 'mix') {
    renderMix();
    updateHeader(mixTracks());
  }
}

// Микс играет без пауз: когда до конца очереди остаётся пара треков, заранее
// просим у ВК следующую порцию — пока играет текущий.
function prefetchMix() {
  if (!state.vk.hasToken || state.vk.blocked) return;
  if (!state.mix.tracks.length || state.mix.loading || state.mix.empty || state.mix.error) return;
  const source = state.contextTracks.some((track) => track.mix) ? state.contextTracks : state.mix.tracks;
  const index = source.findIndex((track) => track.id === (state.mixCursor || state.current?.id));
  if (index === -1) return;
  if (source.length - 1 - index <= 3) loadMix();
}

// Один трек — одна загрузка: повторный клик «следующий/предыдущий» ждёт уже
// идущую, а не запускает вторую. «Тихая» загрузка впрок (quiet) ничего не
// перерисовывает и не ругается тостом, если ВК не ответил.
const mixCacheTasks = new Map();
function cacheMixTrack(track, { quiet = false } = {}) {
  if (!track) return Promise.resolve(false);
  if (track.cached && track.url) return Promise.resolve(true);
  const running = mixCacheTasks.get(track.id);
  if (running) return running;
  const task = (async () => {
    if (!quiet) {
      state.mix.caching = track.id;
      renderMix();
    }
    try {
      const result = await window.musicAPI.vkMixTrack?.({
        ownerId: track.ownerId,
        audioId: track.audioId,
        accessKey: track.accessKey,
        artist: track.artist,
        title: track.title,
        streamUrl: track.streamUrl,
      });
      if (result?.state !== 'ok' || !result.url) {
        if (!quiet) showToast(result?.message || 'Не удалось загрузить трек из ВК.');
        if (result?.state === 'blocked') setVkUI({ blocked: true, restoreUrl: result.restoreUrl || null });
        return false;
      }
      track.url = result.url;
      track.cached = true;
      return true;
    } catch (error) {
      if (!quiet) showToast(error?.message || 'Не удалось загрузить трек из ВК.');
      return false;
    } finally {
      mixCacheTasks.delete(track.id);
      if (!quiet) {
        if (state.mix.caching === track.id) state.mix.caching = '';
        if (state.view === 'mix') renderMix();
      }
    }
  })();
  mixCacheTasks.set(track.id, task);
  return task;
}

// Номер переключения: клики «следующий/предыдущий» могут прийти несколько раз
// подряд, пока трек качается. Играть должен только последний выбранный трек —
// иначе старое, «доехавшее» позже переключение перебивало новое и трек
// перепрыгивал через один.
let mixPlaySeq = 0;

async function playMixTrack(id) {
  const tracks = state.mix.tracks;
  const track = tracks.find((item) => item.id === id);
  if (!track) return;
  if (state.current?.id === id && track.url) {
    if (!audio.getAttribute('src')) { startTrack(track); return; }
    if (audio.paused) { applyGain(track); audio.play().catch(() => {}); } else audio.pause();
    return;
  }
  const seq = ++mixPlaySeq;
  // Курсор ставим сразу: пока трек качается, следующие клики «вперёд/назад»
  // считаются уже от него, а не от ещё играющего трека.
  state.mixCursor = track.id;
  const ok = await cacheMixTrack(track);
  if (!ok || seq !== mixPlaySeq) {
    // Не скачалось — курсор возвращаем к тому, что реально играет.
    if (seq === mixPlaySeq && !ok) state.mixCursor = state.current?.mix ? state.current.id : '';
    return;
  }
  // Контекст — весь микс: «следующий» пойдёт по нему, а на конце ВК подкинет ещё.
  state.contextTracks = [...tracks];
  state.contextNatural = [...tracks];
  state.contextShuffled = false;
  startTrack(track);
}

// Заранее качаем пару следующих треков микса: тогда «следующий» и «предыдущий»
// переключаются сразу, без ожидания загрузки с ВК.
function prefetchMixAudio() {
  const tracks = state.mix.tracks;
  const index = tracks.findIndex((track) => track.id === (state.mixCursor || state.current?.id));
  if (index === -1) return;
  for (const track of tracks.slice(index + 1, index + 3)) {
    if (track.mix && !track.cached) cacheMixTrack(track, { quiet: true }).catch(() => {});
  }
}

// Трек Микса, которого ещё нет в библиотеке: скачиваем файл в папку библиотеки,
// но в раздел «Моя музыка» НЕ записываем — трек попадёт только в плейлист.
async function ensureMixTrackFile(track) {
  if (!track?.mix || mixHasFile(track)) return { state: 'ok' };
  if (!state.vk.hasToken || state.vk.blocked) {
    return { state: 'no-token', message: 'Войдите в ВК, чтобы скачать трек из Микса в плейлист.' };
  }
  const result = await window.musicAPI.vkMixSave?.({
    ownerId: track.ownerId,
    audioId: track.audioId,
    accessKey: track.accessKey,
    artist: track.artist,
    title: track.title,
    streamUrl: track.streamUrl,
    cover: track.cover,
    myMusic: false,
  }).catch((error) => ({ state: 'error', message: error?.message || String(error) }));
  if (result?.state === 'blocked') setVkUI({ blocked: true, restoreUrl: result.restoreUrl || null });
  return result || { state: 'error', message: 'Не удалось скачать трек из Микса.' };
}

function mixPlay() {
  const tracks = mixTracks();
  if (!tracks.length) { loadMix({ reset: true }); return; }
  playMixTrack(tracks[0].id);
}

let mixContinuing = false;
async function continueMix(auto = true) {
  if (mixContinuing) return;
  if (!state.vk.hasToken || state.vk.blocked) return;
  mixContinuing = true;
  const before = state.mix.tracks.length;
  const cursorBefore = state.mixCursor;
  await loadMix();
  mixContinuing = false;
  if (state.mix.tracks.length > before) {
    // Трек мог играть и вне контекста микса — тогда продолжаем по миксу.
    if (!state.contextTracks.some((track) => track.mix)) {
      state.contextTracks = [...state.mix.tracks];
      state.contextNatural = [...state.mix.tracks];
      state.contextShuffled = false;
    }
    // Пока ждали порцию, человек уже нажал «следующий/предыдущий» — его выбор
    // главнее, не прыгаем через трек.
    if (state.mixCursor !== cursorBefore) return;
    nextTrack(1, { auto });
    return;
  }
  // ВК новых треков не дал — останавливаемся на последнем, как при повторе off.
  audio.pause();
  audio.currentTime = 0;
  $('#toggle-play').textContent = '▶';
  markPlayingRow();
}

async function saveMixTrack(id) {
  const track = state.mix.tracks.find((item) => item.id === id);
  if (!track || state.mix.saving) return;
  const saved = mixSavedTrack(track);
  const hasFile = mixHasFile(track);
  if (!saved && !hasFile && !state.vk.hasToken) { openVkModal(); return; }
  state.mix.saving = id;
  renderMix();
  updateCurrentActions();
  let result = null;
  let toast = '';
  try {
    if (saved) {
      // Файл уже в библиотеке: убираем только пометку «Моя музыка», файл остаётся.
      result = await window.musicAPI.removeFromMyMusic?.([track.key]).catch((error) => ({ state: 'error', message: error?.message || String(error) }));
      toast = `«${track.title}» убрана из «Моей музыки» (файл остался в библиотеке)`;
    } else if (hasFile) {
      // Файл в библиотеке есть (например, добавлен в плейлист) — просто
      // возвращаем трек в «Мою музыку».
      result = await window.musicAPI.addToMyMusic?.([track.key]).catch((error) => ({ state: 'error', message: error?.message || String(error) }));
      toast = `«${track.title}» добавлена в «Мою музыку»`;
    } else {
      result = await window.musicAPI.vkMixSave?.({
        ownerId: track.ownerId,
        audioId: track.audioId,
        accessKey: track.accessKey,
        artist: track.artist,
        title: track.title,
        streamUrl: track.streamUrl,
        cover: track.cover,
      }).catch((error) => ({ state: 'error', message: error?.message || String(error) }));
      toast = `«${track.title}» сохранена в «Мою музыку»`;
    }
  } finally {
    state.mix.saving = '';
  }
  if (result?.state !== 'ok') {
    if (result?.state === 'blocked') setVkUI({ blocked: true, restoreUrl: result.restoreUrl || null });
    if (result?.state === 'no-token') {
      setVkUI({ hasToken: false, hasSession: false, hasAndroid: false, blocked: false, status: '' });
      resetMixState();
    }
    showToast(result?.message || 'Не удалось сохранить трек.');
    renderMix();
    updateCurrentActions();
    return;
  }
  await loadLibrary({ keepModal: true, keepMenu: true });
  showToast(toast);
  renderMix();
  updateCurrentActions();
}

function bindMixEvents() {
  const list = $('#mix-list');
  list?.addEventListener('click', (event) => {
    const play = event.target.closest('[data-mix-play]');
    if (play) { playMixTrack(play.dataset.mixPlay); return; }
    const add = event.target.closest('[data-mix-add]');
    if (add) { openPlaylistMenu({ trackIds: [add.dataset.mixAdd], anchor: add }); return; }
    const save = event.target.closest('[data-mix-save]');
    if (save) { saveMixTrack(save.dataset.mixSave); return; }
    const row = event.target.closest('[data-track-id]');
    if (row) playMixTrack(row.dataset.trackId);
  });
  $('#mix-play')?.addEventListener('click', mixPlay);
  $('#mix-more')?.addEventListener('click', () => loadMix());
}

// ---- Плейлисты: быстрое добавление «как в ВК» --------------------------------

// Трек в подборке — это запись в базе, а не копия файла. Поэтому добавление и
// удаление оперируют ключом трека, а файл на диске не трогается.
function playlistMember(playlistName, track) {
  if (!track) return null;
  if (!trackInPlaylist(track, playlistName)) return null;
  return track;
}

// Маленькое меню у кнопки «＋»: список только своих подборок, как в ВК.
// Клик по строке сразу добавляет или убирает трек, без отдельного окна.
function openPlaylistMenu({ trackIds = [], anchor = null } = {}) {
  const menu = $('#playlist-menu');
  if (!menu) return;
  const ids = trackIds.filter(Boolean);
  const track = findAnyTrack(ids[0]);
  if (!track) return;
  if (ids.length > 1) {
    openPlaylistModal({ trackIds: ids });
    return;
  }
  state.playlistMenu = { trackId: track.id, anchorRect: anchor ? { ...anchor.getBoundingClientRect().toJSON() } : null };
  $('#playlist-menu-status').textContent = '';
  $('#playlist-menu-status').className = 'menu-status';
  $('#playlist-menu-new-row').hidden = true;
  $('#playlist-menu-new-name').value = '';
  renderPlaylistMenu();
  menu.hidden = false;
  positionPlaylistMenu();
  // Клик по меню не должен закрывать его раньше времени.
  setTimeout(() => {
    document.addEventListener('pointerdown', onPlaylistMenuOutside, true);
  }, 0);
  document.addEventListener('keydown', onPlaylistMenuKey, true);
}

// Координаты кнопки запоминаем при открытии: список треков перерисовывается
// после каждого добавления, и старая кнопка к этому моменту уже отсоединена
// от страницы — её getBoundingClientRect вернул бы нули.
function positionPlaylistMenu() {
  const menu = $('#playlist-menu');
  const rect = state.playlistMenu?.anchorRect;
  if (!menu || !rect) return;
  const width = 280;
  const height = Math.min(menu.offsetHeight || 300, window.innerHeight - 16);
  let left = rect.right - width;
  if (left < 8) left = 8;
  if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
  let top = rect.bottom + 6;
  // Если снизу не помещается — раскрываем вверх.
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.width = `${width}px`;
}

function closePlaylistMenu() {
  const menu = $('#playlist-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  state.playlistMenu = null;
  document.removeEventListener('pointerdown', onPlaylistMenuOutside, true);
  document.removeEventListener('keydown', onPlaylistMenuKey, true);
}

function onPlaylistMenuOutside(event) {
  const menu = $('#playlist-menu');
  if (menu && !menu.contains(event.target)) closePlaylistMenu();
}

function onPlaylistMenuKey(event) {
  if (event.key === 'Escape') { event.stopPropagation(); closePlaylistMenu(); }
}

// Верхняя строка меню — «Моя музыка»: так один и тот же список отвечает на
// оба вопроса «куда положить трек». Из ВК-порядка убирать нельзя (сердечко
// заполнено), у чужого трека оно переключает ручную пометку.
function myMusicMenuRow(track) {
  const isMix = Boolean(track.mix);
  const fromVk = track.inVkOrder === true;
  const manual = Boolean(track.manualInMyMusic);
  // У трека Микса «Моя музыка» — это пометка в my-music.json по его ключу.
  const inMy = isMix ? Boolean(mixSavedTrack(track)) : (fromVk || manual);
  const noKey = !track.key || track.key === '\u0000';
  const locked = isMix ? noKey : (fromVk || noKey);
  const mine = uniqueTracks().filter((item) => item.inMyMusic !== false).length;
  const title = noKey
    ? 'У файла нет исполнителя и названия'
    : isMix
      ? (inMy ? 'Убрать из «Моей музыки» (файл останется)' : 'Добавить в «Мою музыку»')
      : fromVk
        ? 'Уже в «Моей музыке» — состав приносит синхронизация ВК'
        : manual
          ? 'Убрать из «Моей музыки» (файл останется)'
          : 'Добавить в «Мою музыку»';
  return `<button class="menu-row menu-row-my ${inMy ? 'in' : ''} ${locked ? 'locked' : ''}" data-menu-my-music="1" role="menuitemcheckbox" aria-checked="${inMy ? 'true' : 'false'}" ${locked ? 'aria-disabled="true"' : ''} title="${escapeHtml(title)}">
      <span class="menu-check">${inMy ? '♥' : '♡'}</span>
      <span class="menu-name">Моя музыка</span>
      <span class="menu-count">${mine}</span>
    </button>`;
}

function renderPlaylistMenu() {
  const menu = $('#playlist-menu');
  const list = $('#playlist-menu-list');
  if (!menu || !list || !state.playlistMenu) return;
  const track = findAnyTrack(state.playlistMenu.trackId);
  if (!track) return;
  const editable = editablePlaylists();
  const rows = [myMusicMenuRow(track)];
  if (!editable.length) {
    rows.push('<div class="menu-empty">Своих плейлистов пока нет</div>');
  } else {
    rows.push(...editable.map((playlist) => {
      const member = playlistMember(playlist.name, track);
      return `
      <button class="menu-row ${member ? 'in' : ''}" data-menu-playlist="${escapeHtml(playlist.name)}" role="menuitemcheckbox" aria-checked="${member ? 'true' : 'false'}">
        <span class="menu-check">${member ? '✓' : ''}</span>
        <span class="menu-name">${escapeHtml(playlist.name)}</span>
        <span class="menu-count">${playlist.count}</span>
      </button>`;
    }));
  }
  list.innerHTML = rows.join('');
}

// Переключение «Моей музыки» из меню: статус показываем тут же, меню не
// закрываем — можно сразу отметить ещё и свои подборки.
async function togglePlaylistMenuMyMusic() {
  if (!state.playlistMenu) return;
  const status = $('#playlist-menu-status');
  const track = findAnyTrack(state.playlistMenu.trackId);
  if (!track) return;
  // Трек Микса: «Моя музыка» — та же пометка, что и у сердечка в миксе.
  if (track.mix) {
    const wasSaved = Boolean(mixSavedTrack(track));
    await saveMixTrack(track.id);
    if (!state.playlistMenu) return;
    renderPlaylistMenu();
    positionPlaylistMenu();
    status.className = 'menu-status ok';
    status.textContent = wasSaved ? 'Убрано из «Моей музыки»' : 'Добавлено в «Мою музыку»';
    window.clearTimeout(state.playlistMenu?.timer);
    if (state.playlistMenu) {
      state.playlistMenu.timer = window.setTimeout(() => {
        if (!state.playlistMenu) return;
        status.textContent = '';
        status.className = 'menu-status';
      }, 1800);
    }
    return;
  }
  if (track.inVkOrder) return;
  if (!track.key || track.key === '\u0000') {
    status.className = 'menu-status error';
    status.textContent = 'У этого файла нет исполнителя и названия — в «Мою музыку» его не записать.';
    return;
  }
  const manual = Boolean(track.manualInMyMusic);
  status.className = 'menu-status';
  status.textContent = manual ? 'Убираю из «Моей музыки»…' : 'Добавляю в «Мою музыку»…';
  try {
    const result = manual
      ? await window.musicAPI.removeFromMyMusic([track.key])
      : await window.musicAPI.addToMyMusic([track.key]);
    if (result?.state !== 'ok') {
      status.className = 'menu-status error';
      status.textContent = result?.message || 'Не получилось.';
      return;
    }
    await loadLibrary({ keepModal: true, keepMenu: true });
    if (!state.playlistMenu) return;
    renderPlaylistMenu();
    positionPlaylistMenu();
    status.className = 'menu-status ok';
    status.textContent = manual ? 'Убрано из «Моей музыки»' : 'Добавлено в «Мою музыку»';
    window.clearTimeout(state.playlistMenu?.timer);
    if (state.playlistMenu) {
      state.playlistMenu.timer = window.setTimeout(() => {
        if (!state.playlistMenu) return;
        status.textContent = '';
        status.className = 'menu-status';
      }, 1800);
    }
  } catch (error) {
    status.className = 'menu-status error';
    status.textContent = error.message;
  }
}

async function togglePlaylistMembership(name) {
  if (!state.playlistMenu) return;
  const status = $('#playlist-menu-status');
  const track = findAnyTrack(state.playlistMenu.trackId);
  if (!track) return;
  // У трека без исполнителя и названия нет ключа, по которому его можно
  // запомнить в подборке. Лучше сказать это прямо, чем сделать вид, что добавили.
  if (!track.key || track.key === '\u0000') {
    status.className = 'menu-status error';
    status.textContent = 'У этого файла нет исполнителя и названия — в плейлист его не записать.';
    return;
  }
  const member = playlistMember(name, track);
  status.className = 'menu-status';
  status.textContent = member ? 'Убираю из плейлиста…' : 'Добавляю в плейлист…';
  try {
    // Трек Микса ещё не лежит в библиотеке: скачиваем файл, но в «Мою музыку»
    // не записываем — трек будет жить только в подборке.
    if (!member && track.mix && !mixHasFile(track)) {
      status.textContent = 'Скачиваю трек из Микса в библиотеку…';
      const ready = await ensureMixTrackFile(track);
      if (ready?.state !== 'ok') {
        status.className = 'menu-status error';
        status.textContent = ready?.message || 'Не удалось скачать трек из Микса.';
        return;
      }
      status.textContent = 'Добавляю в плейлист…';
    }
    const result = member
      ? await window.musicAPI.removeFromPlaylist(name, [track.key])
      : await window.musicAPI.addToPlaylist(name, [track.key]);
    if (result?.state !== 'ok') {
      status.className = 'menu-status error';
      status.textContent = result?.message || 'Не получилось.';
      return;
    }
    await loadLibrary({ keepModal: true, keepMenu: true });
    renderPlaylistMenu();
    // Меню остаётся открытым: так можно отметить сразу несколько подборок.
    status.className = 'menu-status ok';
    status.textContent = member ? `Убрано из «${name}»` : `Добавлено в «${name}»`;
    window.clearTimeout(state.playlistMenu?.timer);
    if (state.playlistMenu) {
      state.playlistMenu.timer = window.setTimeout(() => {
        if (!state.playlistMenu) return;
        status.textContent = '';
        status.className = 'menu-status';
      }, 1800);
    }
  } catch (error) {
    status.className = 'menu-status error';
    status.textContent = error.message;
  }
}

function bindPlaylistMenuEvents() {
  const menu = $('#playlist-menu');
  if (!menu) return;
  $('#playlist-menu-list')?.addEventListener('click', (event) => {
    const myRow = event.target.closest('[data-menu-my-music]');
    if (myRow) { togglePlaylistMenuMyMusic(); return; }
    const row = event.target.closest('[data-menu-playlist]');
    if (row) togglePlaylistMembership(row.dataset.menuPlaylist);
  });
  $('#playlist-menu-new')?.addEventListener('click', () => {
    $('#playlist-menu-new-row').hidden = false;
    const input = $('#playlist-menu-new-name');
    input.value = '';
    input.focus();
  });
  $('#playlist-menu-new-name')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); submitMenuNewPlaylist(); }
  });
  $('#playlist-menu-new-confirm')?.addEventListener('click', submitMenuNewPlaylist);
  $('#playlist-menu-more')?.addEventListener('click', () => {
    const ids = state.playlistMenu ? [state.playlistMenu.trackId] : [];
    closePlaylistMenu();
    openPlaylistModal({ trackIds: ids });
  });
  window.addEventListener('resize', () => {
    if (state.playlistMenu) positionPlaylistMenu();
    if (state.coverMenu) positionCoverMenu();
  });
}

async function submitMenuNewPlaylist() {
  const input = $('#playlist-menu-new-name');
  const name = (input?.value || '').trim();
  const status = $('#playlist-menu-status');
  if (!name) { input?.focus(); return; }
  const result = await window.musicAPI.createPlaylist(name);
  if (result?.state !== 'ok') {
    status.className = 'menu-status error';
    status.textContent = result?.message || 'Не удалось создать плейлист.';
    return;
  }
  $('#playlist-menu-new-row').hidden = true;
  await loadLibrary({ keepModal: true, keepMenu: true });
  // Новый плейлист сразу получает трек — как «Создать плейлист» в ВК.
  if (state.playlistMenu) {
    const track = findAnyTrack(state.playlistMenu.trackId);
    if (track?.key) {
      // Трек Микса сначала скачиваем в библиотеку (без записи в «Мою музыку»).
      const ready = await ensureMixTrackFile(track);
      if (ready?.state === 'ok') await window.musicAPI.addToPlaylist(result.name, [track.key]);
    }
    await loadLibrary({ keepModal: true, keepMenu: true });
    renderPlaylistMenu();
  }
  status.className = 'menu-status ok';
  status.textContent = `Плейлист «${result.name}» создан`;
}

// ---- Плейлисты: пополнение --------------------------------------------------

function playlistInfo(name) {
  return (state.library?.playlists || []).find((item) => item.name === name) || null;
}

function editablePlaylists() {
  return (state.library?.playlists || []).filter((item) => item.editable);
}

// «Куда» в окне добавления: не системный выпадающий список, а список строк
// с обложкой подборки и числом треков. Открывается кнопкой, закрывается по
// выбору, клику мимо или Esc.
function renderTargetPicker() {
  const editable = editablePlaylists();
  const target = state.pick?.target || '';
  const current = editable.find((item) => item.name === target) || null;
  const nameNode = $('#playlist-target-name');
  const metaNode = $('#playlist-target-meta');
  if (nameNode) nameNode.textContent = current ? current.name : (editable.length ? 'Выберите плейлист' : 'Своих плейлистов пока нет');
  if (metaNode) {
    metaNode.textContent = current
      ? `${current.count} ${pluralTracks(current.count)} · без копий файлов`
      : (editable.length ? 'Куда добавить выбранные треки' : 'Создайте первый плейлист');
  }
  const button = $('#playlist-target-button');
  if (button) button.classList.toggle('is-empty', !current);
  const dot = $('#playlist-target-dot');
  if (dot) {
    const url = current ? state.covers.get(`playlist\u0000${current.name}`) : null;
    if (url) {
      dot.classList.remove('art-placeholder');
      dot.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false">`;
    } else {
      dot.classList.add('art-placeholder');
      dot.textContent = (current?.name || '♪').trim().charAt(0).toUpperCase() || '♪';
    }
  }
  const list = $('#playlist-target-list');
  if (!list) return;
  list.innerHTML = editable.map((item) => {
    const url = state.covers.get(`playlist\u0000${item.name}`);
    const art = url
      ? `<span class="target-row-art"><img src="${url}" alt="" loading="lazy" draggable="false"></span>`
      : `<span class="target-row-art art-placeholder"><span>${escapeHtml((item.name || '?').trim().charAt(0).toUpperCase())}</span></span>`;
    const picked = item.name === target;
    return `
      <button class="target-row ${picked ? 'picked' : ''}" type="button" role="option" aria-selected="${picked}" data-target="${escapeHtml(item.name)}">
        ${art}
        <span class="target-row-text"><b>${escapeHtml(item.name)}</b><i>${item.count} ${pluralTracks(item.count)}</i></span>
        <span class="target-row-check" aria-hidden="true">${picked ? '✓' : ''}</span>
      </button>`;
  }).join('') || '<div class="target-empty">Своих плейлистов пока нет — создайте новый.</div>';
}

function toggleTargetList(open) {
  const list = $('#playlist-target-list');
  const button = $('#playlist-target-button');
  if (!list || !button) return;
  const next = open === undefined ? list.hidden : open;
  list.hidden = !next;
  button.setAttribute('aria-expanded', String(next));
}

function closeTargetList() {
  toggleTargetList(false);
}

// Что показать в «Куда»: только свои подборки. Чужие перенесённые сюда не
// попадают — их состав трогать нельзя.
function openPlaylistModal(options = {}) {
  const modal = $('#playlist-modal');
  if (!modal) return;
  const editable = editablePlaylists();
  const fromRow = options.trackIds || [];
  const preferred = options.target
    || (playlistInfo(state.playlist)?.editable ? state.playlist : null);
  const target = editable.some((item) => item.name === preferred) ? preferred : (editable[0]?.name || '');
  state.pick = { target, selected: new Set(fromRow), search: '', rendered: 0 };
  closeTargetList();
  renderTargetPicker();
  $('#playlist-search').value = '';
  const status = $('#playlist-modal-status');
  status.textContent = '';
  status.className = 'modal-status';
  const nameRow = $('#playlist-new-row');
  if (nameRow) nameRow.hidden = true;
  $('#playlist-modal-text').textContent = 'Отметьте треки и выберите свой плейлист. Файл не копируется: трек просто попадает в подборку.';
  modal.hidden = false;
  if (options.newPlaylist || !editable.length) {
    createPlaylistPrompt();
    return;
  }
  renderPlaylistPicks();
  setTimeout(() => $('#playlist-search')?.focus(), 30);
}

function closePlaylistModal() {
  const modal = $('#playlist-modal');
  if (modal) modal.hidden = true;
  closeTargetList();
  state.pick = null;
}

// Кандидаты — вся библиотека, свежее сверху: добавить можно и трек из «Моей
// музыки», и из другой подборки. Выбранный заранее трек стоит первым, чтобы не
// искать его в общем списке.
function pickCandidates() {
  const all = uniqueTracks();
  const pinned = [...(state.pick?.selected || [])];
  const query = (state.pick?.search || '').trim();
  let result = all;
  if (query) {
    const needle = searchKey(query);
    result = all.filter((track) => searchHaystack(track).includes(needle));
  }
  if (!pinned.length) return result;
  const order = new Map(pinned.map((id, index) => [id, index]));
  return [...result].sort((a, b) => {
    const pa = order.has(a.id) ? order.get(a.id) : Number.MAX_SAFE_INTEGER;
    const pb = order.has(b.id) ? order.get(b.id) : Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });
}

const PICK_PAGE = 60;

function renderPlaylistPicks(reset = true) {
  if (!state.pick) return;
  const list = $('#playlist-pick-list');
  if (!list) return;
  const candidates = pickCandidates();
  if (reset) {
    state.pick.rendered = 0;
    list.innerHTML = '';
    list.scrollTop = 0;
  }
  const from = state.pick.rendered;
  const slice = candidates.slice(from, from + PICK_PAGE);
  const targetName = state.pick.target;
  if (!targetName) {
    list.innerHTML = '<div class="empty-pick">Сначала создайте свой плейлист</div>';
    updatePickSummary();
    return;
  }
  const html = slice.map((track) => {
    // Трек, который уже в этом плейлисте, отмечать незачем: он там уже есть.
    const inTarget = trackInPlaylist(track, targetName);
    if (inTarget) state.pick.selected.delete(track.id);
    return `
      <label class="pick-row ${inTarget ? 'pick-locked' : ''} ${state.pick.selected.has(track.id) ? 'picked' : ''}">
        <input type="checkbox" data-pick="${track.id}" ${inTarget ? 'disabled' : ''} ${state.pick.selected.has(track.id) ? 'checked' : ''}>
        ${artMarkup(track, 'mini-art small', { editable: false })}
        <span class="pick-text"><b>${escapeHtml(track.title)}</b><i>${escapeHtml(track.artist)}</i></span>
        <span class="pick-where">${inTarget ? 'уже здесь' : escapeHtml((track.playlists || []).join(', '))}</span>
      </label>`;
  }).join('');
  list.insertAdjacentHTML('beforeend', html);
  state.pick.rendered = from + slice.length;
  if (!candidates.length) list.innerHTML = '<div class="empty-pick">Ничего не нашлось</div>';
  queueCoverPrefetch(slice);
  updatePickSummary();
  renderTargetPicker();
}

function updatePickSummary() {
  const count = state.pick ? state.pick.selected.size : 0;
  const label = $('#playlist-pick-count');
  if (label) label.textContent = count ? `Выбрано: ${count}` : 'Ничего не выбрано';
  const clear = $('#playlist-clear-pick');
  if (clear) clear.hidden = !count;
  const confirm = $('#playlist-add-confirm');
  if (confirm) {
    confirm.disabled = !count;
    confirm.textContent = count > 1 ? `Добавить (${count})` : 'Добавить';
  }
}

async function confirmAddToPlaylist() {
  if (!state.pick) return;
  const status = $('#playlist-modal-status');
  const button = $('#playlist-add-confirm');
  const target = state.pick.target;
  const tracks = [...state.pick.selected].map((id) => findAnyTrack(id)).filter(Boolean);
  if (!tracks.length) return;
  // Треки без исполнителя и названия не имеют ключа: их нельзя записать в
  // подборку. Говорим об этом, а не молча теряем выбранное.
  const keys = tracks.map((track) => track.key).filter((key) => key && key !== '\u0000');
  const skipped = tracks.length - keys.length;
  if (!keys.length) {
    status.className = 'modal-status error';
    status.textContent = 'У выбранных файлов нет исполнителя и названия — их нельзя записать в плейлист.';
    return;
  }
  button.disabled = true;
  status.className = 'modal-status';
  status.textContent = 'Добавляю в плейлист…';
  try {
    // Треки Микса, которых ещё нет в библиотеке, скачиваем (в «Мою музыку» не
    // записываем — они попадут только в подборку).
    for (const track of tracks.filter((item) => item.mix && item.key && !mixHasFile(item))) {
      status.textContent = `Скачиваю «${track.title}» из Микса…`;
      const ready = await ensureMixTrackFile(track);
      if (ready?.state !== 'ok') {
        status.className = 'modal-status error';
        status.textContent = ready?.message || 'Не удалось скачать трек из Микса.';
        return;
      }
    }
    const result = await window.musicAPI.addToPlaylist(target, keys);
    if (result?.state === 'error') {
      status.className = 'modal-status error';
      status.textContent = result.message;
      return;
    }
    const parts = [];
    if (result.added) parts.push(`добавлено ${result.added}`);
    if (result.already) parts.push(`уже было ${result.already}`);
    if (skipped) parts.push(`пропущено ${skipped}`);
    status.className = result.failed?.length ? 'modal-status error' : 'modal-status ok';
    status.textContent = parts.length ? `Готово: ${parts.join(', ')}` : 'Ничего не изменилось';
    if (result.failed?.length) status.textContent += ` — ${result.failed[0].message}`;
    // В памяти держим обновлённую библиотеку: иначе повторный клик по тому же
    // треку снова попытался бы его скопировать.
    await loadLibrary({ keepModal: true });
    if (!result.failed?.length) setTimeout(() => { if (state.pick) closePlaylistModal(); }, 1100);
  } catch (error) {
    status.className = 'modal-status error';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function importExternalFiles() {
  if (!state.pick) return;
  const status = $('#playlist-modal-status');
  const picked = await window.musicAPI.pickAudioFiles();
  if (picked?.state !== 'ok' || !picked.files?.length) return;
  const target = state.pick.target;
  status.className = 'modal-status';
  status.textContent = 'Добавляю выбранные файлы…';
  const result = await window.musicAPI.addFilesToPlaylist(target, picked.files);
  if (result?.state === 'error') {
    status.className = 'modal-status error';
    status.textContent = result.message;
    return;
  }
  const parts = [];
  if (result.added) parts.push(`добавлено ${result.added}`);
  if (result.already) parts.push(`уже было ${result.already}`);
  if (result.failed?.length) parts.push(`не вышло ${result.failed.length}`);
  status.className = result.failed?.length ? 'modal-status error' : 'modal-status ok';
  status.textContent = parts.length ? `Готово: ${parts.join(', ')}` : 'Ничего не изменилось';
  await loadLibrary({ keepModal: true });
}

function switchPlaylistTarget(name) {
  if (!state.pick) return;
  state.pick.target = name;
  closeTargetList();
  // Треки, которые уже есть в этом плейлисте, второй раз не выбираем.
  for (const id of [...state.pick.selected]) {
    const track = findAnyTrack(id);
    if (track && trackInPlaylist(track, name)) state.pick.selected.delete(id);
  }
  renderPlaylistPicks();
}

// Создание своего плейлиста. window.prompt в Electron не показывается, поэтому
// имя спрашиваем строкой прямо в окне: она же нужна и при создании из шапки.
async function createPlaylistPrompt() {
  const modal = $('#playlist-modal');
  if (!modal || modal.hidden) {
    if (!state.pick) {
      // Окна ещё нет — открываем его и там же показываем строку имени.
      openPlaylistModal({ newPlaylist: true });
      return;
    }
  }
  const row = $('#playlist-new-row');
  row.hidden = false;
  const input = $('#playlist-new-name');
  input.value = '';
  input.focus();
  const status = $('#playlist-modal-status');
  status.className = 'modal-status';
  status.textContent = '';
}

async function submitNewPlaylist() {
  const input = $('#playlist-new-name');
  const name = (input?.value || '').trim();
  if (!name) { input?.focus(); return; }
  const status = $('#playlist-modal-status');
  const result = await window.musicAPI.createPlaylist(name);
  if (result?.state !== 'ok') {
    status.className = 'modal-status error';
    status.textContent = result?.message || 'Не удалось создать плейлист.';
    return;
  }
  $('#playlist-new-row').hidden = true;
  await loadLibrary({ keepModal: true });
  // Новый плейлист сразу становится целью: остаётся только отметить треки.
  if (state.pick) { state.pick.target = result.name; state.pick.selected.clear(); }
  renderPlaylistPicks();
  status.className = 'modal-status ok';
  status.textContent = `Плейлист «${result.name}» создан.`;
}

// Переименование и удаление своей подборки. Файлы музыки не трогаются: подборка
// — это только список ключей в базе, поэтому «удалить» значит забыть состав.
function editPlaylistDialog(name) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div><div class="eyebrow">МОЙ ПЛЕЙЛИСТ</div><h2>Изменить плейлист</h2></div>
          <button class="icon-button" data-edit-cancel title="Закрыть">×</button>
        </div>
        <label class="modal-field">
          <span>Название</span>
          <input id="edit-playlist-name" type="text" maxlength="60" value="${escapeHtml(name)}" autocomplete="off">
        </label>
        <div class="modal-status" id="edit-playlist-status"></div>
        <div class="modal-actions">
          <button class="secondary-button" data-edit-delete>Удалить плейлист</button>
          <div class="modal-actions-right">
            <button class="secondary-button" data-edit-cancel>Отмена</button>
            <button class="primary-button" data-edit-save>Сохранить</button>
          </div>
        </div>
      </div>`;
    const close = (value) => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    function onKey(event) {
      if (event.key === 'Escape') close(null);
      if (event.key === 'Enter' && event.target?.id === 'edit-playlist-name') close({ action: 'rename', name: backdrop.querySelector('#edit-playlist-name').value });
    }
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop || event.target.closest('[data-edit-cancel]')) { close(null); return; }
      if (event.target.closest('[data-edit-save]')) {
        close({ action: 'rename', name: backdrop.querySelector('#edit-playlist-name').value });
        return;
      }
      if (event.target.closest('[data-edit-delete]')) close({ action: 'delete' });
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
    const input = backdrop.querySelector('#edit-playlist-name');
    input?.focus();
    input?.select();
  });
}

// Полное удаление подборки: сама подборка убирается из плеера, а скачанные
// ради неё файлы переезжают в «Восстановленные». Трек не трогаем, если он
// нужен «Моей музыке» или другой подборке.
async function purgeCurrentPlaylist() {
  const name = state.playlist;
  const info = name ? playlistInfo(name) : null;
  if (!name || !info) return;
  const tracks = uniqueTracks().filter((track) => (track.playlists || []).includes(name));
  // Что останется, если подборки не будет: «Моя музыка» или другая подборка.
  const keepKeys = new Set();
  for (const track of uniqueTracks()) {
    if (!track.key) continue;
    if (track.inMyMusic !== false) keepKeys.add(track.key);
    if ((track.playlists || []).some((other) => other !== name)) keepKeys.add(track.key);
  }
  const doomed = tracks.filter((track) => track.key && !keepKeys.has(track.key) && track.filePath);
  const doomedKeys = new Set(doomed.map((track) => track.key));
  // Все файлы этих песен (включая копии-версии), чтобы не осталось сирот.
  const files = (state.library?.tracks || [])
    .filter((row) => row.filePath && row.key && doomedKeys.has(row.key))
    .map((row) => row.filePath);
  const uniqueFiles = [...new Set(files)];
  // Удалять нечего — все треки есть в других местах: убираем только подборку.
  if (!uniqueFiles.length) {
    const ok = await confirmDialog({
      title: `Убрать «${name}» из плеера?`,
      text: 'Все её треки есть в «Моей музыке» или других подборках, поэтому файлы останутся на месте.',
      hint: info.editable ? '' : 'Подборка перестанет синхронизироваться из ВК.',
      confirm: 'Убрать',
    });
    if (!ok) return;
    const result = await window.musicAPI.removePlaylist(name);
    if (result?.state !== 'ok') {
      await confirmDialog({ title: 'Не получилось', text: result?.message || 'Ошибка.', cancel: 'Закрыть', confirm: 'Ок' });
      return;
    }
    state.playlist = null;
    state.view = 'playlists';
    await loadLibrary();
    showToast(`Подборка «${name}» убрана из плеера`);
    return;
  }
  const ok = await confirmDialog({
    title: `Удалить «${name}» вместе с треками?`,
    text: `Подборка пропадёт из плеера, а ${uniqueFiles.length} ${pluralBy(uniqueFiles.length, 'файл', 'файла', 'файлов')} ${uniqueFiles.length === 1 ? 'переедет' : 'переедут'} в «Восстановленные» рядом с музыкой.`,
    hint: 'Треки, которые есть в «Моей музыке» или в других подборках, останутся на месте. Файлы не стираются безвозвратно — их можно вернуть проводником.',
    confirm: 'Удалить всё',
  });
  if (!ok) return;
  const result = await window.musicAPI.removePlaylist(name);
  if (result?.state !== 'ok') {
    await confirmDialog({ title: 'Не получилось', text: result?.message || 'Ошибка.', cancel: 'Закрыть', confirm: 'Ок' });
    return;
  }
  let removedFiles = 0;
  let failed = 0;
  for (const track of doomed) {
    const filePaths = (state.library?.tracks || [])
      .filter((row) => row.key === track.key && row.filePath)
      .map((row) => row.filePath);
    const playing = state.current && (state.current.key === track.key);
    if (playing) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    for (const filePath of [...new Set(filePaths)]) {
      const res = await window.musicAPI.deleteTrack(filePath, track.key)
        .catch((error) => ({ state: 'error', message: error.message }));
      if (res?.state === 'ok') removedFiles += 1;
      else failed += 1;
    }
    if (playing) {
      state.current = null;
      $('#current-title').textContent = 'Ничего не играет';
      $('#current-artist').textContent = '';
      $('#toggle-play').textContent = '▶';
    }
  }
  // Удалённых песен не должно остаться ни в очереди, ни в «Недавно слушанных».
  state.recent = state.recent.filter((ref) => !doomedKeys.has(ref));
  localStorage.setItem('recentTracks', JSON.stringify(state.recent));
  state.queue = [];
  try {
    const saved = JSON.parse(localStorage.getItem('lastTrack') || 'null');
    if (saved && doomedKeys.has(saved.key)) localStorage.removeItem('lastTrack');
  } catch { /* испорченное значение не мешает */ }
  state.playlist = null;
  state.view = 'playlists';
  await loadLibrary();
  showToast(failed
    ? `Подборка «${name}» удалена, но ${failed} ${pluralBy(failed, 'файл', 'файла', 'файлов')} не удалось убрать`
    : `Подборка «${name}» удалена вместе с треками — они в «Восстановленных»`);
}

async function forgetVkPlaylist(name) {
  const ok = await confirmDialog({
    title: `Убрать «${name}» из плеера?`,
    text: 'Треки останутся в «Моей музыке». Подборка пропадёт из списка и перестанет синхронизироваться из ВК. Вернуть её можно будет галочкой в «Подборки для скачивания».',
    confirm: 'Убрать',
  });
  if (!ok) return;
  const result = await window.musicAPI.removePlaylist(name);
  if (result?.state !== 'ok') {
    await confirmDialog({ title: 'Не получилось', text: result?.message || 'Ошибка.', cancel: 'Закрыть', confirm: 'Ок' });
    return;
  }
  state.playlist = null;
  state.view = 'playlists';
  await loadLibrary();
  showToast(`Подборка «${name}» убрана из плеера`);
}

async function editPlaylistByName(name) {
  const info = name ? playlistInfo(name) : null;
  if (!info) return;
  if (!info.editable) {
    await forgetVkPlaylist(name);
    return;
  }
  const choice = await editPlaylistDialog(name);
  if (!choice) return;
  if (choice.action === 'delete') {
    const ok = await confirmDialog({
      title: `Удалить «${name}»?`,
      text: 'Треки останутся в «Моей музыке». Пропадёт только сам список.',
      confirm: 'Удалить',
    });
    if (!ok) return;
    const result = await window.musicAPI.removePlaylist(name);
    if (result?.state !== 'ok') {
      await confirmDialog({ title: 'Не получилось', text: result?.message || 'Ошибка.', cancel: 'Закрыть', confirm: 'Ок' });
      return;
    }
    if (state.playlist === name) {
      state.playlist = null;
      if (state.view === 'playlists') state.view = 'home';
    }
    await loadLibrary();
    return;
  }
  const next = String(choice.name || '').trim();
  if (!next || next === name) return;
  const result = await window.musicAPI.renamePlaylist(name, next);
  if (result?.state !== 'ok') {
    await confirmDialog({ title: 'Не получилось', text: result?.message || 'Ошибка.', cancel: 'Закрыть', confirm: 'Ок' });
    return;
  }
  if (state.playlist === name) state.playlist = result.name;
  await loadLibrary();
}

async function editCurrentPlaylist() {
  const name = state.playlist;
  if (name) await editPlaylistByName(name);
}

function bindPlaylistEvents() {
  $('#playlist-add')?.addEventListener('click', () => openPlaylistModal());
  $('#playlist-edit')?.addEventListener('click', editCurrentPlaylist);
  $('#playlist-purge')?.addEventListener('click', purgeCurrentPlaylist);
  $('#playlist-create')?.addEventListener('click', createPlaylistPrompt);
  $('#playlist-new-inline')?.addEventListener('click', createPlaylistPrompt);
  $('#playlist-new-confirm')?.addEventListener('click', submitNewPlaylist);
  $('#playlist-new-cancel')?.addEventListener('click', () => { $('#playlist-new-row').hidden = true; });
  $('#playlist-new-name')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); submitNewPlaylist(); }
  });
  $('#playlist-import-files')?.addEventListener('click', importExternalFiles);
  $('#playlist-modal-close')?.addEventListener('click', closePlaylistModal);
  $('#playlist-modal-cancel')?.addEventListener('click', closePlaylistModal);
  $('#playlist-add-confirm')?.addEventListener('click', confirmAddToPlaylist);
  $('#playlist-clear-pick')?.addEventListener('click', () => {
    if (!state.pick) return;
    state.pick.selected.clear();
    renderPlaylistPicks();
  });
  $('#playlist-target-button')?.addEventListener('click', () => {
    const list = $('#playlist-target-list');
    toggleTargetList(list ? list.hidden : true);
  });
  $('#playlist-target-list')?.addEventListener('click', (event) => {
    const row = event.target.closest('[data-target]');
    if (!row) return;
    switchPlaylistTarget(row.dataset.target);
  });
  // Клик мимо списка закрывает его, но сам клик по кнопке обрабатывается выше.
  document.addEventListener('pointerdown', (event) => {
    if ($('#playlist-target-list')?.hidden) return;
    if (event.target.closest('.target-picker')) return;
    closeTargetList();
  }, true);
  $('#playlist-search')?.addEventListener('input', (event) => {
    if (!state.pick) return;
    state.pick.search = event.target.value;
    renderPlaylistPicks();
  });
  $('#playlist-pick-list')?.addEventListener('change', (event) => {
    const box = event.target.closest('[data-pick]');
    if (!box || !state.pick) return;
    const id = box.dataset.pick;
    if (box.checked) state.pick.selected.add(id); else state.pick.selected.delete(id);
    box.closest('.pick-row')?.classList.toggle('picked', box.checked);
    updatePickSummary();
  });
  // Догрузка длинного списка при прокрутке внутри окна выбора.
  $('#playlist-pick-list')?.addEventListener('scroll', (event) => {
    const pane = event.currentTarget;
    if (!state.pick || state.pick.rendered >= pickCandidates().length) return;
    if (pane.scrollHeight - pane.scrollTop - pane.clientHeight > 200) return;
    renderPlaylistPicks(false);
  }, { passive: true });
  $('#playlist-modal')?.addEventListener('click', (event) => {
    if (event.target.id === 'playlist-modal') closePlaylistModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || $('#playlist-modal')?.hidden) return;
    // Сначала закрывается выпадающий список «Куда», окно — вторым Esc.
    if (!$('#playlist-target-list')?.hidden) { closeTargetList(); return; }
    closePlaylistModal();
  });
}

updateNormalizeButton();
initLoudness();
initUpdates();
initVk();
initMini();
bindTrackListEvents();
bindInfiniteTracks();
bindPlaylistEvents();
bindPlaylistMenuEvents();
bindCurrentActions();
bindMixEvents();
bindCoverMenuEvents();
setCurrentArt(null, null);
window.musicAPI.getSettings().then(({ libraryPath }) => loadLibrary(libraryPath));
