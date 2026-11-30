const state = {
  library: null,
  view: 'all',
  filter: 'all',
  playlist: null,
  search: '',
  sort: 'default',
  current: null,
  queue: [],
  recent: JSON.parse(localStorage.getItem('recentTracks') || '[]'),
  favorites: new Set(JSON.parse(localStorage.getItem('favoriteTracks') || '[]')),
};

const $ = (selector) => document.querySelector(selector);
const audio = $('#audio');

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${minutes}:${rest}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' }[char]));
}

function uniqueTracks() {
  return state.library?.uniqueTracks || [];
}

function visibleTracks() {
  if (!state.library) return [];
  let source = state.filter === 'all' ? uniqueTracks() : state.library.tracks.filter((track) => track.collection === state.filter);
  if (state.playlist) source = state.library.tracks.filter((track) => track.playlist === state.playlist);
  if (state.view === 'recent') source = state.recent.map((id) => state.library.tracks.find((track) => track.id === id)).filter(Boolean);
  if (state.view === 'favorites') source = uniqueTracks().filter((track) => state.favorites.has(track.id));
  const query = state.search.trim().toLocaleLowerCase();
  if (query) source = source.filter((track) => `${track.artist} ${track.title} ${track.playlist}`.toLocaleLowerCase().includes(query));
  if (state.sort === 'artist') source = [...source].sort((a, b) => a.artist.localeCompare(b.artist, 'ru') || a.title.localeCompare(b.title, 'ru'));
  if (state.sort === 'recent') source = [...source].reverse();
  return source;
}

function updateHeader(tracks) {
  const title = state.playlist || (state.view === 'recent' ? 'Недавно слушали' : state.view === 'favorites' ? 'Любимые треки' : state.filter === 'myMusic' ? 'Моя музыка' : state.filter === 'playlist' ? 'Плейлисты' : 'Все треки');
  $('#current-section').textContent = title;
  $('#list-title').textContent = title;
  $('#list-meta').textContent = `${tracks.length} ${tracks.length === 1 ? 'композиция' : tracks.length < 5 ? 'композиции' : 'композиций'}`;
  $('#hero-title').textContent = state.playlist || (state.view === 'favorites' ? 'Любимые треки' : 'Моя музыка');
  $('#hero-subtitle').textContent = state.library ? `${state.library.totalOccurrences} файлов в библиотеке · ${state.library.root}` : 'Сканируем локальную коллекцию…';
  $('#track-count').textContent = state.library?.uniqueTracks.length || 0;
  $('#clear-search').hidden = !state.search;
}

function renderSidebar() {
  const nav = $('#playlist-nav');
  nav.innerHTML = (state.library?.playlists || []).map((playlist) => `
    <button class="playlist-item ${state.playlist === playlist.name ? 'active' : ''}" data-playlist="${escapeHtml(playlist.name)}">
      <span>${escapeHtml(playlist.name)}</span><small>${playlist.count}</small>
    </button>`).join('');
  nav.querySelectorAll('[data-playlist]').forEach((button) => button.addEventListener('click', () => {
    state.playlist = button.dataset.playlist;
    state.view = 'all';
    state.filter = 'all';
    document.querySelectorAll('.nav-item').forEach((item) => item.classList.remove('active'));
    render();
  }));
}

function renderTracks() {
  const tracks = visibleTracks();
  updateHeader(tracks);
  const list = $('#track-list');
  if (!tracks.length) {
    list.innerHTML = `<div class="empty-state"><strong>Здесь пока пусто</strong><span>${state.search ? 'Попробуйте изменить запрос' : 'Выберите другой раздел или добавьте музыку'}</span></div>`;
    return;
  }
  list.innerHTML = tracks.map((track, index) => `
    <div class="track-row ${state.current?.id === track.id ? 'playing' : ''}" data-track-id="${track.id}">
      <button class="row-play" data-play="${track.id}" title="Слушать">${state.current?.id === track.id && !audio.paused ? '❚❚' : '▶'}</button>
      <div class="track-main"><div class="mini-art">♫</div><div class="track-text"><span class="track-title">${escapeHtml(track.title)}</span><span class="track-artist">${escapeHtml(track.artist)}</span></div></div>
      <span class="track-playlist">${escapeHtml(track.playlist)}</span>
      <div class="track-actions"><button data-favorite="${track.id}" title="В любимые">${state.favorites.has(track.id) ? '♥' : '♡'}</button></div>
    </div>`).join('');
  list.querySelectorAll('[data-play]').forEach((button) => button.addEventListener('click', () => playTrackById(button.dataset.play, tracks)));
  list.querySelectorAll('[data-favorite]').forEach((button) => button.addEventListener('click', () => toggleFavorite(button.dataset.favorite)));
}

function renderQueue() {
  $('#queue-count').textContent = state.queue.length;
  $('#queue-list').innerHTML = state.queue.length ? state.queue.map((track) => `
    <div class="queue-item" data-queue-id="${track.id}"><div class="mini-art">♫</div><div class="queue-item-text"><strong>${escapeHtml(track.title)}</strong><span>${escapeHtml(track.artist)}</span></div></div>`).join('') : '<div class="empty-queue">Добавьте трек в очередь</div>';
  $('#queue-list').querySelectorAll('[data-queue-id]').forEach((item) => item.addEventListener('click', () => playTrackById(item.dataset.queueId, state.queue)));
}

function render() { renderSidebar(); renderTracks(); renderQueue(); }

function findTrack(id) { return state.library?.tracks.find((track) => track.id === id) || state.library?.uniqueTracks.find((track) => track.id === id); }

function playTrackById(id, source = visibleTracks()) {
  const track = source.find((item) => item.id === id) || findTrack(id);
  if (!track) return;
  state.current = track;
  audio.src = track.url;
  audio.play().catch(() => {});
  state.recent = [track.id, ...state.recent.filter((recentId) => recentId !== track.id)].slice(0, 30);
  localStorage.setItem('recentTracks', JSON.stringify(state.recent));
  if (!state.queue.length || !state.queue.some((item) => item.id === track.id)) state.queue = [track, ...state.queue].slice(0, 50);
  $('#current-title').textContent = track.title;
  $('#current-artist').textContent = track.artist;
  $('#current-art').innerHTML = '<span>♫</span>';
  $('#toggle-play').textContent = '❚❚';
  render();
}

function playCollection(collection, shuffle = false) {
  let tracks = [...collection];
  if (shuffle) tracks.sort(() => Math.random() - .5);
  if (!tracks.length) return;
  state.queue = tracks.slice(0, 50);
  renderQueue();
  playTrackById(tracks[0].id, tracks);
}

function toggleFavorite(id) {
  if (state.favorites.has(id)) state.favorites.delete(id); else state.favorites.add(id);
  localStorage.setItem('favoriteTracks', JSON.stringify([...state.favorites]));
  renderTracks();
}

function nextTrack(direction = 1) {
  const source = state.queue.length ? state.queue : visibleTracks();
  if (!source.length) return;
  const index = Math.max(0, source.findIndex((track) => track.id === state.current?.id));
  playTrackById(source[(index + direction + source.length) % source.length].id, source);
}

async function loadLibrary(libraryPath) {
  $('#track-list').innerHTML = '<div class="loading-state"><div class="spinner"></div><span>Читаем музыку с диска…</span></div>';
  try {
    state.library = await window.musicAPI.scanLibrary(libraryPath);
    $('#library-path').textContent = state.library.root;
    render();
  } catch (error) {
    $('#track-list').innerHTML = `<div class="empty-state"><strong>Не удалось открыть библиотеку</strong><span>${escapeHtml(error.message)}</span></div>`;
    $('#hero-subtitle').textContent = 'Выберите правильную папку с музыкой';
  }
}

document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => {
  state.view = button.dataset.view; state.playlist = null; document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item === button)); render();
}));
document.querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => {
  state.filter = button.dataset.filter; state.playlist = null; document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === button)); render();
}));
$('#search-input').addEventListener('input', (event) => { state.search = event.target.value; renderTracks(); });
$('#sort-select').addEventListener('change', (event) => { state.sort = event.target.value; renderTracks(); });
$('#clear-search').addEventListener('click', () => { $('#search-input').value = ''; state.search = ''; renderTracks(); });
$('#play-all').addEventListener('click', () => playCollection(visibleTracks()));
$('#shuffle-all').addEventListener('click', () => playCollection(visibleTracks(), true));
$('#toggle-play').addEventListener('click', () => {
  if (!state.current) return playCollection(visibleTracks());
  if (audio.paused) audio.play(); else audio.pause();
});
$('#previous-track').addEventListener('click', () => nextTrack(-1));
$('#next-track').addEventListener('click', () => nextTrack(1));
$('#clear-queue').addEventListener('click', () => { state.queue = []; renderQueue(); });
$('#refresh-library').addEventListener('click', () => loadLibrary());
$('#choose-folder').addEventListener('click', async () => { const folder = await window.musicAPI.chooseFolder(); if (folder) loadLibrary(folder); });
$('#theme-toggle').addEventListener('click', () => { document.body.classList.toggle('light'); localStorage.setItem('theme', document.body.classList.contains('light') ? 'light' : 'dark'); });
document.addEventListener('keydown', (event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#search-input').focus(); } });
audio.addEventListener('play', () => { $('#toggle-play').textContent = '❚❚'; renderTracks(); });
audio.addEventListener('pause', () => { $('#toggle-play').textContent = '▶'; renderTracks(); });
audio.addEventListener('ended', () => nextTrack(1));
audio.addEventListener('loadedmetadata', () => { $('#total-time').textContent = formatTime(audio.duration); $('#progress').value = 0; });
audio.addEventListener('timeupdate', () => { $('#current-time').textContent = formatTime(audio.currentTime); $('#progress').value = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0; });
$('#progress').addEventListener('input', (event) => { if (audio.duration) audio.currentTime = (Number(event.target.value) / 100) * audio.duration; });
$('#volume').addEventListener('input', (event) => { audio.volume = Number(event.target.value); });
audio.volume = .8;
if (localStorage.getItem('theme') === 'light') document.body.classList.add('light');

let updateState = { state: 'idle', version: null, percent: 0 };

function setUpdateUI(patch = {}) {
  updateState = { ...updateState, ...patch };
  const s = updateState;
  const ver = $('#app-version');
  const label = $('#update-state');
  const action = $('#update-action');
  const check = $('#update-check');
  const prog = $('#update-progress');
  const bar = $('#update-progress-bar');
  if (ver) ver.textContent = `v${s.installed || state.appVersion || '…'}`;
  const map = {
    idle: 'Обновления: не проверялись',
    checking: 'Проверяю обновления…',
    available: `Доступна v${s.version}`,
    none: 'Установлена актуальная версия',
    downloading: `Скачивание… ${s.percent || 0}%`,
    downloaded: `v${s.version} готова к установке`,
    dev: 'Dev-режим: автообновление в .exe',
    error: `Ошибка: ${s.message || 'не удалось проверить'}`,
  };
  if (label) label.textContent = map[s.state] || s.state;
  if (prog) prog.hidden = s.state !== 'downloading';
  if (bar) bar.style.width = `${s.percent || 0}%`;
  if (check) check.disabled = s.state === 'checking' || s.state === 'downloading';
  if (action) {
    action.hidden = !['available', 'downloaded'].includes(s.state);
    action.textContent = s.state === 'downloaded' ? 'Установить' : 'Скачать';
    action.disabled = false;
  }
}

async function initUpdates() {
  if (!window.musicAPI.getVersion) return;
  try {
    state.appVersion = await window.musicAPI.getVersion();
    setUpdateUI({ state: 'idle', installed: state.appVersion });
    window.musicAPI.onUpdateStatus?.((p) => setUpdateUI(p));
    $('#update-check')?.addEventListener('click', async () => {
      setUpdateUI({ state: 'checking' });
      const r = await window.musicAPI.checkForUpdates();
      if (r?.state === 'dev') setUpdateUI({ state: 'dev' });
      else if (r?.state === 'error') setUpdateUI({ state: 'error', message: r.message });
    });
    $('#update-action')?.addEventListener('click', async () => {
      if (updateState.state === 'available') {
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

initUpdates();
window.musicAPI.getSettings().then(({ libraryPath }) => loadLibrary(libraryPath));
