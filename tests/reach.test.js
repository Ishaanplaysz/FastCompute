'use strict';
// How a shared PC can be reached, with a fake Tor (no network): Private mode on and off while the app runs (V0.0.2.0
// bug: turning it on gave "Cannot read properties of null (reading 'publish')" and the share never came back), and the
// backup onion address in direct mode, used when a router blocks the direct line.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { PassThrough } = require('node:stream');
const { EventEmitter, once } = require('node:events');

const MACHINE = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: null, gpuSupported: false, accel: 'tcg', diskFreeGb: 200 };
const machineModule = require.resolve('../engine/machine');
require.cache[machineModule] = { id: machineModule, filename: machineModule, loaded: true, exports: {
  detectMachine: async () => ({ ...MACHINE }),
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`reach-pc:${extra}`).digest('hex'),
} };

// A Tor that answers at once: publish gives the same address for the same key, like the real one.
const tors = [];
class FakeTor extends EventEmitter {
  constructor() {
    super();
    this.started = 0;
    this.onions = new Map();
    this.ready = Promise.resolve();
    tors.push(this);
  }

  async start() {
    this.started++;
    this.emit('status', { state: 'ready', progress: 100, message: 'Your IP is hidden' });
  }

  async publish(port, keyBlob) {
    const key = keyBlob || `ED25519-V3:${crypto.randomBytes(8).toString('hex')}`;
    const id = crypto.createHash('sha256').update(key).digest('hex').replace(/[^a-z2-7]/g, 'a').padEnd(56, 'a').slice(0, 56);
    this.onions.set(id, port);
    return { serviceId: id, keyBlob: key };
  }

  async unpublish(id) {
    this.onions.delete(id);
  }

  stop() {}
}
const torModule = require.resolve('../engine/net/tor');
require.cache[torModule] = { id: torModule, filename: torModule, loaded: true, exports: { Tor: FakeTor, torPaths: () => ({}) } };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const legal = require('../engine/legal');

const AGREE = { version: legal.load().termsVersion, ageGroup: 'adult' };
const HOST = legal.load().hostVersion;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ROOT;
let hub;
let hank; // shares his PC (made in the first test)
const engines = [];

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// An engine like the real app: no FASTCOMPUTE_TRANSPORT (so Tor is the backup way), Private mode off.
async function mk(name) {
  const logs = [];
  const e = new Engine({
    profileName: name,
    config: { root: ROOT, hub: { mode: 'local', url: hub.url }, fakeVm: true, resultsDir: path.join(ROOT, 'results') },
    // relayStart: like the app (it can run direct lines); no line is made in these tests
    bridge: { ...createStandaloneBridge({}), openExternal: async () => {}, openMail: async () => {}, installUpdate: async () => {},
      relayStart: async () => { throw new Error('no relay window in this test'); } },
    log: (line) => logs.push(line),
  });
  e.logs = logs;
  engines.push(e);
  await e.start();
  return e;
}

const hubAddress = async (e) => (await hub.db.query('select address from devices where id = $1', [e.identity.deviceId])).rows[0]?.address;

test.before(async () => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'reach-'));
  hub = await startHub({ port: 0, dataDir: null });
});

test.after(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  await hub?.close().catch(() => {});
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('direct mode: the share gets a backup Tor address, and turning Private mode on and off keeps it reachable', async () => {
  hank = await mk('reach-host');
  assert.equal(hank.state().settings.privateMode, false, 'a brand-new profile starts with Hide my IP off');
  await hank.signInDev('reach-hank', AGREE);
  await waitFor(() => hank.hubHasLinks(), 5000, 'the hub version');
  // shares his PC like in the app (the share opens the listener)
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  await waitFor(() => hank.hostRole.address, 5000, 'the listener');
  assert.ok(hank.hostRole.address, 'the listener is open');
  assert.ok(hank.tor, 'Tor runs as the backup way in direct mode');
  assert.equal(hank.transport.tor, hank.tor, 'the transport has the same Tor');

  // the backup onion address is added to the share once Tor is ready, and the hub gets it
  const backup = await waitFor(() => hank.hostRole.address?.onion, 5000, 'the backup onion address');
  assert.match(backup, /^[a-z2-7]{56}\.onion$/);
  const pub = hank.publishedAddress();
  assert.equal(hank.state().privacy.privateMode, false, 'a ready backup does not change the preference');
  assert.equal(hank.state().settings.privateMode, false);
  assert.equal(pub.onion, backup);
  assert.equal(pub.p2p, 1, 'the direct line stays the first way');
  assert.equal(pub.tcp, undefined, '127.0.0.1 is never published by the real app');
  await waitFor(async () => (await hubAddress(hank))?.onion === backup, 5000, 'the hub to have the backup address');

  // Private mode on while the app runs: the share comes back on Tor (it was "reading 'publish'" of null before)
  await hank.updateSettings({ privateMode: true });
  const priv = await waitFor(() => hank.hostRole.address, 5000, 'the listener in Private mode');
  assert.equal(priv.onion, backup, 'the same onion address (the saved key)');
  assert.equal(priv.tcp, undefined);
  assert.ok(!hank.logs.some((l) => /cannot listen|listening at null/.test(l)), hank.logs.filter((l) => /listen/.test(l)).join('\n'));
  assert.equal(hank.publishedAddress().p2p, undefined, 'no direct line in Private mode');

  // and off again: the direct line plus the same backup address
  await hank.updateSettings({ privateMode: false });
  await waitFor(() => hank.hostRole.address?.onion, 5000, 'the backup address after Private mode off');
  const back = hank.publishedAddress();
  assert.equal(back.onion, backup);
  assert.equal(back.p2p, 1);
  assert.equal(tors.length, 1, 'one Tor for the whole app');
  assert.equal(tors[0].onions.size, 1, 'the old onion was taken down, only the current one is up');
});

test('a renter falls back to Tor when the direct line fails, and says so in plain words', async () => {
  const { openTunnel } = require('../engine/roles/common');
  const tried = [];
  const notes = [];
  const engine = {
    relay: {
      wantsP2p: () => true,
      wants: () => false,
      p2pOn: () => true,
      p2pFailed: () => false,
      connect: async () => {
        tried.push('direct');
        throw new Error('the direct line did not connect in time');
      },
    },
    torForConnecting: async () => { tried.push('tor-start'); },
    transport: { connect: async () => { tried.push('tor'); throw new Error('stop here: the test only checks the order'); } },
    log: () => {},
    toast: (kind, text) => notes.push(text),
    identity: null,
  };
  const contact = { pubkey: 'peer', address: { onion: `${'a'.repeat(56)}.onion`, port: 443, p2p: 1 } };
  await assert.rejects(openTunnel(engine, contact, { kind: 'console', rental: 'r1' }), /stop here/);
  assert.deepEqual(tried, ['direct', 'tor-start', 'tor']);

  // without a backup address yet the renter gets plain words, not a hang
  const noOnion = { pubkey: 'peer', address: { p2p: 1 } };
  await assert.rejects(openTunnel(engine, noOnion, { kind: 'console', rental: 'r1' }), /backup way \(Tor\) is still starting/);
});

test('an old hub (v13, no relay_send): no direct line is offered or tried, so tunnels go through Tor', async () => {
  assert.ok(hank, 'the first test made the host');
  assert.equal(hank.hubHasLinks(), true, 'the local test hub is v14');
  assert.equal(hank.publishedAddress().p2p, 1);
  const real = hank.hubInfo;
  try {
    hank.hubInfo = { ...real, hub: 13 };
    assert.equal(hank.relay.p2pOn(), false);
    assert.equal(hank.publishedAddress().p2p, undefined, 'no p2p: 1 on a v13 hub');
    assert.ok(hank.publishedAddress().onion, 'the Tor address is still published');
    assert.equal(hank.relay.wantsP2p({ kind: 'console', rental: 'r1' }, { pubkey: 'x', address: { p2p: 1 } }), false);
  } finally {
    hank.hubInfo = real;
  }
});

// A renter's tunnel to the share, as seen by the share's listener (it never finishes the handshake, like a renter that
// keeps it open for hours).
async function openTunnel(e) {
  const socket = net.connect(e.transport.server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  await once(socket, 'connect');
  const ended = new Promise((resolve) => socket.once('close', resolve));
  return { socket, ended };
}

const quick = async (what, fn) => {
  const started = Date.now();
  await fn();
  const took = Date.now() - started;
  assert.ok(took < 3000, `${what} took ${took} ms (it waited for the open tunnel)`);
};

test('turning Private mode on and off while a renter is connected does not wait for the renter: the tunnel ends', async () => {
  assert.ok(hank, 'the first test made the host');
  const first = await openTunnel(hank);
  await quick('turning Private mode on', () => hank.updateSettings({ privateMode: true }));
  await first.ended; // (the renter's app reconnects to the new way in by itself)
  await waitFor(() => hank.hostRole.address, 5000, 'the listener in Private mode');
  const second = await openTunnel(hank);
  await quick('turning Private mode off', () => hank.updateSettings({ privateMode: false }));
  await second.ended;
  await waitFor(() => hank.hostRole.address?.onion, 5000, 'the share in direct mode again');
});

test('a PC that is closing FastCompute ends open tunnels and takes no new ones, so nothing starts a mini-PC again', async () => {
  const quit = await mk('reach-quit');
  await quit.signInDev('reach-quit', AGREE);
  await quit.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  await waitFor(() => quit.hostRole.address, 5000, 'the listener');
  const open = await openTunnel(quit);
  await quick('closing', () => quit.hostRole.stop());
  await open.ended;
  // A tunnel that still arrives (the direct line hands them over too) is turned away at once.
  const late = new PassThrough();
  quit.hostRole.accept(late);
  assert.ok(late.destroyed, 'the late tunnel was closed');
  assert.equal(quit.hostRole.vms.size, 0, 'no mini-PC was started');
});
