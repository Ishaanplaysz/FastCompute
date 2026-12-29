'use strict';
// Services the engine needs from its surroundings: the Electron app (through the utility-process
// message port), or nothing when it runs headless (tests, CLI-only).
const { spawn } = require('node:child_process');

function createStandaloneBridge({ log = () => {} } = {}) {
  return {
    async openExternal(url) {
      log(`open: ${url}`);
      if (process.env.FASTCOMPUTE_NO_BROWSER) return;
      spawn('cmd.exe', ['/c', 'start', '', url.replace(/&/g, '^&')], { windowsHide: true, detached: true }).unref();
    },
    async pickFolder() { return null; },
    async pickFiles() { return []; },
    async pickSaveFile() { return null; },
    async openPath(p) {
      spawn('explorer.exe', [p], { detached: true }).unref();
    },
    async showItem(p) {
      spawn('explorer.exe', ['/select,', p], { detached: true }).unref();
    },
    protector: null,
    async gpuRun() { throw new Error('GPU jobs need the FastCompute app window'); },
    async gpuInfo() { return { supported: false, name: null }; },
    async checkGpuPv() { throw new Error('Check GPU sharing in the FastCompute desktop app.'); },
    async enableGpuPv() { throw new Error('Set up GPU-PV in the FastCompute desktop app.'); },
    async setLoginItem() {},
    async openMail(url) {
      log(`mail: ${url}`);
      if (process.env.FASTCOMPUTE_NO_BROWSER) return;
      spawn('cmd.exe', ['/c', 'start', '', url.replace(/&/g, '^&')], { windowsHide: true, detached: true }).unref();
    },
    // Headless: runs the installer and ends this process (the installer replaces the app files).
    async installUpdate({ installer }) {
      log(`installing update ${installer}`);
      spawn(installer, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/UPDATE=1'], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => process.exit(0), 500);
    },
    // Headless copies never change their own code (hotfixes are for the installed app).
    async restartForHotfix({ number }) {
      log(`hotfix ${number} is ready, but only the installed app puts hotfixes in`);
    },
  };
}

// Inside Electron: requests go to the main process as {type:'bridge', id, op, args}.
function createParentPortBridge(port) {
  let nextId = 1;
  const pending = new Map();
  port.on('message', (e) => {
    const msg = e.data;
    if (!msg || msg.type !== 'bridge-result') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  });
  const call = (op, args = {}, timeoutMs = 10 * 60 * 1000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${op} timed out`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    port.postMessage({ type: 'bridge', id, op, args });
  });
  return {
    openExternal: (url) => call('openExternal', { url }),
    pickFolder: (opts) => call('pickFolder', opts),
    pickFiles: (opts) => call('pickFiles', opts),
    pickSaveFile: (opts) => call('pickSaveFile', opts),
    openPath: (p) => call('openPath', { path: p }),
    showItem: (p) => call('showItem', { path: p }),
    protector: {
      protect: (text) => call('protect', { text }, 15000),
      unprotect: (blob) => call('unprotect', { blob }, 15000),
    },
    gpuRun: (job, unit) => unit === undefined
      ? call('gpuRun', job, 5 * 60 * 1000)
      : call('gpuRunAdapter', { key: unit, job }, 5 * 60 * 1000),
    gpuInfo: () => call('gpuInfo', {}, 30000),
    checkGpuPv: () => call('checkGpuPv', {}, 40000),
    enableGpuPv: () => call('enableGpuPv'),
    gpuAdapters: () => call('gpuAdapters', {}, 30000),
    gpuAdapter: (key, enabled) => call('gpuAdapter', { key, enabled }, 75000),
    setLoginItem: (enabled) => call('setLoginItem', { enabled }),
    openMail: (url) => call('openMail', { url }),
    installUpdate: ({ installer, version }) => call('installUpdate', { installer, version }, 30000),
    restartForHotfix: ({ number }) => call('restartForHotfix', { number }, 30000),
    // The private relay: the app opens its hidden WebRTC window and sends us a MessagePort to it ({ type: 'relay-port' }).
    relayStart: () => call('relayStart', {}, 20000),
  };
}

module.exports = { createStandaloneBridge, createParentPortBridge };
