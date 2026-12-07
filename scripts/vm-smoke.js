'use strict';
// End-to-end smoke test of the mini-PC module (engine/vm).
//   node scripts/dev.mjs node scripts/vm-smoke.js [--accel auto|whpx|tcg] [--verbose] [--keep]
// Boots a throw-away mini-PC, checks SSH, the encrypted data disk, encrypted
// swap, network isolation, the filtering proxy, fcnet's restrictions, stats,
// graceful stop/restart and destroy. Prints PASS/FAIL per check.

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('ssh2');
const paths = require('../engine/vm/paths');
const { ensureBaseImage } = require('../engine/vm/base-image');
const { MiniPC } = require('../engine/vm/minipc');
const { newSshKey } = require('../engine/identity');
const { NetProxy } = require('../engine/vm/netproxy');

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const accel = opt('--accel') || 'auto';
const verbose = argv.includes('--verbose');
const keep = argv.includes('--keep');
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

const expectError = (fn) => new Promise((resolve) => {
  try {
    fn((err) => resolve(err || null));
  } catch (err) {
    resolve(err);
  }
});

async function main() {
  const tAll = Date.now();
  const t0 = Date.now();
  const base = await ensureBaseImage({ onProgress: (pct, text) => console.log(`  base image ${pct}% ${text}`) });
  check('base image ready', fs.existsSync(base), `${(fs.statSync(base).size / 2 ** 20).toFixed(1)} MiB, ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const renter = newSshKey('smoke-renter');
  const fcnet = newSshKey('smoke-fcnet');
  const id = `smoke-${Date.now()}`;
  const dir = path.join(paths.appDataDir(), 'vms', id);
  const vm = new MiniPC({
    id, dir, cores: 2, ramGb: 1, diskGb: 2, renterKey: renter.public, fcnetKey: fcnet.public, accel,
    log: (line) => { if (verbose) console.log(`  ${line}`); },
  });
  const states = [];
  vm.on('state', (s) => states.push(s));
  const proxy = new NetProxy({ allow: () => true, upstream: () => ({ type: 'direct' }), log: (l) => verbose && console.log(`  ${l}`) });
  let fc;
  try {
    await vm.start();
    const boot1 = vm.bootMs;
    check('boot to SSH banner', vm.state === 'running', `${(boot1 / 1000).toFixed(1)} s, accel=${vm.accelUsed}, port ${vm.sshPort}`);

    fc = await connect(vm.sshPort, 'fc', renter.private);
    let r = await exec(fc, 'id -un; hostname; uname -sr; cat /proc/swaps; cat /sys/block/dm-*/dm/uuid 2>/dev/null');
    check('ssh as fc', r.code === 0 && r.stdout.startsWith('fc\nminipc'), r.stdout.split('\n').slice(0, 3).join(' | '));
    const swapLine = (r.stdout.split('\n').find((l) => /^\/dev\/(mapper\/fcswap|dm-\d+)\s+partition/.test(l)) || '').replace(/\s+/g, ' ');
    check('encrypted swap active (dm-crypt plain, random key)', swapLine && /CRYPT-PLAIN-fcswap/.test(r.stdout), swapLine || 'no swap');

    r = await exec(fc, 'sudo -n apk --version');
    check('fc sudo limited (apk refused)', r.code !== 0, `exit ${r.code}`);

    const tUnlock = Date.now();
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: `${PASS}\n` });
    check('fc-unlock on blank disk -> formatted', r.code === 0 && r.stdout === 'formatted', `${r.stdout || r.stderr}, ${((Date.now() - tUnlock) / 1000).toFixed(1)} s`);
    r = await exec(fc, 'echo smoke-data > ~/data/hello.txt && sync && stat -c %U ~/data && df -h ~/data | tail -1');
    check('write to encrypted data disk', r.code === 0 && r.stdout.startsWith('fc'), r.stdout.replace(/\s+/g, ' '));

    r = await exec(fc, "curl --noproxy '*' -s -m 5 -o /dev/null http://1.1.1.1/; echo $?; curl --noproxy '*' -s -m 5 -o /dev/null http://10.0.2.2/; echo $?");
    const [rc1, rc2] = r.stdout.split('\n');
    check('direct network blocked (1.1.1.1, 10.0.2.2)', rc1 !== '0' && rc2 !== '0', `curl exit ${rc1}, ${rc2}`);

    const proxyPort = await proxy.listen();
    await vm.enableInternet({ proxyPort, fcnetPrivateKey: fcnet.private });
    check('enableInternet (fcnet reverse forward)', true, `proxy :${proxyPort}, host key ${vm.hostKeyFingerprint}`);

    r = await exec(fc, "curl -s -m 30 -o /dev/null -w '%{http_code}' https://example.com/");
    check('curl https://example.com via proxy', r.stdout === '200', `HTTP ${r.stdout}`);
    r = await exec(fc, 'wget -q -O /dev/null https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/APKINDEX.tar.gz && echo ok');
    check('Alpine package mirror reachable via proxy', r.stdout === 'ok', r.stdout || r.stderr);
    r = await exec(fc, "curl -s -m 15 -o /dev/null -w '%{http_code}' http://192.168.1.1/");
    check('curl http://192.168.1.1 blocked', r.stdout === '403', `HTTP ${r.stdout}`);
    r = await exec(fc, "curl -s -m 15 -o /dev/null -w '%{http_connect}' https://10.0.0.1/");
    check('CONNECT to 10.0.0.1 blocked', r.stdout === '403', `CONNECT ${r.stdout}`);
    r = await exec(fc, "env -u no_proxy -u NO_PROXY curl -s -m 15 -o /dev/null -w '%{http_connect}' https://localhost:8443/");
    check('CONNECT to localhost blocked', r.stdout === '403', `CONNECT ${r.stdout}`);
    r = await exec(fc, 'command -v zip unzip ffmpeg pip3 python3 git >/dev/null && echo ok');
    check('Turbo tools present (zip, unzip, ffmpeg, pip3, python3, git)', r.stdout === 'ok', r.stdout || r.stderr);
    check('proxy counted bytes', proxy.bytes > 1000, `${proxy.bytes} bytes`);

    const fn = await connect(vm.sshPort, 'fcnet', fcnet.private);
    r = await exec(fn, 'id');
    check('fcnet cannot exec commands', r.code !== 0 && !r.stdout.includes('uid='), `exit ${r.code}: ${(r.stdout || r.stderr).slice(0, 60)}`);
    const shellErr = await expectError((done) => fn.shell((err, stream) => {
      if (err) return done(err);
      let out = '';
      stream.on('data', (d) => { out += d; });
      stream.on('close', () => done(out.includes('$') || out.includes('#') ? null : new Error(`shell closed: ${out.trim().slice(0, 60)}`)));
      stream.end('id\n');
    }));
    check('fcnet cannot get a shell', !!shellErr, shellErr && shellErr.message);
    const fwdErr = await expectError((done) => fn.forwardOut('127.0.0.1', 0, '127.0.0.1', 22, (err, s) => { if (s) s.destroy(); done(err); }));
    check('fcnet cannot open direct-tcpip', !!fwdErr, fwdErr && fwdErr.message);
    const listenErr = await expectError((done) => fn.forwardIn('127.0.0.1', 8080, (err) => done(err)));
    check('fcnet cannot listen on other ports', !!listenErr, listenErr && listenErr.message);
    fn.end();

    const st = await vm.stats();
    check('stats', st.cpuSeconds > 0 && st.ramGb > 0 && st.diskGb > 0, JSON.stringify(st));

    fc.end();
    fc = null;
    const tStop = Date.now();
    await vm.stop();
    check('graceful stop (ACPI)', vm.state === 'stopped' && vm.lastStopGraceful === true, `${((Date.now() - tStop) / 1000).toFixed(1)} s`);

    await vm.start();
    const boot2 = vm.bootMs;
    check('restart reuses disks', vm.state === 'running', `boot ${(boot2 / 1000).toFixed(1)} s`);
    fc = await connect(vm.sshPort, 'fc', renter.private);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: 'wrong passphrase\n' });
    check('fc-unlock wrong passphrase -> exit 2', r.code === 2, `exit ${r.code}: ${r.stderr}`);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: `${PASS}\n` });
    check('fc-unlock right passphrase -> unlocked', r.code === 0 && r.stdout === 'unlocked', r.stdout || r.stderr);
    r = await exec(fc, 'cat ~/data/hello.txt');
    check('data survived the reboot', r.stdout === 'smoke-data', r.stdout);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: 'anything\n' });
    check('fc-unlock when mounted -> already', r.code === 0 && r.stdout === 'already', r.stdout || r.stderr);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-lock && ls ~/data | wc -l');
    check('fc-lock', r.code === 0 && r.stdout.startsWith('locked'), r.stdout.replace(/\n/g, ' '));
    await vm.enableInternet({ proxyPort, fcnetPrivateKey: fcnet.private });
    r = await exec(fc, "curl -s -m 30 -o /dev/null -w '%{http_code}' https://example.com/");
    check('internet after restart (host key pin still valid)', r.stdout === '200', `HTTP ${r.stdout}`);
    fc.end();
    fc = null;

    if (keep) {
      await vm.stop();
      console.log(`kept: ${dir}`);
    } else {
      await vm.destroy();
      check('destroy removes the VM folder', !fs.existsSync(dir), dir);
    }
    console.log(`\nboot time to SSH banner: first ${(boot1 / 1000).toFixed(1)} s, second ${(boot2 / 1000).toFixed(1)} s (${vm.accelUsed})`);
    console.log(`states seen: ${states.join(' > ')}`);
  } finally {
    if (fc) fc.end();
    await proxy.close();
    if (vm.state !== 'stopped' || (!keep && fs.existsSync(dir))) {
      await vm.destroy().catch((e) => console.error(`cleanup failed: ${e.message}`));
    }
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed in ${((Date.now() - tAll) / 1000).toFixed(0)} s`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(`FAIL  ${err.stack || err.message}`);
  process.exitCode = 1;
});
