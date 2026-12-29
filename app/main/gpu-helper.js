'use strict';
// A separate development Electron main process for one adapter. Only the spawning parent talks to it.
const { app } = require('electron');

if (app.isPackaged || !process.connected || typeof process.send !== 'function') {
  app.exit(1);
  return;
}

const LOST_PIN = 'The selected graphics card could not be verified. Select it again.';
const pending = new Map();
let state = 'waiting';
let runner;
let pinned;
const startup = setTimeout(() => close('The graphics card took too long to start.'), 45 * 1000);

function send(message) {
  return new Promise((resolve, reject) => {
    process.send(message, (err) => (err ? reject(err) : resolve()));
  });
}

async function close(error) {
  if (state === 'closed') return;
  state = 'closed';
  clearTimeout(startup);
  runner?.close();
  if (error && process.connected) {
    // Let the last IPC writes finish before app.exit, but never wait on a stuck parent.
    const deadline = setTimeout(() => app.exit(1), 1000);
    const replies = pending.size
      ? Array.from(pending, ([id, jobError]) => ({ type: 'error', id, error: jobError || error }))
      : [{ type: 'error', error }];
    await Promise.allSettled(replies.map(send));
    clearTimeout(deadline);
  }
  app.exit(error ? 1 : 0);
}

function gpuProcess() {
  const gpus = app.getAppMetrics().filter((m) => m.type === 'GPU');
  if (gpus.length !== 1 || !Number.isSafeInteger(gpus[0].pid) || gpus[0].pid <= 0) throw new Error(LOST_PIN);
  return gpus[0];
}

function checkProcess() {
  const { pid, creationTime } = gpuProcess();
  if (pid !== pinned.pid || creationTime !== pinned.creationTime) throw new Error(LOST_PIN);
}

async function init(adapter) {
  if (state !== 'waiting') throw new Error('The GPU helper is already started.');
  state = 'starting';
  if (typeof adapter?.key !== 'string' || !/^a[0-9a-fA-F]{16}$/.test(adapter.key) ||
      typeof adapter.luid !== 'string' || !/^-?\d{1,10},\d{1,10}$/.test(adapter.luid) ||
      app.commandLine.getSwitchValue('use-adapter-luid') !== adapter.luid) {
    throw new Error(LOST_PIN);
  }

  await app.whenReady();
  if (state === 'closed') return;
  runner = require('./gpu-runner').createGpuRunner({ pinned: true });
  const info = await runner.info();
  if (state === 'closed') return;
  if (info?.supported !== true) throw new Error(info?.reason || 'WebGPU is not available.');

  // Chromium silently uses the default card for a stale LUID. Names cannot distinguish identical cards.
  const { pid, creationTime } = gpuProcess();
  pinned = { pid, creationTime };
  const luid = await require('./gpu-adapters').activeLuid(pid);
  if (state === 'closed') return;
  if (luid !== adapter.luid) throw new Error(LOST_PIN);
  checkProcess();
  clearTimeout(startup);
  state = 'ready';
  await send({ type: 'ready', key: adapter.key });
}

async function run({ id, job }) {
  if (state !== 'ready') return send({ type: 'error', id, error: 'The GPU helper is not ready.' });
  if (pending.has(id)) throw new Error('Duplicate GPU job ID.');
  pending.set(id, null);
  checkProcess();
  let result;
  try {
    result = await runner.run(job);
  } catch (e) {
    pending.set(id, e.message || 'The GPU job failed.'); // Keep GPU_STOPPED verbatim for the host.
  }
  if (state === 'closed') return;
  checkProcess();
  const error = pending.get(id);
  pending.delete(id);
  await send(error ? { type: 'error', id, error } : { type: 'result', id, result });
}

app.on('window-all-closed', () => {}); // The runner closes its idle window.
app.on('child-process-gone', (_event, details) => {
  // Close the runner before its normal recovery can retry work in an unverified GPU process.
  if (details.type === 'GPU') close(LOST_PIN);
});
process.once('disconnect', () => close());
process.on('message', async (message) => {
  if (state === 'closed') return;
  try {
    if (message?.type === 'close') return close();
    if (message?.type === 'init') await init(message.adapter);
    if (message?.type === 'run') await run(message);
  } catch (e) {
    await close(e.message || 'The GPU helper failed.');
  }
});
