'use strict';
// The only bridge between the UI page and the rest of the app: window.fc.call(method, params) and
// window.fc.on(event, callback). The main process checks every method against the contract allowlist.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('fc', {
  call: (method, params) => ipcRenderer.invoke('fc:call', String(method), params ?? {}),
  // Files the person dropped on "My safe files". Their paths go only to the main process, the page never sees them.
  dropFiles: (files) => ipcRenderer.invoke('fc:drop-files', Array.from(files || []).slice(0, 100).map((f) => webUtils.getPathForFile(f))),
  // App windows (not the engine): openBoot / openComputer / close, see app/main/main.js
  window: (op, args) => ipcRenderer.invoke('fc:window', String(op), args ?? {}),
  on: (event, cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_e, name, data) => {
      if (name === event) cb(data);
    };
    ipcRenderer.on('fc:event', handler);
    return () => ipcRenderer.removeListener('fc:event', handler);
  },
});
