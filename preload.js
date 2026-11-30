const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('musicAPI', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  scanLibrary: (libraryPath) => ipcRenderer.invoke('library:scan', libraryPath),
  chooseFolder: () => ipcRenderer.invoke('library:choose'),
  openInExplorer: (filePath) => ipcRenderer.invoke('library:open-folder', filePath),
  getVersion: () => ipcRenderer.invoke('app:version'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('update:status', listener);
    return () => ipcRenderer.removeListener('update:status', listener);
  },
});
