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
});
