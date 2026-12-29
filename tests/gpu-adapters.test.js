'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');
const { listAdapters, activeLuid, checkGpuPv, gpuPvSetup } = require('../app/main/gpu-adapters');

function card(bus, fields = {}) {
  return {
    name: 'Same model', vendorId: 0x8086, deviceId: 0x7d55, subSysId: 0x871414,
    flags: 0, type: 1, bus, device: 2, fn: 0, luidHigh: 0, luidLow: 100 + bus, ...fields,
  };
}

function windows(t, ...responses) {
  return t.mock.method(childProcess, 'execFile', (exe, args, options, done) => {
    assert.match(exe, /powershell\.exe$/i);
    assert.ok(options.timeout > 0 && options.maxBuffer > 0);
    assert.ok(!options.shell && !args.includes('-ExecutionPolicy'));
    assert.ok(responses.length, 'unexpected Windows query');
    const response = responses.shift();
    if (response instanceof Error) done(response, '', '');
    else done(null, JSON.stringify(response), '');
  });
}

test('identical cards keep distinct hardware keys when names, LUIDs and DXGI order change', async (t) => {
  windows(t, [card(1), card(2, { luidHigh: -2147483648, luidLow: 0xffffffff })],
    [card(2), card(1, { name: 'Updated name', luidLow: 900 })], [card(1, { subSysId: 99 })]);
  const [a, b] = await listAdapters();
  assert.match(a.key, /^a[0-9a-f]{16}$/);
  assert.match(b.key, /^a[0-9a-f]{16}$/);
  assert.notEqual(a.key, b.key);
  assert.deepEqual(a, { key: a.key, name: 'Same model', vendorId: 0x8086, deviceId: 0x7d55, luid: '0,101' });
  assert.equal(b.luid, '-2147483648,4294967295');
  const afterReboot = await listAdapters();
  assert.deepEqual(afterReboot.map((d) => d.key), [b.key, a.key]);
  assert.equal(afterReboot[1].luid, '0,900');
  assert.notEqual((await listAdapters())[0].key, a.key, 'replacement hardware in the same slot');
});

test('requires render support, physical hardware and a complete PCI identity', async (t) => {
  const unsuitable = [
    { flags: 1 }, { flags: 2 }, { type: 2 }, { type: 5 }, { type: 0x41 }, { type: 0x81 },
    { type: 0x801 }, { type: 0x1001 }, { type: undefined }, { bus: -1 }, { device: 32 }, { fn: 8 },
    { subSysId: undefined }, { vendorId: 0xffff }, { vendorId: 0x1414, deviceId: 0x8c }, { deviceId: null }, { name: ' ' },
  ];
  windows(t, [...unsuitable.map((fields, i) => card(i + 1, fields)), card(0, { type: 0x32b })], []);
  assert.deepEqual((await listAdapters()).map((d) => d.luid), ['0,100']);
  assert.deepEqual(await listAdapters(), []);
});

test('drops all conflicting slots and LUIDs before applying the eight-card limit', async (t) => {
  const many = Array.from({ length: 12 }, (_, i) => card(i));
  windows(t, [...many, card(1, { luidLow: 201 }), card(2, { deviceId: 13, luidLow: 202 }), card(50, { luidLow: 103 })]);
  assert.deepEqual((await listAdapters()).map((d) => d.luid),
    ['0,100', '0,104', '0,105', '0,106', '0,107', '0,108', '0,109', '0,110']);
});

test('pin check uses only the exact PID and counts distinct LUIDs, not physical node instances', async (t) => {
  windows(t, [
    'pid_420_luid_0x00000000_0x00000002_phys_0',
    'pid_42_luid_0x80000000_0xFFFFFFFF_phys_0',
    'pid_42_luid_0x80000000_0xffffffff_phys_1',
  ]);
  assert.equal(await activeLuid(42), '-2147483648,4294967295');
});

test('an absent, ambiguous or malformed pin never selects a default GPU', async (t) => {
  const valid = 'pid_42_luid_0x00000000_0x0000000F_phys_0';
  windows(t, [], [valid, 'pid_42_luid_0x00000000_0x00000010_phys_0'],
    [valid, 'pid_42_luid_invalid_phys_0'], ['pid_42_luid_0x00000000_0x00000000_phys_0'],
    Object.assign(new Error('timeout'), { killed: true }));
  await assert.rejects(activeLuid(42), /No Windows GPU memory counter/);
  await assert.rejects(activeLuid(42), /more than one/);
  await assert.rejects(activeLuid(42), /Invalid GPU process memory counter/);
  await assert.rejects(activeLuid(42), /Invalid Windows GPU adapter LUID/);
  await assert.rejects(activeLuid(42), /timed out/);
});

test('invalid process IDs are refused before launching PowerShell', async (t) => {
  const calls = windows(t);
  for (const pid of [0, -1, 1.5, NaN, 2 ** 32, '42', '42; exit']) {
    await assert.rejects(activeLuid(pid), /Invalid GPU process ID/);
  }
  assert.equal(calls.mock.callCount(), 0);
});

const instance = 'PCI\\VEN_8086&DEV_7D55&SUBSYS_00000000\\3&1234&0&10';
const device = `\\\\?\\${instance.replaceAll('\\', '#')}#{064092b3-625e-43bf-9eb5-dc845897dd59}\\GPUPARAV`;
const pvReport = {
  displays: [{ name: 'Intel Arc', instance, active: true }, { name: 'Other Arc', instance: `${instance}1`, active: false }],
  interfaces: [`Interface: ${device.toUpperCase()}  `],
  status: 'checked', partitions: [device.toLowerCase()], hcsRunning: true, hcsQuery: 'checked',
};

test('GPU-PV matches the complete display instance and returns no hardware paths or rental capability', async (t) => {
  windows(t, [pvReport], [{ ...pvReport, partitions: [device.replace('0&10#', '0&101#')] }]);
  assert.deepEqual(await checkGpuPv(), {
    cards: [{ name: 'Intel Arc', listed: true, privateArc: true }], partitionQuery: 'checked', hcsRunning: true, hcsQuery: 'checked',
  });
  assert.deepEqual((await checkGpuPv()).cards, [{ name: 'Intel Arc', listed: false, privateArc: true }]);
});

test('private Arc identification requires one active display matching the pinned driver, not just a name', async t => {
  const arc = pvReport.displays[0];
  const other = instance.replace('7D55', '7D56');
  const cases = [
    { displays: [{ ...arc, active: false }] },
    { displays: [{ ...arc, active: undefined }] },
    { displays: [arc, { ...arc, instance: `${instance}1` }] },
    { displays: [{ ...arc, instance: other }], interfaces: [device.replace('7D55', '7D56')] },
  ];
  windows(t, ...cases.map(fields => [{ ...pvReport, ...fields, status: 'denied', partitions: [] }]));
  for (let i = 0; i < cases.length; i++) {
    assert.deepEqual((await checkGpuPv()).cards, [{ name: 'Intel Arc', listed: null, privateArc: false }]);
  }
});

test('GPU-PV keeps Windows permission failures distinct from a missing card or stopped service', async (t) => {
  windows(t, [{ ...pvReport, status: 'denied', hcsQuery: 'denied' }],
    [{ ...pvReport, status: 'unavailable', interfaces: [], hcsRunning: false, hcsQuery: 'unavailable' }],
    [{ ...pvReport, status: 'failed', hcsQuery: 'checked' }]);
  assert.deepEqual(await checkGpuPv(), {
    cards: [{ name: 'Intel Arc', listed: null, privateArc: true }], partitionQuery: 'denied', hcsRunning: true, hcsQuery: 'denied',
  });
  assert.deepEqual(await checkGpuPv(), { cards: [], partitionQuery: 'unavailable', hcsRunning: false, hcsQuery: 'unavailable' });
  assert.equal((await checkGpuPv()).cards[0].listed, null);
});

test('an invalid Windows GPU-PV response is not reported as a successful check', async (t) => {
  windows(t, [{ ...pvReport, hcsRunning: false }], [{ ...pvReport, interfaces: [null] }]);
  await assert.rejects(checkGpuPv(), /Invalid Windows GPU partition report/);
  await assert.rejects(checkGpuPv(), /Invalid Windows GPU partition report/);
});

test('the GPU-PV helper runs only the verified script, read-only unless explicitly enabled', async (t) => {
  const calls = windows(t, [{ status: 'needed' }], [{ status: 'cancelled' }], [{ status: 'failed', code: 5 }]);
  const original = globalThis.__fcGuard;
  t.after(() => { globalThis.__fcGuard = original; });
  globalThis.__fcGuard = { verify: () => false };
  await assert.rejects(gpuPvSetup(true), /Cannot verify/);
  await assert.rejects(gpuPvSetup('-Enable'), /Invalid GPU-PV/);
  assert.equal(calls.mock.callCount(), 0);
  let script;
  globalThis.__fcGuard = { verify(file, bytes) {
    assert.equal(path.basename(file), 'gpu-pv-setup.ps1');
    script = bytes.toString('utf8');
    return true;
  } };
  assert.deepEqual(await gpuPvSetup(), { status: 'needed' });
  const command = calls.mock.calls[0].arguments[1].at(-1);
  assert.ok(command.endsWith(`& {\n${script}\n}`));
  assert.deepEqual(await gpuPvSetup(true), { status: 'cancelled' });
  assert.equal(calls.mock.calls[1].arguments[1].at(-1), `${command} -Enable`);
  assert.deepEqual(await gpuPvSetup(true), { status: 'failed', code: 5 });
});

test('invalid setup replies cannot indicate that Windows is ready', async (t) => {
  windows(t, [], [{ status: 'ready' }], [{ status: 'installed' }, { status: 'needed' }], [{ status: 'failed' }]);
  for (let i = 0; i < 4; i++) await assert.rejects(gpuPvSetup(true), /Invalid Windows/);
});

test('Windows prerequisites, consent and DISM results use synthetic fixtures only', { skip: process.platform !== 'win32' }, () => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  childProcess.execFileSync(ps, ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'gpu-pv-setup.ps1')],
    { windowsHide: true, timeout: 15000 });
});

test('offline GPU-PV lab checks driver budgets and assignment without touching Hyper-V', { skip: process.platform !== 'win32' }, () => {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // This bounds the entire suite; the Start-Sleep mock checks individual shutdown waits.
  childProcess.execFileSync(ps, ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'gpu-pv-lab.ps1')],
    { windowsHide: true, timeout: 30000 });
});

function launcherFixture(command, input) {
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const fixture = String.raw`
    $ErrorActionPreference = 'Stop'
    $source = Get-Content -LiteralPath $env:FC_TEST_LAUNCHER -Raw -Encoding UTF8
    class LauncherFiles {
      static [bool]$Is64BitProcess = $true
      static [IO.MemoryStream]$Report
      static [bool] Exists([string]$path) { return $path -eq 'Invoke-FixtureLab' }
      static [IO.MemoryStream] Open([string]$path, [IO.FileMode]$mode, [IO.FileAccess]$access) {
        if ($mode -ne 'CreateNew' -or $access -ne 'Write') { throw 'Unexpected log operation' }
        [LauncherFiles]::Report = [IO.MemoryStream]::new()
        return [LauncherFiles]::Report
      }
      static [string] GetFolderPath([string]$name) {
        if ($name -ne 'LocalApplicationData') { throw 'Expected local app data' }
        return 'Q:\fixture'
      }
    }
    function Start-Process { throw 'Unexpected elevation request' }
    function Join-Path($Path, $ChildPath) {
      if ($ChildPath -eq 'gpu-pv-smoke.ps1') { return 'Invoke-FixtureLab' }
      [IO.Path]::Combine($Path, $ChildPath)
    }
    $source = $source.Replace('[IO.File]', '[LauncherFiles]').Replace('[Environment]', '[LauncherFiles]')
    $launch = [scriptblock]::Create($source.Replace('$PSCommandPath', '$env:FC_TEST_LAUNCHER'))
    ${command}`;
  const args = ['-NoProfile', ...(input ? [] : ['-NonInteractive']), '-Command', fixture];
  const result = childProcess.spawnSync(ps, args, {
    env: { ...process.env, FC_TEST_LAUNCHER: path.join(__dirname, '..', 'scripts', 'gpu-pv-test.ps1') },
    input, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

test('GPU-PV launcher distinguishes a cancelled Windows prompt from a launch failure', { skip: process.platform !== 'win32' }, () => {
  for (const [code, wrapped] of [[1223, false], [1223, true], [5, true]]) {
    const result = launcherFixture(`
      $failure = [ComponentModel.Win32Exception]::new(${code})
      ${wrapped ? '$failure = [InvalidOperationException]::new("Start-Process: $($failure.Message)")' : ''}
      function Start-Process { throw $failure }
      & $launch`);
    if (code === 1223) {
      assert.equal(result.status, 1223, result.stderr);
      assert.match(result.stderr, /Windows permission cancelled\. No test ran\./);
    } else {
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stderr, /permission cancelled/);
    }
  }
});

test('the lab launcher requires both distinct image hashes for a scripted game', { skip: process.platform !== 'win32' }, () => {
  for (const workload of ['probe', 'motion', 'game']) {
    const root = workload !== 'probe';
    const game = workload === 'game' ? ' -GameRender' : '';
    const result = launcherFixture(String.raw`
      $probe = 'a' * 64
      $root = 'b' * 64
      foreach ($bad in 'path.vhdx', ('a' * 64 + ' -Boot'), ('a' * 63 + 'z'), ($root + [char]10)) {
        foreach ($options in @{ProbeSha256=$bad}, @{ProbeSha256=$probe; RootSha256=$bad}) {
          try { & $launch @options; throw 'Accepted invalid digest' }
          catch [System.Management.Automation.ParameterBindingException] {}
        }
      }
      foreach ($options in @{RootSha256=$root}, @{ProbeSha256=$probe; RootSha256=$probe}) {
        try { & $launch @options; throw 'Accepted invalid pair' }
        catch { if ($_.Exception.Message -notmatch 'distinct -ProbeSha256') { throw } }
      }
      try { & $launch -ProbeSha256 $probe -GameRender; throw 'Accepted game without Ubuntu' }
      catch { if ($_.Exception.Message -notmatch 'needs both') { throw } }
      foreach ($extra in @{RootVhdx='other.vhdx'}, @{Percent=50}, @{Confirm=$false}) {
        try { & $launch -ProbeSha256 $probe -RootSha256 $root @extra; throw 'Accepted extra arguments' }
        catch [System.Management.Automation.ParameterBindingException] {}
      }
      function Start-Process($ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru) {
        $prefix = '-NoLogo -NoProfile -File "{0}" -RunId ' -f $env:FC_TEST_LAUNCHER
        if ($Verb -ne 'RunAs' -or !$Wait -or !$PassThru -or !$ArgumentList.StartsWith($prefix) -or
            $ArgumentList.Substring($prefix.Length) -cnotmatch '\A[0-9a-f-]{36} -ProbeSha256 a{64}${root ? ' -RootSha256 b{64}' : ''}${game}\z') {
          throw 'Unexpected elevation arguments'
        }
        throw [ComponentModel.Win32Exception]::new(1223)
      }
      & $launch -ProbeSha256 $probe${root ? ' -RootSha256 $root' : ''}${game}`);
    assert.equal(result.status, 1223, result.stderr);
    if (root) assert.match(result.stdout, /second prompt.*GPU-PV compute and graphics.*two disposable disk copies/);
    assert.equal(/scripted Circuit Run.*640x400.*local Temp/.test(result.stdout), !!game);
  }
});

test('the second GPU-PV prompt retains both hashes, requests no budget and propagates failure', { skip: process.platform !== 'win32' }, () => {
  const result = launcherFixture(String.raw`
    function Invoke-FixtureLab {
      [CmdletBinding(SupportsShouldProcess)]
      param([switch]$Boot, [switch]$ChannelProbe, [switch]$GameRender, $UbuntuVhdx, $ImageSha256, $RootSha256)
      if (!$Boot -or !$ChannelProbe -or !$GameRender -or $ImageSha256 -cne ('a' * 64) -or $RootSha256 -cne ('b' * 64) -or
          $UbuntuVhdx -cne "Q:\fixture\Temp\FastCompute-PV-$ImageSha256.vhdx" -or
          $PSBoundParameters.ContainsKey('Confirm') -or $PSBoundParameters.ContainsKey('WhatIf')) {
        throw 'Unexpected lab arguments or overridden consent'
      }
      throw 'Graphics failed: display-failed.'
    }
    try { & $launch -RunId ([guid]::NewGuid()) -ProbeSha256 ('a' * 64) -RootSha256 ('b' * 64) -GameRender }
    finally { [Console]::WriteLine([Text.Encoding]::UTF8.GetString([LauncherFiles]::Report.ToArray())) }`);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Test failed: Graphics failed: display-failed\./);
});

test('only the viewer trial asks for consent, not its setup commands', { skip: process.platform !== 'win32' }, () => {
  const worker = String.raw`
    class FixtureViewer {
      [IO.MemoryStream]$Report = [IO.MemoryStream]::new()
      FixtureViewer([guid]$run, [int]$parent) { [LauncherFiles]::Report = $this.Report }
      [void] Dispose() { $this.Report.Dispose() }
    }
    function Add-Type($Path) { if ([IO.Path]::GetFileName($Path) -ne 'gpu-pv-bridge.cs') { throw 'Unexpected type' } }
    $launch = [scriptblock]::Create($source.Replace('[FastCompute.PvLab.Guest]', '[FixtureViewer]'))
    function Invoke-FixtureLab {
      [CmdletBinding(SupportsShouldProcess, ConfirmImpact='High')]
      param([switch]$Boot, [switch]$ChannelProbe, $UbuntuVhdx, $ImageSha256, $RootSha256, $Viewer)
      if (!$Boot -or !$ChannelProbe -or !$Viewer) { throw 'Missing viewer' }
      Set-Alias -Scope Local -Name fcBefore -Value Get-Date
      if (!$PSCmdlet.ShouldProcess('fixture', 'Review the trial')) {
        throw [OperationCanceledException]::new('Test cancelled. No VM was created.')
      }
      Set-Alias -Scope Local -Name fcAfter -Value Get-Date
      Get-Alias -Name fcBefore,fcAfter -ErrorAction Stop | Out-Null
      'Fixture proceeded.'
    }
    $ConfirmPreference = 'None'
    try { & $launch -RunId ([guid]::NewGuid()) -ProbeSha256 ('a' * 64) -RootSha256 ('b' * 64) -RenterView -ViewerParent $PID }
    finally { [Console]::WriteLine([Text.Encoding]::UTF8.GetString([LauncherFiles]::Report.ToArray())) }`;
  // Feed only the in-memory fixture. A stray prompt before or after consent gets a refusal.
  const accepted = launcherFixture(worker, 'Y\r\nN\r\nN\r\n');
  assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  assert.match(accepted.stdout, /Fixture proceeded\./);
  const declined = launcherFixture(worker, 'N\r\nN\r\nN\r\n');
  assert.equal(declined.status, 1223, declined.stderr || declined.stdout);
  assert.match(declined.stdout, /Test cancelled\. No VM was created\./);
  assert.doesNotMatch(declined.stdout, /Fixture proceeded/);
});

for (const [file, title] of [
  ['gpu_pv_dxg_test.py', 'offline DXG probe verifies Arc device state and releases the context'],
  ['gpu_pv_gl_test.py', 'GPU-PV guest checks Arc compute, viewer keyboard, game and render readbacks'],
  ['gpu_pv_desktop_test.py', 'GPU-PV desktop checks the selected Ubuntu session before viewer handoff'],
  ['gpu_pv_gnome_test.py', 'GPU-PV GNOME checks Wayland graphics and input on the private monitor'],
  ['venus_smoke_test.py', 'guest GPU-PV probe checks Dozen compute and requires separate XCB motion evidence'],
]) {
  test(title, (t) => {
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const result = childProcess.spawnSync(py, ['-B', path.join(__dirname, file)],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (result.error?.code === 'ENOENT') return t.skip('Python not installed');
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.match(result.stderr, /\nOK\b/);
    if (result.stderr.includes('skipped=')) t.diagnostic(result.stderr);
  });
}
