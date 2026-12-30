'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('musicAPI', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  scanLibrary: (libraryPath) => ipcRenderer.invoke('library:scan', libraryPath),
  chooseFolder: () => ipcRenderer.invoke('library:choose'),
  openInExplorer: (filePath) => ipcRenderer.invoke('library:open-folder', filePath),
  deleteTrack: (filePath, key) => ipcRenderer.invoke('library:delete-track', { filePath, key }),
  getCover: (artist, title) => ipcRenderer.invoke('covers:get', artist, title),
  getPlaylistCover: (name) => ipcRenderer.invoke('covers:playlist', name),
  setCover: (artist, title) => ipcRenderer.invoke('covers:set', artist, title),
  resetCover: (artist, title) => ipcRenderer.invoke('covers:reset', artist, title),
  isManualCover: (artist, title) => ipcRenderer.invoke('covers:manual', artist, title),
  setMini: (enabled) => ipcRenderer.invoke('window:set-mini', enabled),
  setTitlebar: (options) => ipcRenderer.invoke('window:set-titlebar', options),
  getLoudness: () => ipcRenderer.invoke('loudness:get'),
  setLoudness: (entries) => ipcRenderer.invoke('loudness:set', entries),
  dedupeLibrary: (options) => ipcRenderer.invoke('library:dedupe', options),
  getVersion: () => ipcRenderer.invoke('app:version'),
  playlistsState: () => ipcRenderer.invoke('playlists:state'),
  playlistsSetEditable: (names) => ipcRenderer.invoke('playlists:editable', names),
  createPlaylist: (name) => ipcRenderer.invoke('playlists:create', name),
  renamePlaylist: (oldName, newName) => ipcRenderer.invoke('playlists:rename', oldName, newName),
  removePlaylist: (name) => ipcRenderer.invoke('playlists:remove', name),
  reorderPlaylists: (names) => ipcRenderer.invoke('playlists:reorder', names),
  getKnownDurations: () => ipcRenderer.invoke('stats:durations'),
  addToPlaylist: (name, keys) => ipcRenderer.invoke('playlists:add', name, keys),
  pickAudioFiles: () => ipcRenderer.invoke('playlists:pick-files'),
  addFilesToPlaylist: (name, filePaths) => ipcRenderer.invoke('playlists:add-files', name, filePaths),
  removeFromPlaylist: (name, keys) => ipcRenderer.invoke('playlists:remove-track', name, keys),
  addToMyMusic: (keys) => ipcRenderer.invoke('my-music:add', keys),
  removeFromMyMusic: (keys) => ipcRenderer.invoke('my-music:remove', keys),
  vkAndroidLogin: (payload) => ipcRenderer.invoke('vk:android-login', payload),
  vkAndroidState: () => ipcRenderer.invoke('vk:android-state'),
  vkAndroidCaptcha: (sid) => ipcRenderer.invoke('vk:android-captcha', sid),
  vkMix: (payload) => ipcRenderer.invoke('vk:mix', payload),
  vkMixTrack: (track) => ipcRenderer.invoke('vk:mix-track', track),
  vkMixSave: (track) => ipcRenderer.invoke('vk:mix-save', track),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openReleases: () => ipcRenderer.invoke('update:open-releases'),
  onUpdateStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('update:status', listener);
    return () => ipcRenderer.removeListener('update:status', listener);
  },
  vkSetToken: (token) => ipcRenderer.invoke('vk:token-set', token),
  vkClearToken: () => ipcRenderer.invoke('vk:token-clear'),
  vkLogin: () => ipcRenderer.invoke('vk:login'),
  vkLoginCancel: () => ipcRenderer.invoke('vk:login-cancel'),
  vkLogout: () => ipcRenderer.invoke('vk:logout'),
  vkPreview: () => ipcRenderer.invoke('vk:sync-preview'),
  vkPlaylists: () => ipcRenderer.invoke('vk:playlists'),
  vkSync: (options) => ipcRenderer.invoke('vk:sync', options),
  vkSyncCancel: () => ipcRenderer.invoke('vk:sync-cancel'),
  vkSyncCovers: () => ipcRenderer.invoke('vk:sync-covers'),
  vkOpenAuth: () => ipcRenderer.invoke('vk:open-auth'),
  vkRestoreAccess: (url) => ipcRenderer.invoke('vk:restore-access', url),
  vkRecheck: () => ipcRenderer.invoke('vk:recheck'),
  updateTokenGet: () => ipcRenderer.invoke('update:token-get'),
  updateTokenSet: (token) => ipcRenderer.invoke('update:token-set', token),
  updateTokenClear: () => ipcRenderer.invoke('update:token-clear'),
  openUpdateToken: () => ipcRenderer.invoke('update:open-token'),
  onVkSyncStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('vk:sync-status', listener);
    return () => ipcRenderer.removeListener('vk:sync-status', listener);
  },
  onVkLoginStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('vk:login-status', listener);
    return () => ipcRenderer.removeListener('vk:login-status', listener);
  },
  onVkLibraryChanged: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('vk:library-changed', listener);
    return () => ipcRenderer.removeListener('vk:library-changed', listener);
  },
});
