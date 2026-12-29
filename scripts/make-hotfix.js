'use strict';
// Makes a hotfix for a released version: an important fix that only changes files (no new installer). Installed apps of
// that version find it on the version's GitHub release, download it, check it, wait until nobody uses the PC (at most
// 1 hour) and restart to put it in (engine/hotfix.js, app/main/hotfix-boot.js). Only hotfixes marked critical are used.
//
//   node scripts\dev.mjs node scripts\make-hotfix.js --number <n> --notes <file> (--changed | --files a,b,c)
//        [--version <v>] [--not-critical] [--shipped <file>] [--out <dir>]
//
// --changed  every hotfixable file (engine/, app/ui/, app/shared/, support/) that differs from what that version's
//            installer shipped (shipped-files-V<v>.json, written by build-installer.js and copied by release.js).
//            A hotfix holds ALL changes since the release: a PC that missed hotfix 1 gets everything with hotfix 2.
// --notes    plain text for the "Important notice" (what was fixed, simple words, at most 1000 characters).
// Output: %LOCALAPPDATA%\FastCompute\hotfix-out\V<v>-hotfix-<n>: hotfix.json, hotfix.json.sig (signed with the update key,
// like latest.json) and one file per changed file. It prints the two gh commands that put them on the release: the
// files first, hotfix.json and its signature last (an app never sees a list whose files are not there yet).
// A hotfix can change or add files, not delete them, and never touches app/main, vendor, images or package.json.
// If the signing key has a passphrase (scripts\protect-signing-key.js), it is asked for, or read from
// FASTCOMPUTE_SIGNING_PASSPHRASE.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseHotfix, safeHotfixPath, ALLOWED_ROOTS } = require('../engine/hotfix');
const { UPDATE_PUBLIC_KEY_PEM } = require('../engine/update-key');
const { loadSigningKey } = require('./signing-key');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const KEYS = path.join(LOCAL, 'release-keys');
const REPO = 'Ishaanplaysz/FastCompute';
// Check individual path components so staging and explicit hotfix lists exclude the same files.
const isBuildJunk = (name) => /^(?:\.git|node_modules|__pycache__|graphify-out|test)$|^\.graphify_|\.log$/i.test(name);

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return null;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
};
const has = (name) => argv.includes(`--${name}`);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const quote = (p) => (/[\s"]/.test(p) ? `"${p}"` : p);

/** Every hotfixable file under dir as { "engine/x.js": { size, sha256 } }. */
function hotfixableFiles(dir) {
  const out = {};
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (isBuildJunk(e.name)) continue;
      if (e.isDirectory()) walk(a, r);
      else if (e.isFile() && safeHotfixPath(r)) {
        const buf = fs.readFileSync(a);
        out[r] = { size: buf.length, sha256: sha256(buf) };
      }
    }
  };
  for (const root of ALLOWED_ROOTS) {
    const abs = path.join(dir, ...root.split('/').filter(Boolean));
    if (fs.existsSync(abs)) walk(abs, root.replace(/\/$/, ''));
  }
  return out;
}

function main() {
  const version = opt('version') || JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const number = Number(opt('number'));
  if (!Number.isInteger(number) || number < 1 || number > 9999) throw new Error('--number must be 1 or more (one higher than the last hotfix)');
  const notesFile = opt('notes');
  if (!notesFile || !fs.existsSync(notesFile)) throw new Error('--notes <file> is needed: what was fixed, in simple words');
  const notes = fs.readFileSync(notesFile, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!notes || notes.length > 1000) throw new Error('the notes must be 1 to 1000 characters');

  let paths;
  if (has('changed')) {
    const shippedFile = opt('shipped') || [
      path.join(LOCAL, 'release', `V${version}`, `shipped-files-V${version}.json`),
      path.join(LOCAL, 'installer', 'output', `shipped-files-V${version}.json`),
    ].find((f) => fs.existsSync(f));
    if (!shippedFile) throw new Error(`no shipped-files-V${version}.json: --changed needs the list the V${version} installer was built with (or use --files)`);
    const shipped = JSON.parse(fs.readFileSync(shippedFile, 'utf8'));
    if (shipped.version !== version) throw new Error(`${shippedFile} is for V${shipped.version}, not V${version}`);
    const now = hotfixableFiles(ROOT);
    paths = Object.keys(now).filter((p) => !shipped.files[p] || shipped.files[p].sha256 !== now[p].sha256).sort();
    const gone = Object.keys(shipped.files).filter((p) => !now[p]);
    if (gone.length) console.log(`WARNING: a hotfix can not delete files; these stay as shipped: ${gone.join(', ')}`);
    console.log(`changed since the V${version} installer (${path.basename(shippedFile)}): ${paths.length} file(s)`);
  } else if (opt('files')) {
    paths = opt('files').split(',').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  } else throw new Error('say which files: --changed (everything changed since the release) or --files a,b,c');
  if (!paths.length) throw new Error('there is nothing to put in a hotfix: no file changed');
  for (const p of paths) {
    if (!safeHotfixPath(p)) throw new Error(`${p} can not be in a hotfix (only ${ALLOWED_ROOTS.join(', ')})`);
    if (p.split('/').some(isBuildJunk)) throw new Error(`${p} is excluded from the installer and hotfixes`);
    if (!fs.existsSync(path.join(ROOT, ...p.split('/')))) throw new Error(`${p} does not exist`);
  }

  const out = path.resolve(opt('out') || path.join(LOCAL, 'hotfix-out', `V${version}-hotfix-${number}`));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const files = paths.map((p, i) => {
    const buf = fs.readFileSync(path.join(ROOT, ...p.split('/')));
    const asset = `hf${number}-${i + 1}-${path.basename(p).replace(/[^A-Za-z0-9._-]/g, '_')}`.slice(0, 100);
    fs.writeFileSync(path.join(out, asset), buf);
    return { path: p, size: buf.length, sha256: sha256(buf), asset };
  });
  const critical = !has('not-critical');
  const hotfix = { app: 'FastCompute', version, number, critical, released: new Date().toISOString(), notes, files };
  if (!parseHotfix(hotfix, version)) throw new Error('the app would not accept this hotfix.json (too many or too big files?)');

  const json = Buffer.from(`${JSON.stringify(hotfix, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(out, 'hotfix.json'), json);
  const privateFile = path.join(KEYS, 'update-signing-private.pem');
  if (!fs.existsSync(privateFile)) throw new Error(`${privateFile} is missing (restore release-keys from your backup)`);
  const sig = crypto.sign('sha256', json, loadSigningKey(privateFile)).toString('base64');
  fs.writeFileSync(path.join(out, 'hotfix.json.sig'), sig);
  // Checked with the key built into the app, exactly as the app checks it.
  if (!crypto.verify('sha256', fs.readFileSync(path.join(out, 'hotfix.json')), UPDATE_PUBLIC_KEY_PEM, Buffer.from(sig, 'base64'))) {
    throw new Error('hotfix.json.sig does not verify with the key in engine/update-key.js: is this the right signing key?');
  }

  console.log(`\nHotfix ${number} for V${version} (${critical ? 'critical: installed apps put it in by themselves' : 'NOT critical: apps ignore it'}) is ready in ${out}`);
  for (const f of files) console.log(`  ${f.path} (${f.size} bytes) -> ${f.asset}`);
  console.log(`\nNotes (the "Important notice"):\n${notes.split('\n').map((l) => `  ${l}`).join('\n')}`);
  console.log('\nTo publish it, run these two commands in this order (with your own GitHub account):');
  console.log(`gh release upload V${version} ${files.map((f) => quote(path.join(out, f.asset))).join(' ')} --repo ${REPO} --clobber`);
  console.log(`gh release upload V${version} ${quote(path.join(out, 'hotfix.json'))} ${quote(path.join(out, 'hotfix.json.sig'))} --repo ${REPO} --clobber`);
}

module.exports = { hotfixableFiles, isBuildJunk };

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`\nFAILED: ${e.message}`);
    process.exit(1);
  }
}
