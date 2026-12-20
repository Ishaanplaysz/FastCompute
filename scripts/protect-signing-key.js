'use strict';
// Protects the update signing key with a passphrase, so a program that can only READ files on this PC (for example a
// program running with low rights) can not use the key to sign updates or hotfixes.
//
//   node scripts\dev.mjs node scripts\protect-signing-key.js [--key <file>]
//
// Asks for a new passphrase twice (typing is not shown; FASTCOMPUTE_SIGNING_PASSPHRASE is used instead when it is set),
// checks the protected key opens again and is the same key, keeps the old unprotected file as
// update-signing-private.unprotected-backup-<time>.pem next to it, and then replaces the key file with the protected one
// (encrypted PKCS#8, AES-256). release.js and make-hotfix.js then ask for the passphrase (or read it from
// FASTCOMPUTE_SIGNING_PASSPHRASE). Move the backup to your offline key backup and delete it from this PC afterwards.
// Default key: %LOCALAPPDATA%\FastCompute\release-keys\update-signing-private.pem.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { askHidden, isProtected, PASSPHRASE_ENV } = require('./signing-key');

const MIN_LENGTH = 12;

function main() {
  const at = process.argv.indexOf('--key');
  const file = at >= 0 && process.argv[at + 1]
    ? path.resolve(process.argv[at + 1])
    : path.join(process.env.LOCALAPPDATA, 'FastCompute', 'release-keys', 'update-signing-private.pem');
  if (!fs.existsSync(file)) throw new Error(`${file} is missing`);
  const pem = fs.readFileSync(file, 'utf8');
  if (isProtected(pem)) {
    console.log(`${file} already has a passphrase. Nothing was changed.`);
    return;
  }
  const key = crypto.createPrivateKey(pem);

  let passphrase = process.env[PASSPHRASE_ENV];
  if (!passphrase) {
    passphrase = askHidden(`New passphrase (at least ${MIN_LENGTH} characters, for example 4 random words): `);
    process.stderr.write('\n');
    const again = askHidden('Type the same passphrase again: ');
    process.stderr.write('\n');
    if (again !== passphrase) throw new Error('the two passphrases are not the same. Nothing was changed.');
  }
  if (passphrase.length < MIN_LENGTH) throw new Error(`the passphrase must have at least ${MIN_LENGTH} characters. Nothing was changed.`);

  const protectedPem = key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  // It must open again with the passphrase and be the very same key.
  const spki = (k) => crypto.createPublicKey(k).export({ type: 'spki', format: 'der' });
  if (!spki(crypto.createPrivateKey({ key: protectedPem, passphrase })).equals(spki(key))) {
    throw new Error('the protected key did not open as the same key. Nothing was changed.');
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const backup = path.join(path.dirname(file), `update-signing-private.unprotected-backup-${stamp}.pem`);
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const tmp = `${file}.new`;
  fs.writeFileSync(tmp, protectedPem, { flag: 'wx' });
  fs.renameSync(tmp, file);
  console.log(`${file} now has a passphrase.`);
  console.log(`The old key without a passphrase is in ${backup}:`);
  console.log('move it to your offline key backup (with the passphrase written down somewhere safe), then delete it from this PC.');
}

try {
  main();
} catch (e) {
  console.error(`protect-signing-key: ${e.message}`);
  process.exit(1);
}
