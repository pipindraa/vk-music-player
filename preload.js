'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('musicAPI', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  scanLibrary: (libraryPath) => ipcRenderer.invoke('library:scan', libraryPath),
  chooseFolder: () => ipcRenderer.invoke('library:choose'),
  openInExplorer: (filePath) => ipcRenderer.invoke('library:open-folder', filePath),
  getCover: (artist, title) => ipcRenderer.invoke('covers:get', artist, title),
  getLoudness: () => ipcRenderer.invoke('loudness:get'),
  setLoudness: (entries) => ipcRenderer.invoke('loudness:set', entries),
  getVersion: () => ipcRenderer.invoke('app:version'),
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
  vkPreview: () => ipcRenderer.invoke('vk:sync-preview'),
  vkSync: () => ipcRenderer.invoke('vk:sync'),
  vkSyncCovers: () => ipcRenderer.invoke('vk:sync-covers'),
  vkOpenAuth: () => ipcRenderer.invoke('vk:open-auth'),
  updateTokenGet: () => ipcRenderer.invoke('update:token-get'),
  updateTokenSet: (token) => ipcRenderer.invoke('update:token-set', token),
  updateTokenClear: () => ipcRenderer.invoke('update:token-clear'),
  openUpdateToken: () => ipcRenderer.invoke('update:open-token'),
  onVkSyncStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('vk:sync-status', listener);
    return () => ipcRenderer.removeListener('vk:sync-status', listener);
  },
  onVkLibraryChanged: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('vk:library-changed', listener);
    return () => ipcRenderer.removeListener('vk:library-changed', listener);
  },
});
