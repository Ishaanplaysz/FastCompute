'use strict';
process.env.FASTCOMPUTE_PREPARE_IMAGES = process.env.FASTCOMPUTE_PREPARE_IMAGES || '0'; // tests never start the background system downloads
// "Stop sharing" with notice: alice hosts bob's mini-PC (no paid backup), carol also shares. Alice gives notice, takes it
// back ("Keep sharing"), then gives 30 minutes of notice again: carol is picked as the new PC, alice copies bob's disk
// there right away, and when the time is up the mini-PC moves to carol by itself, bob reconnects with his files, and
// alice's share turns off by itself (Trust Score -2 for 30 minutes of notice).
//   node scripts/dev.mjs node scripts/e2e-notice.js [--real-vm]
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
let failures = 0;
const check = (ok, what) => {
  console.log(`  [${stamp()}] ${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures += 1;
};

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-notice-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const toasts = [];
  const mk = (name) => {
    const e = new Engine({
      profileName: name,
      config: { root, vendorDir: path.join(defaultRoot(), 'vendor'), hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: !REAL },
      bridge: createStandaloneBridge({}),
      log: (l) => {
        if (/backup|took over|failed|refused|notice|stop /i.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.on('toast', (t) => {
      toasts.push({ name, ...t });
      console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`);
    });
    engines.push(e);
    return e;
  };
  const trustEvents = async (e) => (await hub.db.query(
    'select reason, delta from trust_events where user_id = $1 order by id', [e.user.id])).rows.map((t) => `${t.reason}:${t.delta}`);
  try {
    step(`hub + alice (host), carol (another host), bob (renter)${REAL ? ' with REAL mini-PCs' : ''}`);
    const alice = mk('alice');
    const carol = mk('carol');
    const bob = mk('bob');
    for (const e of engines) await e.start();
    await alice.signInDev('alice', AGREE);
    await carol.signInDev('carol', AGREE);
    await bob.signInDev('bob', AGREE);
    // (Room for 2 people at the same time: with bob on one place alice's share still has room, so the market shows it
    // again after "Keep sharing". A share with 1 place is full while bob uses it and is not listed: hub v11+.)
    for (const e of [alice, carol]) {
      await e.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 5, slots: 2 });
    }
    await waitFor(() => alice.hostRole.ready('minipc') && carol.hostRole.ready('minipc'), REAL ? 20 * 60000 : 30000, 'both hosts ready');
    await alice.freshSync();
    await carol.freshSync();

    step('bob rents from alice (no paid backup)');
    const aliceOffer = alice.sync.offers.find((o) => o.kind === 'minipc').id;
    const { rentalId } = await bob.call('rent.minipc', { agreeRules: RULES, offerId: aliceOffer, cores: 1, ramGb: 1, diskGb: 2, backup: false });
    const rental = () => bob.state().rentals.find((r) => r.id === rentalId);
    await waitFor(() => rental()?.state === 'active', REAL ? 6 * 60000 : 60000, 'the mini-PC to be ready');
    check(!rental().backup, 'no backup host was paid for');

    if (REAL) {
      step('bob writes a secret note on his private disk');
      let out = '';
      bob.on('terminal.data', (d) => { out += d.data; });
      const { termId } = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      await bob.call('terminal.write', { termId, data: 'echo "the cake is in the fridge" > ~/data/note.txt && sync && printf "WROTE-%s\\n" OK\r' });
      await waitFor(() => /WROTE-OK\r?\n/.test(out), 30000, 'the note to be written');
      await bob.call('terminal.close', { termId });
    }

    step('alice gives 10 minutes of notice, then changes her mind ("Keep sharing")');
    await alice.call('sharing.stopWithNotice', { kind: 'minipc', minutes: 5 }).then(
      () => check(false, 'only 10, 30 or 60 minutes'), (e) => check(/10, 30 or 60/.test(e.message), 'only 10, 30 or 60 minutes'));
    const first = await alice.call('sharing.stopWithNotice', { kind: 'minipc', minutes: 10 });
    check(first.rentals === 1 && first.trustChange === -4 && !!first.stoppingAt, `notice given: ${JSON.stringify(first)}`);
    check(alice.state().sharing.minipc.stoppingAt === first.stoppingAt, 'alice sees when her share stops');
    await bob.freshSync();
    check(!!rental().quitAt && rental().moving === true, 'bob sees the host is leaving and his mini-PC will move');
    console.log(`  bob sees: ${rental().notice}`);
    const listed = await bob.call('market.list', { kind: 'minipc' });
    check(!listed.some((o) => o.offerId === aliceOffer), 'alice\'s share takes no new renters');
    await carol.freshSync();
    check(carol.sync.hosting.find((h) => h.rental_id === rentalId)?.role === 'standby', 'carol holds room for the move');
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST });
    await bob.freshSync();
    await carol.freshSync();
    check(!alice.state().sharing.minipc.stoppingAt, 'alice is sharing again');
    check(!rental().quitAt, 'bob\'s rental stays');
    check(rental().backupHistory.length === 0, 'cancelled notice is not a host change');
    check(!carol.sync.hosting.some((h) => h.rental_id === rentalId && h.state !== 'ended'), 'carol is let go');
    check((await bob.call('market.list', { kind: 'minipc' })).some((o) => o.offerId === aliceOffer), 'alice\'s share is back on the market');
    check(toasts.some((t) => t.name === 'bob' && /host is staying/.test(t.text)), 'bob is told the host is staying');

    step('alice gives 30 minutes of notice; she copies bob\'s disk to the new PC right away');
    const second = await alice.call('sharing.stopWithNotice', { kind: 'minipc', minutes: 30 });
    check(second.rentals === 1 && second.trustChange === -2, `notice given: ${JSON.stringify(second)}`);
    await carol.freshSync();
    check(carol.sync.hosting.find((h) => h.rental_id === rentalId)?.role === 'standby', 'carol is the new PC');
    const e = alice.hostRole.vms.get(rentalId);
    await waitFor(() => e.backupAt && !e.backingUp && !e.backupWanted, REAL ? 10 * 60000 : 30000, 'the copy to arrive at carol');
    check(fs.existsSync(carol.hostRole.backupFile(rentalId)), 'carol keeps a locked copy of bob\'s disk');

    step('the time is up (pretend 30 minutes passed)');
    const oldHost = rental().host;
    await hub.db.query(`update rentals set quit_notice_at = now() - interval '30 minutes', quit_at = now() - interval '1 second'
                        where id = $1`, [rentalId]);
    await alice.freshSync(); // any sync moves it; alice's share then turns off by itself
    await waitFor(() => !alice.state().sharing.minipc.enabled, 30000, 'alice\'s share to turn off');
    check(!alice.state().sharing.minipc.stoppingAt, 'alice\'s share turned off by itself');
    check(toasts.some((t) => t.name === 'alice' && /stopped, as you asked/.test(t.text)), 'alice is told');
    check((await trustEvents(alice)).join(',') === 'left_with_short_notice:-2', 'alice loses 2 Trust Score (30 minutes of notice)');

    step('bob\'s mini-PC moves to carol; bob reconnects by himself');
    await bob.freshSync();
    await waitFor(() => rental()?.host !== oldHost && rental()?.state === 'active', REAL ? 6 * 60000 : 90000, 'the mini-PC to be ready on carol');
    console.log(`  bob's mini-PC is ${rental().state} again at ${rental().host}`);
    check(toasts.some((t) => t.name === 'bob' && /files came along/.test(t.text)), 'bob\'s files came along');
    check(toasts.some((t) => t.name === 'bob' && /Moving your mini-PC to its new PC/.test(t.text)), 'bob is told it is moving');
    check(!rental().quitAt, 'no notice on the new PC');
    check(rental().backupHistory.length === 1 && !rental().backupHistory[0].diskReset, 'one completed move with the original disk');
    await carol.freshSync();
    check(carol.sync.hosting.find((h) => h.rental_id === rentalId)?.role === 'main', 'carol is the host now');
    check(!alice.hostRole.vms.has(rentalId), 'alice stopped her copy of the mini-PC');

    if (REAL) {
      let out = '';
      bob.on('terminal.data', (d) => { out += d.data; });
      const { termId } = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      await bob.call('terminal.write', { termId, data: 'cat ~/data/note.txt\r' });
      await waitFor(() => /the cake is in the fridge/.test(out), 30000, 'the note after the move');
      console.log('  the secret note survived the move');
      await bob.call('terminal.close', { termId });
    }

    step('stopping with nobody renting turns off at once');
    const none = await carol.call('sharing.stopWithNotice', { kind: 'storage', minutes: 10 });
    check(none.rentals === 0 && none.stoppingAt === null, 'a share that is off stays off');
    await bob.call('rental.end', { rentalId });
    if (failures) throw new Error(`${failures} check(s) failed`);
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
