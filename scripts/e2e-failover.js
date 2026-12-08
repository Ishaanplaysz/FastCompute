'use strict';
process.env.FASTCOMPUTE_PREPARE_IMAGES = process.env.FASTCOMPUTE_PREPARE_IMAGES || '0'; // tests never start the background system downloads
// Backup host check: alice hosts bob's mini-PC, carol is the backup host. Alice keeps a locked copy of
// bob's private disk on carol; then alice disappears and carol takes over with bob's files.
//   node scripts/dev.mjs node scripts/e2e-failover.js [--real-vm]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' }; // the test person agrees to the Terms
const HOST = require('../engine/legal').load().hostVersion; // the host promise before sharing is turned on

const REAL = process.argv.includes('--real-vm');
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
    const bob = mk('bob');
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
      await bob.call('terminal.write', { termId, data: 'echo "treasure is under the bed" > ~/data/note.txt && sync && echo WROTE-OK\r' });
      await waitFor(() => /WROTE-OK/.test(out), 30000, 'the note to be written');
      await bob.call('terminal.close', { termId });
    }

    step('alice sends a locked backup of bob\'s disk to carol');
    alice.hostRole.backupTick();
    const e = alice.hostRole.vms.get(rentalId);
    await waitFor(() => e.backupAt, REAL ? 10 * 60000 : 30000, 'the backup to arrive');
    const backupFile = carol.hostRole.backupFile(rentalId);
    console.log(`  carol keeps ${(fs.statSync(backupFile).size / 1e6).toFixed(2)} MB of locked backup`);

    step('alice disappears (app closed, no goodbye)');
    const oldHost = rental().host;
    await alice.stop();
    await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [alice.user.id]);
    await bob.freshSync();
    await bob.renterRole.checkFailovers();
    await bob.freshSync();
    console.log(`  bob's rental now: ${rental()?.state} at ${rental()?.host}`);

    step('carol takes over; bob reconnects automatically');
    await waitFor(() => rental()?.host !== oldHost && rental()?.state === 'active', REAL ? 6 * 60000 : 90000, 'the mini-PC to be ready on carol');
    console.log(`  bob's mini-PC is ${rental().state} again at ${rental().host}`);
    if (!toasts.some((t) => t.name === 'bob' && /files came along/.test(t.text))) throw new Error('bob\'s files did not come along');

    if (REAL) {
      let out = '';
      bob.on('terminal.data', (d) => { out += d.data; });
      const { termId } = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      await bob.call('terminal.write', { termId, data: 'cat ~/data/note.txt\r' });
      await waitFor(() => /treasure is under the bed/.test(out), 30000, 'the note after takeover');
      console.log('  the secret note survived the move ✔');
      await bob.call('terminal.close', { termId });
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
