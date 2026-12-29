'use strict';
// Setting up the Windows service for the graphics of Ubuntu PCs. Nothing here asks Windows for a Yes or installs anything:
// the programs are fakes, and the tests with the real PowerShell never start it as administrator.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { create, usable, adminScript, HELPER_VERSION } = require('../engine/vm/gpu-service');

const windows = process.platform === 'win32';
const INNO = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe');
const SID = 'S-1-5-21-1-2-3-1001';
const HELPER = ['resources', 'app', 'bin', 'fc-gpu-vm.exe'];
const RUNNING = { ok: true, installed: true, running: true, version: HELPER_VERSION };

/** A home folder of an installed app; the plain folder app.asar stands in for the real one with the tamper lock. */
function makeHome(t, { exe = 'the helper' } = {}) {
  const base = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'test');
  fs.mkdirSync(base, { recursive: true });
  const home = fs.mkdtempSync(path.join(base, "it's a gpu test "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const file = path.join(home, ...HELPER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (exe !== null) fs.writeFileSync(file, exe);
  const sum = crypto.createHash('sha256').update(exe ?? '').digest('hex');
  fs.mkdirSync(path.join(home, 'resources', 'app.asar'));
  fs.writeFileSync(path.join(home, 'resources', 'app.asar', 'manifest.json'), JSON.stringify({ files: { 'resources/app/bin/fc-gpu-vm.exe': [1, sum] } }));
  return { home, file };
}

/** The module with fake programs. `yes` is the exit code of the elevated start, `status` the answers one after another. */
function fake(t, { yes = 0, status = [RUNNING], who = SID, why = '', out, home = makeHome(t).home, ...more } = {}) {
  const asked = [];
  const scripts = [];
  const service = create({
    home, readyMs: 700, notes: path.join(home, 'last-setup.txt'), ...more,
    run: async (file, args) => {
      const name = path.basename(file).toLowerCase();
      if (name === 'whoami.exe') return { code: 0, out: `"pc\\it's me","${who}"\r\n`, why: '' };
      if (name === 'powershell.exe') {
        scripts.push(Buffer.from(args.at(-1), 'base64').toString('utf16le'));
        return { code: yes, out: '', why };
      }
      asked.push(args.join(' '));
      return { code: 0, out: out ?? JSON.stringify(status.length > 1 ? status.shift() : status[0]), why: '' };
    },
  });
  return { service, asked, scripts };
}

test('Yes: one question from Windows, and it is ready only when the new service runs', { skip: !windows }, async (t) => {
  const { service, asked, scripts } = fake(t, { status: [{ ...RUNNING, running: false }, { ...RUNNING, version: HELPER_VERSION + 1 }, RUNNING] });
  assert.deepEqual(await Promise.all([service.install(), service.install()]), [{ ok: true, restart: false }, { ok: true, restart: false }]);
  assert.equal(scripts.length, 1, 'two clicks share one question');
  assert.match(scripts[0], new RegExp(`''service install --sid ${SID}''.* -Verb RunAs`));
  assert.equal(asked.length, 3);

  const stuck = await fake(t, { status: [{ ...RUNNING, running: false }] }).service.install();
  assert.deepEqual([stuck.reason, stuck.virtualization], ['failed', true]);
  assert.match(stuck.detail, /did not start/);
});

test('No, a restart and each kind of failure stay apart', { skip: !windows }, async (t) => {
  const answer = async (yes, more) => {
    const { service, asked } = fake(t, { yes, ...more });
    const r = await service.install();
    assert.equal(asked.length, 0, 'nothing to wait for');
    return r;
  };
  assert.deepEqual(await answer(3010), { ok: true, restart: true });
  assert.equal((await answer(1223)).reason, 'cancelled');
  assert.match((await answer(1392)).detail, /was changed/);
  assert.deepEqual(await answer(1, { why: 'It broke.\r\n' }), { ok: false, reason: 'failed', detail: 'It broke.' });
  assert.equal((await answer(null)).reason, 'failed');

  const { home } = makeHome(t);
  fs.writeFileSync(path.join(home, 'last-setup.txt'), '2026-12-27 20:00:00Z install: Windows did not take the service (5).');
  assert.deepEqual(await answer(2, { home }), { ok: false, reason: 'failed', detail: 'Windows did not take the service (5).', virtualization: true });
});

test('remove asks Windows only when the service is there', { skip: !windows }, async (t) => {
  const none = fake(t, { status: [{ ok: true, installed: false, running: false, version: 0 }] });
  assert.deepEqual(await none.service.remove(), { ok: true, restart: false });
  assert.equal(none.scripts.length, 0);
  const there = fake(t, { yes: 1223 });
  assert.equal((await there.service.remove()).reason, 'cancelled');
  assert.match(there.scripts[0], new RegExp(`'service remove --sid ${SID}'`));
});

test('an old version, a broken answer and a missing or broken file never throw', { skip: !windows }, async (t) => {
  const old = await fake(t, { status: [{ ...RUNNING, version: HELPER_VERSION - 1 }] }).service.status();
  assert.deepEqual(old, { installed: true, running: true, version: HELPER_VERSION - 1, current: false });

  const nothing = { installed: false, running: false, version: 0, current: false };
  for (const out of ['', 'null', '[]', '{"ok":true', 'Unhandled Exception']) {
    const { service } = fake(t, { out });
    assert.deepEqual(await service.status(), nothing, out);
    const probe = await service.probe();
    assert.deepEqual([probe.ok, probe.gpus, usable(probe)], [false, [], false], out);
  }

  const missing = create({ home: makeHome(t, { exe: null }).home });
  assert.equal(missing.helperExe(), null);
  assert.equal((await missing.probe()).error, 'helper-file');
  assert.equal((await missing.install()).reason, 'failed');
  const text = create({ home: makeHome(t).home });
  assert.equal((await text.probe()).error, 'helper-answer');
  assert.deepEqual(await text.status(), nothing);
});

test('only a real person gets a service', { skip: !windows }, async (t) => {
  assert.equal(await fake(t, { who: 'S-1-12-1-1-2-3-4' }).service.userSid(), 'S-1-12-1-1-2-3-4');
  for (const who of ['S-1-5-18', 'S-1-5-32-544', `${SID}' ; calc`, '']) {
    const { service, scripts } = fake(t, { who });
    await assert.rejects(service.userSid());
    assert.equal((await service.install()).reason, 'failed');
    assert.equal(scripts.length, 0, who);
  }
});

test('a helper that the tamper lock does not list never reaches Windows', { skip: !windows }, async (t) => {
  const { home } = makeHome(t);
  fs.writeFileSync(path.join(home, 'resources', 'app.asar', 'manifest.json'), '{"files":{}}');
  const { service, scripts } = fake(t, { home });
  assert.equal((await service.install()).reason, 'failed');
  assert.equal(scripts.length, 0);
});

test('the real PowerShell: only a checked copy runs, alone in its folder, and No and errors come back', { skip: !windows }, async (t) => {
  const { home: build } = makeHome(t);
  const told = path.join(build, 'told.txt');
  fs.writeFileSync(path.join(build, 'small.cs'), `static class Small {
  static int Main(string[] args) {
    System.IO.File.WriteAllLines(System.Environment.GetEnvironmentVariable("FC_TEST_TOLD"), new[] { string.Join(" ", args),
      string.Join("|", System.IO.Directory.GetFileSystemEntries(System.AppDomain.CurrentDomain.BaseDirectory)) });
    return 3010;
  }
}`);
  childProcess.execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', `/out:${path.join(build, 'small.exe')}`, path.join(build, 'small.cs')], { windowsHide: true });
  const { home, file } = makeHome(t, { exe: fs.readFileSync(path.join(build, 'small.exe')) });
  const programs = path.join(home, "it's Program Files");
  fs.mkdirSync(programs);
  fs.writeFileSync(`${file}.config`, 'evil');
  fs.writeFileSync(path.join(path.dirname(file), 'version.dll'), 'evil');
  const { service, scripts } = fake(t, { home });
  await service.install();
  const folder = "[Environment]::GetFolderPath(''ProgramFiles'')";
  assert.ok(scripts[0].includes(folder));
  const script = scripts[0].replace(folder, () => `''${programs.replaceAll("'", "''''")}''`);
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const powershell = (act) => {
    const start = `function Start-Process($FilePath, $ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru, $WindowStyle) {
  if ($FilePath -ne '${exe}' -or $Verb -ne 'RunAs') { throw 'wrong start' }
  ${act}
}\n`;
    return childProcess.spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(start + script, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, FC_TEST_TOLD: told } });
  };
  const go = 'Microsoft.PowerShell.Management\\Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -Wait -PassThru -WindowStyle Hidden';
  const yes = powershell(go);
  assert.equal(yes.status, 3010, yes.stderr);
  const setup = path.join(programs, 'FastCompute GPU setup');
  assert.deepEqual(fs.readFileSync(told, 'utf8').trim().split('\r\n'), [`service install --sid ${SID}`, path.join(setup, 'fc-gpu-vm.exe')]);
  assert.equal(fs.existsSync(setup), false, 'nothing stays behind');
  const no = powershell("throw (New-Object InvalidOperationException ('It did not start: ' + (New-Object ComponentModel.Win32Exception 1223).Message))");
  assert.equal(no.status, 1223, no.stderr);
  const broken = powershell("throw 'It broke.'");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /It broke\./);

  fs.rmSync(told);
  const swapped = powershell(`[IO.File]::WriteAllText('${file.replaceAll("'", "''")}', 'evil'); ${go}`);
  assert.equal(swapped.status, 1392, swapped.stderr);
  assert.equal(fs.existsSync(told), false, 'a helper that is swapped during the question never runs');
  assert.match((await service.install()).detail, /was changed/);
  assert.equal(scripts.length, 1, 'Windows is not asked about a file that is already changed');
});

test('a card counts only when Linux can use it', () => {
  const pc = { ok: true, build: 22631, lxss: 0, gpus: [{ name: 'Card', linuxLibs: 4 }] };
  assert.equal(usable(pc), true);
  assert.equal(usable({ ...pc, build: 18363 }), false);
  assert.equal(usable({ ...pc, gpus: [{ name: 'Card', linuxLibs: 0 }] }), false);
  assert.equal(usable({ ...pc, gpus: [{ name: 'Card', linuxLibs: 0 }], lxss: 9 }), true);
  assert.equal(usable({ ok: false, error: 'helper-file', gpus: [] }), false);
  assert.equal(usable(), false);
});

test('the installer: Linux files keep Linux line ends, tests stay out, and the uninstaller removes the service', { skip: !windows }, (t) => {
  const { stageGpuHelper, innoScript } = require('../scripts/build-installer');
  const { hotfixableFiles } = require('../scripts/make-hotfix');
  const { home, file } = makeHome(t, { exe: null });
  const vm = path.join(home, 'resources', 'app', 'engine', 'vm');
  const script = path.join(vm, 'guest-ubuntu-gpu', 'start.sh');
  const csc = t.mock.method(childProcess, 'spawnSync', (exe, args) => {
    fs.writeFileSync(args.find((a) => a.startsWith('/out:')).slice(5), 'compiled');
    return { status: 0 };
  });
  assert.throws(() => stageGpuHelper(path.join(home, 'resources', 'app')), /hcs-pc\.js/);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  for (const name of ['hcs-pc.js', 'gpu-service.js', 'gpu-image.js']) fs.writeFileSync(path.join(vm, name), '');
  fs.writeFileSync(script, '#!/bin/sh\r\n');
  assert.throws(() => stageGpuHelper(path.join(home, 'resources', 'app')), /Windows line ends: start\.sh/);
  assert.equal(csc.mock.callCount(), 0);
  fs.writeFileSync(script, '#!/bin/sh\n');
  assert.equal(stageGpuHelper(path.join(home, 'resources', 'app')), file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'compiled');

  const code = Object.keys(hotfixableFiles(path.join(__dirname, '..')));
  assert.ok(code.includes('engine/vm/gpu-service.js'));
  assert.deepEqual(code.filter((rel) => /(?:^|\/)tests?\//i.test(rel)), []);
  assert.match(innoScript({ ico: null, large: [], small: [] }, null), /ShellExec\('runas', ExpandConstant\('\{sys\}\\WindowsPowerShell\\v1\.0\\powershell\.exe'\), HelperRemoval\(/);
});

test('the uninstaller: the real PowerShell checks the helper before anything of it runs', { skip: !fs.existsSync(INNO) }, (t) => {
  const { innoScript } = require('../scripts/build-installer');
  const { home } = makeHome(t);
  const exe = path.join(home, '\u2018a\u2019 \u201Ab\u201B', 'fc-gpu-vm.exe');
  fs.mkdirSync(path.dirname(exe));
  fs.writeFileSync(exe, 'not the helper of this build');
  const sum = 'a1'.repeat(32);
  const removal = /^function HelperRemoval[\s\S]*?^end;$/m.exec(innoScript({ ico: null, large: [], small: [] }, null, [], sum))[0];
  const text = (s) => `'${s.replaceAll("'", "''")}'`;
  fs.writeFileSync(path.join(home, 'small.iss'), `\uFEFF[Setup]
AppName=FastCompute test
AppVersion=1
CreateAppDir=no
Uninstallable=no
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64os
OutputDir=.
OutputBaseFilename=small

[Code]
${removal}

function InitializeSetup: Boolean;
var
  Code: Integer;
  Start: String;
begin
  Result := False;
  Start := HelperRemoval(${text(exe)}, '${SID}');
  if not ShellExec('open', ExpandConstant('{sys}\\WindowsPowerShell\\v1.0\\powershell.exe'), Start, '', SW_HIDE, ewWaitUntilTerminated, Code) then Code := -1;
  SaveStringToFile(${text(path.join(home, 'told.txt'))}, Utf8Encode(IntToStr(Code) + #10 + Start), False);
end;
`);
  childProcess.execFileSync(INNO, ['/Qp', path.join(home, 'small.iss')], { windowsHide: true });
  childProcess.spawnSync(path.join(home, 'small.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES'], { windowsHide: true, timeout: 60000 });
  const [code, start] = fs.readFileSync(path.join(home, 'told.txt'), 'utf8').split('\n');
  assert.equal(start, `-NoProfile -NonInteractive -Command "${adminScript(exe, sum, `service remove --sid ${SID}`)}"`);
  assert.equal(code, '1392', 'it read the file with the odd name and refused it');
});

test('the speed boost sets up the graphics with the same single Yes', async (t) => {
  const { Engine } = require('../engine/engine');
  const service = require('../engine/vm/gpu-service');
  let result;
  t.mock.method(service, 'probe', async () => ({}));
  t.mock.method(service, 'usable', () => true); // with false the engine would really ask Windows
  t.mock.method(service, 'install', async () => result);
  let off = false;
  t.mock.method(service, 'virtualizationOff', async () => off);
  const boost = async (r) => {
    result = r;
    const toasts = [];
    const { rebootNeeded } = await Engine.prototype.enableSpeedBoost.call({ toast: (kind) => toasts.push(kind) });
    return [rebootNeeded, ...toasts];
  };
  assert.deepEqual(await boost({ ok: true, restart: false }), [false, 'success']);
  assert.deepEqual(await boost({ ok: true, restart: true }), [true, 'success']);
  assert.deepEqual(await boost({ ok: false, reason: 'failed', detail: 'No card.', virtualization: true }), [true, 'warn', 'success']);
  await assert.rejects(boost({ ok: false, reason: 'cancelled', detail: 'No.' }), /admin permission/);
  await assert.rejects(boost({ ok: false, reason: 'failed', detail: 'It broke.' }), /It broke\./);
  off = true; // (Windows can't turn it on then: say what to do instead of asking for the Yes)
  t.mock.method(service, 'usable', () => false);
  await assert.rejects(boost(null), (e) => e.message === service.BIOS_OFF);
});

const THEN = 'first, then you can lend your graphics card to everyone.';
const YES = { ok: true, problem: null, text: null };
const no = (problem, text) => ({ ok: false, problem, text });
const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** A PC where strangers may use the card, except for what the test changes. `facts`, `waiting` and `probe` are what the programs say. */
function guarded(t, { facts = {}, waiting = async () => 0, cards = [{ name: 'Good Card', driverDate: day(200) }], probe = { ok: true, gpus: cards }, home } = {}) {
  const ran = [];
  const service = create({
    home: home || makeHome(t).home, checkMs: 60,
    run: async (file, args) => {
      const script = args.at(-1);
      assert.ok(!/RunAs|"/.test(args.join(' ')), 'no question from Windows');
      if (path.basename(file) === 'fc-gpu-vm.exe') { ran.push(script); return { code: 0, out: JSON.stringify(probe), why: '' }; }
      if (script.includes('Win32_DeviceGuard')) {
        ran.push('facts');
        const all = { running: [1, 2], blocklist: 1, restart: false, build: 26200, fixes: day(20), ...facts };
        return { code: 0, out: typeof facts === 'string' ? facts : JSON.stringify(all), why: '' };
      }
      assert.match(script, /Microsoft\.Update\.Session/);
      ran.push('updates');
      const count = await waiting();
      return count === null ? { code: 1, out: '', why: 'It broke.' } : { code: 0, out: `${count}\r\n`, why: '' };
    },
  });
  return { ran, ask: service.strangerSafety };
}

test('strangers may use the card only when Windows, its walls and the driver are fine', { skip: !windows }, async (t) => {
  const { home } = makeHome(t);
  const say = (facts, more) => guarded(t, { facts, home, ...more }).ask();
  const cards = (...dates) => ({ cards: dates.map((driverDate, i) => ({ name: `Card ${i + 1}`, driverDate })) });
  assert.deepEqual(await say({}), YES);
  assert.deepEqual(await say({ blocklist: null }), YES, 'Windows has its block list on until someone turns it off');
  assert.deepEqual(await say({ blocklist: 0 }), YES, 'Memory integrity always brings the block list along');

  assert.deepEqual(await say({ restart: true }), no('restart', `Restart Windows ${THEN}`));
  const update = no('updates', `Update Windows ${THEN}`);
  assert.deepEqual(await say({}, { waiting: async () => 2 }), update);
  assert.deepEqual(await say({ fixes: day(60) }), update, 'this Windows gets no more fixes');
  assert.deepEqual(await say({ build: 19045 }), update, 'Windows 10');
  const core = 'in Windows Security under Device security > Core isolation, then restart Windows.';
  for (const running of [[], [0], [1, 6]]) assert.deepEqual(await say({ running }), no('memory', `Turn on Memory integrity ${core}`), `${running}`);
  assert.deepEqual(await say({ running: [1], blocklist: 0 }), no('blocklist', `Turn on the Microsoft Vulnerable Driver Blocklist and Memory integrity ${core}`));
  assert.deepEqual(await say({}, cards(day(5), day(400))), no('driver', `Update the driver of Card 2 ${THEN}`), 'every card is lent');
});

test('what can\'t be read about this PC is never a yes for strangers', { skip: !windows }, async (t) => {
  const { home } = makeHome(t);
  const say = (facts, more) => guarded(t, { facts, home, ...more }).ask();
  const unsure = no('unknown', "FastCompute couldn't check if this is safe, so restart Windows and try again.");
  for (const missing of ['running', 'blocklist', 'restart', 'build', 'fixes']) assert.deepEqual(await say({ [missing]: undefined }), unsure, missing);
  for (const odd of [{ running: null }, { running: 2 }, { blocklist: '1' }, { restart: 'no' }, { build: 0 }, { fixes: day(-9) }, { fixes: '12/08/2026' }]) {
    assert.deepEqual(await say(odd), unsure, JSON.stringify(odd));
  }
  for (const out of ['', 'null', '[]', '{"running":[2]', 'Get-CimInstance : Access denied']) assert.deepEqual(await say(out), unsure, out);
  const cards = [[], [{ name: 'No date' }], [{ name: 'No date', driverDate: null }], [{ name: 'Next year', driverDate: day(-300) }], [null], 'none'];
  for (const gpus of cards) assert.deepEqual(await say({}, { cards: gpus }), unsure, JSON.stringify(gpus));
  assert.deepEqual(await say({}, { probe: { ok: false, error: 'hcs' } }), unsure);
  assert.deepEqual(await say({}, { home: makeHome(t, { exe: null }).home }), unsure, 'the helper is missing');
  assert.deepEqual(await say({}, { waiting: async () => null }), no('unknown', `Open Windows Update and search for updates ${THEN}`));
  assert.deepEqual(await say({}, { waiting: async () => 'many' }), no('unknown', `Open Windows Update and search for updates ${THEN}`));
  assert.deepEqual(await create({ home, run: async () => { throw new Error('It broke.'); } }).strangerSafety(), unsure);
});

test('the check for strangers asks Windows Update as rarely as it can, and doesn\'t wait long for it', { skip: !windows }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const later = (minutes) => t.mock.timers.setTime(Date.now() + minutes * 60_000);
  const bad = guarded(t, { facts: { restart: true } });
  await bad.ask();
  assert.ok(!bad.ran.includes('updates'), 'a known problem needs no search');

  let answer;
  const slow = guarded(t, { waiting: () => new Promise((resolve) => { answer = resolve; }) });
  const wait = no('unknown', "Windows Update hasn't answered yet, so try again in a few minutes.");
  assert.deepEqual(await Promise.all([slow.ask(), slow.ask()]), [wait, wait]);
  const searches = () => slow.ran.filter((what) => what === 'updates').length;
  assert.deepEqual([slow.ran.length, searches()], [3, 1], 'two questions at once share one check');
  assert.deepEqual([await slow.ask(), slow.ran.length], [wait, 3]);
  later(2);
  answer(0);
  assert.deepEqual(await slow.ask(), YES, 'the late answer counts');
  later(9);
  assert.deepEqual([await slow.ask(), slow.ran.length, searches()], [YES, 5, 1], 'a yes is kept for ten minutes');
  later(180);
  assert.deepEqual([await slow.ask(), searches()], [YES, 2], 'nobody has to wait while it looks again');
  answer(1);
  later(11);
  assert.equal((await slow.ask()).problem, 'updates');
});

test('the helper has the same version number everywhere', () => {
  const source = (...file) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
  assert.equal(/const string Version = "(\d+)"/.exec(source('scripts', 'gpu-vm-helper.cs'))[1], String(HELPER_VERSION));
  assert.equal(/const HELPER_VERSION = (\d+);/.exec(source('engine', 'vm', 'hcs-pc.js'))[1], String(HELPER_VERSION));
});
