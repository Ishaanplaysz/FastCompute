'use strict';
// Gets a FastCompute release ready for GitHub: the Windows installer, the Android app, latest.json (what the app's
// updater reads), latest.json.sig (its signature) and SHA256SUMS.txt. It does not upload anything: it prints the
// `gh release create` command for the owner to run.
//
//   node scripts\dev.mjs node scripts\release.js [--installer <exe>] [--apk <apk>] [--notes <file>] [--out <dir>]
//        [--title <release title>]   (default "FastCompute V<version>", plus " (Alpha)" while the version is 0.x)
//
// Defaults: installer %LOCALAPPDATA%\FastCompute\installer\output\FastCompute-Setup-V<version>.exe, the release APK
// FastCompute-V<version>.apk (skipped with a warning if there is none), notes release-notes\V<version>.txt, output
// %LOCALAPPDATA%\FastCompute\release\V<version>. latest.json is signed (ECDSA P-256, SHA-256, base64 DER) with
// %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem; the key is never copied or printed.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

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

// a.b.c.d -> a*1000000 + b*10000 + c*100 + d, the same as android/app/build.gradle.kts.
function versionCode(v) {
  const p = v.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0) || p.slice(1).some((n) => n > 99)) {
    throw new Error(`version ${v} must be a.b.c.d with b, c and d from 0 to 99`);
  }
  return p[0] * 1000000 + p[1] * 10000 + p[2] * 100 + p[3];
}

// The Release block of supabase/setup.sql: insert into public.hub_meta (...) values (1, <hub>, '<latest>', '<min>', ...).
function hubRelease() {
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'setup.sql'), 'utf8');
  const m = /insert\s+into\s+public\.hub_meta\s*\([^)]*\)\s*values\s*\(\s*1\s*,\s*(\d+)\s*,\s*'([^']*)'\s*,\s*'([^']*)'/i.exec(sql);
  if (!m) throw new Error('supabase/setup.sql has no Release block (insert into public.hub_meta ... values (1, ...))');
  return { hub: Number(m[1]), latest: m[2], min: m[3] };
}

// The release APK Gradle made for this version (FastCompute-V<version>.apk), newest first.
function findApk(version) {
  const dirs = [
    path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release'),
    path.join(LOCAL, 'android-build', 'app', 'outputs', 'apk', 'release'), // where this repo's Gradle build puts it
  ];
  const apks = dirs.filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((f) => /\.apk$/i.test(f)).map((f) => path.join(d, f)))
    .map((f) => ({ f, t: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const exact = apks.find((a) => path.basename(a.f).toLowerCase() === `fastcompute-v${version}.apk`.toLowerCase());
  if (!exact && apks.length) console.log(`WARNING: found ${apks[0].f}, but not FastCompute-V${version}.apk (use --apk to pick one)`);
  return exact ? exact.f : null;
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = `V${version}`;
  const code = versionCode(version);

  const hub = hubRelease();
  if (hub.latest !== version) {
    throw new Error(`supabase/setup.sql's Release block says latest_app '${hub.latest}', but package.json is ${version}.\n` +
      `  Update the Release block first: latest_app = '${version}', min_app = the first version of its big Alpha series.`);
  }
  if (hub.min === hub.latest) console.log(`NOTE: min_app is ${hub.min} too (a new big Alpha series), so apps before ${version} must update at once`);

  const installer = arg('--installer') || path.join(LOCAL, 'installer', 'output', `FastCompute-Setup-${tag}.exe`);
  if (!fs.existsSync(installer)) throw new Error(`${installer} does not exist: build it with node scripts\\dev.mjs node scripts\\build-installer.js`);

  let apk = arg('--apk');
  if (apk && !fs.existsSync(apk)) throw new Error(`${apk} does not exist`);
  if (!apk) apk = findApk(version);
  if (apk) {
    const gradle = fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle.kts'), 'utf8');
    const g = /val appVersion = "([^"]+)"/.exec(gradle);
    if (g && g[1] !== version) throw new Error(`android/app/build.gradle.kts has appVersion "${g[1]}", but package.json is ${version}: bump it and build the APK again`);
  } else console.log(`WARNING: no FastCompute-V${version}.apk release build found, so this release has no Android app`);

  const notesFile = arg('--notes') || path.join(ROOT, 'release-notes', `${tag}.txt`);
  if (!fs.existsSync(notesFile)) throw new Error(`${notesFile} does not exist: write the release notes first`);
  const notes = fs.readFileSync(notesFile, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  // The apps show at most 4000 characters of "What's new" (engine/updater.js MAX_NOTES): longer notes get cut off.
  if (notes.length > 4000) throw new Error(`${notesFile} is ${notes.length} characters: the apps show at most 4000, so make it shorter`);

  const privateFile = path.join(KEYS, 'update-signing-private.pem');
  const publicFile = path.join(KEYS, 'update-signing-public.pem');
  for (const f of [privateFile, publicFile]) if (!fs.existsSync(f)) throw new Error(`${f} is missing (restore release-keys from your backup)`);

  const out = arg('--out') || path.join(LOCAL, 'release', tag);
  fs.mkdirSync(out, { recursive: true });
  const names = { exe: `FastCompute-Setup-${tag}.exe`, apk: `FastCompute-${tag}.apk`, json: 'latest.json', sig: 'latest.json.sig', sums: 'SHA256SUMS.txt' };
  for (const n of Object.values(names)) fs.rmSync(path.join(out, n), { force: true });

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
  };
  if (apk) latest.android = { ...asset(apk, names.apk), versionCode: code };

  const json = Buffer.from(`${JSON.stringify(latest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(out, names.json), json);
  const signature = crypto.sign('sha256', json, crypto.createPrivateKey(fs.readFileSync(privateFile))).toString('base64');
  fs.writeFileSync(path.join(out, names.sig), signature);

  // Check what was written, with the public key the app has.
  const written = fs.readFileSync(path.join(out, names.json));
  const sig = Buffer.from(fs.readFileSync(path.join(out, names.sig), 'utf8'), 'base64');
  if (!crypto.verify('sha256', written, crypto.createPublicKey(fs.readFileSync(publicFile)), sig)) {
    throw new Error('latest.json.sig does not verify with update-signing-public.pem: are the two keys a pair?');
  }

  const files = [names.exe, ...(apk ? [names.apk] : []), names.json, names.sig];
  const sums = files.map((n) => `${sha256(fs.readFileSync(path.join(out, n)))}  ${n}\n`).join('');
  fs.writeFileSync(path.join(out, names.sums), sums);
  files.push(names.sums);
  // Kept here (not uploaded): the files this installer shipped, for hotfixes of this version (scripts/make-hotfix.js).
  const shipped = path.join(path.dirname(installer), `shipped-files-${tag}.json`);
  if (fs.existsSync(shipped)) fs.copyFileSync(shipped, path.join(out, path.basename(shipped)));
  else console.log(`WARNING: ${shipped} is missing, so hotfixes of ${tag} need --files instead of --changed`);

  console.log(`\nFastCompute ${tag} is ready in ${out}`);
  for (const n of files) console.log(`  ${n} (${fs.statSync(path.join(out, n)).size} bytes)`);
  console.log(`  hub: latest ${hub.latest}, oldest still working ${hub.min}${apk ? `, Android versionCode ${code}` : ''}`);
  console.log('  latest.json.sig verified with update-signing-public.pem');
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
