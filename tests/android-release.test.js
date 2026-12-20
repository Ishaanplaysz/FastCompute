'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareAndroid } = require('../scripts/android-release');
const sdk = require('../scripts/android-sdk');

const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const bytes = Buffer.from('unchanged APK fixture');
const mobile = { version: '0.2.0', versionCode: 20000, hubVersion: '0.0.2.1', notes: 'Phone notes' };
const android = { ...mobile, file: 'FastCompute-V0.2.0.apk', size: bytes.length, sha256: crypto.hash('sha256', bytes, 'hex') };

function fixture(t, manifest = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-mobile-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const json = Buffer.from(JSON.stringify({ app: 'FastCompute', version: '0.0.2.1', tag: 'V0.0.2.1', notes: 'PC notes', android, ...manifest }));
  fs.writeFileSync(path.join(dir, 'latest.json'), json);
  fs.writeFileSync(path.join(dir, 'latest.json.sig'), crypto.sign('sha256', json, keys.privateKey).toString('base64'));
  fs.writeFileSync(path.join(dir, android.file), bytes);
  return { mobile, pc: '0.0.2.9', min: '0.0.2.1', previousDir: dir, publicKey: keys.publicKey };
}

test('a PC patch keeps the missed mobile update downloadable under the PC tag with its original notes, code and hash', (t) => {
  const inputs = fixture(t);
  const patch = prepareAndroid(inputs);
  assert.deepEqual(patch.android, android);
  assert.deepEqual(patch.bytes, bytes);
  assert.notEqual(patch.android.file, `FastCompute-V${inputs.pc}.apk`);
  assert.deepEqual(prepareAndroid({ ...inputs, pc: '0.0.2.100' }).android, android);
  assert.throws(() => prepareAndroid({ ...inputs, apk: 'some-new.apk' }), /PC-only release/);
  assert.throws(() => prepareAndroid({ ...inputs, min: '0.0.2.2' }), /outside the release range/);
});

test('missing, edited or untrusted Android assets cannot be silently re-signed on a patch', (t) => {
  const inputs = fixture(t);
  const pack = () => prepareAndroid(inputs);
  assert.throws(() => prepareAndroid({ ...inputs, mobile: { ...mobile, notes: 'Wrong notes' } }), /metadata differs/);
  assert.throws(() => prepareAndroid({ ...inputs, publicKey: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey }), /Invalid latest.json signature/);
  const apk = path.join(inputs.previousDir, android.file);
  fs.writeFileSync(apk, Buffer.alloc(bytes.length));
  assert.throws(pack, /SHA-256 mismatch/);
  fs.unlinkSync(apk);
  assert.throws(pack, /ENOENT/);
  fs.appendFileSync(path.join(inputs.previousDir, 'latest.json'), ' ');
  assert.throws(pack, /Invalid latest.json signature/);
  assert.throws(() => prepareAndroid(fixture(t, { android: { ...android, file: '../not-the-APK.apk' } })), /Invalid signed Android metadata/);
});

test('a fresh APK needs a new PC series and a strictly higher Android code, not just an explicit file', (t) => {
  const inputs = fixture(t);
  const repack = (pc, next) => prepareAndroid({ ...inputs, pc, mobile: { ...next, hubVersion: pc }, apk: 'some-new.apk' });
  assert.throws(() => repack('0.0.2.9', { ...mobile, version: '0.3.0', versionCode: 30000 }), /only allowed at the start/);
  assert.throws(() => repack('0.0.3.0', mobile), /versionCode must exceed/);
  assert.throws(() => repack('0.0.3.0', { ...mobile, version: '0.3.0' }), /Invalid Android versionCode/);
});

test('the split from the legacy PC-tagged APK requires an explicit, compatible GitHub build with the same signer', (t) => {
  const legacy = { file: 'FastCompute-V0.0.2.0.apk', versionCode: 200, size: bytes.length, sha256: android.sha256 };
  const inputs = fixture(t, { version: '0.0.2.0', tag: 'V0.0.2.0', android: legacy });
  const apk = path.join(inputs.previousDir, android.file);
  fs.renameSync(apk, path.join(inputs.previousDir, legacy.file));
  const next = Buffer.from('new phone build');
  fs.writeFileSync(apk, next);
  const migration = { ...inputs, pc: '0.0.2.1', min: '0.0.1.7' };
  assert.throws(() => prepareAndroid(migration), /pass --apk and --android-from/);
  const pack = () => prepareAndroid({ ...migration, apk });
  const badging = [
    "package: name='com.fastcompute.app' versionCode='20000' versionName='0.2.0'",
    "meta-data: name='com.fastcompute.app.HUB_VERSION' value='0.0.2.1'",
    "uses-permission: name='android.permission.REQUEST_INSTALL_PACKAGES'",
  ];
  t.mock.method(sdk, 'newestBuildTools', () => 'fixture');
  t.mock.method(sdk, 'apkBadging', () => badging);
  let signer = 'original';
  t.mock.method(sdk, 'certDigest', (_, file) => file === apk ? signer : 'original');
  assert.deepEqual(pack(), { android: { ...android, size: next.length, sha256: crypto.hash('sha256', next, 'hex') }, bytes: next });
  signer = 'different';
  assert.throws(pack, /signer does not match/);
  badging.push('application-debuggable');
  assert.throws(pack, /debug or store build/);
  badging.pop();
  badging.pop();
  assert.throws(pack, /debug or store build/);
  badging[1] = badging[1].replace('0.0.2.1', '0.0.2.0');
  assert.throws(pack, /hub compatibility does not match/);
});
