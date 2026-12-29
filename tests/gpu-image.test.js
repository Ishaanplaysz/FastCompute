'use strict';
// The Ubuntu image for the host's real graphics card (engine/vm/gpu-image.js). No QEMU, no internet, no graphics card:
// those are fakes. Unpacking and the sparse mark are done by Windows' own tools, on tiny files.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { appDataDir } = require('../engine/vm/paths');
const gpu = require('../engine/vm/gpu-image');

const base = path.join(appDataDir(), 'test');
fs.mkdirSync(base, { recursive: true });
const root = fs.mkdtempSync(path.join(base, 'gpu-image-'));
const real = { ...gpu.parts };
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const windows = (exe, ...args) => execFileSync(path.join(process.env.SystemRoot, 'System32', exe), args, { encoding: 'utf8' });
const isSparse = (file) => (Number(windows('WindowsPowerShell\\v1.0\\powershell.exe', '-NoProfile', '-Command',
  `[int][IO.File]::GetAttributes('${file}')`)) & 0x200) !== 0;
const opts = { skip: process.platform !== 'win32' && 'Windows only' };

test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// Microsoft's package, as a zip file with other names than the image uses.
const LIBS = { 'libd3d12.so': 'one', 'libd3d12core.so': 'two', 'libdxcore.so': 'three' };
let zip = null;
function packageZip() {
  if (zip) return zip;
  const lib = path.join(root, 'package', 'lib', 'x64');
  fs.mkdirSync(lib, { recursive: true });
  for (const [name, text] of Object.entries(LIBS)) fs.writeFileSync(path.join(lib, name.replace('dxcore', 'DXCore')), text);
  fs.writeFileSync(path.join(lib, 'other.so'), 'not wanted');
  windows('tar.exe', '-a', '-cf', path.join(root, 'package.zip'), '-C', path.join(root, 'package'), 'lib');
  zip = fs.readFileSync(path.join(root, 'package.zip'));
  return zip;
}

/** A PC where everything works; `change` replaces single parts. calls: what happened, in order. */
function pc(change = {}) {
  const home = fs.mkdtempSync(path.join(root, 'pc-'));
  process.env.FASTCOMPUTE_GPU_IMAGE_DIR = path.join(home, 'images', gpu.NAME);
  process.env.FASTCOMPUTE_GPU_IMAGE_BASE = path.join(home, 'desktop.qcow2');
  fs.writeFileSync(process.env.FASTCOMPUTE_GPU_IMAGE_BASE, 'the desktop');
  const files = { 'https://example.com/driver.tar.gz': Buffer.from('the driver'), 'https://example.com/libs.nupkg': packageZip() };
  const calls = [];
  Object.assign(gpu.parts, real, {
    probe: async () => ({ ok: true, hcs: 'running', lxss: 0, gpus: [{ name: 'A card', linuxLibs: 12 }] }),
    freeBytes: () => 100e9,
    downloads: () => Object.entries(files).map(([url, data]) => ({
      name: path.posix.basename(url), url, sha256: sha(data), bytes: data.length, for: url.endsWith('.nupkg') ? 'wsl-lib' : 'guest',
    })),
    libs: Object.fromEntries(Object.entries(LIBS).map(([name, text]) => [name, sha(text)])),
    retryMs: 1,
    download: async (url, file) => {
      calls.push('download');
      fs.writeFileSync(file, files[url]);
    },
    runGuest: async ({ work }) => {
      calls.push('guest', fs.existsSync(gpu.dir()));
      fs.mkdirSync(path.join(work, 'vm'));
      fs.writeFileSync(path.join(work, 'vmlinuz'), 'kernel');
      fs.writeFileSync(path.join(work, 'initrd.img'), 'start files');
      return { root: path.join(work, 'vm', 'root.qcow2'), about: { kernel: '7.0', cmdline: 'initrd=\\initrd.img root=PARTUUID=1-2 ro', rootPartuuid: '1-2' } };
    },
    qemuImg: async (args) => { // (it writes sparse files, like the real one)
      calls.push(args[0], fs.existsSync(gpu.dir()));
      if (args[0] === 'compare') return;
      fs.writeFileSync(args.at(-1), 'the disk');
      windows('fsutil.exe', 'sparse', 'setflag', args.at(-1));
      assert.ok(isSparse(args.at(-1)));
    },
  }, change);
  return calls;
}
const left = () => fs.readdirSync(path.dirname(gpu.dir()));

test('needs() says what is missing on this PC', opts, async () => {
  pc();
  assert.deepEqual(await gpu.needs(), { ok: true, reason: null, needGb: 20, freeGb: 100 });
  gpu.parts.freeBytes = () => 12.34e9;
  assert.deepEqual(await gpu.needs(), { ok: false, reason: 'disk', needGb: 20, freeGb: 12.3 });
  fs.rmSync(process.env.FASTCOMPUTE_GPU_IMAGE_BASE);
  assert.equal((await gpu.needs()).reason, 'base');
  gpu.parts.probe = async () => ({ ok: true, hcs: 'stopped', lxss: 0, gpus: [{ name: 'A card without Linux files', linuxLibs: 0 }] });
  assert.equal((await gpu.needs()).reason, 'no-gpu');
  gpu.parts.probe = async () => ({ ok: false });
  assert.equal((await gpu.needs()).reason, 'windows');
});

test('a build ends with the whole folder at once, and clears what an earlier one left', opts, async () => {
  const calls = pc();
  fs.mkdirSync(`${gpu.dir()}.build\\vm`, { recursive: true });
  fs.writeFileSync(`${gpu.dir()}.build\\root.vhdx`, 'half a disk');
  fs.mkdirSync(`${gpu.dir()}.old`);

  const seen = [];
  const [one, two] = [gpu.build({ onProgress: (p) => seen.push(p) }), gpu.build()];
  assert.equal(await one, gpu.dir());
  assert.equal(await two, gpu.dir());
  assert.deepEqual(calls, ['download', 'download', 'guest', false, 'convert', false, 'compare', false]);
  assert.deepEqual(gpu.ready(), { ok: true, reason: null });
  assert.deepEqual(left().sort(), [gpu.NAME, `${gpu.NAME}.checked.json`]);

  const image = JSON.parse(fs.readFileSync(path.join(gpu.dir(), 'image.json'), 'utf8'));
  assert.deepEqual(image.sha256, { vmlinuz: sha('kernel'), initrd: sha('start files'), root: sha('the disk') });
  assert.equal(image.cmdline, 'initrd=\\initrd.img root=PARTUUID=1-2 ro');
  assert.equal(isSparse(path.join(gpu.dir(), 'root.vhdx')), false, 'Windows starts no PC from a sparse disk');
  for (const [name, text] of Object.entries(LIBS)) assert.equal(fs.readFileSync(path.join(gpu.dir(), 'wsl-lib', name), 'utf8'), text);
  assert.equal(seen[0].text, 'Getting the graphics card ready for Ubuntu PCs (1 of 5)');
  assert.equal(seen.at(-1).pct, 100);
  assert.ok(seen.every((p, i) => !i || p.pct >= seen[i - 1].pct), 'the bar never goes back');

  fs.appendFileSync(path.join(gpu.dir(), 'initrd.img'), '!');
  assert.deepEqual(gpu.ready(), { ok: false, reason: 'damaged' });
  await gpu.build();
  assert.equal(gpu.ready().ok, true, 'a damaged one is made again');
  await gpu.remove();
  assert.deepEqual(left(), []);
});

test('Ubuntu 26.10 gets a folder of its own, and the folders of a trial count only for the Ubuntu they are for', opts, async (t) => {
  pc();
  const trial = gpu.dir();
  const theApps = gpu.dir('ubuntu2610');
  assert.notEqual(path.dirname(theApps), path.dirname(trial));
  assert.equal(path.basename(theApps), 'fc-ubuntu2610-gpu-v1');

  process.env.FASTCOMPUTE_GPU_IMAGE_SYSTEM = 'ubuntu2610';
  t.after(() => { delete process.env.FASTCOMPUTE_GPU_IMAGE_SYSTEM; });
  assert.deepEqual([gpu.dir('ubuntu2610'), gpu.dir()], [trial, path.join(path.dirname(theApps), gpu.NAME)]);
  assert.equal(await gpu.build({ system: 'ubuntu2610' }), trial);
  assert.deepEqual(gpu.ready('ubuntu2610'), { ok: true, reason: null });
  const { name, base: from } = JSON.parse(fs.readFileSync(path.join(trial, 'image.json'), 'utf8'));
  assert.deepEqual([name, from], ['fc-ubuntu2610-gpu-v1', 'desktop.qcow2']);
  await gpu.remove('ubuntu2610');
  assert.equal(fs.existsSync(trial), false);
});

test('a file with a wrong hash is never used', opts, async () => {
  const calls = pc({ download: async (url, file) => { calls.push('download'); fs.writeFileSync(file, 'something else'); } });
  await assert.rejects(gpu.build(), /driver\.tar\.gz from example\.com is not the expected file/);
  assert.deepEqual(calls, ['download', 'download', 'download', 'download']);
  assert.deepEqual(left(), [`${gpu.NAME}.downloads`]);
  assert.deepEqual(fs.readdirSync(`${gpu.dir()}.downloads`), []);

  pc({ libs: { ...gpu.parts.libs, 'libdxcore.so': sha('another build') } });
  await assert.rejects(gpu.build(), /do not have the right libdxcore\.so/);
  assert.equal(fs.existsSync(gpu.dir()), false);
});

test('no build without room for it', opts, async () => {
  const calls = pc({ freeBytes: () => 19e9 });
  await assert.rejects(gpu.build(), { code: 'disk', message: 'Not enough free disk space for the graphics card (needs 20 GB, 19.0 GB free).' });
  assert.deepEqual(calls, []);
});

test('cancel leaves nothing behind', opts, async () => {
  const stop = new AbortController();
  pc({
    runGuest: ({ work, signal }) => new Promise((_, reject) => {
      fs.writeFileSync(path.join(work, 'vmlinuz'), 'half');
      signal.addEventListener('abort', () => reject(signal.reason));
      stop.abort();
    }),
  });
  await assert.rejects(gpu.build({ signal: stop.signal }), { name: 'AbortError' });
  assert.deepEqual(left(), []);
});

test('a disk that stays sparse or is not the same is refused', opts, async () => {
  pc({ clearSparse: async () => {} });
  await assert.rejects(gpu.build(), /could not turn the new disk into a normal file/);
  assert.deepEqual(left(), [`${gpu.NAME}.downloads`]);

  pc();
  const { qemuImg } = gpu.parts;
  gpu.parts.qemuImg = async (args) => {
    if (args[0] === 'compare') throw new Error('Content mismatch at offset 0!');
    await qemuImg(args);
  };
  await assert.rejects(gpu.build(), /Content mismatch/);
  assert.deepEqual(left(), [`${gpu.NAME}.downloads`]);
});

test('a broken download goes on where it stopped, and never past its size', opts, async (t) => {
  const data = crypto.randomBytes(300_000);
  const ranges = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range || '');
    const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(from ? 206 : 200, { 'content-length': data.length - from });
    if (from) res.end(data.subarray(from));
    else res.write(data.subarray(0, 100_000), () => setTimeout(() => res.destroy(), 50));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/file`;
  const file = path.join(root, 'download.part');
  await assert.rejects(gpu.download(url, file, { limit: data.length }));
  await gpu.download(url, file, { limit: data.length });
  assert.deepEqual(ranges, ['', 'bytes=100000-']);
  assert.equal(sha(fs.readFileSync(file)), sha(data));
  fs.rmSync(file);
  await assert.rejects(gpu.download(url, file, { limit: 50_000 }), /more than 50000 bytes/);
});

test('its tar files and those of others can be read', opts, async () => {
  const big = crypto.randomBytes(70_000);
  const folder = path.join(root, 'tar');
  fs.mkdirSync(path.join(folder, 'in'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'big'), big);
  await pipeline(gpu.tar([{ name: 'run.sh', data: Buffer.from('echo hi\n') }, { name: 'dl/big+1.deb', file: path.join(folder, 'big') }]),
    fs.createWriteStream(path.join(folder, 'ours.tar')));
  windows('tar.exe', '-xf', path.join(folder, 'ours.tar'), '-C', path.join(folder, 'in'));
  assert.equal(fs.readFileSync(path.join(folder, 'in', 'run.sh'), 'utf8'), 'echo hi\n');
  assert.deepEqual(fs.readFileSync(path.join(folder, 'in', 'dl', 'big+1.deb')), big);

  windows('tar.exe', '--format', 'ustar', '-cf', path.join(folder, 'theirs.tar'), '-C', path.join(folder, 'in'), 'run.sh', '-C', folder, 'big');
  const out = path.join(folder, 'out');
  fs.mkdirSync(out);
  assert.deepEqual(await gpu.untar(path.join(folder, 'theirs.tar'), ['big', 'run.sh', 'rc'], out), ['run.sh', 'big']);
  assert.deepEqual(fs.readFileSync(path.join(out, 'big')), big);
});
