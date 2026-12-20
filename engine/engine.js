'use strict';
// The FastCompute engine: everything that is not UI. Runs as an Electron utility process
// (see engine/main.js) or headless for tests. The UI talks to it through call(method, params)
// (allowlist: app/shared/contract.js) and listens to its events.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Profile, PRICE_MAX } = require('./profile');
const { detectMachine, pcCode } = require('./machine');
const { loadIdentity } = require('./identity');
const { LocalHubClient } = require('./hub/local-client');
const { SupabaseHubClient } = require('./hub/supabase-client');
const { loadGoogleClient, googleSignIn, fetchAvatar } = require('./google-auth');
const { Tor } = require('./net/tor');
const { Transport } = require('./net/transport');
const { Relay } = require('./net/relay');
const { PortMapper } = require('./net/portmap');
const { powershell } = require('./winutil');
const { MICRO, toCredits, toMicro, readJson, writeJson, debounce, clamp, every } = require('./util');
const { HostRole } = require('./roles/host');
const { RenterRole } = require('./roles/renter');
const { Cart } = require('./cart');
const { ENDED, shareOfRental } = require('./roles/common');
const legal = require('./legal');
const { APP_VERSION, compareVersions } = require('./version');

const SYNC_MS = 15000;
const MAX_ACCOUNTS = 8; // accounts kept on one PC for switching
const AUTO_SIGN_IN_RETRY_MS = 60 * 1000;
const HUB_NEEDED = 14; // the oldest hub (supabase/setup.sql version) this app fully works with (older: "Updating")
const HUB_CHECK_MS = 30 * 60 * 1000;

// ---- unit conversions between the UI (credits, camelCase) and the hub (micro-credits, snake_case)
// Storage: credits per GB per 30 days (one-time for v10-v14). Hubs before v10 only know a price per GB-day ('gb_day'), so
// gb_day = gb / 10 is sent too, and read when 'gb' is missing.
const PRICE_KEYS = {
  minipc: { cpuCoreHour: 'cpu_core_h', ramGbHour: 'ram_gb_h', diskGbDay: 'disk_gb_day', netGb: 'net_gb' },
  storage: { storageGb: 'gb' },
  gpu: { gpuMinute: 'gpu_min' },
};
const SPEC_KEYS = { cores: 'cores', ramGb: 'ram_gb', diskGb: 'disk_gb', gb: 'gb', slots: 'slots' };

function pricesToMicro(kind, prices = {}) {
  const out = {};
  for (const [ui, db] of Object.entries(PRICE_KEYS[kind])) {
    if (prices && prices[ui] !== undefined) out[db] = toMicro(clamp(Number(prices[ui]) || 0, 0, PRICE_MAX[ui] ?? 1000));
  }
  if (out.gb !== undefined) out.gb_day = Math.round(out.gb / 10);
  return out;
}

function pricesFromMicro(kind, prices) {
  if (!prices || typeof prices !== 'object') return null;
  const out = {};
  // Keep the unit price exact through checkout: rounding before multiplying can change the bill.
  for (const [ui, db] of Object.entries(PRICE_KEYS[kind])) out[ui] = Number(prices[db] || 0) / MICRO;
  if (kind === 'storage' && prices.gb === undefined) out.storageGb = Number(prices.gb_day || 0) * 10 / MICRO;
  return out;
}

// Every share this PC can publish ("Share your PC", rented on the Rent page). Older versions also had "Share a part"
// shares (hub share_as 'ram'|'cpu'|'gpu'|'storage'): see retireOldParts.
function sharesOf(sharing) {
  return [
    { id: 'minipc', kind: 'minipc', shareAs: 'pc', cfg: sharing.minipc },
    { id: 'storage', kind: 'storage', shareAs: 'pc', cfg: sharing.storage },
    { id: 'gpu', kind: 'gpu', shareAs: 'pc', cfg: sharing.gpu },
  ];
}

// Cores, RAM (GB) and storage (GB) one share takes away from this PC while it is on.
function shareNeeds(share) {
  const c = share.cfg || {};
  const n = (v) => Math.max(0, Number(v) || 0);
  if (share.id === 'minipc') return { cores: n(c.cores), ramGb: n(c.ramGb), gb: 0 };
  if (share.kind === 'storage') return { cores: 0, ramGb: 0, gb: n(c.gb) };
  return { cores: 0, ramGb: 0, gb: 0 };
}

// "People at the same time" on the whole-PC share (hub v11 places, offers.slots): 1 to 4, and never more than the
// cores, GB of memory or GB of disk shared, because each person gets an equal part with at least 1 of each.
const PEOPLE_MAX = 4;
function peopleMax(c = {}) {
  const n = (v) => Math.max(1, Math.floor(Number(v) || 1));
  return Math.max(1, Math.min(PEOPLE_MAX, n(c.cores), n(c.ramGb), n(c.diskGb)));
}
function peopleOf(c = {}) {
  return clamp(Math.round(Number(c.slots) || 1), 1, peopleMax(c));
}
const UBUNTU_NOT_READY = 'This PC can not get Ubuntu ready right now. Pick Alpine or Terminal, or another PC.';
// What hosts tell the hub about their Ubuntu desktops (hub v12 list_offers desktop_state for Ubuntu 24.04, hub v13
// desktops.ubuntu2604 / desktops.ubuntu2610 for the newer ones).
const DESKTOP_STATES = ['idle', 'building', 'ready', 'error', 'unsupported'];
// The desktops a renter can pick (engine/roles/host.js DESKTOPS): 'ubuntu' = Ubuntu 24.04, 'ubuntu2604' = Ubuntu 26.04,
// 'ubuntu2610' = Ubuntu 26.10.
const { DESKTOPS, isDesktop, serverKey } = require('./roles/host');
// A desktop can be rented from a hub offer (snake_case) when that PC has it ready, or is getting it ready right now
// (the renter watches it get ready, free until it starts). Older hosts and hubs only say ready or not for Ubuntu
// 24.04, and nothing for the newer ones (then they can't be picked there).
const desktopReadyAt = (o, os) => (os === 'ubuntu' ? o.desktop_ready === true : o.desktops?.[os]?.state === 'ready');
const ubuntuCanStart = (o, os = 'ubuntu') => desktopReadyAt(o, os)
  || (os === 'ubuntu' ? o.desktop_state === 'building' : o.desktops?.[os]?.state === 'building');
// hub v13 list_offers desktops: { ubuntu2604: { state, pct }, ubuntu2610: ... } -> only known names, words and numbers.
// hub v15 list_offers servers (the Ubuntu Servers, V0.0.2.1 hosts): { ubuntu: { state, pct }, ubuntu2604: ..., ...}
// the same way (with 24.04). A missing one: that PC can't make that Server (an older host or hub).
function desktopsOf(o, field = 'desktops') {
  const out = {};
  const src = o[field] && typeof o[field] === 'object' ? o[field] : {};
  for (const os of Object.keys(DESKTOPS)) {
    if (os === 'ubuntu' && field === 'desktops') continue;
    const d = src[os];
    if (!d || typeof d !== 'object' || !DESKTOP_STATES.includes(d.state)) continue;
    const pct = Number(d.pct);
    out[os] = { state: d.state, pct: d.pct !== null && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null };
  }
  return out;
}
// An Ubuntu Server can be rented on a PC that has it ready, or is getting it ready right now (like the desktops).
const serverReadyAt = (o, os) => o.servers?.[os]?.state === 'ready';
const serverCanStart = (o, os) => serverReadyAt(o, os) || o.servers?.[os]?.state === 'building';
const SERVER_NOT_READY = "This PC can't get Ubuntu Server ready right now. Pick Desktop, or another PC.";
// "Why are you renting this?" (V0.0.2.1, hub v15 rentals.use_reason): null = skipped.
const USE_REASONS = ['ai', 'gaming', 'render', 'general'];
function useReasonOf(v) {
  if (v === undefined || v === null || v === '' || v === 'skip') return null;
  if (!USE_REASONS.includes(v)) throw new Error('Pick a reason, or Skip.');
  return v;
}
// "Desktop or Server?" (V0.0.2.1): only for the Ubuntus; anything else has none (null).
function editionOf(system, v) {
  if (!isDesktop(system)) return null;
  if (v === undefined || v === null || v === '' || v === 'desktop') return 'desktop';
  if (v === 'server') return 'server';
  throw new Error('Pick Desktop or Server.');
}

function specFromDb(spec = {}) {
  const out = {};
  for (const [ui, db] of Object.entries(SPEC_KEYS)) if (spec[db] !== undefined) out[ui] = Number(spec[db]);
  return out;
}

function intIn(v, lo, hi, name) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name} must be between ${lo} and ${hi}`);
  return n;
}

// How a rental is paid: credits ('platform') or Bonus hours ('cash_hours': pay for time; the host says yes first).
function payWithOf(v) {
  if (v === undefined || v === null || v === '') return 'platform';
  if (v !== 'platform' && v !== 'cash_hours') throw new Error('Pick credits or Bonus hours.');
  return v;
}

const INBOX_TEXT = {
  rental_new: (p) => (p.role === 'standby'
    ? ['info', 'You are now a backup host for someone. You earn Bonus hours while you keep their copy.']
    : ['success', 'Someone rented space on your PC! You are earning credits.']),
  rental_ended: (p) => ['info', p.reason === 'out_of_credit' ? 'A rental ended because the renter ran out of credits.'
    : p.reason === 'host_left' ? 'A rental ended because its host stopped sharing (after a notice).'
      : p.reason === 'cash_removed' ? 'A rental paid with Cash credits was stopped, because Cash credits were removed.'
        // hub v15 (review 3): a graphics card rented with an old app whose PC went quiet
        : p.reason === 'renter_gone' ? 'A graphics card rental ended: the renter\'s FastCompute was closed for more than 3 minutes.'
          : 'A rental has ended.'],
  rental_request: () => ['info', 'Someone wants to pay you with Bonus hours. Say yes or no on the Home page (you earn Trust Score).'],
  request_accepted: () => ['success', 'The host said yes to your Bonus hours. Starting now.'],
  request_denied: (p) => ['warn', p.reason === 'request_expired' ? 'The host did not answer in time. Try another host.' : 'The host said no. Try another host.'],
  host_leaving: (p) => ['warn', p.moving
    ? 'A host you rent from is leaving soon. Your mini-PC will move to another PC by itself. Save your work.'
    : 'A host you rent from is leaving soon. Copy anything you need before then (see My stuff).'],
  host_staying: () => ['info', 'Good news: your host is staying. Nothing changes.'],
  failover: (p) => ['warn', p.reason === 'host_moved' ? 'Your host left. Moving your mini-PC to its new PC…'
    : 'Your host went offline. Moving your mini-PC to its backup host…'],
  promoted: (p) => ['info', p.reason === 'host_moved' ? 'A mini-PC moved to your PC because its host left.'
    : 'A mini-PC moved to your PC because its main host went offline.'],
  rental_moved: (p) => ['info', p.reason === 'host_moved' ? 'A mini-PC moved to another PC, as you said. Thanks for the notice!'
    : 'A mini-PC moved away from your PC.'],
  // hub v14: credits taken back for cheating (it also stays as a banner, see noteCheatWarning)
  cheat_warning: (p) => ['error', String(p.text || 'We took back credits that were got by cheating.').slice(0, 300)],
  storage_renew_low: (p) => ['warn', `Storage renewals need ${Number(p.need_micro) / MICRO} credits soon. Earn credits or download your files.`],
};

// "Stop sharing" with notice: how many minutes people can get (the hub decides the Trust Score: 45+ minutes cost nothing).
const NOTICE_MINUTES = [10, 30, 60];

// Hub v15 "view only" (hub_info active_min): the sentence for this version, and the status line of shares that are on.
const viewOnlyText = (latest) => `This version of FastCompute (V${APP_VERSION}) can't rent or share any more. `
  + (latest ? `Please update to V${latest} to rent and share again.` : 'Please update FastCompute to rent and share again.');
const PAUSED_SHARE = { kind: 'warn', text: "Paused. This version can't share any more. Update to share again." };

// A fee from hub_info (the part of what renters pay that the hub keeps, 0 to 1), or null (none, or not a fee).
const feeOf = (v) => ((typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number(v) >= 0 && Number(v) <= 1 ? Number(v) : null);

class Engine extends EventEmitter {
  constructor({ profileName = 'default', config = {}, bridge, log = () => {} }) {
    super();
    this.config = config;
    this.bridge = bridge;
    this.log = log;
    this.profile = new Profile({ name: profileName, root: config.root });
    this.ready = false;
    this.user = null;
    this.avatar = null;
    this.identity = null;
    this.sync = null;
    this.publishedOffers = new Set(); // 'kind:shareAs' this PC published since signing in (the last sync may not show them yet)
    this.inboxAfter = null;
    this.tor = null;
    this.torStatus = { state: 'off', progress: 0, message: '' };
    this.accountQueue = Promise.resolve();
    this.accountBusy = false;
    this.accountCache = null;
    this.avatars = new Map(); // account id -> data: URL (kept accounts' pictures)
    this.switchingTo = null;
    this.googlePending = null; // the Google sign-in waiting for the browser
    this.googleUrl = null;
    this.stopping = null;
    this.hubInfo = null;       // hub_info: { hub, latest, min, download, support }
    this.hubOld = false;       // the hub is older than this app needs (it is being updated)
    this.hubDownSince = Date.now();
    this.outOfSupport = null;  // { message }: this app is too old, only updating works
    // { message, latest }: hub v15 "view only": this app is too old to rent or share (hub_info active_min); everything
    // else still works (the wallet, updates), and people's rentals that already run go on until they end
    this.rentShareBlocked = null;
    this.blocked = null;       // { kind: 'account'|'ip', message }: banned
    this.hostNeeded = false;   // the hub wants the host promise before sharing again
    this.pendingHost = null;   // { id: share id | '*', version }: host promise to send with the next publish
    this.updater = null;
    this.hotfix = null; // engine/hotfix.js
    this.cart = new Cart(this); // the Rent page cart, assembled into one computer (engine/cart.js)
    this.emitState = debounce(() => this.emit('state', this.state()), 120);
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    this.machine = await detectMachine({ dataDir: this.profile.dir });
    this.profile.loadSettings(this.machine);
    if (this.profile.oldParts?.length) this.log(`"Share a part" was removed: turned off ${this.profile.oldParts.join(', ')}`);
    if (this.profile.switchedToFast) this.log('Private mode is now off (the new default since V0.0.2.0: faster response time)');
    await this.profile.unlockSecrets(this.bridge.protector);
    if (this.profile.lostKey) this.log(`the saved sign-in could not be opened (${this.profile.lostKey}): starting fresh, please sign in again`);
    this.vendorDir = this.config.vendorDir || path.join(this.profile.root, 'vendor');
    this.transportMode = this.config.transport || (this.profile.settings.privateMode ? 'tor' : 'tcp');

    this.hostRole = new HostRole(this);
    this.renterRole = new RenterRole(this);
    this.hostRole.on('changed', () => this.emitState());
    this.hostRole.on('ready-changed', () => this.publishOffers().catch((e) => this.log(`publish: ${e.message}`)));
    this.renterRole.on('changed', () => this.emitState());
    // The private relay (net/relay.js): tunnels from renters that come through it go to the host role like any other.
    // With Private mode off it also makes and answers the direct lines ("faster response time"), and in the app it asks
    // the home router to open their ports (net/portmap.js).
    const portmap = typeof this.bridge?.relayStart === 'function' ? new PortMapper({ log: (l) => this.log(`router: ${l}`) }) : null;
    this.relay = new Relay({ engine: this, portmap });
    // Router ports an earlier run could not close (FastCompute was closed hard) go, in the background (never blocks).
    if (portmap) setTimeout(() => portmap.cleanup(), 5000).unref?.();
    this.relay.setFast(this.fastMode());
    this.relay.on('stream', (stream) => this.hostRole.accept(stream));

    this.hub = this.createHub();
    this.hub.on('status', (up) => {
      if (!up) {
        this.hubDownSince = Date.now();
        // after a short while "Connecting" becomes "Offline" on the status light
        setTimeout(() => this.emitState(), 21000).unref?.();
      } else {
        this.checkHub().catch(() => {});
      }
      if (up && this.hub.userId && !this.user) {
        this.autoSignIn().catch((e) => {
          if (!this.user) this.toast('error', e.message);
        });
      }
      if (up && this.user) this.syncNow();
      this.emitState();
    });
    // The hub client renewed a sign-in: keep the new tokens (the old ones stop working once renewed). If the app
    // started offline, this is also the moment it can carry on with that account.
    this.hub.on('session-changed', (s) => {
      this.keepSession(s);
      if (!this.user && this.hub.userId) this.autoSignIn().catch(() => {});
    });
    this.hub.on('notify', (m) => {
      if (m?.kind === 'relay') this.relay.poll();
      else this.syncNow();
    });
    this.hub.on('session-expired', () => {
      this.profile.deleteSecret('session');
      if (this.user) {
        this.dropAccount(this.user.id); // its kept sign-in is no good any more
        this.toast('warn', 'Please sign in again.');
      }
      this.signedOut();
    });
    this.hub.start(this.profile.readSecret('session'));
    this.stopHubCheck = every(HUB_CHECK_MS, () => this.checkHub().catch(() => {}));
    this.startUpdater();
    this.startHotfixes();
    this.bridge.gpuInfo().then((g) => {
      if (g && g.supported) Object.assign(this.machine, { gpuSupported: true, gpuName: g.name || this.machine.gpuName });
      else this.machine.gpuSupported = false;
      this.emitState();
    }).catch(() => {});

    this.ready = true;
    this.emitState();
  }

  createHub() {
    const hub = this.config.hub || { mode: 'local', url: 'ws://127.0.0.1:8787' };
    if (hub.mode === 'supabase') {
      return new SupabaseHubClient({
        url: hub.url,
        anonKey: hub.anonKey,
        store: { get: () => this.profile.readSecret('supabase-auth', {}), set: (v) => this.profile.writeSecret('supabase-auth', v) },
      });
    }
    return new LocalHubClient({ url: hub.url });
  }

  // ------------------------------------------------------------------ versions, updates, bans

  // Auto-updates from GitHub (engine/updater.js). Tests and the local test hub only check when asked (update.check),
  // unless config.updates gives its own address.
  startUpdater() {
    if (this.config.updates === false) return;
    try {
      const { Updater } = require('./updater');
      const opts = this.config.updates && typeof this.config.updates === 'object' ? this.config.updates : {};
      this.updater = new Updater({
        ...opts,
        appVersion: APP_VERSION,
        dataDir: this.profile.root,
        hubLatest: () => this.hubInfo?.latest || null,
        busyHosting: () => this.busyHosting(),
        launchInstaller: (o) => this.bridge.installUpdate(o),
        log: (m) => this.log(`update: ${m}`),
      });
      this.updater.on('changed', () => this.emitState());
      const auto = this.hub.mode !== 'local' || Object.keys(opts).length > 0;
      if (auto) this.updater.start();
    } catch (e) {
      this.log(`updater: ${e.message}`);
    }
  }

  // Hotfixes (engine/hotfix.js): important fixes for this same version, only the changed files. Only the installed app
  // takes them (it starts again to put them in), unless config.hotfix gives its own address (tests).
  startHotfixes() {
    if (this.config.hotfix === false) return;
    try {
      const { HotfixUpdater } = require('./hotfix');
      const opts = this.config.hotfix && typeof this.config.hotfix === 'object' ? this.config.hotfix : {};
      this.hotfix = new HotfixUpdater({
        ...opts,
        appVersion: APP_VERSION,
        dataDir: this.profile.root,
        busy: () => this.busyForHotfix(),
        restart: (o) => this.bridge.restartForHotfix(o),
        log: (m) => this.log(m),
      });
      this.hotfix.on('changed', () => this.emitState());
      this.hotfix.on('restarting', ({ inMs }) => {
        this.toast('info', `FastCompute restarts in ${Math.max(1, Math.round(inMs / 1000))} seconds to put in an important fix.`);
      });
      const auto = (this.config.packaged && this.hub.mode !== 'local') || Object.keys(opts).length > 0;
      if (auto) this.hotfix.start();
    } catch (e) {
      this.log(`hotfix: ${e.message}`);
    }
  }

  // Putting a hotfix in restarts FastCompute: that waits while people use this PC (their mini-PCs restart) or while
  // this PC uses rented computers (their windows close and open again).
  busyForHotfix() {
    return this.busyHosting() + this.rentalsToStopHere().length;
  }

  // The hotfix banner while one waits to go in (it uses the known-problems banner).
  hotfixNotices() {
    const h = this.hotfix?.status();
    if (!h || h.phase !== 'waiting' || !h.number) return [];
    const id = `hotfix-${APP_VERSION}-${h.number}`;
    if (this.updater?.isDismissed(id)) return [];
    return [{
      id,
      level: 'info',
      text: 'An important fix for FastCompute is ready. It goes in by itself when nobody is using this PC (at most 1 hour), and FastCompute restarts for it.',
    }];
  }

  // Hub v14: the signed-in profile, with this PC's scrambled code (the free 200 credits come once per PC). A hub before
  // v14 has no p_pc_code: then it is asked without it (only while the hub is being updated).
  async ensureProfile() {
    if (!this.pcCodeValue) {
      const local = this.hub?.mode === 'local';
      this.pcCodeValue = await pcCode({ root: this.profile.root, extra: local ? `local:${this.profile.name}` : '' });
    }
    try {
      return await this.hub.rpc('ensure_profile', { p_pc_code: this.pcCodeValue });
    } catch (e) {
      if (!e.hubOld) throw e;
      return this.hub.rpc('ensure_profile');
    }
  }

  // Hub v14: "we took back credits because of cheating" stays as a banner until closed (also after a restart).
  loadCheatNotices() {
    this.cheatWarnings = this.user ? readJson(this.profile.path(`warnings-${this.user.id}.json`), []) : [];
    if (!Array.isArray(this.cheatWarnings)) this.cheatWarnings = [];
  }

  noteCheatWarning(item) {
    if (!this.user || !item) return;
    const list = Array.isArray(this.cheatWarnings) ? this.cheatWarnings : [];
    const id = `cheat-${this.user.id}-${item.id}`;
    if (list.some((w) => w.id === id)) return;
    const text = String(item.payload?.text || 'We took back credits that were got by cheating. This is your only warning: '
      + 'if it happens again, your account will be banned from FastCompute.').slice(0, 400);
    this.cheatWarnings = [...list, { id, text }].slice(-5);
    writeJson(this.profile.path(`warnings-${this.user.id}.json`), this.cheatWarnings);
  }

  cheatNotices() {
    return (Array.isArray(this.cheatWarnings) ? this.cheatWarnings : [])
      .filter((w) => !this.updater?.isDismissed(w.id))
      .map((w) => ({ id: w.id, level: 'warn', text: w.text }));
  }

  // Asks the hub which app versions it serves. An app older than its minimum is out of support (update popup); one older
  // than active_min (hub v15) is "view only": it can't rent or share any more (a banner; see setRentShareBlocked).
  checkHub() {
    if (this.checkingHub) return this.checkingHub;
    this.checkingHub = (async () => {
      try {
        const info = await this.hub.info();
        this.hubInfo = info && typeof info === 'object' ? info : null;
        this.hubOld = !this.hubInfo || Number(this.hubInfo.hub) < HUB_NEEDED;
        if (this.hubInfo) this.relay?.setEnabled(this.hubInfo.relay === true);
        // The direct line needs a hub that passes its setup messages: tell the hub (again) how to reach this PC when
        // that changes (the address gets or loses p2p: 1).
        const links = this.hubHasLinks();
        if (links !== this.hubLinks) {
          this.hubLinks = links;
          if (this.user) this.syncNow();
        }
        if (this.hubInfo?.min && compareVersions(APP_VERSION, this.hubInfo.min) < 0) {
          this.outOfSupport = {
            message: `This version of FastCompute (V${APP_VERSION}) is out of support. Please update to the newest version `
              + `(V${this.hubInfo.latest}) to keep using FastCompute.`,
          };
        } else if (this.outOfSupport && this.hubInfo) {
          this.outOfSupport = null;
        }
        const activeMin = this.hubInfo?.active_min;
        if (activeMin && compareVersions(APP_VERSION, activeMin) < 0) {
          const latest = this.hubInfo.latest || null;
          this.setRentShareBlocked({ message: viewOnlyText(latest), latest });
        } else if (this.rentShareBlocked && this.hubInfo) {
          this.setRentShareBlocked(null);
        }
      } catch (e) {
        if (e.hubOld) this.hubOld = true;
        this.log(`hub info: ${e.message}`);
      } finally {
        this.checkingHub = null;
        this.emitState();
      }
    })();
    return this.checkingHub;
  }

  // Hub v15 "view only" on (v = { message, latest }) or off (null). While it is on, this PC's shares take no new
  // renters (their offers are sent as not active; the people using them now go on until their rentals end) and nothing
  // new can be rented. When it goes off, the shares that are on take renters again.
  setRentShareBlocked(v) {
    const next = v ? { message: String(v.message), latest: v.latest || null } : null;
    const was = this.rentShareBlocked;
    if (JSON.stringify(was) === JSON.stringify(next)) return;
    this.rentShareBlocked = next;
    if (!was !== !next) {
      this.viewOnlyPublished = false;
      this.log(next ? `view only: ${next.message}` : 'view only is over: this version can rent and share again');
      if (this.user) this.publishOffers().catch((e) => this.log(`publish: ${e.message}`));
    }
    this.emitState();
  }

  // Renting and turning a share on refuse while this version is view only (updating still works).
  requireRentShare() {
    if (this.rentShareBlocked) throw Object.assign(new Error(this.rentShareBlocked.message), { tooOldToRentShare: true });
  }

  requireCheckout() {
    if (!(Number(this.hubInfo?.hub) >= 15)) throw new Error('Storage checkout needs a newer hub. Try again later.');
  }

  // Hub errors the whole app reacts to: the hub is being updated, this app is out of support or view only, or a ban.
  noteHubError(e) {
    if (!e) return;
    let changed = false;
    if (e.hubOld && !this.hubOld) [this.hubOld, changed] = [true, true];
    if (e.outOfSupport) {
      // The app's own sentence wins (hub_info may have given it already); the hub's words end with the download
      // link, which the update popup shows as its button instead.
      const message = this.outOfSupport?.message || String(e.message || '').replace(/:\s*https?:\/\/\S+\s*$/, '.');
      if (this.outOfSupport?.message !== message) [this.outOfSupport, changed] = [{ message }, true];
    }
    if (e.tooOldToRentShare && !this.rentShareBlocked) {
      // (hub_info said nothing yet, or the hub was changed since: the hub's own words, they name the new version)
      const message = String(e.message || '').replace(/:\s*https?:\/\/\S+\s*$/, '.');
      const latest = /update to V(\d+(?:\.\d+){0,3})/i.exec(message)?.[1] || this.hubInfo?.latest || null;
      this.setRentShareBlocked({ message, latest });
    }
    if (e.blocked) [this.blocked, changed] = [{ kind: e.blocked, message: e.message }, true];
    if (changed) this.emitState();
  }

  hubStatus() {
    if (!this.hub?.ready) return Date.now() - this.hubDownSince < 20000 ? 'connecting' : 'down';
    return this.hubOld ? 'old' : 'ok';
  }

  // People using this PC right now (updating now would stop their PCs).
  busyHosting() {
    return (this.sync?.hosting || []).filter((h) => h.role === 'main' && !ENDED.has(h.state) && h.state !== 'requested').length;
  }

  async stop() {
    clearTimeout(this.autoSignInTimer);
    this.autoSignInTimer = null;
    this.stopped = true;
    if (this.stopSync) this.stopSync();
    if (this.stopHubCheck) this.stopHubCheck();
    this.updater?.stop();
    this.hotfix?.stop();
    const closingPorts = this.relay?.stop(); // (closes the ports routers opened for direct lines)
    await this.hostRole?.stop().catch(() => {});
    await this.renterRole?.stop().catch(() => {});
    await closingPorts?.catch?.(() => {});
    this.tor?.stop();
    this.hub?.close();
  }

  // ------------------------------------------------------------------ accounts
  // More than one account can be kept on this PC (account switching). Each kept account's sign-in is stored,
  // encrypted, in the 'accounts' secret; the current one is also the hub client's own session. Switching never
  // signs an account out, so switching back needs no Google sign-in.

  // Account changes run one at a time (double clicks, a switch while a sign-in is finishing).
  exclusive(fn) {
    const run = this.accountQueue.then(async () => {
      this.accountBusy = true;
      try {
        return await fn();
      } finally {
        this.accountBusy = false;
      }
    });
    this.accountQueue = run.catch(() => {});
    return run;
  }

  // At start (or when the hub is back): carry on with the account the hub client is still signed in as.
  // Queued like every account change, so a switch clicked meanwhile never mixes two accounts. If the hub can't
  // be reached it tries again every minute (the person can also pick the account on the sign-in page).
  autoSignIn() {
    clearTimeout(this.autoSignInTimer);
    this.autoSignInTimer = null;
    return this.exclusive(async () => {
      if (this.user || !this.hub.userId || this.stopped) return;
      try {
        await this.afterSignIn();
      } catch (e) {
        this.log(`automatic sign-in: ${e.message}`);
        if (!this.stopped) {
          this.autoSignInTimer = setTimeout(() => this.autoSignIn().catch(() => {}), AUTO_SIGN_IN_RETRY_MS);
          this.autoSignInTimer.unref?.();
        }
        throw e;
      }
    });
  }

  // Keeps the newest tokens of a kept account (the hub client renews them about every hour).
  keepSession(s) {
    if (!s?.user_id || !s.refresh_token || !this.profile.secretKey) return;
    const list = this.accountList();
    const old = list.find((a) => a.id === s.user_id);
    if (!old || old.session?.refresh_token === s.refresh_token) return;
    this.saveAccounts(list.map((a) => (a.id === s.user_id ? { ...a, session: s } : a)));
  }

  // acceptTerms: { version, ageGroup } = the person agreed to these Terms in the app right before signing in.
  async signInDev(name, acceptTerms) {
    if (this.hub.mode !== 'local') throw new Error('test login only works with the local test hub');
    const terms = legal.checkTerms(acceptTerms);
    return this.exclusive(async () => {
      const previous = await this.leaveAccount();
      await this.enterAccount(() => this.hub.login({ mode: 'dev', name }), previous, { terms });
      return { ok: true };
    });
  }

  async signInGoogle({ acceptTerms } = {}) {
    const terms = legal.checkTerms(acceptTerms);
    const file = this.config.googleClientFile;
    if (!file) throw new Error('Google sign-in is not set up yet (no Google client file configured).');
    if (this.googlePending) {
      // Clicked again, maybe after closing the browser tab: show the same Google page again.
      if (this.googleUrl) await this.bridge.openExternal(this.googleUrl);
      return this.googlePending;
    }
    const client = loadGoogleClient(file);
    this.toast('info', 'A browser window opened. Pick your Google account there.');
    this.googlePending = (async () => {
      try {
        await googleSignIn({
          client,
          openBrowser: (url) => {
            this.googleUrl = url;
            return this.bridge.openExternal(url);
          },
          // Runs before the browser page answers, so the page can greet the person who signed in.
          finish: (g) => this.exclusive(async () => {
            const email = String(g.profile.email || '').toLowerCase();
            if (this.user && email && email === String(this.user.email || '').toLowerCase()) return { name: this.user.name };
            const previous = await this.leaveAccount();
            await this.enterAccount(() => this.hub.login({ mode: 'google', idToken: g.idToken, nonce: g.rawNonce }), previous, { terms });
            return { name: this.user?.name || g.profile.name };
          }),
        });
        return { ok: true };
      } finally {
        this.googlePending = null;
        this.googleUrl = null;
      }
    })();
    return this.googlePending;
  }

  async switchAccount({ id } = {}) {
    return this.exclusive(async () => {
      const target = this.accountList().find((a) => a.id === id);
      if (!target) throw new Error('That account is not on this PC any more.');
      if (this.user?.id === id) return { ok: true };
      this.switchingTo = id;
      this.emitState();
      try {
        const previous = await this.leaveAccount();
        const login = async () => {
          // The hub client is already signed in as this account (its automatic start failed, for example while
          // offline): use that live sign-in. The kept copy may hold older tokens that were renewed since.
          if (this.hub.userId === id) return;
          await this.hub.importSession(target.session);
          // Signing in may have renewed its tokens (the old ones stop working): keep the new ones right away.
          const fresh = await this.hub.exportSession().catch(() => null);
          if (fresh) this.saveAccounts(this.accountList().map((a) => (a.id === id ? { ...a, session: fresh } : a)));
        };
        try {
          await this.enterAccount(login, previous, { dropOnFail: id });
        } catch (e) {
          if (e.needsSignIn) throw new Error(`${target.name || 'That account'} has to sign in with Google again. Use "Add another account".`);
          throw new Error(`Could not switch accounts right now (${e.message}). Check your internet and try again.`);
        }
        return { ok: true };
      } finally {
        this.switchingTo = null;
        this.emitState();
      }
    });
  }

  async forgetAccount({ id } = {}) {
    return this.exclusive(async () => {
      if (this.user?.id === id) throw new Error('This is the account you are using now. Sign out to remove it.');
      const kept = this.accountList().find((a) => a.id === id);
      this.dropAccount(id);
      // Also end that sign-in at the hub (best effort; it is deleted from this PC either way).
      if (kept?.session && this.hub.revokeSession) await this.hub.revokeSession(kept.session).catch(() => {});
      return {};
    });
  }

  async signOut() {
    return this.exclusive(async () => {
      if (!this.user) return {};
      const me = this.user;
      await this.stopRentingHere(me);
      await this.stopSharingHere();
      await this.hub.logout();
      this.profile.deleteSecret('session');
      this.dropAccount(me.id);
      this.signedOut();
      return {};
    });
  }

  // Signs in with `login` and starts everything for that account. If that fails, goes back to `previous`.
  async enterAccount(login, previous, { dropOnFail = null, terms = null } = {}) {
    try {
      await login();
      await this.afterSignIn({ terms });
    } catch (e) {
      this.log(`sign-in: ${e.message}`);
      if (dropOnFail && e.needsSignIn) this.dropAccount(dropOnFail); // its kept sign-in no longer works (not just offline)
      if (previous?.session && !this.user) {
        try {
          await this.hub.importSession(previous.session);
          await this.afterSignIn();
        } catch (e2) {
          this.log(`back to the previous account: ${e2.message}`);
        }
      }
      throw e;
    }
  }

  // Stops using the current account on this PC but keeps it signed in, to switch back to it later.
  async leaveAccount() {
    if (!this.user) {
      // Signed in at the hub but not started here (the automatic sign-in failed): keep that sign-in's newest tokens.
      const id = this.hub.userId;
      if (!id) return null;
      const session = await this.hub.exportSession().catch(() => null);
      if (session) this.keepSession({ ...session, user_id: session.user_id || id });
      return { id, session };
    }
    const me = this.user;
    const session = await this.hub.exportSession().catch(() => null);
    this.rememberAccount(me, session);
    await this.stopRentingHere(me);
    await this.stopSharingHere();
    this.signedOut();
    await this.stopping;
    return { id: me.id, session };
  }

  // What the account rents from this PC stops when it leaves (switch or sign out): the person chose that, so
  // nothing keeps costing credits (or Cash hours) unseen. A Cash-hours request still waiting for its host is
  // cancelled too. Kept files stay: ending a storage rental would delete them.
  rentalsToStopHere() {
    const here = this.identity?.deviceId;
    if (!here) return [];
    return (this.renterRole?.renting || [])
      .filter((r) => r.renter_device === here && r.kind !== 'storage' && (!ENDED.has(r.state) || r.state === 'requested'))
      .map((r) => r.rental_id);
  }

  async stopRentingHere(me) {
    await this.freshSync().catch(() => {}); // include a rental started a moment ago
    const ids = this.rentalsToStopHere();
    let stopped = 0;
    for (const id of ids) {
      try {
        await this.hub.rpc('end_rental', { p_rental: id });
        stopped += 1;
      } catch (e) {
        this.log(`end rental: ${e.message}`);
      }
    }
    if (stopped) this.toast('info', `Stopped ${stopped} rental${stopped === 1 ? '' : 's'} of ${me.name || 'the last account'} on this PC.`);
  }

  // Sharing belongs to this PC, not to an account: it stops when the account changes or signs out.
  async stopSharingHere() {
    let stopped = 0;
    for (const kind of ['minipc', 'storage', 'gpu']) {
      if (this.profile.settings.sharing[kind].enabled) {
        await this.hostRole.releaseAll(kind, 'pc').catch(() => {});
        this.profile.updateSettings({ sharing: { [kind]: { enabled: false, stoppingAt: null } } });
        stopped += 1;
      }
    }
    await this.publishOffers().catch(() => {});
    if (stopped) this.toast('info', 'Sharing on this PC stopped. You can turn it on again on the Share pages.');
  }

  accountList() {
    if (!this.profile.secretKey) return []; // secrets are not unlocked yet
    if (!this.accountCache) {
      const saved = this.profile.readSecret('accounts', null);
      this.accountCache = (Array.isArray(saved?.list) ? saved.list : []).filter((a) => a && typeof a.id === 'string' && a.id);
    }
    return this.accountCache;
  }

  saveAccounts(list) {
    for (const cut of list.slice(MAX_ACCOUNTS)) this.forgetAvatar(cut.id); // the oldest ones beyond the limit
    this.accountCache = list.slice(0, MAX_ACCOUNTS);
    this.profile.writeSecret('accounts', { list: this.accountCache });
    this.emitState();
  }

  // Most recently used first.
  rememberAccount(user, session) {
    const list = this.accountList();
    const old = list.find((a) => a.id === user.id);
    this.saveAccounts([{
      id: user.id, name: user.name || '', email: user.email || null, avatarUrl: user.avatar_url || null,
      session: session || old?.session || null, usedAt: Date.now(),
    }, ...list.filter((a) => a.id !== user.id)]);
  }

  dropAccount(id) {
    this.saveAccounts(this.accountList().filter((a) => a.id !== id));
    this.forgetAvatar(id);
  }

  forgetAvatar(id) {
    this.avatars.delete(id);
    try {
      fs.rmSync(this.avatarFile(id), { force: true });
    } catch {
      // a picture file that can't be deleted is harmless
    }
  }

  accountsState() {
    return this.accountList().map((a) => {
      const current = !!this.user && this.user.id === a.id;
      return {
        id: a.id,
        name: (current ? this.user.name : a.name) || a.email || 'Account',
        email: (current ? this.user.email : a.email) || null,
        avatar: current ? this.avatar : this.savedAvatar(a.id),
        current,
        switching: this.switchingTo === a.id,
        stopsRentals: current ? this.rentalsToStopHere().length : 0,
      };
    });
  }

  // terms: the Terms this person agreed to in the app just now (sign-in through the Terms dialog), saved at the hub.
  async afterSignIn({ terms = null } = {}) {
    if (this.signingIn) return this.signingIn;
    const startedAs = this.hub.userId;
    // The hub client must still hold the account this sign-in started with (never start one account's
    // sharing and rentals with another account's sign-in).
    const sameAccount = (id) => {
      if ((startedAs && this.hub.userId !== startedAs) || (id && this.hub.userId && id !== this.hub.userId)) {
        throw new Error('The account changed while signing in. Please try again.');
      }
    };
    this.signingIn = (async () => {
      if (this.stopping) await this.stopping; // the previous account's mini-PCs and tunnels are fully closed first
      let p;
      try {
        p = await this.ensureProfile();
      } catch (e) {
        this.noteHubError(e);
        throw e;
      }
      this.blocked = null;
      sameAccount(p.id);
      const agreedBefore = !!p.terms_version;
      if (terms) {
        p = await this.hub.rpc('accept_terms', { p_version: terms.version, p_age_group: terms.ageGroup, p_client: 'pc' });
        sameAccount(p.id);
      }
      // Welcomed once: the account's first sign-in (Terms agreed for the first time), not every start or switch while
      // its 200 credits are still unused.
      const firstTime = !!terms && !agreedBefore
        && p.credits_micro === 200 * 1e6 && Number(p.spent_micro) === 0 && Number(p.earned_micro) === 0;
      this.identity = loadIdentity(this.profile, p.id);
      const dev = await this.hub.rpc('register_device', {
        p_pubkey: this.identity.device.public, p_name: os.hostname(), p_info: this.deviceInfo(),
      });
      sameAccount(p.id);
      if (dev.id !== this.identity.deviceId) this.identity.save({ deviceId: dev.id, deviceAlias: dev.alias });
      this.user = p;
      const session = this.hub.session();
      if (session) this.profile.writeSecret('session', session);
      this.rememberAccount(p, await this.hub.exportSession().catch(() => null));
      this.inboxAfter = readJson(this.profile.path(`inbox-${p.id}.json`), {}).after ?? null;
      this.loadAvatar(p.id, p.avatar_url);
      this.startNetwork();
      if (this.stopSync) this.stopSync();
      this.stopSync = every(SYNC_MS, () => this.doSync());
      this.hostRole.start();
      this.renterRole.start();
      if (firstTime) this.toast('success', 'Welcome! You got 200 free credits.');
      // v14: the free 200 credits come once per PC (and once per Google account)
      else if (!!terms && !agreedBefore && p.gift && !p.gift.given && p.gift.note !== 'needs_update') {
        this.toast('info', p.gift.note === 'rejoined'
          ? 'Welcome back! This Google account already got its free 200 credits before, so it starts with 0.'
          : 'Welcome! This PC already gave its free 200 credits to another account, so this one starts with 0. '
            + 'Share your PC to earn credits.');
      }
      this.loadCheatNotices();
      this.emitState();
    })().finally(() => {
      this.signingIn = null;
    });
    return this.signingIn;
  }

  avatarFile(id) {
    return this.profile.path(`avatar-${String(id).replace(/[^a-zA-Z0-9-]/g, '')}.json`);
  }

  savedAvatar(id) {
    if (!this.avatars.has(id)) this.avatars.set(id, readJson(this.avatarFile(id), {}).data || null);
    return this.avatars.get(id);
  }

  async loadAvatar(id, url) {
    let cache = readJson(this.avatarFile(id), {});
    if (!cache.data) {
      const old = readJson(this.profile.path('avatar.json'), {}); // before account switching there was one avatar file
      if (old.url === url && old.data) cache = old;
    }
    if (cache.url === url && cache.data) {
      this.avatar = cache.data;
      this.avatars.set(id, cache.data);
      return;
    }
    this.avatar = null;
    if (!url) return;
    try {
      const data = await fetchAvatar(url);
      if (data) {
        if (this.user?.id === id) this.avatar = data;
        this.avatars.set(id, data);
        writeJson(this.avatarFile(id), { url, data });
        this.emitState();
      }
    } catch {
      // keep the blank avatar
    }
  }

  signedOut() {
    if (this.stopSync) this.stopSync();
    this.stopSync = null;
    this.relay?.reset();
    const stops = [this.hostRole.stop(), this.renterRole.stop()];
    this.stopping = Promise.all(stops.map((s) => s.catch((e) => this.log(`stop: ${e.message}`))));
    this.user = null;
    this.cheatWarnings = [];
    this.avatar = null;
    this.identity = null;
    this.sync = null;
    this.publishedOffers = new Set();
    this.viewOnlyPublished = false;
    this.inboxAfter = null;
    this.blocked = null;
    this.hostNeeded = false;
    this.pendingHost = null;
    this.emitState();
  }

  requireUser() {
    if (!this.user || !this.identity?.deviceId) throw new Error('Please register first (it is free and gives you 200 credits).');
  }

  deviceInfo() {
    const desk = this.hostRole?.ubuntuImage;
    const info = {
      cpu: this.machine.cpuModel, cores: this.machine.cores, ram_gb: this.machine.ramGb,
      gpu_name: this.machine.gpuSupported ? this.machine.gpuName : null, accel: this.machine.accel,
      ubuntu_ready: desk?.state === 'ready',
      // hub v12: renters may also pick Ubuntu while it gets ready here (they watch it; free until it starts)
      ubuntu_state: desk?.state || 'idle',
      ubuntu_pct: Math.max(0, Math.min(100, Math.floor(Number(desk?.progress) || 0))),
    };
    // hub v13: the other Ubuntus the same way (ubuntu2604_state, ubuntu2604_pct, ubuntu2610_state, ubuntu2610_pct)
    for (const os of Object.keys(DESKTOPS)) {
      if (os === 'ubuntu') continue;
      const d = this.hostRole?.desktops?.[os];
      info[`${os}_state`] = d?.state || 'idle';
      info[`${os}_pct`] = Math.max(0, Math.min(100, Math.floor(Number(d?.progress) || 0)));
    }
    // hub v15 (V0.0.2.1): the Ubuntu Servers too (ubuntu_server_state, ubuntu_server_pct, ubuntu2604_server_state, ...).
    // Saying them at all tells the hub this PC can make a Server (older apps can't).
    for (const os of Object.keys(DESKTOPS)) {
      const d = this.hostRole?.desktops?.[serverKey(os)];
      info[`${os}_server_state`] = d?.state || 'idle';
      info[`${os}_server_pct`] = Math.max(0, Math.min(100, Math.floor(Number(d?.progress) || 0)));
    }
    // hub v15: the REAL Ubuntu Desktops (from Ubuntu's own ISO; 26.04 and 26.10 only): ubuntu2604_desktop_state, ...
    // Until one is ready here, a renter's Desktop on this PC is the light desktop ("Light desktop for now").
    for (const os of ['ubuntu2604', 'ubuntu2610']) {
      const d = this.hostRole?.desktops?.[`${os}-desktop`];
      if (!d) continue;
      info[`${os}_desktop_state`] = d.state || 'idle';
      info[`${os}_desktop_pct`] = Math.max(0, Math.min(100, Math.floor(Number(d.progress) || 0)));
    }
    // V0.0.2.1: which Windows this is (EditionID, e.g. Professional or Core = Home, and CurrentBuildNumber, e.g. 26100;
    // engine/machine.js). While the hub has a gpu_pro_fee, graphics cards on Windows 11 Pro pay that lower fee.
    if (this.machine.windowsEdition) info.windows_edition = this.machine.windowsEdition;
    if (this.machine.windowsBuild) info.windows_build = this.machine.windowsBuild;
    return info;
  }

  // V0.0.2.1: the fees the hub keeps of what renters pay (0 to 1), for the UI: the signed-in profile's (new every sync),
  // else hub_info's. gpuPro: the lower fee for graphics cards on Windows 11 Pro (null = off, or an older hub).
  feesState() {
    const mine = this.user?.fees;
    const f = mine && typeof mine === 'object' && 'gpu_pro' in mine ? mine : this.hubInfo?.fees;
    return { platform: feeOf(f?.platform), gpuPro: feeOf(f?.gpu_pro) };
  }

  // ------------------------------------------------------------------ network (Tor / direct)

  // Tor runs in both modes in the real app: with Private mode on it is the only way in and out; with it off it is the
  // backup way when a router blocks the direct line (and the way in for renters with Private mode on). Tests that pick
  // a transport (FASTCOMPUTE_TRANSPORT) get only that one.
  torBackup() {
    return !this.config.transport;
  }

  // Makes the Tor process object once and always hands it to the transport (V0.0.2.0 bug: turning Private mode on
  // while the app ran made a Tor the transport never got, so sharing failed with "reading 'publish'").
  ensureTor() {
    if (!this.tor) {
      this.tor = new Tor({ vendorDir: this.vendorDir, dataDir: this.profile.folder('tor') });
      this.tor.on('status', (s) => {
        this.torStatus = s;
        this.emitState();
      });
    }
    if (this.transport) this.transport.tor = this.tor;
    return this.tor;
  }

  startNetwork() {
    if (this.transportMode === 'tor' || this.torBackup()) this.ensureTor();
    if (!this.transport) {
      this.transport = new Transport({ mode: this.transportMode, tor: this.tor, profile: this.profile, allowTcp: this.config.transport === 'tcp' });
    }
    if (this.tor) {
      this.tor.start().catch((e) => {
        this.log(`tor: ${e.message}`);
        if (this.profile.settings.privateMode) this.toast('error', `Private mode could not start: ${e.message}`);
      });
    }
  }

  // Tor is also used to reach onion hosts when this computer itself is in direct mode.
  async torForConnecting() {
    await this.ensureTor().start();
  }

  // ------------------------------------------------------------------ hub sync

  doSync() {
    if (!this.user || !this.identity) return Promise.resolve();
    if (this.syncPromise) {
      this.syncAgain = true;
      return this.syncPromise;
    }
    this.syncPromise = this.syncOnce().finally(() => {
      this.syncPromise = null;
      if (this.syncAgain) {
        this.syncAgain = false;
        this.syncNow();
      }
    });
    return this.syncPromise;
  }

  // Waits for a sync that STARTS after this call, so it sees anything that just changed in the hub.
  async freshSync() {
    if (this.syncPromise) await this.syncPromise.catch(() => {});
    await this.doSync();
  }

  async syncOnce() {
    try {
      const s = await this.hub.rpc('device_sync', {
        p_device: this.identity.deviceId,
        p_address: this.publishedAddress(),
        p_info: this.deviceInfo(),
        p_inbox_after: this.inboxAfter ?? 0,
      });
      if (!this.user) return;
      this.sync = s;
      this.user = { ...this.user, ...s.profile };
      if (this.blocked) this.blocked = null;
      this.handleInbox(s.inbox || []);
      this.hostRole.onSync(s);
      this.renterRole.onSync(s);
      this.relay.onSync(s);
      this.finishNotices();
      this.retireOldParts().catch((e) => this.log(`old parts: ${e.message}`));
      // View only: shares this PC published before (also in an earlier run) stop taking new renters (tried once).
      if (this.rentShareBlocked && !this.viewOnlyPublished && (s.offers || []).some((o) => o.active)) {
        this.viewOnlyPublished = true;
        this.publishOffers().catch((e) => this.log(`publish: ${e.message}`));
      }
      this.emitState();
    } catch (e) {
      this.noteHubError(e);
      this.log(`sync: ${e.message}`);
    }
  }

  syncNow() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.doSync(), 200);
  }

  // How renters reach this PC, as published in the hub:
  //   * its onion address (Tor): with Private mode on the only way in; with it off the backup way, added once Tor is
  //     ready (renters fall back to it when a router blocks the direct line, and Private-mode renters use it);
  //   * relay: 1 when this app can answer through the private relay;
  //   * Private mode off: p2p: 1, the direct line (net/relay.js).
  // The 127.0.0.1 address the listener has stays out of it, except in tests on one PC (FASTCOMPUTE_TRANSPORT=tcp).
  // Older apps ignore the keys they don't know.
  publishedAddress() {
    const a = this.hostRole.address;
    if (!a) return null;
    const out = { ...a };
    if (out.tcp && this.config.transport !== 'tcp') delete out.tcp;
    if (this.relay?.canAnswer()) out.relay = 1;
    if (this.relay?.p2pOn()) out.p2p = 1;
    return out;
  }

  // Private mode off: direct lines to and from other PCs (Tor stays as the backup way). FASTCOMPUTE_TRANSPORT=tor: Tor only.
  fastMode() {
    return !this.profile.settings.privateMode && this.config.transport !== 'tor';
  }

  // The direct line and the private relay pass their setup messages through the hub (relay_send / relay_inbox, hub
  // v14). An older hub can't: then this PC neither offers nor tries direct lines and Tor carries the tunnels (V0.0.2.0
  // bug: against the v13 hub every direct line failed and renters saw "a router blocks direct connections").
  hubHasLinks() {
    return Number(this.hubInfo?.hub) >= 14;
  }

  // Can this PC reach a host from the hub's list (hub v14 list_offers "reach": tor, direct, relay)? With Private mode on
  // only hosts that take Tor (or the relay, when it is on) can be reached without showing this PC's IP. Older hubs don't
  // say. A host with none of the three only has plain TCP: that shows this PC's IP address, so it is only used in tests
  // on one PC (FASTCOMPUTE_TRANSPORT=tcp) and left out otherwise.
  canReach(o) {
    const r = o?.reach;
    if (!r || typeof r !== 'object') return true;
    if (r.tor) return true;
    if (!(r.direct || r.relay)) return this.config.transport === 'tcp';
    if (r.relay && this.relay?.canAnswer()) return true;
    return !!r.direct && !!this.relay?.p2pOn();
  }

  handleInbox(items) {
    if (!items.length) {
      if (this.inboxAfter === null) this.inboxAfter = 0;
      return;
    }
    const firstLoad = this.inboxAfter === null;
    this.inboxAfter = Math.max(this.inboxAfter || 0, ...items.map((i) => Number(i.id)));
    writeJson(this.profile.path(`inbox-${this.user.id}.json`), { after: this.inboxAfter });
    // A cheating warning is kept even when it came while the app was closed (hub messages last 7 days).
    const warned = items.filter((i) => i.kind === 'cheat_warning');
    for (const item of warned) this.noteCheatWarning(item);
    if (warned.length) this.emitState();
    if (firstLoad) return; // don't replay old news on start
    for (const item of items) {
      const t = INBOX_TEXT[item.kind]?.(item.payload || {});
      if (t) this.toast(t[0], t[1]);
    }
  }

  // ------------------------------------------------------------------ sharing (I am a host)

  // Renters' mini-PCs need WHPX here (QEMU's software emulation isolates them less well); fake test mini-PCs and the
  // FASTCOMPUTE_ALLOW_TCG=1 test switch don't. GPU and storage sharing work either way.
  minipcNeedsWhpx() {
    return this.machine?.accel !== 'whpx' && !this.config.fakeVm && !require('./vm/qemu').tcgAllowed();
  }

  async updateSharing(p = {}) {
    this.requireUser();
    const kind = p.kind;
    if (!['minipc', 'storage', 'gpu'].includes(kind)) throw new Error('bad kind');
    const cur = this.profile.settings.sharing[kind];
    // View only (hub v15): a share that is off can't be turned on. One that is on can still change or turn off.
    if (p.enabled === true && !cur.enabled) this.requireRentShare();
    const next = { ...cur, prices: { ...cur.prices } };
    if ('enabled' in p) next.enabled = !!p.enabled;
    // Turning sharing on needs the host promise ("my own PC, good cooling") every time (legal.get hostText).
    const hostAgreed = p.enabled === true && !cur.enabled ? legal.checkHost(p.agreeHost) : null;
    if (kind === 'minipc' && p.enabled === true && !cur.enabled && this.minipcNeedsWhpx()) throw new Error(require('./vm/qemu').WHPX_NEEDED);
    if (kind === 'minipc') {
      if (p.cores !== undefined) next.cores = intIn(p.cores, 1, Math.max(1, this.machine.cores - 1), 'Cores');
      if (p.ramGb !== undefined) next.ramGb = intIn(p.ramGb, 1, Math.max(1, this.machine.ramGb - 4), 'RAM');
      if (p.diskGb !== undefined) next.diskGb = intIn(p.diskGb, 1, Math.max(1, this.machine.diskFreeGb - 10), 'Disk');
      if (p.slots !== undefined) next.slots = intIn(p.slots, 1, PEOPLE_MAX, 'People at the same time');
    } else if (kind === 'storage') {
      if (p.gb !== undefined) next.gb = intIn(p.gb, 1, Math.max(1, this.machine.diskFreeGb - 5), 'Storage');
    }
    if (p.prices) {
      for (const k of Object.keys(PRICE_KEYS[kind])) {
        if (p.prices[k] === undefined) continue;
        const v = Math.round(Number(p.prices[k]) * 100) / 100 || 0;
        if (v > PRICE_MAX[k]) throw new Error(`That price is too high. The most is ${PRICE_MAX[k]} credits.`);
        next.prices[k] = clamp(v, 0, PRICE_MAX[k]);
      }
    }
    if (p.acceptCashHours !== undefined && kind !== 'storage') next.acceptCashHours = !!p.acceptCashHours; // storage: credits only
    this.fitShare(kind, next, p);
    if (kind === 'minipc') {
      // Each person needs at least 1 core and 1 GB: picking too many people is refused; sharing less lowers it.
      const most = peopleMax(next);
      if (p.slots !== undefined && next.slots > most) {
        throw new Error(`Each person needs at least 1 core and 1 GB of memory. Pick up to ${most} ${most === 1 ? 'person' : 'people'}.`);
      }
      next.slots = peopleOf(next);
    }
    if (p.enabled === true && cur.stoppingAt) await this.cancelNotice(kind, 'pc');
    if (p.enabled === true || !next.enabled) next.stoppingAt = null;
    if (cur.enabled && !next.enabled) await this.hostRole.releaseAll(kind, 'pc');
    this.profile.updateSettings({ sharing: { [kind]: next } });
    if (hostAgreed) this.pendingHost = { id: '*', version: hostAgreed }; // the promise is the person's: sent with the next share published
    if (next.enabled) this.hostRole.ensureRunning(kind);
    await this.publishOffers();
    this.emitState();
    return this.state().sharing;
  }

  // "Stop sharing" while people use the share: they get 10, 30 or 60 minutes of notice. Whole mini-PCs move to
  // another PC by itself when the time is up (the hub does it), and then this share turns off. Waiting requests
  // are answered no, and backup duties for other people's mini-PCs go to other PCs right away (no Trust Score lost).
  // 45+ minutes of notice costs no Trust Score. "Keep sharing" (sharing.update enabled: true) takes the notice back.
  async stopWithNotice(p = {}) {
    this.requireUser();
    const minutes = Number(p.minutes);
    if (!NOTICE_MINUTES.includes(minutes)) throw new Error('Pick 10, 30 or 60 minutes.');
    const share = this.shareRef(p);
    if (!share.cfg?.enabled) return { stoppingAt: null, rentals: 0, trustChange: 0 };
    await this.freshSync().catch(() => {});
    const mine = (this.sync?.hosting || []).filter((h) => h.kind === share.kind && this.hostRole.shareOf(h) === share.shareAs);
    const running = mine.filter((h) => h.role === 'main' && !ENDED.has(h.state));
    if (!running.length) {
      await this.updateSharing({ ...share.ref, enabled: false });
      return { stoppingAt: null, rentals: 0, trustChange: 0 };
    }
    let latest = 0;
    let trustChange = 0;
    const noticed = new Set();
    // If anyone can't be told, every notice given here is taken back, so the app and the hub never disagree.
    const undo = async () => {
      for (const id of noticed) await this.hub.rpc('host_cancel_notice', { p_rental: id }).catch(() => {});
      this.profile.updateSettings({ sharing: share.patch({ stoppingAt: null }) });
      await this.publishOffers().catch(() => {});
      this.emitState();
    };
    const tell = async (list) => {
      for (const h of list) {
        let res;
        try {
          res = await this.hub.rpc('host_give_notice', { p_rental: h.rental_id, p_minutes: minutes });
        } catch (e) {
          this.log(`notice ${h.rental_id.slice(0, 8)}: ${e.message}`);
          await undo();
          throw new Error(`Could not tell everyone who uses it, so nothing changed. Check your internet and try again. (${e.message})`);
        }
        if (res?.quit_at) {
          latest = Math.max(latest, Date.parse(res.quit_at));
          trustChange = Math.min(trustChange, Number(res.trust_change) || 0);
          noticed.add(h.rental_id);
        }
      }
    };
    await tell(running);
    for (const h of mine) {
      if (h.state === 'requested' || (h.role === 'standby' && !ENDED.has(h.state))) {
        await this.hub.rpc('end_rental', { p_rental: h.rental_id }).catch((e) => this.log(`release ${h.rental_id.slice(0, 8)}: ${e.message}`));
      }
    }
    if (!noticed.size) {
      // (the rentals ended in the meantime: nobody to wait for)
      await this.updateSharing({ ...share.ref, enabled: false });
      return { stoppingAt: null, rentals: 0, trustChange: 0 };
    }
    const stoppingAt = new Date(latest).toISOString();
    this.profile.updateSettings({ sharing: share.patch({ stoppingAt }) });
    await this.publishOffers().catch(() => {}); // the share takes no new renters
    await this.freshSync().catch(() => {});
    // someone who rented in the very moment before the share closed gets the same notice
    await tell((this.sync?.hosting || []).filter((h) => h.kind === share.kind && h.role === 'main' && !ENDED.has(h.state)
      && !noticed.has(h.rental_id) && !h.quit_at && this.hostRole.shareOf(h) === share.shareAs));
    const until = new Date(Math.max(latest, Date.parse(stoppingAt))).toISOString();
    if (until !== stoppingAt) this.profile.updateSettings({ sharing: share.patch({ stoppingAt: until }) });
    this.hostRole.backupNow([...noticed]); // copy mini-PCs that will move to their new PC now
    this.emitState();
    return { stoppingAt: until, rentals: noticed.size, trustChange };
  }

  shareRef(p = {}) {
    const sharing = this.profile.settings.sharing;
    if (!['minipc', 'storage', 'gpu'].includes(p.kind)) throw new Error('bad kind');
    return { kind: p.kind, shareAs: 'pc', ref: { kind: p.kind }, cfg: sharing[p.kind], patch: (v) => ({ [p.kind]: v }) };
  }

  // "Keep sharing": takes the notice back on every rental of this share. Throws when the hub could not be told, so
  // the share is never shown as sharing while its renters still get moved or stopped.
  async cancelNotice(kind, shareAs) {
    await this.freshSync().catch(() => {});
    const noticed = (this.sync?.hosting || []).filter((h) => h.kind === kind && h.role === 'main' && h.quit_at
      && !ENDED.has(h.state) && this.hostRole.shareOf(h) === shareAs);
    for (const h of noticed) {
      try {
        await this.hub.rpc('host_cancel_notice', { p_rental: h.rental_id });
      } catch (e) {
        if (!/not your rental/.test(e.message)) throw new Error(`Could not take the notice back. Check your internet and try again. (${e.message})`);
      }
    }
  }

  // After each sync: a share that gave notice turns off once nobody uses it any more (the hub moved or ended its
  // rentals when the time was up), or a minute after its time in case this PC missed that.
  finishNotices() {
    if (this.noticeBusy || !this.user) return;
    const hosting = this.sync?.hosting || [];
    for (const sh of sharesOf(this.profile.settings.sharing)) {
      const at = Date.parse(sh.cfg?.stoppingAt || '');
      if (!sh.cfg?.enabled || !at) continue;
      const busy = hosting.some((h) => h.kind === sh.kind && h.role === 'main' && !ENDED.has(h.state)
        && this.hostRole.shareOf(h) === sh.shareAs);
      if (busy && Date.now() < at + 60000) continue;
      this.noticeBusy = true;
      this.updateSharing({ kind: sh.kind, enabled: false })
        .then(() => this.toast('info', 'Sharing stopped, as you asked. Thanks for telling people first!'))
        .catch((e) => this.log(`stop ${sh.id}: ${e.message}`))
        .finally(() => {
          this.noticeBusy = false;
        });
      return;
    }
  }

  // The most one share can take right now: this PC's limits minus what the other enabled shares take.
  shareMaxFor(id, sharing = this.profile.settings.sharing) {
    const m = this.machine || {};
    const room = { cores: Math.max(1, (m.cores || 2) - 1), ramGb: Math.max(1, (m.ramGb || 8) - 4), gb: Math.max(1, (m.diskFreeGb || 20) - 5) };
    for (const sh of sharesOf(sharing)) {
      if (sh.id === id || !sh.cfg.enabled) continue;
      const n = shareNeeds(sh);
      room.cores -= n.cores;
      room.ramGb -= n.ramGb;
      room.gb -= n.gb;
    }
    const cores = Math.max(0, room.cores);
    const ramGb = Math.max(0, room.ramGb);
    const gb = Math.max(0, room.gb);
    return { cores, ramGb, gb };
  }

  shareMax() {
    const m = this.machine || {};
    const pc = this.shareMaxFor('minipc');
    return {
      minipc: { cores: pc.cores, ramGb: pc.ramGb, diskGb: Math.max(1, (m.diskFreeGb || 20) - 10) },
      storage: { gb: this.shareMaxFor('storage').gb },
    };
  }

  // Never gives the same cores, RAM or space out twice. An amount the person just picked must fit; an amount
  // saved earlier is lowered to fit when its share is turned on.
  fitShare(id, next, p) {
    if (!next.enabled) return;
    const max = this.shareMaxFor(id);
    const fields = { minipc: ['cores', 'ramGb'], storage: ['gb'] }[id] || [];
    const words = { cores: ['cores', 'cores are'], ramGb: ['GB of RAM', 'RAM is'], gb: ['GB of space', 'free space is'] };
    for (const f of fields) {
      if (max[f] < 1) throw new Error(`Nothing is left to share here: your ${words[f][1]} already shared.`);
      if (next[f] > max[f]) {
        if (p[f] !== undefined) throw new Error(`You can share up to ${max[f]} ${words[f][0]} here.`);
        next[f] = max[f];
      }
    }
  }

  async publishOffers() {
    if (!this.user || !this.identity?.deviceId) return;
    const sharing = this.profile.settings.sharing;
    // Places ("People at the same time", p_slots) need hub v11; older hubs don't know the parameter.
    if (!this.hubInfo && sharing.minipc?.enabled) await this.checkHub();
    const places = Number(this.hubInfo?.hub) >= 11;
    let failed = null;
    for (const sh of sharesOf(sharing)) {
      const cfg = sh.cfg;
      // (view only: every share is sent as not active, so nobody new can rent it; settings stay as they are)
      const active = !!cfg.enabled && !cfg.stoppingAt && this.hostRole.ready(sh.kind) && !(sh.kind === 'minipc' && this.minipcNeedsWhpx())
        && !this.rentShareBlocked;
      // (an offer published a moment ago is not in the last sync yet, but turning it off must still reach the hub)
      const key = `${sh.kind}:${sh.shareAs}`;
      const existing = this.sync?.offers?.some((o) => o.kind === sh.kind && (o.share_as || 'pc') === sh.shareAs)
        || this.publishedOffers.has(key);
      if (!active && !existing) continue;
      let cap;
      const prices = cfg.prices;
      if (sh.id === 'minipc') cap = { cores: cfg.cores, ram_gb: cfg.ramGb, disk_gb: cfg.diskGb };
      else if (sh.kind === 'storage') cap = { gb: cfg.gb };
      else cap = { slots: 4 };
      const args = {
        p_device: this.identity.deviceId, p_kind: sh.kind, p_active: active, p_cap: cap,
        p_prices: pricesToMicro(sh.kind, prices), p_internet: true, // mini-PCs use the renter's own internet
        p_accept_cash_hours: sh.kind !== 'storage' && !!cfg.acceptCashHours,
      };
      if (sh.id === 'minipc' && places) args.p_slots = peopleOf(cfg);
      const promise = this.pendingHost;
      if (active && promise && (promise.id === sh.id || promise.id === '*')) args.p_agreed_host = promise.version;
      this.publishedOffers.add(key); // before the answer: a share turned off while it is on its way is turned off too
      try {
        await this.hub.rpc('upsert_offer', args);
        if (args.p_agreed_host && this.pendingHost === promise) this.pendingHost = null;
        if (active && this.hostNeeded) this.hostNeeded = false;
      } catch (e) {
        // Shared before the host promise existed: the hub waits for it (state.legal.hostNeeded -> legal.acceptHost).
        if (/agree to the host rules/i.test(e.message)) this.hostNeeded = true;
        this.log(`publish ${sh.id}: ${e.message}`);
        if (e.tooOldToRentShare) {
          this.noteHubError(e); // view only now
          if (!active) continue; // (a hub that refuses even "not active" from this version lets nobody rent from it anyway)
        }
        failed = failed || e;
      }
    }
    this.syncNow();
    if (failed) throw failed;
  }

  // "Share a part" was removed in V0.0.1.7. Parts an older version still shares from this PC are turned off quietly
  // after a sync: their offers stop taking new renters at the hub, and people still using a part get the longest
  // notice (60 minutes: no Trust Score lost, and they can copy their files). Nothing is left to do after that.
  async retireOldParts() {
    if (this.retiringParts || !this.user || !this.identity?.deviceId || !this.sync) return;
    const isPart = (shareAs) => !!shareAs && shareAs !== 'pc';
    const offers = (this.sync.offers || []).filter((o) => o.active && isPart(o.share_as));
    const renters = (this.sync.hosting || []).filter((h) => h.role === 'main' && isPart(this.hostRole.shareOf(h))
      && (h.state === 'requested' || (!ENDED.has(h.state) && !h.quit_at)));
    if (!offers.length && !renters.length) return;
    this.retiringParts = true;
    const zero = { minipc: { cores: 0, ram_gb: 0, disk_gb: 0 }, storage: { gb: 0 }, gpu: { slots: 0 } };
    try {
      for (const o of offers) {
        await this.hub.rpc('upsert_offer', {
          p_device: this.identity.deviceId, p_kind: o.kind, p_active: false,
          p_cap: o.cap && typeof o.cap === 'object' ? o.cap : zero[o.kind], p_prices: {}, p_internet: true,
          p_accept_cash_hours: false, p_share_as: o.share_as,
        }).catch((e) => this.log(`turn off old part ${o.kind}:${o.share_as}: ${e.message}`));
      }
      for (const h of renters) {
        await this.hub.rpc('host_give_notice', { p_rental: h.rental_id, p_minutes: 60 })
          .catch((e) => this.log(`notice for old part ${String(h.rental_id).slice(0, 8)}: ${e.message}`));
      }
    } finally {
      this.retiringParts = false;
    }
    this.syncNow();
  }

  async chooseStorageFolder() {
    const folder = await this.bridge.pickFolder({ title: 'Where should FastCompute keep other people’s (locked) files?' });
    if (!folder) return { folder: null };
    this.profile.updateSettings({ sharing: { storage: { folder } } });
    this.hostRole.storageFolderChanged?.();
    this.emitState();
    return { folder };
  }

  // ------------------------------------------------------------------ renting (I am a renter)

  async marketList({ kind, need, limit } = {}) {
    this.requireUser();
    const kinds = kind === 'all' ? Object.keys(PRICE_KEYS) : [kind];
    if (!kinds.every((k) => PRICE_KEYS[k])) throw new Error('bad kind');
    const max = clamp(Math.round(Number(limit) || 10), 1, 50);
    const lists = await Promise.all(kinds.map((k) => this.hub.rpc('list_offers', {
      p_kind: k, p_need: kind === 'all' ? null : this.needToDb(k, need), p_limit: max,
    }).then((list) => list.map((o) => ({ ...o, kind: o.kind || k })))));
    // Hubs from before v4 can still list Cash-only offers (no prices): those can't be rented with credits. With Private
    // mode on, hosts that can only be reached on the direct line are left out (canReach).
    return lists.flat().filter((o) => o.prices && this.canReach(o)).map((o) => ({
      offerId: o.offer_id,
      kind: o.kind,
      host: `Host #${o.host}`,
      hostName: o.host_name || null, // the host's username (hub v10+), shown instead of "Host #..." when set
      online: o.online,
      fast: o.fast,
      // hub v14: that host has Private mode on, so this PC reaches it through Tor (slower)
      viaTor: !!(o.reach && o.reach.tor && !o.reach.direct),
      cap: specFromDb(o.available),
      prices: pricesFromMicro(o.kind, o.prices),
      acceptCashHours: o.kind !== 'storage' && !!o.accept_cash_hours,
      reliability: Number(o.reliability),
      trust: Number(o.trust) || 0,
      trustAll: Number(o.trust_all) || 0,
      internet: o.internet,
      gpuName: o.gpu_name || null,
      cpuModel: o.cpu_model || null,
      desktopReady: o.kind === 'minipc' && !!o.desktop_ready, // the Ubuntu desktop is ready on that PC (starts in a minute)
      // hub v12: 'building' = that PC is getting Ubuntu ready right now (desktopPct %): it can be picked too, the renter
      // watches it get ready. null: an older host or hub (then only desktopReady counts).
      desktopState: o.kind === 'minipc' && DESKTOP_STATES.includes(o.desktop_state) ? o.desktop_state : null,
      desktopPct: o.kind === 'minipc' && Number.isFinite(Number(o.desktop_pct)) && o.desktop_pct !== null ? Number(o.desktop_pct) : null,
      // hub v13: the other desktops on that PC: { ubuntu2604: { state, pct }, ubuntu2610: { state, pct } }. A missing one:
      // an older host or hub (then that PC can't start it).
      desktops: o.kind === 'minipc' ? desktopsOf(o) : {},
      // hub v15: the Ubuntu Servers on that PC: { ubuntu: { state, pct }, ubuntu2604: ..., ubuntu2610: ... }. Empty: an
      // older host or hub (then that PC can't start a Server).
      servers: o.kind === 'minipc' ? desktopsOf(o, 'servers') : {},
      // hub v15: the REAL Ubuntu Desktops on that PC (26.04, 26.10): { ubuntu2604: { state, pct }, ... }. Until one is
      // ready there, Desktop on that PC is the light desktop ("Light desktop for now").
      realDesktops: o.kind === 'minipc' ? desktopsOf(o, 'real_desktops') : {},
      // A PC split into places (hub v11): how many people may rent it at once (null: not split), how many places are
      // free, and the most one person may rent (cap is never more than that).
      slots: o.kind === 'minipc' && Number(o.slots) > 0 ? Number(o.slots) : null,
      slotsFree: o.kind === 'minipc' && Number(o.slots) > 0 ? Math.max(0, Number(o.slots_free) || 0) : null,
      slotCap: o.kind === 'minipc' && o.slot_cap && typeof o.slot_cap === 'object' ? specFromDb(o.slot_cap) : null,
      estPerHour: o.est_per_hour === null || o.est_per_hour === undefined ? null : toCredits(o.est_per_hour),
    }));
  }

  needToDb(kind, need) {
    if (!need) return null;
    if (kind === 'minipc') {
      return {
        cores: intIn(need.cores ?? 1, 1, 64, 'Cores'),
        ram_gb: intIn(need.ramGb ?? 1, 1, 256, 'RAM'),
        disk_gb: intIn(need.diskGb ?? 1, 1, 2048, 'Disk'),
      };
    }
    if (kind === 'storage') return { gb: intIn(need.gb ?? 1, 1, 10000, 'Storage') };
    return {};
  }

  async rentMiniPC({ offerId, cores, ramGb, diskGb, backup = true, payWith, os, edition, useReason, agreeRules,
    expectedPrices } = {}) {
    this.requireUser();
    this.requireRentShare();
    const pay = payWithOf(payWith);
    // What kind of PC: 'terminal' (small Linux, a command line), 'ubuntu' (the Ubuntu 24.04 desktop), 'ubuntu2604' /
    // 'ubuntu2610' (the Ubuntu 26.04 / 26.10 desktop) or 'alpine' (the same small Linux as terminal, with its handy
    // tools; hosts and the hub only ever see 'terminal' for it).
    const system = os === undefined || os === null || os === '' ? 'terminal' : os;
    if (!['terminal', 'alpine', ...Object.keys(DESKTOPS)].includes(system)) throw new Error('Pick Terminal, Ubuntu Linux or Alpine Linux.');
    // V0.0.2.1: an Ubuntu as a Desktop (default) or a Server (no desktop, just the terminal: 1 GB of RAM is enough),
    // and why it is rented (null = skipped).
    const ed = editionOf(system, edition);
    const reason = useReasonOf(useReason);
    const server = ed === 'server';
    const desktop = isDesktop(system);
    const ubuntuName = desktop ? `${DESKTOPS[system]}${server ? ' Server' : ''}` : '';
    if (desktop && !server && Number(ramGb) < 2) throw new Error('The Ubuntu desktop needs at least 2 GB of RAM.');
    const rules = legal.checkRules(agreeRules); // the renter promised (just now, in the app) to follow the rules
    const spec = this.needToDb('minipc', { cores, ramGb, diskGb });
    const readyAt = (o) => (server ? serverReadyAt(o, system) : desktopReadyAt(o, system));
    const canStart = (o) => (server ? serverCanStart(o, system) : ubuntuCanStart(o, system));
    let offer = offerId;
    if (!offer) {
      const list = (await this.hub.rpc('list_offers', { p_kind: 'minipc', p_need: spec, p_limit: 20 })).filter((o) => this.canReach(o));
      const fits = (o) => o.prices && (pay !== 'cash_hours' || o.accept_cash_hours);
      // A desktop (or Server): a PC that has it ready first, else one that is getting it ready right now.
      const ok = !desktop ? list.find(fits)
        : list.find((o) => fits(o) && readyAt(o)) || list.find((o) => fits(o) && canStart(o));
      if (!ok) {
        throw new Error(desktop ? `No host with ${ubuntuName} has that much free right now. Pick Alpine or Terminal, or try smaller numbers.`
          : pay === 'cash_hours' ? 'No host that takes Bonus hours has that much free right now.' : 'No host has that much free right now. Try smaller numbers.');
      }
      offer = ok.offer_id;
    } else if (desktop) {
      // A desktop only starts on a PC that has it ready or is getting it ready now (hosts that don't say count as not ready).
      const list = await this.hub.rpc('list_offers', { p_kind: 'minipc', p_need: spec, p_limit: 50 });
      const listed = list.find((o) => o.offer_id === offer);
      if (listed && !canStart(listed)) throw new Error(server ? SERVER_NOT_READY : UBUNTU_NOT_READY);
    }
    const args = {
      p_offer: offer, p_renter_device: this.identity.deviceId, p_spec: spec, p_backup: !!backup && pay === 'platform',
      p_pay_with: pay, p_purpose: 'minipc', p_agreed_rules: rules,
    };
    if (expectedPrices && Number(this.hubInfo?.hub) >= 15) args.p_expected_prices = pricesToMicro('minipc', expectedPrices);
    // hub v15: Desktop or Server, and why. An older hub doesn't know them: then a Server can't be rented (its hosts
    // can't make one anyway), and the rest is rented without them.
    const extra = { ...(ed ? { p_edition: ed } : {}), ...(reason ? { p_use_reason: reason } : {}) };
    const knownOld = !!this.hubInfo && !(Number(this.hubInfo.hub) >= 15);
    let r;
    if (!Object.keys(extra).length || (knownOld && !server)) {
      r = await this.hub.rpc('create_rental', args);
    } else {
      try {
        r = await this.hub.rpc('create_rental', { ...args, ...extra });
      } catch (e) {
        if (!e.hubOld || args.p_expected_prices) throw e;
        if (server) throw new Error("This PC can't make Ubuntu Server yet. Pick Desktop, or another PC.");
        r = await this.hub.rpc('create_rental', args);
      }
    }
    if (system !== 'terminal') this.renterRole.setOs(r.rental_id, system, ed); // before the first connection to the host
    if (r.state === 'requested') this.toast('info', 'Asked the host. They have 10 minutes to say yes.');
    else if (desktop) this.toast('success', `Your ${ubuntuName} PC is starting. It can take a few minutes the first time.`);
    else this.toast('success', 'Your mini-PC is starting. It will be ready in a minute or two.');
    this.syncNow();
    return { rentalId: r.rental_id, state: r.state };
  }

  async quoteStorage({ gb, offerId, copies } = {}) {
    this.requireUser();
    this.requireRentShare();
    this.requireCheckout();
    if (copies != null && (!Array.isArray(copies) || !copies.length || copies.length > 2 || copies.some((c) => !c?.offerId))) {
      throw new Error('Review the storage copies and their prices before renting.');
    }
    const list = await this.marketList({ kind: 'storage', need: { gb: gb ?? 1 }, limit: 50 });
    if (!list.length) throw new Error('No one is sharing that much storage right now. Try fewer GB.');
    const first = offerId ? list.find((o) => o.offerId === offerId) : list[0];
    if (!first) throw new Error('That storage is not available. Pick another host or fewer GB.');
    const size = this.needToDb('storage', { gb: gb ?? Math.min(10, first.cap.gb) }).gb;
    const fits = list.filter((o) => o.cap.gb >= size && o.offerId !== first.offerId);
    // Never replace a quoted copy, even if the market's ranking or the number of hosts has changed.
    const picks = copies ? copies.map((c) => list.find((o) => o.offerId === c.offerId)) : [first, ...fits.slice(0, 1)];
    if (!picks.length || picks.length > 2 || picks.some((o) => !o || o.cap.gb < size)
      || (offerId && picks[0] !== first) || new Set(picks).size !== picks.length) {
      throw new Error('A storage host is no longer available. Review storage again.');
    }
    const quoted = picks.map((o) => ({
      offerId: o.offerId, host: o.hostName || o.host, gb: size, cost: size * toMicro(o.prices.storageGb) / MICRO,
    }));
    if (copies && quoted.some((c, i) => c.cost !== copies[i].cost || c.gb !== copies[i].gb)) {
      throw new Error('The storage price changed. Review storage again.');
    }
    return { gb: size, copies: quoted, total: quoted.reduce((s, c) => s + toMicro(c.cost), 0) / MICRO };
  }

  async rentStorage({ copies, payWith, agreeRules, waitingId } = {}, pcId = null) {
    this.requireUser();
    this.requireRentShare();
    if (payWithOf(payWith) !== 'platform') throw new Error('Storage is paid with credits only.');
    const rules = legal.checkRules(agreeRules);
    this.requireCheckout();
    if (!Array.isArray(copies) || !copies.length || copies.length > (pcId ? 100 : 2)
      || copies.some((c) => !c?.offerId || !Number.isInteger(c.gb) || c.gb < 1 || c.gb > 10000
        || !Number.isFinite(c.cost) || c.cost < 0 || c.cost > 100 * c.gb || toMicro(c.cost) / MICRO !== c.cost)
      || (!pcId && (new Set(copies.map((c) => c.offerId)).size !== copies.length || copies.some((c) => c.gb !== copies[0].gb)))) {
      throw new Error('Review the storage copies and their prices before renting.');
    }
    const waiting = waitingId && this.cart.data().waiting.find((w) => w.id === waitingId);
    if (waitingId && (!waiting || waiting.gb !== copies[0].gb)) throw new Error('Review the waiting storage again.');
    if (waiting && this.cart.confirming.has(waitingId)) throw new Error('This storage request is already being confirmed.');
    if (waiting) this.cart.confirming.add(waitingId);
    let rentalIds;
    try {
      rentalIds = await this.hub.rpc('create_storage_rentals', {
        p_renter_device: this.identity.deviceId, p_agreed_rules: rules, p_pc: pcId,
        p_copies: copies.map((c) => ({ offer_id: c.offerId, gb: c.gb, cost_micro: toMicro(c.cost) })),
      });
      if (waiting) this.cart.replaceWaiting(waiting, rentalIds);
    } finally {
      if (waiting) this.cart.confirming.delete(waitingId);
    }
    this.toast('success', `Storage rented: ${rentalIds.length} ${rentalIds.length === 1 ? 'copy' : 'copies'}. Renews every 30 days.`);
    this.syncNow();
    return { rentalIds };
  }

  async rentGpu({ offerId, payWith, expectedPrices } = {}) {
    this.requireUser();
    this.requireRentShare();
    const pay = payWithOf(payWith);
    let offer = offerId;
    if (!offer) {
      const list = await this.hub.rpc('list_offers', { p_kind: 'gpu', p_need: null, p_limit: 20 });
      const ok = list.find((o) => o.prices && this.canReach(o) && (pay !== 'cash_hours' || o.accept_cash_hours));
      if (!ok) throw new Error(pay === 'cash_hours' ? 'No one who takes Bonus hours is sharing a GPU right now.' : 'No one is sharing a GPU right now.');
      offer = ok.offer_id;
    }
    const r = await this.hub.rpc('create_rental', {
      p_offer: offer, p_renter_device: this.identity.deviceId, p_spec: {}, p_backup: false, p_pay_with: pay,
      ...(expectedPrices && Number(this.hubInfo?.hub) >= 15 ? { p_expected_prices: pricesToMicro('gpu', expectedPrices) } : {}),
    });
    if (r.state === 'requested') this.toast('info', 'Asked the host. They have 10 minutes to say yes.');
    this.syncNow();
    return { rentalId: r.rental_id, state: r.state };
  }

  async endRental({ rentalId } = {}) {
    this.requireUser();
    // Storage still waiting for a storage host (cart.assemble with "Keep my files") only exists on this PC.
    if (this.cart.isWaiting(rentalId)) {
      if (this.cart.confirming.has(rentalId)) throw new Error('This storage request is being confirmed. Check My stuff in a moment.');
      this.cart.dropWaiting(rentalId);
      return {};
    }
    await this.hub.rpc('end_rental', { p_rental: rentalId });
    // The PC part of an assembled computer: its other parts stop too (storage stays with "Keep my files").
    try {
      await this.cart.afterEnd(rentalId);
    } finally {
      this.syncNow();
    }
    return {};
  }

  // ------------------------------------------------------------------ wallet, Cash-hours requests

  // I am the host: yes or no to someone who wants to pay with Cash hours (yes earns Trust Score).
  async answerRequest({ rentalId, accept } = {}) {
    this.requireUser();
    if (accept) this.requireRentShare(); // (saying no still works in view only)
    const h = (this.sync?.hosting || []).find((x) => x.rental_id === rentalId);
    if (accept && h && !this.hostRole.shareOn(h.kind, this.hostRole.shareOf(h))) {
      throw new Error('That share is turned off now. Turn it on again to say yes.');
    }
    const r = await this.hub.rpc('answer_rental_request', { p_rental: rentalId, p_accept: !!accept });
    if (accept && r.state === 'starting') this.toast('success', 'You said yes. It is starting now. You earn Trust Score when it ends well.');
    else if (accept) this.toast('warn', 'That request had already run out of time.');
    await this.freshSync().catch(() => this.syncNow()); // this PC starts serving it right away
    return { state: r.state };
  }

  // A signed-in account that has not agreed to these Terms yet (an older account, or the Terms changed) agrees now.
  // Its shares were paused by the hub until now, so they are published again.
  async acceptTerms(p = {}) {
    this.requireUser();
    const terms = legal.checkTerms(p);
    const prof = await this.hub.rpc('accept_terms', { p_version: terms.version, p_age_group: terms.ageGroup, p_client: 'pc' });
    if (this.user?.id === prof.id) this.user = { ...this.user, ...prof };
    await this.publishOffers().catch((e) => this.log(`publish after terms: ${e.message}`));
    this.emitState();
    return { ok: true };
  }

  async walletHistory() {
    this.requireUser();
    const [ledger, trust] = await Promise.all([
      this.hub.rpc('list_ledger', { p_limit: 30 }),
      this.hub.rpc('list_trust_events', { p_limit: 30 }).catch(() => []),
    ]);
    return {
      // Hubs from before v4 also list Cash-credit rows (currency 'cash'): those are not shown.
      // 'cash_hours' rows count thousandths of an hour.
      ledger: ledger.filter((l) => !l.currency || l.currency === 'platform' || l.currency === 'cash_hours').map((l) => ({
        amount: l.currency === 'cash_hours' ? Number(l.delta_micro) / 1000 : toCredits(l.delta_micro),
        unit: l.currency === 'cash_hours' ? 'cash_hours' : 'credits',
        reason: l.reason, at: l.at,
        // hub v14: 'held' (counts at holdUntil), 'released', 'taken_back' (cheating), or null
        hold: ['held', 'released', 'taken_back'].includes(l.hold_state) ? l.hold_state : null,
        holdUntil: l.hold_state === 'held' ? l.hold_until || null : null,
      })),
      trust: trust.map((t) => ({ kind: t.kind, delta: Number(t.delta), reason: t.reason, at: t.at })),
    };
  }

  // ------------------------------------------------------------------ settings

  async updateSettings(p = {}) {
    const s = this.profile.settings;
    if (p.publicName !== undefined) await this.setPublicName(p.publicName); // first: if the hub says no, nothing changed
    if (p.startWithWindows !== undefined) {
      await this.bridge.setLoginItem(!!p.startWithWindows);
      this.profile.updateSettings({ startWithWindows: !!p.startWithWindows });
    }
    // (allowGuestInternet is gone: a rented mini-PC always uses the renter's own internet, never the host's)
    if (p.privateMode !== undefined && !!p.privateMode !== s.privateMode) {
      this.profile.updateSettings({ privateMode: !!p.privateMode });
      this.relay?.setFast(this.fastMode()); // Private mode on: direct lines close (they show this PC's IP)
      if (!this.config.transport) {
        this.transportMode = p.privateMode ? 'tor' : 'tcp';
        if (this.transport) {
          await this.hostRole.closeListener();
          this.transport.mode = this.transportMode;
          this.startNetwork(); // Tor for the transport in both modes (Private mode: the only way; direct mode: the backup)
          this.hostRole.reopenListener();
        }
      }
      if (this.user) this.syncNow(); // tell the hub the new way to reach this PC
      if (!p.privateMode) this.toast('info', 'Private mode is off: faster response time. The other PC can see your IP address.');
    }
    this.emitState();
    return this.state().settings;
  }

  // "Show a username instead of my ID": the hub (v10+) keeps it (unique, 3-20 letters, numbers or _) and shows it to
  // others instead of "Host #..." / "Renter #...". '' or null turns it off. The hub's own words are passed on.
  async setPublicName(name) {
    this.requireUser();
    const newer = () => new Error('This needs a newer hub. Try again later.');
    if (this.hubInfo && !(Number(this.hubInfo.hub) >= 10)) throw newer();
    const value = name === null ? '' : String(name).trim();
    let prof;
    try {
      prof = await this.hub.rpc('set_public_name', { p_name: value || null });
    } catch (e) {
      if (e.hubOld || /404|not found|Could not find the function|unknown function/i.test(`${e.message} ${e.detail || ''}`)) throw newer();
      throw e;
    }
    if (this.user) {
      const fresh = prof && typeof prof === 'object' ? prof : {};
      this.user = { ...this.user, ...fresh, public_name: fresh.public_name ?? (value || null) };
    }
    return this.user?.public_name ?? null;
  }

  async enableSpeedBoost() {
    const script = "Start-Process -FilePath dism.exe -ArgumentList '/online','/enable-feature','/featurename:HypervisorPlatform','/all','/norestart' -Verb RunAs -Wait -WindowStyle Hidden";
    try {
      await powershell(script, 10 * 60 * 1000);
    } catch (e) {
      throw new Error(/canceled|cancelled/i.test(e.message) ? 'Speed boost needs admin permission.' : e.message);
    }
    this.toast('success', 'Speed boost is on. Restart your PC to finish.');
    return { ok: true, rebootNeeded: true };
  }

  // ------------------------------------------------------------------ UI plumbing

  toast(kind, text) {
    this.emit('toast', { kind, text });
  }

  // termsNeeded: signed in, but this account has not agreed to this version of the Terms (show them first).
  // hostNeeded: sharing from before the host promise existed waits for it (show the host dialog, then legal.acceptHost).
  legalState() {
    let v = { termsVersion: null, rulesVersion: null, hostVersion: null };
    try {
      v = legal.load();
    } catch (e) {
      this.log(`legal texts: ${e.message}`);
    }
    return {
      termsVersion: v.termsVersion,
      rulesVersion: v.rulesVersion,
      hostVersion: v.hostVersion,
      termsNeeded: !!this.user && this.user.terms_version !== v.termsVersion,
      hostNeeded: !!this.user && this.hostNeeded,
    };
  }

  // The host promise for shares that were on before it existed (state.legal.hostNeeded): they are published again.
  async acceptHost(p = {}) {
    this.requireUser();
    this.pendingHost = { id: '*', version: legal.checkHost(p.version) };
    await this.publishOffers();
    this.emitState();
    return { ok: true };
  }

  // ------------------------------------------------------------------ Help

  async reportProblem(p = {}) {
    const support = require('./support');
    const r = support.checkProblem(p);
    if (!this.hub.userId) throw new Error('Please sign in first, or press Email us.');
    const logs = r.includeLogs ? support.collectLogs(this.logFiles()) : null;
    const out = await this.hub.rpc('submit_ticket', { p_kind: 'problem', p_text: r.text, p_logs: logs || null, p_platform: 'pc' });
    return { ticket: out.ticket };
  }

  async reportUser(p = {}) {
    this.requireUser();
    const r = require('./support').checkReport(p);
    const out = await this.hub.rpc('submit_ticket', {
      p_kind: 'report', p_text: r.text || '', p_rental: r.rentalId, p_reason: r.reason, p_platform: 'pc',
    });
    return { ticket: out.ticket };
  }

  async emailUs(p = {}) {
    const { mailtoUrl } = require('./support');
    const ticket = /^FC-\d{6}$/.test(String(p.ticket || '')) ? p.ticket : null;
    await this.bridge.openMail(mailtoUrl({ ticket, version: APP_VERSION }));
    return {};
  }

  // This app's log files (the newest lines go with a problem report when the person says yes).
  logFiles() {
    const dir = path.join(this.profile.root, 'logs');
    const name = path.basename(this.profile.dir);
    return [path.join(dir, `${name}.log`), path.join(dir, 'main.log')];
  }

  state() {
    const s = this.profile.settings || {};
    const sync = this.sync || {};
    const offers = sync.offers || [];
    const offer = (kind, shareAs = 'pc') => offers.find((o) => o.kind === kind && (o.share_as || 'pc') === shareAs);
    const hostSummary = this.hostRole ? this.hostRole.summary() : {};
    const user = this.user ? {
      id: this.user.id,
      name: this.user.name || '',
      email: this.user.email || null,
      avatar: this.avatar,
      alias: this.identity?.deviceAlias || this.user.alias,
      credits: toCredits(this.user.credits_micro),
      cashHours: Number(this.user.cash_hours) || 0,
      cashProgress: toCredits(this.user.cash_progress_micro),
      cashHourCredits: this.user.cash_hour_micro ? toCredits(this.user.cash_hour_micro) : 500,
      // minutes on standby (as a backup host) toward the next +0.25 Bonus hour (60 needed)
      backupMinutes: Math.floor((Number(this.user.standby_progress_s) || 0) / 60),
      trust: Number(this.user.trust) || 0,
      trustByKind: this.user.trust_by_kind || { renter: 0, minipc: 0, gpu: 0, storage: 0 },
      fee: Number(this.user.fees?.platform ?? 0.5),
      nextAdAt: this.user.next_ad_at || null,
      // hub v14: earnings of new accounts wait 24 hours ("on hold"); the free 200 credits come once per PC
      heldCredits: toCredits(this.user.held_micro),
      heldNextAt: this.user.held_next_at || null,
      heldUntil: this.user.held_until || null,
      newAccount: this.user.new_account === true,
      gift: this.user.gift && typeof this.user.gift === 'object'
        ? { given: !!this.user.gift.given, note: this.user.gift.note || null } : null,
    } : null;
    const usedMini = offer('minipc')?.used || {};
    const live = (h, kind, shareAs) => h.kind === kind && h.role === 'main' && shareOfRental(h, offers) === shareAs
      && !['ended', 'out_of_credit', 'denied', 'requested'].includes(h.state);
    const guests = (kind, shareAs) => (sync.hosting || []).filter((h) => live(h, kind, shareAs)).length;
    // View only (hub v15): a share that is on says it is paused (it takes no new renters).
    const shareStatus = (kind, status) => (this.rentShareBlocked && s.sharing?.[kind]?.enabled ? { ...PAUSED_SHARE } : status || null);
    const sharing = s.sharing ? {
      minipc: {
        ...s.sharing.minipc,
        used: { cores: Number(usedMini.cores || 0), ramGb: Number(usedMini.ram_gb || 0), diskGb: Number(usedMini.disk_gb || 0) },
        guests: guests('minipc', 'pc'),
        status: shareStatus('minipc', hostSummary.minipc?.status),
        // the Ubuntu desktop renters can pick: state idle | building | ready | error (made once, in the background)
        desktop: this.hostRole ? { ...this.hostRole.ubuntuImage } : null,
        // every Ubuntu desktop: { ubuntu: 24.04, ubuntu2604: 26.04, ubuntu2610: 26.10 }, each { state, progress, label, ... }
        desktops: this.hostRole ? Object.fromEntries(Object.entries(this.hostRole.desktops).map(([k, v]) => [k, { ...v }])) : null,
      },
      storage: { ...s.sharing.storage, usedGb: hostSummary.storage?.usedGb || 0, status: shareStatus('storage', hostSummary.storage?.status) },
      gpu: { ...s.sharing.gpu, busy: !!hostSummary.gpu?.busy, status: shareStatus('gpu', hostSummary.gpu?.status) },
      max: this.shareMax(),
      earnedToday: toCredits(this.user?.earned_today_micro),
      earnedTotal: toCredits(this.user?.earned_micro),
    } : null;
    return {
      ready: this.ready,
      app: { version: APP_VERSION, hotfix: this.hotfix ? this.hotfix.current() : null },
      hub: {
        mode: this.hub?.mode || 'local', connected: !!this.hub?.ready, status: this.hubStatus(),
        version: this.hubInfo ? Number(this.hubInfo.hub) || null : null,
        // V0.0.2.1: platform, and gpuPro = the lower fee for graphics cards on Windows 11 Pro (null = off); see feesState
        fees: this.feesState(),
      },
      support: {
        state: this.outOfSupport ? 'out_of_support' : 'ok',
        latest: this.hubInfo?.latest || null, min: this.hubInfo?.min || null, message: this.outOfSupport?.message || null,
      },
      blocked: this.blocked,
      rentShareBlocked: this.rentShareBlocked ? { ...this.rentShareBlocked } : null,
      update: this.updater ? this.updater.state() : {
        state: 'none', version: null, notes: null, sizeMb: null, progress: 0, message: null, later: false, busyHosting: 0,
      },
      whatsNew: this.updater ? this.updater.whatsNew() : null,
      hotfixNotice: this.hotfix ? this.hotfix.notice() : null,
      notices: [...(this.updater ? this.updater.notices() : []), ...this.hotfixNotices(), ...this.cheatNotices()],
      user,
      legal: this.legalState(),
      accounts: this.accountsState(),
      privacy: { privateMode: !!s.privateMode, tor: this.torStatus },
      machine: this.machine || null,
      sharing,
      rentals: [
        ...(this.renterRole ? this.renterRole.rentalsState(sync.renting || []) : []),
        ...(this.user ? this.cart.waitingRentals() : []), // storage waiting for a storage host ("Keep my files")
      ],
      hosting: this.hostRole ? this.hostRole.hostingState(sync.hosting || []) : [],
      storage: this.renterRole ? this.renterRole.storageState() : { files: [], usedGb: 0, quotaGb: 0 },
      cart: this.cart.state(),
      settings: {
        startWithWindows: !!s.startWithWindows,
        privateMode: !!s.privateMode,
        publicName: this.user?.public_name || null, // "Show a username instead of my ID" (null = off: the ID shows)
      },
    };
  }

  async call(method, params = {}) {
    try {
      return await this.dispatch(method, params);
    } catch (e) {
      this.noteHubError(e);
      throw e;
    }
  }

  async dispatch(method, params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    const r = this.renterRole;
    const updater = () => {
      if (!this.updater) throw new Error('Updates are not available in this copy of FastCompute.');
      return this.updater;
    };
    switch (method) {
      case 'app.getState': return this.state();
      case 'app.openExternal':
        if (!/^https:\/\/[^\s]+$/.test(String(p.url))) throw new Error('only https links can be opened');
        await this.bridge.openExternal(p.url);
        return {};
      case 'auth.signInGoogle': return this.signInGoogle(p);
      case 'auth.signInDev': return this.signInDev(p.name, p.acceptTerms);
      case 'legal.get': return legal.load();
      case 'legal.acceptTerms': return this.acceptTerms(p);
      case 'legal.acceptHost': return this.acceptHost(p);
      case 'legal.licenses': return require('./licenses').listLicenses();
      case 'update.check': return updater().check({ quiet: false });
      case 'update.install': return updater().install({ when: p.when === 'when_free' ? 'when_free' : 'now' });
      case 'update.later': updater().later(); return {};
      case 'whatsNew.seen': updater().whatsNewSeen(); this.emitState(); return {};
      case 'hotfix.noticeSeen': this.hotfix?.noticeSeen(); this.emitState(); return {};
      case 'notices.dismiss': updater().dismissNotice(String(p.id || '')); this.emitState(); return {};
      case 'support.help': {
        const support = require('./support');
        return { faq: support.loadHelp().faq, email: support.SUPPORT_EMAIL };
      }
      case 'support.reportProblem': return this.reportProblem(p);
      case 'support.reportUser': return this.reportUser(p);
      case 'support.emailUs': return this.emailUs(p);
      case 'auth.switchAccount': return this.switchAccount(p);
      case 'auth.forgetAccount': return this.forgetAccount(p);
      case 'auth.signOut': return this.signOut();
      case 'sharing.update': return this.updateSharing(p);
      case 'sharing.stopWithNotice': return this.stopWithNotice(p);
      case 'sharing.chooseFolder': return this.chooseStorageFolder();
      case 'market.list': return this.marketList(p);
      case 'rent.minipc': return this.rentMiniPC(p);
      case 'rent.quoteStorage': return this.quoteStorage(p);
      case 'rent.storage': return this.rentStorage(p);
      case 'rent.gpu': return this.rentGpu(p);
      case 'cart.add': return this.cart.add(p);
      case 'cart.update': return this.cart.update(p);
      case 'cart.remove': return this.cart.remove(p);
      case 'cart.clear': return this.cart.clear();
      case 'cart.assemble': return this.cart.assemble(p);
      case 'rental.end': return this.endRental(p);
      case 'rental.answer': return this.answerRequest(p);
      case 'rental.bootConsole': this.requireUser(); return this.renterRole.bootConsole(p.rentalId);
      case 'rental.useAlpine': this.requireUser(); return this.renterRole.useAlpine(p.rentalId);
      case 'rental.login': this.requireUser(); return this.renterRole.login(p.rentalId);
      case 'rental.internet': this.requireUser(); return this.renterRole.setInternet(p.rentalId, p.on !== false);
      case 'desktop.open': this.requireUser(); return this.renterRole.openDesktop(p);
      case 'desktop.close': return this.renterRole.closeDesktop(p);
      case 'wallet.history': return this.walletHistory();
      case 'terminal.open': return r.openTerminal(p.rentalId);
      case 'terminal.write': return r.writeTerminal(p.termId, p.data);
      case 'terminal.resize': return r.resizeTerminal(p.termId, p.cols, p.rows);
      case 'terminal.close': return r.closeTerminal(p.termId);
      case 'files.upload': return r.uploadFiles(p.paths);
      case 'files.download': return r.downloadFile(p.fileId);
      case 'files.delete': return r.deleteFile(p.fileId);
      case 'gpu.runDemo': return r.runGpuDemo(p.demo);
      case 'connect.bridge': return r.openBridge(p.rentalId);
      case 'connect.openVSCode': return r.openVSCode(p.rentalId);
      case 'settings.update': return this.updateSettings(p);
      case 'settings.enableSpeedBoost': return this.enableSpeedBoost();
      default:
        throw new Error(`unknown method ${method}`);
    }
  }
}

module.exports = { Engine, pricesToMicro, pricesFromMicro, specFromDb };
