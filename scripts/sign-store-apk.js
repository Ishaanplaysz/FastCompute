'use strict';
// Signs an APK with the FastCompute Android release key. App stores (for example Xiaomi GetApps) prove that you own
// an app by asking you to sign their small "empty" APK with the same key as the app, then upload it.
//   node scripts/sign-store-apk.js <apk> [--out <signed.apk>]
// Uses %LOCALAPPDATA%\FastCompute\release-keys\android-signing.properties (see RELEASING.md) and apksigner from the
// newest Android SDK build-tools. Prints the signer's SHA-256 certificate digest and checks that the FastCompute
// release APK (if found) has the same one. The passwords go to apksigner through environment variables and are
// never printed.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const input = args[0] && !args[0].startsWith('--') ? path.resolve(args[0]) : null;
const LOCAL = process.env.LOCALAPPDATA || '';
const KEYS = path.join(LOCAL, 'FastCompute', 'release-keys');

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// java.util.Properties, the simple way: key=value / key: value, # and ! comments, backslash escapes.
function readProperties(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '');
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const m = /^((?:\\.|[^=:\s\\])+)\s*[=:\s]\s*(.*)$/.exec(line);
    if (!m) continue;
    const unescape = (s) => s.replace(/\\u([0-9a-fA-F]{4})|\\(.)/g, (_, hex, c) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ({ t: '\t', n: '\n', r: '\r', f: '\f' }[c] || c)));
    out[unescape(m[1])] = unescape(m[2]);
  }
  return out;
}

function newestBuildTools() {
  const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(LOCAL, 'Android', 'Sdk')].filter(Boolean);
  for (const root of roots) {
    const dir = path.join(root, 'build-tools');
    if (!fs.existsSync(dir)) continue;
    const versions = fs.readdirSync(dir).filter((v) => fs.existsSync(path.join(dir, v, 'lib', 'apksigner.jar')))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (versions.length) return path.join(dir, versions[0]);
  }
  return null;
}

function javaExe() {
  const candidates = [
    process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'java.exe'),
    'C:\\Program Files\\Android\\Android Studio\\jbr\\bin\\java.exe',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || 'java';
}

function apksigner(argv, env = {}) {
  const r = spawnSync(javaExe(), ['-jar', path.join(tools, 'lib', 'apksigner.jar'), ...argv], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true,
  });
  if (r.error) fail(`Could not start Java: ${r.error.message}`);
  return r;
}

function certDigest(apk) {
  const r = apksigner(['verify', '--print-certs', apk]);
  if (r.status !== 0) return null;
  const m = /certificate SHA-256 digest:\s*([0-9a-f]{64})/i.exec(r.stdout);
  return m ? m[1].toLowerCase() : null;
}

if (!input) fail('Usage: node scripts/sign-store-apk.js <apk> [--out <signed.apk>]');
if (!fs.existsSync(input)) fail(`File not found: ${input}`);
const propsFile = path.join(KEYS, 'android-signing.properties');
if (!fs.existsSync(propsFile)) fail(`The release key settings are missing: ${propsFile} (see RELEASING.md).`);
const props = readProperties(propsFile);
for (const k of ['storeFile', 'storePassword', 'keyAlias', 'keyPassword']) {
  if (!props[k]) fail(`${propsFile} has no ${k}.`);
}
const store = path.isAbsolute(props.storeFile) ? props.storeFile : path.join(KEYS, props.storeFile);
if (!fs.existsSync(store)) fail(`The key store is missing: ${store}`);
const tools = newestBuildTools();
if (!tools) fail('Android SDK build-tools with apksigner were not found.');

const output = path.resolve(opt('--out') || input.replace(/\.apk$/i, '') + '-signed.apk');
if (output === input) fail('The signed file must have another name (use --out).');
const sign = apksigner([
  'sign', '--ks', store, '--ks-key-alias', props.keyAlias,
  '--ks-pass', 'env:FC_STORE_SIGN_KS_PASS', '--key-pass', 'env:FC_STORE_SIGN_KEY_PASS',
  '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--v4-signing-enabled', 'false',
  '--out', output, input,
], { FC_STORE_SIGN_KS_PASS: props.storePassword, FC_STORE_SIGN_KEY_PASS: props.keyPassword });
if (sign.status !== 0) fail(`apksigner could not sign the file:\n${(sign.stderr || sign.stdout || '').trim()}`);

const verify = apksigner(['verify', '--verbose', output]);
if (verify.status !== 0) fail(`The signed file did not verify:\n${(verify.stderr || verify.stdout || '').trim()}`);
const schemes = (verify.stdout.match(/Verified using v\d[^:]*: true/g) || []).join(', ');
const digest = certDigest(output);
console.log(`Signed: ${output}`);
console.log(`Schemes: ${schemes || 'unknown'}`);
console.log(`Signer certificate SHA-256: ${digest}`);

// The same key as the published app?
const releaseDir = path.join(LOCAL, 'FastCompute', 'release');
const releaseApks = fs.existsSync(releaseDir)
  ? fs.readdirSync(releaseDir).map((v) => path.join(releaseDir, v)).filter((d) => fs.statSync(d).isDirectory())
    .flatMap((d) => fs.readdirSync(d).filter((f) => /^FastCompute-V[\d.]+\.apk$/.test(f)).map((f) => path.join(d, f)))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  : [];
if (releaseApks.length) {
  const appDigest = certDigest(releaseApks[0]);
  console.log(`${path.basename(releaseApks[0])} certificate SHA-256: ${appDigest}`);
  if (!appDigest || appDigest !== digest) fail('The signer is NOT the same as the FastCompute app. Do not upload this file.');
  console.log('Same key as the FastCompute app. Upload the signed file.');
}
