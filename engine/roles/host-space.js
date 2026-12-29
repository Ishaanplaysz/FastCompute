'use strict';
// "Give my rented PC more space" on the host's PC: one more virtual disk for a mini-PC here, kept in the folder of a
// storage rental of the same renter (engine/vm/extra-disk.js). The renter's app asks about its mini-PC: { gb } = can this
// PC do it (before they pay), then { storage } = the rental they paid for. The mini-PC has the disk from its next start
// until that storage ends. Only the renter's app knows the disk's key (engine/roles/renter-space.js).
const fs = require('node:fs');
const { sendStatus } = require('../net/secure-channel');
const { ENDED } = require('./common');

const LIVE = new Set(['starting', 'active']);
const SPARE_BYTES = 10e9; // stay free on the drive next to a full disk, like next to shared PCs (drive-guard.js needs some of it)
const NEW_MS = 60 * 60 * 1000;
// Every "no" a renter can get here (engine/roles/common.js HOST_TEXTS knows them all).
const SAY = {
  no: 'This PC can not add extra space right now.',
  full: 'This PC has no room for that much extra space. Pick less.',
  card: 'A PC with a graphics card can not have extra space yet.',
  unknown: 'This PC does not know that storage yet. Try again in a moment.',
  wrong: 'That storage can not be extra space for this PC.',
  files: 'There are files in that storage, so it can not be extra space.',
  second: 'This PC has extra space already.',
  failed: 'This PC could not make the extra space. You get your money back.',
};
const no = (say, retry = false) => Object.assign(new Error(say), { say, retry });

class HostSpaces {
  constructor(host) {
    this.host = host;
    this.making = new Map(); // storage rental id -> its disk, being made right now
  }

  tools() {
    return this.host.engine.config.fakeVm ? require('./fake-minipc') : require('../vm/extra-disk');
  }

  log(line) {
    this.host.log(`extra space: ${line}`);
  }

  async serve(stream, pc, purpose, refuse) {
    try {
      const answer = purpose.storage === undefined ? await this.check(pc, Number(purpose.gb)) : await this.give(pc, purpose.storage);
      sendStatus(stream, { ok: true, ...answer });
      stream.end();
    } catch (e) {
      this.log(`no for ${pc.rental_id.slice(0, 8)}: ${e.message}`);
      refuse(e.say || SAY.no, !!e.retry);
    }
  }

  // Can this mini-PC get so much more space here? Throws why not.
  async check(pc, gb) {
    if (this.hasCard(pc)) throw no(SAY.card);
    const folder = this.host.ensureStore()?.folder;
    if (!folder || !(gb > 0)) throw no(SAY.no);
    fs.mkdirSync(folder, { recursive: true });
    const { bavail, bsize } = fs.statfsSync(folder);
    if (Number(bavail) * Number(bsize) < gb * 1e9 + SPARE_BYTES) throw no(SAY.full);
    await this.tools().tryFolder(folder, (l) => this.log(l));
    return {};
  }

  // The renter rented this storage for this mini-PC: makes its disk. later: the mini-PC already runs, so it gets the disk
  // when this PC starts it again. The same question again gets the same answer.
  async give(pc, id) {
    const { host } = this;
    if (this.hasCard(pc)) throw no(SAY.card);
    if (typeof id !== 'string') throw no(SAY.wrong);
    if (!host.findRental(id)) await host.engine.freshSync(); // (a brand-new rental)
    const r = host.findRental(id);
    if (!r) throw no(SAY.unknown, true);
    if (!this.usable(r, pc)) throw no(SAY.wrong);
    const store = host.ensureStore();
    if (!store) throw no(SAY.no);
    if (store.spacesOf(pc.rental_id).some((other) => other !== id && this.usable(host.findRental(other), pc))) throw no(SAY.second);
    let file;
    try {
      file = store.giveSpace(id, pc.rental_id);
    } catch (e) {
      throw no({ HAS_FILES: SAY.files, OTHER_PC: SAY.wrong, GONE: SAY.wrong }[e.code] || SAY.no);
    }
    if (!this.making.has(id)) this.making.set(id, this.make(r, file).finally(() => this.making.delete(id)));
    await this.making.get(id);
    const vm = host.vms.get(pc.rental_id)?.vm;
    return { later: !!vm && vm.extraDisk !== file };
  }

  async make(r, file) {
    try {
      await this.tools().makeExtraDisk({ file, gb: Number(r.spec?.gb), log: (l) => this.log(l) });
    } catch (e) {
      this.log(`could not make the disk: ${e.message}`);
      if (!(Date.now() - Date.parse(r.created_at) < NEW_MS)) throw no(SAY.no);
      // Ended by this PC on its first day: the renter gets the whole price back.
      await this.host.engine.hub.rpc('end_rental', { p_rental: r.rental_id });
      this.host.engine.syncNow?.();
      throw no(SAY.failed);
    }
  }

  // The disk to start this mini-PC with (null: it has none).
  diskFor(pcId) {
    const { host } = this;
    if (!host.store && !fs.existsSync(host.engine.profile.path('storage-index.json'))) return null;
    const store = host.ensureStore();
    const pc = host.findRental(pcId);
    const id = pc && store?.spacesOf(pcId).find((x) => this.usable(host.findRental(x), pc));
    const file = id ? store.spaceDisk(id) : null;
    return file && fs.existsSync(file) ? file : null;
  }

  // A mini-PC that runs has this rental's disk in it: the disk goes when that mini-PC stops.
  busy(id) {
    return this.users(id).some((e) => !e.retired);
  }

  // A mini-PC that is being deleted lets go of its disk first.
  async released(id) {
    await Promise.all(this.users(id).map((e) => e.retiring));
  }

  users(id) {
    const file = this.host.store?.spaceDisk(id);
    return file ? [...this.host.vms.values()].filter((e) => e.vm?.extraDisk === file && ['booting', 'running', 'stopping'].includes(e.vm.state)) : [];
  }

  usable(r, pc) {
    return r?.kind === 'storage' && r.role === 'main' && LIVE.has(r.state) && r.price_ok !== false && r.renter_pubkey === pc.renter_pubkey;
  }

  hasCard(pc) {
    return !!this.host.vms.get(pc.rental_id)?.graphics
      || this.host.hosting.some((r) => r.kind === 'gpu' && r.card_pc === pc.rental_id && !ENDED.has(r.state));
  }
}

module.exports = { HostSpaces, SAY };
