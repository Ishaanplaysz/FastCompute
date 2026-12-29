'use strict';
// The FastCompute engine: everything that is not UI. Runs as an Electron utility process
// (see engine/main.js) or headless for tests. The UI talks to it through call(method, params)
// (allowlist: app/shared/contract.js) and listens to its events.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Profile, PRICE_MAX, sharePriceLimits } = require('./profile');
const { detectMachine, probeAccel, diskFreeGb, pcCode } = require('./machine');
const { loadIdentity } = require('./identity');
const { LocalHubClient } = require('./hub/local-client');
const { SupabaseHubClient } = require('./hub/supabase-client');
const { loadGoogleClient, googleSignIn, fetchAvatar } = require('./google-auth');
const { Tor } = require('./net/tor');
const { Transport } = require('./net/transport');
const { Relay } = require('./net/relay');
const { PortMapper } = require('./net/portmap');
const { powershell } = require('./winutil');
const { MICRO, toCredits, toMicro, readJson, writeJson, debounce, clamp, every, oneLine } = require('./util');
const { HostRole } = require('./roles/host');
const { RenterRole } = require('./roles/renter');
const { Cart } = require('./cart');
const { EXTRA_SPACE, storageUse } = require('./extra-space');
const { Mods, roleOf } = require('./mods');
const { ENDED, shareOfRental, localGpuPreview, adapterPreview, blenderPreview, blenderBackend, farmPreview,
  guestGraphicsPreview, freePcRates, requireRemoteJobs, graphicsUnavailable, GPU_PV, GPU_PV_UNAVAILABLE,
  HCS_GPU, GPU_PCS, GPU_PC_SYSTEMS, canHaveCard, GPU_PC_BUSY } = require('./roles/common');
const legal = require('./legal');
const { APP_VERSION, compareVersions } = require('./version');

const SYNC_MS = 15000;
const GET_READY_MS = 5 * 60_000; // (backupGetsReady: like the hub's _backup_grace)
const MAX_ACCOUNTS = 8; // accounts kept on one PC for switching
const AUTO_SIGN_IN_RETRY_MS = 60 * 1000;
const HUB_NEEDED = 14; // the oldest hub (supabase/setup.sql version) this app fully works with (older: "Updating")
const HUB_CHECK_MS = 30 * 60 * 1000;
// "Join our Discord" on Home. This invite is public and never expires; the hub can send a newer one (discord_invite).
const DISCORD_INVITE = 'https://discord.gg/ApKMYvJSjB';
const discordInvite = (link) => (link === undefined || link === null || link === '' ? DISCORD_INVITE
  : typeof link === 'string' && /^https:\/\/(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+$/.test(link) ? link : null);

// ---- unit conversions between the UI (credits, camelCase) and the hub (micro-credits, snake_case)
// Storage: credits per GB per 30 days (one-time for v10-v14). Hubs before v10 only know a price per GB-day ('gb_day'), so
// gb_day = gb / 10 is sent too, and read when 'gb' is missing.
const PRICE_KEYS = {
  minipc: { cpuCoreHour: 'cpu_core_h', ramGbHour: 'ram_gb_h', diskGbDay: 'disk_gb_day', netGb: 'net_gb' },
  storage: { storageGb: 'gb' },
  gpu: { gpuMinute: 'gpu_min' },
};
const SPEC_KEYS = { cores: 'cores', ramGb: 'ram_gb', diskGb: 'disk_gb', gb: 'gb', slots: 'slots' };

// The generic conversion also echoes quotes from older hubs. Only publishing a new offer applies host limits.
function pricesToMicro(kind, prices = {}, limits = PRICE_MAX) {
  const out = {};
  for (const [ui, db] of Object.entries(PRICE_KEYS[kind])) {
    if (prices && prices[ui] !== undefined) out[db] = clamp(toMicro(prices[ui]) || 0, 0, Math.floor(limits[ui] * MICRO));
  }
  if (out.gb !== undefined) out.gb_day = Math.round(out.gb / 10);
  return out;
}

function shareCap(kind, cfg, unit, card) {
  if (kind === 'minipc') return { cores: cfg.cores, ram_gb: cfg.ramGb, disk_gb: cfg.diskGb };
  if (kind === 'storage') return { gb: cfg.gb };
  return unit ? { slots: 1, gpu_unit: unit, gpu_name: card?.name ?? null } : { slots: 4 };
}

const HOST_CONTROLS_UNAVAILABLE = 'Sharing hours and host approval need a newer hub. No new mini-PC rentals can start here.';

function pcHostControls({ requireApproval = false, dailyWindow = null }) {
  if (typeof requireApproval !== 'boolean') throw new Error('Choose whether to approve new mini-PC rentals.');
  const controls = { require_approval: requireApproval, daily_window: null };
  if (dailyWindow !== null) {
    const { start, end } = dailyWindow;
    const valid = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    if (!valid(start) || !valid(end) || start === end) throw new Error('Pick different start and end times for new rentals.');
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone) throw new Error('This PC needs a valid time zone for sharing hours.');
    controls.daily_window = { start, end, zone };
  }
  return controls;
}

function pricesFromMicro(kind, prices) {
  if (!prices || typeof prices !== 'object') return null;
  const out = {};
  // Keep the unit price exact through checkout: rounding before multiplying can change the bill.
  for (const [ui, db] of Object.entries(PRICE_KEYS[kind])) out[ui] = Number(prices[db] || 0) / MICRO;
  if (kind === 'storage' && prices.gb === undefined) out.storageGb = Number(prices.gb_day || 0) * 10 / MICRO;
  return out;
}

function limitMicro(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new Error(`Pick a ${label} between 1 and 1,000,000 whole credits.`);
  }
  return value * MICRO;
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
// What hosts tell the hub about their Ubuntu desktops (hub v13 list_offers desktops.ubuntu2604 / desktops.ubuntu2610).
const DESKTOP_STATES = ['idle', 'building', 'ready', 'error', 'unsupported'];
// The desktops a renter can pick (engine/roles/host.js DESKTOPS): 'ubuntu2604' = Ubuntu 26.04, 'ubuntu2610' = Ubuntu
// 26.10. OLD_DESKTOPS: Ubuntu 24.04, only for a PC rented before V0.0.3.0.
const { DESKTOPS, OLD_DESKTOPS, isDesktop, serverKey } = require('./roles/host');
// A desktop can be rented from a hub offer (snake_case) when that PC has it ready, or is getting it ready right now
// (the renter watches it get ready, free until it starts). Older hosts and hubs say nothing about it (then it can't be
// picked there).
// Match the image the host will actually boot: a ready full desktop doesn't depend on the light one.
const desktopReadyAt = (o, os, ramGb) => o.desktops?.[os]?.state === 'ready'
  || (ramGb >= 4 && o.real_desktops?.[os]?.state === 'ready');
const ubuntuCanStart = (o, os, ramGb) => desktopReadyAt(o, os, ramGb) || o.desktops?.[os]?.state === 'building';
// hub v13 list_offers desktops: { ubuntu2604: { state, pct }, ubuntu2610: ... } -> only known names, words and numbers.
// hub v15 list_offers servers (the Ubuntu Servers, V0.0.2.1 hosts) the same way. A missing one: that PC can't make that
// Server (an older host or hub).
function desktopsOf(o, field = 'desktops') {
  const out = {};
  const src = o[field] && typeof o[field] === 'object' ? o[field] : {};
  for (const os of Object.keys(DESKTOPS)) {
    const d = src[os];
    if (!d || typeof d !== 'object' || !DESKTOP_STATES.includes(d.state)) continue;
    const pct = Number(d.pct);
    out[os] = { state: d.state, pct: d.pct !== null && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null };
  }
  return out;
}
// Can my PC with that Ubuntu get that host's graphics card? 'ready', 'busy' (it can, but the card is in use now) or null
// (engine/roles/host.js gpuPcMark says it in the number of that finished Ubuntu).
// everyone: a public offer can have it too, for its price (hub v17 `card`: that PC's own graphics card offer).
const cardInPcOf = (o, os = 'ubuntu2604', everyone = false) => {
  const friend = o.friend_only === true;
  if (friend ? !GPU_PCS.friends || o.free !== true : !everyone || o.require_approval === true) return null;
  const is = (o.desktops?.[os]?.state === 'ready' && { 99: 'ready', 98: 'busy' }[Number(o.desktops[os].pct)]) || null;
  return is === 'ready' && !friend && !(o.card?.offer && o.card.prices) ? null : is;
};
// What that card costs per hour, in credits (null: not known while it is in use).
const cardHourOf = (o) => (o.friend_only === true ? 0 : o.card?.prices ? (Number(o.card.prices.gpu_min) || 0) * 60 / MICRO : null);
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

// The "Rented" page (hub v17: device_sync's `rented`): the running rentals I am part of, as the renter, the main host or
// the current backup, newest first. An older hub sends no list. The hub already leaves out what I may not see; what other
// people typed is cleaned here, and nobody gets anyone else's picture. nameOf(id): what my own computer is called.
const SWITCH_REASONS = { host_lost: 'offline', host_stopped: 'stopped', host_moved: 'notice' };
function rentedState(list, avatar = null, nameOf = () => '') {
  const text = (v) => oneLine(v ?? '', 80);
  const num = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
  const size = (v) => num(v) || null; // the hub says 0 for a part it doesn't know
  const credits = (micro) => (num(micro) === null ? null : num(micro) / MICRO);
  const parts = (p) => ({
    cores: size(p.cores), ramMb: size(p.ram_gb) && Math.round(size(p.ram_gb) * 1024), diskGb: size(p.disk_gb), gpuName: text(p.gpu_name),
  });
  const named = (name, alias, what) => text(name) || (alias ? `${what} #${text(alias)}` : '');
  // The graphics card in a rented PC is a rental of its own (card_pc). It shows as part of that PC.
  const all = (Array.isArray(list) ? list : []).filter((r) => r?.id);
  return all.filter((r) => !r.card_pc || !all.some((pc) => pc.id === r.card_pc)).map((r) => {
    const card = all.find((c) => c.card_pc === r.id);
    const host = r.host || {};
    const backup = r.backup || {};
    const mine = (role) => (r.role === role && avatar) || '';
    return {
      id: r.id,
      role: r.role,
      kind: r.kind,
      name: r.role === 'renter' ? nameOf(r.id) : '',
      // A mini-PC is up once the renter's app is in (ready_at). The hub's own state only follows the host's reports.
      state: r.kind !== 'minipc' ? r.state : r.ready_at ? 'active' : r.state === 'active' ? 'starting' : r.state,
      startedAt: r.started_at || null,
      readyAt: r.ready_at || null,
      leavesAt: r.leaves_at || null,
      spec: parts({ ...r.spec, ...(card ? { gpu_name: card.spec?.gpu_name } : {}) }),
      renter: { name: named(r.renter?.name, r.renter?.alias, 'Renter'), avatar: mine('renter') },
      host: { name: named(host.name, host.alias, 'Host'), avatar: mine('host'), since: host.since || null, goneSince: host.gone_since || null, pc: { cpuModel: text(host.cpu), ...parts(host) } },
      pricePerHour: credits(card && r.price_micro != null ? Number(r.price_micro) + (Number(card.price_micro) || 0) : r.price_micro),
      pay: r.pay_with || '',
      free: r.free === true && (!card || card.free === true),
      backup: {
        on: backup.why === '',
        why: backup.why || '',
        name: named(backup.name, backup.alias, 'Host'),
        avatar: mine('backup'),
        since: backup.since || null,
        until: backup.until || null,
        ready: backup.ready === true,
        copyAt: backup.copy_at || null,
        pricePerHour: credits(backup.price_micro),
        extraPerHour: credits(backup.extra_micro),
        extraPct: num(backup.extra_pct),
        over: backup.over === true,
      },
      storage: r.storage ? { price: credits(r.storage.period_micro), renewsAt: r.storage.renews_at || null } : null,
      ask: r.ask ? { before: credits(r.ask.before_micro), after: credits(r.ask.after_micro) } : null,
      switches: (Array.isArray(r.switches) ? r.switches : []).map((x) => ({
        at: x.at,
        fromName: named(x.from_name, x.from_alias, 'Host'),
        toName: named(x.to_name, x.to_alias, 'Host'),
        reason: SWITCH_REASONS[x.reason] || '',
        priceBefore: credits(x.before_micro),
        priceAfter: credits(x.after_micro),
        copyAt: x.copy_at || null,
      })),
    };
  });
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

// A price per hour in a message (the hub sends micro-credits).
const perHour = (micro) => Math.round(Number(micro) / 100) / 10000;
const creditsPerHour = (micro) => `${perHour(micro)} ${perHour(micro) === 1 ? 'credit' : 'credits'} per hour`;

const INBOX_TEXT = {
  rental_new: (p) => (p.role === 'standby'
    ? ['info', 'You are now a backup host for someone. You can earn Bonus hours while you keep their copy.'
      // hub v17: leaving a backup job early costs Trust Score
      + (p.points > 0 ? ` Keep sharing for ${p.minutes} minutes: leaving sooner costs ${p.points} Trust Score.` : '')]
    : p.pay_with === 'cash_hours' ? ['success', 'A rental paid with Bonus hours is starting.']
    : p.free ? ['success', 'A free rental is starting on your PC.']
    : ['success', 'Someone rented space on your PC! You are earning credits.']),
  rental_ended: (p) => ['info', p.reason === 'out_of_credit' ? 'A rental ended because the credits ran out.'
    : p.reason === 'stop_timer' ? 'A rental stopped at the time the renter chose.'
    : p.reason === 'host_left' ? 'A rental ended because its host stopped sharing (after a notice).'
      : p.reason === 'cash_removed' ? 'A rental paid with Cash credits was stopped, because Cash credits were removed.'
        // hub v15 (review 3): a graphics card rented with an old app whose PC went quiet
        : p.reason === 'renter_gone' ? 'A graphics card rental ended: the renter\'s FastCompute was closed for more than 3 minutes.'
          : p.reason === 'host_lost' ? 'A rental ended because its host went offline.'
            : p.reason === 'host_stopped' ? 'A rental ended because its host stopped sharing.'
              : p.reason === 'never_ready' ? 'A rental ended because it was not ready in time, or nobody said yes to the new price.'
                : p.reason === 'moderator_stopped' ? 'A moderator stopped a rental.'
                  : p.reason === 'account_banned' ? 'A rental ended because one of the accounts was blocked.'
                    : 'A rental has ended.'],
  rental_request: (p) => ['info', p.pay_with === 'platform' ? 'Someone asked to rent a mini-PC. Say yes or no on Home.'
    : 'Someone wants to pay you with Bonus hours. Say yes or no on the Home page (you earn Trust Score).'],
  request_accepted: (p) => ['success', p.pay_with === 'platform' ? 'The host approved your mini-PC. Starting now.'
    : 'The host said yes to your Bonus hours. Starting now.'],
  request_denied: (p) => ['warn', p.reason === 'request_expired' ? 'The host did not answer in time. Try another host.'
    : p.reason === 'request_unavailable' ? 'That rental is no longer available. Nothing was charged.' : 'The host said no. Try another host.'],
  host_leaving: (p) => ['warn', p.gpu
    ? `${p.host ? `Host #${p.host} (${oneLine(p.name || 'GPU', 80)})` : 'Your GPU host'} is leaving soon. `
      + `${p.searching ? 'We’ll look for a replacement.' : 'This rental will end.'} Jobs won’t move.`
    : p.moving
    ? 'A host you rent from is leaving soon. Your mini-PC will move to another PC by itself. From then on that PC\'s own price counts. Save your work.'
    : 'A host you rent from is leaving soon. Copy anything you need before then (see My stuff).'],
  gpu_left: (p) => ['warn', `Host #${p.host} left (${oneLine(p.name || 'GPU', 80)}). `
    + (p.searching ? 'Looking for a similar GPU. No charge while searching.' : 'This GPU rental ended.')],
  gpu_replaced: (p) => ['success', `${p.upgrade ? 'Closer match' : 'Replacement GPU'} active: ${oneLine(p.name, 80)} `
    + `on Host #${p.host} · ${p.gpu_min === 0 ? 'Free' : `${p.gpu_min / MICRO} credits per GPU-minute`}.`
    + (p.temporary ? ' Still looking for the original model.' : '')],
  host_staying: () => ['info', 'Good news: your host is staying. Nothing changes.'],
  // hub v17: from now on it costs what the new PC costs. ask: that is a lot more, so it waits for my yes (acceptPrice)
  failover: (p) => {
    const left = p.reason === 'host_moved' ? 'Your host left.' : 'Your host went offline.';
    if (p.ask) {
      return ['warn', `${left} The next PC costs ${creditsPerHour(p.price_after_micro)} instead of ${perHour(p.price_before_micro)}. `
        + 'You pay nothing until you say yes on the Rented page.'];
    }
    return ['warn', `${left} Moving your mini-PC to its ${p.reason === 'host_moved' ? 'new PC' : 'backup host'}…`
      + (p.price_after_micro != null && p.price_after_micro !== p.price_before_micro
        ? ` It costs ${creditsPerHour(p.price_after_micro)} there instead of ${perHour(p.price_before_micro)}.` : '')];
  },
  // hub v17: the only backup PC there is costs a lot more than I agreed to
  backup_price: (p) => ['info', `Your backup PC costs ${creditsPerHour(p.after_micro)} instead of ${perHour(p.before_micro)}. `
    + 'You only pay that if your host leaves, and we ask you first.'],
  price_accepted: () => ['success', 'The renter said yes to your price. Their mini-PC is starting on your PC.'],
  backup_left: (p) => ['warn', `You left a backup job too early. That cost ${p.points} Trust Score.`
    + (p.next > p.points ? ` The next time costs ${p.next}.` : '')],
  promoted: (p) => ['info', (p.reason === 'host_moved' ? 'A mini-PC moved to your PC because its host left.'
    : 'A mini-PC moved to your PC because its main host went offline.')
    + (p.ask ? ' It starts when the renter says yes to your price.' : '')],
  rental_moved: (p) => ['info', p.reason === 'host_moved' ? 'A mini-PC moved to another PC, as you said. Thanks for the notice!'
    : 'A mini-PC moved away from your PC.'],
  // hub v14: credits taken back for cheating (it also stays as a banner, see noteCheatWarning)
  cheat_warning: (p) => ['error', String(p.text || 'We took back credits that were got by cheating.').slice(0, 300)],
  storage_renew_low: (p) => ['warn', `Storage renewals need ${Number(p.need_micro) / MICRO} credits soon. `
    + (p.wallet_limit ? 'Check your Wallet limit and credits, or download your files.' : 'Earn credits or download your files.')],
};

// "Stop sharing" with notice: how many minutes people can get (the hub decides the Trust Score: 45+ minutes cost nothing).
const NOTICE_MINUTES = [10, 30, 60];

// Hub v15 "view only" (hub_info active_min): the sentence for this version, and the status line of shares that are on.
const viewOnlyText = (latest) => `This version of FastCompute (V${APP_VERSION}) can't rent or share any more. `
  + (latest ? `Please update to V${latest} to rent and share again.` : 'Please update FastCompute to rent and share again.');
const PAUSED_SHARE = { kind: 'warn', text: "Paused. This version can't share any more. Update to share again." };

// A fee from hub_info (the part of what renters pay that the hub keeps, 0 to 1), or null (none, or not a fee).
const feeOf = (v) => ((typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number(v) >= 0 && Number(v) <= 1 ? Number(v) : null);

// Why account.delete did nothing. (A hub without delete_my_account: a plain error, so the whole app isn't "being updated".)
function notDeleted(e) {
  if (e.hubOld) return new Error('This works after the next online update. Nothing was deleted.');
  if (/did not answer in time|can't reach the hub|not connected to the hub|lost connection to the hub|fetch failed/i.test(e.message)) {
    return new Error('FastCompute is not online right now. Nothing was deleted on this PC. Try again in a minute.');
  }
  return e;
}

class Engine extends EventEmitter {
  constructor({ profileName = 'default', config = {}, bridge, log = () => {}, isolatedDisks = false }) {
    super();
    this.config = config;
    this.bridge = bridge;
    this.log = log;
    this.profile = new Profile({ name: profileName, root: config.root, isolatedDisks });
    this.ready = false;
    this.user = null;
    this.avatar = null;
    this.identity = null;
    this.sync = null;
    this.usersOnline = null;
    this.onlineUntil = 0;
    this.creatingPCs = 0;
    this.publishedOffers = new Set(); // kind:shareAs[:gpuUnit] published since signing in, even before the next sync
    this.inboxAfter = null;
    this.tor = null;
    this.torStatus = { state: 'off', progress: 0, message: '' };
    this.accountQueue = Promise.resolve();
    this.accountBusy = false;
    this.deletingAccount = false; // account.delete waits for the hub or cleans up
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
    this.gettingReady = new Map(); // share -> since when its PC is not ready while it is a backup (backupGetsReady)
    this.blocked = null;       // { kind: 'account'|'ip', message }: banned
    this.hostNeeded = false;   // the hub wants the host promise before sharing again
    this.pendingHost = null;   // { id: share id | '*', version }: host promise to send with the next publish
    this.updater = null;
    this.hotfix = null; // engine/hotfix.js
    this.extraSpace = EXTRA_SPACE; // "Give my rented PC more space" (engine/extra-space.js)
    this.gpuPcRules = GPU_PCS; // who can rent a PC with the graphics card in it (tests try both ways)
    this.cart = new Cart(this); // the Rent page cart, assembled into one computer (engine/cart.js)
    this.mods = new Mods(this); // the page "Mod", and shares of this PC that a moderator stopped (engine/mods.js)
    this.emitState = debounce(() => this.emit('state', this.state()), 120);
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    this.machine = await detectMachine({ dataDir: this.profile.diskDir });
    this.profile.loadSettings(this.machine);
    const folder = this.profile.settings.sharing.storage.folder;
    // The default encrypted file store isn't created until sharing starts. It need not be on the Ubuntu drive.
    const storageDir = folder === this.profile.path('shared-storage') ? this.profile.dir : folder;
    try {
      this.storageFreeGb = storageDir === this.profile.diskDir ? this.machine.diskFreeGb : diskFreeGb(storageDir);
    } catch (err) {
      this.log(`Shared storage is unavailable: ${err.message}`);
      this.storageFreeGb = 0;
    }
    if (this.profile.oldParts?.length) this.log(`"Share a part" was removed: turned off ${this.profile.oldParts.join(', ')}`);
    if (this.profile.switchedToFast) this.log('Private mode is now off (the new default since V0.0.2.0: faster response time)');
    await this.profile.unlockSecrets(this.bridge.protector);
    try {
      fs.rmSync(this.profile.path('keys'), { recursive: true, force: true }); // (keys that "Connect apps" wrote, before V0.0.3.0)
    } catch (e) {
      this.log(`old keys: ${e.message}`);
    }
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
    const portmap = !this.config.loopbackOnly && typeof this.bridge?.relayStart === 'function'
      ? new PortMapper({ log: (l) => this.log(`router: ${l}`) }) : null;
    this.relay = new Relay({ engine: this, portmap });
    // Router ports an earlier run could not close (FastCompute was closed hard) go, in the background (never blocks).
    if (portmap) setTimeout(() => portmap.cleanup(), 5000).unref?.();
    this.relay.setFast(this.fastMode());
    this.relay.on('stream', (stream) => this.hostRole.accept(stream));

    this.hub = this.createHub();
    this.hub.on('status', (up) => {
      if (!up) {
        this.hubDownSince = Date.now();
        this.setUsersOnline(null);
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
      if (!this.deletingAccount) this.sessionExpired();
    });
    this.hub.start(this.profile.readSecret('session'));
    this.stopHubCheck = every(HUB_CHECK_MS, () => this.checkHub().catch(() => {}));
    this.startUpdater();
    this.startHotfixes();
    this.bridge.gpuInfo().then((g) => {
      if (g && g.supported) Object.assign(this.machine, { gpuSupported: true, gpuName: g.name || this.machine.gpuName });
      else this.machine.gpuSupported = false;
      if (this.hostRole.started && this.hostRole.shareOn('gpu', 'pc')) this.hostRole.emit('ready-changed');
      this.emitState();
    }).catch((e) => this.log(`GPU check: ${e.message}`));
    if (this.machine.accel === null) { // (a slow PC's first start: don't keep the app closed until QEMU answers)
      probeAccel().then((accel) => {
        if (this.stopped) return;
        this.machine.accel = accel;
        this.hostRole.emit('ready-changed'); // rented PCs may go on the market now
        this.emitState();
      });
    }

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
    if (this.gpuPvDesktop?.run) throw new Error('Stop the private GPU PC first.');
  }

  requireCheckout(minimum = 16) {
    if (!(Number(this.hubInfo?.hub) >= minimum)) throw new Error('This needs a newer hub. Try again later.');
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
    return (this.sync?.hosting || []).filter((h) => h.role === 'main' && !ENDED.has(h.state) && h.state !== 'requested' && !h.card_pc).length;
  }

  async stop() {
    clearTimeout(this.autoSignInTimer);
    this.autoSignInTimer = null;
    this.stopped = true;
    await this.gpuPvDesktop?.revoke();
    if (this.stopSync) this.stopSync();
    this.setUsersOnline(null);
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

  // "Delete my account" (the app asks first). The hub goes first: delete_my_account ends the account's rentals and shares
  // (a PC that someone rents from it moves to its backup PC, if it has one) and deletes it in one go, or it says no and
  // changes nothing. Ending a rental deletes its data, so nothing is stopped or deleted here before the hub said OK.
  async deleteAccount() {
    return this.exclusive(async () => {
      if (!this.user) throw new Error('Please sign in first.');
      const me = this.user;
      this.deletingAccount = true; // (a sync now would find the account gone and say "Please sign in again.")
      try {
        if (this.syncPromise) await this.syncPromise.catch(() => {});
        const answer = await this.hub.rpc('delete_my_account').catch((e) => { throw notDeleted(e); });
        if (answer?.ok !== true) throw new Error('Your account could not be deleted. Nothing was deleted. Please try again later.');
        const rentals = [
          ...(this.sync?.renting || []).map((r) => r.rental_id),
          ...(this.sync?.rented || []).filter((r) => r.role === 'renter').map((r) => r.id),
        ].filter(Boolean);
        const off = { enabled: false, stoppingAt: null, shareMode: 'paid' };
        this.profile.updateSettings({ sharing: { minipc: { ...off, cardForAll: false }, storage: off, gpu: off } });
        await this.hostRole.forgetAll().catch((e) => this.log(`delete account: ${e.message}`));
        await this.hub.logout();
        const { storage } = this.renterRole;
        if (storage) storage.save = () => {}; // (an upload that is just ending must not write the file list again)
        this.signedOut();
        await this.stopping;
        this.wipeAccount(me.id, rentals);
        return { ok: true };
      } finally {
        this.deletingAccount = false;
        if (this.user && !this.hub.userId) this.sessionExpired(); // (that came in the meantime)
      }
    });
  }

  // Everything this PC keeps for an account that was deleted: its sign-in, keys, file list, rentals, cart and picture.
  wipeAccount(id, rentals) {
    const attempt = (fn) => {
      try {
        fn();
      } catch (e) {
        this.log(`delete account: ${e.message}`);
      }
    };
    if (this.cart.userId === id) Object.assign(this.cart, { userId: null, saved: null });
    attempt(() => this.dropAccount(id));
    const secrets = ['session', `identity-${id}`, `storage-${id.replace(/[^A-Za-z0-9_-]/g, '')}`, ...rentals.map((r) => `rental-${r}`)];
    const files = ['cart', 'inbox', 'warnings', 'computer'].map((name) => `${name}-${id.replace(/[^a-zA-Z0-9-]/g, '')}.json`);
    if (!this.accountList().length) {
      // The last account of this PC: what is left of older rentals was also its own.
      attempt(() => {
        for (const name of fs.readdirSync(this.profile.path('secrets'))) {
          if (/^rental-.+\.bin$/.test(name)) secrets.push(name.slice(0, -4));
        }
      });
      files.push('avatar.json');
    }
    for (const name of secrets) attempt(() => this.profile.deleteSecret(name));
    for (const name of files) attempt(() => fs.rmSync(this.profile.path(name), { force: true }));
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
      .filter((r) => r.renter_device === here && r.kind !== 'storage' && !r.card_pc && (!ENDED.has(r.state) || r.state === 'requested' || r.gpu_waiting))
      .map((r) => r.rental_id);
  }

  async stopRentingHere(me) {
    await this.gpuPvDesktop?.revoke();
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
      const cfg = this.profile.settings.sharing[kind];
      if (cfg.enabled) {
        await this.hostRole.releaseAll(kind, 'pc').catch(() => {});
        stopped += 1;
      }
      if (cfg.enabled || cfg.shareMode || cfg.cardForAll) {
        this.profile.updateSettings({ sharing: { [kind]: { enabled: false, stoppingAt: null, shareMode: 'paid', ...(kind === 'minipc' ? { cardForAll: false } : {}) } } });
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
      const firstTime = !!terms && !agreedBefore;
      const giftGiven = p.gift?.given
        ?? (p.credits_micro === 200 * 1e6 && Number(p.spent_micro) === 0 && Number(p.earned_micro) === 0);
      this.identity = loadIdentity(this.profile, p.id);
      const dev = await this.hub.rpc('register_device', {
        p_pubkey: this.identity.device.public, p_name: os.hostname(), p_info: this.deviceInfo(),
      });
      sameAccount(p.id);
      if (dev.id !== this.identity.deviceId) this.identity.save({ deviceId: dev.id, deviceAlias: dev.alias });
      this.user = p;
      this.profile.limitSavedPrices(this.machine, p);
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
      if (firstTime && giftGiven) this.toast('success', 'Welcome! You got 200 free credits.');
      else if (firstTime && p.gift) {
        if (p.gift.note === 'ip_used') {
          this.toast('info', 'This internet connection reached the welcome gift limit. Open FastCompute again tomorrow to try for 200 free credits.');
        } else if (p.gift.note === 'rejoined') {
          this.toast('info', 'Welcome back! Creating an account again does not give another 200 free credits.');
        } else if (p.gift.note === 'pc_used') {
          this.toast('info', 'Welcome! This PC already gave its free 200 credits to another account, so this one starts with 0. Share your PC to earn credits.');
        } else if (p.gift.text) this.toast('info', p.gift.text);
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

  sessionExpired() {
    this.profile.deleteSecret('session');
    if (this.user) {
      this.dropAccount(this.user.id); // its kept sign-in is no good any more
      this.toast('warn', 'Please sign in again.');
    }
    this.signedOut();
  }

  signedOut() {
    if (this.stopSync) this.stopSync();
    this.stopSync = null;
    this.relay?.reset();
    const stops = [this.hostRole.stop(), this.renterRole.stop()];
    if (this.gpuPvDesktop) stops.push(this.gpuPvDesktop.revoke());
    this.stopping = Promise.all(stops.map((s) => s.catch((e) => this.log(`stop: ${e.message}`))));
    this.user = null;
    this.cheatWarnings = [];
    this.avatar = null;
    this.identity = null;
    this.sync = null;
    this.setUsersOnline(null);
    this.publishedOffers = new Set();
    this.viewOnlyPublished = false;
    this.inboxAfter = null;
    this.blocked = null;
    this.hostNeeded = false;
    this.pendingHost = null;
    this.emitState();
  }

  requireUser() {
    if (!this.user || !this.identity?.deviceId) throw new Error('Please register first. Registration is free.');
  }

  deviceInfo() {
    const info = {
      cpu: this.machine.cpuModel, cores: this.machine.cores, ram_gb: this.machine.ramGb,
      ...(this.machine.ramType ? { ram_type: this.machine.ramType } : {}),
      gpu_name: this.machine.gpuSupported ? this.machine.gpuName : null, accel: this.machine.accel,
      // Ubuntu 24.04, for older apps (V0.0.2.1 and before): this PC does not make it any more.
      ubuntu_ready: false, ubuntu_state: 'idle', ubuntu_pct: 0,
    };
    const device = this.hostRole?.gpu?.blenderDevice;
    if (device && blenderPreview(this) && this.hostRole.shareOn('gpu', 'pc')) info.blender = device.backend;
    if (adapterPreview(this) && this.hostRole?.shareOn('gpu', 'pc')) {
      info.gpu_units = this.hostRole.sharedAdapters().map((card) => card.key);
    }
    // hub v13: ubuntu2604_state, ubuntu2604_pct, ubuntu2610_state, ubuntu2610_pct. Renters may also pick an Ubuntu while it
    // gets ready here (they watch it; free until it starts).
    for (const os of Object.keys(DESKTOPS)) {
      const d = this.hostRole?.desktops?.[os];
      info[`${os}_state`] = d?.state || 'idle';
      info[`${os}_pct`] = Math.max(0, Math.min(100, Math.floor(Number(d?.progress) || 0)));
    }
    for (const os of GPU_PC_SYSTEMS) {
      if (info[`${os}_state`] === 'ready') info[`${os}_pct`] = this.hostRole.gpuPcMark(os); // (99, 98: see cardInPcOf)
    }
    // hub v15 (V0.0.2.1): the Ubuntu Servers too (ubuntu2604_server_state, ubuntu2604_server_pct, ...).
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
    if (!this.user || !this.identity || this.deletingAccount) return Promise.resolve();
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

  setUsersOnline(count, startedAt = Date.now()) {
    clearTimeout(this.onlineTimer);
    this.usersOnline = null;
    if (!Number.isSafeInteger(count) || count < 0) return;
    // A stalled sync may not signal a disconnect. Age the count from the request, not a late reply.
    this.onlineUntil = startedAt + 3 * SYNC_MS;
    const remaining = this.onlineUntil - Date.now();
    if (remaining <= 0) return;
    this.usersOnline = count;
    this.onlineTimer = setTimeout(() => {
      this.usersOnline = null;
      this.emitState();
    }, remaining);
    this.onlineTimer.unref?.();
  }

  async syncOnce() {
    const identity = this.identity;
    const startedAt = Date.now();
    try {
      const s = await this.hub.rpc('device_sync', {
        p_device: identity.deviceId,
        p_address: this.publishedAddress(),
        p_info: this.deviceInfo(),
        p_inbox_after: this.inboxAfter ?? 0,
      });
      if (!this.user || this.identity !== identity || this.stopped) return;
      // A sync can see a new rental before create_rental returns its ID. The first connection fixes the
      // host's image, so keep updating known PCs but don't show or start a new one as Terminal by mistake.
      if (this.creatingPCs && s.renting) {
        const known = new Set(this.sync?.renting?.map((r) => r.rental_id));
        s.renting = s.renting.filter((r) => r.kind !== 'minipc' || known.has(r.rental_id));
      }
      this.sync = s;
      this.setUsersOnline(s.users_online, startedAt);
      this.user = { ...this.user, ...s.profile };
      if (this.blocked) this.blocked = null;
      this.handleInbox(s.inbox || []);
      this.mods?.onSync();
      this.hostRole.onSync(s);
      this.renterRole.onSync(s);
      this.relay.onSync(s);
      this.finishNotices();
      // Zone rules handle daylight saving. Republish only if the PC itself changes time zones.
      const pc = this.profile.settings?.sharing?.minipc;
      if (pc?.enabled && pc.dailyWindow && this.publishedWindowZone && startedAt >= (this.nextZoneCheck || 0)
          && this.publishedWindowZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
        this.nextZoneCheck = startedAt + SYNC_MS;
        this.publishOffers().catch((e) => this.log(`sharing hours: ${e.message}`));
      }
      this.retireOldParts().catch((e) => this.log(`old parts: ${e.message}`));
      // View only: shares this PC published before (also in an earlier run) stop taking new renters (tried once).
      if (this.rentShareBlocked && !this.viewOnlyPublished && (s.offers || []).some((o) => o.active)) {
        this.viewOnlyPublished = true;
        this.publishOffers().catch((e) => this.log(`publish: ${e.message}`));
      }
      this.emitState();
    } catch (e) {
      if (this.identity !== identity || this.stopped) return;
      if (this.usersOnline !== null) {
        this.setUsersOnline(null);
        this.emitState();
      }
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

  // Everyone can rent a PC with the graphics card in it (they pay for the card too): this version allows it, and the hub
  // can tie the card's rental to that PC.
  cardForAllOk() {
    return this.gpuPcRules?.everyone === true && Number(this.hubInfo?.hub) >= 17;
  }

  async updateSharing(p = {}) {
    this.requireUser();
    const kind = p.kind;
    if (!['minipc', 'storage', 'gpu'].includes(kind)) throw new Error('bad kind');
    if (kind === 'minipc' && p.cardForAll === true && this.cardForAllOk()) {
      const safe = await this.hostRole.gpuPcs.checkStrangers();
      this.requireUser();
      if (!safe.ok) throw new Error(safe.text);
    }
    const cur = this.profile.settings.sharing[kind];
    if ('enabled' in p && typeof p.enabled !== 'boolean') throw new Error('Choose whether to share.');
    if (('dailyWindow' in p || 'requireApproval' in p) && kind !== 'minipc') {
      throw new Error('Sharing hours and approval apply only to whole PCs.');
    }
    if ('cardForAll' in p) {
      if (kind !== 'minipc' || typeof p.cardForAll !== 'boolean') throw new Error('Choose who can use your graphics card.');
      if (p.cardForAll && !this.cardForAllOk()) {
        throw new Error(this.gpuPcRules?.everyone === true ? 'This works after the next online update.' : 'Only a friend can use your graphics card in this version.');
      }
    }
    if ('shareMode' in p || 'friendName' in p) {
      if (!['paid', 'free', 'friend'].includes(p.shareMode) || ('friendName' in p && p.shareMode !== 'friend')) {
        throw new Error('Choose a sharing option.');
      }
      if (cur.enabled) throw new Error('Stop sharing first to change who can rent this.');
      if (p.shareMode !== 'paid' && this.hubInfo?.free_sharing !== true) throw new Error('Free sharing needs a newer hub.');
    }
    // View only (hub v15): a share that is off can't be turned on. One that is on can still change or turn off.
    if (p.enabled === true && !cur.enabled) this.requireRentShare();
    const modStop = this.mods?.stopMark(kind); // (picking a friend below brings an offer without it)
    const next = { ...cur, prices: { ...cur.prices } };
    if ('enabled' in p) next.enabled = !!p.enabled;
    // Turning sharing on needs the host promise ("my own PC, good cooling") every time (legal.get hostText).
    const hostAgreed = p.enabled === true && !cur.enabled ? legal.checkHost(p.agreeHost) : null;
    if (kind === 'minipc' && p.enabled === true && !cur.enabled && this.minipcNeedsWhpx()) {
      throw new Error(this.machine?.accel === null ? 'FastCompute is still checking this PC. Try again in a minute.' : require('./vm/qemu').WHPX_NEEDED);
    }
    if (kind === 'minipc') {
      if ('requireApproval' in p) next.requireApproval = p.requireApproval;
      if ('cardForAll' in p) next.cardForAll = p.cardForAll;
      if ('dailyWindow' in p) next.dailyWindow = p.dailyWindow;
      if ('dailyWindow' in p || 'requireApproval' in p || p.enabled === true) {
        const controls = pcHostControls(next);
        if ((controls.require_approval || controls.daily_window) && this.hubInfo?.host_controls !== true) {
          throw new Error('Sharing hours and host approval need a newer hub.');
        }
        if (controls.daily_window) next.dailyWindow = { start: controls.daily_window.start, end: controls.daily_window.end };
      }
      if (p.cores !== undefined) next.cores = intIn(p.cores, 1, Math.max(1, this.machine.cores - 1), 'Cores');
      if (p.ramGb !== undefined) next.ramGb = intIn(p.ramGb, 1, Math.max(1, this.machine.ramGb - 4), 'RAM');
      if (p.diskGb !== undefined || (p.enabled && !cur.enabled)) {
        const max = this.shareMax().minipc.diskGb;
        if (!max) throw new Error('Free up space on the Ubuntu drive before sharing this PC.');
        next.diskGb = p.diskGb === undefined ? Math.min(next.diskGb, max) : intIn(p.diskGb, 1, max, 'Disk');
      }
      if (p.slots !== undefined) next.slots = intIn(p.slots, 1, PEOPLE_MAX, 'People at the same time');
    } else if (kind === 'storage') {
      if (p.gb !== undefined || (p.enabled && !cur.enabled)) {
        const max = this.shareMaxFor('storage').gb;
        if (!max) throw new Error('Choose a shared files folder with more free space.');
        if (p.gb !== undefined) next.gb = intIn(p.gb, 1, max, 'Storage');
      }
    }
    if (p.prices) {
      const limits = sharePriceLimits(this.machine, this.user);
      for (const k of Object.keys(PRICE_KEYS[kind])) {
        if (p.prices[k] === undefined) continue;
        const v = Number(p.prices[k]);
        if (!Number.isFinite(v)) throw new Error('Enter a price in credits.');
        if (k === 'gpuMinute') {
          if (v > limits.gpuHour / 60) throw new Error(`That price is too high. The most is ${limits.gpuHour} credits per GPU-hour.`);
          next.prices[k] = clamp(Math.floor(v * MICRO) / MICRO, 0, limits[k]);
        } else {
          if (v > limits[k]) throw new Error(`That price is too high. The most is ${limits[k]} credits.`);
          next.prices[k] = clamp(Math.round(v * 100) / 100, 0, limits[k]);
        }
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
    if (p.shareMode === 'friend') {
      this.requireRentShare();
      const name = typeof p.friendName === 'string' ? p.friendName.trim() : '';
      if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) throw new Error('Enter a FastCompute username (3 to 20 letters, numbers or _).');
      // Pin the account while the share is OFF, even if the host is not ready. Never save a name
      // in local settings or look it up again on a restart: it may belong to somebody else then.
      const identity = this.identity;
      const changed = () => this.identity !== identity || this.profile.settings.sharing[kind] !== cur;
      await this.betweenPublishes(async () => {
        const offer = changed() ? null : await this.hub.rpc('upsert_offer', {
          p_device: identity.deviceId, p_kind: kind, p_active: false, p_cap: shareCap(kind, next), p_prices: {},
          p_internet: !this.hostRole.gpuPv, p_share_mode: 'friend', p_friend_name: name,
        });
        if (changed() || !offer?.friend_only) throw new Error('Sharing changed. Choose your friend again.');
        if (this.sync) this.sync.offers = [...(this.sync.offers || []).filter((o) => o.id !== offer.id), offer];
        // Saved before the next offers go out: with the old choice, they would make the hub forget the friend.
        this.profile.updateSettings({ sharing: { [kind]: { shareMode: 'friend' } } });
      });
    }
    if (p.shareMode) next.shareMode = p.shareMode;
    if (next.enabled && next.shareMode && next.shareMode !== 'paid' && this.hubInfo?.free_sharing !== true) {
      throw new Error('Free sharing needs a newer hub.');
    }
    if (p.enabled === true && cur.stoppingAt) await this.cancelNotice(kind, 'pc');
    if (p.enabled === true || !next.enabled) next.stoppingAt = null;
    if (kind === 'minipc' && next.enabled && next.cardForAll !== cur.cardForAll) {
      if (!next.cardForAll) await this.noticeCardPcs(p.cardNotice);
      else if (!next.stoppingAt) await this.cancelNotice(kind, 'pc', true);
    }
    if (cur.enabled && !next.enabled) await this.hostRole.releaseAll(kind, 'pc');
    if (kind === 'gpu' && next.enabled && this.hostRole.graphicsBusy()) throw new Error(this.hostRole.graphicsBusyText());
    if (next.enabled !== cur.enabled) this.mods?.shareTurned(kind, next.enabled, modStop);
    this.profile.updateSettings({ sharing: { [kind]: next } });
    if (hostAgreed) this.pendingHost = { id: '*', version: hostAgreed }; // the promise is the person's: sent with the next share published
    if (next.enabled) this.hostRole.ensureRunning(kind);
    await this.publishOffers();
    this.emitState();
    return this.state().sharing;
  }

  // "Stop sharing" while people use the share: they get 10, 30 or 60 minutes of notice. Whole mini-PCs move to
  // another PC by itself when the time is up (the hub does it), and then this share turns off. Waiting requests
  // are answered no, and backup duties for other people's mini-PCs go to other PCs right away (hub v17: that costs Trust
  // Score while the 30 minutes of a backup job are not over yet, on top of trustChange).
  // 45+ minutes of notice costs no Trust Score. "Keep sharing" (sharing.update enabled: true) takes the notice back.
  async stopWithNotice(p = {}) {
    this.requireUser();
    const minutes = Number(p.minutes);
    if (!NOTICE_MINUTES.includes(minutes)) throw new Error('Pick 10, 30 or 60 minutes.');
    const share = this.shareRef(p);
    if (!share.cfg?.enabled) return { stoppingAt: null, rentals: 0, trustChange: 0 };
    await this.freshSync().catch(() => {});
    // (the graphics card in a stranger's PC leaves together with that PC, so that PC gets the notice)
    const using = () => [...(this.sync?.hosting || []).filter((h) => h.kind === share.kind && !h.card_pc && this.hostRole.shareOf(h) === share.shareAs),
      ...(share.kind === 'gpu' ? this.hostRole.cardPcs() : [])];
    const mine = using();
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
          trustChange += Number(res.trust_change) || 0;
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
    await tell(using().filter((h) => h.role === 'main' && !ENDED.has(h.state) && !noticed.has(h.rental_id) && !h.quit_at));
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
  async cancelNotice(kind, shareAs, cardForAll = this.profile.settings.sharing.minipc.cardForAll) {
    await this.freshSync().catch(() => {});
    // A stranger's PC with the graphics card needs both shares: it only stays when neither is stopping.
    const cards = new Set(this.hostRole.cardPcs().map((h) => h.rental_id));
    const other = this.profile.settings.sharing[kind === 'gpu' ? 'minipc' : 'gpu'];
    const cardStays = cardForAll && other.enabled && !other.stoppingAt;
    const noticed = (this.sync?.hosting || []).filter((h) => (cards.has(h.rental_id) ? kind !== 'storage' && cardStays : h.kind === kind)
      && h.role === 'main' && h.quit_at && !ENDED.has(h.state) && this.hostRole.shareOf(h) === shareAs);
    for (const h of noticed) {
      try {
        await this.hub.rpc('host_cancel_notice', { p_rental: h.rental_id });
      } catch (e) {
        if (!/not your rental/.test(e.message)) throw new Error(`Could not take the notice back. Check your internet and try again. (${e.message})`);
      }
    }
  }

  // The graphics card is not for everyone any more. Strangers' PCs that have it are told first, like with "Stop sharing",
  // and keep it until their time is up (engine/roles/host.js strangerLease), so nobody loses files without a warning.
  async noticeCardPcs(minutes = 60) {
    if (!NOTICE_MINUTES.includes(Number(minutes))) throw new Error('Pick 10, 30 or 60 minutes.');
    await this.freshSync().catch(() => {});
    const told = [];
    try {
      for (const { rental_id: id } of this.hostRole.cardPcs()) {
        await this.hub.rpc('host_give_notice', { p_rental: id, p_minutes: Number(minutes) });
        told.push(id);
      }
      if (told.length) await this.freshSync(); // (this PC's host side has to know the notice before the setting changes)
    } catch (e) {
      for (const id of told) await this.hub.rpc('host_cancel_notice', { p_rental: id }).catch(() => {});
      await this.publishOffers().catch(() => {}); // (a notice turns the offer off)
      throw new Error(`Could not tell everyone who uses it, so nothing changed. Check your internet and try again. (${e.message})`);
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
        && this.hostRole.shareOf(h) === sh.shareAs) || (sh.kind === 'gpu' && this.hostRole.cardPcs().length > 0);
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
    const room = { cores: Math.max(1, (m.cores || 2) - 1), ramGb: Math.max(1, (m.ramGb || 8) - 4),
      gb: Math.max(0, (this.storageFreeGb ?? m.diskFreeGb ?? 20) - 5) };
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
      minipc: { cores: pc.cores, ramGb: pc.ramGb, diskGb: Math.max(0, (m.diskFreeGb ?? 20) - 10) },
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

  // One run at a time: two at once could overtake each other, and the hub would keep the older state. Calls made during a
  // run share the next one, which starts after it and sends the newest state.
  async publishOffers(onlyUnit = null) {
    const { identity } = this;
    if (!this.user || !identity?.deviceId) return;
    if (this.nextPublish?.identity !== identity) this.nextPublish = { identity, all: false, units: new Set() };
    const run = this.nextPublish;
    if (onlyUnit) run.units.add(onlyUnit);
    else run.all = true;
    while (this.publishing && !run.done) await this.publishing.catch(() => {});
    if (!run.done) {
      if (this.nextPublish === run) this.nextPublish = null;
      run.done = this.publishing = this.publishOnce(run).finally(() => { this.publishing = null; });
    }
    const failed = (await run.done)?.find((f) => !onlyUnit || f.unit === onlyUnit); // (one card's call: only its own error)
    if (failed) throw failed.error;
  }

  // Runs fn between two runs of publishOffers. fn must not wait for publishOffers: each would wait for the other.
  async betweenPublishes(fn) {
    while (this.publishing) await this.publishing.catch(() => {});
    this.publishing = fn().finally(() => { this.publishing = null; });
    return this.publishing;
  }

  async publishOnce({ identity, all, units }) {
    if (identity !== this.identity) return;
    // Places ("People at the same time", p_slots) need hub v11; older hubs don't know the parameter.
    if (!this.hubInfo && sharesOf(this.profile.settings.sharing).some((s) => s.cfg?.enabled)) await this.checkHub();
    if (identity !== this.identity) return;
    const sharing = this.profile.settings.sharing;
    const places = Number(this.hubInfo?.hub) >= 11;
    const failed = [];
    const shares = all ? sharesOf(sharing) : [];
    if (adapterPreview(this)) {
      if (all) for (const unit of this.hostRole.extraAdapters.keys()) units.add(unit);
      for (const unit of units) shares.push({ id: 'gpu', kind: 'gpu', shareAs: 'pc', cfg: sharing.gpu, unit });
    }
    for (const sh of shares) {
      if (identity !== this.identity) return;
      const cfg = sh.cfg;
      const card = sh.unit && this.hostRole.extraAdapters.get(sh.unit);
      // (view only: every share is sent as not active, so nobody new can rent it; settings stay as they are)
      const unsupported = sh.id === 'minipc' && (cfg.dailyWindow || cfg.requireApproval) && this.hubInfo?.host_controls !== true;
      const wanted = !!cfg.enabled && !cfg.stoppingAt && !unsupported && !this.rentShareBlocked;
      const active = wanted && this.hostRole.ready(sh.kind) && !(sh.kind === 'minipc' && this.minipcNeedsWhpx())
        && (!sh.unit || !!card?.ready);
      // (an offer published a moment ago is not in the last sync yet, but turning it off must still reach the hub)
      const key = `${sh.kind}:${sh.shareAs}${sh.unit ? ':' + sh.unit : ''}`;
      const existing = this.sync?.offers?.some((o) => o.kind === sh.kind && (o.share_as || 'pc') === sh.shareAs
        && (o.gpu_unit || '') === (sh.unit || ''))
        || this.publishedOffers.has(key);
      if (!active && !existing && !(unsupported && cfg.enabled)) continue;
      if (this.backupGetsReady(key, sh.kind, wanted && !active)) continue;
      const free = cfg.shareMode === 'friend' || cfg.shareMode === 'free';
      if (active && cfg.shareMode && cfg.shareMode !== 'paid' && this.hubInfo?.free_sharing !== true) {
        failed.push({ unit: sh.unit, error: new Error('Free sharing needs a newer hub.') });
        continue; // Never retry a friend-only offer using the public API.
      }
      const limits = sharePriceLimits(this.machine, this.user, sh.unit ? card?.name ?? null : this.machine.gpuName);
      const prices = pricesToMicro(sh.kind, cfg.prices, limits);
      if (free) for (const key of Object.keys(prices)) prices[key] = 0;
      const args = {
        p_device: this.identity.deviceId, p_kind: sh.kind, p_active: active, p_cap: shareCap(sh.kind, cfg, sh.unit, card),
        p_prices: prices, p_internet: !this.hostRole.gpuPv, // the dedicated GPU-PV guest has no network
        p_accept_cash_hours: !free && sh.kind !== 'storage' && !!cfg.acceptCashHours,
      };
      if (cfg.shareMode && this.hubInfo?.free_sharing === true) args.p_share_mode = cfg.shareMode;
      if (sh.id === 'minipc' && places) args.p_slots = peopleOf(cfg);
      const promise = this.pendingHost;
      if (active && promise && (promise.id === sh.id || promise.id === '*')) args.p_agreed_host = promise.version;
      const resume = active && !sh.unit ? this.mods?.resumeMark(sh.kind) : null;
      if (resume) args.p_resume = resume; // (a moderator stopped it and the person turned it on again)
      try {
        if (sh.id === 'minipc' && active && this.hubInfo?.host_controls === true) args.p_host_controls = pcHostControls(cfg);
        this.publishedOffers.add(key); // before the answer: a share turned off while it is on its way is turned off too
        const offer = await this.hub.rpc('upsert_offer', args);
        if (identity !== this.identity) return;
        if (sh.id === 'minipc') this.publishedWindowZone = args.p_host_controls?.daily_window?.zone || null;
        if (active && sh.unit) {
          if (!offer?.active || !offer.id || offer.gpu_unit !== sh.unit) throw new Error('The hub did not confirm the selected graphics card.');
          card.offerId = offer.id;
        }
        if (args.p_agreed_host && this.pendingHost === promise) this.pendingHost = null;
        if (resume) this.mods.resumed(sh.kind, resume);
        if (active && this.hostNeeded) this.hostNeeded = false;
      } catch (e) {
        // Shared before the host promise existed: the hub waits for it (state.legal.hostNeeded -> legal.acceptHost).
        if (/agree to the host rules/i.test(e.message)) this.hostNeeded = true;
        this.log(`publish ${sh.id}: ${e.message}`);
        if (e.tooOldToRentShare) {
          this.noteHubError(e); // view only now
          if (!active) continue; // (a hub that refuses even "not active" from this version lets nobody rent from it anyway)
        }
        failed.push({ unit: sh.unit, error: e });
      }
    }
    this.syncNow();
    return failed;
  }

  // A backup PC whose share goes off has left that job, and its owner loses Trust Score at once (hub v17). While this PC
  // only gets ready again (the app started, the address is new), its share stays as it is, for up to 5 minutes.
  backupGetsReady(key, kind, notReady) {
    this.gettingReady ??= new Map();
    if (!notReady || !(this.sync?.hosting || []).some((r) => r.role === 'standby' && r.kind === kind)) {
      this.gettingReady.delete(key);
      return false;
    }
    if (!this.gettingReady.has(key)) this.gettingReady.set(key, Date.now());
    const left = this.gettingReady.get(key) + GET_READY_MS - Date.now();
    if (left <= 0) return false;
    clearTimeout(this.gettingReadyTimer);
    this.gettingReadyTimer = setTimeout(() => {
      if (!this.stopped) this.publishOffers().catch((e) => this.log(`publish: ${e.message}`));
    }, left + 1000);
    this.gettingReadyTimer.unref?.();
    return true;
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
    const freeGb = diskFreeGb(folder);
    this.profile.updateSettings({ sharing: { storage: { folder } } });
    this.storageFreeGb = freeGb;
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
    const everyone = this.cardForAllOk();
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
      free: o.free === true,
      friendOnly: o.friend_only === true,
      acceptCashHours: o.kind !== 'storage' && !!o.accept_cash_hours,
      ...(o.kind === 'minipc' ? {
        requireApproval: o.require_approval === true, cardInPc: GPU_PC_SYSTEMS.map((os) => cardInPcOf(o, os, everyone)).find(Boolean) || null,
        cardSystems: GPU_PC_SYSTEMS.filter((os) => cardInPcOf(o, os, everyone)),
        cardHour: GPU_PC_SYSTEMS.some((os) => cardInPcOf(o, os, everyone)) ? cardHourOf(o) : null,
      } : {}),
      reliability: Number(o.reliability),
      trust: Number(o.trust) || 0,
      trustAll: Number(o.trust_all) || 0,
      internet: o.internet,
      gpuName: o.gpu_name || null,
      ...(o.kind === 'gpu' ? { gpuReplaceable: o.gpu_replaceable === true && Number(this.hubInfo?.hub) >= 17 } : {}),
      ...(blenderBackend(this, o) ? { blender: o.blender } : {}),
      cpuModel: o.cpu_model || null,
      // hub v13: the Ubuntu desktops on that PC: { ubuntu2604: { state, pct }, ubuntu2610: { state, pct } }. 'building' = it
      // is getting it ready right now (pct %): it can be picked too, the renter watches it get ready. A missing one: an
      // older host or hub (then that PC can't start it).
      desktops: o.kind === 'minipc' ? desktopsOf(o) : {},
      // hub v15: the Ubuntu Servers on that PC, the same way. Empty: an older host or hub (then that PC can't start a
      // Server).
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
    computerLimit, expectedPrices, expectedFriendOnly, expectedApproval, expectedCardHour, graphics = false, graphicsRentalId } = {}) {
    this.requireUser();
    this.requireRentShare();
    const backend = graphics === true ? GPU_PV : graphics;
    const pv = this.renterRole?.gpuPv;
    if (graphicsRentalId !== undefined || (pv
      ? backend !== GPU_PV || !pv.canBook(offerId) || computerLimit != null
      : backend !== false && !(backend === HCS_GPU ? GPU_PCS.friends
        : guestGraphicsPreview(this, this.config?.guestGraphicsPeer, backend)))) {
      throw new Error(GPU_PV_UNAVAILABLE);
    }
    const pay = payWithOf(payWith);
    // What kind of PC: 'terminal' (small Linux, a command line), 'ubuntu2604' / 'ubuntu2610' (the Ubuntu 26.04 / 26.10
    // desktop) or 'alpine' (the same small Linux as terminal, with its handy tools; hosts and the hub only ever see
    // 'terminal' for it).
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
    if (computerLimit != null) {
      this.requireCheckout();
      if (pay !== 'platform') throw new Error('A computer limit needs a PC paid in credits.');
      limitMicro(computerLimit, 'computer limit');
    }
    const spec = this.needToDb('minipc', { cores, ramGb, diskGb });
    if (expectedFriendOnly) spec.expected_friend_only = true;
    if (expectedApproval === true && this.hubInfo?.host_controls !== true) throw new Error('Host approval needs a newer hub.');
    if (expectedApproval !== undefined) {
      if (typeof expectedApproval !== 'boolean') throw new Error('Review the host approval setting on the Rent page.');
      spec.expected_approval = expectedApproval;
    }
    let preview;
    let previewPrices;
    // The graphics card in the PC of someone who is not a friend: the person saw its price and pays for it too (bookCard).
    const paidCard = backend === HCS_GPU && expectedFriendOnly !== true && expectedCardHour != null;
    let card = null;
    if (backend !== false) {
      if (!this.identity.deviceId
        || this.hubInfo?.free_sharing !== true || !(Number(this.hubInfo.hub) >= 15)
        || typeof offerId !== 'string' || !offerId || backup !== false || pay !== 'platform'
        || !canHaveCard(system, backend) || ed !== (pv?.edition ?? 'desktop') || spec.ram_gb < 4 || expectedApproval
        || (paidCard ? !this.cardForAllOk() : expectedFriendOnly === false)) {
        throw new Error(graphicsUnavailable(backend));
      }
      if (!paidCard) spec.expected_friend_only = true;
      spec.expected_approval = false;
      preview = { backend, offer: offerId, hostKey: this.config.guestGraphicsPeer, renterKey: this.identity.device.public };
    }
    const readyAt = (o) => (server ? serverReadyAt(o, system) : desktopReadyAt(o, system, spec.ram_gb));
    const canStart = (o) => (server ? serverCanStart(o, system) : ubuntuCanStart(o, system, spec.ram_gb));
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
      if (graphics) {
        if (listed?.kind !== 'minipc' || listed.share_as !== 'pc' || !listed.host || listed.online !== true
          || (backend === HCS_GPU ? !this.canReach(listed)
            : listed.fast !== true || listed.reach?.tor || listed.reach?.direct || listed.reach?.relay)
          || (paidCard ? listed.friend_only === true || !listed.prices
            : listed.friend_only !== true || listed.free !== true || !freePcRates(listed.prices))
          || listed.require_approval || (!pv && listed.desktops?.[system]?.state !== 'ready')) throw new Error(graphicsUnavailable(backend));
        if (backend === HCS_GPU && cardInPcOf(listed, system, paidCard) !== 'ready') {
          throw new Error(cardInPcOf(listed, system, paidCard) === 'busy' ? GPU_PC_BUSY : graphicsUnavailable(backend));
        }
        if (paidCard) {
          if (cardHourOf(listed) !== expectedCardHour) throw new Error('The price changed. Review the offer again before renting.');
          card = listed.card;
        }
        pv?.reserve(listed, spec);
        preview.host = listed.host;
        previewPrices = listed.prices;
      }
      if (!pv && listed && !canStart(listed)) throw new Error(server ? SERVER_NOT_READY : UBUNTU_NOT_READY);
    }
    const args = {
      p_offer: offer, p_renter_device: this.identity.deviceId, p_spec: spec, p_backup: !!backup && pay === 'platform',
      p_pay_with: pay, p_purpose: 'minipc', p_agreed_rules: rules,
    };
    if (computerLimit != null) args.p_computer_limit_micro = toMicro(computerLimit);
    if (graphics) args.p_expected_prices = paidCard && expectedPrices ? pricesToMicro('minipc', expectedPrices) : previewPrices;
    else if (expectedPrices && Number(this.hubInfo?.hub) >= 15) args.p_expected_prices = pricesToMicro('minipc', expectedPrices);
    // hub v15: Desktop or Server, and why. An older hub doesn't know them: then a Server can't be rented (its hosts
    // can't make one anyway), and the rest is rented without them.
    const extra = { ...(ed ? { p_edition: ed } : {}), ...(reason ? { p_use_reason: reason } : {}) };
    const knownOld = !!this.hubInfo && !(Number(this.hubInfo.hub) >= 15);
    let r;
    this.creatingPCs++;
    try {
      if (!Object.keys(extra).length || (knownOld && !server)) {
        r = await this.hub.rpc('create_rental', args);
      } else {
        try {
          r = await this.hub.rpc('create_rental', { ...args, ...extra });
        } catch (e) {
          if (!e.hubOld || args.p_computer_limit_micro || args.p_expected_prices) throw e;
          if (server) throw new Error("This PC can't make Ubuntu Server yet. Pick Desktop, or another PC.");
          r = await this.hub.rpc('create_rental', args);
        }
      }
      if (graphics) {
        const binding = { ...preview, ...(backend === HCS_GPU ? { hostKey: r.host?.pubkey } : {}), pc: r.rental_id, epoch: r.epoch };
        const valid = pv ? this.renterRole.graphicsRenterLease(r, binding, GPU_PV) : this.renterRole.graphicsValid(r, binding, paidCard);
        // Never let a bad checkout response auto-start this rental as an ordinary networked PC on sync.
        this.renterRole.setOs(r.rental_id, system, ed, valid ? binding : { blocked: true }, card && { offer: card.offer, prices: card.prices });
        if (!valid) throw new Error(graphicsUnavailable(backend));
        pv?.bind(r, binding);
        if (card) {
          await this.bookCard(r.rental_id, card, computerLimit != null).catch((e) => {
            const why = String(e.message).replace(/\.+$/, '');
            throw new Error(`${why[0].toUpperCase()}${why.slice(1)}. Nothing was rented or charged.`);
          });
        }
      } else if (system !== 'terminal') this.renterRole.setOs(r.rental_id, system, ed);
    } catch (error) {
      if (pv && r?.rental_id) {
        pv.cut('invalid booking');
        await this.endRental({ rentalId: r.rental_id });
      } else if (backend === HCS_GPU && r?.rental_id) {
        await this.endRental({ rentalId: r.rental_id }).catch((e) => {
          this.log(`end a PC without its graphics card: ${e.message}`);
          // (no answer from the hub: the PC's session ends it as soon as there is one, ensureCard)
          if (card) this.renterRole.setOs(r.rental_id, system, ed, null, { failed: true });
        });
      }
      throw error;
    } finally {
      if (--this.creatingPCs === 0) this.syncNow();
    }
    if (pv) {
      try {
        await pv.start();
      } catch (error) {
        await this.endRental({ rentalId: r.rental_id });
        throw error;
      }
      this.toast('success', 'Your free, offline GPU preview is ready.');
    } else if (r.state === 'requested') this.toast('info', 'Asked the host. They have 10 minutes to say yes.');
    else if (desktop) this.toast('success', `Your ${ubuntuName} PC is starting. It can take a few minutes the first time.`);
    else this.toast('success', 'Your mini-PC is starting. It will be ready in a minute or two.');
    return { rentalId: r.rental_id, state: r.state };
  }

  // The graphics card in the PC of someone who is not a friend is its own rental, for that PC only (hub v17 card_pc). The
  // renter pays for the time both apps saw it work, and it ends with the PC.
  async bookCard(pcId, { offer, prices, name }, limited = false) {
    const r = await this.hub.rpc('create_rental', {
      p_offer: offer, p_renter_device: this.identity.deviceId, p_spec: { in_pc: true, ...(name ? { expected_gpu_name: name } : {}) },
      p_backup: false, p_pay_with: 'platform', p_expected_prices: prices,
      ...(limited ? { p_budget_pc: pcId } : { p_stop_with_pc: pcId }),
    }).catch((e) => {
      // (the hub's words for any host that is full: here someone else has the card)
      throw /enough free space/.test(e.message) ? new Error(GPU_PC_BUSY) : e;
    });
    if (r.card_pc === pcId) return r;
    await this.hub.rpc('end_rental', { p_rental: r.rental_id }).catch((e) => this.log(`end a graphics card: ${e.message}`));
    throw new Error(graphicsUnavailable(HCS_GPU));
  }

  async quoteStorage({ gb, offerId, copies, use } = {}) {
    this.requireUser();
    this.requireRentShare();
    this.requireCheckout(15);
    const most = storageUse(use, this.extraSpace) === 'os' ? 1 : 2; // (more space is one disk, on the rented PC's own host)
    if (copies != null && (!Array.isArray(copies) || !copies.length || copies.length > most || copies.some((c) => !c?.offerId))) {
      throw new Error('Review the storage copies and their prices before renting.');
    }
    const list = await this.marketList({ kind: 'storage', need: { gb: gb ?? 1 }, limit: 50 });
    if (!list.length) throw new Error('No one is sharing that much storage right now. Try fewer GB.');
    const first = offerId ? list.find((o) => o.offerId === offerId) : list[0];
    if (!first) throw new Error('That storage is not available. Pick another host or fewer GB.');
    const size = this.needToDb('storage', { gb: gb ?? Math.min(10, first.cap.gb) }).gb;
    // A free choice must not silently add a paid copy. A friend share stays on that friend's machine.
    const fits = list.filter((o) => o.cap.gb >= size && o.offerId !== first.offerId
      && !first.friendOnly && !o.friendOnly && (!first.free || o.free));
    // Never replace a quoted copy, even if the market's ranking or the number of hosts has changed.
    const picks = copies ? copies.map((c) => list.find((o) => o.offerId === c.offerId)) : [first, ...fits.slice(0, most - 1)];
    if (!picks.length || picks.length > 2 || picks.some((o) => !o || o.cap.gb < size)
      || (picks.length > 1 && picks.some((o) => o.friendOnly))
      || (offerId && picks[0] !== first) || new Set(picks).size !== picks.length) {
      throw new Error('A storage host is no longer available. Review storage again.');
    }
    const quoted = picks.map((o) => ({
      offerId: o.offerId, host: o.hostName || o.host, gb: size, cost: size * toMicro(o.prices.storageGb) / MICRO,
      ...(o.friendOnly ? { friendOnly: true } : {}),
    }));
    if (copies?.some((c, i) => c.friendOnly && !quoted[i].friendOnly)) {
      throw new Error('This offer is no longer private. Review storage again.');
    }
    if (copies && quoted.some((c, i) => c.cost !== copies[i].cost || c.gb !== copies[i].gb)) {
      throw new Error('The storage price changed. Review storage again.');
    }
    return { gb: size, copies: quoted, total: quoted.reduce((s, c) => s + toMicro(c.cost), 0) / MICRO,
      ...(picks[0].friendOnly ? { friendOnly: true } : {}) };
  }

  async rentStorage({ copies, payWith, agreeRules, waitingId, use } = {}, pcId = null, keepFiles = true) {
    this.requireUser();
    this.requireRentShare();
    const space = storageUse(use, this.extraSpace) === 'os';
    if (space && !pcId) throw new Error('Put a PC in your cart first. More space goes into a new PC.');
    if (payWithOf(payWith) !== 'platform') throw new Error('Storage is paid with credits only.');
    const rules = legal.checkRules(agreeRules);
    this.requireCheckout(15);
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
        ...(pcId && Number(this.hubInfo?.hub) >= 16 ? { p_keep_files: keepFiles } : {}),
        p_copies: copies.map((c) => ({ offer_id: c.offerId, gb: c.gb, cost_micro: toMicro(c.cost),
          ...(c.friendOnly ? { expected_friend_only: true } : {}) })),
      });
      if (waiting) this.cart.replaceWaiting(waiting, rentalIds);
    } finally {
      if (waiting) this.cart.confirming.delete(waitingId);
    }
    this.toast('success', space ? `Extra space rented: ${copies[0].gb} GB. Renews every 30 days.`
      : `Storage rented: ${rentalIds.length} ${rentalIds.length === 1 ? 'copy' : 'copies'}. Renews every 30 days.`);
    this.syncNow();
    return { rentalIds };
  }

  async rentGpu({ offerId, payWith, expectedPrices, expectedGpuName, expectedFriendOnly, graphics, graphicsRentalId,
    autoReplace = true } = {}, pcId = null, limited = false) {
    this.requireUser();
    this.requireRentShare();
    requireRemoteJobs({ graphics, graphicsRentalId }, !!pcId);
    const pay = payWithOf(payWith);
    if (typeof autoReplace !== 'boolean') throw new Error('Choose whether to replace a GPU when its host leaves.');
    if (limited) this.requireCheckout();
    let offer = offerId;
    if (!offer) {
      const list = await this.hub.rpc('list_offers', { p_kind: 'gpu', p_need: null, p_limit: 20 });
      const ok = list.find((o) => o.prices && this.canReach(o) && (pay !== 'cash_hours' || o.accept_cash_hours));
      if (!ok) throw new Error(pay === 'cash_hours' ? 'No one who takes Bonus hours is sharing a GPU right now.' : 'No one is sharing a GPU right now.');
      offer = ok.offer_id;
    }
    const spec = {};
    if (expectedFriendOnly) spec.expected_friend_only = true;
    if (Number(this.hubInfo?.hub) >= 17) {
      if (autoReplace && pay === 'platform') spec.auto_replace = true;
      if (expectedGpuName) spec.expected_gpu_name = expectedGpuName;
    }
    const r = await this.hub.rpc('create_rental', {
      p_offer: offer, p_renter_device: this.identity.deviceId, p_spec: spec, p_backup: false, p_pay_with: pay,
      ...(limited ? { p_budget_pc: pcId } : pcId && Number(this.hubInfo?.hub) >= 16 ? { p_stop_with_pc: pcId } : {}),
      ...(expectedPrices && Number(this.hubInfo?.hub) >= 15 ? { p_expected_prices: pricesToMicro('gpu', expectedPrices) } : {}),
    });
    if (r.state === 'requested') this.toast('info', 'Asked the host. They have 10 minutes to say yes.');
    this.syncNow();
    return { rentalId: r.rental_id, state: r.state };
  }

  async setRentalTimer({ rentalId, stopAt } = {}) {
    this.requireUser();
    this.requireCheckout();
    if (stopAt !== null && (typeof stopAt !== 'string' || !Number.isFinite(Date.parse(stopAt))
      || new Date(stopAt).toISOString() !== stopAt || Date.parse(stopAt) <= Date.now())) {
      throw new Error('Pick a future stop time.');
    }
    if (this.cart.busy) throw new Error('Wait for your computer to finish assembling.');
    const pc = this.sync?.renting?.find((r) => r.rental_id === rentalId);
    if (!pc?.timer_available || pc.renter_device !== this.identity.deviceId || ENDED.has(pc.state)) {
      throw new Error('Choose a running PC rented here.');
    }
    const saved = await this.hub.rpc('set_rental_timer', {
      p_rental: rentalId, p_device: this.identity.deviceId, p_stop_at: stopAt,
    });
    if (saved?.rental_id !== rentalId || (stopAt === null ? saved.stop_at !== null : Date.parse(saved.stop_at) !== Date.parse(stopAt))) {
      throw new Error('Could not confirm the stop timer. Check My stuff.');
    }
    await this.freshSync();
    return { stopAt };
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
    const pv = this.renterRole?.gpuPv;
    if (pv?.binding && pv.binding.pc === rentalId) pv.cut('lease ended');
    // The PC part of an assembled computer: its other parts stop too (storage stays with "Keep my files").
    try {
      await this.cart.afterEnd(rentalId);
    } finally {
      this.syncNow();
    }
    return {};
  }

  // My host left, and the next PC costs a lot more than I agreed to (state.rented[].ask). Nothing starts or costs
  // anything before this yes. It counts for exactly the price on the screen and only for this move; no = rental.end.
  async acceptPrice({ id, price } = {}) {
    this.requireUser();
    const r = (this.sync?.rented || []).find((x) => x.id === id && x.role === 'renter');
    if (!r) throw new Error('This rental has already ended.');
    if (!r.ask) return {}; // (tapped twice, or answered on another PC)
    const micro = Number(r.ask.after_micro);
    if (typeof price !== 'number' || Math.round(price * MICRO) !== micro) {
      throw new Error('The price is different now. Look at the new price first.');
    }
    await this.hub.rpc('accept_price', { p_rental: id, p_price_micro: micro, p_epoch: r.epoch });
    await this.freshSync().catch(() => this.syncNow()); // it starts there right away
    return {};
  }

  // What the "Rented" page calls my own computer: the system I picked. Only this PC knows it, and nobody else gets it.
  rentedName(id) {
    const r = (this.sync?.renting || []).find((x) => x.rental_id === id);
    if (r?.kind !== 'minipc' || r.renter_device !== this.identity?.deviceId || !this.renterRole) return '';
    const system = this.renterRole.osOf(r);
    const ubuntu = DESKTOPS[system] || OLD_DESKTOPS[system];
    if (ubuntu) return `${ubuntu} ${this.renterRole.editionOf(r) === 'server' ? 'Server' : 'Desktop'}`;
    return system === 'alpine' ? 'Alpine Linux' : '';
  }

  // ------------------------------------------------------------------ wallet, Cash-hours requests

  async setCreditLimits({ warningCredits, action, limitCredits } = {}) {
    this.requireUser();
    this.requireCheckout();
    if (!['keep', 'start', 'remove'].includes(action) || (action !== 'start' && limitCredits != null)) {
      throw new Error('Choose whether to keep, start or remove the Wallet limit.');
    }
    const profile = await this.hub.rpc('set_credit_limits', {
      p_warning_micro: limitMicro(warningCredits, 'warning'), p_action: action,
      p_limit_micro: action === 'start' ? limitMicro(limitCredits, 'Wallet limit') : null,
    });
    if (profile?.id !== this.user?.id || profile?.warning_micro == null) throw new Error('Could not confirm your Wallet settings.');
    this.user = { ...this.user, ...profile };
    this.emitState();
    this.syncNow();
    return {};
  }

  // I am the host: yes or no to a whole-PC or Bonus-hours request.
  async answerRequest({ rentalId, accept } = {}) {
    this.requireUser();
    if (typeof accept !== 'boolean') throw new Error('Choose Yes or No for this request.');
    if (accept) this.requireRentShare(); // (saying no still works in view only)
    const h = (this.sync?.hosting || []).find((x) => x.rental_id === rentalId);
    if (accept && h && (!this.hostRole.shareOn(h.kind, this.hostRole.shareOf(h))
      || (h.kind === 'gpu' && !this.hostRole.gpuAvailable(h)))) {
      throw new Error('That share is turned off now. Turn it on again to say yes.');
    }
    const r = await this.hub.rpc('answer_rental_request', { p_rental: rentalId, p_accept: !!accept });
    if (accept && r.state === 'starting') this.toast('success', h?.pay_with === 'cash_hours'
      ? 'You said yes. It is starting now. You earn Trust Score when it ends well.' : 'You said yes. The mini-PC is starting now.');
    else if (r.reason === 'request_unavailable') this.toast('warn', 'The share or payment is no longer available. Nothing started.');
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

  async sharingEarnings() {
    this.requireUser();
    this.requireCheckout();
    const rows = await this.hub.rpc('sharing_earnings');
    if (!Array.isArray(rows) || rows.length !== 7 || rows.some((r) =>
      !/^\d{4}-\d{2}-\d{2}$/.test(r?.day) || !Number.isSafeInteger(r.earned_micro) || r.earned_micro < 0)) {
      throw new Error('The hub did not return a full week of sharing earnings.');
    }
    return rows.map((r) => ({ day: r.day, credits: r.earned_micro / MICRO }));
  }

  async walletHistory() {
    this.requireUser();
    const [ledger, trust] = await Promise.all([
      this.hub.rpc('list_ledger', { p_limit: 500 }),
      this.hub.rpc('list_trust_events', { p_limit: 30 }).catch(() => []),
    ]);
    return {
      // Hubs from before v4 also list Cash-credit rows (currency 'cash'): those are not shown.
      // 'cash_hours' rows count thousandths of an hour.
      ledger: ledger.filter((l) => !l.currency || l.currency === 'platform' || l.currency === 'cash_hours').map((l) => ({
        amount: Number(l.delta_micro) / (l.currency === 'cash_hours' ? 1000 : MICRO),
        unit: l.currency === 'cash_hours' ? 'cash_hours' : 'credits',
        reason: l.reason, at: l.at,
        rentalId: l.rental_id || null, kind: l.kind || null, name: l.name || null,
        // hub v14: 'held' (counts at holdUntil), 'released', 'taken_back' (cheating), or null
        hold: ['held', 'released', 'taken_back'].includes(l.hold_state) ? l.hold_state : null,
        holdUntil: l.hold_state === 'held' ? l.hold_until || null : null,
      })),
      more: ledger.length >= 500,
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
    // With a graphics card that Ubuntu PCs can use, the same single Yes also sets that up (the helper turns on this Windows part too).
    const gpuService = require('./vm/gpu-service');
    if (gpuService.usable(await gpuService.probe())) {
      const r = await gpuService.install();
      if (!r.ok && !r.virtualization) throw new Error(r.reason === 'cancelled' ? 'Speed boost needs admin permission.' : r.detail);
      if (!r.ok) this.toast('warn', `Ubuntu PCs can't use your graphics card yet: ${r.detail}`);
      const rebootNeeded = !r.ok || r.restart;
      this.toast('success', rebootNeeded ? 'Speed boost is on. Restart your PC to finish.' : 'Speed boost is on.');
      return { ok: true, rebootNeeded };
    }
    if (await gpuService.virtualizationOff()) throw new Error(gpuService.BIOS_OFF);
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
    const hubStatus = this.hubStatus();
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
      warningCredits: this.user.warning_micro == null ? null : this.user.warning_micro / MICRO,
      lowCredits: this.user.warning_micro != null && this.user.credits_micro <= this.user.warning_micro,
      walletLimit: this.user.wallet_limit_micro == null ? null : this.user.wallet_limit_micro / MICRO,
      walletLeft: this.user.wallet_left_micro == null ? null : this.user.wallet_left_micro / MICRO,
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
      heldCredits: (this.user.held_micro ?? 0) / MICRO,
      heldNextAt: this.user.held_next_at || null,
      heldUntil: this.user.held_until || null,
      newAccount: this.user.new_account === true,
      gift: this.user.gift && typeof this.user.gift === 'object'
        ? { given: !!this.user.gift.given, note: this.user.gift.note || null } : null,
      ...roleOf(this.user.mod_permissions), // role: 'owner' | 'mod' | null, rights: what a mod may do
    } : null;
    const usedMini = offer('minipc')?.used || {};
    const live = (h, kind, shareAs) => h.kind === kind && h.role === 'main' && shareOfRental(h, offers) === shareAs
      && !['ended', 'out_of_credit', 'denied', 'requested'].includes(h.state);
    const guests = (kind, shareAs) => (sync.hosting || []).filter((h) => live(h, kind, shareAs)).length;
    // View only (hub v15): a share that is on says it is paused (it takes no new renters).
    const shareStatus = (kind, status) => {
      const cfg = s.sharing?.[kind];
      if (cfg?.enabled && this.rentShareBlocked) return { ...PAUSED_SHARE };
      if (cfg && !cfg.enabled && this.mods?.status(kind)) return this.mods.status(kind);
      if (kind === 'minipc' && cfg?.enabled && !cfg.stoppingAt && (cfg.requireApproval || cfg.dailyWindow)) {
        if (this.hubInfo?.host_controls !== true) return { kind: 'warn', text: HOST_CONTROLS_UNAVAILABLE };
        if (cfg.dailyWindow && offer(kind)?.window_open === false && status?.kind === 'info') {
          return { kind: 'warn', text: 'Outside sharing hours. Existing rentals continue, but no one new can rent this PC.' };
        }
      }
      return status || null;
    };
    const shareSettings = (kind) => {
      const cfg = s.sharing[kind];
      const primary = offers.find((o) => o.kind === kind && !o.gpu_unit && (o.share_as || 'pc') === 'pc');
      return cfg.shareMode === 'friend' ? { ...cfg, friendName: primary?.friend_name || null } : cfg;
    };
    const sharing = s.sharing ? {
      freeSharing: this.hubInfo?.free_sharing === true,
      hostControls: this.hubInfo?.host_controls === true,
      priceLimits: sharePriceLimits(this.machine, this.user),
      minipc: {
        ...shareSettings('minipc'),
        used: { cores: Number(usedMini.cores || 0), ramGb: Number(usedMini.ram_gb || 0), diskGb: Number(usedMini.disk_gb || 0) },
        guests: guests('minipc', 'pc'),
        status: shareStatus('minipc', hostSummary.minipc?.status),
        // the light Ubuntu 26.04 desktop: state idle | building | ready | error (made once, in the background)
        desktop: this.hostRole ? { ...this.hostRole.desktops.ubuntu2604 } : null,
        // every Ubuntu this PC makes: { ubuntu2604: 26.04, ubuntu2610: 26.10, ... }, each { state, progress, label, ... }
        desktops: this.hostRole ? Object.fromEntries(Object.entries(this.hostRole.desktops).map(([k, v]) => [k, { ...v }])) : null,
      },
      storage: { ...shareSettings('storage'), usedGb: hostSummary.storage?.usedGb || 0, status: shareStatus('storage', hostSummary.storage?.status) },
      gpu: {
        ...shareSettings('gpu'), busy: !!hostSummary.gpu?.busy, status: shareStatus('gpu', hostSummary.gpu?.status),
        ...(adapterPreview(this) ? { extraAdapters: this.hostRole.sharedAdapters() } : {}),
        ...(blenderPreview(this) ? { blenderPreview: this.hostRole?.blenderState() } : {}),
      },
      max: this.shareMax(),
      earnedToday: (this.user?.earned_today_micro ?? 0) / MICRO,
      earnedTotal: (this.user?.earned_micro ?? 0) / MICRO,
    } : null;
    return {
      ready: this.ready,
      multiGpu: localGpuPreview(this, 'multiGpu'),
      extraSpace: this.extraSpace,
      gpuFarm: farmPreview(this),
      app: { version: APP_VERSION, hotfix: this.hotfix ? this.hotfix.current() : null },
      hub: {
        mode: this.hub?.mode || 'local', connected: !!this.hub?.ready, status: hubStatus,
        usersOnline: user && hubStatus === 'ok' && !this.blocked && !this.outOfSupport && this.onlineUntil > Date.now()
          ? this.usersOnline : null,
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
      ...(this.gpuPvDesktop ? { gpuPvDesktop: this.gpuPvDesktop.state } : {}),
      accounts: this.accountsState(),
      privacy: { privateMode: !!s.privateMode, tor: this.torStatus },
      machine: this.machine || null,
      sharing,
      // rented Ubuntu PCs can get this PC's graphics card (engine/roles/gpu-pcs.js)
      gpuPc: {
        ...(this.hostRole?.gpuPcs?.state() || { state: 'off', percent: null, reason: null, cards: [] }),
        who: this.hostRole?.gpuPcWho?.() || null, canAll: this.cardForAllOk(), safe: this.hostRole?.gpuPcs?.safe || null,
      },
      discordInvite: discordInvite(sync.discord_invite || this.hubInfo?.discord_invite), // (null hides the button)
      rentals: [
        ...(this.renterRole ? this.renterRole.rentalsState(sync.renting || []) : []),
        ...(this.user ? this.cart.waitingRentals() : []), // storage waiting for a storage host ("Keep my files")
      ],
      hosting: this.hostRole ? this.hostRole.hostingState(sync.hosting || []) : [],
      rented: rentedState(this.user ? sync.rented : [], this.avatar, (id) => this.rentedName(id)),
      storage: this.renterRole ? this.renterRole.storageState() : { files: [], usedGb: 0, quotaGb: 0 },
      cart: this.cart.state(),
      settings: {
        osStorageFolder: this.profile.diskDir !== this.profile.dir ? this.profile.diskDir : null,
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
      case 'account.delete': return this.deleteAccount();
      case 'sharing.update': return this.updateSharing(p);
      case 'sharing.stopWithNotice': return this.stopWithNotice(p);
      case 'sharing.chooseFolder': return this.chooseStorageFolder();
      case 'market.list': return this.marketList(p);
      case 'rent.minipc': return this.rentMiniPC(p);
      case 'rent.quoteStorage': return this.quoteStorage(p);
      case 'rent.storage': return this.rentStorage(p);
      case 'rent.gpu': return this.rentGpu(p);
      case 'cart.space': return this.cart.space();
      case 'cart.add': return this.cart.add(p);
      case 'cart.update': return this.cart.update(p);
      case 'cart.remove': return this.cart.remove(p);
      case 'cart.clear': return this.cart.clear();
      case 'cart.assemble': return this.cart.assemble(p);
      case 'rental.end': return this.endRental(p);
      case 'rental.setTimer': return this.setRentalTimer(p);
      case 'rental.answer': return this.answerRequest(p);
      case 'rental.acceptPrice': return this.acceptPrice(p);
      case 'rental.bootConsole': this.requireUser(); return this.renterRole.bootConsole(p.rentalId);
      case 'rental.useAlpine': this.requireUser(); return this.renterRole.useAlpine(p.rentalId);
      case 'rental.login': this.requireUser(); return this.renterRole.login(p.rentalId);
      case 'rental.ping': this.requireUser(); return r.ping(p);
      case 'rental.internet': this.requireUser(); return this.renterRole.setInternet(p.rentalId, p.on !== false);
      case 'desktop.open': this.requireUser(); return this.renterRole.openDesktop(p);
      case 'gpuPv.share':
      case 'gpuPv.rent':
      case 'gpuPv.open':
      case 'gpuPv.stop':
        if (!this.gpuPvDesktop) throw new Error(GPU_PV_UNAVAILABLE);
        if (method === 'gpuPv.share') return this.gpuPvDesktop.share(p);
        if (method === 'gpuPv.rent') return this.gpuPvDesktop.rent(p);
        if (method === 'gpuPv.open') return this.gpuPvDesktop.open(p);
        return this.gpuPvDesktop.stop(p);
      case 'gpuPc.setup': this.requireUser(); return this.hostRole.gpuPcs.setup();
      case 'gpuPc.build': this.requireUser(); return this.hostRole.gpuPcs.build();
      case 'desktop.audio': this.requireUser(); return r.desktopAudio(p);
      case 'desktop.files': this.requireUser(); return r.desktopFiles(p);
      case 'desktop.close': return this.renterRole.closeDesktop(p);
      case 'wallet.history': return this.walletHistory();
      case 'wallet.earnings': return this.sharingEarnings();
      case 'wallet.setLimits': return this.setCreditLimits(p);
      case 'mods.find': this.requireUser(); return this.mods.find(p);
      case 'mods.act': this.requireUser(); return this.mods.act(p);
      case 'mods.setRights': this.requireUser(); return this.mods.setRights(p);
      case 'mods.overview': this.requireUser(); return this.mods.overview();
      case 'terminal.open': return r.openTerminal(p.rentalId);
      case 'terminal.write': return r.writeTerminal(p.termId, p.data);
      case 'terminal.resize': return r.resizeTerminal(p.termId, p.cols, p.rows);
      case 'terminal.close': return r.closeTerminal(p.termId);
      case 'files.upload': return r.uploadFiles(p.paths);
      case 'files.download': return r.downloadFile(p.fileId);
      case 'files.delete': return r.deleteFile(p.fileId);
      case 'files.deleteMany': return r.deleteFiles(p.fileIds);
      case 'files.clearFailed': return r.clearFailedFiles();
      case 'gpu.runDemo': this.requireUser(); return r.runGpuDemo(p.demo, p);
      case 'gpu.listAdapters': this.requireUser(); return this.hostRole.listAdapters();
      case 'gpu.shareAdapter': this.requireUser(); return this.hostRole.shareAdapter(p);
      case 'gpu.shareBlender': this.requireUser(); return this.hostRole.shareBlender(p.backend);
      case 'gpu.renderBlender': this.requireUser(); return r.renderBlender(p);
      case 'gpu.renderFrames': this.requireUser(); return r.renderFrames(p);
      case 'gpu.cancelBlender': this.requireUser(); return r.cancelBlender(p);
      case 'settings.update': return this.updateSettings(p);
      case 'settings.checkGpuPv': return this.bridge.checkGpuPv();
      case 'settings.enableGpuPv':
        if (p.confirmed !== true || Object.keys(p).length !== 1) throw new Error('Confirm GPU-PV setup in the FastCompute window.');
        return this.bridge.enableGpuPv();
      case 'settings.enableSpeedBoost': return this.enableSpeedBoost();
      default:
        throw new Error(`unknown method ${method}`);
    }
  }
}

module.exports = { Engine, pricesToMicro, pricesFromMicro, specFromDb, rentedState };
