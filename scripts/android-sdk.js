'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

function newestBuildTools() {
  const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')].filter(Boolean);
  for (const root of roots) {
    const dir = path.join(root, 'build-tools');
    if (!fs.existsSync(dir)) continue;
    const versions = fs.readdirSync(dir).filter((v) => fs.existsSync(path.join(dir, v, 'lib', 'apksigner.jar')))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (versions.length) return path.join(dir, versions[0]);
  }
  throw new Error('Android SDK build-tools with apksigner were not found.');
}

function apkBadging(tools, apk) {
  const aapt = path.join(tools, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
  return execFileSync(aapt, ['dump', 'badging', '--include-meta-data', apk], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/);
}

function apksigner(tools, argv, env = {}) {
  const candidates = [
    process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    'C:\\Program Files\\Android\\Android Studio\\jbr\\bin\\java.exe',
  ].filter(Boolean);
  const java = candidates.find((p) => fs.existsSync(p)) || 'java';
  const r = spawnSync(java, ['-jar', path.join(tools, 'lib', 'apksigner.jar'), ...argv], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true,
  });
  if (r.error) throw r.error;
  return r;
}

function certDigest(tools, apk) {
  const r = apksigner(tools, ['verify', '--print-certs', apk]);
  const digests = [...r.stdout.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f]{64})\s*$/gim)];
  if (r.status !== 0 || digests.length !== 1) throw new Error(`Could not verify a single APK signer for ${apk}: ${r.stderr.trim()}`);
  return digests[0][1].toLowerCase();
}

module.exports = { newestBuildTools, apkBadging, apksigner, certDigest };
