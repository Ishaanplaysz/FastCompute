'use strict';
// Real app calls, hub and encrypted tunnel. Only the PC dimensions and guest are fixtures.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const tls = require('node:tls');
const { WebSocket } = require('ws');
const machine = require('../engine/machine');
machine.detectMachine = async () => ({ cpuModel: 'Test CPU', cores: 8, ramGb: 16, diskFreeGb: 80, accel: 'whpx' });
machine.diskFreeGb = () => 80;
const { startHub } = require('../hub-local/server');
const { Trial, CIPHER, IDENTITY } = require('../scripts/gpu-pv-lease');
const { GpuPvDesktop } = require('../scripts/gpu-pv-app');
const { DesktopWorker } = require('../scripts/gpu-pv-worker');
const { LocalPair } = require('../scripts/gpu-pv-pair');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const legal = require('../engine/legal').load();

async function prepare(t, connectGuest) {
  const hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
  const trial = new Trial(hub);
  t.after(async () => {
    try { await trial.close(); } finally { await hub.close(); }
  });
  await trial.prepare(connectGuest);
  return trial;
}

async function echoGuest(key, signal, identity = IDENTITY, hello = '') {
  const server = tls.createServer({
    minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: CIPHER,
    pskCallback: (_, id) => id === identity ? key : null,
  }, socket => {
    if (hello) {
      socket.write(hello.slice(0, -4));
      socket.write(hello.slice(-4));
    }
    socket.pipe(socket);
  });
  signal.addEventListener('abort', () => server.close(), { once: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return net.connect(server.address().port, '127.0.0.1');
}

const proof = 'FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5:motion-3:glxinfo-arc:xfce-1280x720:until-stop\n';
const banner = 'RFB 003.008\n';
const desktopGuest = (key, signal) => echoGuest(key, signal, 'FastCompute-GPU-PV-v6', proof + banner);
const receipt = `FCPV6-CLEAN:${'a'.repeat(64)}:${'b'.repeat(64)}\r\n`;
const resultFile = (pc, id) => path.join(pc.engine.profile.root, `gpu-pv-${id}.json`);

function readResult(pc) {
  const files = fs.readdirSync(pc.engine.profile.root).filter(name => /^gpu-pv-.*\.json$/.test(name));
  assert.equal(files.length, 1);
  const file = path.join(pc.engine.profile.root, files[0]);
  const result = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(file, resultFile(pc, result.rentalId));
  assert.equal(result.candidateId, pc.approval.candidate.id);
  return result;
}

async function privateApp(t, worker, { dual = false, release = false } = {}) {
  const local = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-pv-operator-')));
  const id = randomUUID();
  const root = release ? path.join(local, 'FastCompute') : path.join(local, 'FastCompute-Candidates', id, 'FastCompute');
  const templates = path.join(local, 'FastCompute-GpuPv', id);
  if (dual || release) fs.mkdirSync(templates, { recursive: true });
  const hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
  const ledger = [];
  const engine = new Engine({
    config: { root, hub: { mode: 'local', url: hub.url }, loopbackOnly: true, transport: 'tcp',
      packaged: true, updates: false, hotfix: false },
    log: line => { if (line.startsWith('GPU-PV local ledger:')) ledger.push(line); },
    isolatedDisks: true,
    bridge: { ...createStandaloneBridge(), protector: { protect: () => 'unused-test-key' } },
  });
  t.after(async () => {
    if (!engine.stopped) await engine.stop();
    await hub.close();
    fs.rmSync(local, { recursive: true, force: true });
  });
  await engine.start();
  await engine.call('auth.signInDev', { name: 'Operator', acceptTerms: { version: legal.termsVersion, ageGroup: 'adult' } });
  clearTimeout(engine.hostRole.prepTimer);
  const gpuPv = { probeSha256: 'a'.repeat(64), rootSha256: 'b'.repeat(64) };
  if (dual || release) gpuPv.gnomeRootSha256 = 'c'.repeat(64);
  const approval = release ? { release: true, candidate: { id, gpuPv } }
    : { candidate: { id, port: Number(new URL(hub.url).port), gpuPv } };
  if (release) {
    for (const hash of Object.values(gpuPv)) fs.writeFileSync(path.join(templates, `FastCompute-PV-${hash}.vhdx`), 'fixture');
  }
  const order = { userId: engine.user.id, agreeHost: legal.hostVersion, agreeRules: legal.rulesVersion };
  const launch = t.mock.fn((_, choice, rentalId) => ({ renew: t.mock.fn(), rentalId, ...worker }));
  const attach = () => new GpuPvDesktop(engine, approval, launch);
  return { engine, order, attach, launch, ledger, templates, approval };
}

const size = { cores: 4, ramGb: 8, diskGb: 48 };

test('release uses the normal data root without requiring the operator hub to be local; other gates remain', async t => {
  const { engine, approval, launch } = await privateApp(t, {}, { release: true });
  const app = Object.assign(new EventEmitter(), {
    config: { packaged: true, transport: 'tor' }, bridge: engine.bridge, profile: engine.profile,
    hub: Object.assign(new EventEmitter(), { mode: 'supabase', url: 'https://example.invalid' }),
  });
  const pc = new GpuPvDesktop(app, approval, launch);
  assert.equal(pc.state.state, 'idle');
  assert.equal(pc.state.release, true);
  assert.equal(pc.pending, path.join(engine.profile.root, 'gpu-pv-pending'));
  for (const release of [undefined, 'true', 1]) {
    assert.throws(() => new GpuPvDesktop(app, { ...approval, release }, launch), /approved Windows app/);
  }
  for (const bad of [{ config: { packaged: false } }, { config: { packaged: true, fakeVm: true } }, { bridge: {} }]) {
    assert.throws(() => new GpuPvDesktop({ ...app, ...bad }, approval, launch), /approved Windows app/);
  }
  assert.equal(launch.mock.callCount(), 0);
});

test('missing release disks disable only GPU-PV, and cannot conceal or clear a cleanup hold', async t => {
  const { engine, approval, attach, order, launch, templates } = await privateApp(t, {}, { release: true });
  const missing = path.join(templates, `FastCompute-PV-${approval.candidate.gpuPv.gnomeRootSha256}.vhdx`);
  fs.unlinkSync(missing);
  const pc = engine.gpuPvDesktop = attach();
  const state = await engine.call('app.getState');
  assert.equal(state.ready, true);
  assert.equal(state.gpuPvDesktop.state, 'unavailable');
  assert.equal(state.gpuPvDesktop.configurable, true);
  assert.match(state.gpuPvDesktop.message, /unavailable on this PC/);
  await assert.rejects(engine.call('gpuPv.share', { userId: order.userId, agreeHost: order.agreeHost,
    ...size, desktop: 'server' }), /unavailable/);
  await assert.rejects(engine.call('gpuPv.rent', order), /unavailable/);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(fs.existsSync(pc.pending), false);
  fs.writeFileSync(pc.pending, 'previous rental', { flag: 'wx' });
  assert.equal(attach().state.state, 'blocked');
  await engine.call('gpuPv.stop', {});
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), 'previous rental');
});

test('private Share: no VM until checkout; only this account can rent the exact one-use offer', async t => {
  const { engine, order, attach, launch } = await privateApp(t, {}, { dual: true });
  const pc = engine.gpuPvDesktop = attach();
  const share = { userId: order.userId, agreeHost: order.agreeHost, ...size, desktop: 'gnome' };
  for (const bad of [{ userId: 'other' }, { agreeHost: '' }, { price: 1 }, { cores: 1 }, { cores: 8 }, { cores: '4' },
    { ramGb: 3 }, { ramGb: 13 }, { diskGb: 3 }, { diskGb: 65 }, { diskGb: 6.5 }, { desktop: 'xfce' }, { desktop: 'terminal' }]) {
    await assert.rejects(engine.call('gpuPv.share', { ...share, ...bad }), /Confirm|agree|Choose|Select/);
  }
  await assert.rejects(engine.call('gpuPv.rent', order), /Confirm/);
  const { shareId } = await engine.call('gpuPv.share', share);
  assert.equal(pc.state.state, 'shared');
  assert.deepEqual(pc.state.share, { id: shareId, ...size, desktop: 'gnome' });
  assert.equal(engine.state().sharing.minipc.enabled, false);
  const request = { userId: order.userId, shareId, agreeRules: order.agreeRules, desktop: 'gnome' };
  for (const bad of [{ shareId: 'old' }, { userId: 'other' }, { desktop: 'GNOME' }, { desktop: 'terminal' },
    { desktop: 'server' }, { agreeRules: '' }, { diskGb: 12 }, { rootSha256: 'f'.repeat(64) }]) {
    await assert.rejects(engine.call('gpuPv.rent', { ...request, ...bad }), /Confirm|Select|agree/);
  }
  await assert.rejects(engine.call('gpuPv.stop', { shareId: 'stale' }), /no longer current/);
  await engine.call('gpuPv.stop', { shareId });
  assert.equal(pc.state.state, 'idle');
  assert.notEqual((await engine.call('gpuPv.share', share)).shareId, shareId);
  await assert.rejects(engine.call('gpuPv.rent', request), /Confirm/);
  await engine.call('auth.signOut');
  assert.equal(pc.state.state, 'idle');
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(fs.existsSync(pc.pending), false);
});

const diskNames = ['ubuntu.vhdx', 'root.vhdx', 'storage.vhdx'];
function prepareDisks(templates, id) {
  const work = path.join(templates, `FastCompute-PV-${id.replaceAll('-', '')}`);
  fs.mkdirSync(work);
  for (const name of diskNames) fs.writeFileSync(path.join(work, name), 'fixture');
  return work;
}

function removeDisks(work) {
  for (const name of diskNames) fs.unlinkSync(path.join(work, name));
  fs.rmdirSync(work);
}

async function dualDesktop(t, desktop, release = false) {
  const root = (desktop === 'gnome' ? 'c' : 'b').repeat(64);
  const display = desktop === 'gnome' ? 'wayland-arc:gnome' : 'glxinfo-arc:xfce';
  const client = desktop === 'server' ? 'egl-arc:server-pty' : `motion-3:${display}-1280x720`;
  const hello = `FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5:${client}:storage-48:cores-4:ram-8:root-${root}:until-stop\n`;
  const clean = id => `FCPV6-CLEAN:${'a'.repeat(64)}:${root}:${desktop}:4:8:48:${id}\r\n`;
  const worker = {
    connect(key, signal, progress) {
      this.work = prepareDisks(templates, this.rentalId);
      progress('vm');
      return echoGuest(key, signal, 'FastCompute-GPU-PV-v6', this.hello + (desktop === 'server' ? '$ ' : banner));
    },
    finish() {
      removeDisks(this.work);
      return clean(this.rentalId);
    },
  };
  const { engine, attach, order, launch, templates } = await privateApp(t, worker, { dual: true, release });
  const pc = engine.gpuPvDesktop = attach();
  const rent = async (data = hello) => {
    worker.hello = data;
    const offer = await engine.call('gpuPv.share', { userId: order.userId, agreeHost: order.agreeHost, ...size,
      ...(desktop === 'xfce' ? {} : { desktop }) });
    return engine.call('gpuPv.rent', { ...offer, userId: order.userId, agreeRules: order.agreeRules, desktop });
  };
  return { engine, attach, launch, templates, pc, rent, clean, display, hello, root };
}

test('release Server authenticates EGL and the selected resources, then opens only the raw PTY even if the public hub drops', async t => {
  const { engine, pc, rent, hello, root } = await dualDesktop(t, 'server', true);
  for (const bad of [hello.replace('egl-arc:server-pty', 'motion-3:glxinfo-arc:xfce-1280x720'),
    hello.replace('egl-arc', 'egl-cpu'), hello.replace('ram-8', 'ram-9'), hello.replace(root, 'c'.repeat(64))]) {
    await assert.rejects(rent(bad), /did not confirm/);
    assert.equal(pc.state.state, 'idle');
  }
  const rental = await rent();
  const { lease } = pc.run.pair;
  assert.deepEqual(lease.purpose.selection, { desktop: 'server', ...size, rootSha256: root });
  for (const row of [lease.host.hosting[0], lease.renter.renting[0]]) {
    assert.equal(row.edition, 'server');
    row.edition = 'desktop';
    assert.equal(lease.valid(), false);
    row.edition = 'server';
  }
  const userId = engine.hub.userId;
  engine.hub.ready = false;
  engine.hub.userId = null;
  engine.hub.emit('status', false);
  engine.emit('state', engine.state());
  assert.equal(pc.state.state, 'ready');
  const screen = await engine.call('gpuPv.open', rental);
  assert.deepEqual(screen, { url: screen.url, graphics: 'hyperv-gpu-pv', terminal: true });
  await assert.rejects(engine.call('gpuPv.open', rental), /once/);
  const viewer = new WebSocket(screen.url, 'binary');
  const closed = once(viewer, 'close');
  assert.equal((await once(viewer, 'message'))[0].toString(), '$ ');
  for (const frame of [Buffer.from([0, 0, 0, 0, 100, 0, 30, 0]), Buffer.from([3, 0, 0, 0, 108, 115, 13])]) {
    const echoed = once(viewer, 'message');
    viewer.send(frame);
    assert.deepEqual((await echoed)[0], frame);
  }
  engine.hub.userId = randomUUID();
  engine.emit('state', engine.state());
  assert.equal(pc.state.state, 'stopping', 'a different account must still revoke the disconnected rental');
  await Promise.all([engine.call('gpuPv.stop', rental), closed]);
  engine.hub.userId = userId;
  engine.hub.ready = true;
  assert.equal(pc.state.state, 'idle');
  assert.equal(fs.existsSync(pc.pending), false);
});

for (const desktop of ['gnome', 'xfce']) {
  test(`private ${desktop}: same budget at Share, checkout, guest handoff, viewer and cleanup`, async t => {
    const { engine, launch, templates, pc, rent, clean, display, hello, root } = await dualDesktop(t, desktop);
    const other = path.join(templates, `FastCompute-PV-${randomUUID().replaceAll('-', '')}`);
    fs.mkdirSync(other);
    if (desktop === 'gnome') {
      for (const bad of [proof, hello.replace(display, 'glxinfo-arc:xfce'), hello.replace('storage-48', 'storage-47'),
        hello.replace('cores-4', 'cores-2'), hello.replace('ram-8', 'ram-4'), hello.replace(root, 'b'.repeat(64))]) {
        await assert.rejects(rent(bad), /did not confirm/);
        assert.equal(pc.state.state, 'idle');
      }
    }
    const rental = await rent(hello);
    assert.deepEqual(JSON.parse(fs.readFileSync(pc.pending, 'utf8')), { candidateId: pc.approval.candidate.id, ...rental });
    fs.writeFileSync(path.join(other, 'storage.vhdx'), 'unrelated');
    const { lease } = pc.run.pair;
    const choice = { desktop, ...size };
    assert.deepEqual(launch.mock.calls.at(-1).arguments[1], choice);
    assert.deepEqual(pc.state.choice, choice);
    assert.deepEqual(lease.purpose.selection, { ...choice, rootSha256: root });
    for (const row of [lease.host.hosting[0], lease.renter.renting[0]]) {
      assert.deepEqual(row.spec, { cores: 4, ram_gb: 8, disk_gb: 48 });
    }
    const screen = await engine.call('gpuPv.open', rental);
    const viewer = new WebSocket(screen.url, 'binary');
    const closed = once(viewer, 'close');
    assert.equal((await once(viewer, 'message'))[0].toString(), banner);
    await Promise.all([engine.call('gpuPv.stop', rental), closed]);
    const result = JSON.parse(fs.readFileSync(resultFile(pc, rental.rentalId), 'utf8'));
    assert.deepEqual(result.choice, choice);
    assert.equal(result.lastStartupStep, 'ready');
    assert.equal(result.failureStage, null);
    assert.equal(result.workerReceipt, clean(rental.rentalId));
    assert.deepEqual(result.workFolder, { name: `FastCompute-PV-${rental.rentalId.replaceAll('-', '')}`, preparedBytes: 21, absent: true });
    assert.equal(fs.readFileSync(path.join(other, 'storage.vhdx'), 'utf8'), 'unrelated');
    assert.equal(result.ledger.charges, 0);
    assert.equal(pc.state.state, 'idle');
    assert.equal(pc.state.share, undefined);
  });
}

for (const reason of ['leftover folder', 'missing parent', 'different rental']) {
  test(`private GNOME: ${reason} cannot unlock another rental even with zero charges`, async t => {
    const { engine, pc, attach, templates, rent, clean } = await dualDesktop(t, 'gnome');
    const rental = await rent();
    const { worker } = pc.run;
    const finish = worker.finish.bind(worker);
    worker.finish = () => {
      const receipt = finish();
      if (reason === 'leftover folder') fs.mkdirSync(worker.work);
      if (reason === 'missing parent') fs.renameSync(templates, `${templates}-old`);
      return reason === 'different rental' ? clean(randomUUID()) : receipt;
    };
    await assert.rejects(engine.call('gpuPv.stop', rental), /unverified/);
    const result = readResult(pc);
    assert.equal(result.workFolder.absent, reason === 'missing parent' ? null : reason !== 'leftover folder');
    assert.equal(result.workerReceipt, reason === 'different rental' ? null : clean(rental.rentalId));
    assert.equal(result.ledger.charges, 0);
    assert.equal(pc.state.state, 'blocked');
    assert.equal(attach().state.state, 'blocked');
    if (reason === 'leftover folder') assert.ok(fs.existsSync(worker.work));
  });
}

test('private app: both agreements, one authenticated desktop and a verified stop outside the operator wallet', async t => {
  const stages = [];
  const worker = {
    connect(key, signal, progress) {
      stages.push(engine.state().gpuPvDesktop);
      for (const step of ['check', 'confirm', 'disks', 'vm', 'ubuntu', 'verify']) {
        progress(step);
        stages.push(engine.state().gpuPvDesktop);
      }
      assert.equal(worker.renew.mock.callCount(), 0);
      return desktopGuest(key, signal);
    },
    renew: t.mock.fn(), finish: t.mock.fn(async () => receipt),
  };
  const { engine, order, attach, launch, ledger } = await privateApp(t, worker);
  const rent = p => engine.call('gpuPv.rent', p);
  const before = engine.state();
  assert.equal(before.gpuPvDesktop, undefined);
  await assert.rejects(rent(order), /does not offer/);
  const pc = engine.gpuPvDesktop = attach();
  for (const wrong of [{ userId: 'other' }, { agreeRules: '' }, { agreeHost: '' }, { price: 1 }]) {
    await assert.rejects(rent({ ...order, ...wrong }), /Confirm|agree/);
  }
  assert.equal(launch.mock.callCount(), 0);
  const rental = await rent(order);
  const { pair } = pc.run;
  assert.equal(engine.state().gpuPvDesktop.state, 'ready');
  stages.push(engine.state().gpuPvDesktop);
  assert.deepEqual(stages.map(s => s.startup.completed), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(stages.every(s => s.startup.total === 8));
  assert.match(stages[0].message, /Windows permission/);
  assert.match(stages[2].message, /PowerShell.*Y.*Enter.*N.*Enter/);
  assert.ok(worker.renew.mock.callCount() > 0);
  const renewals = worker.renew.mock.callCount();
  assert.ok(await pair.lease.refresh());
  assert.ok(worker.renew.mock.callCount() > renewals);
  assert.ok(fs.existsSync(pc.pending));
  assert.notEqual(pair.root, engine.profile.root);
  assert.notEqual(pair.hub.url, engine.hub.url);
  assert.equal(pair.lease.host.hosting[0].renter_ready, true);
  await assert.rejects(rent(order), /Stop the private/);
  await assert.rejects(engine.call('rent.minipc', {}), /Stop the private/);
  await assert.rejects(engine.call('gpuPv.open', { rentalId: 'stale' }), /current/);
  const screen = await engine.call('gpuPv.open', rental);
  assert.equal(screen.graphics, 'hyperv-gpu-pv');
  assert.deepEqual([screen.width, screen.height, screen.fixedPixels], [1280, 720, true]);
  await assert.rejects(engine.call('gpuPv.open', rental), /once/);
  await assert.rejects(engine.call('gpuPv.stop', { rentalId: 'stale' }), /no longer current/);
  const viewer = new WebSocket(screen.url, 'binary');
  const closed = once(viewer, 'close');
  assert.equal((await once(viewer, 'message'))[0].toString(), banner);
  const echoed = once(viewer, 'message');
  viewer.send(Buffer.from([0, 255, 42]));
  assert.deepEqual((await echoed)[0], Buffer.from([0, 255, 42]));
  const verify = t.mock.method(pair, 'verifyEnd');
  await Promise.all([engine.call('gpuPv.stop', rental), engine.call('gpuPv.stop', {}), closed]);
  assert.equal(verify.mock.callCount(), 1);
  assert.deepEqual(ledger, ['GPU-PV local ledger: rental ended, 0 credits charged (verified).']);
  assert.equal(worker.finish.mock.callCount(), 1);
  const stoppedAt = worker.renew.mock.callCount();
  assert.equal(await pair.lease.refresh(), false);
  assert.equal(worker.renew.mock.callCount(), stoppedAt);
  assert.ok(pair.lease.closed && !pair.lease.renter.desktops.size && !fs.existsSync(pair.root));
  assert.equal(fs.existsSync(pc.pending), false);
  assert.match(pc.state.message, /Cleanup verified.*0 credits/);
  const result = readResult(pc);
  assert.equal(result.rentalId, rental.rentalId);
  assert.equal(result.workerReceipt, receipt);
  assert.deepEqual(result.ledger, { id: rental.rentalId, state: 'ended', charged_micro: 0, charges: 0 });
  assert.equal(engine.state().user.credits, before.user.credits);
  assert.deepEqual(engine.state().rentals, []);
});

test('private app: failed guest startup records the bound rental rollback without clearing the worker block', async t => {
  const worker = {
    async connect() { throw new Error('Guest startup failed.'); },
    finish() { throw new Error('Cleanup unverified.'); },
  };
  const { engine, attach, order, ledger } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  await assert.rejects(engine.call('gpuPv.rent', order), /Cleanup unverified/);
  assert.deepEqual(ledger, ['GPU-PV local ledger: rental ended, 0 credits charged (verified).']);
  assert.equal(pc.state.state, 'blocked');
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), pc.approval.candidate.id);
  const result = readResult(pc);
  assert.equal(result.workerReceipt, null);
  assert.equal(result.lastStartupStep, 'windows');
  assert.equal(result.failureStage, null);
  assert.deepEqual(result.ledger, { id: result.rentalId, state: 'ended', charged_micro: 0, charges: 0 });
  assert.match(pc.state.message, /0 credits charged/);
  assert.equal(attach().state.state, 'blocked');
});

// Exercise the actual worker's two pipes, without launching a Windows process.
function failNextStart({ templates, launch }, report, { prepared = true, leftover = false, code = 1,
  progress = 'FCPV6-CHECK\nFCPV6-CONFIRM\nFCPV6-DISKS\n' } = {}) {
  launch.mock.mockImplementationOnce(({ candidate }, choice, rentalId) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const worker = new DesktopWorker(child, candidate.gpuPv, choice, rentalId);
    const fail = () => {
      child.stdout.end(prepared ? 'FCPV6-BOOT\n' : '');
      child.stderr.end(report(rentalId));
      child.emit('close', code);
    };
    child.stdout.write(progress);
    if (prepared) {
      const work = prepareDisks(templates, rentalId);
      child.stdin.once('data', () => {
        if (!leftover) removeDisks(work);
        fail();
      });
      child.stdout.write('FCPV6-KEY\n');
    } else fail();
    return worker;
  });
}

for (const prepared of [false, true]) {
  test(`release: verified failed start ${prepared ? 'after' : 'before'} disk preparation permits a fresh rental`, async t => {
    const app = await dualDesktop(t, 'gnome', true);
    const { engine, pc, launch, clean, rent } = app;
    const stage = prepared ? 'guest-exit-137' : 'root-prepare-failed';
    const failureErrorId = prepared ? null : 'VhdOpenFailed,Microsoft.HyperV.PowerShell.Commands.GetVHD';
    const reason = prepared ? /exited with code 137/ : /Ubuntu system disk/;
    const health = prepared ? 'FCPV6-HEALTH:3:82:36:2:lost:changed\r\n' : '';
    failNextStart(app, id => `FCPV6-FAILED:${stage}${failureErrorId ? ':' + failureErrorId : ''}\r\n${health}${clean(id)}`, { prepared });
    await assert.rejects(rent(), reason);
    const result = readResult(pc);
    assert.equal(result.failureStage, stage);
    assert.equal(result.failureErrorId, failureErrorId);
    assert.equal(result.heldErrorId, null);
    assert.match(result.cause, reason);
    assert.equal(result.lastStartupStep, prepared ? 'ubuntu' : 'disks');
    assert.equal(result.workerReceipt, clean(result.rentalId));
    assert.equal(result.workFolder.preparedBytes, prepared ? 21 : null);
    assert.equal(result.workFolder.absent, true);
    assert.equal(result.ledger.charges, 0);
    assert.ok(pc.state.message.includes(result.message));
    if (prepared) {
      assert.deepEqual(result.health, { samples: 3, cpu: 82, freeMiB: 36, kills: 2, gpu: 'lost', system: 'changed' });
      assert.match(result.message, /Low memory.*36 MiB.*stopped 2 programs.*lack of memory.*lost the GPU.*Ubuntu system files changed.*82%/);
    } else {
      assert.equal(result.health, undefined);
      assert.ok(result.message.includes(`Windows error: ${failureErrorId}.`));
      assert.doesNotMatch(pc.state.message, /healthy|memory|CPU|GPU device/i);
    }
    assert.equal(pc.state.state, 'idle');
    assert.match(pc.state.message, /try again/);
    assert.doesNotMatch(pc.state.message, /unverified/);
    assert.equal(fs.existsSync(pc.pending), false);
    const next = await rent();
    assert.notEqual(next.rentalId, result.rentalId);
    await engine.call('gpuPv.stop', next);
    assert.equal(launch.mock.callCount(), 2);
  });
}

test('release: a held failure reports the cause, cleanup step and available health data without unlocking', async t => {
  const app = await dualDesktop(t, 'server', true);
  const { pc, rent, attach, launch } = app;
  const heldErrorId = 'ResourceBusy,Microsoft.HyperV.PowerShell.Commands.RemoveVMGpuPartitionAdapter';
  failNextStart(app, () => `FCPV6-FAILED:guest-signal-9\r\nFCPV6-HEALTH:2:x:x:0:ok:io\r\nFCPV6-HELD:gpu-remove-failed:${heldErrorId}\r\n`);
  await assert.rejects(rent(), /signal 9.*could not detach the GPU.*disk errors.*GPU device was present.*unverified/);
  const result = readResult(pc);
  assert.equal(result.failureStage, 'guest-signal-9');
  assert.equal(result.failureErrorId, null);
  assert.equal(result.heldStep, 'gpu-remove-failed');
  assert.equal(result.heldErrorId, heldErrorId);
  assert.ok(result.message.includes(`Windows cleanup error: ${heldErrorId}.`));
  assert.equal(result.workerReceipt, null);
  assert.equal(result.workFolder.absent, true);
  assert.deepEqual(result.health, { samples: 2, cpu: null, freeMiB: null, kills: 0, gpu: 'ok', system: 'io' });
  assert.ok(pc.state.message.includes(result.message));
  assert.doesNotMatch(pc.state.message.replace(heldErrorId, ''), /GPU use|busy|healthy|CPU|MiB|low memory|FCPV6/i);
  const marker = fs.readFileSync(pc.pending, 'utf8');
  assert.equal(pc.state.state, 'blocked');
  await assert.rejects(rent(), /unverified/);
  assert.equal(attach().state.state, 'blocked');
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), marker);
  assert.equal(launch.mock.callCount(), 1);
});

test('release: the saved result and blocked message distinguish both Windows errors on one rental', async t => {
  const app = await dualDesktop(t, 'server', true);
  const failureErrorId = 'QueryFailed,Microsoft.HyperV.PowerShell.Commands.GetVM';
  const heldErrorId = 'InvalidState,Microsoft.HyperV.PowerShell.Commands.StopVM';
  failNextStart(app, () => `FCPV6-FAILED:vm-check-failed:${failureErrorId}\r\nFCPV6-HELD:stop-failed:${heldErrorId}\r\n`,
    { leftover: true });
  await assert.rejects(app.rent(), /could not finish checking.*Windows error: QueryFailed.*could not stop.*Windows cleanup error: InvalidState/);
  const result = readResult(app.pc);
  assert.equal(result.failureErrorId, failureErrorId);
  assert.equal(result.heldErrorId, heldErrorId);
  assert.equal(result.workerReceipt, null);
  assert.equal(result.permissionDeclined, false);
  assert.equal(app.pc.state.state, 'blocked');
  assert.ok(app.pc.state.message.includes(result.message));
  assert.ok(fs.existsSync(app.pc.pending));
});

test('release: Stop at Windows confirmation accepts a matching receipt before the disks are prepared', async t => {
  const { engine, pc, launch, rent, clean } = await dualDesktop(t, 'server', true);
  const waiting = Promise.withResolvers();
  launch.mock.mockImplementationOnce((_, choice, id) => ({
    async connect(key, signal, progress) {
      progress('confirm');
      waiting.resolve();
      await once(signal, 'abort');
      throw new Error('Cancelled at confirmation.');
    },
    finish: () => clean(id),
  }));
  const pending = rent();
  await Promise.race([waiting.promise, pending]);
  await Promise.all([assert.rejects(pending, /Cancelled at confirmation/), engine.call('gpuPv.stop')]);
  const result = readResult(pc);
  assert.equal(result.lastStartupStep, 'confirm');
  assert.equal(result.workerReceipt, clean(result.rentalId));
  assert.equal(result.workFolder.preparedBytes, null);
  assert.equal(result.workFolder.absent, true);
  assert.equal(result.ledger.charges, 0);
  assert.equal(pc.state.state, 'idle');
  assert.equal(fs.existsSync(pc.pending), false);
  await engine.call('gpuPv.stop', await rent());
});

for (const why of ['missing receipt', 'wrong rental', 'leftover folder', 'nonzero ledger']) {
  test(`release: failed start with ${why} never permits retry`, async t => {
    const { pc, rent, launch, clean, templates, attach } = await dualDesktop(t, 'gnome', true);
    launch.mock.mockImplementationOnce((_, choice, rentalId) => ({
      connect() {
        if (why === 'leftover folder') prepareDisks(templates, rentalId);
        if (why === 'nonzero ledger') {
          const { db } = pc.run.hub;
          const query = db.query.bind(db);
          t.mock.method(db, 'query', async (...args) => {
            const result = await query(...args);
            if (result.rows?.[0]?.charges === 0) result.rows[0].charges = 1;
            return result;
          });
        }
        throw new Error('Bridge closed.');
      },
      finish() {
        throw Object.assign(new Error('Ubuntu could not start the GNOME desktop.'), { failureStage: 'gnome-failed',
          receipt: why === 'missing receipt' ? undefined : clean(why === 'wrong rental' ? randomUUID() : rentalId) });
      },
    }));
    await assert.rejects(rent(), /could not start the desktop.*(?:unverified|verify rental cleanup)/);
    const result = readResult(pc);
    assert.equal(result.workerReceipt, ['missing receipt', 'wrong rental'].includes(why) ? null : clean(result.rentalId));
    assert.equal(result.workFolder.absent, why !== 'leftover folder');
    if (why === 'nonzero ledger') {
      assert.equal(result.ledger, null);
      assert.doesNotMatch(pc.state.message, /0 credits charged/);
    }
    assert.doesNotMatch(pc.state.message, /GNOME|XFCE|try again/);
    assert.equal(pc.state.state, 'blocked');
    assert.equal(attach().state.state, 'blocked');
    await assert.rejects(rent(), /unverified/);
    assert.equal(launch.mock.callCount(), 1);
    assert.ok(fs.existsSync(pc.pending));
  });
}

test('private GNOME: keep the failed stage separate from boot progress and never use either as cleanup', async t => {
  for (const [stage, extra, reason] of [
    ['devpts-failed', '', /could not set up the terminal devices/],
    ['probe-failed', '', /could not finish checking the Intel Arc device/],
    ['probe-failed', 'private text\r\n', /did not connect to Ubuntu.*No usable failure report/],
  ]) {
    const app = await dualDesktop(t, 'gnome');
    const { pc, attach, rent } = app;
    const leftover = stage !== 'devpts-failed';
    failNextStart(app, () => `FCPV6-FAILED:${stage}\r\n${extra}`, { leftover });
    await assert.rejects(rent(), reason);
    const result = readResult(pc);
    assert.equal(result.lastStartupStep, 'ubuntu');
    assert.equal(result.failureStage, extra ? null : stage);
    assert.equal(result.workerReceipt, null);
    assert.equal(result.workFolder.absent, !leftover);
    assert.equal(result.ledger.charges, 0);
    assert.equal(pc.state.state, 'blocked');
    assert.match(pc.state.message, reason);
    assert.match(pc.state.message, /cleanup is unverified.*0 credits charged/);
    assert.doesNotMatch(JSON.stringify([pc.state, result]), /private text|FCPV6-FAILED/);
    assert.deepEqual(JSON.parse(fs.readFileSync(pc.pending, 'utf8')), {
      candidateId: result.candidateId, rentalId: result.rentalId,
    });
    assert.equal(attach().state.state, 'blocked');
  }
});

test('private app: a worker receipt cannot compensate for a missing booked rental', async t => {
  const worker = { connect: desktopGuest, async finish() { return receipt; } };
  const { engine, attach, order, ledger } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  const rental = await engine.call('gpuPv.rent', order);
  t.mock.method(pc.run.hub.db, 'query', async () => ({ rows: [] }));
  await assert.rejects(engine.call('gpuPv.stop', rental), /Could not verify rental cleanup/);
  assert.deepEqual(ledger, ['GPU-PV local ledger: unverified.']);
  assert.equal(pc.state.state, 'blocked');
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), pc.approval.candidate.id);
  const result = readResult(pc);
  assert.equal(result.workerReceipt, receipt);
  assert.equal(result.ledger, null);
  assert.doesNotMatch(pc.state.message, /0 credits charged/);
});

test('private app: a missing or mismatched receipt cannot unlock a verified zero-charge rental', async t => {
  for (const value of [undefined, receipt.replace('aaaa', 'bbbb')]) {
    const worker = { connect: desktopGuest, async finish() { return value; } };
    const { engine, attach, order } = await privateApp(t, worker);
    const pc = engine.gpuPvDesktop = attach();
    const rental = await engine.call('gpuPv.rent', order);
    await assert.rejects(engine.call('gpuPv.stop', rental), /unverified/);
    assert.equal(readResult(pc).workerReceipt, null);
    assert.equal(attach().state.state, 'blocked');
  }
});

test('private app: an unsaved result keeps the lock and cannot overwrite earlier evidence', async t => {
  const worker = { connect: desktopGuest, async finish() { return receipt; } };
  const { engine, attach, order } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  const rental = await engine.call('gpuPv.rent', order);
  const file = resultFile(pc, rental.rentalId);
  fs.writeFileSync(file, 'previous result');
  await assert.rejects(engine.call('gpuPv.stop', rental), /could not save/i);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous result');
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), pc.approval.candidate.id);
  assert.equal(attach().state.state, 'blocked');
  assert.doesNotMatch(pc.state.message, /Cleanup verified/);
});

test('private app: declining before the key exchange is not a successful cleanup receipt', async t => {
  const worker = {
    async connect() { throw new Error('Bridge closed.'); },
    async finish() { throw Object.assign(new Error('Test cancelled. No VM was created.'), { declined: true }); },
  };
  const { engine, attach, order } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  await assert.rejects(engine.call('gpuPv.rent', order), /Test cancelled/);
  assert.equal(pc.state.state, 'idle');
  assert.equal(fs.existsSync(pc.pending), false);
  const result = readResult(pc);
  assert.equal(result.permissionDeclined, true);
  assert.equal(result.workerReceipt, null);
  assert.equal(result.ledger.charged_micro, 0);
});

for (const [prompt, step, progress, message] of [
  ['Windows permission', 'windows', '', 'Windows permission cancelled. No test ran.'],
  ['the PowerShell prompt', 'confirm', 'FCPV6-CHECK\nFCPV6-CONFIRM\n', 'Test cancelled. No VM was created.'],
]) {
  test(`release: answering No at ${prompt} creates nothing and permits another rental`, async t => {
    const app = await dualDesktop(t, 'server', true);
    const { engine, pc, launch, rent, attach } = app;
    failNextStart(app, () => `${message}\r\n`, { prepared: false, progress, code: 1223 });
    await assert.rejects(rent(), /try again/);
    const result = readResult(pc);
    assert.equal(result.lastStartupStep, step);
    assert.equal(result.permissionDeclined, true);
    assert.equal(result.workerReceipt, null);
    assert.equal(result.workFolder.absent, true);
    assert.equal(result.ledger.charges, 0);
    assert.equal(pc.state.state, 'idle');
    assert.equal(pc.state.message, `${message} 0 credits charged. You can try again.`);
    assert.equal(fs.existsSync(pc.pending), false);
    assert.equal(attach().state.state, 'idle');
    await engine.call('gpuPv.stop', await rent());
    assert.equal(launch.mock.callCount(), 2);
  });
}

test('release: a reported decline cannot unlock while the rental folder remains', async t => {
  const { pc, launch, rent, templates, attach } = await dualDesktop(t, 'server', true);
  launch.mock.mockImplementationOnce((_, choice, rentalId) => ({
    async connect() {
      prepareDisks(templates, rentalId);
      throw new Error('Bridge closed.');
    },
    async finish() { throw Object.assign(new Error('Test cancelled. No VM was created.'), { declined: true }); },
  }));
  await assert.rejects(rent(), /No VM was created.*unverified/);
  const result = readResult(pc);
  assert.equal(result.permissionDeclined, true);
  assert.equal(result.workerReceipt, null);
  assert.equal(result.workFolder.absent, false);
  assert.equal(result.ledger.charges, 0);
  assert.equal(JSON.parse(fs.readFileSync(pc.pending, 'utf8')).rentalId, result.rentalId);
  assert.equal(pc.state.state, 'blocked');
  assert.equal(attach().state.state, 'blocked');
  await assert.rejects(rent(), /unverified/);
  assert.equal(launch.mock.callCount(), 1);
});

test('GPU-PV: no booking and invalid ledger rows never report a verified zero', async () => {
  const ledger = [];
  const close = (rows, id) => {
    const pair = new LocalPair({ db: { query: async () => ({ rows }) } }, { desktop: true });
    pair.rentalId = id;
    return pair.close(line => ledger.push(line));
  };
  assert.equal(await close([]), false);
  assert.deepEqual(ledger, ['GPU-PV local ledger: no booking.']);
  const row = { id: 'pc', kind: 'minipc', state: 'ended', charged_micro: 0, charges: 0 };
  await assert.rejects(close([row]), /Could not verify/);
  for (const rows of [[row, row], [{ ...row, id: 'other' }], [{ ...row, state: 'active' }],
    [{ ...row, charged_micro: 1 }], [{ ...row, charges: 1 }], [{ ...row, charged_micro: null }], [{ ...row, charges: '' }]]) {
    await assert.rejects(close(rows, row.id), /Could not verify/);
  }
  assert.ok(ledger.slice(1).every(line => line === 'GPU-PV local ledger: unverified.'));
});

test('private app: cancellation during approval revokes startup and waits for the worker and checkout rollback', async t => {
  let started, finish;
  const waiting = new Promise(resolve => { started = resolve; });
  const done = new Promise(resolve => { finish = resolve; });
  const worker = {
    connect(key, signal) {
      started();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true }));
    },
    finish: () => done,
  };
  const { engine, attach, order } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  const rental = engine.call('gpuPv.rent', order);
  await Promise.race([waiting, rental]);
  const { pair } = pc.run;
  const verify = t.mock.method(pair, 'verifyEnd');
  const stop = engine.call('gpuPv.stop', {});
  assert.equal(pc.state.state, 'stopping');
  assert.ok(pair.lease.lifetime.signal.aborted && fs.existsSync(pc.pending));
  finish(receipt);
  await Promise.all([assert.rejects(rental, /Cancelled/), stop]);
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(pc.state.state, 'idle');
  assert.equal(fs.existsSync(pc.pending), false);
});

test('private app: missing Ubuntu client proof, incorrect Arc results or wrong RFB rejects checkout before a viewer can open', async t => {
  const worker = { finish: t.mock.fn(async () => receipt) };
  const { engine, attach, order } = await privateApp(t, worker);
  const pc = engine.gpuPvDesktop = attach();
  const failures = [proof.replace(':glxinfo-arc', '') + banner, proof.replace('glxinfo-arc', 'glxinfo-cpu') + banner,
    proof.replace('65536', '65535') + banner, proof + 'RFB 003.003\n'];
  for (const hello of failures) {
    worker.connect = (key, signal) => echoGuest(key, signal, 'FastCompute-GPU-PV-v6', hello);
    await assert.rejects(engine.call('gpuPv.rent', order), /did not confirm/);
    assert.equal(pc.state.state, 'idle');
    assert.equal(fs.existsSync(pc.pending), false);
  }
  assert.equal(worker.finish.mock.callCount(), failures.length);
});

test('folder checks precede the marker; a synchronous launch error allows another attempt without reinstalling', async t => {
  const { engine, pc, templates, launch, rent } = await dualDesktop(t, 'gnome');
  fs.rmdirSync(templates);
  await assert.rejects(rent(), /ENOENT|folder/);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(fs.existsSync(pc.pending), false);
  assert.equal(pc.state.state, 'idle');
  fs.mkdirSync(templates);
  launch.mock.mockImplementationOnce(() => {
    assert.ok(fs.existsSync(pc.pending));
    throw new Error('Launcher unavailable.');
  });
  await assert.rejects(rent(), /Launcher unavailable/);
  assert.equal(pc.state.state, 'idle');
  assert.equal(fs.existsSync(pc.pending), false);
  await engine.call('gpuPv.stop', await rent());
  assert.equal(launch.mock.callCount(), 2);
});

test('a launch exception never removes another rental marker', async t => {
  const { pc, launch, rent, attach } = await dualDesktop(t, 'server', true);
  launch.mock.mockImplementationOnce(() => {
    fs.writeFileSync(pc.pending, 'different rental');
    throw new Error('Launcher unavailable.');
  });
  await assert.rejects(rent(), /unverified/);
  assert.equal(fs.readFileSync(pc.pending, 'utf8'), 'different rental');
  assert.equal(pc.state.state, 'blocked');
  assert.equal(attach().state.state, 'blocked');
});

for (const reason of ['sign out', 'quit', 'lost guest']) {
  test(`private app: ${reason} revokes the lease, and missing cleanup proof blocks another run`, async t => {
    const worker = { connect: desktopGuest, async finish() { throw new Error('Cleanup unverified.'); } };
    const { engine, attach, order, launch } = await privateApp(t, worker);
    const pc = engine.gpuPvDesktop = attach();
    await engine.call('gpuPv.rent', order);
    const { lease } = pc.run.pair;
    if (reason === 'sign out') await engine.call('auth.signOut');
    else if (reason === 'quit') await engine.stop();
    else {
      const run = pc.run;
      lease.wire.destroy();
      await once(lease.lifetime.signal, 'abort');
      await assert.rejects(run.done, /unverified/);
      await assert.rejects(engine.call('gpuPv.rent', order), /unverified/);
    }
    assert.ok(lease.lifetime.signal.aborted && lease.wire.destroyed);
    assert.equal(pc.state.state, 'blocked');
    assert.equal(attach().state.state, 'blocked');
    assert.equal(launch.mock.callCount(), 1);
  });
}

test('GPU-PV: one offline friend PC, one viewer, two-way bytes and a zero-credit disconnect', async t => {
  const trial = await prepare(t, echoGuest);
  const { friend, order, lease } = trial;
  for (const change of [{ graphics: false }, { backup: true }, { payWith: 'cash_hours' }, { cores: 1 },
    { graphics: 'venus-lab' }, { os: 'terminal' }, { expectedFriendOnly: false }]) {
    await assert.rejects(friend.call('rent.minipc', { ...order, ...change }), /graphics card inside it|graphics preview/);
  }
  assert.equal((await trial.hub.db.query('select id from rentals')).rows.length, 0);
  const screen = await trial.book();
  const rentalId = trial.rentalId;
  assert.equal(screen.graphics, 'hyperv-gpu-pv');
  assert.equal(screen.fixedPixels, true);
  await assert.rejects(friend.call('rent.minipc', order), /graphics card inside it/);
  await assert.rejects(friend.call('desktop.open', { rentalId }), /graphics preview/);
  await assert.rejects(friend.call('rental.internet', { rentalId, on: true }), /not running|off/);
  assert.throws(() => lease.renter.sshPurpose(lease.renter.renting[0]), /graphics preview/);
  const viewer = new WebSocket(screen.url, 'binary');
  const closed = once(viewer, 'close');
  await once(viewer, 'open');
  const duplicate = new WebSocket(screen.url, 'binary');
  await once(duplicate, 'close');
  const received = once(viewer, 'message');
  const input = Buffer.from([0, 255, 18, 9]);
  viewer.send(input);
  assert.deepEqual((await received)[0], input);
  await trial.end();
  await closed;
  assert.ok(trial.verified);
  await assert.rejects(friend.call('desktop.open', { rentalId }), /graphics preview/);
});

for (const cause of ['invalid binding', 'cancellation']) {
  test(`GPU-PV: ${cause} ends the reservation without another VM or charge`, async t => {
    const guest = t.mock.fn(async () => { throw new Error('Cancelled by operator'); });
    const trial = await prepare(t, guest);
    if (cause === 'invalid binding') {
      const hub = trial.friend.hub, rpc = hub.rpc.bind(hub);
      t.mock.method(hub, 'rpc', async (method, args) => {
        const row = await rpc(method, args);
        return method === 'create_rental' ? { ...row, epoch: 2 } : row;
      });
    }
    await assert.rejects(trial.book(), cause === 'invalid binding' ? /graphics preview/ : /Cancelled by operator/);
    assert.equal(guest.mock.callCount(), cause === 'invalid binding' ? 0 : 1);
    assert.deepEqual((await trial.hub.db.query('select state, charged_micro from rentals')).rows,
      [{ state: 'ended', charged_micro: 0 }]);
    assert.ok(trial.lease.closed);
    assert.equal(trial.lease.host.vms.size + trial.lease.renter.sessions.size, 0);
  });
}

for (const cause of ['host withdrawal', 'expired sync']) {
  test(`GPU-PV: ${cause} revokes the guest and viewer`, async t => {
    const trial = await prepare(t, echoGuest);
    const { url } = await trial.book();
    const { lease } = trial;
    const viewer = new WebSocket(url, 'binary');
    const closed = once(viewer, 'close');
    await once(viewer, 'open');
    if (cause === 'host withdrawal') {
      await trial.owner.call('sharing.update', { kind: 'minipc', enabled: false });
    } else {
      lease.freshUntil = performance.now() - 1;
      lease.onSync();
    }
    await closed;
    assert.ok(lease.wire.destroyed && lease.lifetime.signal.aborted);
    assert.equal(lease.renter.desktops.size, 0);
    assert.equal(lease.host.vms.size + lease.renter.sessions.size, 0);
    await assert.rejects(trial.friend.call('desktop.open', { rentalId: trial.rentalId }), /graphics preview/);
  });
}
