const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('j3d', {
  discover: () => ipcRenderer.invoke('discover'),
  connect: address => ipcRenderer.invoke('connect', address),
});
