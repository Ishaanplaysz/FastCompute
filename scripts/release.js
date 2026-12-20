'use strict';
// Gets a FastCompute release ready for GitHub: the Windows installer, the Android app, latest.json (what the app's
// updater reads), latest.json.sig (its signature) and SHA256SUMS.txt. It does not upload anything: it prints the
// `gh release create` command for the owner to run.
//
//   node scripts\dev.mjs node scripts\release.js [--installer <exe>] [--apk <new APK>] [--android-from <release dir>]
//        [--notes <file>] [--out <dir>]
//        [--title <release title>]   (default "FastCompute V<version>", plus " (Alpha)" while the version is 0.x)
//
// Defaults: installer %LOCALAPPDATA%\FastCompute\installer\output\FastCompute-Setup-V<version>.exe, the unchanged APK
// from its original signed PC release (android/release.json), notes release-notes\V<version>.txt, output
// %LOCALAPPDATA%\FastCompute\release\V<version>. latest.json is signed (ECDSA P-256, SHA-256, base64 DER) with
// %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem; the key is never copied or printed. If the key has a
// passphrase (scripts\protect-signing-key.js), it is asked for, or read from FASTCOMPUTE_SIGNING_PASSPHRASE.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadSigningKey } = require('./signing-key');
const { prepareAndroid } = require('./android-release');
const { UPDATE_PUBLIC_KEY_PEM } = require('../engine/update-key');
const mobile = require('../android/release.json');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const KEYS = path.join(LOCAL, 'release-keys');
const REPO = 'Ishaanplaysz/FastCompute';

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
  return path.resolve(v);
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const quote = (p) => (/[\s"]/.test(p) ? `"${p}"` : p);

// The Release block of supabase/setup.sql: insert into public.hub_meta (...) values (1, <hub>, '<latest>', '<min>', ...).
function hubRelease() {
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'setup.sql'), 'utf8');
  const m = /insert\s+into\s+public\.hub_meta\s*\([^)]*\)\s*values\s*\(\s*1\s*,\s*(\d+)\s*,\s*'([^']*)'\s*,\s*'([^']*)'/i.exec(sql);
  if (!m) throw new Error('supabase/setup.sql has no Release block (insert into public.hub_meta ... values (1, ...))');
  return { hub: Number(m[1]), latest: m[2], min: m[3] };
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = `V${version}`;

  const hub = hubRelease();
  if (hub.latest !== version) {
    throw new Error(`supabase/setup.sql's Release block says latest_app '${hub.latest}', but package.json is ${version}.\n` +
      `  Update the Release block first: latest_app = '${version}', min_app must still support Android's hubVersion ${mobile.hubVersion}.`);
  }
  if (hub.min === hub.latest) console.log(`NOTE: min_app is ${hub.min} too (a new big Alpha series), so apps before ${version} must update at once`);

  const installer = arg('--installer') || path.join(LOCAL, 'installer', 'output', `FastCompute-Setup-${tag}.exe`);
  if (!fs.existsSync(installer)) throw new Error(`${installer} does not exist: build it with node scripts\\dev.mjs node scripts\\build-installer.js`);

  const apk = arg('--apk');
  const from = arg('--android-from');
  if (apk && !from) throw new Error('With --apk, use --android-from <previous published PC release folder> to check upgrade compatibility');
  const previousDir = from || path.join(LOCAL, 'release', `V${mobile.hubVersion}`);
  const out = arg('--out') || path.join(LOCAL, 'release', tag);
  const phone = prepareAndroid({ mobile, pc: version, min: hub.min, apk, previousDir, publicKey: UPDATE_PUBLIC_KEY_PEM });
  if (path.relative(previousDir, out) === '') throw new Error('The output must not overwrite the source Android release');

  const notesFile = arg('--notes') || path.join(ROOT, 'release-notes', `${tag}.txt`);
  if (!fs.existsSync(notesFile)) throw new Error(`${notesFile} does not exist: write the release notes first`);
  const notes = fs.readFileSync(notesFile, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  // The apps show at most 4000 characters of "What's new" (engine/updater.js MAX_NOTES): longer notes get cut off.
  if (notes.length > 4000) throw new Error(`${notesFile} is ${notes.length} characters: the apps show at most 4000, so make it shorter`);

  const privateFile = path.join(KEYS, 'update-signing-private.pem');
  if (!fs.existsSync(privateFile)) throw new Error(`${privateFile} is missing (restore release-keys from your backup)`);

  fs.mkdirSync(out, { recursive: true });
  const names = { exe: `FastCompute-Setup-${tag}.exe`, apk: phone.android.file, json: 'latest.json', sig: 'latest.json.sig', sums: 'SHA256SUMS.txt' };

  const asset = (src, name) => {
    const dest = path.join(out, name);
    fs.copyFileSync(src, dest);
    const buf = fs.readFileSync(dest);
    return { file: name, size: buf.length, sha256: sha256(buf) };
  };
  const latest = {
    app: 'FastCompute',
    version,
    tag,
    released: new Date().toISOString(),
    minSupported: hub.min,
    notes,
    windows: asset(installer, names.exe),
    android: phone.android,
  };
  fs.writeFileSync(path.join(out, names.apk), phone.bytes);

  const json = Buffer.from(`${JSON.stringify(latest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(out, names.json), json);
  const signature = crypto.sign('sha256', json, loadSigningKey(privateFile)).toString('base64');
  fs.writeFileSync(path.join(out, names.sig), signature);

  // Check what was written, with the public key the app has.
  const written = fs.readFileSync(path.join(out, names.json));
  const sig = Buffer.from(fs.readFileSync(path.join(out, names.sig), 'utf8'), 'base64');
  if (!crypto.verify('sha256', written, UPDATE_PUBLIC_KEY_PEM, sig)) {
    throw new Error('latest.json.sig does not verify with the update key embedded in FastCompute');
  }

  const files = [names.exe, names.apk, names.json, names.sig];
  const sums = files.map((n) => {
    const digest = sha256(fs.readFileSync(path.join(out, n)));
    if (n === names.apk && digest !== latest.android.sha256) throw new Error('Packaged APK does not match the signed manifest');
    return `${digest}  ${n}\n`;
  }).join('');
  fs.writeFileSync(path.join(out, names.sums), sums);
  files.push(names.sums);
  // Kept here (not uploaded): the files this installer shipped, for hotfixes of this version (scripts/make-hotfix.js).
  const shipped = path.join(path.dirname(installer), `shipped-files-${tag}.json`);
  if (fs.existsSync(shipped)) fs.copyFileSync(shipped, path.join(out, path.basename(shipped)));
  else console.log(`WARNING: ${shipped} is missing, so hotfixes of ${tag} need --files instead of --changed`);

  console.log(`\nFastCompute ${tag} is ready in ${out}`);
  for (const n of files) console.log(`  ${n} (${fs.statSync(path.join(out, n)).size} bytes)`);
  console.log(`  hub: latest ${hub.latest}, oldest still working ${hub.min}; Android ${mobile.version} (code ${mobile.versionCode}, ${apk ? 'new APK' : 'unchanged APK'})`);
  console.log('  latest.json.sig verified with the app update key');
  const title = arg('--title') || `FastCompute ${tag}${/^0\./.test(version) ? ' (Alpha)' : ''}`;
  console.log('\nTo publish, run (with your own GitHub account):');
  console.log(`gh release create ${tag} ${files.map((n) => quote(path.join(out, n))).join(' ')} --repo ${REPO} --title "${title}" --notes-file ${quote(notesFile)}`);
}

try {
  main();
} catch (e) {
  console.error(`\nFAILED: ${e.message}`);
  process.exit(1);
}
