'use strict';
// End-to-end check on one PC: a local hub plus two engines, "alice" (hosts) and "bob" (rents),
// connected directly over TCP. Uses a pretend mini-PC unless --real-vm is given.
//   node scripts/dev.mjs node scripts/e2e-local.js [--real-vm] [--keep]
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
const KEEP = process.argv.includes('--keep');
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
    await sleep(250);
  }
}

async function assertRejects(promise, pattern, what) {
  try {
    await promise;
  } catch (e) {
    if (!pattern.test(e.message)) throw new Error(`${what} failed in an unexpected way: ${e.message}`);
    return;
  }
  throw new Error(`${what} should not work any more`);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-e2e-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = (name) => {
    const bridge = createStandaloneBridge({});
    // pretend GPU (the real one needs the app window); tests the tunnel + billing path
    bridge.gpuInfo = async () => ({ supported: true, name: 'Test GPU' });
    bridge.gpuRun = async (job) => ({ text: `pretend ${job.demo} done`, gpuSeconds: 1.5 });
    const e = new Engine({
      profileName: name,
      config: {
        root,
        vendorDir: path.join(defaultRoot(), 'vendor'),
        hub: { mode: 'local', url: hub.url },
        transport: 'tcp',
        fakeVm: !REAL,
      },
      bridge,
      log: (l) => {
        if (!/^sync:/.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.on('toast', (t) => console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`));
    engines.push(e);
    return e;
  };
  const cleanup = async () => {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    if (!KEEP) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  };

  try {
    step(`start hub (${hub.url}) and two engines${REAL ? ' (REAL mini-PC)' : ' (pretend mini-PC)'}`);
    const alice = mk('alice');
    const bob = mk('bob');
    await alice.start();
    await bob.start();
    await alice.signInDev('alice', AGREE);
    await bob.signInDev('bob', AGREE);
    console.log(`  credits: alice=${alice.state().user.credits} bob=${bob.state().user.credits}`);
    if (alice.state().user.credits !== 200 || bob.state().user.credits !== 200) throw new Error('expected 200 credits each');

    step('alice shares a mini-PC');
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 5 });
    await waitFor(() => alice.hostRole.ready('minipc'), REAL ? 20 * 60000 : 30000, 'alice ready to host');
    const offers = await waitFor(async () => {
      bob.syncNow();
      const l = await bob.call('market.list', { kind: 'minipc' });
      return l.length && l;
    }, 30000, 'an offer in the market');
    console.log(`  market: ${offers.map((o) => `${o.host} ${o.cap.cores} cores ${o.cap.ramGb} GB, ~${o.estPerHour}/h`).join('; ')}`);
    const all = await bob.call('market.list', { kind: 'all', limit: 50 });
    console.log(`  search everything: ${all.length} offer(s): ${all.map((o) => `${o.kind}/${o.host}/${o.cpuModel}`).join(', ')}`);
    if (!all.some((o) => o.kind === 'minipc' && o.cpuModel)) throw new Error('market.list all is missing kind/cpuModel');

    step('bob rents it');
    const { rentalId } = await bob.call('rent.minipc', { agreeRules: RULES, offerId: offers[0].offerId, cores: 1, ramGb: 1, diskGb: 2, backup: false });
    const rentalState = () => bob.state().rentals.find((r) => r.id === rentalId);
    let last = '';
    await waitFor(() => {
      const r = rentalState();
      const now = r ? `${r.state}: ${r.message}` : 'not visible yet';
      if (now !== last) {
        console.log(`  bob sees: ${now}`);
        last = now;
      }
      if (r?.state === 'error') throw new Error(r.message);
      return r?.state === 'active';
    }, REAL ? 6 * 60000 : 60000, 'the mini-PC to be ready');

    step('bob opens a terminal and types a command');
    let out = '';
    bob.on('terminal.data', (d) => { out += d.data; });
    const { termId } = await bob.call('terminal.open', { rentalId });
    await sleep(REAL ? 1500 : 300);
    await bob.call('terminal.write', { termId, data: 'echo hello-$((40+2))\r' });
    await waitFor(() => /hello-42/.test(out), 30000, `the echo output (got: ${JSON.stringify(out.slice(-300))})`);
    console.log(`  terminal output:\n${out.split(/\r?\n/).map((l) => `    | ${l}`).join('\n')}`);
    await bob.call('terminal.close', { termId });

    if (REAL) {
      step('real mini-PC checks: private disk and internet');
      let out2 = '';
      const unsub = (d) => { out2 += d.data; };
      bob.on('terminal.data', unsub);
      const t2 = await bob.call('terminal.open', { rentalId });
      await sleep(1500);
      await bob.call('terminal.write', { termId: t2.termId, data: 'df -h /home/fc/data | tail -1; curl -s -o /dev/null -w "web=%{http_code}\\n" https://example.com\r' });
      await waitFor(() => /web=\d+/.test(out2), 90000, 'disk + web check');
      console.log(out2.split(/\r?\n/).slice(-4).map((l) => `    | ${l}`).join('\n'));
      bob.off('terminal.data', unsub);
      await bob.call('terminal.close', { termId: t2.termId });
      // Renter-only internet: the mini-PC's web traffic went out through bob's PC, never through alice's.
      const viaBob = bob.renterRole.proxy?.bytes || 0;
      console.log(`  the mini-PC's internet went through bob's PC (${viaBob} bytes); alice runs no internet proxy`);
      if (/web=000/.test(out2) || !(viaBob > 0)) throw new Error("the mini-PC's internet did not go through the renter's PC");
      if ([...alice.hostRole.vms.values()].some((v) => v.proxy || v.internetOn)) throw new Error('the host still runs an internet proxy');

      step('Turbo: bob sends a Python job to his mini-PC');
      const jobDir = fs.mkdtempSync(path.join(root, 'job-'));
      fs.writeFileSync(path.join(jobDir, 'hello.py'), 'import platform\nprint("hello from", platform.node())\nopen("result.txt", "w").write(str(6 * 7))\n');
      const resultDir = fs.mkdtempSync(path.join(root, 'result-'));
      let tout = '';
      bob.on('turbo.output', (d) => { tout += d.data; });
      const { jobId } = await bob.call('turbo.sendJob', { files: [path.join(jobDir, 'hello.py')], preset: 'python', resultDir });
      const job = await waitFor(() => {
        const j = bob.state().turbo.jobs.find((x) => x.id === jobId);
        return j && ['done', 'failed'].includes(j.state) && j;
      }, 180000, 'the Turbo job');
      console.log(`  job ${job.state}: ${job.message}\n  output: ${tout.trim()}`);
      const got = fs.readFileSync(path.join(resultDir, 'result.txt'), 'utf8');
      if (job.state !== 'done' || got !== '42') throw new Error(`Turbo result wrong: ${job.state} ${got}`);
      console.log(`  result.txt came back: ${got}`);

      step('fc run: command line, results land in the current folder');
      const { startControlServer } = require('../engine/control');
      const ctl = startControlServer({ engine: bob, file: bob.profile.path('control.json') });
      await ctl.ready;
      const { spawn } = require('node:child_process');
      // async spawn: the engine lives in this process and must keep answering while fc runs
      const fcr = await new Promise((resolve) => {
        const p = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'fc.js'), '--profile', 'bob', 'run', 'python3 hello.py && ls -la > listing.txt'], {
          cwd: jobDir, env: { ...process.env, FASTCOMPUTE_ROOT: root },
        });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (d) => { stdout += d; });
        p.stderr.on('data', (d) => { stderr += d; });
        const timer = setTimeout(() => p.kill(), 180000);
        p.on('exit', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      ctl.close();
      console.log(`  fc exit ${fcr.status}\n  stdout: ${String(fcr.stdout).trim()}\n  stderr: ${String(fcr.stderr).trim().split('\n').slice(-2).join(' | ')}`);
      if (fcr.status !== 0 || !fs.existsSync(path.join(jobDir, 'result.txt')) || !fs.existsSync(path.join(jobDir, 'listing.txt'))) {
        throw new Error('fc run did not bring the files back');
      }
    }

    step('billing: alice reports usage, credits move');
    const before = { alice: Number(alice.user.credits_micro), bob: Number(bob.user.credits_micro) };
    await sleep(3000);
    await alice.hostRole.reportAll();
    await alice.freshSync();
    await bob.freshSync();
    const after = { alice: Number(alice.user.credits_micro), bob: Number(bob.user.credits_micro) };
    console.log(`  bob paid ${before.bob - after.bob} micro-credits, alice earned ${after.alice - before.alice}`);
    if (!(after.bob < before.bob) || !(after.alice > before.alice)) throw new Error('credits did not move');
    console.log(`  alice hosting: ${JSON.stringify(alice.state().hosting)}`);

    step('bob stops renting; alice cleans up');
    await bob.call('rental.end', { rentalId });
    alice.syncNow();
    await waitFor(() => !alice.hostRole.vms.has(rentalId), 60000, 'alice to delete the mini-PC');
    await waitFor(() => rentalState()?.state === 'ended', 30000, 'bob to see it ended');
    console.log(`  bob sees: ${rentalState().state}: ${rentalState().message}`);

    step('Cash hours: alice takes them, bob asks, alice says yes, his hours pay for the time; then a no');
    if ('cash' in bob.state().user || 'fees' in bob.state().user) throw new Error('Cash-credit fields still in the state');
    if (bob.state().user.fee !== 0.5) throw new Error(`expected a 50% fee, got ${bob.state().user.fee}`);
    await assertRejects(bob.call('wallet.testBuy', { credits: 100 }), /unknown|not/i, 'wallet.testBuy');
    await hub.db.query('update profiles set cash_hours_milli = 2000 where id = $1', [bob.user.id]); // 2 Cash hours
    await bob.freshSync();
    if (bob.state().user.cashHours !== 2 || bob.state().user.cashHourCredits !== 500) throw new Error(`bad Cash hours: ${JSON.stringify(bob.state().user)}`);
    await assertRejects(bob.call('rent.minipc', { agreeRules: RULES, offerId: offers[0].offerId, cores: 1, ramGb: 1, diskGb: 2, payWith: 'cash_hours' }),
      /does not take Bonus hours/, 'Cash hours on a host that does not take them');
    await alice.call('sharing.update', { kind: 'minipc', acceptCashHours: true });
    await assertRejects(bob.call('rent.storage', { agreeRules: RULES, gb: 1, payWith: 'cash_hours' }), /credits only/, 'storage with Cash hours');
    const takes = await waitFor(async () => {
      bob.syncNow();
      return (await bob.call('market.list', { kind: 'minipc' })).find((o) => o.acceptCashHours);
    }, 30000, 'an offer that takes Cash hours');
    const ask = await bob.call('rent.minipc', { agreeRules: RULES, offerId: takes.offerId, cores: 1, ramGb: 1, diskGb: 2, payWith: 'cash_hours' });
    if (ask.state !== 'requested') throw new Error(`expected a request, got ${ask.state}`);
    await bob.freshSync();
    await alice.freshSync();
    const asked = bob.state().rentals.find((r) => r.id === ask.rentalId);
    const request = alice.state().hosting.find((h) => h.id === ask.rentalId);
    console.log(`  bob sees: ${asked?.state}: ${asked?.message}; alice sees a request from ${request?.renter} (${request?.state})`);
    if (asked?.payWith !== 'cash_hours' || !asked.requestExpiresAt || asked.backup) throw new Error(`bad request row: ${JSON.stringify(asked)}`);
    if (request?.state !== 'requested' || request.payWith !== 'cash_hours' || !request.requestExpiresAt) throw new Error(`bad hosting row: ${JSON.stringify(request)}`);
    if (bob.state().accounts[0].stopsRentals !== 1) throw new Error('a waiting request should stop if bob leaves this PC');
    await alice.call('rental.answer', { rentalId: ask.rentalId, accept: true });
    await waitFor(() => {
      bob.syncNow();
      return bob.state().rentals.find((r) => r.id === ask.rentalId)?.state === 'active';
    }, REAL ? 6 * 60000 : 60000, 'the Cash-hours mini-PC');
    await sleep(2000);
    await alice.hostRole.reportAll();
    await bob.freshSync();
    const hoursLeft = bob.state().user.cashHours;
    const usedRow = bob.state().rentals.find((r) => r.id === ask.rentalId);
    console.log(`  bob used ${usedRow.hoursUsed} Cash hours, ${hoursLeft} left; credits not touched: ${bob.state().user.credits}`);
    if (!(hoursLeft < 2) || !(usedRow.hoursUsed > 0)) throw new Error('Cash hours did not pay for the time');
    const history = await bob.call('wallet.history');
    if (!history.ledger.some((l) => l.unit === 'cash_hours' && l.amount < 0)) throw new Error('no Cash-hours row in the wallet history');
    await bob.call('rental.end', { rentalId: ask.rentalId });
    alice.syncNow();
    await waitFor(() => !alice.hostRole.vms.has(ask.rentalId), 60000, 'alice to delete the Cash-hours mini-PC');
    const ask2 = await bob.call('rent.minipc', { agreeRules: RULES, offerId: takes.offerId, cores: 1, ramGb: 1, diskGb: 2, payWith: 'cash_hours' });
    await alice.freshSync();
    await alice.call('rental.answer', { rentalId: ask2.rentalId, accept: false });
    await bob.freshSync();
    const no = bob.state().rentals.find((r) => r.id === ask2.rentalId);
    console.log(`  second request: bob sees ${no?.state}: ${no?.message}`);
    if (no?.state !== 'denied') throw new Error(`expected the host's no, got ${no?.state}`);
    // A request still waiting when the host turns sharing off gets a "no" right away (it can't be said yes to later).
    const ask3 = await bob.call('rent.minipc', { agreeRules: RULES, offerId: takes.offerId, cores: 1, ramGb: 1, diskGb: 2, payWith: 'cash_hours' });
    await alice.freshSync();
    await alice.call('sharing.update', { kind: 'minipc', enabled: false });
    await bob.freshSync();
    const gone = bob.state().rentals.find((r) => r.id === ask3.rentalId);
    console.log(`  third request, then alice stops sharing: bob sees ${gone?.state}: ${gone?.message}`);
    if (gone?.state !== 'denied') throw new Error(`a waiting request should end when the host stops sharing, got ${gone?.state}`);
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, acceptCashHours: false });
    await waitFor(() => alice.hostRole.ready('minipc'), 30000, 'alice sharing again');

    step('accounts: bob adds a second account on his PC (his mini-PC here stops), switches back and removes it');
    const bobId = bob.user.id;
    const again = await bob.call('rent.minipc', { agreeRules: RULES, offerId: offers[0].offerId, cores: 1, ramGb: 1, diskGb: 2, backup: false });
    await waitFor(() => bob.state().rentals.find((r) => r.id === again.rentalId)?.state === 'active', REAL ? 6 * 60000 : 60000, 'the second mini-PC');
    await bob.freshSync();
    if (bob.state().accounts[0].stopsRentals !== 1) throw new Error(`expected 1 rental to stop, got ${bob.state().accounts[0].stopsRentals}`);
    await bob.signInDev('bob-work', AGREE);
    const work = bob.user.id;
    const names = () => bob.state().accounts.map((a) => `${a.name}${a.current ? '*' : ''}`).join(', ');
    console.log(`  accounts: ${names()}; bob-work has ${bob.state().user.credits} credits`);
    if (bob.state().accounts.length !== 2 || !bob.state().accounts[0].current || bob.state().user.credits !== 200) throw new Error(`bad accounts: ${names()}`);
    alice.syncNow();
    await waitFor(() => !alice.hostRole.vms.has(again.rentalId), 60000, "alice to delete the mini-PC of the account that left bob's PC");
    console.log('  bob\'s mini-PC stopped when he switched; alice deleted it');
    await bob.call('auth.switchAccount', { id: bobId });
    if (bob.user.id !== bobId) throw new Error('did not switch back to bob');
    await bob.call('auth.forgetAccount', { id: work });
    console.log(`  switched back and removed bob-work: ${names()}`);
    if (bob.state().accounts.length !== 1) throw new Error(`bad accounts: ${names()}`);

    step('storage: alice shares 1 GB, bob locks a file away and gets it back');
    await alice.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST, gb: 1 });
    await waitFor(() => alice.hostRole.ready('storage'), 30000, 'alice ready to keep files');
    await waitFor(async () => {
      bob.syncNow();
      return (await bob.call('market.list', { kind: 'storage' })).length;
    }, 30000, 'a storage offer');
    const { rentalIds } = await bob.call('rent.storage', { agreeRules: RULES, gb: 1 });
    await waitFor(async () => {
      await bob.freshSync();
      return bob.renterRole.renting.some((r) => r.kind === 'storage' && r.host?.address);
    }, 30000, 'the storage rental');
    const secret = require('node:crypto').randomBytes(3 * 1024 * 1024 + 123);
    const src = path.join(root, 'secret-plans.bin');
    fs.writeFileSync(src, secret);
    await bob.call('files.upload', { paths: [src] });
    const file = await waitFor(() => {
      const f = bob.state().storage.files.find((x) => x.name === 'secret-plans.bin');
      if (f?.error) throw new Error(f.error);
      return f && f.copies >= 1 && !(f.progress < 100) && f;
    }, 60000, 'the upload');
    console.log(`  uploaded ${file.name}: ${file.size} bytes, ${file.copies} cop${file.copies > 1 ? 'ies' : 'y'}`);
    const back = path.join(root, 'back.bin');
    await bob.renterRole.storage.download(file.id, back);
    if (!fs.readFileSync(back).equals(secret)) throw new Error('downloaded file is different');
    const blobs = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : blobs.push(path.join(d, e.name))));
    walk(alice.profile.settings.sharing.storage.folder);
    const leaked = blobs.some((b) => fs.readFileSync(b).includes(secret.subarray(1000, 1064)));
    console.log(`  downloaded copy matches; alice holds ${blobs.length} locked chunk file(s); plaintext visible to alice: ${leaked}`);
    if (leaked) throw new Error('host can read the file!');
    await bob.call('files.delete', { fileId: file.id });
    for (const id of rentalIds) await bob.call('rental.end', { rentalId: id });

    step('GPU: alice shares her GPU, bob runs a GPU job on it');
    await alice.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST });
    await waitFor(() => alice.hostRole.ready('gpu'), 30000, 'alice GPU ready');
    const gpuRes = await bob.call('gpu.runDemo', { demo: 'speedtest' });
    console.log(`  result: "${gpuRes.text}" (${gpuRes.gpuSeconds}s, ~${gpuRes.credits} credits)`);
    await sleep(1000);
    const gpuReport = await alice.hostRole.reportAll();
    void gpuReport;
    await bob.freshSync();
    const gpuRental = bob.state().rentals.find((r) => r.kind === 'gpu' && r.state !== 'ended');
    console.log(`  bob's GPU rental: ${gpuRental?.state} ${gpuRental?.message}, spent ${gpuRental?.spentCredits}`);
    if (gpuRental) await bob.call('rental.end', { rentalId: gpuRental.id });

    step('Share a part: alice shares a RAM part next to her whole PC; it never shows on the Rent page');
    await alice.call('sharing.update', { part: 'ram', enabled: true, agreeHost: HOST, ramGb: 1 });
    const partOffer = await waitFor(async () => {
      await alice.freshSync();
      return (alice.sync.offers || []).find((o) => o.kind === 'minipc' && o.share_as === 'ram' && o.active) || null;
    }, 30000, 'alice to publish the RAM part');
    bob.syncNow();
    if ((await bob.call('market.list', { kind: 'minipc' })).some((o) => o.offerId === partOffer.id)) {
      throw new Error('a RAM part showed up on the Rent page');
    }
    const ramParts = await bob.hub.rpc('list_offers', { p_kind: 'minipc', p_need: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_limit: 10, p_share_as: 'ram' });
    if (!ramParts.some((o) => o.offer_id === partOffer.id)) throw new Error('the RAM part is not listed for Add to My Computer');
    const part = await bob.hub.rpc('create_rental', {
      p_offer: partOffer.id, p_renter_device: bob.identity.deviceId, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false,
      p_agreed_rules: RULES,
    });
    if (part.purpose !== 'ram') throw new Error(`expected a RAM part rental, got ${part.purpose}`);
    await waitFor(async () => {
      await alice.freshSync();
      return alice.state().sharing.parts.ram.guests === 1;
    }, REAL ? 6 * 60000 : 60000, 'alice to host the RAM part');
    const hostedPart = alice.state().hosting.find((h) => h.id === part.rental_id);
    const shared = alice.state().sharing;
    console.log(`  RAM part: ${shared.parts.ram.status?.text} (hosting row: ${hostedPart?.shareAs}); whole PC: ${shared.minipc.guests} guests`);
    if (hostedPart?.shareAs !== 'ram' || shared.minipc.guests !== 0) throw new Error('the RAM part was counted as a whole-PC rental');
    let refused = '';
    try {
      await alice.call('sharing.update', { part: 'ram', ramGb: shared.max.parts.ram.ramGb + 1 });
    } catch (e) {
      refused = e.message;
    }
    console.log(`  too much RAM: "${refused}"`);
    if (!/already shared in Share your PC/.test(refused)) throw new Error('alice could share the same RAM twice');
    await bob.hub.rpc('end_rental', { p_rental: part.rental_id });
    await alice.call('sharing.update', { part: 'ram', enabled: false });
    if (!alice.state().sharing.minipc.enabled) throw new Error('turning off the RAM part turned off the whole PC');

    step(`ALL GOOD in ${stamp()}`);
  } finally {
    await cleanup();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(`\nFAILED at ${stamp()}: ${e.stack || e.message}`);
  process.exit(1);
});
