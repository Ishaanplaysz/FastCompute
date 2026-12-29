'use strict';
// The development app owns one separate Electron helper per opted-in extra graphics card.
// Chromium silently falls back to the default card for a stale LUID, so never dispatch on
// the strength of the command line alone: the helper must confirm its own GPU process first.
const path = require('node:path');
const { ownBytes } = require('../../engine/gpu/protocol');

const MAX_EXTRAS = 7;
const MAX_JOBS = 3; // same as GpuHost
const PRIMARY_CHANGED = 'The primary graphics card changed or could not be verified. Check the graphics cards again.';
const CARD_CHANGED = 'The selected graphics card changed or is not available. Check the graphics cards again.';
const CLOSED = 'The GPU pool is closed.';
const STOPPED = 'The graphics card helper stopped.';

const publicCard = ({ key, name }) => ({ key, name });
const sameCard = (a, b) => a && b && a.key === b.key && a.name === b.name && a.luid === b.luid
  && a.vendorId === b.vendorId && a.deviceId === b.deviceId;
const sameProcess = (a, b) => a.pid === b.pid && a.creationTime === b.creationTime;
const pciId = (id) => Number.isInteger(id) && id > 0 && id < 0xffff;

function hardware(a, all) {
  if (typeof a?.key !== 'string' || !/^a[0-9a-f]{16}$/.test(a.key)
    || typeof a.luid !== 'string' || !/^(?:0|-?[1-9]\d{0,9}),(?:0|[1-9]\d{0,9})$/.test(a.luid)
    || typeof a.name !== 'string' || !a.name.trim() || a.software || a.isSoftware
    || !pciId(a.vendorId) || a.vendorId === 0x1414 || !pciId(a.deviceId)
    || /\b(?:software|warp|swiftshader|llvmpipe|microsoft basic)\b/i.test(a.name)) return false;
  const [high, low] = a.luid.split(',').map(Number);
  if (high < -2147483648 || high > 2147483647 || low > 4294967295 || (!high && !low)) return false;
  // Identical model names are fine. Neither identifier may refer to two rows.
  return all.filter((b) => b?.key === a.key || b?.luid === a.luid).length === 1;
}

function createGpuPool({
  app, log = () => {}, onLost = () => {}, spawn = require('node:child_process').spawn,
  listAdapters = require('./gpu-adapters').listAdapters, activeLuid = require('./gpu-adapters').activeLuid,
  probeTimeoutMs = 15000, startTimeoutMs = 65000, jobTimeoutMs = 85000, stopTimeoutMs = 2000,
}) {
  const slots = new Map();
  let listed = null, probing = null, closed = false, nextId = 1;

  function gpuProcess() {
    const gpus = app.getAppMetrics().filter((m) => m.type === 'GPU');
    if (gpus.length !== 1 || !Number.isSafeInteger(gpus[0].pid) || gpus[0].pid <= 0) throw new Error(PRIMARY_CHANGED);
    const { pid, creationTime } = gpus[0];
    return { pid, creationTime };
  }

  async function discover() {
    const gpu = gpuProcess();
    const [rows, luid] = await Promise.all([listAdapters(), activeLuid(gpu.pid)]);
    if (!sameProcess(gpu, gpuProcess())) throw new Error(PRIMARY_CHANGED);
    const cards = rows.filter((a) => hardware(a, rows)).map(({ key, name, luid, vendorId, deviceId }) =>
      ({ key, name, luid, vendorId, deviceId }));
    const primary = cards.find((a) => a.luid === luid);
    if (!primary) throw new Error(PRIMARY_CHANGED);
    const extras = cards.filter((a) => a !== primary).slice(0, MAX_EXTRAS);
    return { gpu, primary, extras: new Map(extras.map((a) => [a.key, a])) };
  }

  // Once the primary is uncertain, none of the old opt-ins can still be trusted.
  function revoke(error) {
    listed = null;
    for (const s of slots.values()) stop(s, error);
  }

  const processGone = (_event, details) => {
    if (details.type === 'GPU') revoke(new Error(PRIMARY_CHANGED));
  };
  app.on?.('child-process-gone', processGone);

  // Simultaneous opt-ins can share a probe, but never reuse a completed one.
  async function probe() {
    if (closed) throw new Error(CLOSED);
    if (!probing) {
      const check = Promise.withResolvers();
      const timer = setTimeout(() => check.reject(new Error('Checking the graphics cards timed out.')), probeTimeoutMs);
      probing = check;
      check.result = check.promise.then((current) => {
        if (closed) throw new Error(CLOSED);
        if (listed && (!sameProcess(listed.gpu, current.gpu) || !sameCard(listed.primary, current.primary))) {
          throw new Error(PRIMARY_CHANGED);
        }
        return current;
      }).catch((error) => {
        revoke(error);
        throw error;
      }).finally(() => {
        clearTimeout(timer);
        probing = null;
      });
      discover().then(check.resolve, check.reject);
    }
    const current = await probing.result;
    for (const s of slots.values()) {
      if (!sameCard(s.adapter, current.extras.get(s.adapter.key))) stop(s, new Error(CARD_CHANGED));
    }
    return current;
  }

  async function list() {
    const current = await probe();
    if (closed) throw new Error(CLOSED);
    listed = current;
    return Array.from(listed.extras.values(), publicCard);
  }

  function stop(s, error, exited = false) {
    if (!s.stopping) {
      s.stopping = true;
      if (s.ready && !s.disabled && !closed) onLost(s.adapter.key);
      clearTimeout(s.timer);
      s.start.reject(error);
      for (const job of s.jobs.values()) {
        clearTimeout(job.timer);
        job.reject(error);
      }
      s.jobs.clear();
      if (s.child && !exited) {
        // Only signal the ChildProcess we spawned. Keep the key and profile reserved until
        // exit, even if the grace period ends and Windows cannot confirm termination.
        s.timer = setTimeout(() => {
          try { s.child.kill('SIGKILL'); } catch (e) { log(`GPU helper: ${e.message}`); }
          s.done.resolve();
        }, stopTimeoutMs);
        if (s.child.connected) {
          try {
            s.child.send({ type: 'close' }, () => {});
            s.child.disconnect();
          } catch { /* already disconnected */ }
        }
      }
    }
    if (!s.child || exited) {
      clearTimeout(s.timer);
      if (slots.get(s.adapter.key) === s) slots.delete(s.adapter.key);
      s.done.resolve();
    }
    return s.done.promise;
  }

  function send(s, message) {
    const failed = (e) => {
      if (!e || s.stopping) return;
      log(`GPU helper: ${e.message}`);
      stop(s, new Error(STOPPED));
    };
    try { s.child.send(message, failed); } catch (e) { failed(e); }
  }

  async function receive(s, msg) {
    if (s.stopping || !msg) return;
    // Keep GPU_STOPPED verbatim: the host counts these to protect the whole PC.
    const error = msg.type === 'error' ? new Error(String(msg.error || 'The GPU job failed.')) : null;
    if (error && msg.id == null) throw error;
    if (msg.type === 'ready') {
      if (msg.key !== s.adapter.key || s.confirmed) throw new Error(CARD_CHANGED);
      s.confirmed = true;
      await probe(); // a cold helper start can take several seconds
      if (s.stopping) return;
      clearTimeout(s.timer);
      s.ready = true;
      s.start.resolve(publicCard(s.adapter));
      return;
    }
    const job = s.jobs.get(msg.id);
    if (!job || (!error && msg.type !== 'result')) return;
    // Child IPC can return an unaligned view into the serialized message.
    if (!error && Array.isArray(msg.result?.outputs)) msg.result.outputs = msg.result.outputs.map(ownBytes);
    s.jobs.delete(msg.id);
    clearTimeout(job.timer);
    if (error) job.reject(error);
    else job.resolve(msg.result);
  }

  async function start(s) {
    await probe();
    if (s.stopping) return;
    const profile = path.join(app.getPath('userData'), 'gpu-helpers', s.adapter.key);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/i.test(key)) delete env[key];
    const child = spawn(process.execPath, [
      path.join(__dirname, 'gpu-helper.js'), `--use-adapter-luid=${s.adapter.luid}`, `--user-data-dir=${profile}`,
    ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true, env });
    s.child = child;
    const ended = () => stop(s, new Error(STOPPED), true);
    child.once('exit', ended);
    child.once('close', ended);
    child.once('disconnect', () => stop(s, new Error(STOPPED)));
    child.on('error', (e) => {
      log(`GPU helper: ${e.message}`);
      stop(s, new Error(STOPPED));
    });
    child.on('message', (msg) => receive(s, msg).catch((e) => stop(s, e)));
    send(s, { type: 'init', adapter: s.adapter });
  }

  async function enable(key) {
    if (closed) throw new Error(CLOSED);
    const adapter = listed?.extras.get(key);
    if (!adapter) throw new Error(CARD_CHANGED);
    const existing = slots.get(key);
    if (existing) {
      if (existing.ready && !existing.stopping) await probe();
      if (existing.stopping) throw new Error(STOPPED);
      return existing.start.promise;
    }
    if (slots.size >= MAX_EXTRAS || [...slots.values()].some((s) => s.adapter.luid === adapter.luid)) {
      throw new Error('The GPU is busy. Try again in a moment.');
    }
    const s = { adapter, gpu: listed.gpu, start: Promise.withResolvers(), done: Promise.withResolvers(), jobs: new Map() };
    slots.set(key, s);
    s.timer = setTimeout(() => stop(s, new Error('The graphics card took too long to start.')), startTimeoutMs);
    start(s).catch((e) => stop(s, e));
    return s.start.promise;
  }

  async function run(key, job) {
    if (closed) throw new Error(CLOSED);
    const s = slots.get(key);
    if (!s?.ready || s.stopping) throw new Error('The selected graphics card is not enabled.');
    try {
      if (!sameProcess(s.gpu, gpuProcess())) throw new Error(PRIMARY_CHANGED);
    } catch (e) {
      revoke(e);
      throw e;
    }
    if (s.jobs.size >= MAX_JOBS) throw new Error('The GPU is busy. Try again in a moment.');
    const id = nextId++;
    const pending = Promise.withResolvers();
    pending.timer = setTimeout(() => stop(s, new Error('The GPU took too long and was stopped.')), jobTimeoutMs);
    s.jobs.set(id, pending);
    send(s, { type: 'run', id, job });
    return pending.promise;
  }

  async function disable(key) {
    const s = slots.get(key);
    if (!s) return;
    s.disabled = true;
    await stop(s, new Error('The graphics card was disabled.'));
  }

  async function close() {
    closed = true;
    app.off?.('child-process-gone', processGone);
    listed = null;
    probing?.reject(new Error(CLOSED));
    await Promise.all(Array.from(slots.values(), (s) => stop(s, new Error(CLOSED))));
  }

  return { list, enable, disable, run, close };
}

module.exports = { createGpuPool };
