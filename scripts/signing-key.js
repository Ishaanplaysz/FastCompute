'use strict';
// Opens the update signing key (release-keys\update-signing-private.pem) for release.js and make-hotfix.js.
// The key can be protected with a passphrase (scripts\protect-signing-key.js): then the passphrase comes from the
// FASTCOMPUTE_SIGNING_PASSPHRASE environment variable, or it is asked for (typing is not shown).
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const PASSPHRASE_ENV = 'FASTCOMPUTE_SIGNING_PASSPHRASE';

const isProtected = (pem) => /-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type: 4,ENCRYPTED/.test(pem);

// Asks in the console without showing what is typed (PowerShell's Read-Host -AsSecureString shows * instead). The answer
// comes back on PowerShell's error stream, so the * it prints never mix with it.
function askHidden(question) {
  if (!process.stdin.isTTY) throw new Error(`no console to ask for the passphrase: set ${PASSPHRASE_ENV}`);
  process.stderr.write(question);
  const script = '$s = Read-Host -AsSecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); '
    + 'try { [Console]::Error.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } '
    + 'finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error('could not ask for the passphrase');
  return r.stderr.replace(/\r?\n$/, '');
}

/** The private key in `file`, opened with the passphrase if it has one. */
function loadSigningKey(file) {
  const pem = fs.readFileSync(file, 'utf8');
  if (!isProtected(pem)) return crypto.createPrivateKey(pem);
  const passphrase = process.env[PASSPHRASE_ENV] || askHidden('Passphrase of the update signing key: ');
  try {
    return crypto.createPrivateKey({ key: pem, passphrase });
  } catch {
    throw new Error('wrong passphrase for the update signing key');
  }
}

module.exports = { loadSigningKey, askHidden, isProtected, PASSPHRASE_ENV };
