'use strict';
// Runs WebGPU compute jobs in a hidden, sandboxed Chromium window (app/gpu/gpu.html). Main process only.
//
//   const runner = createGpuRunner({ log });
//   await runner.info()                      -> { supported, name, vendor, architecture }
//   await runner.run({ demo: 'fractal' })    -> { image: 'data:image/png;base64,...', text, gpuSeconds }
//   await runner.run({ demo: 'speedtest' })  -> { text, gpuSeconds }
//   await runner.run({ type: 'custom', code, workgroups, passes, buffers })
//                                            -> { outputs: Uint8Array[], text, gpuSeconds }
//   runner.close()
//
// A custom job is the renter's own WGSL program (checked by checkJob in engine/gpu/protocol.js); its
// bytes travel as Uint8Arrays (structured clone), not base64. If the graphics card stops or freezes
// during it, run() throws GPU_STOPPED (protocol.js) so the host can count it.
//
// One job at a time (the rest wait in a queue). A job gets 60 s; after that, or if the worker
// crashes or freezes, its window is killed and the next job starts a fresh one. The window is
// created on first use and closed again after 2 idle minutes.
const crypto = require('node:crypto');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { app, BrowserWindow, session } = require('electron');
const { checkJob: checkCustomJob, GPU_STOPPED, ownBytes } = require('../../engine/gpu/protocol');

const GPU_DIR = path.join(__dirname, '..', 'gpu');
const JOB_TIMEOUT_MS = 60 * 1000;
const INFO_TIMEOUT_MS = 20 * 1000;
const LOAD_TIMEOUT_MS = 20 * 1000;
const IDLE_CLOSE_MS = 2 * 60 * 1000;
const MAX_WAITING = 8;
const MAX_IMAGE_CHARS = 6 * 1024 * 1024; // same limit as engine/gpu/protocol.js
const PNG_PREFIX = 'data:image/png;base64,';
const PARTITION = 'fc-gpu-worker'; // in-memory session, separate from the app UI
const AFTER_STOP_MS = 60 * 1000;
const GPU_RESTART_GAP_MS = 2 * 60 * 1000; // at most one GPU process restart this often
const GPU_RESTART_WAIT_MS = 3000;

function checkJob(job) {
  if (!job || typeof job !== 'object') throw new Error('Unknown GPU job.');
  if (job.type === 'custom') {
    const clean = checkCustomJob(job);
    return {
      type: 'custom',
      code: clean.code,
      workgroups: clean.workgroups,
      passes: clean.passes,
      buffers: clean.buffers.map((b) => (b.data ? { size: b.size, read: b.read, data: ownBytes(b.data) } : { size: b.size, read: b.read })),
    };
  }
  if (job.demo === 'fractal') {
    const size = job.size === undefined ? 768 : job.size;
    if (!Number.isInteger(size) || size < 64 || size > 1024 || size % 16 !== 0) throw new Error('Bad fractal size.');
    const view = job.view === undefined ? crypto.randomInt(1000) : job.view;
    if (!Number.isInteger(view) || view < 0 || view > 999) throw new Error('Bad fractal view.');
    return { demo: 'fractal', size, view };
  }
  if (job.demo === 'speedtest') return { demo: 'speedtest' };
  throw new Error('Unknown GPU job.');
}

function checkResult(r, job) {
  if (!r || typeof r !== 'object') throw new Error('The GPU worker sent a bad result.');
  const gpuSeconds = Number(r.gpuSeconds);
  if (!Number.isFinite(gpuSeconds) || gpuSeconds < 0) throw new Error('The GPU worker sent a bad result.');
  const out = { text: String(r.text || '').slice(0, 300), gpuSeconds };
  if (job.demo === 'fractal') {
    if (typeof r.image !== 'string' || !r.image.startsWith(PNG_PREFIX) || r.image.length > MAX_IMAGE_CHARS) {
      throw new Error('The GPU worker sent a bad picture.');
    }
    out.image = r.image;
  }
  if (job.type === 'custom') {
    const sizes = job.buffers.filter((b) => b.read).map((b) => b.size);
    if (!Array.isArray(r.outputs) || r.outputs.length !== sizes.length) throw new Error('The GPU worker sent a bad result.');
    out.outputs = r.outputs.map((o, i) => {
      const u = o instanceof ArrayBuffer ? new Uint8Array(o) : o;
      if (!(u instanceof Uint8Array) || u.byteLength !== sizes[i]) throw new Error('The GPU worker sent a bad result.');
      return ownBytes(u);
    });
  }
  return out;
}

function isInsideGpuDir(url) {
  if (!url.startsWith('file:')) return false;
  const file = path.resolve(fileURLToPath(url)).toLowerCase();
  const dir = path.resolve(GPU_DIR).toLowerCase();
  return file.startsWith(dir + path.sep);
}

function createGpuRunner({ log = () => {}, jobTimeoutMs = JOB_TIMEOUT_MS, pinned = false } = {}) {
  let slot = null; // { win, ready: Promise } for the live worker window
  let current = null; // { id, resolve, reject } for the job inside the window right now
  let queue = Promise.resolve();
  let waiting = 0;
  let closed = false;
  let idleTimer = null;
  let infoCache = null;
  let nextId = 1;
  let sessionReady = false;
  let lastStop = 0; // when a job last stopped or froze the graphics card / the worker
  let lastGpuRestart = 0;

  function workerSession() {
    const ses = session.fromPartition(PARTITION);
    if (!sessionReady) {
      sessionReady = true;
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      ses.webRequest.onBeforeRequest((details, callback) => {
        let ok = false;
        try {
          ok = isInsideGpuDir(details.url);
        } catch {
          ok = false;
        }
        if (!ok) log(`gpu worker: blocked request to ${details.url.slice(0, 80)}`);
        callback({ cancel: !ok });
      });
    }
    return ses;
  }

  // Closes the worker window; the running job (if any) fails with `reason`. kill = the renderer
  // may be stuck, so end its process first. stopped = the GPU (or the worker) stopped or froze.
  function dropWindow(reason, kill = false, stopped = false) {
    const s = slot;
    slot = null;
    s?.priority?.close();
    if (current) {
      const c = current;
      current = null;
      const err = new Error(reason || 'The GPU worker was closed.');
      if (stopped) err.stopped = true;
      c.reject(err);
    }
    if (s && !s.win.isDestroyed()) {
      if (kill) {
        try {
          s.win.webContents.forcefullyCrashRenderer();
        } catch {
          // already gone
        }
      }
      s.win.destroy();
    }
  }

  function openWindow() {
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      skipTaskbar: true,
      focusable: false,
      title: 'FastCompute GPU worker',
      webPreferences: {
        preload: path.join(GPU_DIR, 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        session: workerSession(),
        backgroundThrottling: false,
        devTools: false,
        disableDialogs: true,
        spellcheck: false,
      },
    });
    const s = { win, ready: null };
    const wc = win.webContents;
    s.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('The GPU worker did not start.'));
        if (slot === s) dropWindow('The GPU worker did not start.', true);
      }, LOAD_TIMEOUT_MS);
      s.markReady = () => {
        clearTimeout(timer);
        resolve();
      };
      s.markFailed = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
    s.ready.catch(() => {});

    const fail = (reason, kill = false, stopped = false) => {
      if (slot !== s) return;
      log(`gpu worker: ${reason}`);
      s.markFailed(new Error(reason));
      dropWindow(reason, kill, stopped);
    };
    wc.on('render-process-gone', (_e, details) => fail(`The GPU worker stopped (${details.reason}).`, false, true));
    wc.on('unresponsive', () => fail('The GPU worker froze.', true, true));
    wc.on('did-fail-load', (_e, code, desc) => fail(`The GPU worker did not load (${desc || code}).`));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('console-message', (e) => {
      if (e.level === 'warning' || e.level === 'error') log(`gpu worker ${e.level}: ${e.message}`);
    });
    wc.ipc.on('fc-gpu:reply', (_e, msg) => {
      if (slot !== s || !msg || typeof msg !== 'object') return;
      if (msg.id === 'ready') {
        s.markReady();
        return;
      }
      if (!current || msg.id !== current.id) return;
      const c = current;
      current = null;
      if (msg.ok) {
        c.resolve(msg.result);
      } else {
        const err = new Error(String(msg.error || 'The GPU job failed.').slice(0, 300));
        if (msg.stopped === true) err.stopped = true;
        if (msg.gpuGone === true) err.gpuGone = true;
        c.reject(err);
      }
    });
    win.on('closed', () => {
      if (slot === s) {
        s.markFailed(new Error('The GPU worker was closed.'));
        dropWindow('The GPU worker was closed.');
      }
    });

    slot = s;
    win.loadFile(path.join(GPU_DIR, 'gpu.html')).catch((e) => fail(`The GPU worker did not load (${e.code || 'error'}).`));
    return s;
  }

  function scheduleIdleClose() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!current && waiting === 0 && slot) dropWindow();
    }, IDLE_CLOSE_MS);
  }

  async function exec(job, timeoutMs) {
    clearTimeout(idleTimer);
    if (closed) throw new Error('The GPU runner is closed.');
    await app.whenReady();
    if (closed) throw new Error('The GPU runner is closed.');
    const s = slot || openWindow();
    try {
      await s.ready;
      if (slot === s && process.platform === 'win32' && job.type !== 'info') {
        s.priority ||= require('./gpu-adapters').createGpuPriority(app, log, pinned);
        await s.priority.begin();
      }
      if (slot !== s) throw new Error('The GPU worker was closed.');
      const id = nextId++;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (current && current.id === id) {
            log(`gpu worker: job ${id} timed out`);
            dropWindow('The GPU took too long and was stopped.', true, true);
          }
        }, timeoutMs);
        current = {
          id,
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            if (e && e.stopped) lastStop = Date.now();
            reject(e);
          },
        };
        // right after a stop, the worker treats a failing new device as "the graphics card was reset" (see attempt)
        const recent = Date.now() - lastStop < AFTER_STOP_MS;
        s.win.webContents.send('fc-gpu:job', { id, job: recent ? { ...job, afterStop: true } : job });
      });
    } finally {
      await s.priority?.end();
      if (!closed) scheduleIdleClose();
    }
  }

  function enqueue(job, timeoutMs) {
    if (closed) return Promise.reject(new Error('The GPU runner is closed.'));
    if (waiting >= MAX_WAITING) return Promise.reject(new Error('The GPU is busy. Try again in a moment.'));
    waiting++;
    const task = queue.then(() => exec(job, timeoutMs));
    queue = task.catch(() => {});
    return task.finally(() => {
      waiting--;
    });
  }

  // After Windows reset the graphics card (a step of a program ran too long), Chromium's GPU process
  // keeps the old, removed device and no new one can be made (measured on Electron 45 / Intel Arc).
  // Ending the GPU process fixes it: Chromium starts a new one by itself.
  async function restartGpuProcess() {
    if (Date.now() - lastGpuRestart < GPU_RESTART_GAP_MS) return false;
    const gpu = app.getAppMetrics().find((m) => m.type === 'GPU');
    if (!gpu) return false;
    lastGpuRestart = Date.now();
    log(`restarting the GPU process (${gpu.pid}): the graphics card was reset`);
    dropWindow('The GPU worker was closed.');
    try {
      process.kill(gpu.pid);
    } catch (e) {
      log(`could not end the GPU process: ${e.message}`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, GPU_RESTART_WAIT_MS));
    return true;
  }

  // Runs a job; if the worker finds the graphics card was reset under it, starts a new GPU process
  // and tries once more.
  async function attempt(job, timeoutMs, mapError = (e) => e) {
    try {
      return await enqueue(job, timeoutMs);
    } catch (e) {
      // A replacement GPU process has not proved its adapter identity.
      if (pinned || !(e && e.gpuGone) || !(await restartGpuProcess())) throw mapError(e);
    }
    try {
      return await enqueue(job, timeoutMs);
    } catch (e) {
      throw mapError(e);
    }
  }

  async function friendlyName(r) {
    if (r.description) return r.description;
    try {
      const g = await app.getGPUInfo('basic');
      const devices = Array.isArray(g && g.gpuDevice) ? g.gpuDevice : [];
      const dev = devices.find((d) => d.active) || devices[0];
      if (dev && typeof dev.deviceString === 'string' && dev.deviceString.trim()) return dev.deviceString.trim();
    } catch {
      // fall through
    }
    const vendor = r.vendor ? r.vendor[0].toUpperCase() + r.vendor.slice(1) : 'GPU';
    return r.architecture ? `${vendor} ${r.architecture}` : vendor;
  }

  async function info() {
    if (infoCache && (infoCache.value.supported || Date.now() - infoCache.at < 60 * 1000)) return infoCache.value;
    let value;
    try {
      const r = await attempt({ type: 'info' }, INFO_TIMEOUT_MS);
      value = r && r.supported
        ? { supported: true, name: await friendlyName(r), vendor: r.vendor || null, architecture: r.architecture || null }
        : { supported: false, name: null, reason: String((r && r.reason) || 'WebGPU is not available') };
    } catch (e) {
      log(`gpu info: ${e.message}`);
      value = { supported: false, name: null, reason: e.message };
    }
    infoCache = { at: Date.now(), value };
    return value;
  }

  async function run(job) {
    const clean = checkJob(job);
    // for the renter's own programs, every stop or freeze gets the same plain message (the host counts them)
    const r = await attempt(clean, jobTimeoutMs, (e) => (clean.type === 'custom' && e && e.stopped ? new Error(GPU_STOPPED) : e));
    return checkResult(r, clean);
  }

  function close() {
    closed = true;
    clearTimeout(idleTimer);
    dropWindow('The GPU runner is closed.');
  }

  return { info, run, close };
}

module.exports = { createGpuRunner };
