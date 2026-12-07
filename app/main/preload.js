'use strict';
// The only bridge between the UI page and the rest of the app: window.fc.call(method, params) and
// window.fc.on(event, callback). The main process checks every method against the contract allowlist.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fc', {
  call: (method, params) => ipcRenderer.invoke('fc:call', String(method), params ?? {}),
  on: (event, cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_e, name, data) => {
      if (name === event) cb(data);
    };
    ipcRenderer.on('fc:event', handler);
    return () => ipcRenderer.removeListener('fc:event', handler);
  },
});
