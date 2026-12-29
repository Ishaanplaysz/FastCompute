'use strict';
// The Ubuntu Desktops for rentals that get the host's real graphics card (engine/vm/hcs-pc.js). Windows itself
// starts that PC, the way it starts WSL, so it needs other files than QEMU does: a VHDX disk, the kernel next to it and
// Microsoft's three Direct3D libraries. They are made once, on the host's own PC, out of the finished desktop image
// (engine/vm/ubuntu-desktop-iso.js), which is never changed:
//   1. the parts come from their makers (guest-ubuntu-gpu/downloads.json: every file with its SHA-256);
//   2. Microsoft's libraries are taken out of Microsoft's packages (wsl-lib);
//   3. a PC on a child disk of the desktop image runs guest-ubuntu-gpu/provision.sh and switches itself off;
//   4. its disk becomes root.vhdx (never sooner: QEMU loses data when a running PC writes to a VHDX);
//   5. everything is hashed into image.json, and only then does the folder get its real name.
// Every function takes the system (ubuntu2604 | ubuntu2610; default ubuntu2604).
// For a trial: FASTCOMPUTE_GPU_IMAGE_BASE (another desktop image file) and FASTCOMPUTE_GPU_IMAGE_DIR (another folder).
// They count for one system: the one in FASTCOMPUTE_GPU_IMAGE_SYSTEM (default ubuntu2604).

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const paths = require('./paths');
const desktop = require('./ubuntu-desktop-iso');

const fsp = fs.promises;

// One image for each Ubuntu that can have the card: the name of its folder, and the desktop image it is made from.
const SYSTEMS = {
  ubuntu2604: { name: 'fc-ubuntu2604-gpu-v2', base: 'ubuntu2604-desktop', label: 'Ubuntu 26.04' },
  ubuntu2610: { name: 'fc-ubuntu2610-gpu-v1', base: 'ubuntu2610-desktop', label: 'Ubuntu 26.10' },
};
const { name: NAME } = SYSTEMS.ubuntu2604;
const GUEST_DIR = path.join(__dirname, 'guest-ubuntu-gpu');
// Only these builds: the Windows helper (scripts/gpu-vm-helper.cs, MicrosoftLibs) starts no PC with others.
const WSL_LIBS = {
  'libd3d12.so': 'b3d78d409a4dbbe8612551fc0c0d746d3e58d7997ee7eba78ce1064d77cfa8c3',
  'libd3d12core.so': 'a4104a2022932d8e6c714f103ebd89db1c5bdbf36fe92151c88d3d93d4e3894d',
  'libdxcore.so': '83d1671a839bcf71709349e77cd68341515df2e63080765618876996a0f4190c',
};
const FILES = ['root.vhdx', 'vmlinuz', 'initrd.img', ...Object.keys(WSL_LIBS).map((lib) => `wsl-lib/${lib}`)];
// Measured on 27 Dec 2026: the finished folder is 9.8 GB, the child disk grows to 3.4 GB, the downloads are 0.15 GB.
// The last number stays free for the PC's owner.
const NEED_BYTES = 10.5e9 + 4.5e9 + 5e9;
const TRIES = 4;
const GUEST_MS = 3 * 60 * 60_000; // (it needs about 10 minutes, but far more on a busy PC that runs on battery)
const GUEST_QUIET_MS = 20 * 60_000;
const MIN_WINDOWS = 19044; // (Windows 10 21H2, the same as in gpu-service.js)

const trial = (system, what) => (system === (process.env.FASTCOMPUTE_GPU_IMAGE_SYSTEM || 'ubuntu2604') ? process.env[`FASTCOMPUTE_GPU_IMAGE_${what}`] : '');
const dir = (system = 'ubuntu2604') => trial(system, 'DIR') || path.join(paths.appDataDir(), 'images', SYSTEMS[system].name);
const oldDir = (system) => `${dir(system)}.old`; // (one that is being deleted)
const buildDir = (system) => `${dir(system)}.build`;
const cacheDir = (system) => `${dir(system)}.downloads`;
const basePath = (system) => trial(system, 'BASE') || desktop.imagePath(SYSTEMS[system].base);
const baseReady = (system) => (trial(system, 'BASE') ? fs.existsSync(basePath(system)) : desktop.ubuntuImageReady(SYSTEMS[system].base));

const fail = (code, message) => Object.assign(new Error(message), { code });
const mb = (bytes) => Math.round(bytes / 1e6);
const sizeOf = (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const rm = (target) => fsp.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The promise, or a rejection as soon as signal says stop. late(value): what to do with an answer nobody waits for. */
function until(promise, signal, late = () => {}) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => {
      reject(signal.reason);
      promise.then(late, () => {});
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

async function sha256File(file, { signal, unzip = false, onFraction = () => {} } = {}) {
  const hash = crypto.createHash('sha256');
  const total = sizeOf(file) || 1;
  let got = 0;
  let last = 0;
  await pipeline(fs.createReadStream(file, { highWaterMark: 4 << 20 }), ...(unzip ? [zlib.createGunzip()] : []), async (data) => {
    for await (const chunk of data) {
      hash.update(chunk);
      got += chunk.length;
      if (Date.now() - last < 1000) continue;
      last = Date.now();
      onFraction(Math.min(1, got / total));
    }
  }, { signal });
  return hash.digest('hex');
}

/** Runs one program to its end; resolves with what it printed. signal stops it. */
function run(exe, args, { signal, onText = () => {}, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out = (out + d).slice(-4000);
      onText(String(d));
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${path.basename(exe)} ended with ${code}: ${(err || out).replace(/(?:\(\s*[\d.]+\/100%\)|\s)+/g, ' ').trim()}`));
    });
  });
}
const system32 = (exe) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);

// ------------------------------------------------------------------------------------------------ is it there, can it be made

/** A quick look: is the finished folder there, with files as long as they should be? */
function ready(system = 'ubuntu2604') {
  const image = readJson(path.join(dir(system), 'image.json'));
  if (!image) return { ok: false, reason: 'missing' };
  // (images made by hand for tests don't list all sizes)
  const good = FILES.every((name) => {
    const size = sizeOf(path.join(dir(system), name));
    return size > 0 && size === (image.sizes?.[name] ?? size);
  });
  return good ? { ok: true, reason: null } : { ok: false, reason: 'damaged' };
}

function treeBytes(folder) {
  let sum = 0;
  for (const e of fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true }) : []) {
    const st = fs.statSync(path.join(folder, e), { throwIfNoEntry: false });
    if (st?.isFile()) sum += st.size;
  }
  return sum;
}

/** Free bytes for a build; null: unknown. What an earlier try left behind makes room or needn't come again. */
function freeForBuild(system) {
  const free = parts.freeBytes(path.dirname(dir(system)));
  return free === null ? null : free + treeBytes(buildDir(system)) + treeBytes(cacheDir(system)) + treeBytes(oldDir(system));
}

/** Can this PC make it (and use it)? reason: 'windows' | 'no-gpu' | 'base' (no finished Ubuntu Desktop yet) | 'disk'. */
async function needs(system = 'ubuntu2604') {
  const free = freeForBuild(system);
  const answer = (reason) => ({
    ok: !reason, reason, needGb: Math.ceil(NEED_BYTES / 1e9), freeGb: free === null ? null : Math.floor(free / 1e8) / 10,
  });
  const pc = await parts.probe();
  if (!pc?.ok || pc.hcs === 'missing' || pc.build < MIN_WINDOWS) return answer('windows');
  // The same rule as the Windows helper's: a card, and Linux files for it from its driver or from Windows.
  if (!pc.gpus?.length || !(pc.lxss > 0 || pc.gpus.some((g) => g.linuxLibs > 0))) return answer('no-gpu');
  if (!baseReady(system)) return answer('base');
  if (free !== null && free < NEED_BYTES) return answer('disk');
  return answer(null);
}

// ------------------------------------------------------------------------------------------------ 1. downloads

function checkList(list) {
  const hash = (v) => /^[0-9a-f]{64}$/.test(v);
  const good = (d) => /^[A-Za-z0-9][A-Za-z0-9._+-]{0,95}$/.test(d?.name) && /^https:\/\//.test(d.url) && hash(d.sha256)
    && (d.tarSha256 === undefined || hash(d.tarSha256))
    && Number.isInteger(d.bytes) && d.bytes > 0 && d.bytes < 2e9 && ['guest', 'wsl-lib'].includes(d.for);
  if (!Array.isArray(list) || !list.length || !list.every(good)) throw new Error('downloads.json is not usable');
  return list;
}

/** Is it the file from the list? GitHub can pack an archive anew: then what is in it must be the same (tarSha256). */
async function isRight(file, d, signal) {
  if (!sizeOf(file)) return false;
  if (sizeOf(file) === d.bytes && await sha256File(file, { signal }) === d.sha256) return true;
  if (!d.tarSha256) return false;
  try {
    return await sha256File(file, { signal, unzip: true }) === d.tarSha256;
  } catch {
    signal?.throwIfAborted();
    return false; // (no archive at all)
  }
}

/** Downloads url to file, going on after what is there already. More than limit bytes: stops. */
async function download(url, file, { limit, signal, onBytes = () => {} }) {
  if (sizeOf(file) >= limit) await rm(file);
  const have = sizeOf(file);
  const res = await until(desktop.request(url, { headers: have ? { range: `bytes=${have}-` } : {} }), signal, (late) => late.destroy());
  if (res.statusCode !== 200 && res.statusCode !== 206) {
    res.destroy();
    if (have) await rm(file); // (it may be refusing to go on: the next try starts again)
    throw new Error(`${url}: HTTP ${res.statusCode}`);
  }
  const goOn = res.statusCode === 206;
  let got = goOn ? have : 0;
  const count = new Transform({
    transform(chunk, _, done) {
      got += chunk.length;
      if (got > limit) {
        done(new Error(`${url}: more than ${limit} bytes`));
        return;
      }
      onBytes(got);
      done(null, chunk);
    },
  });
  await pipeline(res, count, fs.createWriteStream(file, { flags: goOn ? 'a' : 'w' }), { signal });
}

async function fetchAll(list, { cache, signal, progress, log }) {
  await fsp.mkdir(cache, { recursive: true });
  const total = list.reduce((sum, d) => sum + d.bytes, 0);
  let before = 0;
  for (const d of list) {
    const file = path.join(cache, d.name);
    const show = (got) => {
      const all = Math.min(total, before + Math.min(got, d.bytes));
      progress(all / total, `Downloaded ${mb(all)} of ${mb(total)} MB`);
    };
    for (let t = 1; !(await isRight(file, d, signal)); t += 1) {
      const part = `${file}.part`;
      try {
        await parts.download(d.url, part, { limit: d.tarSha256 ? d.bytes * 2 : d.bytes, signal, onBytes: show });
        if (!(await isRight(part, d, signal))) {
          await rm(part);
          throw new Error(`${d.name} from ${new URL(d.url).host} is not the expected file`);
        }
        await fsp.rename(part, file);
      } catch (e) {
        signal?.throwIfAborted();
        if (t >= TRIES) throw e;
        log(`${e.message}; trying again`);
        await sleep(t * parts.retryMs, undefined, { signal });
      }
    }
    before += d.bytes;
    show(0);
  }
}

// ------------------------------------------------------------------------------------------------ 2. Microsoft's libraries

/** Puts the libraries out of Microsoft's packages (zip files) into wsl-lib, found by their hashes. */
async function takeLibs(files, work, signal) {
  const wanted = new Map(Object.entries(parts.libs).map(([name, sha]) => [sha, name]));
  const box = path.join(work, 'unpacked');
  for (const file of files) {
    await fsp.mkdir(box);
    await run(system32('tar.exe'), ['-xf', file, '-C', box], { signal });
    for (const name of fs.readdirSync(box, { recursive: true })) {
      const from = path.join(box, name);
      if (!/\.so$/i.test(name) || !fs.lstatSync(from).isFile()) continue;
      const sha = await sha256File(from, { signal });
      if (!wanted.has(sha)) continue;
      await fsp.copyFile(from, path.join(work, 'wsl-lib', wanted.get(sha)));
      wanted.delete(sha);
    }
    await rm(box);
  }
  if (wanted.size) throw new Error(`Microsoft's packages do not have the right ${[...wanted.values()].join(', ')}`);
}

// ------------------------------------------------------------------------------------------------ 3. the setup PC

// It runs as its own service in the guest, because "provision.sh clean" ends the login that started it and lets nobody
// log in again. So the answer goes onto the PC's second disk, which is empty until a renter unlocks it. Log and answer
// wait in /run (memory): nothing of them stays in the image.
const RUN_SH = `#!/bin/bash
L=/run/fc-gpu-build.log
O=/run/fc-gpu-out
cd /root/fc-gpu-build
mkdir $O
bash provision.sh </dev/null >>$L 2>&1 && cp out/vmlinuz out/initrd.img out/result.json $O && bash provision.sh clean </dev/null >>$L 2>&1
echo $? >$O/rc
cd $O
tail -c 16000 $L >log
tar -cf /dev/disk/by-id/virtio-fcdata *
sync
systemctl --no-block poweroff
`;
const START = 'set -e; rm -rf /root/fc-gpu-build; mkdir -m 700 /root/fc-gpu-build; tar -xf - --no-same-owner -C /root/fc-gpu-build; '
  + ': >/run/fc-gpu-build.log; systemd-run --quiet --collect --unit=fc-gpu-build --setenv=HOME=/root bash /root/fc-gpu-build/fc-run.sh';

function tarHeader(name, size) {
  const h = Buffer.alloc(512);
  const octal = (n, at, length) => h.write(n.toString(8).padStart(length - 1, '0'), at, 'latin1');
  h.write(name, 0, 100, 'utf8');
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.floor(Date.now() / 1000), 136, 12);
  h.write('        0', 148, 'latin1');
  h.write('ustar\x0000', 257, 'latin1');
  octal(h.reduce((sum, b) => sum + b, 0), 148, 7);
  return h;
}

/** A tar of files ({ name, data } or { name, file }), piece by piece. */
async function* tar(files) {
  for (const { name, data, file } of files) {
    const size = file ? sizeOf(file) : data.length;
    yield tarHeader(name, size);
    if (file) yield* fs.createReadStream(file, { highWaterMark: 1 << 20 });
    else yield data;
    yield Buffer.alloc((512 - (size % 512)) % 512);
  }
  yield Buffer.alloc(1024);
}

/** Reads the files called names out of the tar at the start of `file` (a disk) into folder. */
async function untar(file, names, folder) {
  const fd = await fsp.open(file, 'r');
  const found = [];
  try {
    const head = Buffer.alloc(512);
    for (let at = 0; ;) {
      const { bytesRead } = await fd.read(head, 0, 512, at);
      const name = head.toString('latin1', 0, 100).split('\0')[0];
      const size = parseInt(head.toString('latin1', 124, 136), 8);
      if (bytesRead < 512 || !names.includes(name) || found.includes(name) || !(size >= 0 && size < 1e9)) return found;
      const out = fs.createWriteStream(path.join(folder, name));
      if (size) await pipeline(fs.createReadStream(file, { start: at + 512, end: at + 511 + size }), out);
      else out.end();
      found.push(name);
      at += 512 + Math.ceil(size / 512) * 512;
    }
  } finally {
    await fd.close();
  }
}

function connect(port, privateKey) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.on('ready', () => resolve(client));
    client.on('error', reject);
    client.connect({ host: '127.0.0.1', port, username: 'fc', privateKey, readyTimeout: 60_000, keepaliveInterval: 15_000 });
  });
}

/** Runs a command over SSH; input: what it reads. Resolves with what it printed. */
function exec(client, command, input = [], onText = () => {}) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      let text = '';
      let code = null;
      const more = (d) => {
        text = (text + d).slice(-4000);
        onText(String(d));
      };
      stream.on('data', more);
      stream.stderr.on('data', more);
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => (code === 0 ? resolve(text.trim()) : reject(new Error(`the setup PC refused (${code}): ${text.trim()}`))));
      pipeline(Readable.from(input), stream).catch(() => {}); // (a command that ends early says so with its code)
    });
  });
}

/** Everything that goes into /root/fc-gpu-build: the folder guest-ubuntu-gpu without its tests, and the downloads. */
function guestFiles(list, cache) {
  // (byte for byte, but git on Windows can give text files Windows line ends, which bash doesn't take)
  const own = fs.readdirSync(GUEST_DIR, { withFileTypes: true }).filter((e) => e.isFile()).map(({ name }) => {
    const data = fs.readFileSync(path.join(GUEST_DIR, name));
    return { name, data: name.endsWith('.xz') ? data : Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') };
  });
  if (!own.some((f) => f.name === 'provision.sh')) throw new Error('guest-ubuntu-gpu has no provision.sh');
  return [...own, { name: 'fc-run.sh', data: Buffer.from(RUN_SH) },
    ...list.filter((d) => d.for === 'guest').map((d) => ({ name: `dl/${d.name}`, file: path.join(cache, d.name) }))];
}

/**
 * Starts the desktop on a child disk, runs provision.sh in it and waits until it has switched itself off. Leaves
 * vmlinuz and initrd.img in work; resolves with { root, about }: its disk, and what result.json says.
 */
async function runGuest({ base, list, cache, work, signal, progress, log }) {
  const { MiniPC } = require('./minipc');
  const { NetProxy } = require('./netproxy');
  const { newSshKey } = require('../identity');
  const login = newSshKey('gpu-image');
  const internet = newSshKey('gpu-image');
  const files = guestFiles(list, cache);
  const home = path.join(work, 'vm'); // (QEMU's files keep its low rights: nothing in here is moved out)
  const vm = new MiniPC({
    id: 'gpu-image', dir: home, cores: Math.max(2, Math.min(4, os.cpus().length - 2)), ramGb: 4, diskGb: 1, bootTimeoutMs: 10 * 60_000,
    renterKey: login.public, fcnetKey: internet.public, baseImage: async () => base, log,
  });
  const off = new Promise((resolve) => { vm.once('exit', resolve); });
  const proxy = new NetProxy();
  let client = null;
  let quiet = null;
  let code;
  try {
    progress(0, 'Starting Ubuntu');
    await until(vm.start(), signal);
    try { os.setPriority(vm.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: fine */ }
    client = await until(connect(vm.sshPort, login.private), signal, (late) => late.end());
    client.on('error', (e) => log(`setup login: ${e.message}`));
    const password = crypto.randomBytes(12).toString('hex');
    await until(exec(client, 'sudo -n /usr/local/sbin/fc-setpass', [`${password}\n`]), signal);
    await until(vm.enableInternet({ proxyPort: await proxy.listen(), fcnetPrivateKey: internet.private }), signal);
    progress(0.05, 'Copying the graphics parts');
    async function* input() {
      yield Buffer.from(`${password}\n`);
      yield* tar(files);
    }
    await until(exec(client, `sudo -S -k -p '' bash -c '${START}'`, input()), signal);

    const tooLong = new Promise((_, reject) => {
      const started = Date.now();
      let heard = started;
      let rest = '';
      quiet = setInterval(() => {
        if (Date.now() - heard > GUEST_QUIET_MS) reject(new Error(`the setup PC said nothing for ${GUEST_QUIET_MS / 60_000} minutes`));
        if (Date.now() - started > GUEST_MS) reject(new Error(`the setup PC needed more than ${GUEST_MS / 60_000} minutes`));
      }, 5000);
      // (an empty line every minute: some steps say nothing, and a slow PC isn't a stuck one)
      exec(client, 'while echo; do sleep 60; done & exec tail -n +1 -f /run/fc-gpu-build.log', [], (text) => {
        heard = Date.now();
        const lines = (rest + text).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
          const [, done, what] = /^FCB:(\d{1,3}):(.*)$/.exec(line) || [];
          // (its last words are for us: "switch it off now")
          if (done) progress(0.1 + Math.min(100, Number(done)) / 100 * 0.85, Number(done) < 100 ? what.replace(/^./, (c) => c.toUpperCase()) : 'Almost done');
          else if (line.trim()) log(line);
        }
      }).catch(() => {}); // (the clean-up ends this login)
    });
    code = await until(Promise.race([off, tooLong]), signal);
  } finally {
    clearInterval(quiet);
    client?.end();
    await vm.stop({ timeoutMs: 1 });
    await proxy.close();
  }

  const answer = path.join(work, 'answer.img');
  await parts.qemuImg(['convert', '-f', 'qcow2', '-O', 'raw', path.join(home, 'data.qcow2'), answer], { signal });
  const found = await untar(answer, ['rc', 'log', 'vmlinuz', 'initrd.img', 'result.json'], work);
  const read = (name) => (found.includes(name) ? fs.readFileSync(path.join(work, name), 'utf8').trim() : '');
  if (code !== 0 || read('rc') !== '0' || !found.includes('initrd.img')) {
    const why = /^FCB:failed:(.*)$/m.exec(read('log'))?.[1] || (code ? `QEMU ended with ${code}` : 'it switched itself off too early');
    throw new Error(`the setup PC could not finish: ${why}\n${read('log').split('\n').slice(-30).join('\n')}`);
  }
  const about = readJson(path.join(work, 'result.json'));
  for (const name of [answer, 'rc', 'log', 'result.json']) await rm(path.resolve(work, name));
  return { root: path.join(home, 'root.qcow2'), about };
}

// ------------------------------------------------------------------------------------------------ 4. the disk

const isSparse = async (file) => (Number(await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-Command', '[int][IO.File]::GetAttributes($env:FC_FILE)'], { env: { FC_FILE: file } })) & 0x200) !== 0;

/** qemu-img marks its files sparse, and Windows starts no PC from a sparse disk (0xC03A001A). */
async function makePlain(file) {
  await parts.clearSparse(file);
  // (asked this way because fsutil answers in the language of the PC)
  if (await isSparse(file)) throw new Error('Windows could not turn the new disk into a normal file');
}

async function flush(file) {
  const fd = await fsp.open(file, 'r+');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** Moves a whole folder at once. A virus scanner can hold a new file for a moment. */
async function move(from, to) {
  for (let t = 1; ; t += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (e) {
      if (t >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await sleep(500);
    }
  }
}

// ------------------------------------------------------------------------------------------------ the build

// What tests replace: they have no QEMU, no internet and no graphics card.
const parts = {
  probe: async () => {
    try {
      return await require('./gpu-service').probe();
    } catch (e) {
      return { ok: false, detail: e.message };
    }
  },
  freeBytes(folder) {
    try {
      fs.mkdirSync(folder, { recursive: true });
      const st = fs.statfsSync(folder);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      return null;
    }
  },
  downloads: () => JSON.parse(fs.readFileSync(path.join(GUEST_DIR, 'downloads.json'), 'utf8')),
  libs: WSL_LIBS,
  retryMs: 3000,
  download,
  runGuest,
  qemuImg: (args, opts) => run(paths.qemuImgExe(), args, opts),
  clearSparse: (file) => run(system32('fsutil.exe'), ['sparse', 'setflag', file, '0']),
};

async function make({ system, signal, onProgress, log }) {
  const home = dir(system);
  if (ready(system).ok) return home;
  if (!baseReady(system)) throw fail('base', `The ${SYSTEMS[system].label} Desktop is not ready yet.`);
  const free = freeForBuild(system);
  if (free !== null && free < NEED_BYTES) {
    throw fail('disk', `Not enough free disk space for the graphics card (needs ${Math.ceil(NEED_BYTES / 1e9)} GB, ${(free / 1e9).toFixed(1)} GB free).`);
  }
  const work = buildDir(system);
  const cache = cacheDir(system);
  // step: 1 to 5, and the part of the bar that is its own.
  let said = '';
  const stage = (step, from, to) => (fraction, detail = '') => {
    const pct = Math.round((from + Math.max(0, Math.min(1, fraction)) * (to - from)) * 10) / 10;
    const now = `${step} ${pct} ${detail}`;
    if (now === said) return;
    said = now;
    try { onProgress({ pct, text: `Getting the graphics card ready for Ubuntu PCs (${step} of 5)`, detail }); } catch { /* the caller's problem */ }
  };
  try {
    signal?.throwIfAborted();
    for (const left of [work, oldDir(system)]) await rm(left); // (by a power cut)
    await fsp.mkdir(path.join(work, 'wsl-lib'), { recursive: true });

    const list = checkList(parts.downloads());
    await fetchAll(list, { cache, signal, progress: stage(1, 0, 15), log });

    stage(2, 15, 17)(0, 'Unpacking the parts from Microsoft');
    await takeLibs(list.filter((d) => d.for === 'wsl-lib').map((d) => path.join(cache, d.name)), work, signal);

    const { root, about } = await parts.runGuest({ base: basePath(system), list, cache, work, signal, progress: stage(3, 17, 72), log });
    const line = about?.cmdline;
    // (the Windows helper takes no other line)
    if (typeof line !== 'string' || !/^[\x20-\x7e]{1,2048}$/.test(line) || line.includes('"') || !line.includes('root=PARTUUID=')) {
      throw new Error('the setup PC gave no usable start line');
    }

    const disk = path.join(work, 'root.vhdx');
    const qemuImg = (show, detail, args) => {
      show(0, detail);
      return parts.qemuImg(args, {
        signal,
        onText: (text) => {
          const done = [...text.matchAll(/\(\s*([\d.]+)\/100%\)/g)].pop();
          if (done) show(Number(done[1]) / 100, detail);
        },
      });
    };
    await qemuImg(stage(4, 72, 80), 'Making its disk', ['convert', '-p', '-f', 'qcow2', '-O', 'vhdx', '-o', 'subformat=dynamic', root, disk]);
    await makePlain(disk);
    await qemuImg(stage(4, 80, 93), 'Checking its disk', ['compare', '-p', '-f', 'qcow2', '-F', 'vhdx', root, disk]);
    await rm(path.join(work, 'vm'));

    const checking = stage(5, 93, 99);
    const sha256 = {
      vmlinuz: await sha256File(path.join(work, 'vmlinuz'), { signal }),
      initrd: await sha256File(path.join(work, 'initrd.img'), { signal }),
      root: await sha256File(disk, { signal, onFraction: (f) => checking(f, 'Checking that it is all there') }),
    };
    const { kernel, cmdline, rootPartuuid, dxgkrnl, mesa } = about;
    fs.writeFileSync(path.join(work, 'image.json'), JSON.stringify({
      name: SYSTEMS[system].name, kernel, cmdline, rootPartuuid, sha256, dxgkrnl, mesa, built: new Date().toISOString(), base: path.basename(basePath(system)),
      sizes: Object.fromEntries(FILES.map((name) => [name, sizeOf(path.join(work, name))])),
    }, null, 2));
    for (const name of [...FILES, 'image.json']) await flush(path.join(work, name));
    signal?.throwIfAborted();

    await discard(system); // (a damaged one)
    await move(work, home);
    const st = fs.statSync(path.join(home, 'root.vhdx'));
    // engine/vm/hcs-pc.js (rootSum) keeps the hash of the big disk here, so the first rental needn't read it all again.
    fs.writeFileSync(`${home}.checked.json`, JSON.stringify({
      [path.join(home, 'root.vhdx').toLowerCase()]: { size: st.size, mtimeMs: st.mtimeMs, sha256: sha256.root },
    }));
    await rm(cache).catch(() => {});
    stage(5, 99, 100)(1);
    return home;
  } catch (e) {
    await rm(work).catch(() => {});
    if (!signal?.aborted) throw e; // (the downloads stay for the next try)
    await rm(cache).catch(() => {});
    throw signal.reason;
  }
}

/** Deletes the finished folder whole or not at all: Windows does not rename one with a file in use. */
async function discard(system) {
  await rm(oldDir(system));
  if (fs.existsSync(dir(system))) await move(dir(system), oldDir(system));
  await rm(oldDir(system));
}

// One build of a system at a time on this PC. Windows takes the name back when its program ends, even after a crash.
async function alone(system, work) {
  const lock = net.createServer((client) => client.destroy());
  const name = crypto.createHash('sha256').update(path.resolve(dir(system)).toLowerCase()).digest('hex').slice(0, 24);
  await new Promise((resolve, reject) => {
    lock.once('error', (e) => reject(e.code === 'EADDRINUSE' ? fail('busy', 'FastCompute is already getting the graphics card ready.') : e));
    lock.listen(`\\\\.\\pipe\\fastcompute-gpu-image-${name}`, resolve);
  });
  try {
    return await work();
  } finally {
    lock.close();
  }
}

const running = new Map(); // system -> the build that runs now

/**
 * Makes the image folder of a system if it isn't there; resolves with its path. onProgress({ pct 0..100, text, detail })
 * whenever one of them changes. signal stops it and leaves nothing behind. A call while the same one is running joins that
 * one. After a failure or a power cut just call it again. Errors with a code: 'base', 'disk', 'busy' (another FastCompute
 * is making it).
 */
function build({ system = 'ubuntu2604', signal, onProgress = () => {}, log = () => {} } = {}) {
  if (!running.has(system)) {
    running.set(system, alone(system, () => make({ system, signal, onProgress, log })).finally(() => running.delete(system)));
  }
  return running.get(system);
}

/** Deletes the image and what a build left behind. Fails, and deletes nothing, while a PC uses it. */
async function remove(system = 'ubuntu2604') {
  if (running.has(system)) throw fail('busy', 'FastCompute is getting the graphics card ready right now.');
  await discard(system);
  for (const f of [buildDir(system), cacheDir(system), `${dir(system)}.checked.json`]) await rm(f);
}

module.exports = { NAME, SYSTEMS, dir, ready, needs, build, remove, parts, download, tar, untar };
