'use strict';
// The cart (state.cart): the parts someone picks on the Rent page to build ONE computer, and cart.assemble, which
// rents them together with the same computerId: the PC first (rent.minipc), then the graphics card (rent.gpu), then
// storage (rent.storage). Kept on this PC per account (cart-<account>.json in the profile folder), so it survives
// restarts. The same file remembers which rentals were built together (computers) and storage that waits for a
// storage host ("Keep my files" while none is online: state.rentals kind 'storage', state 'waiting').
const crypto = require('node:crypto');
const { MICRO, toMicro, readJson, writeJson, newId } = require('./util');
const legal = require('./legal');

const KINDS = { pc: 'minipc', gpu: 'gpu', storage: 'storage' };
const PART_NAME = { pc: 'The PC', gpu: 'The graphics card', storage: 'The storage' };
const OS_CHOICES = ['terminal', 'alpine', 'ubuntu', 'ubuntu2604', 'ubuntu2610'];
// The Ubuntu desktops (engine/roles/host.js DESKTOPS): 'ubuntu' = 24.04, 'ubuntu2604' = 26.04, 'ubuntu2610' = 26.10.
const isDesktop = (os) => ['ubuntu', 'ubuntu2604', 'ubuntu2610'].includes(os);
const UBUNTU_NOT_READY = 'This PC can not get Ubuntu ready right now. Pick Alpine, or another PC.';
// V0.0.2.1: each Ubuntu as a Desktop (default) or a Server (no desktop, just the terminal; 1 GB of memory is enough).
const SERVER_NOT_READY = "This PC can't get Ubuntu Server ready right now. Pick Desktop, or another PC.";
// "Why are you renting this?" (V0.0.2.1): null = Skip.
const USE_REASONS = ['ai', 'gaming', 'render', 'general'];
const WAIT_TEXT = 'No storage rented or charged. Review storage to choose hosts and confirm the price.';
// A rented computer sends GPU programs to its rented graphics card through gpu.fastcompute.internal (engine/vm/gpu-api.js).
const GPU_NOTE = 'Your computer can send GPU programs to the graphics card: type curl gpu.fastcompute.internal in its terminal. '
  + "Games and normal apps can't use it.";
const totalOf = (items, field) => items.reduce((s, i) => s + toMicro(i[field]), 0) / MICRO;
const sentence = (msg) => {
  const t = String(msg || 'Something went wrong').trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

// What the cart says about the computer it would build (shown on the cart page and before assembling).
function warningsOf(items) {
  const out = [];
  const pc = items.find((i) => i.kind === 'pc');
  if (!pc) {
    out.push({ part: 'pc', level: 'block', text: 'Add a PC first. It is the brain of your computer.' });
  } else {
    if (pc.ramGb < 2) out.push({ part: 'ram', level: 'warn', text: 'The Ubuntu desktop needs at least 2 GB of memory.' });
    if (pc.cores < 2) out.push({ part: 'cpu', level: 'warn', text: 'Your computer has only 1 brain core. It may be slow.' });
    if (pc.diskGb < 10) out.push({ part: 'disk', level: 'warn', text: 'Your disk is small. Ubuntu needs at least 10 GB.' });
  }
  if (!items.some((i) => i.kind === 'gpu')) out.push({ part: 'gpu', level: 'info', text: 'No graphics card. That is fine for most things.' });
  else out.push({ part: 'gpu', level: 'info', text: GPU_NOTE });
  if (!items.some((i) => i.kind === 'storage')) {
    out.push({ part: 'storage', level: 'info', text: 'No extra storage. Your files live on the PC disk only.' });
  }
  return out;
}

class Cart {
  constructor(engine) {
    this.engine = engine;
    this.userId = null;
    this.saved = null; // { items, computers, waiting } of this.userId
    this.busy = false;
    this.confirming = new Set();
    this.revision = 0;
  }

  file(userId) {
    return this.engine.profile.path(`cart-${String(userId).replace(/[^a-zA-Z0-9-]/g, '')}.json`);
  }

  // The current account's saved cart (an empty one while signed out).
  data() {
    const id = this.engine.user?.id || null;
    if (!id) return { items: [], computers: {}, waiting: [] };
    if (this.userId !== id || !this.saved) {
      const raw = readJson(this.file(id), {}) || {};
      this.saved = {
        items: Array.isArray(raw.items) ? raw.items.filter((i) => i && KINDS[i.kind] && typeof i.id === 'string') : [],
        computers: raw.computers && typeof raw.computers === 'object' ? raw.computers : {},
        waiting: Array.isArray(raw.waiting) ? raw.waiting.filter((w) => w && typeof w.id === 'string') : [],
      };
      this.userId = id;
      this.revision += 1;
    }
    return this.saved;
  }

  save() {
    if (!this.userId || !this.saved) return;
    writeJson(this.file(this.userId), this.saved);
    this.revision += 1;
    this.engine.emitState?.();
  }

  state() {
    const items = this.data().items.map((i) => {
      const out = { id: i.id, kind: i.kind, offerId: i.offerId ?? null, host: i.host ?? null };
      for (const k of ['cores', 'ramGb', 'diskGb', 'gb']) if (i[k] !== undefined) out[k] = i[k];
      out.perHour = i.perHour || 0;
      out.oneTime = i.oneTime || 0;
      if (i.kind === 'storage') out.copies = (i.copies || []).map((c) => ({ ...c }));
      return out;
    });
    const perHour = totalOf(items, 'perHour');
    const pc = items.find((i) => i.kind === 'pc');
    return {
      items, revision: this.revision, perHour,
      withBackupPerHour: (toMicro(perHour) + Math.round(toMicro(pc?.perHour) / 4)) / MICRO,
      oneTime: totalOf(items, 'oneTime'),
      warnings: warningsOf(items),
    };
  }

  // ------------------------------------------------------------------ cart.add / update / remove / clear

  requireEditable() {
    this.engine.requireUser();
    if (this.busy) throw new Error('Your computer is already being built. Please wait a moment.');
  }

  async add(p = {}) {
    this.requireEditable();
    this.engine.requireRentShare(); // view only (hub v15): nothing new to rent
    const kind = p.kind;
    if (!KINDS[kind]) throw new Error('Pick a PC, a graphics card or storage.');
    const item = { id: newId(), kind, offerId: p.offerId || null };
    if (kind !== 'storage' && !item.offerId) throw new Error('Pick an offer on the Rent page first.');
    Object.assign(item, this.amounts(kind, p, null));
    const d = this.data();
    await this.check(item, { defaults: p, copies: p.copies });
    this.requireEditable();
    if (this.data() !== d) throw new Error('Your account changed. Review the cart again.');
    // Only one PC: the brain (CPU) and the memory (RAM) of a computer have to be in the same PC.
    d.items = kind === 'pc' ? [...d.items.filter((i) => i.kind !== 'pc'), item] : [...d.items, item];
    this.save();
    return this.state();
  }

  async update(p = {}) {
    this.requireEditable();
    const d = this.data();
    const cur = d.items.find((i) => i.id === p.id);
    if (!cur) throw new Error('That is not in your cart any more.');
    const next = { ...cur, ...this.amounts(cur.kind, p, cur) };
    await this.check(next);
    this.requireEditable();
    if (this.data() !== d || !d.items.includes(cur)) throw new Error('Your cart changed. Review the prices and try again.');
    d.items = d.items.map((i) => (i.id === cur.id ? next : i));
    this.save();
    return this.state();
  }

  remove(p = {}) {
    this.requireEditable();
    const d = this.data();
    d.items = d.items.filter((i) => i.id !== p.id);
    this.save();
    return this.state();
  }

  clear() {
    this.requireEditable();
    this.data().items = [];
    this.save();
    return this.state();
  }

  // The amounts of an item: whole numbers in the same ranges rent.* accepts (needToDb throws plain errors).
  amounts(kind, p, cur) {
    const pick = (k) => (p[k] !== undefined && p[k] !== null ? p[k] : cur?.[k]);
    if (kind === 'pc') {
      const v = { cores: pick('cores'), ramGb: pick('ramGb'), diskGb: pick('diskGb') };
      const set = Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== null));
      if (Object.keys(set).length) {
        const db = this.engine.needToDb('minipc', { cores: 1, ramGb: 1, diskGb: 1, ...set });
        for (const [ui, k] of [['cores', 'cores'], ['ramGb', 'ram_gb'], ['diskGb', 'disk_gb']]) if (set[ui] !== undefined) set[ui] = db[k];
      }
      return set;
    }
    if (kind === 'storage') {
      const gb = pick('gb');
      return gb === undefined || gb === null ? {} : { gb: this.engine.needToDb('storage', { gb }).gb };
    }
    return {};
  }

  // Looks the item's offer up in the market (only online offers are listed), checks the amounts fit what that host
  // has free and sets its host name and prices. Missing amounts get small defaults that fit.
  async check(item, { defaults = null, copies } = {}) {
    const e = this.engine;
    if (item.kind === 'storage') {
      const q = await e.quoteStorage({ gb: item.gb, offerId: item.offerId, copies });
      Object.assign(item, { gb: q.gb, host: q.copies[0].host, copies: q.copies, oneTime: q.total, perHour: 0 });
      return item;
    }
    const kind = KINDS[item.kind];
    const all = await e.marketList({ kind, limit: 50 });
    let offer = all.find((o) => o.offerId === item.offerId);
    if (!offer) {
      const need = item.kind === 'pc' ? { cores: item.cores || 1, ramGb: item.ramGb || 1, diskGb: item.diskGb || 1 } : undefined;
      offer = (await e.marketList({ kind, need, limit: 50 })).find((o) => o.offerId === item.offerId);
    }
    const what = item.kind === 'pc' ? 'That PC' : 'That graphics card';
    if (!offer) throw new Error(`${what} is not shared right now. Pick another one on the Rent page.`);
    const cap = offer.cap || {};
    const free = (k) => Math.max(0, Math.floor(Number(cap[k]) || 0));
    if (item.kind === 'pc') {
      if (defaults && item.cores === undefined) item.cores = Math.max(1, Math.min(2, free('cores')));
      if (defaults && item.ramGb === undefined) item.ramGb = Math.max(1, Math.min(2, free('ramGb')));
      if (defaults && item.diskGb === undefined) item.diskGb = Math.max(1, Math.min(10, free('diskGb')));
      // A PC split into places (hub v11): its cap is already what one person may use.
      const most = (n, what) => (Number(offer.slots) > 1 ? `Each person can use at most ${n} ${what} on that PC.` : `That PC has only ${n} ${what} free.`);
      if (item.cores > free('cores')) throw new Error(most(free('cores'), free('cores') === 1 ? 'core' : 'cores'));
      if (item.ramGb > free('ramGb')) throw new Error(most(free('ramGb'), 'GB of memory'));
      if (item.diskGb > free('diskGb')) throw new Error(most(free('diskGb'), 'GB of disk'));
      const pr = offer.prices || {};
      item.perHour = toMicro(item.cores * pr.cpuCoreHour + item.ramGb * pr.ramGbHour + item.diskGb * pr.diskGbDay / 24) / MICRO;
    } else {
      item.perHour = toMicro(offer.prices.gpuMinute * 60) / MICRO;
    }
    item.oneTime = 0;
    item.prices = offer.prices;
    item.host = offer.hostName || offer.host || null;
    return item;
  }

  // ------------------------------------------------------------------ cart.assemble

  async assemble(p = {}) {
    const e = this.engine;
    e.requireUser();
    e.requireRentShare();
    const os = p.os === undefined || p.os === null || p.os === '' ? 'terminal' : p.os;
    if (!OS_CHOICES.includes(os)) throw new Error('Pick Terminal, Ubuntu Linux or Alpine Linux.');
    // V0.0.2.1: "Desktop or Server?" (Ubuntu only) and "Why are you renting this?" (null = Skip).
    let edition = null;
    if (isDesktop(os)) {
      if (p.edition !== undefined && p.edition !== null && p.edition !== '' && !['desktop', 'server'].includes(p.edition)) {
        throw new Error('Pick Desktop or Server.');
      }
      edition = p.edition === 'server' ? 'server' : 'desktop';
    }
    const useReason = p.useReason === undefined || p.useReason === null || p.useReason === '' ? null : p.useReason;
    if (useReason !== null && !USE_REASONS.includes(useReason)) throw new Error('Pick a reason, or Skip.');
    const keepFiles = p.keepFiles === undefined ? true : !!p.keepFiles;
    legal.checkRules(p.agreeRules);
    const d = this.data();
    const revision = this.revision;
    const changed = 'Your cart changed. Review the prices and try again.';
    if ((p.revision != null || d.items.some((i) => i.kind === 'storage')) && p.revision !== revision) throw new Error(changed);
    const pc = d.items.find((i) => i.kind === 'pc');
    if (!pc) throw new Error('Add a PC first. It is the brain of your computer.');
    if (edition === 'desktop' && pc.ramGb < 2) throw new Error('The Ubuntu desktop needs at least 2 GB of RAM.');
    if (isDesktop(os)) {
      // Ubuntu on a PC that has it ready or is getting it ready right now (hosts that don't say count as not ready).
      const offer = (await e.marketList({ kind: 'minipc', limit: 50 })).find((o) => o.offerId === pc.offerId);
      let sys;
      if (edition === 'server') sys = offer?.servers?.[os];
      else sys = !offer ? null : os === 'ubuntu' ? { state: offer.desktopReady === true ? 'ready' : offer.desktopState } : offer.desktops?.[os];
      if (offer && sys?.state !== 'ready' && sys?.state !== 'building') throw new Error(edition === 'server' ? SERVER_NOT_READY : UBUNTU_NOT_READY);
    }
    this.requireEditable();
    if (this.data() !== d || this.revision !== revision) throw new Error(changed);
    this.busy = true;
    const started = [];
    const computerId = crypto.randomUUID();
    const computer = { pc: null, rentalIds: started, storageIds: [], keepFiles, os, edition, createdAt: new Date().toISOString() };
    let part = 'pc';
    try {
      const compute = [pc, ...d.items.filter((i) => i.kind === 'gpu')];
      const storage = d.items.filter((i) => i.kind === 'storage');
      for (const item of compute) {
        part = item.kind;
        const current = await this.check({ ...item });
        if (item.prices ? Object.keys(current.prices).some((k) => item.prices[k] !== current.prices[k])
          : item.perHour !== current.perHour) throw new Error('The price changed. Refresh this part in My cart.');
        item.prices = current.prices;
      }
      part = 'storage';
      const wait = storage.length && keepFiles && !(await e.marketList({ kind: 'storage', limit: 50 })).length;
      if (!wait) {
        for (const item of storage) {
          if (!item.copies?.length) throw new Error('Refresh storage in My cart to see the hosts and prices first.');
          const current = await this.check({ ...item }, { copies: item.copies });
          if (current.oneTime !== item.oneTime) throw new Error('Refresh storage in My cart to check the total.');
        }
      }
      if (this.data() !== d || this.revision !== revision) throw new Error(changed);
      part = 'pc';
      const rented = await e.rentMiniPC({
        offerId: pc.offerId, cores: pc.cores, ramGb: pc.ramGb, diskGb: pc.diskGb, backup: keepFiles || !!p.backup,
        payWith: p.payWith, os, edition, useReason, agreeRules: p.agreeRules,
        expectedPrices: pc.prices,
      });
      computer.pc = rented.rentalId;
      started.push(computer.pc);
      d.computers[computerId] = computer;
      this.save();
      part = 'gpu';
      for (const item of compute.slice(1)) {
        const r = await e.rentGpu({ offerId: item.offerId, payWith: p.payWith, expectedPrices: item.prices });
        started.push(r.rentalId);
        this.save();
      }
      part = 'storage';
      if (wait) {
        for (const item of storage) {
          const id = `wait-${newId()}`;
          d.waiting.push({ id, computerId, gb: item.gb, createdAt: computer.createdAt });
          started.push(id);
        }
        e.toast('info', WAIT_TEXT);
      } else if (storage.length) {
        const copies = storage.flatMap((i) => i.copies);
        const r = await e.rentStorage({ copies, agreeRules: p.agreeRules }, computer.pc);
        computer.storageIds = r.rentalIds;
        started.push(...r.rentalIds);
      }
      d.items = [];
      this.save();
      e.syncNow();
      return { computerId, rentalIds: computer.rentalIds };
    } catch (err) {
      e.noteHubError(err); // (e.g. the hub says this version is view only now: the wrapped words below would hide it)
      if (computer.storageIds.length) {
        e.syncNow();
        throw new Error(`Storage was rented, but this PC could not save the cart. Check My stuff before trying again. ${err.message}`);
      }
      let failed = false;
      for (const id of started.filter((id) => !id.startsWith('wait-'))) {
        await e.hub.rpc('end_rental', { p_rental: id }).catch((x) => {
          failed = true;
          e.log(`cart: could not end ${String(id).slice(0, 8)}: ${x.message}`);
        });
      }
      if (started.length && !failed) {
        delete d.computers[computerId];
        this.save();
      }
      if (started.length) e.syncNow();
      const kept = failed ? ' Some parts may still be running. Check My stuff.' : started.length ? ' The parts that had started were stopped.' : '';
      throw new Error(`${PART_NAME[part]} could not be rented: ${sentence(err.message)}${kept} Your cart is still here.`);
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------------------ computers and waiting storage

  computerOf(rentalId) {
    const computers = this.data().computers;
    for (const [id, c] of Object.entries(computers)) if (c.rentalIds?.includes(rentalId)) return id;
    return null;
  }

  isWaiting(rentalId) {
    return this.data().waiting.some((w) => w.id === rentalId);
  }

  storageOnStop(pcId) {
    const c = this.data().computers[this.computerOf(pcId)];
    if (!c) return null;
    const hasStorage = c.storageIds?.length || this.engine.renterRole?.renting.some((r) =>
      r.kind === 'storage' && c.rentalIds.includes(r.rental_id) && ['starting', 'active', 'failover'].includes(r.state));
    return hasStorage ? (c.keepFiles ? 'keep' : 'end') : null;
  }

  replaceWaiting(w, ids) {
    if (!this.data().waiting.includes(w)) throw new Error('Storage was rented. Check My stuff before trying again.');
    const c = this.data().computers[w.computerId];
    if (c && c.rentalIds.includes(w.id)) {
      c.rentalIds.push(...ids);
      c.storageIds = [...(c.storageIds || []), ...ids];
    }
    this.dropWaiting(w.id);
  }

  dropWaiting(rentalId) {
    const d = this.data();
    d.waiting = d.waiting.filter((w) => w.id !== rentalId);
    for (const c of Object.values(d.computers)) c.rentalIds = (c.rentalIds || []).filter((id) => id !== rentalId);
    this.save();
  }

  // The PC part of a computer was stopped: its graphics card stops too, and its storage unless "Keep my files"
  // (then the storage stays as its own rental, "Your files").
  async afterEnd(rentalId) {
    const d = this.data();
    const entry = Object.entries(d.computers).find(([, c]) => c.pc === rentalId);
    if (!entry) {
      const computer = d.computers[this.computerOf(rentalId)];
      if (computer?.storageIds?.includes(rentalId)) {
        computer.storageIds = computer.storageIds.filter((id) => id !== rentalId);
        computer.rentalIds = computer.rentalIds.filter((id) => id !== rentalId);
        this.save();
      }
      return;
    }
    const [, c] = entry;
    // The very first sync after purchase may still be in flight when the renter cancels.
    const storage = new Set(c.storageIds || []);
    for (const r of this.engine.renterRole?.renting || []) if (r.kind === 'storage') storage.add(r.rental_id);
    for (const w of d.waiting) storage.add(w.id);
    const keep = [];
    const failed = [];
    for (const id of c.rentalIds || []) {
      if (id === rentalId) continue;
      if (c.keepFiles && storage.has(id)) {
        keep.push(id);
        continue;
      }
      if (this.isWaiting(id)) {
        d.waiting = d.waiting.filter((w) => w.id !== id);
        continue;
      }
      await this.engine.hub.rpc('end_rental', { p_rental: id }).catch((x) => failed.push(x.message));
    }
    c.rentalIds = (c.rentalIds || []).filter((id) => !keep.includes(id));
    c.storageIds = [];
    for (const w of d.waiting) if (keep.includes(w.id)) w.computerId = null;
    this.save();
    if (failed.length) throw new Error(`The PC stopped, but some parts may still be running. Check My stuff. ${failed[0]}`);
  }

  waitingRentals() {
    return this.data().waiting.map((w) => ({
      id: w.id,
      kind: 'storage',
      state: 'waiting',
      host: 'No host yet',
      hostName: null,
      spec: { gb: w.gb },
      backup: false,
      usage: {},
      spentCredits: 0,
      ratePerHour: 0,
      startedAt: w.createdAt,
      message: WAIT_TEXT,
      purpose: 'storage',
      hostTrust: 0,
      payWith: 'platform',
      hoursUsed: 0,
      requestExpiresAt: null,
      os: null,
      quitAt: null,
      moving: false,
      notice: null,
      computerId: this.computerOf(w.id),
      start: { pct: 0, step: 'asking', text: WAIT_TEXT },
    }));
  }
}

module.exports = { Cart, warningsOf, WAIT_TEXT };
