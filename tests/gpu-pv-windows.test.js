'use strict';
// No UAC, Hyper-V, guest socket or registry. The second process is another
// ordinary PowerShell running just the synthetic named-pipe peer below.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const { DesktopWorker, desktopArgs, desktopFailureMessage, desktopPackage, desktopReceipt } = require('../scripts/gpu-pv-worker');
const { createGuard, hashTree } = require('../app/guard/check');

const server = { desktop: 'server', cores: 4, ramGb: 8, diskGb: 48 };
const images = { probeSha256: 'a'.repeat(64), rootSha256: 'b'.repeat(64), gnomeRootSha256: 'c'.repeat(64) };
const rental = randomUUID();
const receipt = desktopReceipt(images, server, rental);
const failed = 'FCPV6-FAILED:guest-exit-137\r\n';
const health = 'FCPV6-HEALTH:19:76:138:1:lost:changed\r\n';
const heldSteps = ['stop-failed', 'gpu-remove-failed', 'vm-remove-failed', 'service-remove-failed',
  'disk-remove-failed', 'folder-remove-failed', 'verify-failed'];

function pipeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
}

async function failedStart(report, phase = 'ubuntu', code = 1) {
  const child = pipeChild();
  const worker = new DesktopWorker(child, images, server, rental);
  const pending = assert.rejects(worker.connect(Buffer.alloc(32, 1), new AbortController().signal), /closed before guest startup/);
  child.stdout.write('FCPV6-CHECK\n');
  if (phase !== 'check') child.stdout.write('FCPV6-CONFIRM\nFCPV6-DISKS\n');
  if (phase === 'ubuntu') {
    const key = once(child.stdin, 'data');
    child.stdout.write('FCPV6-KEY\n');
    await key;
    child.stdout.write('FCPV6-BOOT\n');
  }
  child.stdout.end();
  await pending;
  child.stderr.write(report.slice(0, 13));
  child.stderr.end(report.slice(13));
  child.emit('close', code);
  let result;
  await assert.rejects(worker.finish(), error => {
    assert.ok(error instanceof Error);
    result = error;
    return true;
  });
  return result;
}

async function stopBeforeKey(step, legacy = false) {
  const child = pipeChild();
  const worker = legacy ? new DesktopWorker(child, { probeSha256: images.probeSha256, rootSha256: images.rootSha256 })
    : new DesktopWorker(child, images, server, rental);
  const lease = new AbortController();
  const pending = worker.connect(Buffer.alloc(32, 1), lease.signal, progress => {
    if (progress === step) lease.abort();
  });
  if (step === 'windows') lease.abort();
  else {
    child.stdout.write('FCPV6-CHECK\nFCPV6-CONFIRM\n');
    if (step === 'vm') child.stdout.write('FCPV6-DISKS\nFCPV6-KEY\n');
  }
  await assert.rejects(pending, /lease ended|aborted/i);
  assert.equal(worker.step, step);
  assert.ok(!worker.keySent);
  assert.equal(child.stdin.readableLength, 0);
  return { worker, exit(code, text) { child.stderr.end(text); child.emit('close', code); } };
}

test('Stop before the key accepts only an exact rental-bound receipt, never an image-only one', async () => {
  const imageOnly = `FCPV6-CLEAN:${images.probeSha256}:${images.rootSha256}\r\n`;
  for (const [legacy, text] of [[false, receipt], [false, ''], [false, receipt.replace(rental, randomUUID())],
    [false, imageOnly], [true, imageOnly]]) {
    const { worker, exit } = await stopBeforeKey('confirm', legacy);
    exit(0, text);
    if (text === receipt) assert.equal(await worker.finish(), receipt);
    else await assert.rejects(worker.finish(), /cleanup is unverified/);
  }
  for (const step of ['windows', 'confirm', 'vm']) {
    for (const stage of ['gpu-check-failed', 'probe-prepare-failed', 'guest-exit-137']) {
      const { worker, exit } = await stopBeforeKey(step);
      exit(1, `FCPV6-FAILED:${stage}\r\n${receipt}`);
      if (stage.startsWith('guest-')) await assert.rejects(worker.finish(), /cleanup is unverified/);
      else await assert.rejects(worker.finish(), { message: desktopFailureMessage(stage), failureStage: stage, receipt });
    }
  }
});

test('Stop at an unanswered prompt waits for the actual Windows decision, not a timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [step, message] of [['windows', 'Windows permission cancelled. No test ran.'],
    ['confirm', 'Test cancelled. No VM was created.']]) {
    const { worker, exit } = await stopBeforeKey(step);
    let settled = false;
    const outcome = worker.finish().catch(error => error).finally(() => { settled = true; });
    t.mock.timers.tick(120000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    exit(1223, `${message}\r\n`);
    const error = await outcome;
    assert.equal(error.message, message);
    assert.deepEqual({ ...error }, { declined: true });
  }
  const { worker, exit } = await stopBeforeKey('confirm');
  const interrupted = worker.finish();
  exit(1, '');
  await assert.rejects(interrupted, /cleanup is unverified/);
});

test('a failed Server start keeps the exact cause and verified same-rental cleanup, even before the key', async () => {
  assert.equal(receipt, `FCPV6-CLEAN:${images.probeSha256}:${images.rootSha256}:server:4:8:48:${rental}\r\n`);
  for (const [phase, stage] of [['check', 'host-check-failed'], ['disks', 'root-prepare-failed'],
    ['ubuntu', 'guest-exit-1'], ['ubuntu', 'guest-exit-255'], ['ubuntu', 'guest-signal-1'], ['ubuntu', 'guest-signal-64']]) {
    const error = await failedStart(`FCPV6-FAILED:${stage}\r\n${receipt}`, phase);
    assert.equal(error.message, desktopFailureMessage(stage));
    if (stage.startsWith('guest-')) assert.ok(error.message.includes(stage.split('-')[2]));
    assert.deepEqual({ ...error }, { failureStage: stage, receipt });
  }
  for (const step of heldSteps) {
    const error = await failedStart(`${failed}${health}FCPV6-HELD:${step}\r\n`);
    assert.equal(error.message, 'The Ubuntu guest exited with code 137.');
    assert.deepEqual({ ...error }, { failureStage: 'guest-exit-137', heldStep: step,
      health: { samples: 19, cpu: 76, freeMiB: 138, kills: 1, gpu: 'lost', system: 'changed' } });
  }
  for (const [fields, values] of [
    ['1:x:x:x:x:x', [1, null, null, null, null, null]],
    ['2:0:0:0:ok:ok', [2, 0, 0, 0, 'ok', 'ok']],
    ['999999:100:262144:999999:lost:io', [999999, 100, 262144, 999999, 'lost', 'io']],
  ]) {
    const error = await failedStart(`${failed}FCPV6-HEALTH:${fields}\r\n${receipt}`);
    const [samples, cpu, freeMiB, kills, gpu, system] = values;
    assert.deepEqual({ ...error }, { failureStage: 'guest-exit-137', receipt, health: { samples, cpu, freeMiB, kills, gpu, system } });
  }
});

test('Windows error IDs stay separate from the cause, health and cleanup evidence', async () => {
  const failureErrorId = 'Disk_2-locked,Microsoft.HyperV.PowerShell.Commands.GetVHD';
  const heldErrorId = 'X'.repeat(120);
  const start = `FCPV6-FAILED:root-prepare-failed:${failureErrorId}\r\n`;
  const clean = await failedStart(start + receipt, 'disks');
  assert.equal(clean.message, desktopFailureMessage('root-prepare-failed'));
  assert.deepEqual({ ...clean }, { failureStage: 'root-prepare-failed', failureErrorId, receipt });
  const held = `FCPV6-HELD:disk-remove-failed:${heldErrorId}\r\n`;
  assert.deepEqual({ ...await failedStart(start + held, 'disks') },
    { failureStage: 'root-prepare-failed', failureErrorId, heldStep: 'disk-remove-failed', heldErrorId });
  assert.deepEqual({ ...await failedStart(failed + health + held) }, {
    failureStage: 'guest-exit-137', heldStep: 'disk-remove-failed', heldErrorId,
    health: { samples: 19, cpu: 76, freeMiB: 138, kills: 1, gpu: 'lost', system: 'changed' },
  });
  const timeout = await failedStart(`FCPV6-FAILED:connect-timeout:1\r\n${receipt}`);
  assert.deepEqual({ ...timeout }, { failureStage: 'connect-timeout', failureErrorId: '1', receipt });
});

test('invalid, partial, duplicated, reordered or foreign records never attest to cleanup', async () => {
  const held = 'FCPV6-HELD:stop-failed\r\n';
  const invalid = ['guest-exit-0', 'guest-exit-01', 'guest-exit-256', 'guest-exit-1234', 'guest-signal-0',
    'guest-signal-09', 'guest-signal-65', 'guest-signal-100', 'guest-signal-1x', 'guest-exit-1\n'];
  for (const stage of invalid) assert.equal(desktopFailureMessage(stage), undefined);
  const malformed = ['0:0:0:0:ok:ok', '1000000:0:0:0:ok:ok', '01:1:1:1:ok:io', '1:101:x:x:x:x', '1:x:262145:x:x:x',
    '1:x:1:1000000:x:x', '1:00:0:0:ok:ok', '1:-1:0:0:ok:ok', '1:x:x:x:changed:ok', '1:x:x:x:ok:lost', '1:x:x:x:x'];
  for (const text of [
    '', failed, health, held, receipt, failed + health, failed + failed + receipt, failed + receipt + receipt,
    failed + held + held, failed + receipt + held, failed + held + receipt, failed + health + health + held,
    health + failed + held, receipt + failed, failed + held + health, failed + receipt + health,
    failed + 'FCPV6-HELD:cleanup-failed\r\n', failed + receipt.trimEnd(), failed + held + '\r\n',
    failed + receipt.replace(rental, randomUUID()), failed + receipt.replace('server', 'xfce'),
    failed + receipt.replace(':48:', ':49:'), failed + receipt.replace(images.probeSha256, images.rootSha256),
    (failed + receipt).replaceAll('\r\n', '\n'), failed + health + receipt + 'private data',
    ...['', 'a'.repeat(121), 'a/b', 'two words', 'x:y', 'x\n', 'x\u212a'].flatMap(id => [
      `FCPV6-FAILED:vm-start-failed:${id}\r\n${receipt}`,
      `${failed}FCPV6-HELD:stop-failed:${id}\r\n`,
    ]),
    ...['guest-exit-137', 'guest-signal-9', 'probe-failed', 'gnome-input-failed'].map(stage =>
      `FCPV6-FAILED:${stage}:BadId\r\n${receipt}`),
    `FCPV6-FAILED:vm-start-failed:ValidId\r\n${receipt.replace(rental, randomUUID())}`,
    ...invalid.map(stage => `FCPV6-FAILED:${stage}\r\n${receipt}`),
    ...malformed.map(fields => `${failed}FCPV6-HEALTH:${fields}\r\n${held}`),
  ]) {
    const error = await failedStart(text);
    for (const key of ['receipt', 'heldStep', 'health', 'failureErrorId', 'heldErrorId']) {
      assert.ok(!Object.hasOwn(error, key), `${key}: ${text}`);
    }
    assert.doesNotMatch(error.message, /FCPV6|private data/);
  }
  for (const [phase, code] of [['check', 1], ['disks', 1], ['ubuntu', 0], ['ubuntu', 1223]]) {
    const error = await failedStart(failed + receipt, phase, code);
    assert.deepEqual({ ...error }, {});
  }
});

test('private Windows desktop package and compiled FCPV6 bridge', { skip: process.platform !== 'win32' }, async t => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const scripts = path.join(__dirname, '..', 'scripts');
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fc-pv-worker-')));
  const dll = path.join(dir, 'gpu-pv-bridge.dll');
  const source = path.join(dir, 'template.bin'), copy = path.join(dir, 'copy.bin');
  const metadata = path.join(dir, 'gpu-pv-candidate.json');
  const bytes = Buffer.alloc(2 << 20);
  bytes.write(`FCPV6:${'a'.repeat(32)}:armed`, 1 << 20);
  const probeSha256 = createHash('sha256').update(bytes).digest('hex');
  const candidateId = randomUUID(), rootSha256 = 'b'.repeat(64), gnomeRootSha256 = 'c'.repeat(64);
  const images = { probeSha256, rootSha256, gnomeRootSha256 };
  const choice = { desktop: 'gnome', cores: 4, ramGb: 8, diskGb: 48 };
  const selection = `${gnomeRootSha256}:gnome:4:8:48`;
  const rentalId = randomUUID(), cleanup = `${selection}:${rentalId}`;
  const serverSelection = `${rootSha256}:server:4:8:48`, serverCleanup = `${serverSelection}:${rentalId}`;
  const launcher = path.join(dir, 'gpu-pv-test.ps1'), lab = path.join(dir, 'gpu-pv-smoke.ps1');
  t.after(() => {
    for (const file of [dll, source, copy, metadata, launcher, lab]) fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  for (const file of [launcher, lab]) fs.copyFileSync(path.join(scripts, path.basename(file)), file);
  fs.writeFileSync(source, bytes, { flag: 'wx' });
  fs.writeFileSync(metadata, JSON.stringify({ candidateId, probeSha256, rootSha256 }), { flag: 'wx' });
  execFileSync(csc, ['/nologo', '/warnaserror', '/target:library', `/out:${dll}`, path.join(scripts, 'gpu-pv-bridge.cs')],
    { windowsHide: true, timeout: 30000 });
  const guard = createGuard({ installDir: dir, dataDir: dir, manifest: { files: hashTree(dir) } });
  const candidate = { id: candidateId, gpuPv: { probeSha256, rootSha256 } };
  const verify = (file, bytes) => guard.verify(file, bytes).ok;
  const { inputSha256 } = desktopPackage(dir, { candidate, verify });
  assert.throws(() => desktopPackage(dir, { candidate: { ...candidate, id: randomUUID() }, verify }), /does not match/);
  assert.throws(() => desktopPackage(dir, { candidate, verify: f => f !== dll }), /does not match/);
  const env = { ...process.env, FC_PV_FIXTURE: dir, FC_PV_INPUT: inputSha256, FC_PV_ID: candidateId, FC_PV_HASH: probeSha256 };
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'];
  const setup = String.raw`
    $ErrorActionPreference = 'Stop'
    $dir = $env:FC_PV_FIXTURE
    $CandidateId = $env:FC_PV_ID
    $ProbeSha256 = $env:FC_PV_HASH
    $RootSha256 = 'b' * 64
    $dll = Join-Path $dir 'gpu-pv-bridge.dll'
  `;
  await t.test('launcher keeps the rental ID out of the guest and binds it to Windows cleanup', () => {
    const checks = [undefined, choice, { ...choice, desktop: 'xfce' }, server].map(request => {
      const inputs = { candidateId, inputSha256, ...(request ? images : candidate.gpuPv) };
      const args = desktopArgs(inputs, request, rentalId);
      const guest = !request ? rootSha256 : request.desktop === 'gnome' ? selection : `${rootSha256}:${request.desktop}:4:8:48`;
      const receipt = desktopReceipt(inputs, request, rentalId).trimEnd();
      return `
        $guest, $cleanup = & $options ${args.join(' ')}
        if ($guest -cne '${guest}' -or "FCPV6-CLEAN:$($ProbeSha256):$cleanup" -cne '${receipt}') {
          throw "Unexpected guest selection or cleanup receipt for ${request?.desktop ?? 'legacy'}: $guest / $cleanup"
        }`;
    });
    execFileSync(ps, [...args, setup + String.raw`
      # Run only the launcher's parameter binding and selection, before any file or process operations.
      $script = [IO.File]::ReadAllText((Join-Path $dir 'gpu-pv-test.ps1'))
      $options = [scriptblock]::Create($script.Substring(0, $script.IndexOf('$lab = Join-Path')) + '$approvedRoot; $cleanupRoot')
      ${checks.join('\n')}
    `], { env, windowsHide: true, timeout: 15000 });
  });
  await t.test('only a private desktop can keep polling after an interrupted socket connect', () => {
    execFileSync(ps, [...args, setup + String.raw`
      Add-Type -LiteralPath $dll
      $waiting = [FastCompute.PvLab.Guest].GetMethod('WaitingForGuest', [Reflection.BindingFlags]'NonPublic,Static')
      foreach ($desktop in $false, $true) {
        foreach ($code in 10004, 10013, 10054, 10060, 10061, 995) {
          $socketError = [Net.Sockets.SocketException]::new($code).SocketErrorCode
          $retry = $waiting.Invoke($null, @($socketError, $desktop))
          if ($retry -ne ($code -in 10060,10061 -or ($desktop -and $code -eq 10004))) {
            throw "Unexpected retry for $socketError (desktop=$desktop)"
          }
        }
      }
    `], { env, windowsHide: true, timeout: 15000 });
  });
  await t.test('PowerShell and the compiled relay enforce exit, signal, error ID and health bounds', () => {
    execFileSync(ps, [...args, setup + String.raw`
      Add-Type -LiteralPath $dll
      $launcher = Join-Path $env:FC_PV_FIXTURE 'gpu-pv-test.ps1'
      $ast = [scriptblock]::Create([IO.File]::ReadAllText($launcher)).Ast
      foreach ($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
          $n.Name -in 'Get-DesktopErrorSuffix','Get-DesktopFailureReport','Write-DesktopFailureReport'}, $true)) {
        . ([scriptblock]::Create($fn.Extent.Text))
      }
      $valid = [FastCompute.PvLab.Launcher].GetMethod('IsFailure', [Reflection.BindingFlags]'NonPublic,Static')
      $receipt = 'FCPV6-CLEAN:${probeSha256}:${serverCleanup}'
      $end = [Environment]::NewLine
      foreach ($kind in 'exit','signal') {
        $max = if ($kind -eq 'exit') { 255 } else { 64 }
        foreach ($n in @(0..256) + @('01','00','-1','1.0','1 ','9999')) {
          $stage = "guest-$kind-$n"
          $allowed = $n -is [int] -and $n -in (1..$max)
          $line = "FCPV6-FAILED:$stage"
          if (((Get-DesktopFailureReport "GPU-PV desktop failed: $stage.") -ceq $line) -ne $allowed -or
              ((Get-DesktopFailureReport 'cleanup error' $stage) -ceq $line) -ne $allowed -or
              $valid.Invoke($null, @(($line + $end + $receipt + $end), $receipt)) -ne $allowed) { throw "Wrong status: $stage" }
        }
      }
      $cause = 'FCPV6-FAILED:guest-exit-255' + $end
      $diag = @{Stage='vm-start-failed'; FailureErrorId=('--- Busy::  /' + $end + 'Arc-2_3,Microsoft.HyperV ---')
                HeldStep='vm-remove-failed'; HeldErrorId=(' -' + ('a' * 121) + ' ')}
      $log = [IO.StringWriter]::new()
      Write-DesktopFailureReport $log 'Other failure' $diag $receipt
      $record = 'FCPV6-FAILED:vm-start-failed:Busy-Arc-2_3,Microsoft.HyperV' + $end + 'FCPV6-HELD:vm-remove-failed:' + ('a' * 120) + $end
      if ($log.ToString() -cne $record -or !$valid.Invoke($null, @($record,$receipt))) { throw 'Incorrect Windows error ID formatting' }
      $diag.FailureErrorId = $diag.HeldErrorId = ' /--:: '
      $log = [IO.StringWriter]::new()
      Write-DesktopFailureReport $log 'Other failure' $diag $receipt
      if ($log.ToString() -cne ('FCPV6-FAILED:vm-start-failed' + $end + 'FCPV6-HELD:vm-remove-failed' + $end)) { throw 'Empty ID suffix' }
      foreach ($stage in 'guest-exit-255','guest-signal-64','probe-failed','gnome-input-failed') {
        $line = "FCPV6-FAILED:$stage"
        if ((Get-DesktopFailureReport 'Other failure' $stage 'IgnoredId') -cne $line -or
            $valid.Invoke($null, @(($line + ':BadId' + $end + $receipt + $end),$receipt))) { throw 'Guest accepted a Windows ID' }
      }
      foreach ($bad in '',('a' * 121),'a/b','two words','x:y',('x' + [char]0x212a)) {
        if ($valid.Invoke($null, @(('FCPV6-FAILED:vm-start-failed:' + $bad + $end + $receipt + $end),$receipt)) -or
            $valid.Invoke($null, @(($cause + 'FCPV6-HELD:stop-failed:' + $bad + $end),$receipt))) { throw 'Invalid ID accepted' }
      }
      foreach ($held in '${heldSteps.join("','")}') {
        $record = $cause + "FCPV6-HELD:$held" + $end
        if (!$valid.Invoke($null, @($record,$receipt))) { throw "Lost held step: $held" }
      }
      foreach ($fields in '1:x:x:x:x:x','999999:100:262144:999999:ok:io','3:0:0:0:lost:changed') {
        $record = $cause + "FCPV6-HEALTH:$fields" + $end + $receipt + $end
        if (!$valid.Invoke($null, @($record,$receipt))) { throw "Rejected health: $fields" }
      }
      foreach ($fields in '0:x:x:x:x:x','1:101:x:x:x:x','1:0:262145:x:x:x','1:x:1:1000000:x:x','1:01:0:0:ok:ok','1:x:x:x:ok:lost') {
        $record = $cause + "FCPV6-HEALTH:$fields" + $end + $receipt + $end
        if ($valid.Invoke($null, @($record,$receipt))) { throw "Accepted health: $fields" }
      }
    `], { env, windowsHide: true, timeout: 15000 });
  });

  for (const dual of [false, true]) await t.test(`rechecks ${dual ? 'dual' : 'legacy'} image approval and package digest before loading the DLL`, () => {
    if (dual) {
      fs.writeFileSync(metadata, JSON.stringify({ candidateId, ...images }));
      const updated = createGuard({ installDir: dir, dataDir: dir, manifest: { files: hashTree(dir) } });
      env.FC_PV_INPUT = desktopPackage(dir, {
        candidate: { ...candidate, gpuPv: images }, verify: (file, bytes) => updated.verify(file, bytes).ok,
      }).inputSha256;
    }
    execFileSync(ps, [...args, setup + String.raw`
      $scriptPath = Join-Path $dir 'gpu-pv-test.ps1'
      $lab = Join-Path $dir 'gpu-pv-smoke.ps1'
      $ast = [scriptblock]::Create([IO.File]::ReadAllText($scriptPath)).Ast
      $fn = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Lock-DesktopInputs'}, $true)
      . ([scriptblock]::Create($fn.Extent.Text.Replace('$PSCommandPath','$scriptPath').Replace('$PSScriptRoot','$env:FC_PV_FIXTURE')))
      function Check-Package {
        $handles = [Collections.Generic.List[IDisposable]]::new()
        try { Lock-DesktopInputs $handles } finally { foreach ($file in $handles) { $file.Dispose() } }
      }
      $launcher = $true
      $Desktop = '${dual ? 'xfce' : ''}'
      $InputSha256 = $env:FC_PV_INPUT
      if ((Check-Package) -cne $InputSha256) { throw 'Different launcher package' }
      $launcher = $false
      if ((Check-Package) -cne $InputSha256) { throw 'Different worker package' }
      $InputSha256 = '0' * 64
      try { Check-Package; throw 'Accepted changed package' } catch { if ($_ -notmatch 'changed during approval') { throw } }
      $launcher = $true
      $InputSha256 = $env:FC_PV_INPUT
      $RootSha256 = 'c' * 64
      try { Check-Package; throw 'Accepted alternate image' } catch { if ($_ -notmatch 'does not approve') { throw } }
      if ($Desktop) {
        $Desktop = 'server'
        try { Check-Package; throw 'Server accepted GNOME' } catch { if ($_ -notmatch 'does not approve') { throw } }
        $RootSha256 = 'b' * 64
        if ((Check-Package) -cne $InputSha256) { throw 'Wrong Server package' }
        $Desktop = 'gnome'
        $RootSha256 = 'c' * 64
        if ((Check-Package) -cne $InputSha256) { throw 'Wrong GNOME package' }
        $RootSha256 = 'b' * 64
        try { Check-Package; throw 'GNOME accepted XFCE' } catch { if ($_ -notmatch 'does not approve') { throw } }
        $Desktop = ''
        try { Check-Package; throw 'Accepted legacy mode' } catch { if ($_ -notmatch 'Invalid desktop candidate') { throw } }
      }
      exit 0
    `], { env, windowsHide: true, timeout: 15000 });
  });

  const challenges = new Set();
  for (const selected of [selection, serverSelection]) await t.test(`checks ${selected.split(':')[1]} disk, key, fresh health challenge and control-pipe cut`, () => {
    if (challenges.size) fs.unlinkSync(copy);
    execFileSync(ps, [...args, setup + String.raw`
      Add-Type -LiteralPath $dll
      $run = [guid]::NewGuid()
      $pipe = [IO.Pipes.NamedPipeServerStream]::new("FastCompute-PV-data-$run",'InOut',1,'Byte','Asynchronous',32768,32768)
      $report = [IO.Pipes.NamedPipeServerStream]::new("FastCompute-PV-report-$run",'InOut',1,'Byte','Asynchronous',32768,32768)
      $template = Join-Path $dir 'template.bin'
      $copy = Join-Path $dir 'copy.bin'
      try {
        $dataReady = $pipe.WaitForConnectionAsync()
        $reportReady = $report.WaitForConnectionAsync()
        $guest = [FastCompute.PvLab.Guest]::new($run, $PID, $true, '${selected}')
        if (!$dataReady.Wait(3000) -or !$reportReady.Wait(3000)) { throw 'No connection' }
        $approval = $guest.GetType().GetMethod('ReadApproval', [Reflection.BindingFlags]'NonPublic,Instance')
        foreach ($reply in 'Y','yes','N','','Y extra','yes please') {
          $inputLine = [IO.StringReader]::new($reply)
          if ($approval.Invoke($guest,@($inputLine)) -ne ($reply -in 'Y','yes')) { throw 'Wrong approval decision' }
        }
        try { $guest.CopyDesktopDisk($template,$copy,18GB,'${selected.split(':')[0]}'); throw 'Ignored disk length' }
        catch { if ($_ -notmatch '${selected === selection ? 'template changed' : 'Unexpected GPU-PV desktop disk'}') { throw } }
        try { $guest.CopyDesktopDisk($template,$copy,2MB,$RootSha256); throw 'Accepted wrong hash' }
        catch { if ($_ -notmatch 'hash mismatch' -or [IO.File]::Exists($copy)) { throw } }
        $guest.CopyDesktopDisk($template,$copy,2MB,$ProbeSha256)
        $request = [byte[]]::new(10)
        $read = $pipe.ReadAsync($request,0,10)
        $write = $pipe.WriteAsync([byte[]](1..32),0,32)
        $guest.Prepare($copy,1MB,('a' * 32),$ProbeSha256)
        if (!$write.Wait(1000) -or !$read.Wait(1000) -or $read.Result -ne 10 -or
            [Text.Encoding]::ASCII.GetString($request) -cne ('FCPV6-KEY' + [char]10)) {
          throw 'Wrong key request'
        }
        $armed = [IO.File]::ReadAllBytes($copy)
        $sector = [Text.Encoding]::ASCII.GetString($armed,1MB + 1024,512)
        if ($sector -cnotmatch '\AFCPV6-HEALTH:([a-f0-9]{32}):armed\x00+\z' -or
            $Matches[1] -ceq ('a' * 32) -or $null -ne $guest.ReadHealth()) { throw 'Bad health challenge' }
        $prefix = 'FCPV6-HEALTH:' + $Matches[1] + ':'
        function Sample([string]$text, [int]$length = 512) {
          $bytes = [byte[]]::new(512)
          [Text.Encoding]::ASCII.GetBytes($text).CopyTo($bytes,0)
          $file = [IO.File]::Open($copy,'Open','Write','None')
          try {
            $file.Position = 1MB + 1024
            $file.Write($bytes,0,$length)
            $file.SetLength($file.Position)
          } finally { $file.Dispose() }
          $guest.ReadHealth()
        }
        $fields = '19:76:138:1:lost:changed'
        if ((Sample ($prefix + $fields)) -cne ('FCPV6-HEALTH:' + $fields)) { throw 'Missing health aggregate' }
        foreach ($bad in ('FCPV6-HEALTH:' + ('a' * 32) + ':' + $fields), ($prefix + 'armed'),
                         ($prefix + $fields + [char]0 + 'x'), ($prefix + $fields + ':extra'), ($prefix + '1:101:x:x:x:x')) {
          if ($null -ne (Sample $bad)) { throw 'Accepted stale or malformed health' }
        }
        if ($null -ne (Sample ($prefix + $fields) 511)) { throw 'Accepted short sector' }
        [IO.File]::WriteAllBytes($copy,$armed)
        $report.WriteByte(1)
        for ($i=0; $i -lt 100; $i++) {
          try { $guest.CheckStarting() } catch { if ($_ -notmatch 'during startup') { throw }; break }
          [Threading.Thread]::Sleep(10)
        }
        if ($i -eq 100) { throw 'Missed startup disconnect' }
      } finally {
        if ($guest) { $guest.Dispose() }
        $pipe.Dispose()
        $report.Dispose()
      }
      exit 0
    `], { env, windowsHide: true, timeout: 15000 });
    assert.deepEqual(fs.readFileSync(source), bytes);
    const disk = fs.readFileSync(copy);
    assert.deepEqual(disk.subarray(0, (1 << 20) + 512), bytes.subarray(0, (1 << 20) + 512));
    assert.ok(disk.readInt32LE((1 << 20) + 512) >= 65536);
    assert.deepEqual(disk.subarray((1 << 20) + 516, (1 << 20) + 548), Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)));
    const approved = Buffer.alloc(476);
    approved.write(selected);
    assert.deepEqual(disk.subarray((1 << 20) + 548, (1 << 20) + 1024), approved);
    const sector = disk.subarray((1 << 20) + 1024, (1 << 20) + 1536);
    const challenge = /^FCPV6-HEALTH:([a-f0-9]{32}):armed\0+$/.exec(sector.toString('latin1'))?.[1];
    assert.ok(challenge && !challenges.has(challenge));
    challenges.add(challenge);
  });

  // Run the real worker catch/finally and Guest pipes, but substitute the lab
  // before it can access a host, ask for consent, or create any resources.
  const beforeKey = String.raw`
    $ErrorActionPreference = 'Stop'
    Add-Type -LiteralPath (Join-Path $env:FC_PV_FIXTURE 'gpu-pv-bridge.dll')
    $scriptPath = Join-Path $env:FC_PV_FIXTURE 'gpu-pv-test.ps1'
    $ast = [scriptblock]::Create([IO.File]::ReadAllText($scriptPath)).Ast
    foreach ($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $n.Name -in 'Invoke-PvTest','Get-DesktopErrorSuffix','Get-DesktopFailureReport','Write-DesktopFailureReport'}, $true)) {
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    function Start-Process { throw 'Unexpected process launch' }
    function Invoke-FixtureLab($Viewer, $Diagnostic) {
      if ($env:FC_PV_EARLY -ne 'late') { $Viewer.DesktopStep('CHECK') }
      if ($env:FC_PV_EARLY -in 'cancel','cut','pending','clean','late') {
        if ($env:FC_PV_EARLY -ne 'late') { $Viewer.DesktopStep('CONFIRM') }
        if ($env:FC_PV_EARLY -in 'pending','clean','late') {
          # The parent keeps stdin open with no answer. No real prompt is shown.
          $approval = $Viewer.GetType().GetMethod('ReadApproval', [Reflection.BindingFlags]'NonPublic,Instance')
          if ($approval.Invoke($Viewer,@([Console]::In)) -or !$Viewer.ApprovalCancelled) { throw 'Stop did not cancel approval' }
          if ($approval.Invoke($Viewer,@([IO.StringReader]::new('Y')))) { throw 'Approval after Stop' }
          if ($env:FC_PV_EARLY -eq 'clean') { return 'FCPV6-CLEAN:' + $env:FC_PV_HASH + ':' + $env:FC_PV_REPLY }
        }
        if ($env:FC_PV_EARLY -ne 'cut') {
          throw [OperationCanceledException]::new('Test cancelled. No VM was created.')
        }
        # Stop in the app cuts the data pipe while the confirmation is open.
        for ($i = 0; $i -lt 300; $i++) {
          try { $Viewer.CheckStarting() } catch {
            if ($_ -notmatch 'disconnected or timed out') { throw }
            $Diagnostic.Stage = 'probe-prepare-failed'
            $Diagnostic.Receipt = 'FCPV6-CLEAN:' + $env:FC_PV_HASH + ':' + $env:FC_PV_REPLY
            $Viewer.DesktopStep('DISKS')
          }
          [Threading.Thread]::Sleep(10)
        }
        throw 'No stop signal from the app'
      }
      $Diagnostic.Stage = 'gpu-check-failed'
      $Diagnostic.FailureErrorId = '  Busy :: / Arc_0,Microsoft.HyperV  '
      $Diagnostic.Receipt = 'FCPV6-CLEAN:' + $env:FC_PV_HASH + ':' + $env:FC_PV_REPLY
      throw 'Private host diagnostic'
    }
    $launcher = $false
    $screen = $AppDesktop = $true
    $lab = 'Invoke-FixtureLab'
    $RunId = [guid]$env:FC_PV_RUN
    $ViewerParent = [int]$env:FC_PV_PARENT
    $CandidateId = $env:FC_PV_ID
    $ProbeSha256 = $env:FC_PV_HASH
    $RootSha256 = '${rootSha256}'
    $approvedRoot = '${serverSelection}'
    $cleanupRoot = $env:FC_PV_APPROVED
    $Desktop = 'server'
    $Cores = 4
    $RamGb = 8
    $StorageGb = 48
    $RentalId = '${rentalId}'
    Invoke-PvTest
  `;
  const peer = String.raw`
    $ErrorActionPreference = 'Stop'
    $data = [IO.Pipes.NamedPipeClientStream]::new('.', "FastCompute-PV-data-$env:FC_PV_RUN", 'InOut')
    $report = [IO.Pipes.NamedPipeClientStream]::new('.', "FastCompute-PV-report-$env:FC_PV_RUN", 'InOut')
    try {
      $data.Connect(3000)
      $report.Connect(3000)
      $request = [Text.Encoding]::ASCII.GetBytes('FCPV6-KEY' + [char]10)
      $data.Write($request,0,$request.Length)
      foreach ($n in 1..32) { if ($data.ReadByte() -ne $n) { throw 'Wrong key' } }
      $writer = [IO.StreamWriter]::new($report)
      $receipt = 'FCPV6-CLEAN:' + $env:FC_PV_HASH + ':' + $env:FC_PV_REPLY
      if ($env:FC_PV_STAGE -or $env:FC_PV_FAILURE) {
        if ($env:FC_PV_STAGE) {
          $launcher = Join-Path $env:FC_PV_FIXTURE 'gpu-pv-test.ps1'
          $ast = [scriptblock]::Create([IO.File]::ReadAllText($launcher)).Ast
          foreach ($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
              $n.Name -in 'Get-DesktopErrorSuffix','Get-DesktopFailureReport','Write-DesktopFailureReport'}, $true)) {
            . ([scriptblock]::Create($fn.Extent.Text))
          }
          $message = if ($env:FC_PV_STAGE -eq 'connect-timeout') { 'GPU-PV guest socket did not become ready.' }
                     else { "GPU-PV desktop failed: $env:FC_PV_STAGE." }
          $line = Get-DesktopFailureReport $message
          if ((Get-DesktopFailureReport 'Later teardown error' $env:FC_PV_STAGE) -cne $line) { throw 'Lost the original diagnostic' }
          $diagnostic = @{Stage=$env:FC_PV_STAGE; Health=$env:FC_PV_HEALTH; HeldStep=$env:FC_PV_HELD}
          if ($diagnostic.HeldStep) {
            $diagnostic.FailureErrorId = 'Never append this to a guest failure'
            $diagnostic.HeldErrorId = 'VM locked,Microsoft.HyperV.PowerShell.Commands.RemoveVM'
          }
          if (!$diagnostic.HeldStep) { $diagnostic.Receipt = $receipt }
          Write-DesktopFailureReport $writer 'Later teardown error' $diagnostic $receipt
        } else { $writer.WriteLine($env:FC_PV_FAILURE) }
        $writer.Flush()
        exit 1
      }
      $ready = [Text.Encoding]::ASCII.GetBytes('FCPV6' + [char]10 + $env:FC_PV_PROOF) + [byte[]](255,0,10,13)
      $data.Write($ready,0,$ready.Length)
      foreach ($n in 42,0,0,0,0,255) { if ($data.ReadByte() -ne $n) { throw 'Renewal or length leaked into the screen data' } }
      $data.WriteByte(7)
      if ($report.ReadByte() -ne 1) { throw 'No rental cut' }
      $writer.WriteLine($receipt)
      if ($env:FC_PV_DOUBLE) { $writer.WriteLine($receipt) }
      $writer.Flush()
    } finally { $data.Dispose(); $report.Dispose() }
  `;
  const stages = ['no-arc', 'probe-failed', 'mount-failed', 'guest-failed', 'arc-failed', 'display-failed', 'glx-failed', 'xfce-failed', 'gnome-failed', 'terminal-failed', 'link-failed', 'connect-timeout'];
  const serverProof = 'FCPV6:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5'
    + `:egl-arc:server-pty:storage-48:cores-4:ram-8:root-${rootSha256}:until-stop\n`;
  for (const [label, { duplicate, stage = '', failure = '', approved = rootSha256, reply = approved, held = '', sample = '', early = '' }] of [
    ['waits for a Windows refusal after Stop at UAC', { approved: serverCleanup, early: 'denied' }],
    ['cancels a peer approved only after Stop at UAC', { approved: serverCleanup, early: 'late' }],
    ['passes the actual pre-key failure and clean receipt', { approved: serverCleanup, early: 'fail' }],
    ['keeps the pre-key cancellation reply distinct', { approved: serverCleanup, early: 'cancel' }],
    ['ends an unanswered confirmation on Stop and refuses a late Y', { approved: serverCleanup, early: 'pending' }],
    ['passes only the bound receipt after Stop before the key', { approved: serverCleanup, early: 'clean' }],
    ['keeps the verified cleanup when Stop interrupts Windows confirmation', { approved: serverCleanup, early: 'cut' }],
    ['forwards one final cleanup receipt', {}],
    ['forwards the exact approved GNOME resources and rental', { approved: cleanup }],
    ['passes the Server proof and raw terminal bytes without an RFB greeting', { approved: serverCleanup }],
    ['rejects the old receipt for a selected desktop', { approved: cleanup, reply: gnomeRootSha256 }],
    ['rejects a different disk budget', { approved: cleanup, reply: cleanup.replace(':48:', ':47:') }],
    ['rejects the same resources for a different rental folder', { approved: cleanup, reply: `${selection}:${randomUUID()}` }],
    ['rejects duplicate cleanup receipts', { duplicate: true }],
    ...stages.map(stage => [`relays the PowerShell ${stage} report`, { stage, approved: cleanup }]),
    ['separates the guest exit from a clean shutdown', { stage: 'guest-exit-255', approved: serverCleanup, sample: health }],
    ['retains the signal and health when VM deletion fails', { stage: 'guest-signal-64', approved: serverCleanup, held: 'vm-remove-failed', sample: health }],
    ['withholds a failed run receipt for another rental', { failure: `${failed}FCPV6-CLEAN:${probeSha256}:${serverSelection}:${randomUUID()}`, approved: serverCleanup }],
    ['withholds a missing cleanup result', { failure: failed.trimEnd() }],
    ['withholds a duplicated cleanup result', { failure: `${failed}FCPV6-HELD:stop-failed\r\nFCPV6-HELD:stop-failed` }],
    ['withholds health after a cleanup result', { failure: `${failed}FCPV6-HELD:stop-failed\r\n${health.trimEnd()}` }],
    ['withholds raw DXG fields', { failure: 'FCPV6-FAILED:probe-failed:no-arc' }],
    ['withholds extra worker output', { failure: 'FCPV6-FAILED:link-failed\r\nextra' }],
    ['withholds unknown failure codes', { failure: 'FCPV6-FAILED:viewer-failed' }],
  ]) {
    await t.test(`PID-bound binary relay ${label}`, async t => {
      const proof = approved === serverCleanup ? serverProof : '';
      const child = spawn(ps, [...args, setup + String.raw`
        Add-Type -LiteralPath $dll
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 77 }
        $run = [guid]::NewGuid()
        $env:FC_PV_RUN = "$run"
        $env:FC_PV_PARENT = "$PID"
        function Start-TestPeer {
          if ($env:FC_PV_EARLY -in 'denied','late') {
            # Simulate an outstanding UAC decision until the actual worker has closed stdin.
            if ([Console]::OpenStandardInput().ReadByte() -ne -1) { throw 'Unexpected key before approval' }
            if ($env:FC_PV_EARLY -eq 'denied') { throw [ComponentModel.Win32Exception]::new(1223) }
          }
          $info = [Diagnostics.ProcessStartInfo]::new("$PSHOME\powershell.exe", '-NoLogo -NoProfile -NonInteractive -Command "& ([scriptblock]::Create($env:FC_PV_PEER))"')
          $info.UseShellExecute = $false
          $info.RedirectStandardInput = $true
          [Diagnostics.Process]::Start($info)
        }
        # Exercise the actual launcher but replace both elevation calls before compiling the function.
        function Start-Process { throw 'Unexpected process launch' }
        $scriptPath = Join-Path $dir 'gpu-pv-test.ps1'
        $ast = [scriptblock]::Create([IO.File]::ReadAllText($scriptPath)).Ast
        $fn = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PvTest'}, $true)
        . ([scriptblock]::Create($fn.Extent.Text.Replace('Start-Process','Start-TestPeer')))
        $launcher = $screen = $AppDesktop = $true
        $lab = Join-Path $dir 'gpu-pv-smoke.ps1'
        $RunId = $run
        $cleanupRoot = $env:FC_PV_APPROVED
        Invoke-PvTest
      `], { env: { ...env, FC_PV_PEER: early ? beforeKey : peer, FC_PV_EARLY: early, FC_PV_DOUBLE: duplicate ? '1' : '', FC_PV_STAGE: stage, FC_PV_FAILURE: failure,
        FC_PV_APPROVED: approved, FC_PV_REPLY: reply, FC_PV_HELD: held, FC_PV_HEALTH: sample.trimEnd(), FC_PV_PROOF: proof },
        windowsHide: true, timeout: 30000 });
      const closed = once(child, 'close');
      const request = 'FCPV6-KEY\n', ready = `FCPV6\n${proof}`;
      let output = Buffer.alloc(0), report = '';
      child.stderr.on('data', data => { report += data; });
      if (early) {
        const worker = new DesktopWorker(child, images, server, rentalId);
        const lease = new AbortController();
        const pending = worker.connect(Buffer.alloc(32, 1), lease.signal, step => {
          if (['cut', 'pending', 'clean'].includes(early) && step === 'confirm') lease.abort();
        });
        if (early === 'late' || early === 'denied') lease.abort();
        await assert.rejects(pending, /closed before guest startup|lease ended before guest startup/);
        const [code] = await closed;
        if (code === 77) return t.skip('The normal-user launcher refuses elevated processes.');
        assert.ok(!worker.keySent);
        if (['cancel', 'pending', 'denied', 'late'].includes(early)) {
          assert.equal(code, 1223, report);
          assert.equal(report, early === 'denied' ? 'Windows permission cancelled. No test ran.\r\n' : 'Test cancelled. No VM was created.\r\n');
          await assert.rejects(worker.finish(), { declined: true });
        } else if (early === 'clean') {
          assert.equal(code, 0, report);
          assert.equal(report, desktopReceipt(images, server, rentalId));
          assert.equal(await worker.finish(), report);
        } else {
          const receipt = desktopReceipt(images, server, rentalId);
          const failureStage = early === 'cut' ? 'probe-prepare-failed' : 'gpu-check-failed';
          const failureErrorId = early === 'cut' ? undefined : 'Busy-Arc_0,Microsoft.HyperV';
          assert.equal(code, 1, report);
          assert.equal(report, `FCPV6-FAILED:${failureStage}${failureErrorId ? ':' + failureErrorId : ''}\r\n${receipt}`);
          await assert.rejects(worker.finish(), error => {
            assert.equal(error.failureStage, failureStage);
            assert.equal(error.failureErrorId, failureErrorId);
            assert.equal(error.receipt, receipt);
            return true;
          });
        }
        return;
      }
      child.stdout.on('data', data => {
        const previous = output.length;
        output = Buffer.concat([output, data]);
        if (previous < request.length && output.length >= request.length) {
          child.stdin.write(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)));
        }
        const handshake = request.length + ready.length + 4;
        if (previous < handshake && output.length >= handshake) {
          child.stdin.write(Buffer.alloc(4)); // lease renewal
          child.stdin.write(Buffer.from([6, 0, 0, 0, 42, 0, 0, 0, 0, 255]));
        }
        if (output.length > handshake) child.stdin.end();
      });
      const [code] = await closed;
      if (code === 77) return t.skip('The normal-user launcher refuses elevated processes.');
      if (stage || failure) {
        assert.equal(code, 1);
        assert.equal(output.toString(), request);
        const outcome = held ? `FCPV6-HELD:${held}:VM-locked,Microsoft.HyperV.PowerShell.Commands.RemoveVM`
          : `FCPV6-CLEAN:${probeSha256}:${approved}`;
        assert.equal(report, stage ? `FCPV6-FAILED:${stage}\r\n${sample}${outcome}\r\n` : 'Desktop failed. Shutdown and cleanup are unverified.\r\n');
        return;
      }
      assert.deepEqual(output, Buffer.concat([Buffer.from(request + ready), Buffer.from([255, 0, 10, 13, 7])]), report);
      if (duplicate || reply !== approved) {
        assert.notEqual(code, 0);
        assert.match(report, /Missing matching desktop shutdown/);
        assert.doesNotMatch(report, /^FCPV6-CLEAN:/m);
      } else {
        assert.equal(code, 0, report);
        const request = approved === cleanup ? choice : approved === serverCleanup ? server : undefined;
        assert.equal(report, request ? desktopReceipt(images, request, rentalId) : `FCPV6-CLEAN:${probeSha256}:${rootSha256}\r\n`);
      }
    });
  }
});
