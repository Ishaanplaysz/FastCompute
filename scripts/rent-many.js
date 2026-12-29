'use strict';
process.env.FASTCOMPUTE_PREPARE_IMAGES = '0'; // tests never start the background system downloads
process.env.FASTCOMPUTE_NO_BROWSER = '1';
// Many rental scenarios ("100s of tests on renting") against the local test hub (PGlite running the real
// supabase/setup.sql), with engines that host pretend mini-PCs over TCP like scripts/e2e-local.js. Every scenario uses
// new accounts and PCs; a batch of scenarios shares one hub (the PCs of earlier scenarios are taken offline first).
// After each scenario: credits add up per rental (renter paid = host + backup host + platform fee), no balance is
// negative, ledgers match balances, every rental ended in a proper state, used capacity is back to zero, the hosts
// deleted the mini-PCs, and no sockets, folders or processes were left. A seed replays exactly the same scenarios.
//   node scripts/dev.mjs node scripts/rent-many.js [--seed N] [--only 3,7,10-12] [--group notice,vanish] [--scale 1]
//        [--out DIR] [--batch 40] [--reruns 2] [--keep] [--verbose]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
const SEED = Number(arg('seed', String(1 + crypto.randomInt(999999999)))) >>> 0;
const SCALE = Number(arg('scale', '1')) || 1;
const BATCH = Math.max(1, Number(arg('batch', '40')) || 40);
const RERUNS = Math.max(0, Number(arg('reruns', '2')));
const KEEP = flag('keep');
const VERBOSE = flag('verbose');
const SCENARIO_MS = 300000;
const REPO = path.join(__dirname, '..');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const RUN_TAG = `rm${(SEED % 46656).toString(36)}${crypto.randomBytes(2).toString('hex')}`; // names in this run's hub
const OUT = path.resolve(arg('out', path.join(process.env.LOCALAPPDATA || os.homedir(), 'FastCompute', 'test', `rent-many-${STAMP}`)));
const LOGS = path.join(OUT, 'logs');
const WORK = path.join(OUT, `work-${STAMP}-${process.pid}`); // engine profiles (deleted after each scenario)
// Nothing of the real FastCompute (its images, programs, profiles) is read or written by the pretend PCs, and temp
// files go to this run's own folder (other people's programs use the PC's temp folder at the same time).
process.env.FASTCOMPUTE_IMAGES = path.join(WORK, 'images');
process.env.FASTCOMPUTE_VENDOR = path.join(WORK, 'vendor');
const TMP = path.join(WORK, 'tmp');
process.env.TEMP = TMP;
process.env.TMP = TMP;

// Made-up PCs, so sharing limits are the same on every machine (no PowerShell or QEMU probing), and a made-up PC code
// for each profile (like engine/machine.js gives one per profile with the local hub). Must be in place before the engine
// is loaded.
const MACHINES = {
  small: { cpuModel: 'Test CPU S', cores: 4, ramGb: 8, gpuName: 'Test GPU', gpuSupported: true, accel: 'tcg', diskFreeGb: 80 },
  medium: { cpuModel: 'Test CPU M', cores: 16, ramGb: 32, gpuName: 'Test GPU', gpuSupported: true, accel: 'tcg', diskFreeGb: 300 },
  large: { cpuModel: 'Test CPU L', cores: 32, ramGb: 64, gpuName: 'Test GPU', gpuSupported: true, accel: 'tcg', diskFreeGb: 1000 },
};
const MACHINE_OF = new Map(); // profile name -> made-up PC
const machinePath = require.resolve('../engine/machine');
require.cache[machinePath] = { id: machinePath, filename: machinePath, loaded: true, exports: {
  detectMachine: async ({ dataDir }) => ({ ...(MACHINE_OF.get(path.basename(dataDir)) || MACHINES.medium) }),
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`rent-many:${RUN_TAG}:${extra}`).digest('hex'),
} };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const legal = require('../engine/legal');

// One run tests one version of the code, even when people change it meanwhile: the engine modules it loads later are
// loaded now, and every hub of this run gets the supabase/setup.sql read now (hub-local/db.js reads it for each hub).
for (const m of ['gpu/client', 'gpu/host-gpu', 'storage/client', 'storage/host-store', 'vm/gpu-api', 'vm/netproxy', 'vm/paths',
  'vm/ubuntu-image', 'support', 'licenses']) require(`../engine/${m}`);
const SETUP_PATH = path.join(REPO, 'supabase', 'setup.sql');
const SETUP_SNAPSHOT = fs.readFileSync(SETUP_PATH);
const SETUP_SHA = crypto.createHash('sha256').update(SETUP_SNAPSHOT).digest('hex').slice(0, 12);
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function readFileSync(file, ...rest) {
  if (typeof file === 'string' && path.resolve(file) === SETUP_PATH) {
    const enc = typeof rest[0] === 'string' ? rest[0] : rest[0]?.encoding;
    return enc ? SETUP_SNAPSHOT.toString(enc) : Buffer.from(SETUP_SNAPSHOT);
  }
  return realReadFileSync.call(this, file, ...rest);
};

// The pretend mini-PC makes a new SSH host key and a blank disk every time it starts. A real one keeps both on its disk
// (the host's vms\<id> folder), so after the host's app restarts the renter still trusts it and its private disk unlocks.
// Here each pretend mini-PC keeps them per host folder until the host deletes it (the rental is over).
const fakeModule = require('../engine/roles/fake-minipc');
const { Server: SshServer } = require('ssh2');
const { newSshKey } = require('../engine/identity');
const { BACKUP_EXTRA } = require('../engine/util');
const BACKUP_PAY = 0.125; // must match the hub (_backup_pay)
const FAKE_DISKS = new Map(); // the host's mini-PC folder -> { hostKey, passHash }
class KeptFakeMiniPC extends fakeModule.FakeMiniPC {
  constructor(opts) {
    super(opts);
    this.diskKey = String(opts.dir || opts.id);
    const disk = FAKE_DISKS.get(this.diskKey);
    if (disk?.passHash && !opts.restoreDataDisk) this.passHash = disk.passHash;
  }

  async start() {
    this.setState('booting');
    if (!FAKE_DISKS.has(this.diskKey)) FAKE_DISKS.set(this.diskKey, { hostKey: newSshKey('fake-minipc').private, passHash: null });
    this.server = new SshServer({ hostKeys: [FAKE_DISKS.get(this.diskKey).hostKey] }, (client) => this.onClient(client));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.sshPort = this.server.address().port;
    this.setState('running');
  }

  async stop() {
    const disk = FAKE_DISKS.get(this.diskKey);
    if (disk && this.passHash) disk.passHash = this.passHash;
    return super.stop();
  }

  async destroy() {
    await super.destroy();
    FAKE_DISKS.delete(this.diskKey);
  }
}
fakeModule.FakeMiniPC = KeptFakeMiniPC;

const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = legal.load();
const AGREE = { version: TERMS, ageGroup: 'adult' };
const FINAL = new Set(['ended', 'out_of_credit', 'denied']);
const OSES = ['terminal', 'alpine', 'ubuntu2604', 'ubuntu2610'];
const isDesk = (o) => /^ubuntu/.test(String(o));
const UBUNTU_NOT_READY = /can not get Ubuntu ready/;
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const GPU_JOB_MS = 400;
const GPU_JOB_S = 0.3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (id) => String(id || '').slice(0, 8);

// ------------------------------------------------------------------ seeded randomness

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rint = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const pick = (r, list) => list[Math.floor(r() * list.length)];
const shuffle = (r, list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const subSeed = (group, k) => (SEED ^ parseInt(crypto.createHash('sha256').update(`${group}:${k}`).digest('hex').slice(0, 8), 16)) >>> 0;

// ------------------------------------------------------------------ the hub and its database

let HUB = null;
let hubUses = 0;
let hubInfo = null;
const db = () => HUB.db;
const q = (sql, params) => HUB.db.query(sql, params);
const uuids = (list) => `{${list.join(',')}}`;

async function ensureHub() {
  if (HUB && hubUses < BATCH) {
    hubUses += 1;
    return;
  }
  if (HUB) await HUB.close().catch(() => {});
  const t = Date.now();
  HUB = await startHub({ port: 0, dataDir: null });
  hubUses = 1;
  const setupSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, 'supabase', 'setup.sql'))).digest('hex').slice(0, 12);
  const fee = Number((await q('select public._fee() as fee')).rows[0].fee);
  hubInfo = { url: HUB.url, setupSha, fee, startedAt: new Date().toISOString(), secs: (Date.now() - t) / 1000 };
  console.log(`  [hub] new local hub ${HUB.url} in ${hubInfo.secs.toFixed(1)} s (setup.sql ${setupSha}, platform fee ${fee})`);
}

// Only this scenario's PCs are online: earlier scenarios' PCs look offline and their shares are off (their apps were
// closed already), so the market and the backup-host picker only see this scenario.
async function isolate() {
  await q("update devices set last_seen = now() - interval '1 hour' where last_seen > now() - interval '1 hour'");
  await q('update offers set active = false where active');
}

async function rentalRow(id) {
  return (await q('select * from rentals where id = $1', [id])).rows[0] || null;
}

async function offerRow(dev, kind = 'minipc') {
  return (await q("select * from offers where device_id = $1 and kind = $2 and share_as = 'pc'", [dev, kind])).rows[0] || null;
}

async function ownerOf(dev) {
  return (await q('select owner from devices where id = $1', [dev])).rows[0]?.owner || null;
}

async function profileOf(uid) {
  return (await q('select * from profiles where id = $1', [uid])).rows[0];
}

async function trustOf(uid) {
  return (await q('select reason, delta from trust_events where user_id = $1 order by id', [uid])).rows.map((t) => `${t.reason}:${t.delta}`);
}

const zeroUsed = (used) => Object.values(used || {}).every((v) => Number(v) === 0);

// ------------------------------------------------------------------ one scenario's world

class Ctx {
  constructor(sc, attempt) {
    this.sc = sc;
    this.attempt = attempt;
    this.tag = `${RUN_TAG}-${sc.id}${attempt > 1 ? `r${attempt}` : ''}`;
    this.root = path.join(WORK, this.tag);
    this.ents = [];
    this.lines = [];
    this.toasts = [];
    this.failures = [];
    this.expect = new Map(); // rental id -> allowed final 'state:reason'
    this.cashGiven = new Map(); // user id -> Bonus hours (milli) the test gave
    this.facts = {};
    this.aborted = false;
    this.t0 = Date.now();
  }

  log(line) {
    this.lines.push(`[${((Date.now() - this.t0) / 1000).toFixed(1)}s] ${line}`);
    if (VERBOSE) console.log(`    ${line}`);
  }

  check(ok, msg) {
    if (!ok) {
      this.failures.push(msg);
      this.log(`CHECK FAILED: ${msg}`);
    }
    return !!ok;
  }

  live() {
    return this.ents.filter((x) => !x.stopped);
  }

  byDevice(dev) {
    return this.ents.find((x) => !x.stopped && x.e.identity?.deviceId === dev) || null;
  }
}

async function waitFor(ctx, fn, ms, what) {
  const until = Date.now() + ms;
  const label = () => (typeof what === 'function' ? what() : what);
  for (;;) {
    if (ctx.aborted) throw new Error(`stopped while waiting for ${label()}`);
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out after ${ms / 1000} s waiting for ${label()}`);
    await sleep(150);
  }
}

async function rejects(ctx, promise, pattern, what) {
  try {
    await promise;
  } catch (e) {
    ctx.check(pattern.test(e.message), `${what}: refused with an unexpected message: "${e.message}" (expected ${pattern})`);
    ctx.log(`  ${what}: refused: ${e.message}`);
    return e;
  }
  ctx.check(false, `${what}: should have been refused (${pattern}) but worked`);
  return null;
}

function newEngine(ctx, ent) {
  const bridge = {
    ...createStandaloneBridge({}),
    openExternal: async () => {},
    openMail: async () => {},
    openPath: async () => {},
    showItem: async () => {},
    installUpdate: async () => {},
    restartForHotfix: async () => {},
    gpuInfo: async () => ({ supported: true, name: 'Test GPU' }), // pretend GPU (the real one needs the app window)
    // (the host bills at most the time the job really took, so the pretend job takes a while)
    gpuRun: async (job) => {
      await sleep(GPU_JOB_MS);
      return { text: `pretend ${job.demo} done`, gpuSeconds: GPU_JOB_S, ...(job.demo === 'fractal' ? { image: PNG_1PX } : {}) };
    },
  };
  const e = new Engine({
    profileName: ent.profile,
    config: { root: ctx.root, hub: { mode: 'local', url: HUB.url }, transport: 'tcp', fakeVm: true, updates: false, hotfix: false },
    bridge,
    log: (l) => ctx.log(`${ent.role}: ${l}`),
  });
  e.on('toast', (t) => {
    ctx.toasts.push({ role: ent.role, kind: t.kind, text: t.text });
    ctx.log(`${ent.role} toast ${t.kind}: ${t.text}`);
  });
  return e;
}

async function mkEngine(ctx, role, machine = MACHINES.medium) {
  const ent = { role, profile: `${ctx.tag}-${role}`, e: null, stopped: false, uid: null, dev: null, offer: null };
  MACHINE_OF.set(ent.profile, machine);
  ent.e = newEngine(ctx, ent);
  ctx.ents.push(ent);
  await ent.e.start();
  return ent;
}

async function signIn(ctx, ent, { old = true, name = ent.profile } = {}) {
  await ent.e.signInDev(name, AGREE);
  ent.uid = ent.e.user.id;
  ent.dev = ent.e.identity.deviceId;
  // An account used on 7 days counts its earnings at once; a new one has them on hold for 24 hours (hub v14).
  if (old) await q('update profiles set use_days = 7 where id = $1', [ent.uid]);
  return ent;
}

async function stopEngine(ent) {
  if (ent.stopped) return;
  ent.stopped = true;
  await ent.e.stop().catch(() => {});
}

// Closes the app and opens it again on the same profile (it signs in by itself with the kept sign-in).
async function restartEngine(ctx, ent) {
  await stopEngine(ent);
  ent.e = newEngine(ctx, ent);
  ent.stopped = false;
  await ent.e.start();
  await waitFor(ctx, () => ent.e.user && ent.e.identity?.deviceId, 30000, `${ent.role} to sign in again after the restart`);
  ent.uid = ent.e.user.id;
  ent.dev = ent.e.identity.deviceId;
  ctx.log(`${ent.role} restarted and signed in again`);
  return ent;
}

// ------------------------------------------------------------------ building blocks

function shareOf(r, machine, { slots, minRamPerSlot = 1 } = {}) {
  const maxC = machine.cores - 1;
  const maxR = machine.ramGb - 4;
  const maxD = Math.min(250, machine.diskFreeGb - 10);
  const s = {
    cores: rint(r, 1, maxC),
    ramGb: rint(r, 1, maxR),
    diskGb: rint(r, 2, maxD),
    slots: 1,
  };
  const most = Math.min(4, s.cores, Math.floor(s.ramGb / minRamPerSlot), s.diskGb);
  if (most < 1) s.ramGb = Math.min(maxR, minRamPerSlot);
  s.slots = slots ?? rint(r, 1, Math.max(1, Math.min(4, s.cores, Math.floor(s.ramGb / minRamPerSlot), s.diskGb)));
  return s;
}

const slotCap = (s) => ({
  cores: Math.max(1, Math.floor(s.cores / s.slots)),
  ramGb: Math.max(1, Math.floor(s.ramGb / s.slots)),
  diskGb: Math.max(1, Math.floor(s.diskGb / s.slots)),
});

function specIn(r, cap, { minRam = 1, whole = false } = {}) {
  if (whole) return { ...cap };
  return { cores: rint(r, 1, cap.cores), ramGb: rint(r, Math.min(minRam, cap.ramGb), cap.ramGb), diskGb: rint(r, 1, cap.diskGb) };
}

const PRICES = [
  { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.2, netGb: 0.5 }, // the defaults
  { cpuCoreHour: 0.1, ramGbHour: 0.05, diskGbDay: 0.01, netGb: 0 }, // cheap
  { cpuCoreHour: 5, ramGbHour: 2, diskGbDay: 1, netGb: 0 }, // dear
  { cpuCoreHour: 0, ramGbHour: 0, diskGbDay: 0, netGb: 0 }, // free public PC
  { cpuCoreHour: 0.37, ramGbHour: 0.13, diskGbDay: 0.07, netGb: 0 }, // odd numbers (rounding)
];
const freePc = (prices) => prices.cpuCoreHour === 0 && prices.ramGbHour === 0 && prices.diskGbDay === 0;

async function shareMiniPc(ctx, ent, s) {
  await ent.e.call('sharing.update', {
    kind: 'minipc', enabled: true, agreeHost: HOST, cores: s.cores, ramGb: s.ramGb, diskGb: s.diskGb, slots: s.slots,
    prices: s.prices || PRICES[0], acceptCashHours: !!s.acceptCashHours,
  });
  await waitFor(ctx, () => ent.e.hostRole.ready('minipc'), 30000, `${ent.role} ready to host`);
  const o = await waitFor(ctx, async () => {
    const row = await offerRow(ent.dev);
    return row?.active && row;
  }, 15000, `${ent.role}'s share at the hub`);
  ctx.check(Number(o.cap.cores) === s.cores && Number(o.cap.ram_gb) === s.ramGb && Number(o.cap.disk_gb) === s.diskGb
    && Number(o.slots || 1) === (s.slots || 1),
  `${ent.role}'s share at the hub is ${JSON.stringify(o.cap)} x${o.slots}, the app was asked ${s.cores}/${s.ramGb}/${s.diskGb} x${s.slots}`);
  ctx.check(zeroUsed(o.used), `${ent.role}'s new share starts with used ${JSON.stringify(o.used)}`);
  ent.offer = o;
  ent.share = s;
  return o;
}

async function mkHost(ctx, role, share, { old = true, machine = MACHINES.medium } = {}) {
  const ent = await mkEngine(ctx, role, machine);
  await signIn(ctx, ent, { old });
  if (share) await shareMiniPc(ctx, ent, share);
  return ent;
}

// A backup host that fits whatever the renter takes from a host on the same kind of PC.
async function mkStandby(ctx, role, machine, { old = true, acceptCashHours = false, prices = PRICES[0] } = {}) {
  return mkHost(ctx, role, {
    cores: machine.cores - 1, ramGb: machine.ramGb - 4, diskGb: Math.min(250, machine.diskFreeGb - 10), slots: 1,
    prices, acceptCashHours,
  }, { old, machine });
}

async function mkRenter(ctx, role) {
  const ent = await mkEngine(ctx, role, MACHINES.small);
  return signIn(ctx, ent, { old: true });
}

async function giveHours(ctx, ent, milli) {
  await q('update profiles set cash_hours_milli = cash_hours_milli + $2 where id = $1', [ent.uid, milli]);
  ctx.cashGiven.set(ent.uid, (ctx.cashGiven.get(ent.uid) || 0) + milli);
  await ent.e.freshSync();
}

async function desktopReady(ctx, renter, host, os) {
  if (!isDesk(os)) return;
  await waitFor(ctx, async () => {
    poke(host);
    const list = await renter.e.call('market.list', { kind: 'minipc', limit: 50 });
    const o = list.find((x) => x.offerId === host.offer.id);
    return o?.desktops?.[os]?.state === 'ready';
  }, 20000, `${os} to be ready on ${host.role}'s PC`);
}

async function rent(ctx, ent, host, spec, { os = 'terminal', backup = false, payWith } = {}) {
  const res = await ent.e.call('rent.minipc', {
    agreeRules: RULES, offerId: host.offer.id, cores: spec.cores, ramGb: spec.ramGb, diskGb: spec.diskGb, os, backup, payWith,
  });
  ctx.log(`${ent.role} rented ${short(res.rentalId)} from ${host.role}: ${spec.cores} cores, ${spec.ramGb} GB, ${spec.diskGb} GB, `
    + `${os}, backup ${backup}, ${payWith || 'credits'} -> ${res.state}`);
  ctx.check(res.state === (payWith === 'cash_hours' ? 'requested' : 'starting'), `rent.minipc said ${res.state}`);
  return res.rentalId;
}

function uiRental(ent, id) {
  return ent.e.state().rentals.find((x) => x.id === id) || null;
}

// Asks an app to sync soon, at most once a second: engine.syncNow() waits 200 ms for more calls, so calling it in a
// tight loop would keep the sync from ever starting.
function poke(ent) {
  const now = Date.now();
  if (now - (ent.poked || 0) < 1000) return;
  ent.poked = now;
  ent.e.syncNow();
}

async function waitActive(ctx, ent, id, { ms = 90000, notHost = null } = {}) {
  let last = '';
  const found = await waitFor(ctx, () => {
    poke(ent);
    const r = uiRental(ent, id);
    const now = r ? `${r.state} at ${r.host}: ${r.message}` : 'not visible yet';
    if (now !== last) {
      ctx.log(`  ${ent.role} sees ${short(id)}: ${now}`);
      last = now;
    }
    return r && r.state === 'active' && (!notHost || r.host !== notHost) && r;
  }, ms, () => `${short(id)} to be ready for ${ent.role}${notHost ? ` on a new host (was ${notHost})` : ''} (last seen: ${last})`);
  // Hub v15: the renter's app tells the hub the mini-PC is ready (rental_ready) right after it shows "Ready"; billing
  // starts from then.
  const row = await rentalRow(id);
  if (row?.kind === 'minipc' && 'ready_at' in row && !FINAL.has(row.state)) {
    const ok = await waitFor(ctx, async () => (await rentalRow(id))?.ready_at, 15000, 'ready_at').catch(() => false);
    ctx.check(!!ok, `the renter's app shows ${short(id)} ready but never told the hub (rental_ready): it would stay free`);
  }
  return found;
}

async function terminalEcho(ctx, ent, id) {
  const a = rint(Math.random, 10, 99);
  const b = rint(Math.random, 10, 99);
  let out = '';
  let termId = null;
  const on = (d) => {
    if (!termId || d.termId === termId) out += d.data;
  };
  ent.e.on('terminal.data', on);
  try {
    ({ termId } = await ent.e.call('terminal.open', { rentalId: id }));
    await sleep(150);
    await ent.e.call('terminal.write', { termId, data: `echo rm-$((${a}+${b}))\r` });
    await waitFor(ctx, () => out.includes(`rm-${a + b}`), 15000, `the terminal echo (got ${JSON.stringify(out.slice(-120))})`);
    await ent.e.call('terminal.close', { termId });
  } finally {
    ent.e.off('terminal.data', on);
  }
}

// Pretends `secs` seconds of use passed. 'engine': the host app measures its pretend mini-PC and reports (as every
// minute in real life); 'busy': the host reports a mini-PC that used everything it rented (cores, RAM, disk) all that
// time, like tests/engine-flows.test.js does. Returns what that report charged.
async function useTime(ctx, id, secs, mode = 'engine') {
  const row = await rentalRow(id);
  if (!row || FINAL.has(row.state) || row.state === 'requested') return 0;
  const before = Number(row.charged_micro) + Number(row.hours_used_milli);
  const hostEnt = ctx.byDevice(row.host_device);
  // (hub v15: a mini-PC costs nothing before the renter's app said it is ready, so "ready since" moves back too; one
  // that was never said ready stays free)
  if (row.kind === 'minipc' && 'ready_at' in row && !row.ready_at) ctx.log(`  NOTE: ${short(id)} was never said ready (rental_ready): no charge`);
  await q(`update rentals set last_report = now() - make_interval(secs => $2)${'ready_at' in row
    ? ', ready_at = case when ready_at is null then null else least(ready_at, now() - make_interval(secs => $2)) end' : ''} where id = $1`, [id, secs]);
  const vm = hostEnt?.e.hostRole.vms.get(id);
  if (mode === 'engine' && vm && vm.state === 'running') {
    vm.markAt = Date.now() - secs * 1000;
    await hostEnt.e.hostRole.reportAll();
  } else if (mode === 'engine' && row.kind !== 'minipc' && hostEnt) {
    await hostEnt.e.hostRole.reportAll();
  } else {
    const s = row.spec || {};
    const usage = row.kind === 'gpu' ? { gpu_s: secs }
      : row.kind === 'storage' ? { stored_gb_s: Number(s.gb || 0) * secs }
        : { cpu_core_s: Number(s.cores) * secs, ram_gb_s: Number(s.ram_gb) * secs, disk_gb_s: Number(s.disk_gb) * secs, run_s: secs };
    await db().call(await ownerOf(row.host_device), 'report_usage', { p_rental: id, p_device: row.host_device, p_usage: usage });
  }
  const after = await rentalRow(id);
  const charged = Number(after.charged_micro) + Number(after.hours_used_milli) - before;
  ctx.log(`  ${secs} s of use (${mode}) on ${short(id)}: charged ${charged} (${after.pay_with === 'cash_hours' ? 'milli-hours' : 'micro-credits'}); state ${after.state}`);
  return charged;
}

async function endRental(ctx, ent, id, allowed, { double = false } = {}) {
  ctx.expect.set(id, allowed);
  await ent.e.call('rental.end', { rentalId: id });
  if (double) await ent.e.call('rental.end', { rentalId: id }); // a double click is harmless
  await waitFor(ctx, async () => FINAL.has((await rentalRow(id))?.state), 15000, `${short(id)} to end at the hub`);
}

async function expectEnd(ctx, id, allowed, ms = 20000) {
  ctx.expect.set(id, allowed);
  const row = await waitFor(ctx, async () => {
    const r = await rentalRow(id);
    return FINAL.has(r?.state) && r;
  }, ms, `${short(id)} to end (${allowed.join(' or ')})`);
  ctx.check(allowed.includes(`${row.state}:${row.end_reason}`), `${short(id)} ended as ${row.state}:${row.end_reason}, expected ${allowed.join(' or ')}`);
  return row;
}

async function waitUiEnded(ctx, ent, id) {
  await waitFor(ctx, () => {
    poke(ent);
    const r = uiRental(ent, id);
    return r && FINAL.has(r.state) && r;
  }, 15000, `${ent.role}'s app to show ${short(id)} as stopped`);
}

// Runs the rental's bills: a list of { secs, mode }.
async function bill(ctx, id, bills) {
  let total = 0;
  for (const b of bills) total += await useTime(ctx, id, b.secs, b.mode);
  return total;
}

function bills(r, n = rint(r, 1, 3)) {
  return Array.from({ length: n }, () => ({ secs: pick(r, [60, 300, 900, 1800, 3600]), mode: pick(r, ['engine', 'busy']) }));
}

// ------------------------------------------------------------------ the scenario groups

const LIMIT_CASES = ['slot-cap', 'no-room', 'zero-cores', 'huge-ram', 'ubuntu-1gb', 'bad-os', 'self', 'no-credits', 'no-hours',
  'host-no-hours', 'offline-host', 'storage-hours', 'desktop-not-ready', 'no-rules', 'cart-warnings', 'slots-too-many',
  'share-too-big', 'offer-off'];

const GROUPS = {
  // Sizes x systems x backup: rent, use the terminal, pay for some time, stop.
  basic: {
    count: 36,
    params(r, k) {
      const size = k % 9 === 4 ? 'large' : pick(r, ['small', 'medium', 'medium', 'large']);
      const os = OSES[k % OSES.length];
      const machine = MACHINES[size];
      const share = shareOf(r, machine, { minRamPerSlot: isDesk(os) ? 2 : 1 });
      share.prices = pick(r, PRICES);
      // now and then the whole of a big PC in one mini-PC (31 cores: QEMU had a limit at 16+ cores, see V0.0.1.9)
      const whole = k % 9 === 4;
      if (whole) Object.assign(share, { cores: machine.cores - 1, ramGb: machine.ramGb - 4, diskGb: 250, slots: 1 });
      const backup = k % 2 === 1;
      return {
        variant: `${size} ${os}${backup ? ' backup' : ''}${whole ? ' whole PC' : ''}`, size, os, share, backup,
        standby: backup ? r() < 0.75 : r() < 0.3,
        shipBackup: r() < 0.6,
        oldHost: r() < 0.5,
        spec: specIn(r, slotCap(share), { minRam: isDesk(os) ? 2 : 1, whole: whole || r() < 0.25 }),
        bills: bills(r),
      };
    },
    async run(ctx, p) {
      const machine = MACHINES[p.size];
      const host = await mkHost(ctx, 'host', p.share, { old: p.oldHost, machine });
      // The hub pairs paid PCs only with paid ones. A free PC has no backup PC (hub v17).
      const prices = freePc(p.share.prices) ? p.share.prices : PRICES[0];
      const keeps = p.backup && !freePc(p.share.prices);
      const standby = p.standby ? await mkStandby(ctx, 'standby', machine, { prices }) : null;
      const renter = await mkRenter(ctx, 'renter');
      await desktopReady(ctx, renter, host, p.os);
      const id = await rent(ctx, renter, host, p.spec, { os: p.os, backup: p.backup });
      const row = await rentalRow(id);
      ctx.check(Number(row.spec.cores) === p.spec.cores && Number(row.spec.ram_gb) === p.spec.ramGb && Number(row.spec.disk_gb) === p.spec.diskGb,
        `the hub keeps the size asked for: ${JSON.stringify(row.spec)}`);
      ctx.check(row.backup === keeps, `backup at the hub is ${row.backup}`);
      if (keeps && standby) ctx.check(row.standby_device === standby.dev, 'the other PC is the backup host');
      if (!standby) ctx.check(!row.standby_device, 'no backup host without another PC');
      await waitActive(ctx, renter, id);
      const vm = host.e.hostRole.vms.get(id);
      ctx.check(vm && Number(vm.spec.cores) === p.spec.cores && Number(vm.spec.ram_gb) === p.spec.ramGb && Number(vm.spec.disk_gb) === p.spec.diskGb,
        `the host's mini-PC has the rented size (${JSON.stringify(vm?.spec)})`);
      ctx.check(vm?.os === (p.os === 'alpine' ? 'terminal' : p.os), `the host's mini-PC runs ${vm?.os}, rented ${p.os}`);
      ctx.check(uiRental(renter, id)?.os === p.os, `the renter's app shows the system ${uiRental(renter, id)?.os}`);
      await terminalEcho(ctx, renter, id);
      if (keeps && standby && p.shipBackup) {
        // the host sends its locked copy to the backup host now (else every minute); hub v15: the backup host earns
        // its part of the +15% once the host said the copy arrived (backup_received)
        await host.e.freshSync(); // the host must see the renter's ready signal before the first snapshot
        host.e.hostRole.proofAfterMs = [[0, 0]]; // else the first question comes 1 to 3 minutes later
        host.e.hostRole.backupTick();
        await waitFor(ctx, () => vm.backupAt && !vm.backingUp, 30000, 'the locked copy to reach the backup host');
        host.e.hostRole.backupTick(); // the hub hears of the copy once the backup host showed that it has it
        const b = await rentalRow(id);
        if ('backup_ok_at' in b) {
          const ok = await waitFor(ctx, async () => (await rentalRow(id))?.backup_ok_at, 10000, 'backup_ok_at').catch(() => false);
          ctx.check(!!ok, 'the host told the hub its backup host has the copy (backup_received)');
        }
      }
      await bill(ctx, id, p.bills);
      await renter.e.freshSync();
      const charged = Number((await rentalRow(id)).charged_micro);
      const shown = uiRental(renter, id)?.spentCredits;
      ctx.check(Math.abs(shown - Math.round(charged / 1e4) / 100) < 0.011, `the renter's app shows ${shown} credits spent, the hub ${charged / 1e6}`);
      await endRental(ctx, renter, id, ['ended:renter_stopped']);
      await waitUiEnded(ctx, renter, id);
    },
  },

  // Paying with Bonus hours: the host says yes, the hours pay for the time it ran.
  bonus: {
    count: 10,
    params(r, k) {
      const os = pick(r, OSES);
      const share = shareOf(r, MACHINES.medium, { minRamPerSlot: isDesk(os) ? 2 : 1 });
      const prices = pick(r, PRICES);
      share.prices = freePc(prices) ? PRICES[0] : prices; // free offers cannot take Bonus hours
      return {
        variant: `${os} ${[0.25, 0.5, 1, 2, 5][k % 5]} h`, os, share, hours: [0.25, 0.5, 1, 2, 5][k % 5], askBackup: r() < 0.5,
        spec: specIn(r, slotCap(share), { minRam: isDesk(os) ? 2 : 1 }), bills: bills(r, rint(r, 1, 2)),
      };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', { ...p.share, acceptCashHours: true });
      const renter = await mkRenter(ctx, 'renter');
      await giveHours(ctx, renter, p.hours * 1000);
      await desktopReady(ctx, renter, host, p.os);
      const id = await rent(ctx, renter, host, p.spec, { os: p.os, backup: p.askBackup, payWith: 'cash_hours' });
      const row = await rentalRow(id);
      ctx.check(row.state === 'requested' && row.pay_with === 'cash_hours' && !row.backup && row.request_expires_at,
        `a Bonus-hours request at the hub: ${row.state} ${row.pay_with} backup=${row.backup}`);
      await host.e.freshSync();
      ctx.check(host.e.state().hosting.some((h) => h.id === id && h.state === 'requested'), 'the host sees the request');
      await host.e.call('rental.answer', { rentalId: id, accept: true });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      const now = await rentalRow(id);
      const prof = await profileOf(renter.uid);
      ctx.check(Number(prof.credits_micro) === 200e6, `paying with Bonus hours left the credits alone (${Number(prof.credits_micro) / 1e6})`);
      if (now.state === 'out_of_credit') {
        ctx.check(Number(prof.cash_hours_milli) === 0, 'out of Bonus hours means 0 left');
        await expectEnd(ctx, id, ['out_of_credit:out_of_credit']);
      } else {
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
      }
      await waitUiEnded(ctx, renter, id);
    },
  },

  // Bonus-hours requests that never start: the host says no, it runs out of time, the renter cancels, the host stops.
  request: {
    count: 10,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      return { variant: ['deny', 'expire', 'cancel', 'host-off', 'late-yes'][k % 5], share, spec: specIn(r, slotCap(share)) };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', { ...p.share, acceptCashHours: true });
      const renter = await mkRenter(ctx, 'renter');
      await giveHours(ctx, renter, 2000);
      const id = await rent(ctx, renter, host, p.spec, { payWith: 'cash_hours' });
      await host.e.freshSync();
      if (p.variant === 'deny') {
        await host.e.call('rental.answer', { rentalId: id, accept: false });
        await expectEnd(ctx, id, ['denied:host_denied']);
      } else if (p.variant === 'expire') {
        await q("update rentals set request_expires_at = now() - interval '1 second' where id = $1", [id]);
        await renter.e.freshSync(); // any app's sync ends requests that ran out of time
        await expectEnd(ctx, id, ['denied:request_expired']);
      } else if (p.variant === 'cancel') {
        await endRental(ctx, renter, id, ['ended:renter_canceled']);
      } else if (p.variant === 'host-off') {
        await host.e.call('sharing.update', { kind: 'minipc', enabled: false });
        await expectEnd(ctx, id, ['denied:host_denied']);
      } else {
        await q("update rentals set request_expires_at = now() - interval '1 second' where id = $1", [id]);
        const res = await host.e.call('rental.answer', { rentalId: id, accept: true });
        ctx.check(res.state === 'denied', `a late yes answers ${res.state}`);
        ctx.check(ctx.toasts.some((t) => t.role === 'host' && /already run out of time/.test(t.text)), 'the host is told it ran out of time');
        await expectEnd(ctx, id, ['denied:request_expired']);
      }
      await waitUiEnded(ctx, renter, id);
      ctx.check(!host.e.hostRole.vms.has(id), 'no mini-PC was started for a request that never started');
      const prof = await profileOf(renter.uid);
      ctx.check(Number(prof.cash_hours_milli) === 2000, `no Bonus hours were used (${prof.cash_hours_milli})`);
    },
  },

  // What must be refused, and leave nothing behind.
  limits: {
    count: 18,
    params(r, k) {
      return { variant: LIMIT_CASES[k % LIMIT_CASES.length], os: pick(r, ['ubuntu2604', 'ubuntu2610']) };
    },
    async run(ctx, p) {
      const v = p.variant;
      const host = await mkHost(ctx, 'host', { cores: 8, ramGb: 8, diskGb: 40, slots: v === 'slot-cap' ? 2 : 1, prices: PRICES[0], acceptCashHours: v === 'no-hours' });
      const renter = await mkRenter(ctx, 'renter');
      const spec = { cores: 2, ramGb: 2, diskGb: 10 };
      const try1 = (extra = {}, s = spec) => renter.e.call('rent.minipc', {
        agreeRules: RULES, offerId: host.offer.id, cores: s.cores, ramGb: s.ramGb, diskGb: s.diskGb, backup: false, ...extra,
      });
      const mine = async () => (await q('select count(*)::int as n from rentals where renter = any($1::uuid[])', [uuids([renter.uid, host.uid])])).rows[0].n;
      const before = await mine();
      if (v === 'slot-cap') {
        await rejects(ctx, try1({}, { cores: 5, ramGb: 2, diskGb: 5 }), /Each person can use at most 4 cores, 4 GB of memory and 20 GB of disk/, 'more than one place');
      } else if (v === 'no-room') {
        // The other PC keeps room as somebody's backup host, so it has less free than its places say.
        const host2 = await mkStandby(ctx, 'standby', MACHINES.medium);
        const r2 = await mkRenter(ctx, 'renter2');
        const big = { cores: 15, ramGb: 28, diskGb: 250 };
        await shareMiniPc(ctx, host, { cores: 15, ramGb: 28, diskGb: 250, slots: 1, prices: PRICES[0] });
        const id = await rent(ctx, r2, host, big, { backup: true });
        ctx.check((await rentalRow(id)).standby_device === host2.dev, 'the other PC holds the backup room');
        await rejects(ctx, renter.e.call('rent.minipc', { agreeRules: RULES, offerId: host2.offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false }),
          /does not have enough free space/, 'renting room held for a backup');
        await waitActive(ctx, r2, id);
        await endRental(ctx, r2, id, ['ended:renter_stopped']);
      } else if (v === 'zero-cores') {
        await rejects(ctx, try1({}, { cores: 0, ramGb: 1, diskGb: 1 }), /Cores must be between 1 and 64/, '0 cores');
      } else if (v === 'huge-ram') {
        await rejects(ctx, try1({}, { cores: 1, ramGb: 300, diskGb: 1 }), /RAM must be between 1 and 256/, '300 GB of RAM');
      } else if (v === 'ubuntu-1gb') {
        await rejects(ctx, try1({ os: p.os }, { cores: 1, ramGb: 1, diskGb: 5 }), /needs at least 2 GB of RAM/, `${p.os} with 1 GB`);
      } else if (v === 'bad-os') {
        await rejects(ctx, try1({ os: 'windows11' }), /Pick Terminal, Ubuntu Linux or Alpine Linux/, 'an unknown system');
      } else if (v === 'self') {
        await rejects(ctx, host.e.call('rent.minipc', { agreeRules: RULES, offerId: host.offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false }),
          /cannot rent from yourself/, 'renting your own PC');
      } else if (v === 'no-credits') {
        // A second account on the renter's PC: the free credits came once per PC, so it has none.
        const first = renter.uid;
        await renter.e.signInDev(`${renter.profile}-two`, AGREE);
        ctx.check(renter.e.state().user.credits === 0, `the second account on that PC has ${renter.e.state().user.credits} credits`);
        await rejects(ctx, try1(), /at least 1 credit/, 'renting with 0 credits');
        await renter.e.call('auth.switchAccount', { id: first });
      } else if (v === 'no-hours') {
        await rejects(ctx, try1({ payWith: 'cash_hours' }), /not enough Bonus hours/, 'Bonus hours with none left');
      } else if (v === 'host-no-hours') {
        await giveHours(ctx, renter, 1000);
        await rejects(ctx, try1({ payWith: 'cash_hours' }), /does not take Bonus hours/, 'Bonus hours on a host that takes credits only');
      } else if (v === 'offline-host') {
        // The host's app died without a goodbye (a clean close turns the share off: then it is "not available any more").
        await stopEngine(host);
        const off = await waitFor(ctx, async () => !(await offerRow(host.dev))?.active, 5000, 'the closed app to turn its share off').catch(() => false);
        ctx.log(`  after a clean close the share is ${off ? 'off' : 'still on'} at the hub`);
        await q('update offers set active = true where id = $1', [host.offer.id]);
        await q("update devices set last_seen = now() - interval '5 minutes' where id = $1", [host.dev]);
        await rejects(ctx, try1(), /that host is offline/, 'renting from a PC that is off');
      } else if (v === 'storage-hours') {
        await rejects(ctx, renter.e.call('rent.storage', { agreeRules: RULES, gb: 1, payWith: 'cash_hours' }), /Storage is paid with credits only/, 'storage with Bonus hours');
      } else if (v === 'desktop-not-ready') {
        host.e.hostRole.desktops[p.os] = { state: 'idle', progress: 0, text: '' }; // that Ubuntu is not ready on the host
        await host.e.freshSync();
        await rejects(ctx, try1({ os: p.os }), UBUNTU_NOT_READY, `${p.os} on a PC that does not have it ready`);
      } else if (v === 'no-rules') {
        await rejects(ctx, renter.e.call('rent.minipc', { offerId: host.offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false }),
          /agree to the FastCompute rules/, 'renting without agreeing to the rules');
      } else if (v === 'cart-warnings') {
        let cart = await renter.e.call('cart.add', { kind: 'pc', offerId: host.offer.id, cores: 1, ramGb: 1, diskGb: 5 });
        const warn = cart.warnings.filter((w) => w.level === 'warn').map((w) => w.part).sort().join(',');
        ctx.check(warn === 'cpu,disk,ram', `a 1-core 1 GB 5 GB PC warns about cpu,disk,ram, got ${warn}`);
        await rejects(ctx, renter.e.call('cart.assemble', { os: p.os, keepFiles: false, agreeRules: RULES }), /needs at least 2 GB of RAM/, `assembling ${p.os} with 1 GB`);
        cart = await renter.e.call('cart.add', { kind: 'pc', offerId: host.offer.id, cores: 2, ramGb: 2, diskGb: 10 });
        ctx.check(cart.items.length === 1 && !cart.warnings.some((w) => w.level === 'warn'), `2 cores, 2 GB, 10 GB has no warnings: ${JSON.stringify(cart.warnings)}`);
        await rejects(ctx, renter.e.call('cart.add', { kind: 'pc', offerId: host.offer.id, cores: 9, ramGb: 2, diskGb: 10 }), /most|at most|free/i, 'a PC bigger than the share');
        cart = await renter.e.call('cart.clear');
        ctx.check(!cart?.items?.length, 'the cart is empty after Clear');
      } else if (v === 'slots-too-many') {
        await rejects(ctx, host.e.call('sharing.update', { kind: 'minipc', cores: 2, ramGb: 8, diskGb: 20, slots: 4 }),
          /Pick up to 2 people/, '4 people on 2 cores');
      } else if (v === 'share-too-big') {
        await rejects(ctx, host.e.call('sharing.update', { kind: 'minipc', cores: 99 }), /Cores must be between 1 and 15/, 'sharing 99 cores of 16');
      } else if (v === 'offer-off') {
        await host.e.call('sharing.update', { kind: 'minipc', enabled: false });
        await rejects(ctx, try1(), /not available any more/, 'renting a share that was turned off');
      }
      const after = await mine();
      ctx.check(after === before, `a refused rental leaves no rental behind (${after - before} new)`);
    },
  },

  // A PC split into places: every place taken, one more is refused and the share leaves the market, a place frees up.
  places: {
    count: 12,
    params(r, k) {
      const slots = 2 + (k % 3);
      const share = { cores: slots * rint(r, 1, 3), ramGb: slots * rint(r, 1, 4), diskGb: slots * rint(r, 5, 30), slots, prices: pick(r, PRICES) };
      const cap = slotCap(share);
      return {
        variant: `${slots} places`, share,
        specs: Array.from({ length: slots + 1 }, () => specIn(r, cap, { whole: r() < 0.4 })),
        order: shuffle(r, Array.from({ length: slots }, (_, i) => i)), bills: bills(r, 1),
      };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', p.share);
      const renters = [];
      for (let i = 0; i <= p.share.slots; i += 1) renters.push(await mkRenter(ctx, `renter${i + 1}`));
      const ids = [];
      for (let i = 0; i < p.share.slots; i += 1) ids.push(await rent(ctx, renters[i], host, p.specs[i]));
      for (let i = 0; i < ids.length; i += 1) await waitActive(ctx, renters[i], ids[i]);
      ctx.check(host.e.hostRole.vms.size === p.share.slots, `the host runs ${host.e.hostRole.vms.size} mini-PCs for ${p.share.slots} places`);
      const used = (await offerRow(host.dev)).used;
      const sum = p.specs.slice(0, p.share.slots).reduce((s, x) => ({ cores: s.cores + x.cores, ram: s.ram + x.ramGb, disk: s.disk + x.diskGb }), { cores: 0, ram: 0, disk: 0 });
      ctx.check(Number(used.cores) === sum.cores && Number(used.ram_gb) === sum.ram && Number(used.disk_gb) === sum.disk,
        `used ${JSON.stringify(used)} is what the renters took (${JSON.stringify(sum)})`);
      const extra = renters[p.share.slots];
      await rejects(ctx, extra.e.call('rent.minipc', {
        agreeRules: RULES, offerId: host.offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false,
      }), /All \d places on this PC are being used right now/, 'one more renter on a full PC');
      const listed = await extra.e.call('market.list', { kind: 'minipc', limit: 50 });
      ctx.check(!listed.some((o) => o.offerId === host.offer.id), 'a full PC is not on the market');
      for (let i = 0; i < ids.length; i += 1) await bill(ctx, ids[i], p.bills);
      const first = p.order[0];
      await endRental(ctx, renters[first], ids[first], ['ended:renter_stopped']);
      const again = await waitFor(ctx, async () => (await extra.e.call('market.list', { kind: 'minipc', limit: 50 })).find((o) => o.offerId === host.offer.id),
        10000, 'the PC to be back on the market with a free place');
      ctx.check(again.slotsFree === 1, `one place is free again (slotsFree ${again.slotsFree})`);
      const late = await rent(ctx, extra, host, p.specs[p.share.slots]);
      await waitActive(ctx, extra, late);
      for (const i of p.order.slice(1)) await endRental(ctx, renters[i], ids[i], ['ended:renter_stopped']);
      await endRental(ctx, extra, late, ['ended:renter_stopped']);
    },
  },

  // Two renters ask for the last place at the same moment: exactly one gets it.
  race: {
    count: 8,
    params(r, k) {
      const slots = 1 + (k % 4);
      const share = { cores: slots * 2, ramGb: slots * 2, diskGb: slots * 10, slots, prices: PRICES[0] };
      return { variant: `last of ${slots} places`, share, spec: specIn(r, slotCap(share)) };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', p.share);
      const early = [];
      for (let i = 0; i < p.share.slots - 1; i += 1) {
        const e = await mkRenter(ctx, `renter${i + 1}`);
        early.push({ e, id: await rent(ctx, e, host, p.spec) });
      }
      const a = await mkRenter(ctx, 'racerA');
      const b = await mkRenter(ctx, 'racerB');
      const ask = (x) => x.e.call('rent.minipc', {
        agreeRules: RULES, offerId: host.offer.id, cores: p.spec.cores, ramGb: p.spec.ramGb, diskGb: p.spec.diskGb, backup: false,
      });
      const [ra, rb] = await Promise.allSettled([ask(a), ask(b)]);
      const won = [ra, rb].filter((x) => x.status === 'fulfilled');
      const lost = [ra, rb].filter((x) => x.status === 'rejected');
      ctx.log(`  race: A ${ra.status} ${ra.reason?.message || ra.value?.rentalId}; B ${rb.status} ${rb.reason?.message || rb.value?.rentalId}`);
      ctx.check(won.length === 1, `exactly one racer gets the last place (${won.length} did)`);
      for (const l of lost) {
        ctx.check(/Someone is using this PC right now|All \d places on this PC are being used|not enough free space/.test(l.reason.message),
          `the other racer is told it is taken: "${l.reason.message}"`);
      }
      const winners = [];
      if (ra.status === 'fulfilled') winners.push({ e: a, id: ra.value.rentalId });
      if (rb.status === 'fulfilled') winners.push({ e: b, id: rb.value.rentalId });
      for (const x of [...early, ...winners]) await waitActive(ctx, x.e, x.id);
      for (const x of [...early, ...winners]) await endRental(ctx, x.e, x.id, ['ended:renter_stopped']);
    },
  },

  // The renter stops at once (while it is still starting), maybe with a double click.
  early: {
    count: 8,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      // (more runs than 8: random moments while the renter's app connects, the race the fixed ones may miss)
      const wait = k < 8 ? [0, 50, 200, 500, 1000, 'ready', 0, 'ready'][k] : rint(r, 300, 1000);
      return { variant: `after ${wait}`, wait, share, spec: specIn(r, slotCap(share)), double: r() < 0.5, os: pick(r, OSES), backup: r() < 0.3 };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', { ...p.share, slots: 1, ramGb: Math.max(2, p.share.ramGb) });
      const renter = await mkRenter(ctx, 'renter');
      const spec = { ...p.spec, ramGb: isDesk(p.os) ? Math.max(2, p.spec.ramGb) : p.spec.ramGb };
      await desktopReady(ctx, renter, host, p.os);
      const id = await rent(ctx, renter, host, spec, { os: p.os, backup: p.backup });
      if (p.wait === 'ready') await waitActive(ctx, renter, id);
      else await sleep(p.wait);
      await endRental(ctx, renter, id, ['ended:renter_stopped'], { double: p.double });
      await waitUiEnded(ctx, renter, id);
    },
  },

  // The host gives 10, 30 or 60 minutes of notice: "Keep sharing", or the time is up (it moves, or it ends).
  notice: {
    count: 12,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      return {
        variant: `${[10, 30, 60][k % 3]} min${(k >> 1) % 2 ? ' +standby' : ''}${Math.floor(k / 6) % 2 ? ' cancel' : ' timeup'}`,
        minutes: [10, 30, 60][k % 3], standby: (k >> 1) % 2 === 1, cancel: Math.floor(k / 6) % 2 === 1, share, spec: specIn(r, slotCap(share)),
        backup: r() < 0.5, bills: bills(r, 1),
      };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', p.share);
      const standby = p.standby ? await mkStandby(ctx, 'standby', MACHINES.medium) : null;
      const renter = await mkRenter(ctx, 'renter');
      const id = await rent(ctx, renter, host, p.spec, { backup: p.backup });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      const res = await host.e.call('sharing.stopWithNotice', { kind: 'minipc', minutes: p.minutes });
      const penalty = { 10: -4, 30: -2, 60: 0 }[p.minutes];
      ctx.check(res.rentals === 1 && res.trustChange === penalty && !!res.stoppingAt, `notice given: ${JSON.stringify(res)} (Trust ${penalty} expected)`);
      await renter.e.freshSync();
      const seen = uiRental(renter, id);
      ctx.check(!!seen?.quitAt && seen.moving === !!standby, `the renter sees the host leaving (quitAt ${seen?.quitAt}, moving ${seen?.moving})`);
      ctx.check(!(await renter.e.call('market.list', { kind: 'minipc', limit: 50 })).some((o) => o.offerId === host.offer.id), 'a leaving share takes no new renters');
      if (standby) ctx.check((await rentalRow(id)).standby_device === standby.dev, 'the other PC holds room for the move');
      if (p.cancel) {
        await host.e.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST });
        const row = await rentalRow(id);
        ctx.check(!row.quit_at && !row.quit_notice_at, 'Keep sharing takes the notice back');
        if (!p.backup && standby) ctx.check(!row.standby_device, 'the PC found only for the move is let go');
        if (p.backup && standby) ctx.check(row.standby_device === standby.dev, 'a paid backup keeps its backup host');
        await renter.e.freshSync();
        ctx.check(!uiRental(renter, id)?.quitAt, 'the renter sees the host is staying');
        ctx.check((await renter.e.call('market.list', { kind: 'minipc', limit: 50 })).some((o) => o.offerId === host.offer.id) || p.share.slots === 1,
          'the share is back on the market');
        await bill(ctx, id, p.bills);
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
        ctx.check((await trustOf(host.uid)).length === 0, `no Trust Score lost: ${(await trustOf(host.uid)).join(',')}`);
        return;
      }
      const oldHost = uiRental(renter, id).host;
      await q(`update rentals set quit_notice_at = now() - make_interval(mins => $2), quit_at = now() - interval '1 second' where id = $1`, [id, p.minutes]);
      await host.e.freshSync(); // any sync moves it
      if (standby) {
        await waitActive(ctx, renter, id, { notHost: oldHost, ms: 60000 });
        const row = await rentalRow(id);
        ctx.check(row.host_device === standby.dev && row.epoch === 2, `moved to the other PC (epoch ${row.epoch})`);
        ctx.check(ctx.toasts.some((t) => t.role === 'renter' && /moved to another PC/.test(t.text)), 'the renter is told the mini-PC moved');
        await waitFor(ctx, () => !host.e.hostRole.vms.has(id), 15000, 'the old host to stop its copy');
        await bill(ctx, id, p.bills);
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
      } else {
        await expectEnd(ctx, id, ['ended:host_left']);
        await waitUiEnded(ctx, renter, id);
      }
      await waitFor(ctx, () => {
        poke(host);
        return !host.e.state().sharing.minipc.enabled;
      }, 15000, 'the leaving share to turn off by itself');
      const trust = (await trustOf(host.uid)).join(',');
      ctx.check(trust === (penalty ? `left_with_short_notice:${penalty}` : ''), `Trust Score events for the host: "${trust}"`);
    },
  },

  // The host's PC disappears (app closed, no goodbye): it moves to the backup host, or ends after 15 minutes,
  // or the host is back in time.
  vanish: {
    count: 12,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      const variant = ['failover', 'failover-copy', 'no-standby', 'no-backup', 'returns', 'returns-backup'][k % 6];
      return { variant, share, spec: specIn(r, slotCap(share)), bills: bills(r, 1), os: pick(r, ['terminal', 'alpine']) };
    },
    async run(ctx, p) {
      const v = p.variant;
      const host = await mkHost(ctx, 'host', p.share);
      const standby = /^failover|returns-backup/.test(v) ? await mkStandby(ctx, 'standby', MACHINES.medium) : null;
      const renter = await mkRenter(ctx, 'renter');
      const backup = v !== 'no-backup' && v !== 'returns';
      const id = await rent(ctx, renter, host, p.spec, { os: p.os, backup });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      if (v === 'failover-copy') {
        const e = host.e.hostRole.vms.get(id);
        await host.e.freshSync();
        host.e.hostRole.backupTick();
        await waitFor(ctx, () => e.backupAt, 30000, 'the locked copy to reach the backup host');
      }
      const oldHost = uiRental(renter, id).host;
      await stopEngine(host);
      ctx.log('host vanished');
      if (/^returns/.test(v)) {
        await restartEngine(ctx, host);
        await waitFor(ctx, () => host.e.hostRole.ready('minipc'), 30000, 'the host to share again');
        await waitActive(ctx, renter, id, { ms: 60000 });
        await waitFor(ctx, () => host.e.hostRole.vms.get(id)?.state === 'running', 20000, 'the mini-PC to run again on the host');
        ctx.check((await rentalRow(id)).host_device === host.dev, 'the rental stayed with the host that came back');
        await bill(ctx, id, p.bills);
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
        return;
      }
      await q(`update devices set last_seen = now() - make_interval(mins => $2) where id = $1`, [host.dev, standby ? 10 : 20]);
      await renter.e.freshSync();
      await renter.e.renterRole.checkFailovers();
      await renter.e.freshSync();
      if (standby) {
        await waitActive(ctx, renter, id, { notHost: oldHost, ms: 60000 });
        const row = await rentalRow(id);
        ctx.check(row.host_device === standby.dev && row.epoch === 2, `moved to the backup host (epoch ${row.epoch})`);
        if (v === 'failover-copy') ctx.check(ctx.toasts.some((t) => t.role === 'renter' && /files came along/.test(t.text)), "the renter's files came along");
        else ctx.check(ctx.toasts.some((t) => t.role === 'renter' && /moved to another PC/.test(t.text)), 'the renter is told the mini-PC moved');
        await bill(ctx, id, p.bills);
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
      } else {
        await expectEnd(ctx, id, ['ended:host_lost']);
        await waitUiEnded(ctx, renter, id);
      }
      const trust = (await trustOf(host.uid)).join(',');
      ctx.check(trust === 'went_offline:-5', `the host that vanished loses 5 Trust Score: "${trust}"`);
    },
  },

  // The renter runs out of credits (or Bonus hours) while the mini-PC runs; or two mini-PCs drain the same credits.
  credit: {
    count: 9,
    params(r, k) {
      return { variant: ['credits', 'hours', 'two-rentals'][k % 3], spec: { cores: rint(r, 1, 4), ramGb: rint(r, 1, 4), diskGb: rint(r, 1, 20) },
        mode: pick(r, ['engine', 'busy']), hours: pick(r, [250, 300, 777]) };
    },
    async run(ctx, p) {
      // Within the new-host cap; even 1 core + 1 GB drains 200 credits in under 7 busy hours.
      const dear = { cpuCoreHour: 20, ramGbHour: 10, diskGbDay: 1, netGb: 0 };
      const host = await mkHost(ctx, 'host', { cores: 8, ramGb: 8, diskGb: 40, slots: 1, prices: dear, acceptCashHours: p.variant === 'hours' });
      const host2 = p.variant === 'two-rentals' ? await mkHost(ctx, 'host2', { cores: 8, ramGb: 8, diskGb: 40, slots: 1, prices: dear }) : null;
      const renter = await mkRenter(ctx, 'renter');
      let id;
      let id2 = null;
      if (p.variant === 'hours') {
        await giveHours(ctx, renter, p.hours);
        id = await rent(ctx, renter, host, p.spec, { payWith: 'cash_hours' });
        await host.e.freshSync();
        await host.e.call('rental.answer', { rentalId: id, accept: true });
      } else {
        id = await rent(ctx, renter, host, p.spec);
        if (host2) id2 = await rent(ctx, renter, host2, p.spec);
      }
      await waitActive(ctx, renter, id);
      if (id2) await waitActive(ctx, renter, id2);
      for (let i = 0; i < 12; i += 1) {
        const rows = [await rentalRow(id), id2 && await rentalRow(id2)].filter(Boolean);
        if (rows.every((x) => FINAL.has(x.state))) break;
        // (two at once: both hosts bill at the same moment)
        await Promise.all(rows.filter((x) => !FINAL.has(x.state)).map((x) => useTime(ctx, x.id, 3600, p.variant === 'hours' ? p.mode : 'busy')));
      }
      const row = await expectEnd(ctx, id, ['out_of_credit:out_of_credit']);
      const row2 = id2 ? await expectEnd(ctx, id2, ['out_of_credit:out_of_credit']) : null;
      const prof = await profileOf(renter.uid);
      if (p.variant === 'hours') {
        ctx.check(Number(prof.cash_hours_milli) === 0 && Number(row.hours_used_milli) === p.hours, `all ${p.hours} milli-hours used (${row.hours_used_milli}, ${prof.cash_hours_milli} left)`);
        ctx.check(Number(prof.credits_micro) === 200e6, 'the credits were not touched');
      } else {
        const charged = Number(row.charged_micro) + Number(row2?.charged_micro || 0);
        ctx.check(Number(prof.credits_micro) === 0, `no credits left (${prof.credits_micro})`);
        ctx.check(charged === 200e6, `the rental(s) took exactly the 200 credits (${charged})`);
        await rejects(ctx, renter.e.call('rent.minipc', { agreeRules: RULES, offerId: host.offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false }),
          /at least 1 credit/, 'renting again with 0 credits');
      }
      for (const x of [id, id2].filter(Boolean)) {
        await waitUiEnded(ctx, renter, x);
        ctx.check(/out of/i.test(uiRental(renter, x)?.message || ''), `the renter is told why: "${uiRental(renter, x)?.message}"`);
      }
    },
  },

  // The host turns sharing off while someone uses it (no notice): it moves to the backup host, or ends.
  shareoff: {
    count: 8,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      return { variant: `${k % 2 ? '+standby' : 'alone'}${(k >> 1) % 2 ? ' backup' : ''}`, standby: k % 2 === 1, backup: (k >> 1) % 2 === 1,
        share, spec: specIn(r, slotCap(share)), bills: bills(r, 1) };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', p.share);
      const standby = p.standby ? await mkStandby(ctx, 'standby', MACHINES.medium) : null;
      const renter = await mkRenter(ctx, 'renter');
      const id = await rent(ctx, renter, host, p.spec, { backup: p.backup });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      const oldHost = uiRental(renter, id).host;
      await host.e.call('sharing.update', { kind: 'minipc', enabled: false });
      ctx.check(!(await offerRow(host.dev)).active, 'the share is off at the hub');
      if (standby && p.backup) {
        await waitActive(ctx, renter, id, { notHost: oldHost, ms: 60000 });
        ctx.check((await rentalRow(id)).host_device === standby.dev, 'it moved to the backup host');
        await bill(ctx, id, p.bills);
        await endRental(ctx, renter, id, ['ended:renter_stopped']);
      } else {
        await expectEnd(ctx, id, ['ended:host_stopped']);
        await waitUiEnded(ctx, renter, id);
      }
      await waitFor(ctx, () => !host.e.hostRole.vms.has(id), 15000, 'the host to delete the mini-PC');
      const trust = (await trustOf(host.uid)).join(',');
      ctx.check(trust === 'quit_without_notice:-5', `stopping without notice costs 5 Trust Score: "${trust}"`);
    },
  },

  // Signing out or switching accounts in the middle of a rental (renter or host).
  signout: {
    count: 10,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      return { variant: ['renter-signout', 'renter-switch', 'host-signout', 'host-switch', 'renter-signout-request'][k % 5],
        share, spec: specIn(r, slotCap(share)), standby: r() < 0.5, bills: bills(r, 1) };
    },
    async run(ctx, p) {
      const v = p.variant;
      const host = await mkHost(ctx, 'host', { ...p.share, acceptCashHours: v === 'renter-signout-request' });
      const standby = /^host/.test(v) && p.standby ? await mkStandby(ctx, 'standby', MACHINES.medium) : null;
      const renter = await mkRenter(ctx, 'renter');
      if (v === 'renter-signout-request') {
        await giveHours(ctx, renter, 1000);
        const id = await rent(ctx, renter, host, p.spec, { payWith: 'cash_hours' });
        await renter.e.call('auth.signOut');
        await expectEnd(ctx, id, ['ended:renter_canceled']);
        ctx.check(!renter.e.user, 'the renter is signed out');
        return;
      }
      const id = await rent(ctx, renter, host, p.spec, { backup: !!standby });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      const oldHost = uiRental(renter, id).host;
      if (v === 'renter-signout') {
        await renter.e.call('auth.signOut');
        await expectEnd(ctx, id, ['ended:renter_stopped']);
        ctx.check(!renter.e.user, 'the renter is signed out');
      } else if (v === 'renter-switch') {
        const first = renter.uid;
        await renter.e.signInDev(`${renter.profile}-work`, AGREE);
        const work = renter.e.user.id;
        await expectEnd(ctx, id, ['ended:renter_stopped']);
        ctx.check(renter.e.state().accounts.length === 2, `two accounts on the PC (${renter.e.state().accounts.length})`);
        await renter.e.call('auth.switchAccount', { id: first });
        ctx.check(renter.e.user.id === first, 'switched back');
        await renter.e.call('auth.forgetAccount', { id: work });
        ctx.check(renter.e.state().accounts.length === 1, 'the work account is removed from the PC');
        await waitUiEnded(ctx, renter, id);
      } else {
        if (v === 'host-signout') await host.e.call('auth.signOut');
        else await host.e.signInDev(`${host.profile}-other`, AGREE);
        ctx.check(!(await offerRow(host.dev)).active, `the share is off at the hub after the host's ${v}`);
        if (standby) {
          await waitActive(ctx, renter, id, { notHost: oldHost, ms: 60000 });
          ctx.check((await rentalRow(id)).host_device === standby.dev, 'it moved to the backup host');
          await endRental(ctx, renter, id, ['ended:renter_stopped']);
        } else {
          await expectEnd(ctx, id, ['ended:host_stopped']);
          await waitUiEnded(ctx, renter, id);
        }
        await waitFor(ctx, () => !host.e.hostRole.vms.has(id), 15000, 'the host to delete the mini-PC');
      }
    },
  },

  // Closing and opening FastCompute in the middle of a rental (renter's app or host's app).
  restart: {
    count: 8,
    params(r, k) {
      const share = shareOf(r, MACHINES.medium);
      return { variant: k % 2 ? 'host' : 'renter', share, spec: specIn(r, slotCap(share)), bills: bills(r, 1), os: pick(r, ['terminal', 'alpine']) };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', p.share);
      const renter = await mkRenter(ctx, 'renter');
      const id = await rent(ctx, renter, host, p.spec, { os: p.os });
      await waitActive(ctx, renter, id);
      await bill(ctx, id, p.bills);
      const who = p.variant === 'host' ? host : renter;
      await restartEngine(ctx, who);
      if (who === host) await waitFor(ctx, () => host.e.hostRole.ready('minipc'), 30000, 'the host to share again');
      await waitActive(ctx, renter, id, { ms: 60000 });
      await waitFor(ctx, () => host.e.hostRole.vms.get(id)?.state === 'running', 20000, 'the mini-PC to run on the host');
      ctx.check((await rentalRow(id)).host_device === host.dev && !FINAL.has((await rentalRow(id)).state), 'the rental carries on after the restart');
      await terminalEcho(ctx, renter, id);
      await bill(ctx, id, p.bills);
      await endRental(ctx, renter, id, ['ended:renter_stopped']);
    },
  },

  // Storage: 30 days prepaid, 1 or 2 copies, a file round trip, then stopped. Also: money for
  // only one of the two copies, not enough for any, and storage rented twice in a row.
  storage: {
    count: 9,
    params(r, k) {
      const v = [{}, {}, {}, { big: true }, { hostOff: true }, { hostOff: true }, { afford: 'one' }, { afford: 'none' }, { twice: true }][k % 9];
      const hosts = v.afford === 'none' ? 1 : v.afford || v.twice ? 2 : 1 + (k % 2);
      const gb = v.big ? 200 : v.afford === 'one' ? 100 : v.afford === 'none' ? 150 : rint(r, 1, 20);
      const price = v.big ? 0.4 : v.afford === 'one' ? 1.5 : v.afford === 'none' ? 2 : pick(r, [0.5, 1, 2, 3.33, 5]);
      const name = v.big ? ' 200 GB' : v.hostOff ? ' host-off' : v.afford ? ` money for ${v.afford}` : v.twice ? ' rented twice' : '';
      return { variant: `${hosts} host(s)${name}`, hosts, gb, price, file: r() < 0.6, ...v };
    },
    async run(ctx, p) {
      const hosts = [];
      for (let i = 0; i < p.hosts; i += 1) {
        const h = await mkHost(ctx, `host${i + 1}`, null, { old: i === 0 ? ctx.sc.k % 2 === 0 : true });
        await h.e.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST, gb: (p.twice ? 2 : 1) * p.gb + rint(Math.random, 0, 10), prices: { storageGb: p.price } });
        await waitFor(ctx, () => h.e.hostRole.ready('storage'), 30000, `${h.role} ready to keep files`);
        hosts.push(h);
      }
      const renter = await mkRenter(ctx, 'renter');
      await waitFor(ctx, async () => (await renter.e.call('market.list', { kind: 'storage', limit: 50 })).length >= p.hosts, 15000, 'the storage offers');
      const mine = async () => (await q("select * from rentals where renter = $1 and kind = 'storage' order by created_at", [renter.uid])).rows;
      const buy = async () => {
        const { copies } = await renter.e.call('rent.quoteStorage', { gb: p.gb });
        ctx.check(copies.length === p.hosts, `expected ${p.hosts} storage quotes, got ${copies.length}`);
        return renter.e.call('rent.storage', { agreeRules: RULES, copies });
      };
      if (p.afford) {
        // 200 credits: one copy costs 150 (money for one of the two), or 300 (none)
        let res = null;
        let err = null;
        try {
          res = await buy();
        } catch (e) {
          err = e;
        }
        const rows = await mine();
        const paid = rows.filter((x) => Number(x.charged_micro) > 0);
        ctx.log(`  rent.storage with money for ${p.afford}: ${err ? `refused: ${err.message}` : `${res.rentalIds.length} rental(s)`}; at the hub: ${rows.length} rental(s), ${paid.length} paid`);
        ctx.check(!!err && /not enough credits/i.test(err.message), `unaffordable storage is refused (${err?.message || 'it worked'})`);
        ctx.check(rows.length === 0, `no partial purchase when the renter can't pay (${rows.length} rental(s))`);
        for (const x of rows.filter((y) => !FINAL.has(y.state))) await endRental(ctx, renter, x.id, ['ended:renter_stopped']);
        return;
      }
      const { rentalIds } = await buy();
      if (p.twice) {
        // A second batch of files right away (each rent.storage keeps 2 copies, so 4 storage rentals)
        let again = null;
        try {
          again = await buy();
        } catch (e) {
          ctx.check(false, `renting storage a second time right away was refused: ${e.message}`);
        }
        const rows = await mine();
        ctx.check(!!again || rows.length === rentalIds.length, `after the refusal ${rows.length - rentalIds.length} extra copy was left rented and paid`);
        for (const x of rows) if (!rentalIds.includes(x.id)) rentalIds.push(x.id);
      }
      ctx.check(rentalIds.length === p.hosts * (p.twice ? 2 : 1), `${rentalIds.length} storage rental(s) for ${p.hosts} host(s)`);
      const once = Math.floor(p.gb * Math.round(p.price * 1e6));
      for (const id of rentalIds) {
        const row = await rentalRow(id);
        ctx.check(Number(row.charged_micro) === once, `first 30 days: ${row.charged_micro} for ${p.gb} GB at ${p.price}`);
      }
      if (p.file) {
        await waitFor(ctx, async () => {
          await renter.e.freshSync();
          return rentalIds.every((id) => renter.e.renterRole.renting.some((x) => x.rental_id === id && x.host?.address));
        }, 30000, 'the storage rentals to be reachable');
        const data = crypto.randomBytes(rint(Math.random, 1000, 300000));
        const src = path.join(ctx.root, 'upload.bin');
        fs.writeFileSync(src, data);
        await renter.e.call('files.upload', { paths: [src] });
        const file = await waitFor(ctx, () => {
          const f = renter.e.state().storage.files.find((x) => x.name === 'upload.bin');
          if (f?.error) throw new Error(f.error);
          return f && f.copies >= 1 && !(f.progress < 100) && f;
        }, 60000, 'the upload');
        const back = path.join(ctx.root, 'back.bin');
        await renter.e.renterRole.storage.download(file.id, back);
        ctx.check(fs.readFileSync(back).equals(data), 'the downloaded file is the same');
        await renter.e.call('files.delete', { fileId: file.id });
      }
      if (p.hostOff) {
        await hosts[0].e.freshSync();
        await hosts[0].e.call('sharing.update', { kind: 'storage', enabled: false });
        for (const id of rentalIds) {
          const row = await rentalRow(id);
          if (row.host_device === hosts[0].dev) await expectEnd(ctx, id, ['ended:host_stopped']);
          else await endRental(ctx, renter, id, ['ended:renter_stopped']);
        }
      } else {
        for (const id of rentalIds) await endRental(ctx, renter, id, ['ended:renter_stopped']);
      }
      for (const h of hosts) {
        await waitFor(ctx, () => {
          poke(h);
          return !h.e.hostRole.store || h.e.hostRole.store.rentals().length === 0;
        }, 15000, `${h.role} to delete the stored files`);
      }
    },
  },

  // A GPU job on someone's graphics card, then stopped (by the renter or the host).
  gpu: {
    count: 6,
    params(r, k) {
      return { variant: `${k % 6 >= 4 ? 'host-off' : 'renter-stop'} ${1 + (k % 2)} job(s)`, price: pick(r, [0.1, 0.5, 1, 2.5]), jobs: 1 + (k % 2), hostOff: k % 6 >= 4,
        demo: pick(r, ['speedtest', 'fractal']) };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', null);
      await host.e.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST, prices: { gpuMinute: p.price } });
      await waitFor(ctx, () => host.e.hostRole.ready('gpu'), 30000, 'the GPU to be ready');
      const renter = await mkRenter(ctx, 'renter');
      await waitFor(ctx, async () => (await renter.e.call('market.list', { kind: 'gpu', limit: 50 })).length, 15000, 'the GPU offer');
      for (let i = 0; i < p.jobs; i += 1) {
        const res = await renter.e.call('gpu.runDemo', { demo: p.demo });
        ctx.check(/pretend/.test(res.text) && res.gpuSeconds === GPU_JOB_S, `the GPU job ran: ${JSON.stringify({ ...res, image: res.image ? 'png' : undefined })}`);
      }
      await host.e.freshSync();
      await host.e.hostRole.reportAll();
      await renter.e.freshSync();
      const gpu = renter.e.renterRole.renting.find((x) => x.kind === 'gpu' && !FINAL.has(x.state));
      ctx.check(!!gpu, 'a GPU rental runs');
      if (!gpu) return;
      const row = await rentalRow(gpu.rental_id);
      const expected = Math.floor(p.jobs * GPU_JOB_S / 60 * Math.round(p.price * 1e6));
      ctx.check(Math.abs(Number(row.charged_micro) - expected) <= p.jobs + 1, `${p.jobs} x ${GPU_JOB_S} GPU seconds cost ${row.charged_micro}, expected about ${expected}`);
      if (p.hostOff) {
        await host.e.call('sharing.update', { kind: 'gpu', enabled: false });
        await expectEnd(ctx, gpu.rental_id, ['ended:host_stopped']);
      } else {
        await endRental(ctx, renter, gpu.rental_id, ['ended:renter_stopped']);
      }
    },
  },

  // My cart: a PC (+ graphics card) (+ storage on 1 or 2 storage hosts), assembled with a system, then the PC is stopped.
  cart: {
    count: 8,
    params(r, k) {
      const os = OSES[k % OSES.length];
      const small = r() < 0.5;
      // [graphics card, storage hosts] per k: every mix, including the biggest one (PC + card + 2 storage copies)
      const [gpu, stores] = [[false, 1], [true, 0], [false, 2], [true, 2], [false, 0], [true, 1], [true, 2], [false, 2]][k % 8];
      return {
        variant: `${os}${small ? ' small' : ''}${gpu ? ' +gpu' : ''}${stores ? ` +storage x${stores}` : ''}`, os,
        pc: small ? { cores: 1, ramGb: isDesk(os) ? 2 : 1, diskGb: 5 } : { cores: rint(r, 2, 6), ramGb: rint(r, 2, 8), diskGb: rint(r, 10, 40) },
        gpu, storage: stores > 0, stores, gb: rint(r, 1, 5), keepFiles: r() < 0.5, standby: r() < 0.5,
      };
    },
    async run(ctx, p) {
      const host = await mkHost(ctx, 'host', { cores: 8, ramGb: 12, diskGb: 60, slots: 1, prices: PRICES[0] });
      if (p.gpu) {
        await host.e.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST, prices: { gpuMinute: 0.2 } });
        await waitFor(ctx, () => host.e.hostRole.ready('gpu'), 30000, 'the GPU to be ready');
      }
      for (let i = 0; i < (p.stores || 0); i += 1) {
        const store = await mkHost(ctx, `storehost${i + 1}`, null);
        await store.e.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST, gb: 20, prices: { storageGb: 1 } });
        await waitFor(ctx, () => store.e.hostRole.ready('storage'), 30000, 'storage ready');
      }
      if (p.standby) await mkStandby(ctx, 'standby', MACHINES.medium);
      const renter = await mkRenter(ctx, 'renter');
      await desktopReady(ctx, renter, host, p.os);
      let cart = await renter.e.call('cart.add', { kind: 'pc', offerId: host.offer.id, ...p.pc });
      const warn = cart.warnings.filter((w) => w.level === 'warn').map((w) => w.part).sort().join(',');
      const want = [p.pc.cores < 2 && 'cpu', p.pc.diskGb < 10 && 'disk', p.pc.ramGb < 2 && 'ram'].filter(Boolean).join(',');
      ctx.check(warn === want, `cart warnings for ${JSON.stringify(p.pc)}: "${warn}", expected "${want}"`);
      if (p.gpu) {
        const g = (await renter.e.call('market.list', { kind: 'gpu', limit: 50 }))[0];
        cart = await renter.e.call('cart.add', { kind: 'gpu', offerId: g.offerId });
      }
      if (p.storage) {
        await waitFor(ctx, async () => (await renter.e.call('market.list', { kind: 'storage', limit: 50 })).length >= p.stores, 15000, 'the storage offers');
        cart = await renter.e.call('cart.add', { kind: 'storage', gb: p.gb });
      }
      ctx.check(cart.items.length === 1 + p.gpu + p.storage, `the cart has ${cart.items.length} parts`);
      const built = await renter.e.call('cart.assemble', { revision: cart.revision, os: p.os, graphics: p.gpu ? 'jobs' : false, keepFiles: p.keepFiles, agreeRules: RULES });
      const parts = () => renter.e.state().rentals.filter((x) => x.computerId === built.computerId);
      const pc = await waitFor(ctx, () => {
        poke(renter);
        const x = parts().find((y) => y.kind === 'minipc');
        return x?.state === 'active' && x;
      }, 45000, 'the assembled computer to be ready');
      ctx.check(pc.os === p.os, `the computer runs ${pc.os}`);
      await renter.e.freshSync();
      const kinds = parts().map((x) => x.kind).sort().join(',');
      const wantKinds = ['minipc', p.gpu && 'gpu', ...Array(p.stores).fill('storage')].filter(Boolean).sort().join(',');
      ctx.check(kinds === wantKinds, `the computer has ${kinds}, expected ${wantKinds}`);
      const row = await rentalRow(pc.id);
      ctx.check(row.backup === (p.keepFiles), `Keep my files ${p.keepFiles}: backup at the hub is ${row.backup}`);
      await useTime(ctx, pc.id, 600, 'busy');
      const storageIds = built.rentalIds.filter((id) => id !== pc.id && renter.e.state().rentals.find((x) => x.id === id)?.kind === 'storage');
      const gpuIds = built.rentalIds.filter((id) => renter.e.state().rentals.find((x) => x.id === id)?.kind === 'gpu');
      ctx.check(storageIds.length === p.stores, `${storageIds.length} storage cop${storageIds.length === 1 ? 'y' : 'ies'} for ${p.stores} storage host(s)`);
      await endRental(ctx, renter, pc.id, ['ended:renter_stopped']);
      for (const id of gpuIds) await expectEnd(ctx, id, ['ended:renter_stopped']);
      for (const id of storageIds) {
        if (p.keepFiles) {
          await renter.e.freshSync();
          const kept = renter.e.state().rentals.find((x) => x.id === id);
          ctx.check(kept && !FINAL.has(kept.state) && kept.computerId === null, `Keep my files: storage stays as its own rental (${kept?.state}, ${kept?.computerId})`);
          await endRental(ctx, renter, id, ['ended:renter_stopped']);
        } else {
          await expectEnd(ctx, id, ['ended:renter_stopped']);
        }
      }
    },
  },

  // The owner's question (16 Dec 2026): parts from different people in one cart.
  //  k=0: a PC from user A (1 core, 32 GB), then a PC from user B (24 cores, 1 GB): the cart keeps only the last PC
  //       (a computer's brain and memory must be in one PC), warns that 1 GB is too little for the Ubuntu desktop,
  //       and a Terminal computer on B's PC works.
  //  k=1: one PC + 4 graphics cards from 4 more people, assembled as one computer: all 5 parts must start and end
  //       together (the "3 computers starting" limit counts computers, not each graphics card).
  mixparts: {
    count: 2,
    params(r, k) {
      return { variant: k === 0 ? 'two PCs from two people (1 core 32 GB, 24 cores 1 GB)' : 'a PC + 4 graphics cards from 4 people', k };
    },
    async run(ctx, p) {
      if (p.k === 0) {
        const a = await mkHost(ctx, 'hostA', { cores: 1, ramGb: 32, diskGb: 40, slots: 1, prices: PRICES[0] }, { machine: MACHINES.large });
        const b = await mkHost(ctx, 'hostB', { cores: 24, ramGb: 1, diskGb: 40, slots: 1, prices: PRICES[0] }, { machine: MACHINES.large });
        const renter = await mkRenter(ctx, 'renter');
        let cart = await renter.e.call('cart.add', { kind: 'pc', offerId: a.offer.id, cores: 1, ramGb: 32, diskGb: 10 });
        ctx.check(cart.items.length === 1, `after A's PC the cart has ${cart.items.length} part(s)`);
        cart = await renter.e.call('cart.add', { kind: 'pc', offerId: b.offer.id, cores: 24, ramGb: 1, diskGb: 10 });
        const pcs = cart.items.filter((i) => i.kind === 'pc');
        ctx.check(pcs.length === 1 && pcs[0].offerId === b.offer.id, `only B's PC is left in the cart (${pcs.map((i) => i.offerId).join(',')})`);
        ctx.check(cart.warnings.some((w) => w.part === 'ram' && w.level === 'warn'), 'the cart warns that 1 GB is too little for the Ubuntu desktop');
        const built = await renter.e.call('cart.assemble', { os: 'terminal', keepFiles: false, agreeRules: RULES });
        const pc = await waitFor(ctx, () => {
          poke(renter);
          const x = renter.e.state().rentals.find((y) => y.computerId === built.computerId && y.kind === 'minipc');
          return x?.state === 'active' && x;
        }, 60000, "the computer on B's PC to be ready");
        const row = await rentalRow(pc.id);
        ctx.check(Number(row.spec?.cores) === 24 && Number(row.spec?.ram_gb ?? row.spec?.ramGb) === 1, `the rental is 24 cores and 1 GB (${JSON.stringify(row.spec)})`);
        await endRental(ctx, renter, pc.id, ['ended:renter_stopped']);
        return;
      }
      const host = await mkHost(ctx, 'host', { cores: 4, ramGb: 8, diskGb: 40, slots: 1, prices: PRICES[0] });
      for (let i = 1; i <= 4; i += 1) {
        const g = await mkHost(ctx, `gpuhost${i}`, null, { machine: MACHINES.large });
        await g.e.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST, prices: { gpuMinute: 0.2 } });
        await waitFor(ctx, () => g.e.hostRole.ready('gpu'), 30000, `graphics card ${i} to be ready`);
      }
      const renter = await mkRenter(ctx, 'renter');
      Object.assign(renter.e.config, { packaged: false, multiGpu: true });
      ctx.check(renter.e.state().multiGpu, 'the unpackaged loopback renter has the multi-GPU preview');
      let cart = await renter.e.call('cart.add', { kind: 'pc', offerId: host.offer.id, cores: 2, ramGb: 2, diskGb: 10 });
      const gpus = await waitFor(ctx, async () => {
        const list = await renter.e.call('market.list', { kind: 'gpu', limit: 50 });
        return list.length >= 4 && list;
      }, 30000, 'the 4 graphics card offers');
      for (const g of gpus.slice(0, 4)) cart = await renter.e.call('cart.add', { kind: 'gpu', offerId: g.offerId });
      ctx.check(cart.items.length === 5, `the cart has ${cart.items.length} parts (a PC + 4 graphics cards)`);
      const built = await renter.e.call('cart.assemble', { os: 'terminal', graphics: 'jobs', keepFiles: false, agreeRules: RULES });
      const parts = () => renter.e.state().rentals.filter((x) => x.computerId === built.computerId);
      await waitFor(ctx, () => {
        poke(renter);
        const ps = parts();
        return ps.length === 5 && ps.every((x) => x.state === 'active') && ps;
      }, 90000, 'the PC and all 4 graphics cards to be active');
      ctx.check(parts().filter((x) => x.kind === 'gpu').length === 4, 'all 4 graphics cards belong to the computer');
      const pc = parts().find((x) => x.kind === 'minipc');
      for (const id of parts().filter((x) => x.kind === 'gpu').map((x) => x.id)) ctx.check(!!id, `graphics card rental ${id}`);
      await endRental(ctx, renter, pc.id, ['ended:renter_stopped']);
      for (const x of parts().filter((y) => y.kind === 'gpu')) await expectEnd(ctx, x.id, ['ended:renter_stopped']);
    },
  },
};

function buildScenarios() {
  const list = [];
  let n = 0;
  for (const [group, g] of Object.entries(GROUPS)) {
    const count = Math.max(1, Math.round(g.count * SCALE));
    for (let k = 0; k < count; k += 1) {
      n += 1;
      const r = prng(subSeed(group, k));
      const p = g.params(r, k);
      list.push({ n, id: `s${String(n).padStart(3, '0')}`, group, k, variant: p.variant, p });
    }
  }
  return list;
}

// ------------------------------------------------------------------ invariants

const KNOWN_REASONS = new Set(['signup_bonus', 'rent', 'earn', 'earn_backup', 'backup_bonus', 'refund']);

async function settle(ctx) {
  // Every app catches up with the hub; hosts finish (final bill) and delete what they kept for ended rentals.
  for (const x of ctx.live()) {
    if (x.e.user) await x.e.freshSync().catch(() => {});
  }
  const ids = (await q(`select id, state from rentals where renter = any($1::uuid[])
                        or host_device = any($2::uuid[]) or standby_device = any($2::uuid[])`,
  [uuids(await scenarioUsers(ctx)), uuids(await scenarioDevices(ctx))])).rows;
  const ended = new Set(ids.filter((r) => FINAL.has(r.state)).map((r) => r.id));
  const leftovers = () => {
    const out = [];
    for (const x of ctx.live()) {
      const h = x.e.hostRole;
      if (!h) continue;
      for (const id of h.vms.keys()) if (ended.has(id)) out.push(`${x.role} still runs a mini-PC for ended rental ${short(id)}`);
      for (const id of h.store ? h.store.rentals() : []) if (ended.has(id)) out.push(`${x.role} still keeps files of ended rental ${short(id)}`);
      for (const sub of ['vm-backups', 'vms']) {
        let names = [];
        try {
          names = fs.readdirSync(x.e.profile.path(sub));
        } catch {
          names = [];
        }
        for (const name of names) if (ended.has(name.replace(/\.json$/, ''))) out.push(`${x.role} has ${sub}\\${name} of an ended rental`);
      }
    }
    return out;
  };
  const until = Date.now() + 20000;
  let left = leftovers();
  while (left.length && Date.now() < until) {
    for (const x of ctx.live()) if (x.e.user) poke(x);
    await sleep(500);
    left = leftovers();
  }
  for (const l of left) ctx.check(false, `leftover: ${l}`);
}

async function scenarioUsers(ctx) {
  const prefix = `${ctx.tag}-`.toLowerCase();
  return (await q("select id from auth.users where provider = 'dev' and provider_sub like $1", [`${prefix}%`])).rows.map((r) => r.id);
}

async function scenarioDevices(ctx) {
  const users = await scenarioUsers(ctx);
  return (await q('select id from devices where owner = any($1::uuid[])', [uuids(users)])).rows.map((r) => r.id);
}

async function checkInvariants(ctx) {
  const fee = hubInfo.fee;
  const users = await scenarioUsers(ctx);
  const userSet = new Set(users);
  const devices = (await q('select id, owner from devices where owner = any($1::uuid[])', [uuids(users)])).rows;
  const devIds = devices.map((d) => d.id);
  const rentals = (await q(`select * from rentals where renter = any($1::uuid[]) or host_device = any($2::uuid[])
                            or standby_device = any($2::uuid[]) order by created_at`, [uuids(users), uuids(devIds)])).rows;
  const rentalIds = new Set(rentals.map((r) => r.id));
  const offers = (await q('select * from offers where device_id = any($1::uuid[])', [uuids(devIds)])).rows;
  const ledger = (await q('select * from ledger where user_id = any($1::uuid[]) order by id', [uuids(users)])).rows;
  const profiles = (await q('select * from profiles where id = any($1::uuid[])', [uuids(users)])).rows;
  const reports = new Map((await q(`select rental_id, count(*) filter (where cost_micro > 0)::int as n, coalesce(sum(cost_micro), 0)::bigint as cost
                                    from usage_reports where rental_id = any($1::uuid[]) group by rental_id`, [uuids([...rentalIds])])).rows
    .map((r) => [r.rental_id, { n: Number(r.n), cost: Number(r.cost) }]));
  const facts = { users: users.length, devices: devIds.length, offers: offers.length, rentals: rentals.length, ledgerRows: ledger.length,
    paid: 0, hostsGot: 0, backupGot: 0, platformFee: 0, hoursUsed: 0 };

  for (const r of rentals) {
    const tag = `rental ${short(r.id)} (${r.kind}, ${r.pay_with})`;
    if (!userSet.has(r.renter)) ctx.check(false, `${tag}: a renter from outside this scenario used its PC`);
    ctx.check(FINAL.has(r.state), `${tag}: not ended properly, still ${r.state}`);
    if (FINAL.has(r.state)) ctx.check(!!r.ended_at && !!r.end_reason, `${tag}: ${r.state} without ended_at/end_reason`);
    const allowed = ctx.expect.get(r.id);
    if (allowed) ctx.check(allowed.includes(`${r.state}:${r.end_reason}`), `${tag}: ended as ${r.state}:${r.end_reason}, expected ${allowed.join(' or ')}`);
    const rows = ledger.filter((l) => l.rental_id === r.id);
    const sum = (f) => rows.filter(f).reduce((s, l) => s + Number(l.delta_micro), 0);
    const plat = (l) => (l.currency || 'platform') === 'platform';
    // (hub v15: storage days the host did not keep the copy come back as 'refund')
    const R = -sum((l) => plat(l) && (l.reason === 'rent' || l.reason === 'refund') && l.user_id === r.renter);
    const H = sum((l) => plat(l) && l.reason === 'earn');
    const B = sum((l) => plat(l) && l.reason === 'earn_backup');
    const C = Number(r.charged_micro);
    const rep = reports.get(r.id) || { n: 0, cost: 0 };
    if (r.pay_with === 'cash_hours') {
      const U = -sum((l) => l.currency === 'cash_hours' && l.reason === 'rent');
      ctx.check(C === 0 && R === 0 && H === 0 && B === 0, `${tag}: a Bonus-hours rental moved credits (charged ${C}, paid ${R}, host ${H}, backup ${B})`);
      ctx.check(U === Number(r.hours_used_milli) && U >= 0, `${tag}: hours used ${r.hours_used_milli} but the ledger says ${U}`);
      facts.hoursUsed += U;
      continue;
    }
    ctx.check(R === C, `${tag}: charged ${C} but the renter's ledger says ${R}`);
    if (r.kind === 'storage') {
      const once = Math.floor(Number(r.spec.gb) * Number(r.prices.gb ?? Number(r.prices.gb_day) * 10));
      if (r.storage_period_at == null) {
        // paid once for good (before hub v15)
        ctx.check(C === once, `${tag}: storage charged ${C}, ${r.spec.gb} GB once costs ${once}`);
        ctx.check(H === Math.floor(C * (1 - fee)), `${tag}: the storage host got ${H} of ${C}, expected ${Math.floor(C * (1 - fee))}`);
      } else {
        // hub v15: paid for 30 days at a time; the host got 1/30 of its part per day it kept the copy, the rest came back
        const periods = rows.filter((l) => plat(l) && l.reason === 'rent' && l.user_id === r.renter).length;
        const days = Number(r.storage_days_paid);
        const part = Math.floor(once * (1 - fee));
        ctx.check(C === once * periods - Math.floor(once * (30 - days) / 30),
          `${tag}: storage charged ${C} for ${periods} x 30 days (${days} days of the last one kept), ${r.spec.gb} GB costs ${once}`);
        ctx.check(H === part * (periods - 1) + Math.floor(part * days / 30),
          `${tag}: the storage host got ${H}, expected ${days}/30 of ${part} (+ ${periods - 1} whole 30 days)`);
      }
    } else {
      ctx.check(C === rep.cost, `${tag}: charged ${C} but the usage reports add up to ${rep.cost}`);
    }
    const F = R - H - B;
    const n = rep.n + (r.kind === 'storage' ? 1 : 0);
    ctx.check(F >= 0, `${tag}: hosts got more (${H} + ${B}) than the renter paid (${R})`);
    // hub v17: the backup host gets 12.5% of the PC's price (_backup_pay) out of the 15% on top; the fee keeps the rest
    const own = R - (B * BACKUP_EXTRA) / BACKUP_PAY; // what the renter paid for the PC alone
    ctx.check(H <= own * (1 - fee) + 1e-6, `${tag}: the host got ${H} of ${own}, more than ${(1 - fee) * 100}%`);
    ctx.check(H >= own * (1 - fee) - 2 * n - 1, `${tag}: the host got ${H} of ${own}, less than ${(1 - fee) * 100}% (minus rounding over ${n} bills)`);
    if (!r.backup) ctx.check(B === 0, `${tag}: no backup was paid for, but a backup host got ${B}`);
    else ctx.check(B <= R * (BACKUP_PAY / (1 + BACKUP_EXTRA)) + n, `${tag}: the backup host got ${B} of ${R}, more than ${BACKUP_PAY * 100}% of the PC's price`);
    for (const l of rows.filter((x) => plat(x) && (x.reason === 'earn' || x.reason === 'earn_backup'))) {
      ctx.check(l.user_id !== r.renter && userSet.has(l.user_id), `${tag}: ${l.reason} paid to ${l.user_id === r.renter ? 'the renter' : 'someone outside'}`);
    }
    if (r.state === 'denied') ctx.check(C === 0, `${tag}: a request that never started cost ${C}`);
    facts.paid += R;
    facts.hostsGot += H;
    facts.backupGot += B;
    facts.platformFee += F;
  }

  for (const o of offers) {
    ctx.check(zeroUsed(o.used), `offer ${short(o.id)} (${o.kind}) still has used ${JSON.stringify(o.used)}`);
  }

  for (const p of profiles) {
    const mine = ledger.filter((l) => l.user_id === p.id);
    const tag = `account ${p.display_name || short(p.id)}`;
    const plat = mine.filter((l) => (l.currency || 'platform') === 'platform');
    const counted = plat.filter((l) => !l.hold_state || l.hold_state === 'released').reduce((s, l) => s + Number(l.delta_micro), 0);
    const held = plat.filter((l) => l.hold_state === 'held').reduce((s, l) => s + Number(l.delta_micro), 0);
    const hours = mine.filter((l) => l.currency === 'cash_hours').reduce((s, l) => s + Number(l.delta_micro), 0);
    ctx.check(Number(p.credits_micro) >= 0 && Number(p.held_micro) >= 0 && Number(p.cash_hours_milli) >= 0,
      `${tag}: a negative balance (credits ${p.credits_micro}, held ${p.held_micro}, hours ${p.cash_hours_milli})`);
    ctx.check(Number(p.credits_micro) === counted, `${tag}: credits ${p.credits_micro} but the ledger adds up to ${counted}`);
    ctx.check(Number(p.held_micro) === held, `${tag}: ${p.held_micro} on hold but the ledger holds ${held}`);
    const given = ctx.cashGiven.get(p.id) || 0;
    const fromEarnings = Number(p.earned_micro) >= 500e6 ? ' (earned 500+ credits: Bonus hours from earnings have no ledger row)' : '';
    ctx.check(Number(p.cash_hours_milli) === given + hours, `${tag}: ${p.cash_hours_milli} milli-hours, but given ${given} + ledger ${hours}${fromEarnings}`);
    const spent = -plat.filter((l) => l.reason === 'rent' || l.reason === 'refund').reduce((s, l) => s + Number(l.delta_micro), 0);
    const earned = plat.filter((l) => l.reason === 'earn' || l.reason === 'earn_backup').reduce((s, l) => s + Number(l.delta_micro), 0);
    ctx.check(Number(p.spent_micro) === spent, `${tag}: spent_micro ${p.spent_micro} but its rent rows add up to ${spent}`);
    ctx.check(Number(p.earned_micro) === earned, `${tag}: earned_micro ${p.earned_micro} but its earn rows add up to ${earned}`);
    for (const l of mine) {
      ctx.check(KNOWN_REASONS.has(l.reason), `${tag}: unexpected ledger row ${l.reason} ${l.delta_micro}`);
      if (l.rental_id) ctx.check(rentalIds.has(l.rental_id), `${tag}: ledger row ${l.reason} for a rental of another scenario`);
    }
  }

  // The apps that are still open show every ended rental as stopped.
  for (const x of ctx.live()) {
    if (!x.e.user) continue;
    for (const r of rentals.filter((y) => y.renter === x.e.user.id && FINAL.has(y.state))) {
      const ui = uiRental(x, r.id);
      if (ui) ctx.check(FINAL.has(ui.state), `${x.role}'s app still shows ${short(r.id)} as ${ui.state} (hub: ${r.state})`);
    }
  }
  ctx.facts = facts;
}

// Sockets, servers and processes this process has open (timers are left out: some are unref'd on purpose).
function resources() {
  const counts = {};
  for (const t of process.getActiveResourcesInfo()) {
    if (/Timeout|Immediate|TTYWrap|FSReqCallback|FSReqPromise|GetAddrInfoReqWrap|StatWatcher|SignalWrap/.test(t)) continue;
    counts[t] = (counts[t] || 0) + 1;
  }
  return counts;
}

function tmpEntries() {
  try {
    return new Set(fs.readdirSync(os.tmpdir()));
  } catch {
    return new Set();
  }
}

function childProcesses() {
  if (process.platform !== 'win32') return [];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`],
  { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).filter((l) => !l.startsWith(`${r.pid} `));
}

async function checkLeftovers(ctx, base, tmpBefore) {
  const extra = () => {
    const now = resources();
    return Object.entries(now).filter(([t, n]) => n > (base[t] || 0)).map(([t, n]) => `${t} x${n - (base[t] || 0)}`);
  };
  const until = Date.now() + 10000;
  let left = extra();
  while (left.length && Date.now() < until) {
    await sleep(250);
    left = extra();
  }
  ctx.check(!left.length, `left open after every app closed: ${left.join(', ')}`);
  if (!KEEP) {
    try {
      fs.rmSync(ctx.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (e) {
      ctx.check(false, `the scenario's folder could not be deleted: ${e.message}`);
    }
    ctx.check(!fs.existsSync(ctx.root), 'the scenario\'s profile folder is gone');
  }
  const tmpNew = [...tmpEntries()].filter((n) => !tmpBefore.has(n));
  ctx.check(!tmpNew.length, `new temp folders/files: ${tmpNew.join(', ')}`);
}

// ------------------------------------------------------------------ running and reporting

const results = [];
const runInfo = { seed: SEED, started: new Date().toISOString(), node: process.version, pid: process.pid, out: OUT, strays: [] };
let CURRENT = null; // the scenario that is running

// An error nobody handled (the desktop app's engine/main.js only logs these; a headless engine, node engine/main.js,
// stops on an uncaught one). It counts against the scenario that is running.
function noteStray(kind, e) {
  const msg = `${kind}: ${String(e?.stack || e).split('\n').slice(0, 5).map((l) => l.trim()).join(' | ')}`;
  console.log(`  (${msg})`);
  if (CURRENT) CURRENT.check(false, msg);
  else runInfo.strays.push(msg);
}

function codeStamp() {
  try {
    const head = execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
    const st = execFileSync('git', ['-C', REPO, 'status', '--porcelain', '--', 'engine', 'supabase', 'hub-local'], { encoding: 'utf8', windowsHide: true });
    const diff = execFileSync('git', ['-C', REPO, 'diff', 'HEAD', '--', 'engine', 'supabase', 'hub-local'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
    const sha = crypto.createHash('sha256').update(`${st}\n----\n${diff}`).digest('hex').slice(0, 12);
    return `${head}+${sha}${st.trim() ? ` (${st.trim().split(/\r?\n/).length} changed file(s) in engine/supabase/hub-local)` : ' (clean)'}`;
  } catch (e) {
    return `unknown (${e.message})`;
  }
}

async function runScenario(sc, attempt) {
  const ctx = new Ctx(sc, attempt);
  CURRENT = ctx;
  fs.mkdirSync(ctx.root, { recursive: true });
  ctx.log(`scenario ${sc.id} ${sc.group} #${sc.k} "${sc.variant}" attempt ${attempt}, seed ${SEED}`);
  ctx.log(`params ${JSON.stringify(sc.p)}`);
  await ensureHub();
  await isolate();
  const tmpBefore = tmpEntries();
  const base = resources();
  const at = new Date();
  // How long this process could not run its timers (blocked event loop, or the PC too busy to give it CPU time).
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let error = null;
  let done = false;
  const body = (async () => {
    try {
      await GROUPS[sc.group].run(ctx, sc.p);
    } catch (e) {
      error = e;
    } finally {
      done = true;
    }
  })();
  let timer;
  await Promise.race([body, new Promise((r) => { timer = setTimeout(r, SCENARIO_MS); })]);
  clearTimeout(timer);
  if (!done) {
    error = new Error(`the scenario took longer than ${SCENARIO_MS / 1000} s`);
    ctx.aborted = true;
    await Promise.race([body, sleep(20000)]);
  }
  if (error) {
    ctx.failures.unshift(`FAILED: ${error.message}`);
    ctx.log(`ERROR ${error.stack || error.message}`);
  }
  const mark = ctx.failures.length;
  ctx.aborted = false;
  try {
    await settle(ctx);
    await checkInvariants(ctx);
  } catch (e) {
    ctx.check(false, `the invariant check could not run: ${e.message}`);
  }
  for (const x of ctx.ents) await stopEngine(x);
  await checkLeftovers(ctx, base, tmpBefore);
  CURRENT = null;
  if (error && ctx.failures.length > mark) {
    for (let i = mark; i < ctx.failures.length; i += 1) ctx.failures[i] = `(after the failure) ${ctx.failures[i]}`;
  }
  const secs = (Date.now() - at.getTime()) / 1000;
  lag.disable();
  const stallMs = Math.round(lag.max / 1e6);
  if (stallMs > 2000) ctx.log(`NOTE: this process stalled for up to ${(stallMs / 1000).toFixed(1)} s at once (busy PC or blocked event loop)`);
  const logFile = path.join(LOGS, `${sc.id}-${sc.group}-a${attempt}.log`);
  fs.writeFileSync(logFile, [...ctx.lines, '', `RESULT: ${ctx.failures.length ? 'FAIL' : 'PASS'} in ${secs.toFixed(1)} s`,
    ...ctx.failures.map((f) => `  - ${f}`), `facts: ${JSON.stringify(ctx.facts)}`, ''].join('\n'));
  const res = { n: sc.n, id: sc.id, group: sc.group, variant: sc.variant, attempt, ok: !ctx.failures.length, secs: Number(secs.toFixed(1)),
    stallMs, at: at.toISOString(), failures: ctx.failures, facts: ctx.facts, log: logFile, hub: hubInfo?.setupSha };
  fs.appendFileSync(path.join(OUT, 'results.jsonl'), `${JSON.stringify(res)}\n`);
  results.push(res);
  return res;
}

function writeReport(final = false) {
  const first = results.filter((r) => r.attempt === 1);
  const byGroup = new Map();
  for (const r of first) {
    const g = byGroup.get(r.group) || { pass: 0, fail: 0, secs: 0 };
    if (r.ok) g.pass += 1;
    else g.fail += 1;
    g.secs += r.secs;
    byGroup.set(r.group, g);
  }
  const lines = [];
  lines.push(`FastCompute rent-many: ${final ? 'FINISHED' : 'RUNNING'} (updated ${new Date().toISOString()})`);
  lines.push(`seed ${runInfo.seed}  (replay: node scripts/dev.mjs node scripts/rent-many.js --seed ${runInfo.seed} [--only N,..])`);
  lines.push(`started ${runInfo.started}${runInfo.ended ? `, ended ${runInfo.ended}` : ''}; node ${runInfo.node}; pid ${runInfo.pid}`);
  lines.push(`code at start: ${runInfo.codeStart}${runInfo.codeEnd ? `\ncode at end:   ${runInfo.codeEnd}` : ''}`);
  lines.push(`hub: every hub of this run used setup.sql as it was at the start (sha ${SETUP_SHA}); platform fee ${hubInfo?.fee}`
    + `${runInfo.setupEnd ? `; the file is now ${runInfo.setupEnd}${runInfo.setupEnd === SETUP_SHA ? ' (unchanged)' : ' (CHANGED during the run)'}` : ''}`);
  lines.push('');
  const pass = first.filter((r) => r.ok).length;
  lines.push(`TOTAL: ${first.length} scenario(s) run${runInfo.planned ? ` of ${runInfo.planned} planned` : ''}: ${pass} passed, ${first.length - pass} failed`);
  lines.push('');
  lines.push('group       pass  fail   seconds');
  for (const [g, x] of byGroup) lines.push(`${g.padEnd(10)} ${String(x.pass).padStart(5)} ${String(x.fail).padStart(5)} ${x.secs.toFixed(0).padStart(9)}`);
  const failed = first.filter((r) => !r.ok);
  if (failed.length) {
    lines.push('');
    lines.push('FAILURES (first run), with reruns:');
    for (const f of failed) {
      const again = results.filter((r) => r.id === f.id && r.attempt > 1);
      const verdict = !again.length ? 'not rerun yet' : again.some((r) => r.ok) ? `FLAKY (rerun: ${again.map((r) => (r.ok ? 'pass' : 'fail')).join(', ')})`
        : `REPEATS (rerun: ${again.map((r) => (r.ok ? 'pass' : 'fail')).join(', ')})`;
      lines.push(`- ${f.id} ${f.group} "${f.variant}" at ${f.at}: ${verdict}${f.stallMs > 2000 ? ` (this process stalled up to ${(f.stallMs / 1000).toFixed(1)} s at once)` : ''}`);
      for (const m of f.failures.slice(0, 12)) lines.push(`    ${m}`);
      if (f.failures.length > 12) lines.push(`    ... ${f.failures.length - 12} more`);
      lines.push(`    log: ${f.log}`);
      for (const a of again.filter((r) => !r.ok)) {
        lines.push(`    rerun ${a.attempt}: ${a.failures.slice(0, 3).join(' | ')} (log ${a.log})`);
      }
    }
  }
  if (runInfo.processes) {
    lines.push('');
    lines.push(`child processes left at the end: ${runInfo.processes.length ? runInfo.processes.join('; ') : 'none'}`);
  }
  if (runInfo.strays.length) {
    lines.push('');
    lines.push('errors nobody handled while no scenario ran:');
    for (const s of runInfo.strays.slice(0, 20)) lines.push(`  ${s}`);
  }
  const money = first.reduce((s, r) => ({
    paid: s.paid + (r.facts?.paid || 0), hosts: s.hosts + (r.facts?.hostsGot || 0), backup: s.backup + (r.facts?.backupGot || 0),
    fee: s.fee + (r.facts?.platformFee || 0), hours: s.hours + (r.facts?.hoursUsed || 0), rentals: s.rentals + (r.facts?.rentals || 0),
  }), { paid: 0, hosts: 0, backup: 0, fee: 0, hours: 0, rentals: 0 });
  lines.push('');
  lines.push(`money over all scenarios: ${money.rentals} rentals; renters paid ${money.paid / 1e6} credits = hosts ${money.hosts / 1e6} + backup hosts `
    + `${money.backup / 1e6} + platform fee ${money.fee / 1e6}; Bonus hours used ${money.hours / 1000}`);
  lines.push(`results: ${path.join(OUT, 'results.jsonl')}; logs: ${LOGS}`);
  fs.writeFileSync(path.join(OUT, 'REPORT.txt'), `${lines.join('\r\n')}\r\n`);
}

function parseOnly(s) {
  if (!s) return null;
  const set = new Set();
  for (const part of s.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2] || m[1]);
    for (let i = a; i <= b; i += 1) set.add(i);
  }
  return set;
}

async function main() {
  fs.mkdirSync(LOGS, { recursive: true });
  fs.mkdirSync(WORK, { recursive: true });
  fs.mkdirSync(process.env.FASTCOMPUTE_IMAGES, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });
  runInfo.codeStart = codeStamp();
  const only = parseOnly(arg('only', ''));
  const groups = arg('group', '') ? new Set(arg('group', '').split(',')) : null;
  const list = buildScenarios().filter((s) => (!only || only.has(s.n)) && (!groups || groups.has(s.group)));
  runInfo.planned = list.length;
  console.log(`rent-many: seed ${SEED}, ${list.length} scenario(s), out ${OUT}`);
  console.log(`code: ${runInfo.codeStart}`);
  process.on('unhandledRejection', (e) => noteStray('unhandled rejection', e));
  process.on('uncaughtException', (e) => noteStray('uncaught exception', e));
  let i = 0;
  for (const sc of list) {
    i += 1;
    const res = await runScenario(sc, 1);
    console.log(`[${new Date().toTimeString().slice(0, 8)}] ${i}/${list.length} ${sc.id} ${sc.group.padEnd(8)} ${String(sc.variant).padEnd(28)} `
      + `${res.ok ? 'PASS' : 'FAIL'} ${res.secs}s${res.stallMs > 2000 ? ` (stalled ${(res.stallMs / 1000).toFixed(1)}s)` : ''}${res.ok ? '' : `  ${res.failures[0]}`}`);
    writeReport();
  }
  for (let a = 2; a <= 1 + RERUNS; a += 1) {
    const todo = list.filter((sc) => {
      const mine = results.filter((r) => r.id === sc.id);
      return mine.some((r) => !r.ok) && !mine.some((r) => r.attempt > 1 && r.ok) && mine.length < a;
    });
    for (const sc of todo) {
      const res = await runScenario(sc, a);
      console.log(`  rerun ${a} ${sc.id} ${sc.group} "${sc.variant}": ${res.ok ? 'PASS' : 'FAIL'} ${res.secs}s${res.ok ? '' : `  ${res.failures[0]}`}`);
      writeReport();
    }
  }
  if (HUB) await HUB.close().catch(() => {});
  HUB = null;
  runInfo.processes = childProcesses();
  runInfo.ended = new Date().toISOString();
  runInfo.codeEnd = codeStamp();
  runInfo.setupEnd = crypto.createHash('sha256').update(realReadFileSync(SETUP_PATH)).digest('hex').slice(0, 12);
  if (!KEEP) fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  writeReport(true);
  const first = results.filter((r) => r.attempt === 1);
  console.log(`\nDONE: ${first.filter((r) => r.ok).length}/${first.length} passed; report ${path.join(OUT, 'REPORT.txt')}`);
  return first.every((r) => r.ok) ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => {
  console.error(`rent-many crashed: ${e.stack || e.message}`);
  try {
    writeReport(true);
  } catch {
    // best effort
  }
  process.exit(2);
});
