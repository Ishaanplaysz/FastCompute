'use strict';
// A rented PC's disks are files that grow on the host's real drive, and a full drive can break Windows. While this PC is
// shared or a rented PC runs, this looks at the free room of every drive with such files. Little room: nobody new can
// rent a PC here. Nearly full: the rented PC whose files grew the most is turned off, the way the host ends any rental.
const fs = require('node:fs');
const path = require('node:path');
const { sleep } = require('../util');
const { ENDED, DRIVE_LOW, DRIVE_ENDED, DRIVE_ENDED_HOST } = require('./common');

const fsp = fs.promises;
const GB = 1e9;
// Windows needs a few GB for itself, and a new rented PC writes some GB in its first minutes. 1 % of a big drive is more
// than that, so it stops at 5 GB. All limits stay within the 10 GB that sharing a PC leaves free (engine.js shareMax), so
// nobody who could share before is shut out.
const FULL_SHARE = 0.01;
const FULL_MIN = 3 * GB;
const FULL_MAX = 5 * GB;
const LOW_MORE = 3 * GB; // under 6 to 8 GB free: nobody new
const OPEN_MORE = 5 * GB; // from 8 to 10 GB free: open again
const LAST = 1 * GB; // under this every byte counts

const EVERY_MS = 20_000;
const SOON_MS = 2000; // the shortest time between two checks, with little room left
const FAST = 0.5 * GB; // a rented PC could write this in one second
const GREW_MS = 5 * 60_000; // "grew the most" is about this last time
const GREW_MIN = 64e6; // a PC that wrote less is not what fills the drive
const STOP_MS = 20_000; // the normal time to shut down (host.js stopVm); less when the drive would be full before that
const STOP_LEAST_MS = 1000;
const READ_MS = 8000; // the renter's app asks again and reads why, before the rental is over
const AGAIN_MS = 60_000; // tell the hub again; an answer about a drive is good for this long too
const OPENED_MS = 5 * 60_000; // the hub's list can still say "off" for a while after there is room again

const driveOf = (p) => path.parse(path.resolve(p)).root.toLowerCase();
const unlessGone = (p) => p.catch((e) => {
  if (e.code !== 'ENOENT') throw e;
  return null;
});

function limits(total) {
  const full = Math.min(FULL_MAX, Math.max(FULL_MIN, total * FULL_SHARE));
  return { full, low: full + LOW_MORE, open: full + OPEN_MORE };
}

class DriveGuard {
  constructor(host) {
    this.host = host;
    this.on = false;
    this.low = false; // nobody new can rent a PC here
    this.openedAt = -Infinity;
    this.timer = null;
    this.drives = new Map(); // drive -> { free, total, at, speed, sizes: PC -> [{ at, bytes }], ended, failed }
    this.asking = new Set(); // drives that did not answer yet
    this.statfs = (dir) => fsp.statfs(dir); // (tests replace these three)
    this.now = Date.now;
    this.wait = sleep;
    this.update = this.update.bind(this);
  }

  // ------------------------------------------------------------------ the timer

  // Whenever something changes at the host, from its start to its stop.
  start() {
    this.host.on('changed', this.update);
    this.update();
  }

  update() {
    const { host } = this;
    if (!host.started) host.off('changed', this.update);
    let on = false;
    try {
      on = !!host.started && !host.gpuPv && !host.engine.config?.fakeVm && (host.vms.size > 0 || host.kindOn('minipc'));
    } catch {
      // (no settings yet)
    }
    if (on === this.on) return;
    this.on = on;
    if (on) {
      this.tick();
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
    this.drives.clear();
    if (this.low) this.openedAt = this.now();
    this.low = false;
  }

  tick() {
    this.again(EVERY_MS); // (first, so a check that hangs doesn't end the checks)
    this.check().then(() => this.again(this.pause()), (e) => this.host.log(`drive check: ${e.message}`));
  }

  again(ms) {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.on) return;
    this.timer = setTimeout(() => {
      this.update();
      if (this.on) this.tick();
    }, ms);
    this.timer.unref?.();
  }

  // Half the time the drive needs at least until it is nearly full.
  pause() {
    const fast = this.host.vms.size ? FAST : 0;
    let ms = EVERY_MS;
    for (const d of this.drives.values()) {
      const speed = Math.max(d.speed, fast);
      if (d.free >= 0 && speed) ms = Math.min(ms, ((d.free - limits(d.total).full) / speed) * 500);
    }
    return Math.max(SOON_MS, ms);
  }

  // ------------------------------------------------------------------ one check

  async check() {
    for (const e of this.host.vms.values()) {
      // It is off, but the hub did not hear that yet.
      if (e.driveFull && this.now() - (e.releasedAt ?? Infinity) > AGAIN_MS) {
        this.release(e).catch((err) => this.host.log(`release: ${err.message}`));
      }
    }
    await Promise.all([...this.places()].map(([drive, dir]) => this.look(drive, dir)));
  }

  home() {
    return driveOf(this.host.engine.profile.path('vms'));
  }

  // Every drive with files of rented PCs, and a folder on it. Extra space can be on another drive than the PCs.
  places() {
    const vms = this.host.engine.profile.path('vms');
    const places = new Map([[driveOf(vms), path.dirname(vms)]]);
    for (const e of this.host.vms.values()) {
      const extra = e.vm?.extraDisk;
      if (extra && !places.has(driveOf(extra))) places.set(driveOf(extra), path.dirname(extra));
    }
    return places;
  }

  async look(drive, dir) {
    if (this.asking.has(drive)) return;
    const { host } = this;
    let d = this.drives.get(drive);
    if (!d) this.drives.set(drive, d = { speed: 0, sizes: new WeakMap() });
    this.asking.add(drive);
    try {
      // One after the other: a drive that hangs then blocks only one of Node's four file threads.
      const used = [];
      for (const e of [...host.vms.values()]) if (e.vm) used.push([e, await this.used(e, drive).catch(() => null)]);
      // The PC that was turned off here, as it is before the room is measured: its files can go in between.
      const last = d.ended && host.vms.get(d.ended.e.id) === d.ended.e ? { ...d.ended } : null;
      const asked = this.now();
      const st = await this.statfs(dir);
      const at = this.now();
      const free = Number(st.bavail) * Number(st.bsize);
      const total = Number(st.blocks) * Number(st.bsize);
      if (!(free >= 0 && total > 0)) throw new Error('no clear answer');
      if (this.drives.get(drive) !== d || at - asked > EVERY_MS) return; // (too old)
      for (const [e, bytes] of used) {
        if (bytes === null) continue;
        const sizes = d.sizes.get(e) || [];
        d.sizes.set(e, [...sizes.filter((x) => x === sizes.at(-1) || x.at > at - GREW_MS), { at, bytes }]);
      }
      d.speed = at > d.at ? (Math.max(0, d.free - free) / (at - d.at)) * 1000 : 0;
      Object.assign(d, { free, total, at, failed: false });
      const { full, low, open } = limits(total);
      if (drive === this.home()) {
        if (free < low) this.setLow(true);
        else if (free >= open) this.setLow(false);
      }
      if (free < full) this.tooFull(d, last);
    } catch (e) {
      if (!d.failed) host.log(`could not look at the free room of ${drive} (${e.message})`);
      d.failed = true;
    } finally {
      this.asking.delete(drive);
    }
  }

  // How big this PC's files on this drive are.
  async used(e, drive) {
    const dir = this.host.engine.profile.path('vms', e.id);
    const names = (driveOf(dir) === drive && await unlessGone(fsp.readdir(dir))) || [];
    const files = names.map((name) => path.join(dir, name));
    const extra = e.vm.extraDisk;
    if (extra && driveOf(extra) === drive) files.push(extra);
    let bytes = 0;
    for (const file of files) {
      const st = await unlessGone(fsp.stat(file));
      if (st?.isFile()) bytes += st.size;
    }
    return bytes;
  }

  // ------------------------------------------------------------------ little room

  setLow(low) {
    if (low === this.low) return;
    const { host } = this;
    this.low = low;
    if (!low) this.openedAt = this.now();
    host.log(low ? 'the drive is almost full: no new rented PCs' : 'the drive has room again: new rented PCs are welcome');
    if (low && host.kindOn('minipc')) host.engine.toast?.('warn', DRIVE_LOW);
    host.emit('ready-changed'); // (engine.js publishes the offers again)
    host.emit('changed');
  }

  known() {
    const d = this.drives.get(this.home());
    return d?.at !== undefined && this.now() - d.at < AGAIN_MS ? d : null;
  }

  // A new PC has to wait. One that moves here with its copy may start while that copy fits: its renter's files are in it.
  noRoomFor(copy) {
    let size;
    try {
      ({ size } = fs.statSync(copy));
    } catch {
      return this.low;
    }
    const d = this.known();
    return !!d && d.free - size < limits(d.total).full + LAST;
  }

  // The PC share is off at the hub while there is little room, but a PC that is here already goes on (host.js graphicsHostLease).
  keeps(pc) {
    return (this.low || this.now() - this.openedAt < OPENED_MS) && fs.existsSync(this.host.metaFile(pc.rental_id));
  }

  // Can a file this big be made here (a copy of a PC's disk) without making the room too little?
  fits(bytes) {
    const d = this.known();
    return !d || d.free - bytes >= limits(d.total).low;
  }

  // ------------------------------------------------------------------ nearly full

  tooFull(d, last) {
    const { host } = this;
    if (last) {
      // One PC at a time. Its files go as soon as the hub knows; only a drive that fills up fast can't wait for that.
      if (!last.off && this.now() - last.at < AGAIN_MS) return;
      d.ended.left ??= d.free;
      if (d.free > d.ended.left / 2) return;
    }
    let most = null;
    let grew = d.free < LAST ? 0 : GREW_MIN;
    for (const e of host.vms.values()) {
      const list = d.sizes.get(e);
      if (!list || !e.vm || e.retired || e.stopping) continue;
      const more = list.at(-1).bytes - list[0].bytes;
      if (more > grew) {
        most = e;
        grew = more;
      }
    }
    if (!most) return; // (something else fills the drive)
    // From now on only new growth counts.
    for (const e of host.vms.values()) if (d.sizes.has(e)) d.sizes.set(e, d.sizes.get(e).slice(-1));
    this.end(most, d, grew).catch((err) => host.log(`turn off a rented PC: ${err.message}`));
  }

  async end(e, d, grew) {
    const { host } = this;
    const ended = { e, at: this.now(), off: false, left: null };
    d.ended = ended;
    e.driveFull = true;
    host.log(`the drive is nearly full (${(d.free / GB).toFixed(1)} GB free): turning off vm ${e.id.slice(0, 8)}, `
      + `its files grew ${(grew / GB).toFixed(2)} GB`);
    const r = host.findRental(e.id);
    // The last minute counts and nothing after it: a PC that is not "running" any more is never billed (host.js measure).
    for (const x of [host.cardRentalOf(r), r]) if (x) host.reportOne(x).catch((err) => host.log(`report: ${err.message}`));
    const left = d.speed ? ((d.free - LAST) / d.speed) * 1000 : STOP_MS;
    const off = host.stopVm(e, Math.round(Math.min(STOP_MS, Math.max(STOP_LEAST_MS, left))));
    host.setVm(e, 'error', DRIVE_ENDED);
    await off;
    ended.off = true;
    host.engine.toast?.('warn', DRIVE_ENDED_HOST);
    await this.wait(READ_MS);
    await this.release(e);
  }

  // The hub moves the PC to its backup PC or ends it, like whenever a host stops. The next sync then deletes its files here.
  async release(e) {
    const { host } = this;
    e.releasedAt = this.now();
    const r = host.findRental(e.id);
    if (!host.started || host.vms.get(e.id) !== e || e.retired || r?.role !== 'main' || ENDED.has(r.state)) return;
    await host.releaseRentals([r]);
    host.engine.syncNow?.();
  }
}

module.exports = { DriveGuard, limits };
