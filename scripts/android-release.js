'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { compareVersions } = require('../engine/version');
const sdk = require('./android-sdk');

const pcVersion = /^\d{1,5}(?:\.\d{1,5}){3}$/;
const phoneVersion = /^\d{1,4}(?:\.\d{1,2}){2}$/;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const apkName = (version) => `FastCompute-V${version}.apk`;

// Old clients download android.file under the *top-level PC tag*. A pointer to an older tag is not enough.
function signedAndroid(dir, publicKey) {
  const jsonFile = path.join(dir, 'latest.json');
  if (!fs.existsSync(jsonFile)) throw new Error(`Missing ${jsonFile}: restore the signed release and its APK (see --android-from)`);
  const json = fs.readFileSync(jsonFile);
  const sig = Buffer.from(fs.readFileSync(`${jsonFile}.sig`, 'utf8'), 'base64');
  if (!crypto.verify('sha256', json, publicKey, sig)) throw new Error(`Invalid latest.json signature in ${dir}`);
  const m = JSON.parse(json);
  const a = m.android;
  if (m.app !== 'FastCompute' || !pcVersion.test(m.version) || m.tag !== `V${m.version}` || !a) {
    throw new Error(`Not a FastCompute release with Android metadata: ${dir}`);
  }
  const legacy = !Object.hasOwn(a, 'version') && !Object.hasOwn(a, 'hubVersion');
  const version = legacy ? m.version : a.version;
  const hubVersion = legacy ? m.version : a.hubVersion;
  if (!(legacy || phoneVersion.test(version)) || !pcVersion.test(hubVersion) || compareVersions(hubVersion, m.version) > 0 ||
      a.file !== apkName(version) ||
      !Number.isInteger(a.versionCode) || a.versionCode <= 0 || a.versionCode > 2100000000) {
    throw new Error(`Invalid signed Android metadata in ${dir}`);
  }
  const src = path.join(dir, a.file);
  const bytes = fs.readFileSync(src);
  if (!bytes.length || bytes.length !== a.size || sha256(bytes) !== a.sha256) throw new Error(`Signed size or SHA-256 mismatch: ${src}`);
  return { pc: m.version, src, bytes, android: { ...a, version, hubVersion, notes: legacy ? m.notes : a.notes } };
}

function checkNewApk(src, mobile, previousApk) {
  const tools = sdk.newestBuildTools();
  const lines = sdk.apkBadging(tools, src);
  const pkg = lines.find((line) => line.startsWith('package: '));
  if (!pkg || !pkg.includes(" name='com.fastcompute.app'") || !pkg.includes(` versionName='${mobile.version}'`) ||
      !pkg.includes(` versionCode='${mobile.versionCode}'`) ||
      !lines.includes(`meta-data: name='com.fastcompute.app.HUB_VERSION' value='${mobile.hubVersion}'`)) {
    throw new Error(`APK package, versionName, versionCode or hub compatibility does not match android/release.json: ${src}`);
  }
  if (lines.some((line) => line.startsWith('application-debuggable')) ||
      !lines.includes("uses-permission: name='android.permission.REQUEST_INSTALL_PACKAGES'")) {
    throw new Error('A GitHub release needs the non-debug, self-updating APK, not a debug or store build');
  }
  if (sdk.certDigest(tools, src) !== sdk.certDigest(tools, previousApk)) throw new Error('APK signer does not match the previous signed release');
}

function prepareAndroid({ mobile, pc, min, apk, previousDir, publicKey }) {
  const { version, versionCode, hubVersion, notes } = mobile;
  if (!pcVersion.test(pc) || !pcVersion.test(min) || !pcVersion.test(hubVersion) || !phoneVersion.test(version) ||
      typeof notes !== 'string' || !notes.trim() || notes.length > 4000) throw new Error('Invalid release version or Android notes');
  const [a, b, c] = version.split('.').map(Number);
  if (versionCode !== a * 1000000 + b * 10000 + c * 100 || versionCode < 1 || versionCode > 2100000000) {
    throw new Error(`Invalid Android versionCode for ${version}`);
  }
  if (compareVersions(hubVersion, pc) > 0 || compareVersions(hubVersion, min) < 0) {
    throw new Error(`Android ${version} needs hub compatibility ${hubVersion}, outside the release range ${min} to ${pc}`);
  }
  if (apk && pc !== hubVersion) throw new Error(`PC-only release V${pc}: omit --apk to keep the signed Android ${version} build`);
  if (!apk && pc === hubVersion) throw new Error('This is the designated phone release: pass --apk and --android-from, not a PC-only patch');
  const prev = signedAndroid(previousDir, publicKey);
  if (compareVersions(prev.pc, pc) >= 0) throw new Error('--android-from must be an earlier published PC release');
  if (!apk) {
    const old = prev.android;
    if (old.version !== version || old.versionCode !== versionCode || old.hubVersion !== hubVersion || old.notes !== notes) {
      throw new Error(`Cannot carry Android ${version} from ${previousDir}: signed Android metadata differs`);
    }
    return { android: old, bytes: prev.bytes };
  }
  // The initial migration goes out with PC 0.0.2.1. After that only a new PC series may introduce an APK.
  const migration = pc === '0.0.2.1' && version === '0.2.0' && pcVersion.test(prev.android.version);
  if (!migration && (!pc.endsWith('.0') || pc.split('.').slice(0, 3).join('.') === prev.android.hubVersion.split('.').slice(0, 3).join('.'))) {
    throw new Error('A new Android APK is only allowed at the start of a major PC series');
  }
  if (versionCode <= prev.android.versionCode) throw new Error(`Android versionCode must exceed ${prev.android.versionCode}`);
  const bytes = fs.readFileSync(apk);
  const digest = sha256(bytes);
  checkNewApk(apk, mobile, prev.src);
  if (sha256(fs.readFileSync(apk)) !== digest || sha256(fs.readFileSync(prev.src)) !== prev.android.sha256) {
    throw new Error('An APK changed while its signature was being checked');
  }
  const android = { file: apkName(version), size: bytes.length, sha256: digest, versionCode, version, hubVersion, notes };
  return { android, bytes };
}

module.exports = { prepareAndroid };
