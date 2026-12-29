'use strict';
// Smoke test of an Ubuntu Server image (V0.0.2.1 "Desktop or Server?"): builds it if needed (engine/vm/ubuntu-image.js
// systemFor(os, 'server')) and boots it once the way a rental does (engine/vm/minipc.js): SSH as fc works, there is no
// desktop at all, the encrypted data disk works and there is no direct internet. Prints PASS/FAIL per check.
//   $env:FASTCOMPUTE_IMAGES = "$env:LOCALAPPDATA\FastCompute\test\server-image-test"   (a test folder, never the app's)
//   node scripts/dev.mjs node scripts/server-image-smoke.js [--os ubuntu2604|ubuntu2610|ubuntu] [--ram 2] [--verbose]
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('ssh2');
const paths = require('../engine/vm/paths');
const { systemFor } = require('../engine/vm/ubuntu-image');
const { MiniPC } = require('../engine/vm/minipc');
const { newSshKey } = require('../engine/identity');

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const OS = opt('--os', 'ubuntu2604');
const RAM_GB = Math.min(4, Number(opt('--ram', 2)) || 2); // never more than 4 GB here
const verbose = argv.includes('--verbose');
const PASS = 'correct horse battery staple';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  (${detail})` : ''}`);
}

function connect(port, username, privateKey) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => resolve(c));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port, username, privateKey, readyTimeout: 30_000, hostVerifier: () => true });
  });
}

function exec(client, command, { stdin, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${command}`)), timeoutMs);
    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }
      let stdout = '';
      let stderr = '';
      let code = null;
      stream.on('data', (d) => { stdout += d; });
      stream.stderr.on('data', (d) => { stderr += d; });
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => {
        clearTimeout(timer);
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      if (stdin !== undefined) stream.end(stdin);
      else stream.end();
    });
  });
}

async function main() {
  if (!process.env.FASTCOMPUTE_IMAGES) throw new Error('set FASTCOMPUTE_IMAGES to a test folder first');
  const sys = systemFor(OS, 'server');
  const t0 = Date.now();
  const image = await sys.ensure({ log: (l) => verbose && console.log(`  ${l}`) });
  const meta = JSON.parse(fs.readFileSync(image.replace(/\.qcow2$/, '.json'), 'utf8'));
  check(`${sys.name} image ready`, fs.existsSync(image),
    `${path.basename(image)}, ${(fs.statSync(image).size / 2 ** 20).toFixed(0)} MiB, ${meta.packages?.length || '?'} packages, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const has = (name) => (meta.packages || []).some((p) => String(p).startsWith(`${name}-`));
  const desktopPackages = ['xfce4-session', 'tigervnc-standalone-server', 'firefox', 'xfwm4', 'gdebi'];
  check('no desktop packages in the image', !desktopPackages.some(has),
    desktopPackages.map((p) => `${p}: ${has(p) ? 'yes' : 'no'}`).join(', '));

  const renter = newSshKey('server-smoke-renter');
  const fcnet = newSshKey('server-smoke-fcnet');
  const id = `server-smoke-${Date.now()}`;
  const dir = path.join(paths.imagesDir(), 'vms', id);
  const vm = new MiniPC({
    id, dir, cores: 2, ramGb: RAM_GB, diskGb: 4, renterKey: renter.public, fcnetKey: fcnet.public, accel: 'auto',
    baseImage: () => sys.ensure({}), bootTimeoutMs: 420_000,
    log: (line) => { if (verbose) console.log(`  ${line}`); },
  });
  let fc;
  try {
    await vm.start();
    check('boot to SSH banner', vm.state === 'running', `${(vm.bootMs / 1000).toFixed(1)} s, accel=${vm.accelUsed}, ${RAM_GB} GB RAM`);
    fc = await connect(vm.sshPort, 'fc', renter.private);
    let r = await exec(fc, 'id -un; hostname; . /etc/os-release; echo "$PRETTY_NAME"');
    check('ssh as fc', r.code === 0 && r.stdout.startsWith('fc\nminipc'), r.stdout.replace(/\n/g, ' | '));
    r = await exec(fc, 'for c in Xvnc startxfce4 firefox fc-desktop xfwm4 gdebi-gtk; do command -v $c >/dev/null && echo "$c"; done; echo end');
    check('no desktop (no Xvnc, XFCE, Firefox, GDebi or fc-desktop)', r.stdout === 'end', r.stdout.replace(/\n/g, ' '));
    r = await exec(fc, 'grep -c "no desktop" /etc/motd || true');
    check('the welcome text says Ubuntu Server', r.stdout.trim() === '1', `motd lines: ${r.stdout}`);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: `${PASS}\n` });
    check('fc-unlock on a blank disk -> formatted', r.code === 0 && r.stdout === 'formatted', r.stdout || r.stderr);
    r = await exec(fc, 'echo server-smoke > ~/data/hello.txt && sync && cat ~/data/hello.txt');
    check('write to the encrypted data disk', r.stdout === 'server-smoke', r.stdout);
    r = await exec(fc, "curl --noproxy '*' -s -m 5 -o /dev/null http://1.1.1.1/; echo $?; curl --noproxy '*' -s -m 5 -o /dev/null http://10.0.2.2/; echo $?");
    const [rc1, rc2] = r.stdout.split('\n');
    check('no direct internet (1.1.1.1, 10.0.2.2 blocked)', rc1 !== '0' && rc2 !== '0', `curl exit ${rc1}, ${rc2}`);
    r = await exec(fc, 'free -m | awk "/Mem:/ {print \\$3}"; systemctl is-system-running || true');
    check('it runs (memory used, systemd state)', r.code === 0, r.stdout.replace(/\n/g, ' MB used, '));
  } catch (e) {
    check('no errors', false, e.message.split('\n')[0]);
  } finally {
    try { fc?.end(); } catch { /* closed */ }
    await vm.destroy().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.log(`FAIL  ${e.message}`);
  process.exit(1);
});
