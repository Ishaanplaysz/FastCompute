'use strict';
// Preload for the hidden relay window (app/main/relay-runner.js): hands the page its MessagePort to the engine.
// The page gets nothing else: no Node, no IPC.
const { ipcRenderer } = require('electron');

ipcRenderer.on('fc-relay:port', (e) => {
  window.postMessage('fc-relay:port', '*', e.ports);
});
