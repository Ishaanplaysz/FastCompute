'use strict';
// The cart (state.cart): the parts someone picks on the Rent page to build ONE computer, and cart.assemble, which
// rents them together with the same computerId: the PC first (rent.minipc), then the graphics card (rent.gpu), then
// storage (rent.storage). Kept on this PC per account (cart-<account>.json in the profile folder), so it survives
// restarts. The same file remembers which rentals were built together (computers) and storage that waits for a
// storage host ("Keep my files" while none is online: state.rentals kind 'storage', state 'waiting').
const crypto = require('node:crypto');
const { readJson, writeJson, newId } = require('./util');
const legal = require('./legal');

const KINDS = { pc: 'minipc', gpu: 'gpu', storage: 'storage' };
const PART_NAME = { pc: 'The PC', gpu: 'The graphics card', storage: 'The storage' };
const OS_CHOICES = ['terminal', 'alpine', 'ubuntu', 'ubuntu2604', 'ubuntu2610'];
// The Ubuntu desktops (engine/roles/host.js DESKTOPS): 'ubuntu' = 24.04, 'ubuntu2604' = 26.04, 'ubuntu2610' = 26.10.
const isDesktop = (os) => ['ubuntu', 'ubuntu2604', 'ubuntu2610'].includes(os);
const UBUNTU_NOT_READY = 'This PC can not get Ubuntu ready right now. Pick Alpine, or another PC.';
const WAIT_RETRY_MS = 3 * 60 * 1000;
const WAIT_TEXT = 'Waiting for a storage host. Your files stay on this PC.';
// A rented computer sends GPU programs to its rented graphics card through gpu.fastcompute.internal (engine/vm/gpu-api.js).
const GPU_NOTE = 'Your computer can send GPU programs to the graphics card: type curl gpu.fastcompute.internal in its terminal. '
  + "Games and normal apps can't use it.";
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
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
    if (pc.ramGb < 2) out.push({ part: 'ram', level: 'warn', text: 'Ubuntu needs at least 2 GB of memory.' });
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
    this.retrying = null;
    this.timer = setInterval(() => this.retryWaiting().catch(() => {}), WAIT_RETRY_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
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
    }
    return this.saved;
  }

  save() {
    if (!this.userId || !this.saved) return;
    writeJson(this.file(this.userId), this.saved);
    this.engine.emitState?.();
  }

  state() {
    const items = this.data().items.map((i) => {
      const out = { id: i.id, kind: i.kind, offerId: i.offerId ?? null, host: i.host ?? null };
      for (const k of ['cores', 'ramGb', 'diskGb', 'gb']) if (i[k] !== undefined) out[k] = i[k];
      out.perHour = round2(i.perHour);
      out.oneTime = round2(i.oneTime);
      return out;
    });
    return {
      items,
      perHour: round2(items.reduce((s, i) => s + i.perHour, 0)),
      oneTime: round2(items.reduce((s, i) => s + i.oneTime, 0)),
      warnings: warningsOf(items),
    };
  }

  // ------------------------------------------------------------------ cart.add / update / remove / clear

  async add(p = {}) {
    this.engine.requireUser();
    const kind = p.kind;
    if (!KINDS[kind]) throw new Error('Pick a PC, a graphics card or storage.');
    const item = { id: newId(), kind, offerId: p.offerId || null };
    if (kind !== 'storage' && !item.offerId) throw new Error('Pick an offer on the Rent page first.');
    Object.assign(item, this.amounts(kind, p, null));
    await this.check(item, { defaults: p });
    const d = this.data();
    // Only one PC: the brain (CPU) and the memory (RAM) of a computer have to be in the same PC.
    d.items = kind === 'pc' ? [...d.items.filter((i) => i.kind !== 'pc'), item] : [...d.items, item];
    this.save();
    return this.state();
  }

  async update(p = {}) {
    this.engine.requireUser();
    const d = this.data();
    const cur = d.items.find((i) => i.id === p.id);
    if (!cur) throw new Error('That is not in your cart any more.');
    const next = { ...cur, ...this.amounts(cur.kind, p, cur) };
    await this.check(next);
    d.items = d.items.map((i) => (i.id === cur.id ? next : i));
    this.save();
    return this.state();
  }

  remove(p = {}) {
    this.engine.requireUser();
    const d = this.data();
    d.items = d.items.filter((i) => i.id !== p.id);
    this.save();
    return this.state();
  }

  clear() {
    this.engine.requireUser();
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
  async check(item, { defaults = null } = {}) {
    const e = this.engine;
    const v10 = Number(e.hubInfo?.hub) >= 10;
    if (item.kind === 'storage' && !item.offerId) {
      if (item.gb === undefined) item.gb = 10;
      const list = await e.marketList({ kind: 'storage', need: { gb: item.gb }, limit: 2 });
      if (!list.length) throw new Error('No one is sharing that much storage right now. Try fewer GB.');
      Object.assign(item, { host: null }, this.storageCost(item.gb, list.slice(0, 2), v10));
      return item;
    }
    const kind = KINDS[item.kind];
    const all = await e.marketList({ kind, limit: 50 });
    let offer = all.find((o) => o.offerId === item.offerId);
    if (!offer) {
      const need = item.kind === 'pc' ? { cores: item.cores || 1, ramGb: item.ramGb || 1, diskGb: item.diskGb || 1 }
        : item.kind === 'storage' ? { gb: item.gb || 1 } : undefined;
      offer = (await e.marketList({ kind, need, limit: 50 })).find((o) => o.offerId === item.offerId);
    }
    const what = { pc: 'That PC', gpu: 'That graphics card', storage: 'That storage' }[item.kind];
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
      item.perHour = round2(item.cores * (pr.cpuCoreHour || 0) + item.ramGb * (pr.ramGbHour || 0) + (item.diskGb * (pr.diskGbDay || 0)) / 24);
      item.oneTime = 0;
    } else if (item.kind === 'gpu') {
      item.perHour = round2((offer.prices?.gpuMinute || 0) * 60);
      item.oneTime = 0;
    } else {
      if (item.gb === undefined) item.gb = Math.max(1, Math.min(10, free('gb')));
      if (item.gb > free('gb')) throw new Error(`That storage has only ${free('gb')} GB free.`);
      Object.assign(item, this.storageCost(item.gb, [offer], v10));
    }
    item.host = offer.hostName || offer.host || null;
    return item;
  }

  // Storage is paid once per GB on hubs v10+ (each copy on its own host); older hubs charge per GB-day.
  storageCost(gb, offers, v10) {
    const perGb = offers.reduce((s, o) => s + (Number(o.prices?.storageGb) || 0), 0);
    return v10 ? { perHour: 0, oneTime: round2(gb * perGb) } : { perHour: round2((gb * perGb) / 10 / 24), oneTime: 0 };
  }

  // ------------------------------------------------------------------ cart.assemble

  async assemble(p = {}) {
    const e = this.engine;
    e.requireUser();
    const os = p.os === undefined || p.os === null || p.os === '' ? 'terminal' : p.os;
    if (!OS_CHOICES.includes(os)) throw new Error('Pick Terminal, Ubuntu Linux or Alpine Linux.');
    const keepFiles = p.keepFiles === undefined ? true : !!p.keepFiles;
    legal.checkRules(p.agreeRules);
    if (this.busy) throw new Error('Your computer is already being built. Please wait a moment.');
    const d = this.data();
    const pc = d.items.find((i) => i.kind === 'pc');
    if (!pc) throw new Error('Add a PC first. It is the brain of your computer.');
    if (isDesktop(os) && pc.ramGb < 2) throw new Error('The Ubuntu desktop needs at least 2 GB of RAM.');
    if (isDesktop(os)) {
      // Ubuntu on a PC that has it ready or is getting it ready right now (hosts that don't say count as not ready).
      const offer = (await e.marketList({ kind: 'minipc', limit: 50 })).find((o) => o.offerId === pc.offerId);
      const desk = !offer ? null : os === 'ubuntu' ? { state: offer.desktopReady === true ? 'ready' : offer.desktopState } : offer.desktops?.[os];
      if (offer && desk?.state !== 'ready' && desk?.state !== 'building') throw new Error(UBUNTU_NOT_READY);
    }
    this.busy = true;
    const started = [];
    let part = 'pc';
    try {
      const items = [pc, ...d.items.filter((i) => i.kind === 'gpu'), ...d.items.filter((i) => i.kind === 'storage')];
      for (const item of items) {
        part = item.kind;
        if (item.kind === 'storage' && keepFiles) continue; // checked when rented: with no storage host it waits
        await this.check({ ...item });
      }
      const computerId = crypto.randomUUID();
      const computer = { pc: null, rentalIds: [], keepFiles, os, createdAt: new Date().toISOString() };
      const remember = (ids) => {
        started.push(...ids);
        computer.rentalIds.push(...ids);
        d.computers[computerId] = computer;
        this.save();
      };
      let waiting = null;
      for (const item of items) {
        part = item.kind;
        if (item.kind === 'pc') {
          const r = await e.rentMiniPC({
            offerId: item.offerId, cores: item.cores, ramGb: item.ramGb, diskGb: item.diskGb, backup: keepFiles || !!p.backup,
            payWith: p.payWith, purpose: 'minipc', os, agreeRules: p.agreeRules,
          });
          computer.pc = r.rentalId;
          remember([r.rentalId]);
        } else if (item.kind === 'gpu') {
          const r = await e.rentGpu({ offerId: item.offerId, payWith: p.payWith });
          remember([r.rentalId]);
        } else {
          try {
            const r = await e.rentStorage({ gb: item.gb, agreeRules: p.agreeRules });
            remember(r.rentalIds);
          } catch (err) {
            if (!keepFiles || waiting || !(await this.noStorageHost())) throw err;
            // No storage host is online: the files wait safely on this PC, and storage is tried again later.
            waiting = { id: `wait-${newId()}`, computerId, gb: item.gb, rules: p.agreeRules, createdAt: new Date().toISOString() };
            d.waiting.push(waiting);
            remember([waiting.id]);
            started.pop(); // nothing to end at the hub for it
            e.toast('info', WAIT_TEXT);
          }
        }
      }
      d.items = [];
      this.save();
      e.syncNow();
      return { computerId, rentalIds: computer.rentalIds };
    } catch (err) {
      for (const id of started) {
        await e.hub.rpc('end_rental', { p_rental: id }).catch((x) => e.log(`cart: could not end ${String(id).slice(0, 8)}: ${x.message}`));
      }
      if (started.length) e.syncNow();
      const kept = started.length ? ' The parts that had started were stopped.' : '';
      throw new Error(`${PART_NAME[part]} could not be rented: ${sentence(err.message)}${kept} Your cart is still here.`);
    } finally {
      this.busy = false;
    }
  }

  async noStorageHost() {
    const list = await this.engine.hub.rpc('list_offers', { p_kind: 'storage', p_need: null, p_limit: 5 }).catch(() => null);
    return Array.isArray(list) && !list.some((o) => o.prices && this.engine.canReach(o));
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
    if (!entry) return;
    const [, c] = entry;
    const storage = new Set((this.engine.renterRole?.renting || []).filter((r) => r.kind === 'storage').map((r) => r.rental_id));
    for (const w of d.waiting) storage.add(w.id);
    const keep = [];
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
      await this.engine.hub.rpc('end_rental', { p_rental: id }).catch((x) => this.engine.log(`cart: end ${String(id).slice(0, 8)}: ${x.message}`));
    }
    c.rentalIds = (c.rentalIds || []).filter((id) => !keep.includes(id));
    for (const w of d.waiting) if (keep.includes(w.id)) w.computerId = null;
    this.save();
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

  // Tries the waiting storage again (every few minutes) until a storage host is online or it is removed.
  retryWaiting() {
    if (this.retrying) return this.retrying;
    this.retrying = (async () => {
      const e = this.engine;
      if (!e.user || !e.identity?.deviceId) return 0;
      let done = 0;
      for (const w of [...this.data().waiting]) {
        try {
          const r = await e.rentStorage({ gb: w.gb, agreeRules: w.rules });
          const d = this.data();
          d.waiting = d.waiting.filter((x) => x.id !== w.id);
          for (const c of Object.values(d.computers)) {
            if (c.rentalIds?.includes(w.id)) c.rentalIds = [...c.rentalIds.filter((id) => id !== w.id), ...r.rentalIds];
          }
          this.save();
          done += 1;
        } catch (err) {
          e.log(`cart: storage still waiting: ${err.message}`);
        }
      }
      return done;
    })().finally(() => {
      this.retrying = null;
    });
    return this.retrying;
  }
}

module.exports = { Cart, warningsOf, WAIT_TEXT };
