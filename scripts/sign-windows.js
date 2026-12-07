'use strict';
// Signs a Windows program (FastCompute.exe, the installer and its uninstaller) with the FastCompute code-signing
// certificate, using PowerShell's Set-AuthenticodeSignature (signtool.exe is not needed).
//
//   node scripts\dev.mjs node scripts\sign-windows.js <file>        sign <file>, then check the signature
//   node scripts\dev.mjs node scripts\sign-windows.js --status      prints {"configured":true|false,"mode":...}
//   node scripts\dev.mjs node scripts\sign-windows.js --self-test   signs a copy of whoami.exe with a throwaway certificate
//
// The certificate details live in %LOCALAPPDATA%\FastCompute\release-keys\windows-signing.json (never in git):
//   { "mode": "pfx", "pfxFile": "C:\\keys\\codesign.pfx", "passwordEnv": "FC_SIGN_PASSWORD", "timestampUrl": "http://timestamp.digicert.com" }
//   { "mode": "store", "thumbprint": "<certificate thumbprint in Cert:\\CurrentUser\\My>", "timestampUrl": "http://timestamp.digicert.com" }
// "passwordEnv" names the environment variable that holds the .pfx password. Passwords are never printed.
// FASTCOMPUTE_SIGNING_CONFIG=<file> uses another settings file, and "testCertificate": true in it accepts a
// self-signed test certificate (only for checking the build; never for a release).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const KEYS = path.join(process.env.LOCALAPPDATA || os.homedir(), 'FastCompute', 'release-keys');
const CONFIG = process.env.FASTCOMPUTE_SIGNING_CONFIG || path.join(KEYS, 'windows-signing.json');

// The signing settings, or null when no certificate is set up. Throws when the settings file is broken.
function readConfig() {
  if (!fs.existsSync(CONFIG)) return null;
  const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  if (c.mode === 'pfx') {
    if (!c.pfxFile) throw new Error(`${CONFIG}: "pfxFile" is missing`);
    if (!fs.existsSync(c.pfxFile)) throw new Error(`${CONFIG}: the .pfx file ${c.pfxFile} does not exist`);
  } else if (c.mode === 'store') {
    if (!/^[0-9a-f]{40}$/i.test(String(c.thumbprint || '').replace(/\s/g, ''))) throw new Error(`${CONFIG}: "thumbprint" must be the certificate's 40-character thumbprint`);
  } else {
    throw new Error(`${CONFIG}: "mode" must be "pfx" or "store"`);
  }
  return c;
}

function status() {
  try {
    const c = readConfig();
    return c ? { configured: true, mode: c.mode, ...(c.testCertificate === true ? { testCertificate: true } : {}) } : { configured: false, mode: null };
  } catch (e) {
    return { configured: false, mode: null, error: e.message };
  }
}

function powershell(script, env) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
  });
  if (r.error) throw r.error;
  return r;
}

// Inputs come in through environment variables, so paths with spaces or quotes need no escaping.
const SIGN_PS = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $file = $env:FCSIGN_FILE
  if ($env:FCSIGN_MODE -eq 'pfx') {
    $flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::UserKeySet
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($env:FCSIGN_PFX, $env:FCSIGN_PASSWORD, $flags)
  } else {
    $thumb = $env:FCSIGN_THUMBPRINT
    $cert = Get-Item -LiteralPath ('Cert:\CurrentUser\My\' + $thumb) -ErrorAction SilentlyContinue
    if (-not $cert) { $cert = Get-Item -LiteralPath ('Cert:\LocalMachine\My\' + $thumb) -ErrorAction SilentlyContinue }
    if (-not $cert) { throw "certificate $thumb is not in Cert:\CurrentUser\My or Cert:\LocalMachine\My" }
  }
  if (-not $cert.HasPrivateKey) { throw 'the certificate has no private key on this PC' }
  $a = @{ FilePath = $file; Certificate = $cert; HashAlgorithm = 'SHA256' }
  if ($env:FCSIGN_TIMESTAMP) { $a.TimestampServer = $env:FCSIGN_TIMESTAMP }
  $r = Set-AuthenticodeSignature @a
  # The signature inside the file. (Get-AuthenticodeSignature can report a Windows catalog signature instead, for
  # copies of Windows' own programs.)
  $embedded = $null
  try { $embedded = [System.Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($file).GetCertHashString() } catch { }
  $s = Get-AuthenticodeSignature -LiteralPath $file
  $out = [ordered]@{
    status = [string]$s.Status
    message = [string]$s.StatusMessage
    signer = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }
    signerThumbprint = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { $null }
    setStatus = [string]$r.Status
    setMessage = [string]$r.StatusMessage
    setThumbprint = if ($r.SignerCertificate) { $r.SignerCertificate.Thumbprint } else { $null }
    embeddedThumbprint = $embedded
    wantedThumbprint = $cert.Thumbprint
    wantedSubject = $cert.Subject
    timestamped = [bool]$s.TimeStamperCertificate
  }
  Write-Output ('FCSIGN ' + ($out | ConvertTo-Json -Compress))
} catch {
  Write-Output ('FCSIGN ' + (@{ error = $_.Exception.Message } | ConvertTo-Json -Compress))
  exit 1
}
`;

function parseResult(r) {
  const line = String(r.stdout || '').split(/\r?\n/).reverse().find((l) => l.startsWith('FCSIGN '));
  if (!line) throw new Error(`PowerShell gave no result (exit ${r.status}): ${String(r.stderr || '').trim().slice(0, 500)}`);
  return JSON.parse(line.slice(7));
}

// Signs `file` and checks the signature. allowUntrusted: a self-signed test certificate (Windows does not trust it).
function signFile(file, config = readConfig(), { allowUntrusted = config ? config.testCertificate === true : false } = {}) {
  if (!config) throw new Error(`no code-signing certificate is set up (${CONFIG} is missing; see RELEASING.md)`);
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`${abs} does not exist`);
  const env = {
    FCSIGN_FILE: abs,
    FCSIGN_MODE: config.mode,
    FCSIGN_PFX: config.mode === 'pfx' ? config.pfxFile : '',
    FCSIGN_PASSWORD: config.mode === 'pfx' && config.passwordEnv ? process.env[config.passwordEnv] || '' : '',
    FCSIGN_THUMBPRINT: config.mode === 'store' ? String(config.thumbprint).replace(/\s/g, '').toUpperCase() : '',
    FCSIGN_TIMESTAMP: config.timestampUrl || '',
  };
  if (config.mode === 'pfx' && config.passwordEnv && !env.FCSIGN_PASSWORD) throw new Error(`the environment variable ${config.passwordEnv} (the .pfx password) is not set`);
  const res = parseResult(powershell(SIGN_PS, env));
  if (res.error) throw new Error(`signing ${path.basename(abs)} failed: ${res.error}`);
  const name = path.basename(abs);
  if (!res.embeddedThumbprint || res.embeddedThumbprint.toUpperCase() !== res.wantedThumbprint.toUpperCase()) {
    throw new Error(`${name} does not carry the signature after signing (${res.setStatus}: ${res.setMessage})`);
  }
  if (res.signerThumbprint !== res.wantedThumbprint) {
    throw new Error(`${name} carries the signature, but Windows reports another one (${res.status}: ${res.message}), as for a copy of a Windows program`);
  }
  res.signer = res.wantedSubject;
  if (res.status !== 'Valid' && !(allowUntrusted && ['UnknownError', 'NotTrusted'].includes(res.status))) {
    throw new Error(`the signature on ${name} is not valid: ${res.status} (${res.message})`);
  }
  if (config.timestampUrl && !res.timestamped) throw new Error(`${name} was signed but not timestamped (is ${config.timestampUrl} reachable?)`);
  return res;
}

const SELF_TEST_NEW_PS = String.raw`
$ErrorActionPreference = 'Stop'
$c = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=FastCompute signing self-test (delete me)' -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddDays(1)
Write-Output ('FCSIGN ' + (@{ thumbprint = $c.Thumbprint } | ConvertTo-Json -Compress))
`;

// Removes the throwaway certificate (and its private key) from every CurrentUser store it landed in, except Root
// (it is never added there, and removing from Root would pop up a question).
const SELF_TEST_REMOVE_PS = String.raw`
$ErrorActionPreference = 'Stop'
$t = $env:FCSIGN_THUMBPRINT
$left = @()
foreach ($store in Get-ChildItem 'Cert:\CurrentUser' | Where-Object { $_.Name -ne 'Root' }) {
  foreach ($c in @(Get-ChildItem -LiteralPath ('Cert:\CurrentUser\' + $store.Name) | Where-Object { $_.Thumbprint -eq $t })) {
    Remove-Item -LiteralPath ('Cert:\CurrentUser\' + $store.Name + '\' + $t) -DeleteKey -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ('Cert:\CurrentUser\' + $store.Name + '\' + $t) -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath ('Cert:\CurrentUser\' + $store.Name + '\' + $t)) { $left += $store.Name }
  }
}
Write-Output ('FCSIGN ' + (@{ left = $left } | ConvertTo-Json -Compress))
`;

function selfTest() {
  const dir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'FastCompute', 'test', `sign-self-test-${process.pid}`);
  const exe = path.join(dir, 'whoami-copy.exe');
  let thumbprint = null;
  let ok = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // whoami.exe is in a Windows catalog, so Windows would report the catalog signature for an exact copy. One changed
    // letter in its "This program cannot be run in DOS mode" text makes it a file that only our signature covers.
    const buf = fs.readFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'));
    const at = buf.indexOf('This program cannot be run in DOS mode');
    if (at < 0) throw new Error('whoami.exe has an unexpected layout');
    buf[at] = 't'.charCodeAt(0);
    fs.writeFileSync(exe, buf);
    thumbprint = parseResult(powershell(SELF_TEST_NEW_PS, {})).thumbprint;
    if (!thumbprint) throw new Error('could not make a test certificate');
    console.log(`made a throwaway code-signing certificate ${thumbprint} in Cert:\\CurrentUser\\My`);
    const res = signFile(exe, { mode: 'store', thumbprint }, { allowUntrusted: true });
    console.log(`signed ${exe}`);
    console.log(`  signature inside the file: ${res.embeddedThumbprint} (the test certificate)`);
    console.log(`  Get-AuthenticodeSignature: ${res.status} (expected UnknownError or NotTrusted: the test certificate is self-signed)`);
    console.log(`  signer: ${res.signer}`);
    ok = true;
  } catch (e) {
    console.error(`self-test FAILED: ${e.message}`);
  } finally {
    if (thumbprint) {
      try {
        const left = parseResult(powershell(SELF_TEST_REMOVE_PS, { FCSIGN_THUMBPRINT: thumbprint })).left || [];
        if (left.length) {
          ok = false;
          console.error(`could not delete the test certificate from: ${[].concat(left).join(', ')}`);
        } else console.log('deleted the test certificate');
      } catch (e) {
        ok = false;
        console.error(`could not delete the test certificate ${thumbprint}: ${e.message}`);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (fs.existsSync(dir)) {
      ok = false;
      console.error(`could not delete ${dir}`);
    } else console.log('deleted the test files');
  }
  console.log(ok ? 'SELF-TEST PASSED: Set-AuthenticodeSignature signing works on this PC' : 'SELF-TEST FAILED');
  return ok;
}

function main() {
  const arg = process.argv[2];
  if (arg === '--status') {
    console.log(JSON.stringify(status()));
    return 0;
  }
  if (arg === '--self-test') return selfTest() ? 0 : 1;
  if (!arg || arg.startsWith('--')) {
    console.error('usage: sign-windows.js <file> | --status | --self-test');
    return 2;
  }
  try {
    const res = signFile(arg);
    console.log(`signed ${path.resolve(arg)} (${res.signer}${res.timestamped ? ', timestamped' : ''})`);
    return 0;
  } catch (e) {
    console.error(`SIGNING FAILED: ${e.message}`);
    return 1;
  }
}

module.exports = { CONFIG, readConfig, status, signFile };

if (require.main === module) process.exitCode = main();
