'use strict';
// "Pick Ubuntu while the host gets it ready" with REAL mini-PCs (V0.0.1.9). A local hub plus two engines. alice's PC
// has never made Ubuntu (FASTCOMPUTE_IMAGES = a fresh folder; Alpine is copied in), so her app starts getting it ready
// as soon as it opens: the real download, then the setup. bob rents Ubuntu on her PC right away (16 cores), and his
// "Starting your computer" data (rental.bootConsole, asked every second) must show her live progress; he presses
// "Use Alpine instead" during the setup and gets Alpine at once. Then he rents Ubuntu again and waits until Ubuntu
// itself starts in front of him. Also measures how often both progress bars moved.
//   $env:FASTCOMPUTE_IMAGES = "$env:LOCALAPPDATA\FastCompute\test\ubuntu-wait-test"
//   node scripts/dev.mjs node scripts/ubuntu-wait-smoke.js [--os ubuntu2604|ubuntu2610|ubuntu] [--cores 16] [--keep] [--no-download]
// (--os: which Ubuntu bob rents; default ubuntu2604, the one a PC gets ready first)
// --no-download keeps the Ubuntu download this PC already has (the setup still runs); without it the download is
// moved aside for the test (and put back if the test fails before downloading it again).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const paths = require('../engine/vm/paths');
const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' };
const HOST = require('../engine/legal').load().hostVersion;

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const DOWNLOAD = !argv.includes('--no-download');
const CORES = Number(argv[argv.indexOf('--cores') + 1]) || 16;
const OS = argv.includes('--os') ? argv[argv.indexOf('--os') + 1] : 'ubuntu2604';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (msg) => console.log(`\n=== [${stamp()}] ${msg}`);
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return !!ok;
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

// The longest time (s) the value did not change, over samples [{ t, v }] (only while the phase lasted).
function longestStill(samples) {
  return stillest(samples).s;
}
function stillest(samples) {
  let worst = { s: 0, at: '' };
  let since = 0;
  const gap = (i, end) => {
    const s = (end - samples[since].t) / 1000;
    if (s > worst.s) worst = { s, at: samples[since].v };
  };
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i].v !== samples[i - 1].v) {
      gap(i, samples[i].t);
      since = i;
    }
  }
  if (samples.length) gap(samples.length, samples[samples.length - 1].t);
  return worst;
}

function exec(engine, rentalId, command) {
  const conn = engine.renterRole.sessions.get(rentalId)?.conn;
  if (!conn) return Promise.resolve('(not connected)');
  return new Promise((resolve) => {
    conn.exec(command, (err, ch) => {
      if (err) {
        resolve(`(exec failed: ${err.message})`);
        return;
      }
      let out = '';
      ch.on('data', (d) => { out += d; });
      ch.stderr.on('data', (d) => { out += d; });
      ch.on('close', () => resolve(out));
    });
  });
}

async function main() {
  const images = paths.imagesDir();
  if (!process.env.FASTCOMPUTE_IMAGES) throw new Error('set FASTCOMPUTE_IMAGES to a fresh test folder first');
  fs.mkdirSync(images, { recursive: true });
  const img = require('../engine/vm/ubuntu-image');
  const V = img.variantOf(OS);
  const { VERSION: BASE } = require('../engine/vm/base-image');
  for (const f of fs.readdirSync(images).filter((n) => img.DESKTOP_OSES.some((o) => n.startsWith(`${img.variantOf(o).VERSION}.`)))) {
    fs.rmSync(path.join(images, f), { recursive: true, force: true });
  }
  const mainImages = path.join(paths.appDataDir(), 'images');
  const builtImages = path.join(paths.appDataDir(), 'test', 'ubuntu26-build');
  for (const ext of ['.qcow2', '.json', '.verified.json']) {
    const to = path.join(images, `${BASE}${ext}`);
    const from = [mainImages, builtImages].map((d) => path.join(d, `${BASE}${ext}`)).find((f) => fs.existsSync(f));
    if (!fs.existsSync(to)) fs.copyFileSync(from, to);
  }
  const source = path.join(paths.downloadsDir(), V.file);
  const aside = `${source}.ubuntu-wait-test`;
  if (DOWNLOAD && fs.existsSync(source)) fs.renameSync(source, aside);
  const putBack = () => {
    if (fs.existsSync(aside)) {
      if (fs.existsSync(source)) fs.rmSync(aside, { force: true });
      else fs.renameSync(aside, source);
    }
  };

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ubuntu-wait-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = (name) => {
    const e = new Engine({
      profileName: name,
      config: { root, vendorDir: path.join(defaultRoot(), 'vendor'), hub: { mode: 'local', url: hub.url }, transport: 'tcp' },
      bridge: createStandaloneBridge({}),
      log: (l) => {
        if (/^sync:|image: \[/.test(l)) return;
        console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    engines.push(e);
    return e;
  };
  const cleanup = async () => {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    putBack();
    if (!KEEP) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  };
  try {
    step(`hub ${hub.url}, two engines (REAL mini-PCs), images in ${images}${DOWNLOAD ? ' (Ubuntu downloads again)' : ''}`);
    const alice = mk('alice');
    const bob = mk('bob');
    await alice.start();
    await bob.start();
    await alice.signInDev('alice', AGREE);
    await bob.signInDev('bob', AGREE);

    // The host's Share page: what it shows about Ubuntu, every second.
    const shareSamples = [];
    const shareTimer = setInterval(() => {
      const d = alice.state().sharing?.minipc?.desktops?.[OS];
      if (d && d.state === 'building' && d.detail !== 'Waiting for its turn') shareSamples.push({ t: Date.now(), v: `${d.progress}|${d.detail}`, step: d.step });
    }, 1000);

    step(`alice opens the app: Ubuntu gets ready right away (no sharing yet); bob will rent ${V.name}`);
    const began = Date.now();
    await waitFor(() => alice.hostRole.desktops[OS].state === 'building', 60000, 'alice to start getting Ubuntu ready');
    check('getting Ubuntu ready starts when the app opens', (Date.now() - began) / 1000 < 30, `${((Date.now() - began) / 1000).toFixed(1)} s after sign-in`);
    check('all three Ubuntus are on the list (one at a time)', Object.values(alice.hostRole.desktops).every((d) => d.state === 'building'),
      Object.entries(alice.hostRole.desktops).map(([k, d]) => `${k}: ${d.detail || d.state}`).join(', '));

    step(`alice shares her PC (${CORES} cores); bob sees Ubuntu "getting ready" on it`);
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: CORES, ramGb: 4, diskGb: 6 });
    await waitFor(() => alice.hostRole.ready('minipc'), 120000, 'alice ready to host');
    alice.syncNow();
    const deskOf = (o) => (OS === 'ubuntu' ? { state: o.desktopState, pct: o.desktopPct } : o.desktops?.[OS] || {});
    const offer = await waitFor(async () => {
      alice.syncNow();
      bob.syncNow();
      const list = await bob.call('market.list', { kind: 'minipc' });
      return list.find((o) => deskOf(o).state === 'building');
    }, 60000, 'an offer that is getting Ubuntu ready');
    check('the market says "building" with a %', deskOf(offer).state === 'building' && Number.isFinite(deskOf(offer).pct), `${deskOf(offer).pct}%`);

    step(`bob rents ${V.name} on it right away`);
    const first = await bob.call('rent.minipc', { agreeRules: RULES, offerId: offer.offerId, cores: CORES, ramGb: 4, diskGb: 2, backup: false, os: OS });
    const windowSamples = [];
    let info = null;
    let shownLog = '';
    const watch = async (rentalId, until) => {
      const from = Date.now();
      for (;;) {
        info = await bob.call('rental.bootConsole', { rentalId });
        if (!info.found && Date.now() - from < 30000) {
          bob.syncNow(); // right after renting this PC may not know it yet (the window waits too)
          await sleep(1000);
          continue;
        }
        const p = info.start?.prep;
        if (p) windowSamples.push({ t: Date.now(), v: `${p.pct}|${p.detail}`, step: p.step, label: p.label, rental: rentalId });
        const line = p ? `${p.label} ${Math.floor(p.pct)}% ${p.detail}` : `${info.start ? `${info.start.text} ${info.start.pct}%` : info.state}`;
        if (line.replace(/\d+/g, '#') !== shownLog.replace(/\d+/g, '#') || windowSamples.length % 20 === 0) {
          console.log(`  bob's window [${stamp()}]: ${line}${info.canUseAlpine ? '  [Use Alpine instead]' : ''}${info.screen === 'live' ? `  screen: ${info.lines.length} lines` : ''}`);
          shownLog = line;
        }
        if (until(info)) return info;
        if (info.state === 'ended' || info.state === 'error') throw new Error(`the rental stopped: ${info.message}`);
        await sleep(1000);
      }
    };
    // Until the setup has run a while (or the download, with --no-download, is skipped).
    await watch(first.rentalId, (i) => i.start?.prep?.step === 'setup' && /installed \d+ of \d+ parts/.test(i.start.prep.detail || ''));
    check('bob\'s window shows the host\'s live progress (label, %, numbers)', windowSamples.length > 10, `${windowSamples.length} samples`);
    check('"Use Alpine instead" is offered while it waits', info.canUseAlpine === true);
    check('the screen shows the host getting Ubuntu ready', info.screen === 'live' && info.lines.length > 0, `${info.lines.length} lines, last: ${JSON.stringify(info.lines[info.lines.length - 1] || '')}`);
    if (DOWNLOAD) {
      const dl = windowSamples.filter((s) => s.step === 'download');
      check('the download moved every second or two (bob)', dl.length > 5 && longestStill(dl) <= 3, `${dl.length} samples, longest still ${longestStill(dl)} s`);
    }

    step('bob presses "Use Alpine instead"');
    const sw = await bob.call('rental.useAlpine', { rentalId: first.rentalId });
    check('switched', sw.os === 'alpine');
    const switchedAt = Date.now();
    await watch(first.rentalId, (i) => i.ready);
    check('Alpine starts at once, without waiting for Ubuntu', (Date.now() - switchedAt) / 1000 < 180, `${((Date.now() - switchedAt) / 1000).toFixed(0)} s to ready`);
    const inside = await exec(bob, first.rentalId, 'cat /etc/alpine-release; nproc');
    check(`Alpine runs with ${CORES} cores`, new RegExp(`^3\\.\\d+.*\\n${CORES}\\s*$`, 's').test(inside.trim() + '\n'), inside.trim().replace(/\n/g, ' / '));
    await bob.call('rental.end', { rentalId: first.rentalId });

    step(`bob rents ${V.name} again and waits until it starts`);
    const second = await bob.call('rent.minipc', { agreeRules: RULES, offerId: offer.offerId, cores: CORES, ramGb: 4, diskGb: 2, backup: false, os: OS });
    let sawBoot = false;
    await watch(second.rentalId, (i) => {
      if (i.start?.step === 'booting' && i.screen === 'live' && i.lines.some((l) => /Linux version|systemd|Ubuntu/.test(l))) sawBoot = true;
      return i.ready;
    });
    check('the window showed Ubuntu starting (its boot screen) after the setup', sawBoot);
    // (each rental's window on its own: no samples between the two rentals)
    const still = [first.rentalId, second.rentalId].map((id) => stillest(windowSamples.filter((s) => s.step === 'setup' && s.rental === id)));
    const setupCount = windowSamples.filter((s) => s.step === 'setup').length;
    check('the setup moved every few seconds (bob)', setupCount > 20 && Math.max(...still.map((x) => x.s)) <= 20,
      `${setupCount} samples, longest still ${still.map((x) => `${x.s.toFixed(1)} s at "${x.at}"`).join(' / ')}`);
    const shareSetup = shareSamples.filter((s) => s.step === 'setup');
    const shareStill = stillest(shareSetup);
    check('the host\'s Share page moved too', shareSamples.length > 20 && shareStill.s <= 20,
      `${shareSamples.length} samples, setup longest still ${shareStill.s.toFixed(1)} s at "${shareStill.at}"`);
    clearInterval(shareTimer);
    const ubuntu = await exec(bob, second.rentalId, '. /etc/os-release; echo "$PRETTY_NAME"; nproc');
    check(`${V.name} runs with ${CORES} cores`, V.match.test(ubuntu.trim()) && new RegExp(`\\n${CORES}\\s*$`).test(`\n${ubuntu.trim()}`), ubuntu.trim().replace(/\n/g, ' / '));
    check(`${V.name} is ready on alice's PC now`, alice.hostRole.desktops[OS].state === 'ready');
    const login = await bob.call('rental.login', { rentalId: second.rentalId });
    const sudo = await exec(bob, second.rentalId, `printf '%s\\n' '${login.password}' | sudo -S -k -p '' id -u`);
    check('the new password works for sudo', login.status === 'ready' && /^0\s*$/.test(sudo.trim()), `${login.status}, id -u = ${sudo.trim()}`);
    await bob.call('rental.end', { rentalId: second.rentalId });
    const bad = checks.filter((c) => !c.ok);
    step(bad.length ? `${bad.length} FAILED: ${bad.map((c) => c.name).join('; ')}` : `ALL GOOD (${checks.length} checks) in ${stamp()}`);
    if (bad.length) process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

main().then(() => process.exit(process.exitCode || 0), (e) => {
  console.error(`FAILED at ${stamp()}: ${e.stack || e.message}`);
  process.exit(1);
});
