'use strict';
// No live launch: use separate byte streams for the worker's data and cleanup receipt.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { finished } = require('node:stream/promises');
const { randomBytes, randomUUID } = require('node:crypto');
const { inputs, ViewerBridge } = require('../scripts/gpu-pv-viewer');
const { DesktopWorker, desktopArgs, desktopReceipt, UNVERIFIED } = require('../scripts/gpu-pv-worker');

const probe = 'a'.repeat(64), root = 'b'.repeat(64);
const args = ['--live', '--probe', probe, '--root', root];
const keyRequest = 'FCPV6-CHECK\nFCPV6-CONFIRM\nFCPV6-DISKS\nFCPV6-KEY\n';
const connected = 'FCPV6-BOOT\nFCPV6\n';

test('a dual build passes only the selected approved root and the bounded desktop budget to Windows', () => {
  const gnomeRootSha256 = 'c'.repeat(64);
  const rentalId = randomUUID();
  const images = { probeSha256: probe, rootSha256: root, gnomeRootSha256, candidateId: 'test', inputSha256: 'd'.repeat(64) };
  const choice = { desktop: 'gnome', cores: 3, ramGb: 6, diskGb: 64 };
  for (const [desktop, selected] of [['gnome', gnomeRootSha256], ['xfce', root], ['server', root]]) {
    const request = { ...choice, desktop };
    assert.deepEqual(desktopArgs(images, request, rentalId), ['-AppDesktop', '-CandidateId', 'test', '-ProbeSha256', probe,
      '-RootSha256', selected, '-InputSha256', images.inputSha256, '-Desktop', desktop, '-Cores', '3', '-RamGb', '6',
      '-StorageGb', '64', '-RentalId', rentalId]);
    assert.equal(desktopReceipt(images, request, rentalId), `FCPV6-CLEAN:${probe}:${selected}:${desktop}:3:6:64:${rentalId}\r\n`);
  }
  for (const id of [undefined, '', 'C:\\other', `${rentalId} -Other`, `${rentalId}\n`]) {
    assert.throws(() => desktopArgs(images, choice, id), /rental ID/);
  }
  for (const bad of [undefined, { ...choice, diskGb: 65 }, { ...choice, cores: 0 }, { ...choice, ramGb: '6' },
    { ...choice, desktop: 'gnome -Other' }]) assert.throws(() => desktopArgs(images, bad), /Select|Choose/);
  assert.throws(() => desktopArgs({ ...images, gnomeRootSha256: undefined }, choice), /Select/);
});

test('GPU-PV viewer requires explicit live mode and two different hashes, never paths or extra flags', () => {
  assert.deepEqual(inputs(args), { probe, root });
  for (const bad of [args.slice(1), [...args, '-Confirm:$false'], args.with(4, probe),
    args.with(2, 'file.vhdx'), args.with(4, root + '\n'), args.with(1, '--root')]) {
    assert.throws(() => inputs(bad), /v5 builder/);
  }
});

function fixture(desktop = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const bridge = desktop ? new DesktopWorker(child, { probeSha256: probe, rootSha256: root }) : new ViewerBridge(child);
  const lease = new AbortController();
  function exit(code, text) {
    child.stderr.end(text);
    child.emit('close', code);
  }
  return { child, bridge, lease, exit };
}

test('desktop handoff only releases a key for FCPV6 and needs the exact separate cleanup report', async () => {
  const receipt = `FCPV6-CLEAN:${probe}:${root}\r\n`;
  for (const text of [receipt, '', receipt + receipt, `FCPV6-CLEAN:${root}:${probe}\r\n`, `other\r\n${receipt}`]) {
    const { child, bridge, lease, exit } = fixture(true);
    const key = randomBytes(32), sent = once(child.stdin, 'data');
    const pending = bridge.connect(key, lease.signal);
    child.stdout.write(keyRequest);
    assert.deepEqual((await sent)[0], key);
    child.stdout.write(connected);
    const wire = await pending;
    wire.on('error', () => {}); // A deliberate cut can abort a pending read.
    child.stdout.write(receipt); // Never count guest bytes as Windows cleanup.
    wire.destroy();
    exit(0, text);
    if (text === receipt) assert.equal(await bridge.finish(), receipt);
    else await assert.rejects(bridge.finish(), /unverified/);
  }
  for (const request of ['FCPV5-KEY\n', 'FCPV6-KEY\n', keyRequest.replace('CONFIRM', 'DISKS'), `${keyRequest}x`]) {
    const { child, bridge, lease, exit } = fixture(true);
    const pending = bridge.connect(randomBytes(32), lease.signal);
    child.stdout.write(request);
    await assert.rejects(pending, /Unexpected/);
    assert.equal(child.stdin.readableLength, 0);
    exit(0, receipt);
    await assert.rejects(bridge.finish(), /unverified/);
  }
});

test('desktop stages can split or coalesce; only engine-to-worker traffic has renewal frames', async () => {
  const { child, bridge, lease, exit } = fixture(true);
  const key = randomBytes(32), stages = [];
  const pending = bridge.connect(key, lease.signal, step => stages.push(step));
  child.stdout.write(keyRequest.slice(0, -3));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stages, ['check', 'confirm', 'disks']);
  assert.equal(child.stdin.readableLength, 0);
  const sent = once(child.stdin, 'data');
  child.stdout.write(keyRequest.slice(-3));
  assert.deepEqual((await sent)[0], key);
  child.stdout.write(connected);
  const wire = await pending;
  assert.deepEqual(stages, ['check', 'confirm', 'disks', 'vm', 'ubuntu', 'verify']);
  const input = once(child.stdin, 'data'), output = once(wire, 'data');
  const pixels = Buffer.from([0, 0, 0, 0, 255, 10, 13]);
  child.stdout.write(pixels);
  wire.write(pixels);
  assert.deepEqual((await input)[0], Buffer.concat([Buffer.from([7, 0, 0, 0]), pixels]));
  assert.deepEqual((await output)[0], pixels);
  const renewal = once(child.stdin, 'data');
  bridge.renew();
  assert.deepEqual((await renewal)[0], Buffer.alloc(4));
  // compose() aborts the pending reads on both halves of a deliberate cut.
  const cut = new Promise(resolve => child.stdin.once('close', resolve));
  const aborted = assert.rejects(finished(wire), { code: 'ABORT_ERR' });
  wire.destroy();
  await Promise.all([cut, aborted]);
  assert.equal((await bridge.closed).code, 'ABORT_ERR');
  assert.ok(child.stdin.destroyed && child.stdout.destroyed);
  exit(0, `FCPV6-CLEAN:${probe}:${root}\r\n`);
  await bridge.finish();
});

test('desktop startup failures give a bounded reason but never confirm cleanup', async () => {
  const failed = 'FCPV6-FAILED:guest-failed\r\n';
  for (const [code, text, reason] of [
    [1, 'FCPV6-FAILED:probe-failed\r\n', /could not finish checking the Intel Arc device/],
    [1, 'FCPV6-FAILED:no-arc\r\n', /Intel Arc/],
    [1, 'FCPV6-FAILED:mount-failed\r\n', /temporary disk/],
    [1, failed, /desktop session/],
    [1, 'FCPV6-FAILED:arc-failed\r\n', /initial Intel Arc graphics or calculation/],
    [1, 'FCPV6-FAILED:display-failed\r\n', /private screen/],
    [1, 'FCPV6-FAILED:glx-failed\r\n', /OpenGL apps.*Intel Arc/],
    [1, 'FCPV6-FAILED:xfce-failed\r\n', /XFCE desktop/],
    [1, 'FCPV6-FAILED:gnome-failed\r\n', /GNOME desktop/],
    [1, 'FCPV6-FAILED:devpts-failed\r\n', /terminal devices/],
    [1, 'FCPV6-FAILED:storage-check-failed\r\n', /blank and safe/],
    [1, 'FCPV6-FAILED:storage-format-failed\r\n', /format the temporary/],
    [1, 'FCPV6-FAILED:storage-mount-failed\r\n', /Storage folder/],
    [1, 'FCPV6-FAILED:gnome-shell-failed\r\n', /GNOME Shell/],
    [1, 'FCPV6-FAILED:pipewire-failed\r\n', /PipeWire/],
    [1, 'FCPV6-FAILED:gnome-capture-failed\r\n', /capture the GNOME screen/],
    [1, 'FCPV6-FAILED:gnome-input-failed\r\n', /mouse or keyboard/],
    [1, 'FCPV6-FAILED:auth-failed\r\n', /verify the private viewer/],
    [1, 'FCPV6-FAILED:gpu-attach-failed\r\n', /attach Intel Arc/],
    [1, 'FCPV6-FAILED:report-missing\r\n', /without a report.*unknown/],
    [1, 'FCPV6-FAILED:report-invalid\r\n', /verify the Ubuntu report.*unknown/],
    [1, 'FCPV6-FAILED:terminal-failed\r\n', /terminal.*Intel Arc/],
    [1, 'FCPV6-FAILED:link-failed\r\n', /private viewer.*connect/],
    [1, 'FCPV6-FAILED:connect-timeout\r\n', /Windows timed out connecting/],
    [1, 'FCPV6-FAILED:link-failed\r\nextra\r\n'], [1, 'FCPV5-FAILED:display-failed\r\n'],
    [0, failed], [1223, failed], [1, failed + failed], [1, failed.trim()], [1, failed + '\n'],
    [1, 'FCPV6-FAILED:GNOME-INPUT-FAILED\r\n'], [1, 'FCPV6-FAILED:gnome-input-failed:extra\r\n'],
    [1, 'FCPV6-FAILED:unknown\r\n'], [1, `${failed}FCPV6-CLEAN:${probe}:${root}\r\n`],
  ]) {
    const { child, bridge, lease, exit } = fixture(true);
    const sent = once(child.stdin, 'data');
    const pending = bridge.connect(randomBytes(32), lease.signal);
    child.stdout.write(keyRequest);
    await sent;
    child.stdout.end();
    await assert.rejects(pending, /closed before guest startup/);
    exit(code, text);
    await assert.rejects(bridge.finish(), error => {
      assert.ok(!error.declined && error.message.endsWith(UNVERIFIED));
      assert.equal(error.failureStage, reason ? text.slice('FCPV6-FAILED:'.length, -2) : undefined);
      if (reason) assert.match(error.message, reason);
      else assert.equal(error.message, `Windows did not confirm that the VM started. No usable failure report arrived. ${UNVERIFIED}`);
      return true;
    });
  }
  const { bridge, exit } = fixture(true);
  exit(1, failed);
  await assert.rejects(bridge.finish(), { message: UNVERIFIED });
});

test('before the key exchange only matching Windows checks can explain a failed start', async () => {
  const check = 'FCPV6-CHECK\n', disks = keyRequest.slice(0, -'FCPV6-KEY\n'.length);
  for (const [steps, stage, reason] of [
    [check, 'gpu-check-failed', /share the Intel Arc/],
    [check, 'space-check-failed', /free disk space/],
    [disks, 'root-prepare-failed', /Ubuntu system disk/],
    [disks, 'storage-create-failed', /create and check/],
    [check, 'storage-create-failed'], [disks, 'gpu-attach-failed'], [disks, 'pipewire-failed'], [disks, 'probe-failed'],
  ]) {
    const { child, bridge, lease, exit } = fixture(true);
    const pending = bridge.connect(randomBytes(32), lease.signal);
    child.stdout.end(steps);
    await assert.rejects(pending, /closed before guest startup/);
    assert.equal(child.stdin.readableLength, 0);
    exit(1, `FCPV6-FAILED:${stage}\r\n`);
    await assert.rejects(bridge.finish(), error => {
      assert.equal(error.failureStage, reason ? stage : undefined);
      assert.match(error.message, reason || /No usable failure report/);
      assert.ok(!error.declined && error.message.endsWith(UNVERIFIED));
      return true;
    });
  }
});

test('desktop loss after Windows starts the VM identifies the missing link without repeating worker output', async () => {
  const { child, bridge, lease, exit } = fixture(true);
  const sent = once(child.stdin, 'data');
  const pending = bridge.connect(randomBytes(32), lease.signal);
  child.stdout.write(keyRequest);
  await sent;
  child.stdout.end('FCPV6-BOOT\n');
  await assert.rejects(pending, /closed before guest startup/);
  exit(1, 'Unexpected worker output\r\n');
  await assert.rejects(bridge.finish(), {
    message: `Windows started the VM, but FastCompute did not connect to Ubuntu. No usable failure report arrived. ${UNVERIFIED}`,
  });
});

test('an approval decline after the desktop key exchange is not proof that no VM was created', async () => {
  const { child, bridge, lease, exit } = fixture(true);
  const sent = once(child.stdin, 'data');
  const pending = bridge.connect(randomBytes(32), lease.signal);
  child.stdout.write(keyRequest);
  await sent;
  lease.abort();
  await assert.rejects(pending, /lease ended/);
  exit(1223, 'Test cancelled. No VM was created.\r\n');
  await assert.rejects(bridge.finish(), /unverified/);
});

test('desktop approval refusal, abort, timeout and interruption never report a successful stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [code, text, expected] of [[1223, 'Windows permission cancelled. No test ran.\r\n', /Windows permission cancelled/],
    [1223, 'Test cancelled. No VM was created.\r\n', /No VM/], [1223, '', /unverified/],
    [-1073741510, '', /interrupted.*unverified/], [null, '', /unverified/]]) {
    const { child, bridge, lease, exit } = fixture(true);
    const pending = bridge.connect(randomBytes(32), lease.signal);
    lease.abort();
    await assert.rejects(pending, /lease ended/);
    assert.equal(child.stdin.readableLength, 0);
    const finishing = bridge.finish();
    if (code === null) t.mock.timers.tick(60000);
    else exit(code, text);
    await assert.rejects(finishing, expected);
  }
});

test('v5 bridge releases the key only on request, then switches to binary transport until the cut', async () => {
  const { child, bridge, lease, exit } = fixture();
  const key = randomBytes(32);
  const opened = bridge.connect(key, lease.signal);
  child.stdout.write('FCPV5-');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.stdin.readableLength, 0);
  const sent = once(child.stdin, 'data');
  child.stdout.write('KEY\n');
  assert.ok((await sent)[0].equals(key));
  child.stdout.write('FCPV5\n');
  const wire = await opened;
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  const input = once(child.stdin, 'data'), output = once(wire, 'data');
  child.stdout.write(bytes);
  wire.write(bytes);
  assert.deepEqual((await input)[0], bytes);
  assert.deepEqual((await output)[0], bytes);
  const cut = new Promise(resolve => child.stdin.once('close', resolve));
  wire.destroy();
  await cut;
  exit(0, `guest result\r\nFCPV5-CLEAN:${probe}\r\n`);
  assert.equal(await bridge.finish(probe), 'guest result');
});

test('operator cancellation identifies the prompt only from the worker report, never from guest data', async () => {
  const uac = 'Windows permission cancelled. No test ran.';
  const vm = 'Test cancelled. No VM was created.';
  for (const [report, expected] of [[uac, /UAC.*cancelled/], [`Intel Arc\r\n${vm}\r\n`, /VM and temporary Hyper-V service confirmation cancelled/],
    ['', /did not identify the prompt/]]) {
    const { child, bridge, lease, exit } = fixture();
    const opened = bridge.connect(randomBytes(32), lease.signal);
    child.stdout.end(report ? undefined : uac);
    await assert.rejects(opened, /Unexpected|closed/);
    assert.equal(child.stdin.readableLength, 0);
    exit(1223, report);
    await assert.rejects(bridge.finish(), expected);
  }
});

test('interrupted PowerShell is not a declined prompt or a clean exit', async () => {
  for (const code of [0xc000013a, -1073741510]) {
    const { bridge, exit } = fixture();
    exit(code, '');
    await assert.rejects(bridge.finish(undefined, new Error('GPU-PV bridge closed before guest startup.')),
      /PowerShell.*interrupted.*0xC000013A.*cleanup.*unverified/i);
  }
});

test('unexpected startup, revocation and timeout close the bridge without releasing a key', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [action, expected] of [['unexpected', /Unexpected/], ['revoke', /lease ended/], ['timeout', /timed out/]]) {
    const { child, bridge, lease, exit } = fixture();
    const opened = bridge.connect(randomBytes(32), lease.signal);
    if (action === 'unexpected') child.stdout.write('FCPV5\n');
    if (action === 'revoke') lease.abort();
    if (action === 'timeout') t.mock.timers.tick(300000);
    await assert.rejects(opened, expected);
    assert.equal(child.stdin.readableLength, 0);
    exit(1, 'Test failed: no link');
    await assert.rejects(bridge.finish(), /no link/);
  }
});

test('worker and receipt pipe errors interrupt startup even if stdout is still open', async () => {
  for (const source of ['process', 'stderr']) {
    const { child, bridge, lease, exit } = fixture();
    const opened = bridge.connect(randomBytes(32), lease.signal);
    const failure = new Error(`failed ${source}`);
    (source === 'process' ? child : child.stderr).emit('error', failure);
    await assert.rejects(opened, failure);
    assert.equal(child.stdin.readableLength, 0);
    exit(1, '');
    await assert.rejects(bridge.finish(), failure);
  }
});

test('a matching screen alone cannot replace a single final cleanup receipt and successful worker exit', async () => {
  const clean = `FCPV5-CLEAN:${probe}`;
  for (const [code, text] of [[0, ''], [0, `FCPV5-CLEAN:${root}`], [0, `${clean}\n${clean}`],
    [0, `${clean}\nfailed`], [1, clean], [0, 'x'.repeat(16384) + '\n' + clean]]) {
    const { child, bridge, exit } = fixture();
    child.stdout.write(clean);
    exit(code, text);
    await assert.rejects(bridge.finish(probe));
  }
});
