'use strict';
// The engine through the local test hub, the way the PC app uses it: the welcome credits, sharing with the host
// promise, the market, renting and ending a rental with the wallet adding up, Help tickets, bans, old apps and old
// hubs, safe links, sharing limits, the most accounts kept on one PC, the
// state the UI is promised (app/shared/contract.js) and the `fc status` command line.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// A fixed, made-up PC, so sharing limits are the same on every machine (and no PowerShell/QEMU probing).
const MACHINE = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: null, gpuSupported: false, accel: 'tcg', diskFreeGb: 200,
  windowsEdition: null, windowsBuild: null, win11Pro: false };
const machineModule = require.resolve('../engine/machine');
require.cache[machineModule] = { id: machineModule, filename: machineModule, loaded: true, exports: {
  detectMachine: async () => ({ ...MACHINE }),
  diskFreeGb: () => 35,
  // A made-up code for each PC (profile), like engine/machine.js gives in local hub mode.
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`test-pc:${extra}`).digest('hex'),
} };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { startControlServer } = require('../engine/control');
const { defaultRoot } = require('../engine/profile');
const { APP_VERSION } = require('../engine/version');
const { hubError } = require('../engine/hub/errors');
const { sendStatus } = require('../engine/net/secure-channel');
const legal = require('../engine/legal');

const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = legal.load();
const AGREE = { version: TERMS, ageGroup: 'adult' };
const WELCOME = 'Welcome! You got 200 free credits.';
const UPDATING = 'FastCompute is being updated. Please try again in a few minutes.';
const FC = path.join(__dirname, '..', 'bin', 'fc.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ROOT;
let hub;
const engines = [];
let hank; // shares his PC
let rita; // rents

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function mk(profileName, config = {}, bridgeOverrides = {}) {
  const dir = path.join(ROOT, 'profiles', profileName);
  fs.mkdirSync(dir, { recursive: true });
  const settings = path.join(dir, 'settings.json');
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ turbo: { folderEnabled: false } })); // no folders in the home folder
  const seen = { toasts: [], opened: [], mails: [], logs: [] };
  const bridge = {
    ...createStandaloneBridge({}),
    openExternal: async (url) => { seen.opened.push(url); },
    openMail: async (url) => { seen.mails.push(url); },
    installUpdate: async () => {},
    ...bridgeOverrides,
  };
  const e = new Engine({
    profileName,
    config: { root: ROOT, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true, resultsDir: path.join(ROOT, 'results'), ...config },
    bridge,
    log: (line) => seen.logs.push(line),
  });
  Object.assign(e, seen);
  e.on('toast', (t) => e.toasts.push(t));
  engines.push(e);
  await e.start();
  return e;
}

// Someone else on their own PC (their own PC code, so their own free 200 credits). They used FastCompute on 7 days,
// so what they earn is not held for 24 hours (that is tested in hub-db.test.js).
async function dbUser(name) {
  const uid = await hub.db.upsertUser({ provider: 'dev', sub: `db-${name}`, email: `${name}@db.test`, meta: { full_name: name } });
  await hub.db.call(uid, 'ensure_profile', { p_pc_code: crypto.createHash('sha256').update(`db-pc:${name}`).digest('hex') });
  await hub.db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await hub.db.call(uid, 'accept_terms', { p_version: TERMS, p_age_group: 'adult' });
  return uid;
}

async function dbDevice(uid, name) {
  const d = await hub.db.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: { accel: 'tcg' } });
  await hub.db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

const micro = async (uid) => Number((await hub.db.query('select credits_micro from profiles where id = $1', [uid])).rows[0].credits_micro);
const ledgerSum = async (uid) => Number((await hub.db.query(
  "select coalesce(sum(delta_micro), 0) as s from ledger where user_id = $1 and coalesce(currency, 'platform') = 'platform'", [uid])).rows[0].s);
const offerOf = async (e) => (await hub.db.query(
  "select * from offers where device_id = $1 and kind = 'minipc' and coalesce(share_as, 'pc') = 'pc'", [e.identity.deviceId])).rows[0];

test.before(async () => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'engine-flows-'));
  hub = await startHub({ port: 0, dataDir: null });
  hank = await mk('pc-host');
  rita = await mk('pc-renter');
  await hank.signInDev('hank', AGREE);
  await rita.signInDev('rita', AGREE);
});

test.after(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  await hub?.close().catch(() => {});
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('a new account gets 200 free credits and one welcome, not a new welcome every time the app opens', async () => {
  const s = rita.state();
  assert.equal(s.user.name, 'rita');
  assert.equal(s.user.credits, 200);
  assert.equal(s.legal.termsNeeded, false);
  assert.equal(rita.toasts.filter((t) => t.text === WELCOME).length, 1);
  const wallet = await rita.call('wallet.history');
  assert.deepEqual(wallet.ledger.map((l) => [l.amount, l.unit, l.reason]), [[200, 'credits', 'signup_bonus']]);
  assert.deepEqual((await rita.call('wallet.earnings')).map((d) => d.credits), [0, 0, 0, 0, 0, 0, 0]);

  // The app is closed and opened again: it carries on as rita by itself.
  await rita.stop();
  rita = await mk('pc-renter');
  await waitFor(() => rita.user, 20000, 'rita to be signed in again');
  assert.equal(rita.state().user.credits, 200);
  await sleep(200);
  assert.deepEqual(rita.toasts.filter((t) => t.text === WELCOME), [], 'rita was already welcomed on this PC');
  const again = await rita.call('wallet.history');
  assert.equal(again.ledger.filter((l) => l.reason === 'signup_bonus').length, 1, 'the bonus is given once');
});

test('private candidate keeps rentals on this PC and serves GPU help without internet or router setup', async () => {
  const e = await mk('private-host', { packaged: true, loopbackOnly: true, updates: false, hotfix: false },
    { relayStart: async () => { throw new Error('unexpected relay window'); } });
  await e.signInDev('private-host', AGREE);
  await waitFor(() => e.hubHasLinks(), 5000, 'the hub version');
  await e.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 1, ramGb: 2, diskGb: 2 });
  await waitFor(() => e.hostRole.address, 5000, 'local listener');
  e.relay.setEnabled(true);
  assert.equal(e.relay.portmap, null);
  assert.deepEqual(Object.keys(e.publishedAddress()), ['tcp']);
  assert.match(e.publishedAddress().tcp, /^127\.0\.0\.1:\d+$/);
  for (const address of [{ tcp: '192.0.2.1:1234' }, { tcp: '127.0.0.1:1234', onion: 'example.onion' }]) {
    await assert.rejects(e.renterRole.openTunnel({ host: { pubkey: 'test', address } }, { kind: 'gpu' }), /on this PC/);
  }
  const port = await e.renterRole.ensureProxy();
  assert.equal(e.renterRole.proxy.ownAddresses, null);
  const get = (target) => new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port, path: target }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(await get('http://example.invalid/'), 403);
  assert.equal(await get('http://gpu.fastcompute.internal/fcgpu.py'), 200);
  await e.call('sharing.update', { kind: 'minipc', enabled: false });
  await e.stop();
});

test('turning sharing on needs the host promise every time, and the share shows in the market', async () => {
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true }), { message: 'Please agree to the host rules first.' });
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: `${HOST}x` }), /host rules first/);
  assert.equal(hank.state().sharing.minipc.enabled, false);

  const prices = { cpuCoreHour: 1.25, ramGbHour: 0.5, diskGbDay: 0.2 };
  const sharing = await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 4, diskGb: 20, prices });
  assert.equal(sharing.minipc.enabled, true);
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share to be published");
  assert.deepEqual(offer.cap, { cores: 2, ram_gb: 4, disk_gb: 20 });
  assert.equal(Number(offer.prices.cpu_core_h), 1_250_000);
  const { rows: promises } = await hub.db.query("select version from consents where user_id = $1 and kind = 'host'", [hank.user.id]);
  assert.deepEqual(promises.map((p) => p.version), [HOST], "hank's host promise was recorded");

  const market = async (e) => (await e.call('market.list', { kind: 'minipc' })).find((o) => o.offerId === offer.id);
  const listed = await waitFor(() => market(rita), 20000, "hank's share in rita's market");
  assert.equal(listed.kind, 'minipc');
  assert.equal(listed.host, `Host #${hank.identity.deviceAlias}`);
  assert.deepEqual(listed.cap, { cores: 2, ramGb: 4, diskGb: 20 });
  assert.equal(listed.prices.cpuCoreHour, 1.25);
  assert.equal(listed.prices.ramGbHour, 0.5);
  assert.equal(listed.online, true);
  assert.equal(listed.internet, true, "a mini-PC uses the renter's own internet");
  assert.equal(await market(hank), undefined, 'nobody sees their own share in the market');
  const all = await rita.call('market.list', { kind: 'all' });
  assert.ok(all.some((o) => o.offerId === offer.id));

  await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 2 } });
  await waitFor(async () => (await market(rita))?.prices.cpuCoreHour === 2, 20000, 'the new price in the market');

  // Turned off right after a change (before the next sync shows the offer): it must still be turned off at the hub.
  await hank.call('sharing.update', { kind: 'minipc', enabled: false }); // turning it off never needs the promise
  assert.equal((await offerOf(hank)).active, false, 'the hub was told at once');
  await waitFor(async () => !(await market(rita)), 20000, 'the share to leave the market');
  assert.equal((await offerOf(hank)).active, false);
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true }), /host rules first/, 'asked again next time');
});

test('People at the same time: the PC is split into equal places at the hub (v11) and in the market', async () => {
  const { rows: [meta] } = await hub.db.query('select hub_version from hub_meta where id = 1');
  await hub.db.query('update hub_meta set hub_version = greatest(hub_version, 11) where id = 1');
  await hank.checkHub();
  try {
    await assert.rejects(hank.call('sharing.update', { kind: 'minipc', slots: 5 }), /between 1 and 4/);
    const sharing = await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 4, ramGb: 8, diskGb: 40, slots: 2 });
    assert.equal(sharing.minipc.slots, 2);
    const offer = await waitFor(async () => {
      const o = await offerOf(hank);
      return o?.active && o.slots === 2 ? o : null;
    }, 20000, 'the places at the hub');
    const listed = await waitFor(async () => (await rita.call('market.list', { kind: 'minipc' })).find((o) => o.offerId === offer.id),
      20000, 'the split PC in the market');
    assert.deepEqual([listed.slots, listed.slotsFree], [2, 2]);
    assert.deepEqual(listed.slotCap, { cores: 2, ramGb: 4, diskGb: 20 });
    assert.deepEqual(listed.cap, { cores: 2, ramGb: 4, diskGb: 20 }, 'one person never gets more than one place');

    // Sharing fewer cores than people lowers the people; picking more people than cores is refused.
    assert.equal((await hank.call('sharing.update', { kind: 'minipc', cores: 1 })).minipc.slots, 1);
    await assert.rejects(hank.call('sharing.update', { kind: 'minipc', slots: 2 }), { message: 'Each person needs at least 1 core and 1 GB of memory. Pick up to 1 person.' });
    await waitFor(async () => (await offerOf(hank))?.slots === 1, 20000, 'one place at the hub');
  } finally {
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
    await hub.db.query('update offers set slots = null where device_id = $1', [hank.identity.deviceId]);
    await hub.db.query('update hub_meta set hub_version = $1 where id = 1', [meta.hub_version]);
    await hank.checkHub();
  }
});

test('a share turned off right after it was first turned on is off at the hub too', async (t) => {
  // Until its next sync (and until the hub's answer to publishing it arrives) this PC has not seen its new offer;
  // turning it off must still reach the hub, or the market keeps showing a PC whose app says it is not sharing.
  const pc = await mk('pc-quick');
  await pc.signInDev('quinn', AGREE);
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
    setTimeout(resolve, 15000).unref(); // never hangs the run
  });
  t.after(() => open());
  const rpc = pc.hub.rpc.bind(pc.hub);
  pc.hub.rpc = async (fn, args) => {
    if (fn === 'device_sync') await gate; // no sync finishes during this test
    const answer = await rpc(fn, args);
    if (fn === 'upsert_offer' && args.p_active) await gate; // the hub's answer to publishing it arrives late
    return answer;
  };
  await pc.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 1, ramGb: 1, diskGb: 5 });
  await waitFor(async () => (await offerOf(pc))?.active, 10000, 'the share to be published');
  await pc.call('sharing.update', { kind: 'minipc', enabled: false });
  assert.equal((await offerOf(pc)).active, false);
  assert.equal(pc.state().sharing.minipc.enabled, false);
});

test('GPU rentals: a second WebGPU card is opt-in and neither rental falls back to the other card', async (t) => {
  const config = { packaged: false, multiGpu: true };
  const primary = 'Test GPU';
  const extra = { key: 'a0123456789abcdef', name: 'Test second GPU' };
  const toggles = [];
  const jobs = [];
  let scanned = false;
  let unplugged = false;
  const host = await mk('gpu-host', { ...config, multiAdapter: true }, {
    gpuInfo: async () => ({ supported: true, name: primary }),
    gpuAdapters: async () => { scanned = true; return [extra]; },
    gpuAdapter: async (key, enabled) => {
      toggles.push([key, enabled]);
      return enabled ? extra : null;
    },
    gpuRun: async ({ demo }, unit) => {
      jobs.push(unit);
      if (unit && unplugged) throw new Error('The second GPU is unavailable.');
      return { text: `${demo} on ${unit ? extra.name : primary}`, gpuSeconds: 0 };
    },
  });
  const renter = await mk('gpu-renter', config);
  t.after(async () => {
    await renter.stop();
    await host.stop();
  });
  await host.signInDev('gpu-host', AGREE);
  await renter.signInDev('gpu-renter', AGREE);
  await host.checkHub();
  assert.ok(host.hubInfo?.hub >= 16, 'extra cards need hub v16');
  assert.ok(!('gpuTime' in host.state().sharing));
  const market = async () => (await renter.call('market.list', { kind: 'gpu' }))
    .filter((o) => o.host === `Host #${host.identity.deviceAlias}`);
  const offer = (name) => waitFor(async () => (await market()).find((o) => o.online && o.gpuName === name),
    20000, `${name} in the market`);

  await host.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST, gpuTimePct: 50, prices: { gpuMinute: 0.6 } });
  assert.ok(!('gpuTimePct' in host.state().sharing.gpu));
  const main = await offer(primary);
  await host.call('gpu.listAdapters', {});
  assert.ok(scanned);
  assert.deepEqual((await market()).map((o) => o.offerId), [main.offerId], 'scanning does not share a card');
  await host.call('gpu.shareAdapter', { key: extra.key, enabled: true });
  const second = await offer(extra.name);
  assert.notEqual(second.offerId, main.offerId);

  for (const o of [main, second]) assert.ok(!('gpuTimePct' in o));
  await assert.rejects(renter.call('rent.gpu', { offerId: main.offerId, expectedGpuName: extra.name }), /graphics card changed/i);
  const firstRental = await renter.call('rent.gpu', { offerId: main.offerId, expectedGpuName: primary });
  const secondRental = await renter.call('rent.gpu', { offerId: second.offerId, expectedGpuName: extra.name });
  await host.freshSync();
  await renter.freshSync();
  const choice = ({ rentalId }, listed) => {
    const card = renter.state().rentals.find((r) => r.id === rentalId);
    assert.equal(card.gpuName, listed.gpuName);
    assert.ok(!('gpuTimePct' in card));
    assert.ok(card.gpuDemo?.device);
    assert.equal(card.gpuDemo.price, listed.prices.gpuMinute);
    assert.equal(card.gpuDemo.payWith, 'platform');
    return card.gpuDemo;
  };
  const a = choice(firstRental, main);
  const b = choice(secondRental, second);
  assert.notEqual(a.device, b.device);
  const run = (selection) => renter.call('gpu.runDemo', { demo: 'speedtest', ...selection });
  assert.equal((await run(a)).text, `speedtest on ${primary}`);
  assert.equal((await run(b)).text, `speedtest on ${extra.name}`);
  unplugged = true;
  await assert.rejects(run(b), /unavailable/);
  assert.deepEqual(jobs, [undefined, extra.key, extra.key], 'no retry on the primary GPU');

  await renter.call('rental.end', { rentalId: secondRental.rentalId });
  await host.freshSync();
  await host.call('gpu.shareAdapter', { key: extra.key, enabled: false });
  assert.deepEqual(toggles, [[extra.key, true], [extra.key, false]]);
  await renter.freshSync();
  await assert.rejects(run(b), /no longer available/, 'a stale selection cannot run on the remaining rental');
  assert.equal((await run(a)).text, `speedtest on ${primary}`);
  assert.deepEqual(jobs, [undefined, extra.key, extra.key, undefined]);
  await renter.call('rental.end', { rentalId: firstRental.rentalId });
  await host.freshSync();
  assert.deepEqual((await market()).map((o) => o.offerId), [main.offerId]);
  await host.call('sharing.update', { kind: 'gpu', enabled: false });
  assert.deepEqual(await market(), []);
});

for (const departure of ['notice', 'offline']) {
  test(`GPU rentals: a host leaves (${departure}); the next job can use a second approved host`, async (t) => {
    const jobs = [];
    const extra = { key: 'a1123456789abcdef', name: 'Second host extra GPU' };
    const config = { packaged: false, multiGpu: true };
    const start = async (name, bridge) => {
      const e = await mk(`gpu-${departure}-${name}`, { ...config, multiAdapter: name === 'b' }, bridge);
      t.after(() => e.stop());
      await e.signInDev(`gpu-${departure}-${name}`, AGREE);
      await e.checkHub();
      return e;
    };
    const renter = await start('renter');
    const share = async (name, gpuMinute) => {
      const host = await start(name, {
        gpuInfo: async () => ({ supported: true, name: `GPU ${name}` }),
        gpuAdapters: async () => [extra],
        gpuAdapter: async (key, enabled) => enabled ? extra : null,
        gpuRun: async ({ demo }, unit) => {
          jobs.push([name, unit]);
          await sleep(90); // the real host and client both cap billed seconds at elapsed time
          return { text: `${demo} on ${name}`, gpuSeconds: name === 'a' ? 0.03 : 0.06 };
        },
      });
      await host.call('sharing.update', { kind: 'gpu', enabled: true, agreeHost: HOST, prices: { gpuMinute } });
      await waitFor(() => host.hostRole.ready('gpu'), 10000, `GPU ${name} ready`);
      if (name === 'b') {
        await host.call('gpu.listAdapters');
        await host.call('gpu.shareAdapter', { key: extra.key, enabled: true });
      }
      const offer = await waitFor(async () => (await renter.call('market.list', { kind: 'gpu' })).find((o) =>
        o.online && o.host === `Host #${host.identity.deviceAlias}` && o.gpuName === (name === 'b' ? extra.name : `GPU ${name}`)),
      10000, `GPU ${name} offer`);
      const { rentalId } = await renter.call('rent.gpu', { offerId: offer.offerId, expectedPrices: offer.prices });
      await host.freshSync();
      await renter.freshSync();
      const card = () => renter.state().rentals.find((r) => r.id === rentalId);
      const quote = card().gpuDemo;
      assert.equal(quote.price, gpuMinute);
      assert.equal(quote.payWith, 'platform');
      return { host, rentalId, offer, card, quote, run: () => renter.call('gpu.runDemo', { demo: 'speedtest', ...quote }) };
    };
    const a = await share('a', 0.6);
    const b = await share('b', 1.2);
    const before = await micro(renter.user.id);
    const row = async (id) => (await hub.db.query('select * from rentals where id = $1', [id])).rows[0];
    if (departure === 'notice') {
      const notice = await a.host.call('sharing.stopWithNotice', { kind: 'gpu', minutes: 10 });
      await renter.freshSync();
      assert.equal(a.card().quitAt && Date.parse(a.card().quitAt), Date.parse(notice.stoppingAt));
      assert.equal(a.card().moving, false);
      assert.match(a.card().notice, /rental ends/i);
      assert.match(a.card().notice, /jobs do not move/i);
    }
    assert.equal((await a.run()).text, 'speedtest on a');
    await waitFor(async () => Number((await row(a.rentalId)).gpu_renter_s) === 0.03, 5000, 'first GPU confirmation');
    if (departure === 'notice') {
      // No periodic report: the last job must settle when the host sees the end.
      await hub.db.query(`update rentals set quit_notice_at = now() - interval '10 minutes', quit_at = now() where id = $1`, [a.rentalId]);
      await a.host.freshSync();
    } else {
      await a.host.hostRole.reportAll();
      await a.host.stop(); // default card: stop heartbeats and the listener without giving up the lease
      await hub.db.query(`update devices set last_seen = now() - interval '3 minutes' where id = $1`, [a.host.identity.deviceId]);
      await renter.freshSync();
      await renter.renterRole.checkFailovers();
      assert.equal((await row(a.rentalId)).state, 'active', 'a brief outage keeps the lease');
      assert.equal(a.card().state, 'error', 'do not show a disconnected GPU as running');
      assert.match(a.card().message, /offline/i);
    }
    await renter.freshSync();
    assert.equal(a.card().gpuDemo, null);
    await assert.rejects(a.run(), /no longer available/);
    assert.deepEqual(b.card().gpuDemo, b.quote);
    assert.equal((await b.run()).text, 'speedtest on b');
    await waitFor(async () => Number((await row(b.rentalId)).gpu_renter_s) === 0.06, 5000, 'second GPU confirmation');
    if (departure === 'offline') {
      await hub.db.query(`update devices set last_seen = now() - interval '16 minutes' where id = $1`, [a.host.identity.deviceId]);
      await renter.renterRole.checkFailovers();
    }
    assert.equal((await row(a.rentalId)).end_reason, departure === 'offline' ? 'host_lost' : 'host_left');
    await renter.freshSync();
    assert.equal(a.card().state, 'ended');
    assert.equal(a.card().notice, null);
    assert.deepEqual(b.card().gpuDemo, b.quote);
    await b.host.call('gpu.shareAdapter', { key: extra.key, enabled: false });
    await renter.freshSync();
    await assert.rejects(b.run(), /no longer available/);
    assert.ok(!renter.state().rentals.some((r) => r.gpuDemo), 'the unapproved default card is not a replacement');
    assert.deepEqual(jobs, [['a', undefined], ['b', extra.key]]);

    for (const [part, seconds, cost] of [[a, 0.03, 300], [b, 0.06, 1200]]) {
      await waitFor(async () => Number((await row(part.rentalId)).gpu_host_s) > 0, 5000, 'final GPU report');
      const r = await row(part.rentalId);
      assert.equal(r.state, 'ended');
      assert.deepEqual([r.host_device, r.host_offer, r.epoch, r.standby_device], [part.host.identity.deviceId, part.offer.offerId, 1, null]);
      assert.equal(r.prices.gpu_min, part.quote.price * 1e6);
      assert.deepEqual([r.gpu_host_s, r.gpu_renter_s, r.gpu_billed_s].map(Number), [seconds, seconds, seconds]);
      assert.equal(Number(r.charged_micro), cost);
      assert.equal((await hub.db.query('select used from offers where id = $1', [r.host_offer])).rows[0].used.slots, 0);
      const { rows } = await hub.db.query('select * from ledger where rental_id = $1 order by id', [r.id]);
      assert.deepEqual(rows.map((l) => [l.user_id, l.reason, Number(l.delta_micro)]),
        [[renter.user.id, 'rent', -cost], [part.host.user.id, 'earn', cost / 2]]);
    }
    assert.equal(before - await micro(renter.user.id), 1500);
  });
}

test('renting, paying and ending: the wallet adds up and no credits appear or vanish', async () => {
  const host = await dbUser('dora');
  const hostDev = await dbDevice(host, 'dora-pc');
  const offer = await hub.db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 2_000_000, ram_gb_h: 500_000, disk_gb_day: 0, net_gb: 0 }, p_internet: true, p_agreed_host: HOST,
  });
  const before = { rita: await micro(rita.user.id), host: await micro(host) };

  const r = await rita.call('rent.minipc', { offerId: offer.id, cores: 2, ramGb: 2, diskGb: 5, backup: false, agreeRules: RULES });
  assert.equal(r.state, 'starting');
  assert.ok(rita.toasts.some((t) => /Your mini-PC is starting/.test(t.text)));
  await rita.freshSync();
  const rental = rita.state().rentals.find((x) => x.id === r.rentalId);
  assert.equal(rental.kind, 'minipc');
  assert.deepEqual(rental.spec, { cores: 2, ramGb: 2, diskGb: 5 });
  assert.equal(rental.payWith, 'platform');
  assert.equal(rental.spentCredits, 0);
  assert.equal(rita.state().user.credits, 200, 'nothing is paid up front');

  // Ten minutes of use: 2 cores and 2 GB (v15: the renter's app said the mini-PC is ready ten minutes ago).
  await hub.db.query("update rentals set last_report = now() - interval '600 seconds', ready_at = now() - interval '600 seconds' where id = $1", [r.rentalId]);
  await hub.db.call(host, 'report_usage', { p_rental: r.rentalId, p_device: hostDev, p_usage: { cpu_core_s: 1200, ram_gb_s: 1200 } });
  await rita.call('rental.end', { rentalId: r.rentalId });
  await rita.call('rental.end', { rentalId: r.rentalId }); // a double click is harmless
  await rita.freshSync();

  const { rows: [row] } = await hub.db.query('select state, charged_micro from rentals where id = $1', [r.rentalId]);
  const charged = Number(row.charged_micro);
  assert.equal(row.state, 'ended');
  assert.ok(Math.abs(charged - 833_333) <= 1, `charged ${charged} micro-credits`);
  const after = { rita: await micro(rita.user.id), host: await micro(host) };
  assert.equal(before.rita - after.rita, charged, 'the renter paid exactly what the rental cost');
  const earned = after.host - before.host;
  assert.equal(earned, Math.floor(charged / 2), 'the host got half (the platform fee is the other half)');
  assert.equal(after.rita + after.host + (charged - earned), before.rita + before.host, 'nothing appeared or vanished');
  assert.equal(await ledgerSum(rita.user.id), after.rita, "every change to rita's credits is in her ledger");
  assert.equal(await ledgerSum(host), after.host, "every change to the host's credits is in the host's ledger");

  const s = rita.state();
  assert.equal(s.user.credits, Math.round(after.rita / 1e4) / 100);
  const ended = s.rentals.find((x) => x.id === r.rentalId);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.spentCredits, charged / 1e6);
  const wallet = await rita.call('wallet.history');
  const total = wallet.ledger.reduce((sum, l) => sum + l.amount, 0);
  assert.equal(Math.round(total * 1e6), after.rita, 'Wallet history keeps every microcredit');
  assert.equal(Math.round(total * 100) / 100, s.user.credits, 'the wallet page adds up to the balance');
  assert.ok(wallet.ledger.some((l) => l.reason === 'rent' && l.amount < 0 && l.unit === 'credits'));
});

test('PC admission: editing hours never enables sharing and a request starts only after Home approves', async (t) => {
  const host = await mk('ask-host');
  const renter = await mk('ask-renter');
  t.after(async () => {
    await renter.stop();
    await host.stop();
  });
  await host.signInDev('ask-host', AGREE);
  await renter.signInDev('ask-renter', AGREE);
  const change = (p) => host.call('sharing.update', { kind: 'minipc', ...p });
  const pc = () => host.state().sharing.minipc;
  assert.deepEqual([pc().requireApproval, pc().dailyWindow], [false, null]);
  await assert.rejects(change({ dailyWindow: { start: '10:00', end: '10:00' } }), /start and end/);
  await assert.rejects(change({ requireApproval: 'false' }), /whether to approve/);
  await assert.rejects(change({ kind: 'storage', requireApproval: true }), /only to whole PCs/);
  const info = host.hubInfo;
  host.hubInfo = { ...info, host_controls: false };
  await assert.rejects(change({ requireApproval: true }), /newer hub/);
  host.hubInfo = info;
  const time = (n) => new Date(Date.now() + n * 3600_000).toTimeString().slice(0, 5);
  const closed = { start: time(3), end: time(5) };
  await change({ dailyWindow: closed, requireApproval: true });
  assert.equal(pc().enabled, false);
  assert.ok(!(await offerOf(host))?.active);
  await assert.rejects(change({ enabled: true }), /host rules/);
  await change({ enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10, slots: 2 });
  const offer = await waitFor(async () => {
    const o = await offerOf(host);
    return o?.active && o;
  }, 20000, 'sharing with a closed window');
  assert.deepEqual(offer.daily_window, { ...closed, zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const listed = async () => (await renter.call('market.list', { kind: 'minipc', limit: 50 })).find((o) => o.offerId === offer.id);
  assert.equal(await listed(), undefined);
  await change({ dailyWindow: null });
  const open = await listed();
  assert.equal(open.requireApproval, true);
  assert.equal(open.dailyWindow, undefined);
  const pick = { offerId: open.offerId, os: 'alpine', cores: 1, ramGb: 1, diskGb: 5, backup: false, agreeRules: RULES,
    expectedPrices: open.prices, expectedApproval: true };
  await change({ requireApproval: false });
  await assert.rejects(renter.call('rent.minipc', pick), /approval changed/);
  await change({ requireApproval: true });
  const { rentalId, state } = await renter.call('rent.minipc', pick);
  assert.equal(state, 'requested');
  await Promise.all([host.freshSync(), renter.freshSync()]);
  const mine = () => renter.state().rentals.find((r) => r.id === rentalId);
  const request = host.state().hosting.find((r) => r.id === rentalId);
  assert.deepEqual([request.state, request.free, request.payWith, pc().guests], ['requested', false, 'platform', 0]);
  assert.equal(request.requestExpiresAt, mine().requestExpiresAt);
  assert.match(mine().message, /Waiting for host approval/);
  assert.deepEqual([mine().startedAt, mine().start, mine().login, mine().internet, mine().spentCredits], [null, null, null, null, 0]);
  assert.equal(host.hostRole.vms.has(rentalId), false);
  assert.equal(renter.renterRole.sessions.has(rentalId), false);
  await assert.rejects(host.call('rental.answer', { rentalId, accept: 'false' }), /Yes or No/);
  assert.equal((await host.call('rental.answer', { rentalId, accept: true })).state, 'starting');
  await renter.freshSync();
  await waitFor(() => mine()?.state === 'active', 20000, 'the approved fake mini-PC');
  assert.equal(mine().os, 'alpine');
  assert.ok(await listed(), 'a second place is still free');
  await change({ dailyWindow: closed });
  await host.freshSync();
  assert.equal(await listed(), undefined);
  assert.match(pc().status.text, /Outside sharing hours/);
  assert.equal(pc().guests, 1);
  assert.equal(host.hostRole.vms.has(rentalId), true);
  assert.equal(mine().state, 'active');
  await renter.call('rental.end', { rentalId });
  await host.freshSync();
  await change({ enabled: false });
  await change({ dailyWindow: null, requireApproval: false });
  assert.equal((await offerOf(host)).active, false);
});

test('renting Ubuntu again: an early hub sync cannot boot Terminal before the selected edition is saved', async (t) => {
  const host = await mk('edition-host');
  const renter = await mk('edition-renter');
  t.after(async () => {
    await renter.stop();
    await host.stop();
  });
  await host.signInDev('edition-host', AGREE);
  await renter.signInDev('edition-renter', AGREE);
  await host.hostRole.ensureUbuntu('ubuntu2604');
  await host.hostRole.ensureUbuntu('ubuntu2604-server');
  await host.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  await host.freshSync();
  const offer = await waitFor(async () => {
    const list = await renter.call('market.list', { kind: 'minipc' });
    return list.find((o) => o.host === `Host #${host.identity.deviceAlias}` && o.online);
  }, 20000, 'the Ubuntu host');
  assert.equal(offer.desktops.ubuntu2604.state, 'ready');
  assert.equal(offer.servers.ubuntu2604.state, 'ready');

  // A scheduled sync can already see the committed rental while the create response is in flight.
  const rpc = renter.hub.rpc.bind(renter.hub);
  let syncedIds;
  renter.hub.rpc = async (fn, args) => {
    const result = await rpc(fn, args);
    if (fn === 'device_sync') syncedIds = result.renting.map((r) => r.rental_id);
    if (fn === 'create_rental') {
      await host.freshSync();
      await renter.freshSync();
      assert.ok(syncedIds.includes(result.rental_id), 'the hub already returned the rental');
      assert.ok(!renter.state().rentals.some((r) => r.id === result.rental_id), 'no placeholder Terminal card');
      assert.equal(renter.renterRole.sessions.has(result.rental_id), false, 'no connection before the OS is known');
    }
    return result;
  };
  const spec = { offerId: offer.offerId, cores: 1, ramGb: 2, diskGb: 5 };
  for (const edition of ['server', 'desktop']) {
    const pick = { os: 'ubuntu2604', edition, agreeRules: RULES };
    let id;
    if (edition === 'server') {
      id = (await renter.call('rent.minipc', { ...spec, ...pick, backup: false })).rentalId;
    } else {
      const cart = await renter.call('cart.add', { ...spec, kind: 'pc' });
      [id] = (await renter.call('cart.assemble', { ...pick, revision: cart.revision, keepFiles: false })).rentalIds;
    }
    await renter.freshSync();
    const ready = await waitFor(() => renter.state().rentals.find((r) => r.id === id && r.state === 'active'), 30000, edition);
    assert.deepEqual([ready.os, ready.edition], [pick.os, edition]);
    const saved = renter.renterRole.vaultRecord({ rental_id: id });
    assert.deepEqual([saved.os, saved.edition], [pick.os, edition]);
    assert.equal(host.hostRole.vms.get(id).image, edition === 'server' ? 'ubuntu2604-server' : 'ubuntu2604');
    await renter.call('rental.end', { rentalId: id });
    await host.freshSync();
  }
});

test('a mini-PC that moves to its backup host: every credit the renter pays reaches a host or the platform fee', async () => {
  const offer = (uid, dev, prices) => hub.db.call(uid, 'upsert_offer', {
    p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: prices, p_internet: true, p_agreed_host: HOST,
  });
  const mona = await dbUser('mona');
  const monaDev = await dbDevice(mona, 'mona-pc');
  const monaOffer = await offer(mona, monaDev, { cpu_core_h: 1_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  const bart = await dbUser('bart'); // the most trusted PC online: picked as the backup host (v15: not by price)
  const bartDev = await dbDevice(bart, 'bart-pc');
  // v17: after the move his own price counts (20% more, so the renter is not asked)
  await offer(bart, bartDev, { cpu_core_h: 1_200_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  await hub.db.query('update profiles set trust_minipc = 90 where id = $1', [bart]);
  const all = async () => new Map((await hub.db.query('select id, credits_micro from profiles')).rows.map((p) => [p.id, Number(p.credits_micro)]));
  const before = await all();
  const { rows: [{ last }] } = await hub.db.query('select coalesce(max(id), 0)::bigint as last from ledger');
  const row = async (id) => (await hub.db.query('select * from rentals where id = $1', [id])).rows[0];
  const ownerOf = async (dev) => (await hub.db.query('select owner from devices where id = $1', [dev])).rows[0].owner;
  const report = async (id, seconds) => {
    const r = await row(id);
    await hub.db.query(`update rentals set last_report = now() - make_interval(secs => $2),
                          ready_at = least(coalesce(ready_at, now()), now() - make_interval(secs => $2)) where id = $1`, [id, seconds]);
    return hub.db.call(await ownerOf(r.host_device), 'report_usage', { p_rental: id, p_device: r.host_device, p_usage: { cpu_core_s: seconds } });
  };

  const { rentalId } = await rita.call('rent.minipc', { offerId: monaOffer.id, cores: 1, ramGb: 1, diskGb: 1, backup: true, agreeRules: RULES });
  const first = await row(rentalId);
  assert.ok(first.standby_device, 'a backup host was reserved');
  const backupOwner = await ownerOf(first.standby_device);
  assert.equal(backupOwner, bart);
  // the page "Rented": who hosts, who is the backup and what a move would cost
  await rita.freshSync();
  const rented = () => rita.state().rented.find((r) => r.id === rentalId);
  const start = rented();
  assert.deepEqual([start.role, start.state, start.pricePerHour, start.pay, start.free, start.ask, start.switches],
    ['renter', 'starting', 1, 'platform', false, null, []]);
  assert.deepEqual([start.spec, start.backup.on, start.backup.why, start.backup.pricePerHour, start.backup.over, start.backup.ready],
    [{ cores: 1, ramMb: 1024, diskGb: 1, gpuName: '' }, true, '', 1.2, false, false]);
  assert.ok(start.host.name && start.backup.name && start.host.name !== start.backup.name);
  // The +15% starts when both PCs name the same copy, and the page shows it in the price.
  const copy = { p_rental: rentalId, p_copy: `${'a'.repeat(64)}:1000` };
  await hub.db.call(mona, 'backup_received', copy);
  await rita.freshSync();
  assert.deepEqual([rented().pricePerHour, rented().backup.extraPerHour, rented().backup.ready], [1, 0, false]);
  await hub.db.call(bart, 'backup_received', copy);
  await rita.freshSync();
  assert.deepEqual([rented().pricePerHour, rented().backup.extraPerHour, rented().backup.ready], [1.15, 0.15, true]);
  const inMyStuff = () => rita.state().rentals.find((r) => r.id === rentalId).ratePerHour;
  assert.equal(inMyStuff(), 1.15, 'My stuff says the same');
  // A PC rented before 15% came keeps the 25% it agreed to, and both pages say so.
  await hub.db.query('update rentals set backup_extra = null where id = $1', [rentalId]);
  await rita.freshSync();
  assert.deepEqual([rented().pricePerHour, rented().backup.extraPct, inMyStuff()], [1.25, 25, 1.25]);
  await hub.db.query('update rentals set backup_extra = 0.15 where id = $1', [rentalId]);
  await rita.freshSync();
  assert.equal(rented().backup.extraPct, 15);
  await report(rentalId, 3600); // 1 core for an hour at 1 credit: 1 credit + 15% for the backup copy
  assert.equal(before.get(rita.user.id) - await micro(rita.user.id), 1_150_000);
  assert.equal(await micro(mona) - before.get(mona), 500_000, 'the host keeps half');
  assert.equal(await micro(bart) - before.get(bart), 125_000, 'the backup host earns 12.5% of the price, as much as when a copy cost 25%');

  // mona's PC disappears (bart's app is still online); rita's app notices and asks for the move (renter.js checkFailovers).
  await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where id = $1", [monaDev]);
  await hub.db.call(bart, 'device_sync', { p_device: bartDev });
  await rita.freshSync();
  assert.equal(rita.renterRole.renting.find((r) => r.rental_id === rentalId).host.online, false);
  await rita.renterRole.checkFailovers();
  const moved = await row(rentalId);
  assert.equal(moved.host_device, first.standby_device, 'the backup host is the new host');
  assert.equal(moved.state, 'failover');
  assert.equal(moved.epoch, 2);
  await waitFor(async () => {
    await rita.freshSync();
    return rita.toasts.some((t) => t.text === 'Your host went offline. Moving your mini-PC to its backup host… It costs 1.2 credits per hour there instead of 1.');
  }, 10000, 'rita to be told');
  assert.equal(rita.state().rentals.find((r) => r.id === rentalId).state, 'failover');
  const { at, copyAt, ...move } = rented().switches[0];
  assert.deepEqual(move, { fromName: start.host.name, toName: start.backup.name, reason: 'offline', priceBefore: 1, priceAfter: 1.2 });
  for (const time of [at, copyAt]) assert.ok(Math.abs(Date.parse(time) - Date.now()) < 60e3, time);
  assert.deepEqual([rented().state, rented().host.name, rented().pricePerHour, rented().ask, rented().startedAt],
    ['failover', start.backup.name, 1.2, null, start.startedAt]);

  await report(rentalId, 1800); // half an hour more, now on bart's PC
  await rita.call('rental.end', { rentalId });
  const ended = await row(rentalId);
  assert.equal(ended.state, 'ended');
  const charged = Number(ended.charged_micro);
  assert.ok(Math.abs(charged - 1_750_000) <= 2, `charged ${charged}: an hour at 1.15, then half an hour at bart's 1.2`);

  // Every account in the hub: credits changed only through ledger rows, and nobody but the renter paid.
  const after = await all();
  const { rows: moves } = await hub.db.query(
    "select user_id, sum(delta_micro)::bigint as delta from ledger where id > $1 and coalesce(currency, 'platform') = 'platform' group by user_id", [last]);
  const delta = new Map(moves.map((m) => [m.user_id, Number(m.delta)]));
  for (const [id, credits] of after) assert.equal(credits - (before.get(id) ?? 0), delta.get(id) ?? 0, `credits of ${id}`);
  const { rows: [sums] } = await hub.db.query(`select
      coalesce(sum(-delta_micro) filter (where reason = 'rent'), 0)::bigint as paid,
      coalesce(sum(delta_micro) filter (where reason in ('earn', 'earn_backup')), 0)::bigint as earned,
      count(*) filter (where reason not in ('rent', 'earn', 'earn_backup'))::int as other
    from ledger where rental_id = $1 and coalesce(currency, 'platform') = 'platform'`, [rentalId]);
  assert.equal(Number(sums.paid), charged, 'the renter paid exactly what the rental charged');
  assert.equal(sums.other, 0);
  const earned = Number(sums.earned);
  const pay = (charged - 150_000) / 2 + 125_000;
  assert.ok(earned <= pay && earned >= pay - 4, `hosts earned ${earned} of ${charged}: half of the PC's price and the backup's 12.5%, the rest is the fee`);
  assert.equal(before.get(rita.user.id) - after.get(rita.user.id), charged);
  await rita.freshSync();
  const s = rita.state().rentals.find((r) => r.id === rentalId);
  assert.equal(s.state, 'ended');
  assert.equal(s.spentCredits, charged / 1e6);
});

test('a backup PC that costs a lot more: nothing starts or costs anything before the renter says yes to that price', async (t) => {
  const dear = await mk('dear-host');
  await dear.signInDev('dear-host', AGREE);
  t.after(() => dear.stop());
  await dear.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 4, ramGb: 4, diskGb: 10,
    prices: { cpuCoreHour: 4, ramGbHour: 0, diskGbDay: 0 } });
  await dear.freshSync();
  const dora = await dbUser('dora');
  const doraDev = await dbDevice(dora, 'dora-pc');
  const offer = await hub.db.call(dora, 'upsert_offer', { p_device: doraDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 1_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 }, p_internet: true, p_agreed_host: HOST });
  // Everybody else is away, or (when their app is running) too small for 3 cores.
  await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where not (id = any($1))",
    [[doraDev, dear.identity.deviceId, rita.identity.deviceId, hank.identity.deviceId]]);
  const { rentalId } = await rita.call('rent.minipc', { offerId: offer.id, cores: 3, ramGb: 1, diskGb: 1, backup: true, agreeRules: RULES });
  t.after(() => rita.call('rental.end', { rentalId }).catch(() => {}));
  const rented = (e) => e.state().rented.find((r) => r.id === rentalId);
  const row = async () => (await hub.db.query('select * from rentals where id = $1', [rentalId])).rows[0];
  const told = (e, text) => waitFor(async () => {
    await e.freshSync();
    return e.toasts.some((x) => x.text === text);
  }, 10000, text);

  await told(rita, 'Your backup PC costs 12 credits per hour instead of 3. You only pay that if your host leaves, and we ask you first.');
  assert.deepEqual([rented(rita).pricePerHour, rented(rita).backup.pricePerHour, rented(rita).backup.over, rented(rita).ask], [3, 12, true, null]);
  await dear.freshSync();
  const job = rented(dear);
  assert.deepEqual([job.role, job.name, /^Host #/.test(job.host.name), job.pricePerHour, job.backup.pricePerHour, job.switches], ['backup', '', true, null, null, []],
    'the backup PC only learns whose backup it is and for how long');
  assert.ok(Date.parse(job.backup.until) - Date.parse(job.backup.since) === 30 * 60e3);

  await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where id = $1", [doraDev]);
  await rita.freshSync();
  await rita.renterRole.checkFailovers();
  await told(rita, 'Your host went offline. The next PC costs 12 credits per hour instead of 3. You pay nothing until you say yes on the Rented page.');
  assert.deepEqual([rented(rita).state, rented(rita).ask], ['failover', { before: 3, after: 12 }]);
  assert.equal(rented(rita).switches.length, 1);
  assert.match(rita.state().rentals.find((r) => r.id === rentalId).message, /You pay nothing until you say yes/);
  await dear.freshSync();
  assert.deepEqual([rented(dear).role, rented(dear).ask], ['host', { before: null, after: 12 }]);
  // The new host's app doesn't start it, not even when a changed renter app asks for it.
  assert.equal(await dear.hostRole.authorize(rita.identity.device.public, { kind: 'ssh', rental: rentalId, epoch: 2 }),
    'the renter has not said yes to the new price yet');
  assert.deepEqual([dear.hostRole.vms.has(rentalId), rita.renterRole.sessions.has(rentalId)], [false, false]);

  for (const price of [3, 11.99, 12.01, '12', null, undefined]) {
    await assert.rejects(rita.call('rental.acceptPrice', { id: rentalId, price }), /The price is different now/, String(price));
  }
  await assert.rejects(dear.call('rental.acceptPrice', { id: rentalId, price: 12 }), /already ended/);
  assert.deepEqual([Number((await row()).price_ask_micro), Number((await row()).charged_micro)], [12_000_000, 0]);

  assert.deepEqual(await rita.call('rental.acceptPrice', { id: rentalId, price: 12 }), {});
  assert.deepEqual([(await row()).price_ask_micro, rented(rita).ask, rented(rita).pricePerHour], [null, null, 12]);
  assert.deepEqual(await rita.call('rental.acceptPrice', { id: rentalId, price: 12 }), {}, 'a second tap changes nothing');
  await waitFor(() => rita.state().rentals.find((r) => r.id === rentalId).state === 'active', 30000, 'the mini-PC on the new PC');
  assert.equal(dear.hostRole.vms.has(rentalId), true);
  await told(dear, 'The renter said yes to your price. Their mini-PC is starting on your PC.');
});

test('a backup copy counts only while the backup PC can show that it still has all of it', async (t) => {
  const share = async (name) => {
    const e = await mk(name);
    t.after(() => e.stop());
    await e.signInDev(name, AGREE);
    await e.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 4, ramGb: 4, diskGb: 10,
      prices: { cpuCoreHour: 1, ramGbHour: 0, diskGbDay: 0 } });
    await e.freshSync();
    return e;
  };
  const main = await share('copy-main');
  const back = await share('copy-back');
  await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where not (id = any($1))",
    [[main, back, rita, hank].map((e) => e.identity.deviceId)]);
  const { rentalId } = await rita.call('rent.minipc', { offerId: (await offerOf(main)).id, cores: 3, ramGb: 1, diskGb: 1, backup: true, agreeRules: RULES });
  t.after(() => rita.call('rental.end', { rentalId }).catch(() => {}));
  await waitFor(() => rita.state().rentals.find((r) => r.id === rentalId)?.state === 'active', 30000, 'the mini-PC');
  await main.freshSync();
  const host = main.hostRole;
  host.stopBackups(); // (this test makes every tick itself)
  host.proofAfterMs = [[0, 0], [0, 0]];
  const pc = host.vms.get(rentalId);
  const kept = back.hostRole.backupFile(rentalId);
  const row = async () => (await hub.db.query('select * from rentals where id = $1', [rentalId])).rows[0];
  const counts = (want, what) => waitFor(async () => !!(await row()).backup_ok_at === want, 10000, what);
  const send = async () => {
    pc.backupAt = 0;
    host.backupTick();
    await waitFor(() => pc.backupAt && !pc.backingUp, 20000, 'the copy');
    await waitFor(async () => (await row()).backup_got, 10000, 'the backup PC to say which copy it got');
  };
  const ask = async () => {
    const c = pc.backupCheck;
    host.backupTick();
    assert.equal(c.asking, true);
    await waitFor(() => !c.asking, 20000, 'the answer');
  };

  await send();
  assert.equal((await row()).backup_ok_at, null, 'not before the backup PC showed it');
  assert.equal(fs.existsSync(path.join(main.profile.folder('vm-backups-out'), `${rentalId}.qcow2`)), false);
  const { accept } = back.hostRole;
  back.hostRole.accept = (socket) => socket.destroy();
  await ask();
  back.hostRole.accept = accept;
  assert.deepEqual([pc.backupCheck.tries, pc.backupCheck.left.length], [1, 2], 'a broken connection: asked again later');
  await ask();
  await counts(true, 'the copy to count');
  await ask();
  assert.equal(pc.backupCheck, null, 'both questions were answered');
  assert.ok((await row()).backup_ok_at);

  const oldApp = async (stream) => { // what V0.0.2.1 answers
    sendStatus(stream, { ok: false, message: 'bad backup' });
    stream.end();
  };
  for (const [what, cheat] of [
    ['a changed copy', () => fs.appendFileSync(kept, 'x')],
    ['a deleted copy', () => fs.rmSync(kept)],
    ['an app that does not know the question', () => { back.hostRole.answerProof = oldApp; }],
    ['nobody answers', () => { back.hostRole.accept = (socket) => socket.destroy(); }],
  ]) {
    await send();
    await ask();
    await counts(true, `the copy to count before: ${what}`);
    cheat();
    for (let i = 0; i < 5 && pc.backupCheck; i++) await ask();
    await counts(false, `the copy to count no more: ${what}`);
    assert.equal(pc.backupCheck, null, what);
    Object.assign(back.hostRole, { accept });
    delete back.hostRole.answerProof;
  }
  assert.equal((await row()).standby_device, back.identity.deviceId, 'nobody else is there: it keeps the job without pay');
});

test('the page "Rented" with a hub that does not know it yet, or that leaves things out', () => {
  const real = rita.sync;
  try {
    rita.sync = { ...real, rented: undefined };
    assert.deepEqual(rita.state().rented, []);
    rita.sync = { ...real, rented: [null, {}, { id: 'r', role: 'renter', kind: 'minipc', state: 'active', host: { name: 'a\u0000\nb', cpu: null }, spec: { cores: 'x' } }] };
    assert.deepEqual(rita.state().rented, [{
      id: 'r', role: 'renter', kind: 'minipc', name: '', state: 'starting', startedAt: null, readyAt: null, leavesAt: null, // (my app is not in yet)
      spec: { cores: null, ramMb: null, diskGb: null, gpuName: '' },
      renter: { name: '', avatar: rita.state().rented[0].renter.avatar },
      host: { name: rita.state().rented[0].host.name, avatar: '', since: null, goneSince: null, pc: { cpuModel: '', cores: null, ramMb: null, diskGb: null, gpuName: '' } },
      pricePerHour: null, pay: '', free: false,
      backup: { on: false, why: '', name: '', avatar: '', since: null, until: null, ready: false, copyAt: null,       pricePerHour: null, extraPerHour: null, extraPct: null, over: false },
      storage: null, ask: null, switches: [],
    }]);
    assert.ok(!/[\u0000\n]/.test(rita.state().rented[0].host.name));
    rita.sync = { ...real, rented: [{ id: 'c', role: 'renter', kind: 'gpu', state: 'active' }, { id: 's', role: 'host', kind: 'storage', state: 'active' }] };
    assert.deepEqual(rita.state().rented.map((r) => r.state), ['active', 'active'], 'graphics cards and storage never say "ready"');
  } finally {
    rita.sync = real;
  }
});

test('a backup PC that only gets ready again keeps its share for 5 minutes, a real "off" goes out at once', async (t) => {
  const real = { rpc: hank.hub.rpc, sync: hank.sync, ready: hank.hostRole.ready };
  const sharing = hank.profile.settings.sharing.minipc;
  const was = { ...sharing };
  t.after(() => {
    Object.assign(hank.hub, { rpc: real.rpc });
    hank.sync = real.sync;
    hank.hostRole.ready = real.ready;
    Object.assign(sharing, was);
    clearTimeout(hank.gettingReadyTimer);
    hank.gettingReady.clear();
  });
  const sent = [];
  hank.hub.rpc = async (fn, args) => {
    if (fn !== 'upsert_offer') return real.rpc.call(hank.hub, fn, args);
    if (args.p_kind === 'minipc') sent.push(args.p_active);
    return { id: 'x', active: args.p_active };
  };
  const as = async (hosting, more = {}) => {
    sent.length = 0;
    hank.sync = { ...real.sync, hosting, offers: [{ kind: 'minipc', share_as: 'pc', active: true }] };
    Object.assign(sharing, { enabled: true, stoppingAt: null }, more);
    hank.hostRole.ready = () => false;
    await hank.publishOffers();
    return [...sent];
  };
  const job = [{ rental_id: 'r', role: 'standby', kind: 'minipc', state: 'active' }];
  assert.deepEqual(await as(job), [], 'not ready yet: nothing is sent');
  assert.deepEqual(await as([]), [false], 'without a backup job it goes off at once, as before');
  assert.deepEqual(await as(job, { enabled: false }), [false], 'switched off by the owner');
  await as(job);
  hank.gettingReady.set('minipc:pc', Date.now() - 6 * 60e3);
  assert.deepEqual(await as(job), [false], 'after 5 minutes');
});

test('the state has every field the UI contract documents (app/shared/contract.js)', async (t) => {
  // Populate both lists with the same lease, even when this test is run in isolation.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const { rentalId } = await rita.call('rent.minipc', {
    offerId: offer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false, agreeRules: RULES,
  });
  t.after(async () => {
    await rita.call('rental.end', { rentalId });
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
  });
  await waitFor(async () => {
    await Promise.all([hank.freshSync(), rita.freshSync()]);
    return hank.state().hosting.some((h) => h.id === rentalId) && rita.state().rentals.some((r) => r.id === rentalId);
  }, 20000, 'the same rental on both sides');

  const contract = path.join(__dirname, '..', 'app', 'shared', 'contract.js');
  const shape = contractShape(contract, 'State (pushed with');
  for (const [who, e] of [['hank', hank], ['rita', rita]]) {
    const s = e.state();
    assert.deepEqual(missing(shape, s, 'state'), [], `${who}: documented but missing`);
    const undocumented = Object.keys(s).filter((k) => !shape.keys.has(k));
    assert.deepEqual(undocumented, [], `${who}: state fields the contract does not mention`);
    assert.ok(s.accounts.length > 0 && s.user);
  }
  assert.match(hank.state().hosting.find((h) => h.id === rentalId).renter, /^Renter #/);
});

test('a new account\'s earnings from sharing wait 24 hours: "on hold" in the wallet, then added by themselves', async (t) => {
  // hank started using FastCompute today (a new account); hal rents a mini-PC from him.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  t.after(() => hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {}));
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const hal = await dbUser('hal');
  const halDev = await dbDevice(hal, 'hal-pc');
  const rental = await hub.db.call(hal, 'create_rental', {
    p_offer: offer.id, p_renter_device: halDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  t.after(() => hub.db.call(hal, 'end_rental', { p_rental: rental.rental_id }).catch(() => {}));
  await hank.freshSync();
  const before = { state: hank.state().user, micro: await micro(hank.user.id) };
  assert.equal(before.state.newAccount, true);

  await hub.db.query("update rentals set last_report = now() - interval '600 seconds', ready_at = now() - interval '600 seconds' where id = $1", [rental.rental_id]);
  await hub.db.call(hank.user.id, 'report_usage', { p_rental: rental.rental_id, p_device: hank.identity.deviceId, p_usage: { cpu_core_s: 600 } });
  await hank.freshSync();
  const held = hank.state().user;
  assert.equal(await micro(hank.user.id), before.micro, 'nothing is added yet');
  assert.ok(held.heldCredits > before.state.heldCredits, `on hold: ${held.heldCredits}`);
  const until = Date.parse(held.heldUntil);
  assert.ok(until > Date.now() + 23.9 * 3600e3 && until <= Date.now() + 24 * 3600e3 + 60e3, held.heldUntil);
  const rows = (await hank.call('wallet.history')).ledger.filter((l) => l.hold === 'held');
  assert.ok(rows.length >= 1 && rows.every((l) => l.amount > 0 && l.holdUntil), JSON.stringify(rows));

  // 24 hours later (a made-up time): the next sync adds them by itself.
  const { rows: due } = await hub.db.query(
    "update ledger set hold_until = now() - interval '1 second' where user_id = $1 and hold_state = 'held' returning delta_micro", [hank.user.id]);
  const heldMicro = due.reduce((sum, r) => sum + Number(r.delta_micro), 0);
  assert.equal(rows.reduce((sum, r) => sum + Math.round(r.amount * 1e6), 0), heldMicro);
  assert.equal(held.heldCredits, heldMicro / 1e6);
  assert.equal(hank.state().hosting.find((r) => r.id === rental.rental_id).earnedCredits, heldMicro / 1e6);
  assert.equal(hank.state().sharing.earnedTotal, heldMicro / 1e6);
  assert.equal((await hank.call('wallet.earnings')).at(-1).credits, heldMicro / 1e6);
  await hank.freshSync();
  assert.equal(await micro(hank.user.id) - before.micro, heldMicro, 'the held credits were added');
  assert.equal(hank.state().user.heldCredits, 0);
  assert.ok((await hank.call('wallet.history')).ledger.some((l) => l.hold === 'released'));
});

test('a problem report with the app\'s notes leaves private things out and gets a ticket number', async () => {
  const logs = path.join(ROOT, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyaXRhIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  fs.writeFileSync(path.join(logs, 'pc-renter.log'), [
    '08:00:01 signed in as rita.smith@example.com',
    `08:00:02 session {"access_token":"${jwt}","refresh_token":"r3fr3sh"}`,
    '08:00:03 tunnel to 203.0.113.50:5000 failed',
    String.raw`08:00:04 folder C:\Users\Rita\Documents\FastCompute`,
    '08:00:05 version 0.0.1.4 is fine',
  ].join('\r\n'));

  const withNotes = await rita.call('support.reportProblem', { text: '  The terminal froze.  ', includeLogs: true });
  assert.match(withNotes.ticket, /^FC-\d{6}$/);
  const plain = await rita.call('support.reportProblem', { text: 'It is slow.', includeLogs: false });
  const { rows } = await hub.db.query('select code, kind, platform, app_version, text, logs from support_tickets where user_id = $1 order by id', [rita.user.id]);
  const sent = rows.find((x) => x.code === withNotes.ticket);
  assert.deepEqual([sent.kind, sent.platform, sent.app_version, sent.text], ['problem', 'pc', APP_VERSION, 'The terminal froze.']);
  assert.match(sent.logs, /^== pc-renter\.log\n/);
  for (const kept of ['[email]', '"access_token":"[hidden]"', '[ip]:5000', String.raw`C:\Users\[user]\Documents`, 'version 0.0.1.4 is fine']) {
    assert.ok(sent.logs.includes(kept), kept);
  }
  for (const secret of ['rita.smith', 'example.com', 'eyJ', 'r3fr3sh', '203.0.113.50', String.raw`\Rita\ `.trim()]) {
    assert.ok(!sent.logs.includes(secret), `leaked ${secret}`);
  }
  assert.equal(rows.find((x) => x.code === plain.ticket).logs, null, 'no notes unless the person ticks the box');

  const count = rows.length;
  await assert.rejects(rita.call('support.reportProblem', { text: 'hi' }), { message: 'Please write a few words about what went wrong.' });
  await assert.rejects(rita.call('support.reportProblem', { text: 'x'.repeat(4001) }), /too long/);
  assert.equal((await hub.db.query('select count(*)::int as n from support_tickets where user_id = $1', [rita.user.id])).rows[0].n, count,
    'nothing was sent');
});

test('Help limits reports to 5 an hour, and reporting a rental never tells who the other side was', async () => {
  for (let i = 0; i < 5; i++) await hank.call('support.reportProblem', { text: `Problem number ${i + 1}.` });
  await assert.rejects(hank.call('support.reportProblem', { text: 'One more problem.' }), /You sent 5 reports in the last hour/);

  const { rows: [r] } = await hub.db.query("select r.id, d.owner from rentals r join devices d on d.id = r.host_device where r.renter = $1 order by r.created_at limit 1",
    [rita.user.id]);
  const out = await rita.call('support.reportUser', { rentalId: r.id.toUpperCase(), reason: ' Mining ', text: 'It was mining.' });
  assert.deepEqual(Object.keys(out), ['ticket'], 'only the ticket number comes back');
  const { rows: [ticket] } = await hub.db.query('select kind, reason, rental_id, reported_user, text from support_tickets where code = $1', [out.ticket]);
  assert.deepEqual(ticket, { kind: 'report', reason: 'mining', rental_id: r.id, reported_user: r.owner, text: 'It was mining.' });

  const a = await dbUser('ann');
  const b = await dbUser('ben');
  const bDev = await dbDevice(b, 'ben-pc');
  const aDev = await dbDevice(a, 'ann-pc');
  const theirs = await hub.db.call(b, 'upsert_offer', {
    p_device: bDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 2, disk_gb: 10 }, p_prices: {}, p_internet: true, p_agreed_host: HOST,
  });
  const other = await hub.db.call(a, 'create_rental', {
    p_offer: theirs.id, p_renter_device: aDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  await assert.rejects(rita.call('support.reportUser', { rentalId: other.rental_id, reason: 'rude' }), /unknown rental/,
    "nobody can report (or learn about) other people's rentals");
  await assert.rejects(rita.call('support.reportUser', { rentalId: r.id, reason: 'spam' }), { message: 'Pick what happened.' });
  await assert.rejects(rita.call('support.reportUser', { rentalId: 'abc', reason: 'rude' }), { message: 'Pick the rental to report.' });
});

test('bans and blocked internet connections show the ban screen, which goes away when lifted', async (t) => {
  t.after(async () => {
    await hub.db.query('update profiles set banned_at = null, ban_reason = null where id = $1', [rita.user.id]);
    await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  });
  await hub.db.query("update profiles set banned_at = now(), ban_reason = 'ad farming' where id = $1", [rita.user.id]);
  await assert.rejects(rita.call('market.list', { kind: 'minipc' }), /banned from FastCompute for ad farming/);
  assert.equal(rita.state().blocked.kind, 'account');
  assert.match(rita.state().blocked.message, /^This Google account is banned from FastCompute for ad farming\. If you think this is a mistake, write to Support\.FastCompute@gmail\.com\.$/);
  await hub.db.query('update profiles set banned_at = null, ban_reason = null where id = $1', [rita.user.id]);
  await rita.freshSync();
  assert.equal(rita.state().blocked, null, 'unbanned: the app works again');

  await hub.db.query("insert into ip_bans (ip, offences, blocked_until) values ('127.0.0.1', 2, now() + interval '90 days')");
  await assert.rejects(rita.call('wallet.history'), /blocked on this internet connection until/);
  assert.equal(rita.state().blocked.kind, 'ip');
  await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  await rita.freshSync();
  assert.equal(rita.state().blocked, null);
});

test('an app the hub no longer serves is out of support; a hub older than the app shows "being updated"', async (t) => {
  const { rows: [meta] } = await hub.db.query('select hub_version, min_app, latest_app from hub_meta');
  const restore = () => hub.db.query('update hub_meta set hub_version = $1, min_app = $2, latest_app = $3', [meta.hub_version, meta.min_app, meta.latest_app]);
  t.after(restore);

  await hub.db.query("update hub_meta set min_app = '99.0.0.0', latest_app = '99.0.0.1'");
  await rita.checkHub();
  let s = rita.state();
  assert.equal(s.support.state, 'out_of_support');
  assert.equal(s.support.latest, '99.0.0.1');
  assert.equal(s.support.min, '99.0.0.0');
  assert.equal(s.support.message, `This version of FastCompute (V${APP_VERSION}) is out of support. Please update to the newest version (V99.0.0.1) to keep using FastCompute.`);
  await assert.rejects(rita.call('wallet.history'), (e) => e.outOfSupport === true);
  assert.equal(rita.state().support.state, 'out_of_support');
  // The hub's own words end with the download link: they never replace the app's sentence, whichever comes first.
  assert.equal(rita.state().support.message, s.support.message, 'the hub\'s answer after hub_info keeps the app\'s sentence');
  rita.outOfSupport = null;
  rita.noteHubError(hubError('42501', `This version of FastCompute (V${APP_VERSION}) is out of support. Please update to the newest `
    + 'version (V99.0.0.1) to keep using FastCompute: https://github.com/Ishaanplaysz/FastCompute/releases/latest', 'out_of_support'));
  assert.equal(rita.state().support.message, s.support.message, 'the hub\'s answer first: the same sentence, without the link');
  await restore();
  await rita.checkHub();
  assert.deepEqual(rita.state().support, { state: 'ok', latest: meta.latest_app, min: meta.min_app, message: null });

  await hub.db.query('update hub_meta set hub_version = 7');
  await rita.checkHub();
  s = rita.state();
  assert.equal(s.hub.status, 'old');
  assert.equal(s.hub.version, 7);
  await restore();
  await rita.checkHub();
  assert.equal(rita.state().hub.status, 'ok');

  // A hub missing a function the app calls (it is being updated): the same yellow light.
  await hub.db.query('alter function public.list_ledger(int) rename to list_ledger_gone');
  await hub.db.loadApi();
  try {
    await assert.rejects(rita.call('wallet.history'), { message: UPDATING });
    assert.equal(rita.state().hub.status, 'old');
  } finally {
    await hub.db.query('alter function public.list_ledger_gone(int) rename to list_ledger');
    await hub.db.loadApi();
  }
  await rita.checkHub();
  assert.equal(rita.state().hub.status, 'ok');
  assert.ok((await rita.call('wallet.history')).ledger.length >= 1);
});

test('an app older than the hub\'s active_min is view only: no new rentals or shares, the rest works and running rentals go on', async (t) => {
  const { rows: [meta] } = await hub.db.query('select active_min_app, latest_app from hub_meta where id = 1');
  const restore = async () => {
    await hub.db.query('update hub_meta set active_min_app = $1, latest_app = $2 where id = 1', [meta.active_min_app, meta.latest_app]);
    await Promise.all([hank.checkHub(), rita.checkHub()]);
  };
  t.after(async () => {
    await restore().catch(() => {});
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
  });
  const stateOf = async (id) => (await hub.db.query('select state from rentals where id = $1', [id])).rows[0].state;

  // Before: vic uses hank's shared PC, and rita rents a mini-PC from vic's PC.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const vic = await dbUser('vic');
  const vicDev = await dbDevice(vic, 'vic-pc');
  const hosted = await hub.db.call(vic, 'create_rental', {
    p_offer: offer.id, p_renter_device: vicDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  t.after(() => hub.db.call(vic, 'end_rental', { p_rental: hosted.rental_id }).catch(() => {}));
  const vicOffer = await hub.db.call(vic, 'upsert_offer', {
    p_device: vicDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 1_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 }, p_internet: true, p_agreed_host: HOST,
  });
  const rent = { offerId: vicOffer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false, agreeRules: RULES };
  const { rentalId } = await rita.call('rent.minipc', rent);
  t.after(() => rita.call('rental.end', { rentalId }).catch(() => {}));

  // The hub now serves this version as view only (hub_info active_min).
  await hub.db.query("update hub_meta set active_min_app = '99.0.0.0', latest_app = '99.0.0.1' where id = 1");
  await Promise.all([hank.checkHub(), rita.checkHub()]);
  const words = `This version of FastCompute (V${APP_VERSION}) can't rent or share any more. Please update to V99.0.0.1 to rent and share again.`;
  for (const e of [hank, rita]) {
    assert.deepEqual(e.state().rentShareBlocked, { message: words, latest: '99.0.0.1' });
    assert.equal(e.state().support.state, 'ok', 'not out of support: no update popup, the app keeps working');
  }
  // hank's share takes nobody new at once; it stays on (so it shares again after the update) and says it is paused.
  await waitFor(async () => (await offerOf(hank)).active === false, 10000, "hank's share to stop taking renters");
  assert.equal(hank.state().sharing.minipc.enabled, true);
  const paused = { kind: 'warn', text: "Paused. This version can't share any more. Update to share again." };
  assert.deepEqual(hank.state().sharing.minipc.status, paused);

  // Nothing new can be rented or shared (the same words).
  const refused = { message: words };
  await assert.rejects(rita.call('rent.minipc', rent), refused);
  await assert.rejects(rita.call('rent.gpu', {}), refused);
  await assert.rejects(rita.call('rent.storage', { gb: 1, agreeRules: RULES }), refused);
  await assert.rejects(rita.call('cart.add', { kind: 'pc', offerId: vicOffer.id, cores: 1, ramGb: 1, diskGb: 1 }), refused);
  await assert.rejects(rita.call('cart.assemble', { os: 'terminal', agreeRules: RULES }), refused);
  await assert.rejects(hank.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST }), refused);
  await assert.rejects(hank.call('rental.answer', { rentalId: hosted.rental_id, accept: true }), refused);

  // The rest works: the market, the wallet, changing the paused share; the rentals that run go on.
  assert.ok(!(await rita.call('market.list', { kind: 'all' })).some((o) => o.offerId === offer.id), "hank's paused share is not in the market");
  assert.ok((await rita.call('wallet.history')).ledger.length >= 1);
  await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 1.5 } });
  assert.equal((await offerOf(hank)).active, false, 'a change does not open it again');
  await Promise.all([hank.freshSync(), rita.freshSync()]);
  for (const id of [hosted.rental_id, rentalId]) assert.ok(!['ended', 'out_of_credit'].includes(await stateOf(id)), 'rentals that run go on');
  assert.ok(hank.state().hosting.some((h) => h.id === hosted.rental_id));
  assert.ok(rita.state().rentals.some((r) => r.id === rentalId));

  // A hub that changed since the last check: its own refusal turns view only on, with its words.
  rita.rentShareBlocked = null;
  await assert.rejects(rita.call('rent.minipc', rent), (e) => e.tooOldToRentShare === true && !e.outOfSupport && e.message === words);
  assert.deepEqual(rita.state().rentShareBlocked, { message: words, latest: '99.0.0.1' });
  await rita.call('rental.end', { rentalId });
  assert.equal(await stateOf(rentalId), 'ended', 'ending a rental still works');

  // The hub serves this version fully again: hank's share takes renters again.
  await restore();
  for (const e of [hank, rita]) assert.equal(e.state().rentShareBlocked, null);
  await waitFor(async () => (await offerOf(hank)).active === true, 10000, "hank's share to take renters again");
  assert.notDeepEqual(hank.state().sharing.minipc.status, paused);
});

test('links: only https web pages open, and "Email us" only puts a real ticket number in the subject', async () => {
  await rita.call('app.openExternal', { url: 'https://github.com/Ishaanplaysz/FastCompute/releases/latest' });
  for (const url of ['http://example.com', 'javascript:alert(1)', 'file:///C:/Windows/win.ini', 'https://exa mple.com',
    ' https://example.com', 'ms-settings:privacy', '', undefined]) {
    await assert.rejects(rita.call('app.openExternal', { url }), { message: 'only https links can be opened' }, String(url));
  }
  assert.deepEqual(rita.opened, ['https://github.com/Ishaanplaysz/FastCompute/releases/latest']);

  const subject = (url) => decodeURIComponent(new URL(url).searchParams.get('subject'));
  await rita.call('support.emailUs', { ticket: 'FC-123456' });
  for (const ticket of ['FC-12345', 'FC-123456&cc=boss@example.com', 'fc-123456', 42, undefined]) await rita.call('support.emailUs', { ticket });
  assert.equal(rita.mails[0].split('?')[0], 'mailto:Support.FastCompute@gmail.com');
  assert.deepEqual(rita.mails.map(subject), [
    `FastCompute help FC-123456 (V${APP_VERSION})`,
    ...Array(5).fill(`FastCompute help (V${APP_VERSION})`),
  ]);
});

test('the shared files limit follows its own drive, not the Ubuntu disk limit', async () => {
  const folder = path.join(ROOT, 'file-store');
  const e = await mk('two-drives', {}, { pickFolder: async () => folder });
  assert.equal(e.shareMax().storage.gb, 195);
  await e.chooseStorageFolder();
  assert.equal(e.shareMax().storage.gb, 30);
  assert.equal(e.shareMax().minipc.diskGb, 190);
  assert.equal(e.profile.settings.sharing.storage.enabled, false);
  e.machine.diskFreeGb = 6;
  assert.equal(e.shareMax().minipc.diskGb, 0);
  assert.equal(e.shareMax().storage.gb, 30);
});

test('sharing amounts must fit this PC, and prices stay within the unit limits', async (t) => {
  t.after(async () => {
    for (const p of [{ kind: 'minipc' }, { kind: 'storage' }]) {
      await hank.call('sharing.update', { ...p, enabled: false }).catch(() => {});
    }
  });
  const on = (p) => hank.call('sharing.update', { enabled: true, agreeHost: HOST, ...p });
  // The test PC: 8 cores (7 can be shared), 16 GB (12 can be shared), 200 GB free (190 for mini-PCs, 195 for storage).
  await assert.rejects(on({ kind: 'minipc', cores: 8 }), { message: 'Cores must be between 1 and 7' });
  await assert.rejects(on({ kind: 'minipc', ramGb: 13 }), { message: 'RAM must be between 1 and 12' });
  await assert.rejects(on({ kind: 'minipc', diskGb: 191 }), { message: 'Disk must be between 1 and 190' });
  await assert.rejects(on({ kind: 'storage', gb: 0 }), { message: 'Storage must be between 1 and 195' });
  await assert.rejects(on({ kind: 'printer' }), { message: 'bad kind' });

  await on({ kind: 'minipc', cores: 7, ramGb: 8, diskGb: 20 });
  assert.equal(hank.state().sharing.max.minipc.cores, 7);

  const tooHigh = { message: 'That price is too high. The most is 100 credits.' };
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', prices: { ramGbHour: 100.01 } }), tooHigh);
  await assert.rejects(hank.call('sharing.update', { kind: 'gpu', prices: { gpuMinute: 5000 } }), /most is 250 credits per GPU-hour/);
  await assert.rejects(hank.call('sharing.update', { kind: 'storage', prices: { storageGb: 101 } }), tooHigh);
  const sharing = await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 1.234, ramGbHour: 100, diskGbDay: -1 } });
  assert.deepEqual([sharing.minipc.prices.cpuCoreHour, sharing.minipc.prices.ramGbHour, sharing.minipc.prices.diskGbDay], [1.23, 100, 0]);
  const storage = await on({ kind: 'storage', gb: 10, acceptCashHours: true, prices: { storageGb: 3 } });
  assert.notEqual(storage.storage.acceptCashHours, true, 'storage is paid with credits only');
  assert.deepEqual(storage.storage.prices, { storageGb: 3 }, 'storage: credits per GB, paid once');
  // the hub gets micro-credits per GB, and gb_day (a tenth) for hubs older than v10
  const st = await waitFor(async () => {
    const { rows } = await hub.db.query("select prices from offers where device_id = $1 and kind = 'storage' and active", [hank.identity.deviceId]);
    return rows[0];
  }, 20000, "hank's storage share to be published");
  assert.equal(Number(st.prices.gb_day ?? st.prices.gb / 10), 300_000);
});

test('renting checks what it can before asking the hub', async () => {
  const sent = [];
  const rpc = rita.hub.rpc.bind(rita.hub);
  rita.hub.rpc = (fn, args) => {
    sent.push([fn, args]);
    return rpc(fn, args);
  };
  try {
    const rent = (p) => rita.call('rent.minipc', { cores: 1, ramGb: 1, diskGb: 1, agreeRules: RULES, ...p });
    await assert.rejects(rent({ payWith: 'bitcoin' }), { message: 'Pick credits or Bonus hours.' });
    await assert.rejects(rent({ os: 'ubuntu2604', ramGb: 1 }), { message: 'The Ubuntu desktop needs at least 2 GB of RAM.' });
    for (const os of ['windows', 'ubuntu']) { // ('ubuntu' = 24.04: gone since V0.0.3.0)
      await assert.rejects(rent({ os, ramGb: 4 }), { message: 'Pick Terminal, Ubuntu Linux or Alpine Linux.' });
    }
    await assert.rejects(rent({ cores: 0 }), { message: 'Cores must be between 1 and 64' });
    await assert.rejects(rent({ diskGb: 4096 }), { message: 'Disk must be between 1 and 2048' });
    await assert.rejects(rita.call('rent.storage', { gb: 1, payWith: 'cash_hours', agreeRules: RULES }), { message: 'Storage is paid with credits only.' });
    await assert.rejects(rita.call('rent.gpu', { payWith: 'gold' }), { message: 'Pick credits or Bonus hours.' });
    assert.deepEqual(sent.filter(([fn]) => fn !== 'device_sync'), [], 'nothing was sent to the hub');

    await assert.rejects(rita.call('market.list', { kind: 'boats' }), { message: 'bad kind' });
    for (const [limit, sentLimit] of [[500, 50], [-5, 1], [0, 10], ['7', 7], [undefined, 10]]) {
      sent.length = 0;
      await rita.call('market.list', { kind: 'gpu', limit });
      assert.equal(sent.find(([fn]) => fn === 'list_offers')[1].p_limit, sentLimit, String(limit));
    }
  } finally {
    rita.hub.rpc = rpc;
  }
});

test('at most 8 accounts are kept on one PC; the one used longest ago leaves first', async () => {
  const pc = await mk('pc-family');
  await assert.rejects(pc.call('support.reportProblem', { text: 'Nobody is signed in.' }), { message: 'Please sign in first, or press Email us.' });
  await assert.rejects(pc.call('market.list', { kind: 'all' }), /Please register first/);
  const ids = [];
  for (let i = 1; i <= 9; i++) {
    await pc.signInDev(`fam${i}`, AGREE);
    ids.push(pc.user.id);
  }
  const names = () => pc.state().accounts.map((a) => `${a.name}${a.current ? '*' : ''}`);
  assert.deepEqual(names(), ['fam9*', 'fam8', 'fam7', 'fam6', 'fam5', 'fam4', 'fam3', 'fam2']);
  await assert.rejects(pc.switchAccount({ id: ids[0] }), { message: 'That account is not on this PC any more.' });
  await pc.switchAccount({ id: ids[1] });
  assert.deepEqual(names(), ['fam2*', 'fam9', 'fam8', 'fam7', 'fam6', 'fam5', 'fam4', 'fam3']);
  assert.equal(pc.state().user.name, 'fam2');
  assert.equal(pc.state().user.credits, 0);
  assert.equal(pc.toasts.filter((t) => t.text === WELCOME).length, 1, 'the free 200 credits come once per PC');
  assert.equal(pc.toasts.filter((t) => t.text.startsWith('Welcome! This PC already gave its free 200 credits')).length, 8,
    'the other new accounts are told why they start with 0');
});

test('fc status shows the credits and rentals of the app running on this PC', async (t) => {
  const control = startControlServer({ engine: rita, file: rita.profile.path('control.json') });
  t.after(() => control.close());
  await control.ready;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FC, 'status'], {
      env: { ...process.env, FASTCOMPUTE_ROOT: ROOT, FC_PROFILE: 'pc-renter' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const s = rita.state();
  const live = s.rentals.filter((r) => !['ended', 'out_of_credit'].includes(r.state));
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(out.stdout.trim().split(/\r?\n/), [
    `rita: ${s.user.credits} credits`,
    ...(live.length ? live.map((r) => `  ${r.kind} from ${r.host}: ${r.state} (${r.message})`) : ['Renting nothing right now.']),
  ]);
});

// ---------------------------------------------------------------- the documented state shape

// Reads the shape a contract comment block documents ("// {" ... "// }"): objects with their keys (optional ones end
// with "?"), lists of objects, and plain values. Prose lines inside the block (with "->" or "e.g.") are skipped.
function contractShape(file, marker) {
  const src = fs.readFileSync(file, 'utf8');
  const from = src.indexOf('// {', src.indexOf(marker));
  const to = src.indexOf('\n// }', from) + '\n// }'.length;
  assert.ok(from >= 0 && to > from, `no state block after "${marker}" in ${file}`);
  const text = src.slice(from, to).split(/\r?\n/)
    .map((l) => l.replace(/^\/\//, '').replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, ''))
    .filter((l) => !/->|e\.g\./.test(l))
    .join(' ');
  let i = 0;
  const space = () => {
    while (/\s/.test(text[i])) i++;
  };
  const plain = () => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "'" || c === '"') {
        i = text.indexOf(c, i + 1) + 1;
        continue;
      }
      if (c === '[' || c === '(') depth++;
      else if ((c === ']' || c === ')') && depth) depth--;
      else if (!depth && /[,}\]|]/.test(c)) return;
      i++;
    }
  };
  let object;
  const list = () => {
    i++;
    space();
    const item = text[i] === '{' ? object() : null;
    while (text[i] !== ']') i++;
    i++;
    return { kind: 'list', item };
  };
  const value = () => {
    let shape = null;
    for (;;) {
      space();
      if (text[i] === '{') shape = object();
      else if (text[i] === '[') shape = list();
      else plain();
      space();
      if (text[i] !== '|') return shape;
      i++;
    }
  };
  object = () => {
    i++;
    const keys = new Map();
    for (;;) {
      space();
      if (text[i] === '}') {
        i++;
        return { kind: 'object', keys };
      }
      if (text[i] === ',') {
        i++;
        continue;
      }
      const m = /^(\w+)(\?)?\s*(:)?/.exec(text.slice(i));
      assert.ok(m, `can't read the contract at: ${text.slice(i, i + 60)}`);
      i += m[0].length;
      keys.set(m[1], { optional: !!m[2], shape: m[3] ? value() : null });
    }
  };
  space();
  return object();
}

// Documented keys the real value does not have ("state.user.credits"). Lists are checked item by item; null is
// allowed where the contract documents an object (e.g. user: null | {...}).
function missing(shape, value, where, out = []) {
  if (!shape || value === null || value === undefined) return out;
  if (shape.kind === 'list') {
    if (!Array.isArray(value)) out.push(`${where} (not a list)`);
    else value.forEach((item, n) => missing(shape.item, item, `${where}[${n}]`, out));
    return out;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    out.push(`${where} (not an object)`);
    return out;
  }
  for (const [key, { optional, shape: inner }] of shape.keys) {
    if (!(key in value)) {
      if (!optional) out.push(`${where}.${key}`);
    } else {
      missing(inner, value[key], `${where}.${key}`, out);
    }
  }
  return out;
}
