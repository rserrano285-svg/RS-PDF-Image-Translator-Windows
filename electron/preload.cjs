const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  saveTranslatedFile: (payload) => ipcRenderer.invoke('save-translated-file', payload),
  lensTranslate: (payload) => ipcRenderer.invoke('lens-translate', payload),
});
