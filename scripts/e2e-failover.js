'use strict';
process.env.FASTCOMPUTE_PREPARE_IMAGES = process.env.FASTCOMPUTE_PREPARE_IMAGES || '0'; // tests never start the background system downloads
// Backup host check: alice hosts bob's mini-PC, carol is the backup host. Alice keeps a locked copy of
// bob's private disk on carol; then alice disappears and carol takes over with bob's files.
//   node scripts/dev.mjs node scripts/e2e-failover.js [--real-vm]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { startHub } = require('../hub-local/server');
const REAL = process.argv.includes('--real-vm');
if (!REAL) {
  // The fast run needs three local test PCs, not Windows hardware checks or a QEMU probe.
  const machine = require('../engine/machine');
  machine.detectMachine = async () => ({ cpuModel: 'Test CPU', cores: 4, ramGb: 8, diskFreeGb: 50, accel: 'tcg', gpuSupported: false });
  machine.pcCode = async ({ extra }) => require('node:crypto').createHash('sha256').update(extra).digest('hex');
}
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' }; // the test person agrees to the Terms
const HOST = require('../engine/legal').load().hostVersion; // the host promise before sharing is turned on

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (msg) => console.log(`\n=== [${stamp()}] ${msg}`);

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-failover-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const toasts = [];
  const mk = (name) => {
    const e = new Engine({
      profileName: name,
      config: { root, vendorDir: path.join(defaultRoot(), 'vendor'), hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: !REAL },
      bridge: createStandaloneBridge({}),
      log: (l) => {
        if (/backup|took over|failed|refused/i.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.on('toast', (t) => {
      toasts.push({ name, ...t });
      console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`);
    });
    engines.push(e);
    return e;
  };
  try {
    step(`hub + alice (host), carol (backup host), bob (renter)${REAL ? ' with REAL mini-PCs' : ''}`);
    const alice = mk('alice');
    const carol = mk('carol');
    let bob = mk('bob');
    for (const e of engines) await e.start();
    await alice.signInDev('alice', AGREE);
    await carol.signInDev('carol', AGREE);
    await bob.signInDev('bob', AGREE);
    for (const e of [alice, carol]) {
      await e.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 5 });
    }
    await waitFor(() => alice.hostRole.ready('minipc') && carol.hostRole.ready('minipc'), REAL ? 20 * 60000 : 30000, 'both hosts ready');
    await alice.freshSync();
    await carol.freshSync();

    step('bob rents from alice, with a backup host');
    const aliceOffer = alice.sync.offers.find((o) => o.kind === 'minipc').id;
    const { rentalId } = await bob.call('rent.minipc', { agreeRules: RULES, offerId: aliceOffer, cores: 1, ramGb: 1, diskGb: 2, backup: true });
    const rental = () => bob.state().rentals.find((r) => r.id === rentalId);
    await waitFor(() => rental()?.state === 'active', REAL ? 6 * 60000 : 60000, 'the mini-PC to be ready');
    assert.deepEqual(rental().backupHistory, [], 'an initial boot must not record a move');
    await carol.freshSync();
    const standbyRow = carol.sync.hosting.find((h) => h.rental_id === rentalId);
    console.log(`  carol's role for this rental: ${standbyRow?.role}`);
    if (standbyRow?.role !== 'standby') throw new Error('carol is not the backup host');

    if (REAL) {
      step('bob writes a secret note on his private disk');
      let out = '';
      bob.on('terminal.data', (d) => { out += d.data; });
      const { termId } = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      // The terminal echoes the command. Only the output marker proves the write and sync finished.
      await bob.call('terminal.write', { termId, data: 'echo "treasure is under the bed" > ~/data/note.txt && sync && printf "WROTE-%s\\n" OK\r' });
      await waitFor(() => /WROTE-OK\r?\n/.test(out), 30000, 'the note to be written');
      await bob.call('terminal.close', { termId });
    }

    step('alice sends a locked backup of bob\'s disk to carol');
    await waitFor(async () => {
      await alice.freshSync();
      return alice.hostRole.findRental(rentalId)?.renter_ready;
    }, 30000, 'the host to see the disk is ready');
    const e = alice.hostRole.vms.get(rentalId);
    await waitFor(() => !e.backingUp, REAL ? 10 * 60000 : 30000, 'any earlier backup to finish');
    const previousBackup = e.backupAt || 0;
    alice.hostRole.backupNow([rentalId]);
    await waitFor(() => e.backupAt > previousBackup, REAL ? 10 * 60000 : 30000, 'a fresh backup to arrive');
    const backupFile = carol.hostRole.backupFile(rentalId);
    console.log(`  carol keeps ${(fs.statSync(backupFile).size / 1e6).toFixed(2)} MB of locked backup`);
    assert.deepEqual(rental().backupHistory, [], 'copying a backup must not record a move');

    step('alice disappears (app closed, no goodbye)');
    const oldEpoch = bob.renterRole.sessions.get(rentalId).epoch;
    const beforeMove = Date.now();
    await alice.stop();
    await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [alice.user.id]);
    await bob.freshSync();
    await bob.renterRole.checkFailovers();
    await bob.freshSync();
    console.log(`  bob's rental now: ${rental()?.state} at ${rental()?.host}`);

    step('carol takes over; bob reconnects automatically');
    await waitFor(() => bob.renterRole.sessions.get(rentalId)?.epoch === oldEpoch + 1 && rental()?.state === 'active',
      REAL ? 6 * 60000 : 90000, 'the promoted mini-PC to be ready');
    const { rows: [assignment] } = await hub.db.query('select host_device from rentals where id = $1', [rentalId]);
    assert.equal(assignment.host_device, carol.identity.deviceId, 'the standby device is now the main host');
    console.log(`  bob's mini-PC is ${rental().state} again at ${rental().host}`);
    if (!toasts.some((t) => t.name === 'bob' && /files came along/.test(t.text))) throw new Error('bob\'s files did not come along');
    const history = structuredClone(rental().backupHistory);
    assert.equal(history.length, 1, 'one completed hardware switch');
    const at = history[0].at;
    assert.ok(Date.parse(at) >= beforeMove && Date.parse(at) <= Date.now());
    assert.deepEqual(history, [{ at: new Date(at).toISOString(), diskReset: false }], 'only the timestamp and disk outcome are exposed');
    await bob.freshSync();
    assert.deepEqual(rental().backupHistory, history, 'sync must not duplicate a takeover');
    if (carol.state().rentals.some((r) => r.id === rentalId)) throw new Error('the backup host can see the renter\'s history');

    if (REAL) {
      let out = '';
      bob.on('terminal.data', (d) => { out += d.data; });
      const { termId } = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      await bob.call('terminal.write', { termId, data: 'cat ~/data/note.txt\r' });
      await waitFor(() => /treasure is under the bed/.test(out), 30000, 'the note after takeover');
      console.log('  the secret note survived the move ✔');
      await bob.call('terminal.close', { termId });
    } else {
      step('bob reopens the app: the same move is still there after reconnecting');
      await bob.stop();
      bob = mk('bob');
      await bob.start();
      assert.deepEqual(bob.profile.readSecret(`rental-${rentalId}`).backupHistory, history, 'the event is in the encrypted rental vault');
      await waitFor(() => rental()?.state === 'active', 60000, 'bob to reconnect on the saved profile');
      assert.deepEqual(rental().backupHistory, history, 'a same-epoch unlock must not add another move');
    }
    await bob.call('rental.end', { rentalId });
    step(`ALL GOOD in ${stamp()}`);
  } finally {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(`\nFAILED at ${stamp()}: ${e.stack || e.message}`);
  process.exit(1);
});
