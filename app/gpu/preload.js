'use strict';
// Preload for the hidden GPU worker window (sandboxed, context-isolated). The page gets exactly:
//   fcGpu.onJob(fn)   fn({ id, job }) runs for every job from the main process (can be set once)
//   fcGpu.reply(msg)  sends { id, ok, result } or { id, ok: false, error, stopped } back
// Byte arrays in jobs and results are copied across (structured clone).
const { contextBridge, ipcRenderer } = require('electron');

let listener = null;
ipcRenderer.on('fc-gpu:job', (_event, msg) => {
  if (listener) listener(msg);
});

contextBridge.exposeInMainWorld('fcGpu', {
  onJob(fn) {
    if (listener || typeof fn !== 'function') throw new Error('onJob can only be set once');
    listener = fn;
  },
  reply(msg) {
    ipcRenderer.send('fc-gpu:reply', msg);
  },
});
