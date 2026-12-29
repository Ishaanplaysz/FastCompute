'use strict';
// "Give my rented PC more space" (engine/extra-space.js) with a REAL mini-PC: a local hub and two engines. alice shares
// a PC and storage, bob puts a PC and extra space in his cart and presses Assemble. Checks that the folder extra-space
// is there at the first start and after a power off with its files, that a wrong key or something else on the disk never
// makes it format again, and that the PC goes on without it when the storage ends. The switch may still be off.
//   node scripts/dev.mjs node scripts/extra-space-smoke.js [--os ubuntu2604|ubuntu2610|alpine|terminal]
//     [--edition server|desktop] [--ram 3] [--gb 3] [--keep] [--pretend]
// Needs 6 GB of free memory and no other virtual machine. The systems are copied from the installed app into a test
// folder (never changed there). --pretend: a pretend mini-PC without all this, only to try the script itself.
process.env.FASTCOMPUTE_PREPARE_IMAGES = '0';
process.env.FASTCOMPUTE_NO_BROWSER = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const PRETEND = argv.includes('--pretend');
const KEEP = argv.includes('--keep');
const OS = opt('--os', PRETEND ? 'terminal' : 'ubuntu2604');
const UBUNTU = /^ubuntu/.test(OS);
const EDITION = opt('--edition', 'server');
const RAM_GB = PRETEND ? 1 : Math.min(4, Number(opt('--ram', 3)) || 3); // never more than 4 GB here
const GB = Number(opt('--gb', 3)) || 3;

const paths = require('../engine/vm/paths');
const TEST = path.join(paths.appDataDir(), 'test', 'extra-space-smoke');
const IMAGES = path.join(TEST, 'images');
if (!PRETEND) process.env.FASTCOMPUTE_IMAGES = IMAGES;

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = require('../engine/legal').load();
const AGREE = { version: TERMS, ageGroup: 'adult' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (msg) => console.log(`\n=== [${stamp()}] ${msg}`);
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${String(detail).trim().replace(/\n/g, ' / ')})` : ''}`);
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

function requireRoom() {
  const why = os.freemem() < 6 * 2 ** 30 ? `Only ${(os.freemem() / 2 ** 30).toFixed(1)} GB of memory is free. This test needs 6 GB.`
    : /qemu-system-x86_64w?\.exe/i.test(execFileSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8' })) && 'Another virtual machine is running.';
  if (!why) return;
  console.error(`NOT STARTED: ${why}`);
  process.exit(1);
}

function copyImages() {
  const versions = [require('../engine/vm/base-image').VERSION];
  if (UBUNTU) versions.push(require('../engine/vm/ubuntu-image').variantOf(EDITION === 'server' ? `${OS}-server` : OS).VERSION);
  const from = [path.join(path.dirname(paths.appDataDir()), 'Programs', 'FastCompute', 'images'), path.join(paths.appDataDir(), 'images')];
  fs.mkdirSync(IMAGES, { recursive: true });
  for (const file of versions.flatMap((v) => ['.qcow2', '.json', '.verified.json'].map((ext) => v + ext))) {
    const dir = from.find((d) => fs.existsSync(path.join(d, file)));
    if (!dir) throw new Error(`${file} is not on this PC. Let the app get that system ready first.`);
    fs.copyFileSync(path.join(dir, file), path.join(IMAGES, file));
  }
}

async function main() {
  if (!PRETEND) {
    requireRoom();
    step(`copying the system (${OS}${UBUNTU ? ` ${EDITION}` : ''})`);
    copyImages();
  }
  fs.mkdirSync(TEST, { recursive: true });
  const root = fs.mkdtempSync(path.join(TEST, 'run-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = async (name) => {
    const e = new Engine({
      profileName: name,
      config: { root, vendorDir: path.join(defaultRoot(), 'vendor'), hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: PRETEND },
      bridge: createStandaloneBridge({}),
      log: (l) => {
        if (!/^sync:/.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.extraSpace = true;
    e.toasts = [];
    e.on('toast', (t) => {
      e.toasts.push(t.text);
      console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`);
    });
    engines.push(e);
    await e.start();
    await e.signInDev(name, AGREE);
    return e;
  };
  try {
    step(`two engines (${PRETEND ? 'pretend' : 'REAL'} mini-PC); alice shares a PC and storage`);
    const alice = await mk('alice');
    const bob = await mk('bob');
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: RAM_GB, diskGb: 8 });
    await alice.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST, gb: GB + 2 });
    await waitFor(() => alice.hostRole.ready('minipc'), 300000, 'alice ready to host');
    const isReady = (o) => !UBUNTU || (EDITION === 'server' ? o.servers : o.desktops)?.[OS]?.state === 'ready';
    const offer = await waitFor(async () => {
      alice.syncNow();
      bob.syncNow();
      const stored = await bob.call('market.list', { kind: 'storage' });
      return stored.length && (await bob.call('market.list', { kind: 'minipc' })).find(isReady);
    }, 120000, 'her offers');

    step('bob puts a PC and extra space in his cart and presses Assemble');
    await bob.call('cart.add', { kind: 'pc', offerId: offer.offerId, cores: PRETEND ? 1 : 2, ramGb: RAM_GB, diskGb: 4 });
    await bob.call('cart.add', { kind: 'storage', use: 'os', gb: GB });
    const { rentalIds: [pc, space] } = await bob.call('cart.assemble', { os: OS, ...(UBUNTU ? { edition: EDITION } : {}),
      keepFiles: false, revision: bob.state().cart.revision, agreeRules: RULES });
    check('the cart rented the PC and its extra space', pc && space);
    const rental = () => bob.state().rentals.find((r) => r.id === pc);
    const conn = () => bob.renterRole.sessions.get(pc)?.conn;
    let shown = '';
    const spaceReady = (after, what) => waitFor(() => {
      const r = rental();
      const now = r ? `${r.state}: ${r.message} | extra space ${r.space?.state}` : 'not visible yet';
      if (now !== shown) console.log(`  [${stamp()}] bob sees: ${now}`);
      shown = now;
      if (['ended', 'error'].includes(r?.state)) throw new Error(`the PC stopped: ${r.message}`);
      return conn() && conn() !== after && r?.state === 'active' && (!r.space || ['ready', 'error'].includes(r.space.state));
    }, 600000, what);
    await spaceReady(null, 'the PC');
    check('the extra space is there at the first start', rental().space?.state === 'ready', rental().space?.text);
    const disk = alice.hostRole.ensureStore().spaceDisk(space);
    check('its disk is on the host', fs.existsSync(disk));

    if (!PRETEND) {
      const { password } = await bob.call('rental.login', { rentalId: pc });
      const { spaces } = bob.renterRole;
      const { key } = spaces.record(space);
      // A command as fc, or (with the password) as root. Resolves its output and exit code.
      const run = (command, asRoot) => new Promise((resolve, reject) => {
        conn().exec(asRoot ? `sudo -S -k -p '' sh -c '${command}'` : command, (err, ch) => {
          if (err) return reject(err);
          let out = '';
          let code = null;
          ch.on('data', (d) => { out += d; });
          ch.stderr.on('data', (d) => { out += d; });
          ch.on('exit', (c) => { code = c; });
          ch.on('close', () => resolve({ code, out: out.trim() }));
          return ch.end(asRoot ? `${password}\n` : '');
        });
      });
      const hello = async () => (await run('cat ~/extra-space/hello.txt')).out === 'hello';
      const powerOff = async (what) => {
        const before = conn();
        await Promise.race([run('poweroff', true).catch(() => {}), sleep(20000)]);
        await spaceReady(before, what);
      };
      const DEV = 'for b in /sys/block/vd*; do [ "$(cat $b/serial 2>/dev/null)" = fcextra ] && dev=/dev/${b##*/}; done';
      const CLOSE = 'umount /home/fc/extra-space && cryptsetup close fcextra';

      step('inside the PC');
      let r = await run('df -Pm ~/extra-space | tail -1');
      check('the folder is the locked disk, with all of its room', r.out.startsWith('/dev/mapper/fcextra')
        && Number(r.out.split(/\s+/)[1]) > (GB * 1e9 / 2 ** 20) * 0.9, r.out);
      r = await run('stat -c "%U %a" ~/extra-space');
      check('it belongs to the renter only', r.out === 'fc 700', r.out);
      r = await run('echo hello > ~/extra-space/hello.txt && dd if=/dev/urandom of=~/extra-space/big bs=1M count=200 2>/dev/null; sync; ls -l ~/extra-space');
      check('files fit in it', await hello() && /209715200/.test(r.out), r.out);
      check('the disk on the host grew with it', fs.statSync(disk).size > 200 * 2 ** 20, `${(fs.statSync(disk).size / 2 ** 20).toFixed(0)} MiB`);

      step('power off: the host starts the PC again');
      await powerOff('the PC after a power off');
      check('the same space opens again with its files', rental().space?.state === 'ready' && await hello()
        && !bob.toasts.some((t) => /new and empty/.test(t)), rental().space?.text);

      step('a wrong key, and something else on the disk');
      r = await run(CLOSE, true);
      check('closed for the test', r.code === 0, r.out);
      r = await spaces.run(conn(), password, 'not-the-key');
      check('a wrong key opens nothing and formats nothing', r.code === 2, `${r.code} ${r.out}`);
      r = await spaces.run(conn(), password, key);
      check('the right key still opens the same files', r.code === 0 && /^unlocked$/m.test(r.stdout) && await hello(), r.out);
      r = await run(`${CLOSE}; ${DEV}; dd if=/dev/zero of=$dev bs=1M count=20 2>/dev/null && mkfs.ext4 -q -F -L keepme $dev && blkid -o value -s LABEL $dev`, true);
      check('another file system on it, for the test', r.code === 0 && /keepme$/.test(r.out), r.out);
      r = await spaces.run(conn(), password, key);
      const after = await run(`${DEV}; blkid -o value -s LABEL $dev`, true);
      check('something else on the disk is left alone', r.code === 3 && after.out === 'keepme', `${r.code} ${r.out}`);

      step('the storage ends: the PC goes on');
      await bob.call('rental.end', { rentalId: space });
      check('the PC goes on', rental().state === 'active' && (await run('echo still here')).out === 'still here');
      await powerOff('the PC without its extra space');
      r = await run(`${DEV}; echo "disk:$dev"`);
      check('after the next stop the disk is gone', !rental().space && r.out === 'disk:' && !fs.existsSync(disk), r.out);
    } else {
      await bob.call('rental.end', { rentalId: space });
      check('the PC goes on', rental().state === 'active');
    }
    await bob.call('rental.end', { rentalId: pc });
    await waitFor(() => !alice.hostRole.vms.size && !fs.existsSync(disk), 60000, 'everything to be gone');
    check('nothing is left on the host', true);
  } finally {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    if (!KEEP) fs.rmSync(TEST, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  }
  const bad = checks.filter((c) => !c.ok);
  step(bad.length ? `${bad.length} FAILED: ${bad.map((c) => c.name).join('; ')}` : `ALL GOOD (${checks.length} checks)`);
  return bad.length ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => {
  console.error(`FAILED at ${stamp()}: ${e.stack || e.message}`);
  process.exit(1);
});
