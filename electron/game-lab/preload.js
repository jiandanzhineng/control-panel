'use strict';
const { contextBridge, ipcRenderer } = require('electron');
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('lab', {
    command: (...args) => ipcRenderer.invoke('lab:command', ...args),
    listen: cb => ipcRenderer.on('lab:state', (_, data) => cb(data)),
  });
}
