'use strict';
// Real-app check: two FastCompute windows on this PC ("test-alice" hosts, "test-bob" rents), driven by
// clicking the actual UI like a person would. Saves screenshots of every step.
//   node scripts/dev.mjs node scripts/app-e2e.js [--out <folder>] [--tor] [--relay <this PC's LAN IP>|auto] [--router-blocks]
//     [--router-port] [--private-switch] [--no-gpu] [--gpu-curl]
//   node scripts/dev.mjs node scripts/app-e2e.js --gpu-only [--out <folder>]
// --gpu-only: disposable profiles and an in-memory loopback hub. Check Cancel and Continue, rent just the
// graphics card, run two jobs and check their bill. No Windows setup, mini-PC or update checks.
// --relay: Bob reaches Alice's mini-PC through the private relay (a local TURN server, node-turn, test-only: see
// scripts/test-turn.js). The test starts the local hub itself and turns the relay on there (admin_set_relay).
// The graphics card: Alice also shares her GPU, and Bob puts her mini-PC and her GPU in My cart and presses Assemble
// (one computer). --gpu-curl: Bob also uses that GPU from inside the mini-PC (curl gpu.fastcompute.internal in his
// terminal). --no-gpu: no GPU at all (Bob rents the mini-PC with Rent now, as before).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const { startTestRouter } = require('./test-router');
const { readRoutes } = require('../engine/net/portmap');

const ROOT = path.join(__dirname, '..');
const GPU_ONLY = process.argv.includes('--gpu-only');
const DEV = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const RUN = GPU_ONLY && path.join(os.tmpdir(), `fc-app-e2e-${require('node:crypto').randomUUID()}`);
const DATA = RUN ? path.join(RUN, 'FastCompute') : DEV;
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? process.argv[outArg + 1] : RUN ? path.join(RUN, 'shots') : path.join(os.tmpdir(), 'fastcompute-app-e2e');
const TOR = process.argv.includes('--tor');
const relayArg = process.argv.indexOf('--relay');
const RELAY_IP = relayArg > 0 ? process.argv[relayArg + 1] : null;
// --router-blocks: Bob's direct line to Alice fails like behind a strict router (test-only switch in net/relay.js), so
// his tunnels must go through Alice's backup Tor address. --private-switch: both start with Private mode off, then turn
// "Hide my IP" on in Settings while the app runs (Alice while she shares: the V0.0.2.0 bug), and Bob rents through Tor.
// Both use the real app's ways in (no FASTCOMPUTE_TRANSPORT: the direct line plus the backup Tor address).
const ROUTER_BLOCKS = process.argv.includes('--router-blocks');
// --router-port: the same strict router on Bob's side, but Alice's router opens her direct line's port when asked
// (scripts/test-router.js: a UPnP router on this PC that really forwards the port; FASTCOMPUTE_TEST_IGD). Bob must reach
// her on the direct line through that port only, and the port must close again when the rental ends.
const ROUTER_PORT = process.argv.includes('--router-port');
const PRIVATE_SWITCH = process.argv.includes('--private-switch');
// Private mode on both test PCs for --tor and --relay (Tor, or the relay that hides IPs); off otherwise, so Bob reaches
// Alice on the direct line (the default since V0.0.2.0).
const PRIVATE = TOR || !!RELAY_IP;
const REAL_WAYS = TOR || ROUTER_BLOCKS || PRIVATE_SWITCH;
const SLOW = REAL_WAYS; // Tor: slower set-up and typing
const WAY = GPU_ONLY ? 'tcp' : RELAY_IP ? 'relay' : REAL_WAYS ? 'tor' : 'direct';
// Turned off during the run when Alice's app says this PC can't share its graphics card.
let GPU = !process.argv.includes('--no-gpu');
const GPU_CURL = process.argv.includes('--gpu-curl');
let gpuSkipped = '';
let testRouter = null; // --router-port
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!GPU_ONLY) fs.mkdirSync(OUT, { recursive: true });

async function launch(profile, apps) {
  const deps = process.env.FASTCOMPUTE_DEPS || path.join(DEV, 'dev', 'node_modules');
  const exe = path.join(deps, 'electron', 'dist', 'electron.exe');
  const settings = path.join(DATA, 'profiles', profile, 'settings.json');
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(settings, 'utf8'));
  } catch {}
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ ...saved, privateMode: PRIVATE, privacyVersion: 2 }, null, 2));
  const env = { ...process.env, FASTCOMPUTE_HUB: 'local' };
  delete env.FASTCOMPUTE_TEST_ROUTER_BLOCKS;
  delete env.FASTCOMPUTE_TEST_IGD;
  if (!REAL_WAYS) env.FASTCOMPUTE_TRANSPORT = 'tcp';
  if ((ROUTER_BLOCKS || ROUTER_PORT) && profile === 'test-bob') env.FASTCOMPUTE_TEST_ROUTER_BLOCKS = '1';
  if (ROUTER_PORT && profile === 'test-alice') env.FASTCOMPUTE_TEST_IGD = testRouter.url;
  // Test-only switches: keep painting windows that are covered by the other test window (screenshots).
  const args = [ROOT, `--profile=${profile}`, '--force-device-scale-factor=1',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion'];
  if (GPU_ONLY) {
    delete env.FASTCOMPUTE_HUB; // "local" forces port 8787 instead of this run's private hub in config.json.
    delete env.FASTCOMPUTE_OS_STORAGE;
    Object.assign(env, {
      LOCALAPPDATA: RUN, APPDATA: RUN, TEMP: RUN, TMP: RUN, FASTCOMPUTE_ROOT: DATA, NODE_PATH: deps,
      FASTCOMPUTE_VENDOR: env.FASTCOMPUTE_VENDOR || path.join(DEV, 'vendor'), FASTCOMPUTE_PREPARE_IMAGES: '0',
      FASTCOMPUTE_IMAGES: path.join(DATA, 'images'), FASTCOMPUTE_DOWNLOADS: path.join(DATA, 'downloads'),
    });
    args.push(`--user-data-dir=${path.join(DATA, 'electron', profile)}`, '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost');
  }
  const app = await electron.launch({ executablePath: exe, args, env, timeout: 90000 });
  apps?.push(app);
  const page = await app.firstWindow();
  page.on('pageerror', (e) => console.log(`  [${profile}] pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [${profile}] console.error: ${m.text()}`);
  });
  await page.setViewportSize({ width: 1100, height: 760 }).catch(() => {});
  return { app, page, profile };
}

const shot = async (w, name) => {
  try {
    await w.page.screenshot({ path: path.join(OUT, `${name}.png`), timeout: 15000 });
  } catch (e) {
    console.log(`  [${stamp()}] (screenshot ${name} skipped: ${e.message.split('\n')[0]})`);
    return;
  }
  console.log(`  [${stamp()}] screenshot ${name}.png`);
};

async function waitFor(w, fn, arg, ms, what) {
  try {
    return await w.page.waitForFunction(fn, arg, { timeout: ms, polling: 250 });
  } catch (e) {
    await shot(w, `FAIL-${w.profile}`);
    throw new Error(`[${w.profile}] timed out waiting for ${what}`);
  }
}
// waitFor that returns what fn returned (a JSON value).
const waitValue = async (w, fn, arg, ms, what) => (await waitFor(w, fn, arg, ms, what)).jsonValue();

async function click(w, sel, ms = 20000) {
  await w.page.locator(sel).first().click({ timeout: ms });
}

// Terms and Privacy through the real dialog: pick "I am 18 or older" and press Agree (sign-in or blocking dialog).
async function agreeTerms(w, what) {
  await waitFor(w, () => !!document.querySelector('.dialog-terms #btn-terms-agree'), null, 30000, `the Terms dialog (${what})`);
  if (!(await w.page.evaluate(() => document.querySelector('.dialog-terms #btn-terms-agree').disabled))) throw new Error('Agree should be off until an age choice is picked');
  await click(w, 'label[for="terms-age-adult"]');
  await click(w, '.dialog-terms #btn-terms-agree');
  await waitFor(w, () => !document.querySelector('.dialog-terms:not(.leaving)') || !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-terms'), null, 30000, `the Terms dialog to close (${what})`);
  console.log(`  [${stamp()}] ${w.profile}: agreed to the Terms (${what})`);
}
// The FastCompute rules through the real dialog, before a PC starts.
async function agreeRules(w) {
  await waitFor(w, () => !!document.querySelector('#btn-rules-agree'), null, 30000, 'the rules dialog');
  const title = await w.page.locator('.dialog-rules .dialog-title').innerText();
  await click(w, '#btn-rules-agree');
  console.log(`  [${stamp()}] ${w.profile}: agreed to "${title}"`);
}
// The host rules through the real dialog, before a share is turned on.
async function agreeHost(w) {
  await waitFor(w, () => !!document.querySelector('.dialog-host #btn-host-agree'), null, 30000, 'the host rules dialog');
  const title = await w.page.locator('.dialog-host .dialog-title').innerText();
  const bullets = await w.page.locator('.dialog-host #host-text li').count();
  if (!bullets) throw new Error('The host rules dialog shows no rules');
  await click(w, '.dialog-host #btn-host-agree');
  await waitFor(w, () => !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-host'), null, 30000, 'the host rules dialog to close');
  console.log(`  [${stamp()}] ${w.profile}: agreed to "${title}" (${bullets} rules)`);
}

async function signIn(w, name) {
  await waitFor(w, () => !document.body.classList.contains('is-loading'), null, 60000, 'the app to load');
  if (GPU_ONLY) {
    await waitFor(w, () => window.FC?.state?.hub?.connected, null, 30000, 'the local test hub');
    const fresh = await w.page.evaluate(() => !FC.isMock && FC.state.hub.mode === 'local' && !FC.state.user && !FC.state.accounts.length);
    assert.ok(fresh, 'the GPU test requires the real app and a fresh local profile');
  }
  // A saved account signs in again by itself at start (the account row says "Switching…" until then).
  await waitFor(w, () => ['#credits-pill', '#btn-test-login'].some((sel) => {
    const el = document.querySelector(sel);
    return !!el && el.getClientRects().length > 0;
  }), null, 90000, 'signed in, or the test login');
  await sleep(1500);
  const already = await w.page.evaluate(() => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0);
  if (!already) {
    await click(w, '#btn-test-login');
    await w.page.locator('#test-login-name').fill(name);
    await click(w, '#btn-test-login-go');
    await agreeTerms(w, 'test login');
    await waitFor(w, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0, null, 30000, 'sign-in');
  }
  const accounts = await onlyAccount(w, name);
  // An account that has not agreed to this version gets the Terms as a dialog that can't be closed.
  if (await w.page.evaluate(() => !!(window.FC.state && window.FC.state.legal && window.FC.state.legal.termsNeeded))) {
    await agreeTerms(w, 'blocking, this account had not agreed yet');
    await waitFor(w, () => window.FC.state?.legal?.termsNeeded === false, null, 30000, 'termsNeeded to be false');
  }
  const credits = await w.page.locator('#credits-pill').innerText();
  console.log(`  [${stamp()}] ${w.profile} ${already ? 'was already' : ''} signed in as ${accounts.user}, credits pill: ${credits.replace(/\s+/g, ' ')}`);
  await settle(w);
}

// Popups the app may show by itself after start: What's new (after an update), a newer version (Later), and the host
// rules for sharing from before they existed (state.legal.hostNeeded: agree through the real dialog).
async function settle(w) {
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const what = await w.page.evaluate(() => {
      const shown = (sel) => { const el = document.querySelector(sel); return !!el && el.getClientRects().length > 0; };
      if (shown('.dialog-whats-new #btn-whats-new-ok')) return 'whatsnew';
      if (shown('.dialog-update #btn-update-later')) return 'update';
      if (shown('.dialog-host #btn-host-agree')) return 'host';
      return '';
    });
    if (what === 'whatsnew') {
      console.log(`  [${stamp()}] ${w.profile}: "${(await w.page.locator('.dialog-whats-new .dialog-title').innerText()).trim()}" -> OK`);
      await click(w, '#btn-whats-new-ok');
    } else if (what === 'update') {
      console.log(`  [${stamp()}] ${w.profile}: "${(await w.page.locator('.dialog-update .dialog-title').innerText()).trim()}" -> Later`);
      await click(w, '#btn-update-later');
    } else if (what === 'host') {
      console.log(`  [${stamp()}] ${w.profile}: sharing waits for the host rules (hostNeeded)`);
      await agreeHost(w);
      await waitFor(w, () => window.FC.state?.legal?.hostNeeded !== true, null, 30000, 'hostNeeded to be false');
    } else {
      await sleep(400);
      continue;
    }
    await sleep(500);
  }
}

// A failed earlier run can leave another account current or saved in a test profile: make `name` the current
// account and remove the others from this test PC.
async function onlyAccount(w, name) {
  const res = await w.page.evaluate(async (nm) => {
    let s = await window.fc.call('app.getState');
    if (s.user && s.user.name !== nm) {
      const keep = (s.accounts || []).find((a) => a.name === nm);
      if (keep) await window.fc.call('auth.switchAccount', { id: keep.id });
      else await window.fc.call('auth.signInDev', { name: nm, acceptTerms: { version: s.legal && s.legal.termsVersion, ageGroup: 'adult' } });
    }
    s = await window.fc.call('app.getState');
    for (const a of s.accounts || []) if (!a.current) await window.fc.call('auth.forgetAccount', { id: a.id }).catch(() => {});
    s = await window.fc.call('app.getState');
    return { user: s.user && s.user.name, accounts: (s.accounts || []).map((a) => a.name) };
  }, name);
  if (res.user !== name) throw new Error(`[${w.profile}] expected ${name} to be signed in, got ${res.user}`);
  await waitFor(w, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0, null, 30000, 'the credits pill');
  return res;
}

// Ends leftovers from an earlier (failed) run: rentals, sharing, "Let people pay with Bonus hours" and the cart.
async function reset(w) {
  await w.page.evaluate(async () => {
    const s = await window.fc.call('app.getState');
    for (const r of s.rentals || []) {
      if (!['ended', 'out_of_credit', 'denied'].includes(r.state)) await window.fc.call('rental.end', { rentalId: r.id }).catch(() => {});
    }
    for (const kind of ['minipc', 'storage', 'gpu']) {
      if (s.sharing?.[kind]?.enabled) await window.fc.call('sharing.update', { kind, enabled: false }).catch(() => {});
      if (s.sharing?.[kind]?.acceptCashHours) await window.fc.call('sharing.update', { kind, acceptCashHours: false }).catch(() => {});
    }
    if (s.cart?.items?.length) await window.fc.call('cart.clear').catch(() => {});
  });
}

// Rent & Share has two tabs at the top: market (Rent) and share-pc (Share your PC).
async function rentView(w, view) {
  await click(w, '#tab-rent');
  await click(w, `#rent-view-${view}`);
}

// The local test hub, started here with the apps' own data (they use it instead of starting their own).
// Alice and Bob trade with each other, and since v14 the hub hides the offers of accounts that used the same PC: undo
// any link between them (older versions of this test signed Bob in on Alice's PC). Each run also sends 2 reports, and
// the hub takes 5 per account per hour: earlier runs' reports go, so runs can follow each other. Only this local
// test hub changes.
async function startTestHub() {
  const { startHub } = require('../hub-local/server');
  const hub = await startHub({ port: 8787, dataDir: path.join(DATA, 'hub-local', 'db') });
  const testers = "lower(p.email) in ('alice@local.test', 'bob@local.test')";
  const res = await hub.db.query(`delete from pc_code_users x using profiles p
    where p.id = x.user_id and ${testers}
      and exists (select 1 from pc_code_users y join profiles q on q.id = y.user_id
                  where y.code_hash = x.code_hash and y.user_id <> x.user_id and y.first_at < x.first_at
                    and lower(q.email) in ('alice@local.test', 'bob@local.test'))`);
  const n = res.affectedRows || 0;
  if (n) console.log(`  [${stamp()}] hub: Alice and Bob were linked (same PC): unlinked (${n})`);
  const old = await hub.db.query(`delete from support_tickets t using profiles p
    where p.id = t.user_id and ${testers} and t.created_at > now() - interval '1 hour'`);
  if (old.affectedRows) console.log(`  [${stamp()}] hub: removed ${old.affectedRows} report(s) of earlier test runs (5 per hour)`);
  return hub;
}

// --relay: a local TURN server, and the relay turned on at the hub. The IP must be this PC's own (home network) address;
// "auto" takes the default route's one. A wrong IP (DHCP gave the PC a new one) made a silent server that never answered.
async function startRelayTest(ip, hub) {
  if (ip === 'auto') {
    const [route] = await readRoutes();
    if (!route) throw new Error('--relay auto needs a network with a default route');
    ip = route.iface;
  }
  const mine = Object.values(os.networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);
  if (!mine.includes(ip)) throw new Error(`--relay ${ip} is not an address of this PC (it has ${mine.join(', ') || 'none'}); use --relay auto`);
  const { startTestTurn } = require('./test-turn');
  const turn = startTestTurn(ip);
  const servers = turn.servers;
  const set = (await hub.db.query("select admin_set_relay('static', null, null, $1::jsonb, null) as j", [JSON.stringify(servers)])).rows[0].j;
  console.log(`  [${stamp()}] relay: local TURN server on ${ip}:3478, hub says ${JSON.stringify(set)}`);
  return {
    async stop() {
      await hub.db.query("select admin_set_relay('off')").catch(() => {});
      turn.stop();
    },
  };
}

// Bob's app log says his tunnels to Alice all went the expected way (WAY: direct, relay or tor). --router-blocks: his
// first tunnel tried the direct line and then went through Tor.
function tunnelCheck() {
  const bobLog = path.join(DATA, 'logs', 'test-bob.log');
  const logStart = fs.existsSync(bobLog) ? fs.statSync(bobLog).size : 0;
  return () => {
    const text = fs.readFileSync(bobLog, 'utf8').slice(logStart);
    const locks = text.split(/\r?\n/).filter((l) => /tunnel lock:/.test(l));
    console.log(`  [${stamp()}] tunnels: ${locks.map((l) => l.replace(/^.*tunnel lock: /, '')).join(' | ') || 'no tunnel lock line'}`);
    const ways = locks.map((l) => (/ via (\w+)/.exec(l) || [])[1]);
    if (!ways.length) throw new Error('Bob\'s log has no tunnel lock line');
    if (ways.some((w) => w !== WAY)) throw new Error(`Bob's tunnels did not all go via ${WAY}: ${ways.join(', ')}`);
    if (ROUTER_BLOCKS) {
      const fell = text.split(/\r?\n/).find((l) => /direct line: .*using Tor instead/.test(l));
      if (!fell) throw new Error('Bob\'s log has no "direct line: ...; using Tor instead" line: the direct line was not tried first');
      console.log(`  [${stamp()}] ${fell.replace(/^.*?engine: /, '')}`);
    }
  };
}

// How Alice's PC can be reached, as the hub has it (the address renters get).
async function hubAddress(hub, email) {
  const r = await hub.db.query(`select d.address from devices d join profiles p on p.id = d.owner
    where lower(p.email) = $1 order by d.last_seen desc nulls last limit 1`, [email]);
  const a = r.rows[0]?.address;
  return (typeof a === 'string' ? JSON.parse(a) : a) || {};
}

async function waitHubAddress(hub, email, ok, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const a = await hubAddress(hub, email);
    if (ok(a)) return a;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: the hub has ${JSON.stringify(a)}`);
    await sleep(2000);
  }
}

// --private-switch: Settings > "Hide my IP" on while the app runs.
async function privateSwitch(w, who) {
  console.log(`=== [${stamp()}] ${who} turns on Hide my IP (Settings) while FastCompute runs`);
  await click(w, '#btn-settings');
  await waitFor(w, () => !!document.querySelector('#set-private'), null, 20000, 'the Settings window');
  if (await w.page.evaluate(() => document.querySelector('#set-private').getAttribute('aria-checked') === 'true')) {
    throw new Error(`${who}: Hide my IP should start off`);
  }
  await click(w, '#set-private');
  await waitFor(w, () => window.FC.state?.settings?.privateMode === true, null, 30000, 'Private mode on');
  await waitFor(w, () => window.FC.state?.privacy?.tor?.state === 'ready', null, 600000, 'Tor to be ready ("Your IP is hidden")');
  console.log(`  [${stamp()}] ${who}: ${(await w.page.locator('#set-private-status').innerText().catch(() => '')).replace(/\s+/g, ' ').trim()}`);
  await shot(w, `02c-${w.profile}-private-on`);
  await click(w, '.dialog-settings .dialog-x');
  await waitFor(w, () => !document.querySelector('.dialog-backdrop:not(.leaving)'), null, 30000, 'the settings to close');
}

// Alice's app log since the test started: no share that failed to listen (the V0.0.2.0 Private mode bug).
function listenCheck() {
  const log = path.join(DATA, 'logs', 'test-alice.log');
  const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
  return () => {
    const lines = fs.readFileSync(log, 'utf8').slice(start).split(/\r?\n/);
    const bad = lines.filter((l) => /cannot listen|listening at null|reading 'publish'/.test(l));
    for (const l of lines.filter((x) => /listening at|also reachable through Tor/.test(x))) console.log(`  [${stamp()}] alice: ${l.replace(/^.*?engine: /, '')}`);
    if (bad.length) throw new Error(`Alice's share failed to listen: ${bad.join(' | ')}`);
  };
}

// --router-port: Alice's app asked her (test) router to open her direct line's port, and Bob's tunnels really came
// in through it (the router forwarded packets both ways).
function routerPortCheck() {
  const log = path.join(DATA, 'logs', 'test-alice.log');
  const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
  return () => {
    const lines = fs.readFileSync(log, 'utf8').slice(start).split(/\r?\n/).filter((l) => /router: |router opened port|router closed port/.test(l));
    for (const l of lines) console.log(`  [${stamp()}] alice: ${l.replace(/^.*?engine: /, '')}`);
    if (!lines.some((l) => /direct line: the router opened port \d+ for \S+ \(UPnP\)/.test(l))) throw new Error('Alice\'s log has no "the router opened port" line');
    const s = testRouter.stats;
    console.log(`  [${stamp()}] test router: opened ${s.added.map((a) => `${a.ext} -> ${a.client}:${a.port}`).join(', ')}; packets in ${s.packetsIn}, out ${s.packetsOut}`);
    if (!s.packetsIn || !s.packetsOut) throw new Error('nothing came through the opened port');
  };
}

async function gpuOff(w, hub) {
  const off = await w.page.evaluate(async () => document.getElementById('share-gpu-toggle').getAttribute('aria-checked') === 'false'
    && FC.state.sharing.gpu.enabled === false && (await window.fc.call('app.getState')).sharing.gpu.enabled === false);
  assert.ok(off, 'both the graphics card switch and the engine must be off');
  assert.equal((await hub.db.query("select id from offers where kind = 'gpu' and active")).rows.length, 0, 'unexpected live GPU offer');
}

// Rent & Share > Share your PC > Graphics card: Alice turns it on (the host rules when asked) and waits until it is
// ready. Returns the graphics card's name, or null (and says why) when the card says this PC can't share its GPU.
async function shareGpu(w, hub) {
  console.log(`=== [${stamp()}] Alice shares her graphics card (Share your PC > Graphics card)`);
  const m = await waitValue(w, () => {
    const s = window.FC.state;
    return s && s.machine && s.machine.gpuSupported !== undefined ? { ok: s.machine.gpuSupported !== false, name: s.machine.gpuName || '' } : null;
  }, null, 90000, 'the graphics card check (the GPU card still says "Checking")');
  await w.page.locator('#share-gpu-toggle').scrollIntoViewIfNeeded();
  const card = await w.page.evaluate(() => {
    const no = document.getElementById('share-gpu-unsupported');
    return { name: document.getElementById('share-gpu-name')?.textContent || '', no: no && !no.hidden ? no.textContent : '',
      off: !!document.getElementById('share-gpu-toggle')?.disabled };
  });
  console.log(`  [${stamp()}] Alice's GPU card: "Your graphics card ${card.name}"`);
  if (!m.ok || card.no || card.off) {
    await shot(w, '02b-alice-gpu-unavailable');
    console.log(`  [${stamp()}] GPU sharing isn't available on this PC. The card says: "${card.no || card.name}"`);
    return null;
  }
  if (GPU_ONLY) {
    assert.equal(await w.page.locator('#share-gpu-time, #share-gpu-time-note').count(), 0);
    assert.equal(await w.page.evaluate(() => 'gpuTimePct' in FC.state.sharing.gpu), false);
  }
  await click(w, '#share-gpu-toggle');
  if (GPU_ONLY) {
    await w.page.locator('.dialog-backdrop:not(.leaving) .dialog-host #btn-host-cancel').waitFor();
    await gpuOff(w, hub);
    await shot(w, '01-gpu-host-rules');
    await click(w, '.dialog-backdrop:not(.leaving) #btn-host-cancel');
    await w.page.locator('#share-gpu-toggle:enabled[aria-checked="false"]').waitFor();
    await gpuOff(w, hub);
    console.log(`  [${stamp()}] Host rules Cancel: switch and engine off, no GPU offer`);
    await click(w, '#share-gpu-toggle');
  }
  // A share that is off needs the host rules first (the app asks every time; older engines may not ask).
  const asked = await waitValue(w, () => (document.querySelector('.dialog-backdrop:not(.leaving) .dialog-host #btn-host-agree') ? 'rules'
    : window.FC.state?.sharing?.gpu?.enabled ? 'on' : ''), null, 30000, 'the host rules, or GPU sharing to turn on');
  if (GPU_ONLY) {
    assert.equal(asked, 'rules', 'GPU sharing must wait for host consent');
    const intro = await w.page.locator('#host-intro').innerText();
    assert.match(intro, /short jobs.*extra priority.*keep using your PC.*slow down/);
    assert.doesNotMatch(intro, /\d+\s*%/);
    await gpuOff(w, hub);
    console.log(`  [${stamp()}] Before Agree: ${intro} Sharing is still off.`);
    await shot(w, '02a-gpu-host-consent');
  }
  if (asked === 'rules') await agreeHost(w);
  const ready = await waitValue(w, () => {
    const g = window.FC.state?.sharing?.gpu;
    if (!g || !g.enabled || !g.status) return null;
    if (g.status.kind === 'error' || g.status.kind === 'warn') return { bad: g.status.text };
    if (g.status.kind === 'busy') return null;
    const line = document.getElementById('share-gpu-busy')?.textContent || '';
    return /Sharing is off/.test(line) ? null : { status: g.status.text, line };
  }, null, SLOW ? 600000 : 120000, 'Alice\'s graphics card to be ready to share');
  if (ready.bad) {
    await shot(w, 'FAIL-alice-gpu');
    throw new Error(`GPU sharing did not start: ${ready.bad}`);
  }
  console.log(`  [${stamp()}] Alice shares ${m.name || 'her graphics card'}: ${ready.status} (${ready.line})`);
  await shot(w, '02b-alice-gpu-sharing');
  return m.name || card.name;
}

async function findGpuOffer(w, alias) {
  await click(w, '#rent-cat-gpu');
  const gpuOffer = w.page.locator('#rent-results .offer[data-kind="gpu"]:not(.is-offline)')
    .filter({ has: w.page.locator('.market-host', { hasText: `Host #${alias}` }) });
  for (let i = 0; i < 20 && !(await gpuOffer.count()); i++) {
    await sleep(3000);
    await click(w, '#rent-refresh').catch(() => {});
  }
  if (!(await gpuOffer.count())) {
    await shot(w, 'FAIL-bob');
    throw new Error(`Alice's graphics card (Host #${alias}) is not on Bob's Rent page (GPU)`);
  }
  const row = await gpuOffer.first().evaluate((el) => ['.market-spec', '.market-price'].map((s) => (el.querySelector(s)?.textContent || '').trim()).join(', '));
  console.log(`  [${stamp()}] Bob's Rent page (GPU): ${row}`);
  await shot(w, '03e-bob-market-gpu');
  return gpuOffer.first();
}

// Bob builds ONE computer in My cart: Alice's mini-PC (1 core, 1 GB, 10 GB, the same as the Rent window) and her
// remote GPU, then Assemble: choose short jobs, Build it anyway, Pick a system (Terminal), skip the reason, the rules.
async function buildComputer(w, pcOffer, alias) {
  const pcId = await pcOffer.first().getAttribute('data-offer');
  await pcOffer.first().locator('[data-act="add"]').click({ timeout: 20000 });
  await waitFor(w, () => !!document.querySelector('.dialog-cart-add #cart-add-confirm'), null, 20000, 'the Add to cart window');
  for (const [sel, v] of [['#cart-add-cores', '1'], ['#cart-add-ram', '1'], ['#cart-add-disk', '10']]) {
    await w.page.evaluate(([s, val]) => {
      const el = document.querySelector(s);
      if (!el || !Array.from(el.options).some((o) => o.value === val)) return;
      el.value = val;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, [sel, v]);
  }
  const est = await w.page.locator('#cart-add-estimate').innerText();
  await shot(w, '03d-bob-add-pc');
  await click(w, '#cart-add-confirm');
  await waitFor(w, (id) => window.FC.cartOf(window.FC.state).items.some((it) => it.kind === 'pc' && it.offerId === id), pcId, 30000, 'the PC in the cart');
  console.log(`  [${stamp()}] Add to cart: Alice's PC (${est.trim()})`);

  const gpuOffer = await findGpuOffer(w, alias);
  const gpuId = await gpuOffer.getAttribute('data-offer');
  await gpuOffer.locator('[data-act="add"]').click({ timeout: 20000 });
  await waitFor(w, (id) => window.FC.cartOf(window.FC.state).items.some((it) => it.kind === 'gpu' && it.offerId === id), gpuId, 30000, 'the graphics card in the cart');

  await click(w, '#tab-cart');
  await waitFor(w, () => !!document.querySelector('#cart-items .cart-item[data-kind="pc"]') && !!document.querySelector('#cart-items .cart-item[data-kind="gpu"]'), null, 20000, 'My cart with the PC and the graphics card');
  const cart = await w.page.evaluate(() => ({
    parts: Array.from(document.querySelectorAll('#cart-items .cart-item')).map((el) => `${el.querySelector('.cart-item-title')?.textContent}: ${el.querySelector('.cart-item-spec')?.textContent}`),
    perHour: document.getElementById('cart-per-hour')?.textContent || '',
    n: window.FC.cartOf(window.FC.state).items.length,
  }));
  console.log(`  [${stamp()}] My cart: ${cart.parts.join(' | ')}; ${cart.perHour}`);
  if (cart.n !== 2) throw new Error(`My cart should hold just the PC and the graphics card, not ${cart.n} parts`);
  await shot(w, '03f-bob-cart');
  await click(w, '#cart-assemble');
  await click(w, '#assemble-gpu-jobs');
  const first = await waitValue(w, () => (document.querySelector('.dialog-backdrop:not(.leaving) #assemble-anyway') ? 'small'
    : document.querySelector('.dialog-cart-system #assemble-build') ? 'pick' : ''), null, 30000, 'Assemble to answer');
  if (first === 'small') {
    const warns = await w.page.evaluate(() => Array.from(document.querySelectorAll('#assemble-warnings li')).map((li) => li.textContent));
    console.log(`  [${stamp()}] "Your computer is a bit small": ${warns.join(' ')} -> Build it anyway`);
    await click(w, '#assemble-anyway');
  }
  await waitFor(w, () => !!document.querySelector('.dialog-backdrop:not(.leaving) .dialog-cart-system #assemble-build'), null, 30000, 'Pick a system');
  if ((await w.page.getAttribute('#sys-terminal', 'aria-checked')) !== 'true') await click(w, '#sys-terminal');
  await shot(w, '03g-bob-pick-system');
  await click(w, '#assemble-build');
  await click(w, '#reason-skip');
  assert.match(await w.page.locator('#checkout-summary').innerText(), /short remote jobs only/);
  await shot(w, '03h-bob-rules');
  await agreeRules(w);
  return gpuId;
}

// Types a command in Bob's terminal followed by `; echo "[end $((n*n))]"`: only the shell prints that sum ("[end 64]";
// the typed line shows $((8*8))), so it says the command is done. Waits for it, or for `want` (a pattern) to show
// first. Logs and returns the lines the command printed.
async function termRun(w, cmd, n, ms, want) {
  const end = `[end ${n * n}]`;
  const tail = `$((${n}*${n}))]"`;
  const text = () => w.page.evaluate(() => (window.FC.terminalText ? window.FC.terminalText() : ''));
  const linesOf = (all) => {
    const at = all.lastIndexOf(tail);
    const nl = at < 0 ? -1 : all.indexOf('\n', at);
    const after = at < 0 ? all.split('\n').slice(-12).join('\n') : nl < 0 ? '' : all.slice(nl + 1);
    const stop = after.indexOf(end);
    return (stop < 0 ? after : after.slice(0, stop)).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  };
  const started = Date.now();
  await w.page.locator('#term-host .xterm-helper-textarea').focus();
  await w.page.keyboard.type(`${cmd}; echo "[end $((${n}*${n}))]"\n`, { delay: 15 });
  let seen;
  try {
    seen = await waitValue(w, (a) => {
      const flat = (window.FC.terminalText ? window.FC.terminalText() : '').replace(/\n/g, '');
      if (flat.includes(a.end)) return 'end';
      return a.want && new RegExp(a.want, 'i').test(flat) ? 'want' : '';
    }, { end, want }, ms, `the answer to "${cmd}"`);
  } catch (e) {
    console.log(`  [${stamp()}] ${cmd}: no answer in ${Math.round(ms / 1000)} s. The terminal shows:`);
    for (const l of linesOf(await text())) console.log(`  [${stamp()}]   | ${l}`);
    await w.page.keyboard.press('Control+C').catch(() => {});
    throw e;
  }
  // The rest of the answer (after the line we waited for).
  if (seen === 'want') await w.page.waitForFunction((x) => (window.FC.terminalText ? window.FC.terminalText() : '').replace(/\n/g, '').includes(x), end, { timeout: 15000, polling: 250 }).catch(() => {});
  const lines = linesOf(await text());
  console.log(`  [${stamp()}] ${cmd} (${((Date.now() - started) / 1000).toFixed(1)} s):`);
  for (const l of lines) console.log(`  [${stamp()}]   | ${l}`);
  return lines;
}

// The graphics card is a part of Bob's new computer (same computerId) and runs, and Alice sees Bob on her graphics card.
// (Checked after the terminal step: waiting before it lets the "Starting" window open the terminal by itself first.)
async function gpuParts(bob, alice) {
  // all = false: null until it is right (for waitFor); all = true: whatever is there now (to say what went wrong).
  const look = (all) => {
    const rs = window.FC.state?.rentals || [];
    const pc = rs.find((r) => r.kind === 'minipc' && r.state === 'active' && r.computerId);
    const gpu = pc && rs.find((r) => r.kind === 'gpu' && r.computerId === pc.computerId);
    // (Part rows have no kind attribute: find the graphics card row by its title.)
    const li = pc && [...document.querySelectorAll(`#mystuff-rentals > .computer[data-computer="${pc.computerId}"] .computer-part`)]
      .find((x) => /^Graphics card$/.test((x.querySelector('.computer-part-title')?.textContent || '').trim()));
    const ok = !!(gpu && gpu.state === 'active' && li);
    if (!ok && !all) return null;
    return { ok, text: li ? li.textContent : '', msg: gpu ? gpu.message || '' : '',
      rentals: rs.filter((r) => !['ended', 'out_of_credit', 'denied'].includes(r.state) || r.kind === 'gpu').slice(0, 6)
        .map((r) => `${r.kind} ${String(r.id).slice(0, 8)} ${r.state} computer ${String(r.computerId || '-').slice(0, 8)}: ${r.message || ''}`) };
  };
  let part = null;
  try {
    part = await waitValue(bob, look, false, 30000, 'the graphics card in Bob\'s new computer');
  } catch (e) {
    console.log(`  [${stamp()}] Bob's rentals: ${JSON.stringify((await bob.page.evaluate(look, true)).rentals)}`);
    throw e;
  }
  console.log(`  [${stamp()}] Bob's computer has the graphics card: "${part.text}" (${part.msg})`);
  const use = await waitValue(alice, () => {
    const x = (window.FC.state?.hosting || []).find((y) => y.kind === 'gpu' && y.role === 'main' && !['ended', 'denied', 'requested'].includes(y.state));
    const st = window.FC.state?.sharing?.gpu?.status;
    return x ? { renter: x.renter, status: st ? st.text : '' } : null;
  }, null, 90000, 'Bob on Alice\'s graphics card');
  console.log(`  [${stamp()}] Alice: graphics card for ${use.renter}; her GPU card says "${use.status}"`);
}

// --gpu-curl: from inside the mini-PC, the speed test runs on the rented graphics card, and the info names it.
async function gpuCurl(w, gpuName) {
  console.log(`=== [${stamp()}] Bob uses the graphics card from inside the mini-PC (curl gpu.fastcompute.internal)`);
  const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();
  const speed = await termRun(w, "curl -s -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/speedtest",
    8, SLOW ? 300000 : 120000, 'billion\\s*math\\s*steps');
  if (!/billion\s*math\s*steps/i.test(speed.join(''))) throw new Error(`the speed test did not say "billion math steps": ${JSON.stringify(speed)}`);
  const info = await termRun(w, 'curl -s gpu.fastcompute.internal', 9, SLOW ? 120000 : 60000, null);
  const said = info.join('\n');
  if (/no graphics card/i.test(said)) throw new Error(`gpu.fastcompute.internal says no graphics card is rented: ${JSON.stringify(info)}`);
  if (gpuName ? !squash(said).includes(squash(gpuName)) : !/graphics card/i.test(said)) {
    throw new Error(`gpu.fastcompute.internal does not name the graphics card (${gpuName || 'any'}): ${JSON.stringify(info)}`);
  }
  console.log(`  [${stamp()}] the speed test ran on the rented graphics card, and the info names it (${gpuName || 'a graphics card'})`);
  await shot(w, '07b-bob-gpu-curl');
}

async function stopSharingGpu(alice) {
  await waitFor(alice, () => !(window.FC.state?.hosting || []).some((x) => x.kind === 'gpu' && !['ended', 'denied', 'requested'].includes(x.state)), null, 90000, 'Bob to be gone from Alice\'s graphics card');
  await click(alice, '#share-gpu-toggle');
  await waitFor(alice, () => window.FC.state?.sharing?.gpu?.enabled === false
    && document.getElementById('share-gpu-busy')?.textContent === 'Sharing is off.', null, 30000, 'GPU sharing to be off');
  if (await alice.page.locator('#stop-notice-60').count()) throw new Error('no one uses the graphics card: it should not ask when to stop');
  console.log(`  [${stamp()}] Alice's graphics card: ${await alice.page.locator('#share-gpu-busy').innerText()}`);
  await shot(alice, '09b-alice-gpu-off');
}

async function gpuOnly() {
  if (!GPU || GPU_CURL || REAL_WAYS || ROUTER_PORT || relayArg > 0) throw new Error('Use --gpu-only by itself or with --out');
  const { startHub } = require('../hub-local/server');
  const apps = [];
  let hub;
  fs.mkdirSync(RUN);
  try {
    fs.mkdirSync(DATA);
    fs.mkdirSync(OUT, { recursive: true });
    hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
    assert.match(hub.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
    fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
      hub: { mode: 'local', url: hub.url, autoStart: false }, transport: 'tcp', loopbackOnly: true, updates: false, hotfix: false,
    }), { flag: 'wx' });
    console.log(`=== FastCompute app e2e (GPU only, disposable profiles, local hub ${hub.url})`);
    const checkTunnels = tunnelCheck();
    const alice = await launch('test-alice', apps);
    await signIn(alice, 'Alice');
    await rentView(alice, 'share-pc');
    const name = await shareGpu(alice, hub);
    assert.ok(name, 'no shareable GPU for --gpu-only');
    const price = await alice.page.evaluate(() => FC.state.sharing.gpu.prices.gpuMinute);
    assert.ok(Number.isFinite(price) && price > 0, 'expected a metered GPU offer');
    const alias = await alice.page.evaluate(() => FC.state.user.alias);
    const address = await waitHubAddress(hub, 'alice@local.test', (a) => !!a.tcp, 30000, 'a loopback GPU host');
    assert.deepEqual(Object.keys(address), ['tcp']);
    assert.match(address.tcp, /^127\.0\.0\.1:\d+$/);

    const bob = await launch('test-bob', apps);
    await signIn(bob, 'Bob');
    await rentView(bob, 'market');
    const offer = await findGpuOffer(bob, alias);
    const retired = /\d+\s*%\s*job time|breaks between jobs/i;
    const listed = await offer.locator('.market-spec').innerText();
    assert.ok(listed.includes(name));
    assert.doesNotMatch(listed, retired);
    await offer.locator('[data-act="rent"]').click();
    const checkout = bob.page.locator('.dialog-backdrop:not(.leaving) .dialog-rent');
    assert.equal(await checkout.locator('.dialog-text').first().innerText(), name);
    const terms = await checkout.innerText();
    assert.match(terms, /remote jobs only/);
    assert.match(terms, /credits per GPU-minute/);
    assert.doesNotMatch(terms, retired);
    await shot(bob, '04-bob-gpu-quote');
    await click(bob, '#rent-confirm');
    const rental = await waitValue(bob, () => {
      const r = FC.state.rentals.find((x) => x.kind === 'gpu' && x.state === 'active' && x.gpuDemo);
      return r && { id: r.id, name: r.gpuName, host: r.host, price: r.gpuDemo.price, paced: 'gpuTimePct' in r };
    }, null, 60000, 'Bob to rent the graphics card');
    assert.equal(rental.host, `Host #${alias}`);
    assert.equal(rental.name, name);
    assert.equal(rental.price, price);
    assert.equal(rental.paced, false);
    const row = `#mystuff-rentals > .rental[data-key="${rental.id}"]`;
    const spec = bob.page.locator(`${row}[data-state="active"] .rental-spec`);
    await spec.waitFor({ state: 'visible' });
    assert.equal(await spec.innerText(), name);
    console.log(`  [${stamp()}] Bob rented ${name} at ${price} credits per GPU-minute without a job-time setting`);
    await waitFor(alice, (id) => FC.state.hosting.some((x) => x.kind === 'gpu' && x.id === id), rental.id, 30000, 'Alice to see the GPU rental');
    await click(bob, '#gpu-demo-speed');
    const speed = bob.page.locator('#gpu-result:is([data-mode="text"],[data-mode="error"])');
    await speed.waitFor({ timeout: 60000 });
    assert.match(await speed.innerText(), /billion math steps per second/);
    await click(bob, '#gpu-demo-fractal');
    const result = bob.page.locator('#gpu-result:is([data-mode="image"],[data-mode="error"])');
    await result.waitFor({ timeout: 60000 });
    const image = result.locator('img');
    assert.equal(await image.count(), 1, await result.innerText());
    const size = await image.evaluate(async (img) => { await img.decode(); return [img.naturalWidth, img.naturalHeight]; });
    assert.ok(size[0] > 0 && size[0] === size[1], 'expected a decoded square fractal');
    console.log(`  [${stamp()}] Bob: ${size.join('x')} on ${rental.host}, ${await bob.page.locator('#gpu-cost').innerText()}`);
    await shot(bob, '07-bob-gpu-fractal');
    checkTunnels();

    await click(alice, '#share-gpu-toggle');
    assert.match(await alice.page.locator('.dialog-stop-notice').innerText(), /Running GPU jobs stop when sharing ends/);
    await click(alice, '#stop-notice-cancel');
    await alice.page.locator('#share-gpu-toggle:enabled[aria-checked="true"]').waitFor();
    await click(bob, `${row}[data-state="active"] [data-act="stop"]`);
    assert.equal(await bob.page.locator('#btn-confirm-yes').innerText(), 'Stop GPU');
    await click(bob, '#btn-confirm-yes');
    await waitFor(bob, (id) => FC.state.rentals.some((r) => r.id === id && r.state === 'ended' && !r.gpuDemo),
      rental.id, 30000, 'Bob to stop the GPU rental');
    await bob.page.locator(`${row}[data-state="ended"]`).waitFor();
    assert.equal(await bob.page.locator('#gpu-demo-fractal').isVisible(), false);
    console.log(`  [${stamp()}] Alice cancelled the stop notice, Bob confirmed Stop GPU: rental ended, demo hidden`);
    await stopSharingGpu(alice);
    await gpuOff(alice, hub);
    const { rows: [bill] } = await hub.db.query(`select state, gpu_renter_s, gpu_billed_s, charged_micro,
      (select sum(floor((usage ->> 'gpu_s')::numeric * (prices ->> 'gpu_min')::numeric / 60))
       from usage_reports where rental_id = rentals.id) as measured from rentals where id = $1`, [rental.id]);
    assert.equal(bill.state, 'ended');
    assert.ok(Number(bill.gpu_renter_s) > 0 && Number(bill.gpu_billed_s) > 0 && Number(bill.charged_micro) > 0);
    assert.equal(Number(bill.charged_micro), Number(bill.measured), 'bill only the reported GPU work at the booked rate');
    console.log(`  [${stamp()}] Settled ${bill.gpu_billed_s} GPU-seconds for ${bill.charged_micro} microcredits`);
  } finally {
    try {
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      await hub?.close();
      fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
  console.log(`=== [${stamp()}] PASS: GPU consent, two local WebGPU jobs, metered bill, rental ended and sharing off`);
}

(async () => {
  if (GPU_ONLY) return gpuOnly();
  if (GPU_CURL && !GPU) throw new Error('--gpu-curl needs the GPU parts: leave out --no-gpu');
  const gpuWords = GPU ? `; GPU: shared and rented with the mini-PC in My cart${GPU_CURL ? ', curl from the mini-PC' : ''}` : '; no GPU';
  const mode = TOR ? 'private mode / Tor' : RELAY_IP ? 'private mode + the private relay'
    : ROUTER_BLOCKS ? 'a router blocks the direct line: the backup Tor address'
      : ROUTER_PORT ? 'a router blocks the direct line, but Alice\'s router opens her port (UPnP)'
        : PRIVATE_SWITCH ? 'Private mode turned on while the app runs' : 'the direct line';
  console.log(`=== FastCompute app e2e (${mode}${gpuWords}), screenshots in ${OUT}`);
  const hub = await startTestHub();
  let relayTest = null;
  if (RELAY_IP) relayTest = await startRelayTest(RELAY_IP, hub);
  if (ROUTER_PORT) {
    // The "router" forwards on this PC's own home-network address (the default route's, like the direct line uses).
    const [route] = await readRoutes();
    if (!route) throw new Error('--router-port needs a network with a default route');
    testRouter = await startTestRouter({ lanIp: route.iface });
    console.log(`  [${stamp()}] test router (UPnP) at ${testRouter.url}, outside address ${route.iface}`);
  }
  const checkTunnels = tunnelCheck();
  const checkListen = listenCheck();
  const checkRouterPort = ROUTER_PORT ? routerPortCheck() : null;
  const alice = await launch('test-alice');
  await signIn(alice, 'Alice');
  const bob = await launch('test-bob');
  await signIn(bob, 'Bob');
  await reset(bob);
  await reset(alice);
  await sleep(3000);
  await rentView(alice, 'share-pc');
  await shot(alice, '01-alice-signed-in');

  console.log(`=== [${stamp()}] Alice turns on mini-PC sharing (Rent & Share > Share your PC)`);
  await click(alice, '#share-minipc-toggle');
  await agreeHost(alice);
  await waitFor(alice, () => /Ready|Waiting for someone|Others are using/.test((document.querySelector('#share-minipc-status')?.textContent || '') + ' ' + (document.querySelector('#share-minipc-using')?.textContent || '')) && !document.querySelector('#share-minipc-status:not([hidden])[data-kind="busy"]'), null, SLOW ? 600000 : 120000, 'Alice ready to share');
  await shot(alice, '02-alice-sharing-ready');
  if (ROUTER_BLOCKS) {
    // Alice's share has the direct line at once, and its backup Tor address when her Tor is ready.
    const a = await waitHubAddress(hub, 'alice@local.test', (x) => !!x.onion && x.p2p === 1, 600000, 'Alice\'s backup Tor address at the hub');
    console.log(`  [${stamp()}] the hub reaches Alice by: ${Object.keys(a).join(', ')} (direct line + backup Tor address)`);
  }
  if (PRIVATE_SWITCH) {
    const a = await waitHubAddress(hub, 'alice@local.test', (x) => x.p2p === 1, 120000, 'Alice\'s direct line at the hub');
    console.log(`  [${stamp()}] before: the hub reaches Alice by: ${Object.keys(a).join(', ')}`);
    await privateSwitch(alice, 'Alice (sharing)');
    await waitFor(alice, () => /Ready|Waiting for someone|Others are using/.test((document.querySelector('#share-minipc-status')?.textContent || '') + ' ' + (document.querySelector('#share-minipc-using')?.textContent || '')) && !document.querySelector('#share-minipc-status:not([hidden])[data-kind="busy"]'), null, 600000, 'Alice ready to share again in Private mode');
    const b = await waitHubAddress(hub, 'alice@local.test', (x) => !!x.onion && x.p2p === undefined, 600000, 'Alice\'s Private-mode address (Tor only) at the hub');
    console.log(`  [${stamp()}] after: the hub reaches Alice by: ${Object.keys(b).join(', ')} (Tor only, no IP)`);
    checkListen();
    await privateSwitch(bob, 'Bob');
  }

  console.log(`=== [${stamp()}] Alice lets people pay with Bonus hours`);
  if (await alice.page.evaluate(() => document.querySelector('#share-minipc-cash-hours')?.checked)) throw new Error('"Let people pay with Bonus hours" should start off');
  await click(alice, 'label[for="share-minipc-cash-hours"]');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.acceptCashHours === true, null, 30000, 'Bonus hours to be on');
  const aliceAlias = await alice.page.evaluate(() => window.FC.state.user.alias);
  let gpuName = '';
  if (GPU) {
    const name = await shareGpu(alice);
    if (name === null) {
      if (GPU_CURL) throw new Error('GPU sharing isn\'t available on this PC, so --gpu-curl can\'t run');
      GPU = false;
      gpuSkipped = 'GPU sharing isn\'t available on this PC';
      console.log(`  [${stamp()}] WARN: ${gpuSkipped}: the rest runs without the GPU (Bob rents the mini-PC with Rent now)`);
    } else gpuName = name;
  }

  await rentView(bob, 'market');
  console.log(`=== [${stamp()}] Bob ${GPU ? 'builds a computer in My cart: Alice\'s mini-PC and her graphics card, then Assemble' : 'rents a mini-PC from the Rent page'} (Host #${aliceAlias})`);
  await click(bob, '#rent-cat-cpu');
  const aliceOffer = bob.page.locator('#rent-results .offer[data-kind="minipc"]:not(.is-offline)')
    .filter({ has: bob.page.locator('.market-host', { hasText: `Host #${aliceAlias}` }) });
  const hoursBadge = aliceOffer.locator('.badge', { hasText: 'Takes Bonus hours' });
  for (let i = 0; i < 20 && !(await hoursBadge.count()); i++) {
    await sleep(3000);
    await click(bob, '#rent-refresh').catch(() => {});
  }
  if (!(await aliceOffer.count())) {
    await shot(bob, 'FAIL-bob');
    throw new Error(`Alice's mini-PC (Host #${aliceAlias}) is not on Bob's Rent page`);
  }
  if (!(await hoursBadge.count())) throw new Error(`Alice's offer has no "Takes Bonus hours" badge`);
  await shot(bob, '03-bob-market');
  await aliceOffer.first().locator('[data-act="rent"]').click({ timeout: 20000 });
  await waitFor(bob, () => !!document.querySelector('#rent-confirm'), null, 20000, 'the rent dialog');
  const pay = await bob.page.evaluate(() => {
    const s = document.querySelector('#rent-pay');
    const o = s && Array.from(s.options).find((x) => x.value === 'cash_hours');
    return { shown: !!s && s.getClientRects().length > 0, hoursDisabled: !!o && o.disabled, note: document.querySelector('#rent-pay-note')?.textContent || '',
      hours: window.FC.state.user.cashHours, balance: document.querySelector('#rent-balance')?.textContent || '' };
  });
  console.log(`  [${stamp()}] Bob's Pay with: ${JSON.stringify(pay)}`);
  if (!pay.shown) throw new Error('no "Pay with" choice in the rent dialog');
  if (pay.hours < 0.25 && (!pay.hoursDisabled || !/at least 0.25 Bonus hours/.test(pay.note))) throw new Error('Bonus hours should be off: Bob has none');
  await shot(bob, '03b-bob-rent-dialog');
  if (GPU) {
    // The Rent window was only checked: the mini-PC goes into My cart with the graphics card (one computer).
    await click(bob, '#rent-cancel');
    await waitFor(bob, () => !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-rent'), null, 10000, 'the rent dialog to close');
    await buildComputer(bob, aliceOffer, aliceAlias);
  } else {
    for (const [sel, v] of [['#rent-cores', '1'], ['#rent-ram', '1'], ['#rent-disk', '10']]) {
      await bob.page.evaluate(([s, val]) => {
        const el = document.querySelector(s);
        if (!el || !Array.from(el.options).some((o) => o.value === val)) return;
        el.value = val;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, [sel, v]);
    }
    await click(bob, 'label[for="rent-os-terminal"]');
    await click(bob, '#rent-confirm');
    await shot(bob, '03c-bob-rules');
    await agreeRules(bob);
  }
  await waitFor(bob, () => document.body.dataset.tab === 'mystuff', null, 30000, 'My Stuff tab');
  await shot(bob, '04-bob-starting');
  // Cards only (> .rental): a computer card's parts have their own data-state (its graphics card is "active" at once).
  await waitFor(bob, () => !!document.querySelector('#mystuff-rentals > .rental[data-state="active"]'), null, SLOW ? 900000 : 300000, 'the mini-PC to be ready');
  await shot(bob, '05-bob-ready');
  await shot(alice, '06-alice-hosting');

  console.log(`=== [${stamp()}] Bob opens the terminal and types`);
  // The "Starting your computer" window opens the computer by itself a few seconds after it is ready. When a slow
  // screenshot (15 s timeout) gave it that time, the terminal is already open and its layer covers the button.
  const termOpen = () => bob.page.evaluate(() => !!document.querySelector('#terminal-layer:not([hidden])'));
  for (const end = Date.now() + 30000; !(await termOpen());) {
    if (Date.now() > end) throw new Error('the terminal did not open from My stuff');
    await bob.page.locator('#mystuff-rentals > .rental[data-state="active"] [data-act="terminal"]').first().click({ timeout: 3000 }).catch(() => {});
    await sleep(300);
  }
  await waitFor(bob, () => !!document.querySelector('#term-host .xterm-helper-textarea'), null, 60000, 'the terminal');
  await waitFor(bob, () => /\$ ?$/m.test(window.FC.terminalText ? window.FC.terminalText() : ''), null, 60000, 'a prompt');
  // In private mode (Tor) a key takes 1-2 s each way: give the typing time, and if nothing came back, send the same
  // command once more through the "Instant typing" box (both work on a real PC; the test used to give up too soon).
  const answered = () => (window.FC.terminalText ? window.FC.terminalText() : '').includes('mini-PC: 42');
  await bob.page.locator('#term-host .xterm-helper-textarea').focus();
  await bob.page.keyboard.type('echo "hi from the mini-PC: $((6*7))"; uname -sr\n', { delay: 15 });
  try {
    await bob.page.waitForFunction(answered, null, { timeout: SLOW ? 45000 : 20000, polling: 250 });
  } catch {
    console.log(`  [${stamp()}] no answer yet, sending it with Instant typing`);
    await bob.page.locator('#term-cmd').fill('echo "hi from the mini-PC: $((6*7))"; uname -sr');
    await bob.page.locator('#term-cmd').press('Enter');
    await waitFor(bob, answered, null, 60000, 'the command output');
  }
  await sleep(500);
  await shot(bob, '07-bob-terminal');
  if (GPU && GPU_CURL) await gpuCurl(bob, gpuName);
  await click(bob, '#term-close');
  // The "Starting your computer" window opens the computer by itself a few seconds after it is ready: that must not
  // pop the terminal up again now that Bob closed it (it used to, and then covered the next buttons).
  for (const end = Date.now() + 10000; Date.now() < end; await sleep(500)) {
    if (await bob.page.evaluate(() => !!document.querySelector('#terminal-layer:not([hidden])'))) {
      await shot(bob, 'FAIL-terminal-reopened');
      throw new Error('the terminal opened again by itself after Bob closed it');
    }
  }
  checkTunnels();
  if (checkRouterPort) checkRouterPort();
  if (GPU) await gpuParts(bob, alice);

  console.log(`=== [${stamp()}] Alice turns sharing off while Bob uses it: 60 minutes notice, then she keeps sharing`);
  await rentView(alice, 'share-pc');
  const trustBefore = await alice.page.evaluate(() => window.FC.state.user.trust);
  const desktopLine = await alice.page.evaluate(() => document.querySelector('#share-minipc-desktop')?.textContent || '(none)');
  console.log(`  [${stamp()}] Alice's desktop line: ${desktopLine}`);
  await click(alice, '#share-minipc-toggle');
  await waitFor(alice, () => !!document.querySelector('#stop-notice-60'), null, 20000, 'the "When should it stop?" question');
  await shot(alice, '08a-alice-when-to-stop');
  await click(alice, '#stop-notice-60');
  await waitFor(alice, () => !!window.FC.state?.sharing?.minipc?.stoppingAt && !!document.querySelector('#share-minipc-notice:not([hidden])'), null, 30000, 'Stopping at ...');
  console.log(`  [${stamp()}] Alice sees: ${(await alice.page.locator('#share-minipc-stopping').innerText()).trim()}`);
  await waitFor(bob, () => (window.FC.state?.rentals || []).some((r) => r.quitAt) && !!document.querySelector('#mystuff-rentals .rental-quit:not([hidden])'), null, 90000, "Bob's 'the host is leaving' banner");
  console.log(`  [${stamp()}] Bob sees: ${(await bob.page.locator('#mystuff-rentals .rental-quit:not([hidden])').first().innerText()).replace(/\s+/g, ' ').trim()}`);
  await shot(alice, '08b-alice-stopping-at');
  await shot(bob, '08c-bob-host-leaving');
  await click(alice, '#share-minipc-keep');
  await waitFor(alice, () => !window.FC.state?.sharing?.minipc?.stoppingAt && !!window.FC.state?.sharing?.minipc?.enabled, null, 30000, 'the notice to be cancelled');
  await waitFor(bob, () => !(window.FC.state?.rentals || []).some((r) => r.quitAt), null, 90000, "Bob's banner to go away");
  const trustAfter = await alice.page.evaluate(() => window.FC.state.user.trust);
  console.log(`  [${stamp()}] Alice kept sharing, Bob's banner is gone. Alice's Trust Score ${trustBefore} -> ${trustAfter}`);
  if (trustAfter < trustBefore) throw new Error('60 minutes notice should not cost Trust Score');

  console.log(`=== [${stamp()}] Bob stops the ${GPU ? 'computer (the mini-PC and the graphics card)' : 'mini-PC'}`);
  await click(bob, '#mystuff-rentals > .rental[data-state="active"] [data-act="stop"]');
  await click(bob, '#btn-confirm-yes').catch(() => {});
  await waitFor(bob, () => !document.querySelector('#mystuff-rentals > .rental[data-state="active"]'), null, 60000, 'the rental to stop');
  if (GPU) {
    await waitFor(bob, () => !(window.FC.state?.rentals || []).some((r) => r.kind === 'gpu' && !['ended', 'out_of_credit', 'denied'].includes(r.state)), null, 60000, 'the graphics card to stop with the computer');
    console.log(`  [${stamp()}] the computer stopped, its graphics card too`);
  }
  await shot(bob, '08-bob-stopped');
  if (ROUTER_PORT) {
    // The rental ended: Alice's direct lines close, and with them the port her router opened.
    for (const end = Date.now() + 90000; testRouter.open().length && Date.now() < end;) await sleep(1000);
    if (testRouter.open().length) throw new Error(`Alice's router still has port ${testRouter.open().join(', ')} open after the rental ended`);
    console.log(`  [${stamp()}] the router closed port ${testRouter.stats.deleted.join(', ')} again (the rental ended)`);
  }

  console.log(`=== [${stamp()}] Alice turns sharing off (no one uses it now, so it stops at once)`);
  await rentView(alice, 'share-pc').catch(() => {});
  await waitFor(alice, () => !(window.FC.state?.hosting || []).some((x) => x.kind === 'minipc' && !['ended', 'denied', 'requested'].includes(x.state)), null, 90000, 'Bob to be gone from Alice\'s list');
  await click(alice, '#share-minipc-toggle');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.enabled === false, null, 30000, 'sharing to be off');
  if (await alice.page.locator('#stop-notice-60').count()) throw new Error('no one uses it: it should not ask when to stop');
  await click(alice, 'label[for="share-minipc-cash-hours"]');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.acceptCashHours === false, null, 30000, 'Bonus hours to be off');
  await sleep(2000);
  await shot(alice, '09-alice-stopped-sharing');
  if (GPU) await stopSharingGpu(alice);

  console.log(`=== [${stamp()}] Bob's wallet: credits, Bonus hours and history`);
  await click(bob, '#btn-wallet');
  await waitFor(bob, () => !!document.querySelector('#wallet-hours') && !/Loading/.test(document.querySelector('#wallet-history')?.textContent || 'Loading'), null, 30000, 'the wallet');
  const wallet = await bob.page.evaluate(() => ['wallet-credits', 'wallet-hours', 'wallet-hours-progress', 'wallet-trust'].map((id) => document.getElementById(id)?.textContent || ''));
  console.log(`  [${stamp()}] wallet: ${wallet.join(' | ')}`);
  if (!/^\d+ of 500 credits to the next hour$/.test(wallet[2])) throw new Error(`no Bonus-hours meter in the wallet: ${wallet[2]}`);
  if (await bob.page.evaluate(() => /Cash credits|Platform credits/i.test(document.querySelector('.dialog-wallet')?.textContent || ''))) throw new Error('the wallet still talks about Cash credits');
  await shot(bob, '10-bob-wallet');
  await click(bob, '#wallet-close');

  console.log(`=== [${stamp()}] Bob reads the open-source licenses (Settings)`);
  await click(bob, '#btn-settings');
  await click(bob, '#btn-settings-licenses');
  await waitFor(bob, () => document.querySelectorAll('.dialog-licenses .license-row').length > 0 || /Could not load/.test(document.querySelector('#licenses-list')?.textContent || ''), null, 30000, 'the licenses list');
  const lic = await bob.page.evaluate(() => ({ rows: document.querySelectorAll('.dialog-licenses .license-row').length, msg: document.querySelector('#licenses-list')?.textContent || '',
    first: document.getElementById('license-title')?.textContent || '', chars: (document.getElementById('license-text')?.textContent || '').length }));
  // Until the engine has legal.licenses the dialog says so (only that error is allowed).
  if (!lic.rows && !/unknown method legal\.licenses/i.test(lic.msg)) throw new Error(`no licenses: ${lic.msg}`);
  console.log(`  [${stamp()}] licenses: ${lic.rows ? `${lic.rows} programs; first: ${lic.first} (${lic.chars} characters of text)` : `not in this engine yet (${lic.msg})`}`);
  await shot(bob, '10a-bob-licenses');
  await click(bob, '#btn-licenses-close');

  console.log(`=== [${stamp()}] Bob: Settings > About > Check for updates`);
  await waitFor(bob, () => !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-licenses'), null, 10000, 'the licenses to close');
  const about = await bob.page.evaluate(() => document.getElementById('about-version')?.textContent || '');
  if (!/FastCompute V\d/.test(about)) throw new Error(`About shows no version: "${about}"`);
  await click(bob, '#btn-check-updates');
  await waitFor(bob, () => /newest version|Could not check|Can't check/.test(document.getElementById('about-update-text')?.textContent || '')
    || !!document.querySelector('.dialog-backdrop:not(.leaving) .dialog-update'), null, 60000, 'the update check');
  const check = await bob.page.evaluate(() => ({ text: document.getElementById('about-update-text')?.textContent || '',
    dialog: document.querySelector('.dialog-backdrop:not(.leaving) .dialog-update .dialog-title')?.textContent || '' }));
  console.log(`  [${stamp()}] ${about}: ${check.text || `update dialog "${check.dialog}"`}`);
  await shot(bob, '10b-bob-about');
  if (check.dialog) await click(bob, '.dialog-update .dialog-x');
  // A failed check must not leave an "Update" button in the top bar.
  if (await bob.page.evaluate(() => !!document.getElementById('btn-update') && !document.getElementById('btn-update').hidden)) throw new Error('an "Update" button showed after the check');
  if (/Can't check for updates/.test(check.text)) console.log(`  [${stamp()}] WARN: the engine could not check GitHub (no release published yet, or offline): "${check.text}"`);
  else if (!/newest version/.test(check.text)) throw new Error(`Check for updates should say "You have the newest version": ${check.text || check.dialog}`);
  await click(bob, '.dialog-settings .dialog-x');
  await waitFor(bob, () => !document.querySelector('.dialog-backdrop:not(.leaving)'), null, 30000, 'the settings to close');

  console.log(`=== [${stamp()}] Status light, Help (a problem report gets a ticket number) and Report a host`);
  const light = await bob.page.evaluate(() => ({ word: document.getElementById('status-word')?.textContent || '', status: document.getElementById('status-light')?.dataset.status || '',
    hub: window.FC.state?.hub?.status || '' }));
  console.log(`  [${stamp()}] status light: ${light.word} (${light.status}; hub.status ${light.hub})`);
  if (light.status !== 'ok' || light.word !== 'Working') throw new Error(`the status light should say Working: ${JSON.stringify(light)}`);
  await click(bob, '#btn-help');
  await waitFor(bob, () => document.querySelectorAll('.dialog-help .faq-q').length > 0 || !!document.getElementById('help-faq-error'), null, 30000, 'the questions');
  if (await bob.page.locator('#help-faq-error').count()) throw new Error(await bob.page.locator('#help-faq-error').innerText());
  await click(bob, '.dialog-help .faq-q');
  const faq = await bob.page.evaluate(() => ({ n: document.querySelectorAll('.dialog-help .faq-q').length, q: document.querySelector('.dialog-help .faq-q')?.textContent || '',
    open: !document.querySelector('.dialog-help .faq-a')?.hidden }));
  console.log(`  [${stamp()}] Help: ${faq.n} questions; first "${faq.q}" (answer shown: ${faq.open})`);
  await click(bob, '#btn-help-report');
  await bob.page.locator('#help-problem-text').fill('app-e2e test: please ignore this report.');
  if (!(await bob.page.locator('#help-include-logs').isChecked())) throw new Error('"Add the app\'s notes" should start ticked');
  await click(bob, '#btn-help-send');
  await waitFor(bob, () => /FC-\d{6}/.test(document.getElementById('help-ticket-text')?.textContent || '') || !!document.querySelector('#help-problem-error:not([hidden])'), null, 60000, 'the ticket number');
  const ticket = await bob.page.evaluate(() => document.getElementById('help-ticket-text')?.textContent || document.getElementById('help-problem-error')?.textContent || '');
  console.log(`  [${stamp()}] ${ticket}`);
  await shot(bob, '10c-bob-help-ticket');
  if (!/FC-\d{6}/.test(ticket)) throw new Error(`no ticket number: ${ticket}`);
  await click(bob, '#btn-help-done');
  await click(bob, '#tab-mystuff');
  await click(bob, '#mystuff-rentals .rental [data-act="report"]');
  await click(bob, 'label[for="report-reason-rude"]');
  await click(bob, '#btn-report-send');
  await waitFor(bob, () => /FC-\d{6}/.test(document.getElementById('report-ticket-text')?.textContent || '') || !!document.querySelector('#report-error:not([hidden])'), null, 60000, 'the report ticket');
  const rep = await bob.page.evaluate(() => document.getElementById('report-ticket-text')?.textContent || document.getElementById('report-error')?.textContent || '');
  console.log(`  [${stamp()}] Report this host: ${rep}`);
  await shot(bob, '10d-bob-report-host');
  if (!/FC-\d{6}/.test(rep)) throw new Error(`no report ticket: ${rep}`);
  await click(bob, '#btn-report-done');

  // Carol, not Bob: an account used on Alice's PC is linked to Alice for good (v14), and linked accounts can't rent from
  // each other, so Bob signing in here would hide Alice's offers from him in the next run.
  console.log(`=== [${stamp()}] Accounts: Alice adds Carol on her PC, switches back, then removes Carol`);
  const before = await alice.page.evaluate(() => ({ name: window.FC.state.user.name, credits: window.FC.state.user.credits }));
  await click(alice, '#avatar-btn');
  await click(alice, '#btn-add-account');
  await click(alice, '#btn-add-account-test');
  await alice.page.locator('#test-login-name').fill('Carol');
  await click(alice, '#btn-test-login-go');
  await agreeTerms(alice, 'Add another account');
  await waitFor(alice, () => window.FC.state?.user?.name === 'Carol', null, 60000, 'Carol to be the current account');
  await waitFor(alice, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0
    && !(document.querySelector('#switch-cover')?.getClientRects().length), null, 30000, 'Carol signed in');
  await sleep(1000);
  await shot(alice, '11-alice-pc-now-carol');
  await click(alice, '#avatar-btn');
  await waitFor(alice, () => !!document.querySelector('#account-switch-list .account-switch-row'), null, 10000, 'the switch list');
  const rows = await alice.page.evaluate(() => Array.from(document.querySelectorAll('#account-switch-list .account-switch-row')).map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  console.log(`  [${stamp()}] switch list: ${JSON.stringify(rows)}`);
  if (rows.length !== 1 || !rows[0].includes('Alice')) throw new Error(`the switch list should hold only Alice: ${JSON.stringify(rows)}`);
  await shot(alice, '12-switch-list');
  await click(alice, '#account-switch-list .account-switch-row');
  await waitFor(alice, () => window.FC.state?.user?.name === 'Alice', null, 60000, 'switching back to Alice');
  await waitFor(alice, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0
    && !(document.querySelector('#switch-cover')?.getClientRects().length), null, 30000, 'Alice signed in again');
  const back = await alice.page.evaluate(() => ({ name: window.FC.state.user.name, credits: window.FC.state.user.credits,
    pill: document.querySelector('#credits-pill').innerText.replace(/\s+/g, ' '), accounts: window.FC.state.accounts.map((a) => `${a.name}${a.current ? ' (current)' : ''}`) }));
  console.log(`  [${stamp()}] back to ${back.name}: credits ${before.credits} -> ${back.credits} (${back.pill}); accounts ${back.accounts.join(', ')}`);
  if (Math.abs(back.credits - before.credits) > 5) throw new Error(`Alice's credits changed after switching: ${before.credits} -> ${back.credits}`);
  await shot(alice, '13-back-to-alice');
  await click(alice, '#avatar-btn');
  await click(alice, '#account-switch-list .account-remove');
  await click(alice, '#btn-confirm-yes');
  await waitFor(alice, () => !(window.FC.state?.accounts || []).some((a) => a.name === 'Carol'), null, 20000, 'Carol to be removed from Alice\'s PC');
  await sleep(500);
  await shot(alice, '14-carol-removed');

  const creditsA = await alice.page.locator('#credits-pill').innerText();
  const creditsB = await bob.page.locator('#credits-pill').innerText();
  const gpuEnd = gpuSkipped ? ` (without the GPU: ${gpuSkipped})` : GPU ? ` (with Alice's graphics card${GPU_CURL ? ', used from inside the mini-PC' : ''})` : '';
  console.log(`=== [${stamp()}] ALL GOOD${gpuEnd}. credits: alice ${creditsA.replace(/\s+/g, ' ')}, bob ${creditsB.replace(/\s+/g, ' ')}`);
  await bob.app.close();
  await alice.app.close();
  if (relayTest) await relayTest.stop();
  if (testRouter) testRouter.stop();
  await hub.close().catch(() => {});
  process.exit(0);
})().catch(async (e) => {
  console.error(`FAILED at ${stamp()}: ${e.message}`);
  process.exit(1);
});
