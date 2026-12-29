'use strict';
// The host side of "an Ubuntu PC that people rent here gets my graphics card" (HCS_GPU): what the Share tab shows, the one
// Yes from Windows, and making the Ubuntu images. Windows lends every graphics card it can share, so they count as one set.
// With Ubuntu 26.04 the card is ready for renters. The other Ubuntus (GPU_PC_SYSTEMS) follow quietly after it.
const os = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { readJson, writeJson } = require('../util');
const { BIOS_OFF } = require('../vm/gpu-service');
const { GPU_PC_SYSTEMS } = require('./common');

const FIRST = 'ubuntu2604';
const MIN_FREE_MEM = 6 * 1024 ** 3; // for an image that nobody waits for (as for the real Ubuntu Desktops in host.js)
const STARTING = 'FastCompute is still starting. Try again in a moment.';
const SHARE_FIRST = 'Share your PC and your graphics card with the same friend first.';
const SHARE_BOTH = 'Share your PC and your graphics card first. Pick the same people for both.';
const IN_USE = 'Your graphics card is in a rented PC right now. Try again when that PC is off.';
const NOT_SURE = "FastCompute couldn't check if this is safe on your PC. For now, only a friend can use your graphics card.";
const SAFE_MS = 10 * 60_000;
const UNSURE_MS = 60_000; // (Windows Update often needs some minutes for its first answer)
const FAILED = "Getting the graphics card ready didn't work. Restart your PC, then try again.";
const OFFLINE = 'Could not get the graphics card ready. Check your internet, then try again.';
const NEEDS = {
  windows: "Your Windows can't lend its graphics card to other PCs. Update Windows, then try again.",
  'no-gpu': "Windows can't lend this graphics card to other PCs. Update your graphics driver, then try again.",
};
const failText = ({ message, code, cause } = {}) => (
  /internet|network|https?:|not the expected file|fetch failed|socket|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/i
    .test(`${String(message).split('\n')[0]} ${code} ${cause?.code}`) ? OFFLINE : FAILED);

const bootedAt = () => Date.now() - os.uptime() * 1000;

class GpuPcs {
  constructor(host) {
    this.host = host;
    this.service = require('../vm/gpu-service'); // (tests replace these three)
    this.image = require('../vm/gpu-image');
    this.systems = GPU_PC_SYSTEMS;
    this.looking = null;
    this.checking = null;
    this.asking = false;
    this.stop();
  }

  stop() {
    this.stopBuild?.abort();
    this.stopBuild = null;
    this.percent = null; // of the Ubuntu 26.04 image being made
    this.why = null; // why the last try failed
    this.skip = new Set(); // the other Ubuntus that didn't work out: tried again when the app opens again
    this.seen = null; // { probe, status } of the Windows helper, and off: virtualization is switched off in the BIOS
    this.looked = false; // since both were shared with the same people
    this.safe = null; // is it safe to lend the card to strangers? { ok, problem, text }
    this.safeAt = 0;
    this.kept = null;
  }

  // Tests and live trials bring their own helper and images: one folder (Ubuntu 26.04), or { ubuntu2604: folder, ... }.
  get given() {
    const { hcsGpuPipe, hcsGpuHelper } = this.host.engine.config || {};
    return !!(hcsGpuPipe && hcsGpuHelper && this.ownImages);
  }

  get ownImages() {
    const own = this.host.engine.config?.hcsGpuImage || null;
    return typeof own === 'string' ? { [FIRST]: own } : own;
  }

  // What engine/vm/hcs-pc.js needs to start one.
  async settings(system = FIRST) {
    const { hcsGpuPipe, hcsGpuHelper } = this.host.engine.config;
    return {
      helper: {
        pipe: hcsGpuPipe || this.service.pipeName(await this.service.userSid()),
        exe: hcsGpuHelper || this.service.helperExe(),
      },
      image: this.ownImages?.[system] || this.image.dir(system),
    };
  }

  // Kept on this PC: { wanted: the person pressed Set up, restart: when Windows had started before the restart it needs }
  saved() {
    this.kept ??= readJson(this.host.engine.profile.path('gpu-pc.json'), {}) || {};
    return this.kept;
  }

  save(v) {
    this.kept = v;
    writeJson(this.host.engine.profile.path('gpu-pc.json'), v);
  }

  // Windows often asks for a restart after the set-up although everything works already. Then the mark goes for good.
  restartFirst() {
    const { restart } = this.saved();
    if (this.seen?.off || !Number.isFinite(restart) || Math.abs(restart - bootedAt()) >= 60_000) return false;
    if (!this.worksNow()) return true;
    try {
      this.save({ ...this.saved(), restart: null });
    } catch (e) {
      this.host.log(`graphics card setup: ${e.message}`);
    }
    return false;
  }

  /** The helper runs, and sharing this PC doesn't need the restart either. */
  worksNow() {
    return this.serviceOk() && !this.impossible() && !this.host.engine.minipcNeedsWhpx?.();
  }

  /** Looks at Windows and the helper. It asks the person nothing and doesn't use the helper's pipe. */
  look() {
    if (this.given) return Promise.resolve();
    this.looking ??= Promise.all([this.service.probe(), this.service.status()])
      .catch((e) => {
        this.host.log(`graphics card check: ${e.message}`);
        return [{ ok: false }, {}];
      })
      .then(async ([probe, status]) => {
        const off = await this.biosOff(probe, status);
        this.looking = null;
        if (!this.host.started) return;
        this.seen = { probe, status, off };
        if (off) this.why = BIOS_OFF;
        this.looked = this.host.gpuPcShared();
        this.goOn();
        this.host.emit('changed');
      });
    return this.looking;
  }

  /** Asked again before each stranger's PC gets the card, and while it is open to everyone. Only a clear yes is a yes. */
  checkStrangers() {
    this.checking ??= (async () => this.service.strangerSafety())().catch(() => null).then((said) => {
      const ok = said?.ok === true;
      const safe = { ok, problem: ok ? null : said?.problem || 'unknown', text: ok ? null : said?.text || NOT_SURE };
      const changed = !isDeepStrictEqual(safe, this.safe);
      this.checking = null;
      this.safe = safe;
      this.safeAt = Date.now();
      if (changed) this.host.emit('changed');
      return safe;
    });
    return this.checking;
  }

  // Both are open to everyone, but strangers can't get the card now. (A PC that has it already keeps it.)
  get unsafe() {
    return this.host.gpuPcShared() === 'all' && this.safe?.ok !== true;
  }

  // Asked only while someone wants this and it doesn't work: then a restart of Windows can't help either.
  async biosOff({ hcs }, { running, current }) {
    if (running === true && current === true && hcs !== 'missing' && !this.host.engine.minipcNeedsWhpx?.()) return false;
    if (!this.asking && this.saved().wanted !== true) return false;
    return await this.service.virtualizationOff?.() === true;
  }

  // The helper can run although the part of Windows that starts these PCs is still missing (before the restart).
  serviceOk() {
    return this.given || (this.seen?.status.running === true && this.seen.status.current === true
      && this.seen.probe.hcs !== 'missing' && !this.seen.off);
  }

  imageOk(system = FIRST) {
    return this.given ? !!this.ownImages[system] : this.image.ready(system).ok === true;
  }

  ready(system = FIRST) {
    return this.serviceOk() && !this.impossible() && this.imageOk(system);
  }

  /** Why this PC can never do it as it is now, or null. */
  impossible() {
    if (this.given || !this.seen) return null;
    const { probe } = this.seen;
    if (process.arch !== 'x64') return 'This needs a PC with an Intel or AMD processor.';
    if (!this.service.helperExe()) return 'A file of FastCompute is missing. Install FastCompute again.';
    if (probe.ok !== true) return "FastCompute couldn't check your graphics card. Restart your PC, then try again.";
    if (this.service.usable(probe)) return null;
    return probe.build >= 19044 ? NEEDS['no-gpu'] : NEEDS.windows;
  }

  cards() {
    if (this.given) return [this.host.engine.machine?.gpuName].filter(Boolean);
    const probe = this.seen?.probe;
    return (probe?.gpus || []).filter((g) => this.service.usable({ ...probe, gpus: [g] })).map((g) => String(g.name));
  }

  /** For Settings: can Windows lend the card already? Also known when nothing is shared. null: not looked yet. */
  windows() {
    const say = (state, reason = null) => ({ state, reason });
    if (this.given) return say('on');
    if (!this.seen) return null;
    const no = this.impossible();
    if (no) return say('no', no);
    if (this.restartFirst()) return say('restart');
    return this.serviceOk() ? say('on') : say('setup', this.why);
  }

  state() {
    const { host } = this;
    const say = (state, more) => ({ state, percent: null, reason: null, cards: this.cards(), windows: this.windows(), ...more });
    if (!host.started || (host.engine.config.fakeVm && !this.given)) return say('off');
    const shared = host.gpuPcShared();
    if (shared === 'all' && Math.abs(Date.now() - this.safeAt) > (this.safe?.problem === 'unknown' ? UNSURE_MS : SAFE_MS)) this.checkStrangers();
    if (!shared) this.looked = false;
    else if (host.gpuPcRunning()) return say('busy');
    if (!this.given && !(shared ? this.looked : this.seen)) this.look();
    if (!shared || (!this.given && !this.looked)) return say('off');
    const no = this.impossible();
    if (no) return say('no', { reason: no });
    if (this.percent !== null) return say('building', { percent: this.percent });
    if (!this.given && this.restartFirst()) return say('restart');
    if (!this.serviceOk() || !this.imageOk()) return say('setup', { reason: this.why });
    // Renters see the card only while the ordinary Ubuntu 26.04 is ready here too (Engine.deviceInfo).
    const ubuntu = host.desktops.ubuntu2604;
    if (ubuntu.state === 'unsupported') return say('no', { reason: ubuntu.text });
    if (ubuntu.state === 'error') return say('setup', { reason: ubuntu.text });
    if (ubuntu.state !== 'ready') return say('building', { percent: Math.floor(ubuntu.progress) });
    if (this.unsafe) return this.safe ? say('no', { reason: this.safe.text }) : say('off');
    return say('ready');
  }

  /**
   * [Set up GPU-PV for me]: the only place that lets Windows ask its question, and only when the helper isn't there yet.
   * While they aren't both shared it gets only Windows ready. The Ubuntu for it follows once they are (goOn).
   */
  async setup() {
    const { host } = this;
    if (this.asking) return { ok: false, error: 'FastCompute is already setting this up.' };
    const blocked = () => (!host.started ? STARTING : host.gpuPcRunning() ? IN_USE : null);
    if (blocked()) return { ok: false, error: blocked() };
    this.asking = true;
    this.why = null;
    try {
      await this.looking;
      await this.look();
      const no = blocked() || this.impossible();
      if (no) return { ok: false, error: no };
      if (this.given) return { ok: true };
      if (this.seen.off) return { ok: false, error: BIOS_OFF };
      if (this.restartFirst()) return { ok: true, restart: true };
      if (this.serviceOk()) {
        this.save({ wanted: true, restart: null });
      } else {
        const done = await this.service.install();
        if (!done.ok) {
          if (done.reason === 'cancelled') return { ok: false, cancelled: true };
          this.why = done.detail || FAILED;
          return { ok: false, error: this.why };
        }
        // On disk at once, in case the app closes now. state() hears of it after the look, so it never says "restart" too early.
        const mark = { wanted: true, restart: done.restart ? bootedAt() : null };
        writeJson(host.engine.profile.path('gpu-pc.json'), mark);
        await this.looking;
        await this.look();
        this.kept = mark;
        if (this.restartFirst()) return { ok: true, restart: true };
      }
      if (!host.gpuPcShared()) return { ok: true };
      if (!this.imageOk()) return this.build();
      if (!host.roomFor('ubuntu2604')) return { ok: false, error: host.desktops.ubuntu2604.text || FAILED };
      host.ensureUbuntu('ubuntu2604').catch(() => {}); // (after an error it starts again; state() shows how it goes)
      return { ok: true };
    } finally {
      this.asking = false;
      this.goOn();
      host.emit('changed');
      host.engine.syncNow?.();
    }
  }

  // The person said Yes before (maybe before a restart), so the rest goes on by itself.
  goOn() {
    const { host } = this;
    if (!host.started || this.asking || this.stopBuild || this.why || !this.seen || !host.gpuPcShared() || host.gpuPcRunning()
      || this.saved().wanted !== true || this.restartFirst() || !this.serviceOk() || this.impossible()) return;
    const next = this.systems.find((system) => !this.imageOk(system) && !this.skip.has(system));
    if (next) this.build(next);
  }

  build(system = FIRST) {
    const { host } = this;
    const first = system === FIRST;
    if (this.percent !== null || (this.stopBuild && !first)) return { ok: true };
    const no = !host.started || !host.gpuPcShared() ? (host.engine.cardForAllOk?.() ? SHARE_BOTH : SHARE_FIRST) : host.gpuPcRunning() ? IN_USE : this.impossible();
    if (no) return { ok: false, error: no };
    this.stopBuild?.abort(); // (Ubuntu 26.04 goes before the others)
    const stop = new AbortController();
    this.stopBuild = stop;
    if (first) {
      this.percent = 0;
      this.why = null;
    }
    host.emit('changed');
    this.make(system, stop.signal).then(() => null, (e) => e).then((e) => {
      if (this.stopBuild !== stop) return; // (stopped)
      this.stopBuild = null;
      if (first) this.percent = null;
      if (e) {
        host.log(`graphics card image (${system}): ${e.message}`);
        if (first) this.why = e.say || failText(e);
        else this.skip.add(system);
      }
      host.emit('changed');
      host.engine.syncNow?.();
      this.goOn();
    });
    return { ok: true };
  }

  async make(system, signal) {
    const { host, image } = this;
    const base = `${system}-desktop`; // it is made from the real Ubuntu Desktop
    let from = 0;
    const show = (percent) => {
      if (system !== FIRST || signal.aborted || percent === this.percent) return;
      this.percent = percent;
      host.emit('changed');
    };
    let need = await image.needs(system);
    if (need.reason === 'base') {
      const watch = () => show(Math.floor((Number(host.desktops[base].progress) || 0) / 2));
      host.on('changed', watch);
      try {
        await host.ensureUbuntu(base);
      } finally {
        host.off('changed', watch);
      }
      from = 50;
      need = await image.needs(system);
    }
    signal.throwIfAborted();
    if (!need.ok) {
      const say = need.reason === 'disk' ? `Not enough free disk space. This needs ${need.needGb} GB, and ${need.freeGb} GB is free.`
        : NEEDS[need.reason] || FAILED;
      throw Object.assign(new Error(`not possible: ${need.reason}`), { say });
    }
    await this.turn(system, signal, () => image.build({
      system, signal, log: (l) => host.log(`graphics card image (${system}): ${l}`),
      onProgress: ({ pct }) => show(Math.max(0, Math.min(99, Math.floor(from + ((Number(pct) || 0) * (100 - from)) / 100)))),
    }));
  }

  // One setup at a time on this PC, and never next to a rented PC (the same queue as HostRole.buildTurn).
  async turn(system, signal, work) {
    const { host } = this;
    for (;;) {
      let release;
      const mine = new Promise((r) => { release = r; });
      const before = host.desktopTurn.catch(() => {});
      host.desktopTurn = before.then(() => mine);
      await before;
      try {
        signal.throwIfAborted();
        if (!host.rentedBusy('graphics-card') && (system === FIRST || host.freeMem() >= MIN_FREE_MEM)) return await work();
      } finally {
        release();
      }
      await wait(host.memRetryMs, null, { signal, ref: false });
    }
  }
}

module.exports = { GpuPcs };
