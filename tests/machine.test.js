'use strict';
// engine/machine.js: which Windows this PC has (V0.0.2.1: while the hub has a gpu_pro_fee, graphics cards on Windows 11
// Pro pay that lower fee), what the host tells the hub, and the fees the UI gets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWindowsVersion, isWin11Pro, windowsVersion } = require('../engine/machine');
const { Engine } = require('../engine/engine');

// What `reg query <key> /v <name>` prints (CRLF, a blank line first).
const reg = (name, value, type = 'REG_SZ') =>
  `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\r\n    ${name}    ${type}    ${value}\r\n\r\n`;
const parse = (edition, build) => parseWindowsVersion(`${reg('EditionID', edition)}\n${reg('CurrentBuildNumber', build)}`);

test('parseWindowsVersion reads EditionID and CurrentBuildNumber, letters and digits only', () => {
  assert.deepEqual(parse('Professional', '26100'), { windowsEdition: 'Professional', windowsBuild: '26100' });
  // Windows 11 Pro also has CompositionEditionID Enterprise and a ProductName that says "Windows 10 Pro": only EditionID counts.
  const whole = ['HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
    '    CompositionEditionID    REG_SZ    Enterprise', '    CurrentBuild    REG_SZ    22631',
    '    CurrentBuildNumber    REG_SZ    22631', '    EditionID    REG_SZ    Professional',
    '    ProductName    REG_SZ    Windows 10 Pro', ''].join('\r\n');
  assert.deepEqual(parseWindowsVersion(whole), { windowsEdition: 'Professional', windowsBuild: '22631' });
  for (const edition of ['Pro;fessional', '<b>Pro</b>', 'Professional Workstation', 'A'.repeat(41)]) {
    assert.equal(parse(edition, '26100').windowsEdition, null, edition);
  }
  for (const build of ['abc', '26100.4061', '1234567', '-26100']) assert.equal(parse('Core', build).windowsBuild, null, build);
  assert.equal(parseWindowsVersion(reg('CurrentBuildNumber', '0x65f4', 'REG_DWORD')).windowsBuild, null);
  for (const text of ['', null, undefined, 'ERROR: The system was unable to find the specified registry key or value.']) {
    assert.deepEqual(parseWindowsVersion(text), { windowsEdition: null, windowsBuild: null }, String(text));
  }
});

test('isWin11Pro: Windows 11 (build 22000+) Pro, Enterprise, IoT Enterprise or Education, like the hub', () => {
  const yes = [['Professional', '22000'], ['ProfessionalWorkstation', '26100'], ['ProfessionalEducation', '22631'],
    ['Enterprise', '26100'], ['EnterpriseS', '26100'], ['IoTEnterprise', '22621'], ['IoTEnterpriseS', '26100'],
    ['Education', '22000'], ['EducationN', '26200']];
  for (const [windowsEdition, windowsBuild] of yes) assert.equal(isWin11Pro({ windowsEdition, windowsBuild }), true, windowsEdition);
  const no = [['Core', '26100'], ['CoreSingleLanguage', '26100'], ['CoreN', '22631'], ['Professional', '19045'],
    ['Professional', '21999'], ['ServerDatacenter', '26100'], ['ServerStandard', '20348'], ['Enterprise', ''],
    ['', '26100'], [null, null], ['Professional2', '26100'], ['Professional', '26100a']];
  for (const [windowsEdition, windowsBuild] of no) {
    assert.equal(isWin11Pro({ windowsEdition, windowsBuild }), false, `${windowsEdition} ${windowsBuild}`);
  }
  assert.equal(isWin11Pro(), false);
});

test('windowsVersion reads this PC (Windows) or gives nothing', async () => {
  const v = await windowsVersion();
  if (process.platform !== 'win32') {
    assert.deepEqual(v, {});
    return;
  }
  assert.match(v.windowsEdition, /^[A-Za-z0-9]{1,40}$/);
  assert.match(v.windowsBuild, /^[0-9]{1,6}$/);
});

test('the host tells the hub its Windows (nothing when unknown); the UI gets the fees, the profile first', () => {
  const base = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: 'Test GPU', gpuSupported: true, accel: 'whpx' };
  const info = (machine) => Engine.prototype.deviceInfo.call({ machine: { ...base, ...machine }, hostRole: null });
  const pro = info({ windowsEdition: 'Professional', windowsBuild: '26100', win11Pro: true });
  assert.equal(pro.windows_edition, 'Professional');
  assert.equal(pro.windows_build, '26100');
  assert.equal(pro.win11Pro, undefined, 'the hub decides by itself');
  assert.ok(JSON.stringify(pro).length < 4000, 'the hub takes at most 4000 characters');
  const unknown = info({ windowsEdition: null, windowsBuild: null });
  assert.ok(!('windows_edition' in unknown) && !('windows_build' in unknown));

  const fees = (user, hubInfo) => Engine.prototype.feesState.call({ user, hubInfo });
  const on = { hub: 15, fees: { platform: 0.5, gpu_pro: 0.4 } };
  assert.deepEqual(fees(null, on), { platform: 0.5, gpuPro: 0.4 });
  assert.deepEqual(fees({ fees: { platform: 0.5, gpu_pro: null } }, on), { platform: 0.5, gpuPro: null }, 'turned off: the profile is newer');
  assert.deepEqual(fees({ fees: { platform: 0.5 } }, on), { platform: 0.5, gpuPro: 0.4 }, 'a profile without gpu_pro');
  assert.deepEqual(fees(null, { hub: 14 }), { platform: null, gpuPro: null }, 'an older hub');
  assert.deepEqual(fees(null, null), { platform: null, gpuPro: null });
  assert.equal(fees(null, { fees: { gpu_pro: '0.4' } }).gpuPro, 0.4);
  for (const bad of [-0.1, 1.5, 'x', '', true, {}, NaN]) assert.equal(fees(null, { fees: { gpu_pro: bad } }).gpuPro, null, String(bad));
});
