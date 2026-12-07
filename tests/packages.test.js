'use strict';
// "Add to My Computer": one package each way (pack.js), the guest runner (guest/fc-run.py) and the pure helpers.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { defaultRoot } = require('../engine/profile');
const { createPackage, openPackage, headerBlocks, unpackLimit, BLOCK } = require('../engine/packages/pack');
const C = require('../engine/packages/catalog');
const { parseSample, cpuPercent, Series } = require('../engine/packages/stats');

// Test data lives under %LOCALAPPDATA%\FastCompute\test, never in the OneDrive-synced repo.
const ROOT = path.join(defaultRoot(), 'test', `packages-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
let n = 0;
const dir = (name) => {
  const d = path.join(ROOT, `${name}-${(n += 1)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};
const tree = (d) => {
  const out = [];
  const walk = (p, rel) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(path.join(p, e.name), r);
      } else out.push(r);
    }
  };
  walk(d, '');
  return out.sort();
};

test.before(() => fs.mkdirSync(ROOT, { recursive: true }));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// A hand-made .tar.gz, for packages a normal packer would never make.
function rawPackage(file, entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    const blocks = headerBlocks(e.name, data.length, e.type || '0', 0);
    if (e.linkname) blocks[blocks.length - 1].write(e.linkname, 157, 100, 'utf8');
    if (e.linkname || e.badChecksum) {
      const h = blocks[blocks.length - 1];
      h.fill(0x20, 148, 156);
      let sum = 0;
      for (let i = 0; i < BLOCK; i += 1) sum += h[i];
      h.write(`${(sum + (e.badChecksum ? 1 : 0)).toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
    }
    parts.push(...blocks, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  fs.writeFileSync(file, zlib.gzipSync(Buffer.concat(parts)));
  return file;
}

test('a folder round-trips through one package: nested folders, an empty file, unicode and long names', async () => {
  const src = dir('src');
  const longName = `${'deep-folder-name/'.repeat(9)}a-file-with-a-rather-long-name-that-goes-on-and-on-and-on.txt`;
  // one path segment over 100 bytes: a plain ustar header can't hold it, so the writer must use a pax header
  const paxName = `${'x'.repeat(60)}-a-single-name-segment-longer-than-one-hundred-bytes.bin`;
  const files = {
    'readme.txt': 'hello',
    'empty.bin': '',
    'nested/a/b/c/data.csv': 'x,y\n1,2\n',
    'résumé ✓ 日本/фото.txt': 'unicode works',
    [longName]: 'long path',
    [paxName]: 'pax name',
  };
  for (const [rel, data] of Object.entries(files)) write(path.join(src, ...rel.split('/')), data);
  fs.mkdirSync(path.join(src, 'empty-folder'));
  const out = path.join(dir('pkg'), 'in.tar.gz');
  const made = await createPackage({
    out,
    files: Object.keys(files).map((rel) => ({ local: path.join(src, ...rel.split('/')), rel: `files/${rel}` })),
    dirs: ['files/empty-folder'],
    after: (list) => [{ name: 'job.json', data: JSON.stringify({ files: list }) }],
  });
  assert.equal(made.files.length, 6);
  assert.equal(made.sha256, sha256(fs.readFileSync(out)));
  assert.equal(made.bytes, fs.statSync(out).size);
  assert.equal(made.files.find((f) => f.path === 'files/empty.bin').sha256, sha256(Buffer.alloc(0)));
  assert.ok(zlib.gunzipSync(fs.readFileSync(out)).includes(Buffer.from(`path=files/${paxName}`)), 'the long name went into a pax header');

  const dest = dir('dest');
  const opened = await openPackage(out, dest, { strip: 'files/', keep: { 'job.json': 1 << 20 } });
  assert.deepEqual(JSON.parse(opened.meta['job.json']).files.map((f) => f.sha256).sort(), made.files.map((f) => f.sha256).sort());
  for (const [rel, data] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(dest, ...rel.split('/')), 'utf8'), data, rel);
  assert.ok(fs.statSync(path.join(dest, 'empty-folder')).isDirectory());
  assert.equal(opened.files.length, 6);
  assert.ok(!tree(dest).some((p) => p.includes('.fastcompute-unpack')), 'the staging folder is gone');
});

test('a 60 MB file is packed and opened as a stream', async () => {
  const src = dir('big');
  const file = path.join(src, 'big.bin');
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'w');
  for (let i = 0; i < 60; i += 1) {
    const chunk = crypto.randomBytes(1024 * 1024);
    hash.update(chunk);
    fs.writeSync(fd, chunk);
  }
  fs.closeSync(fd);
  const want = hash.digest('hex');
  const out = path.join(dir('pkg'), 'in.tar.gz');
  let progressCalls = 0;
  const made = await createPackage({ out, files: [{ local: file, rel: 'files/big.bin' }], onProgress: () => { progressCalls += 1; } });
  assert.equal(made.files[0].sha256, want);
  assert.ok(made.rawBytes === 60 * 1024 * 1024 && progressCalls > 10);
  const dest = dir('dest');
  const before = process.memoryUsage().rss;
  const opened = await openPackage(out, dest, { strip: 'files/' });
  assert.equal(opened.files[0].sha256, want);
  assert.equal(sha256(fs.readFileSync(path.join(dest, 'big.bin'))), want);
  assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024, 'opened without holding the file in memory');
});

test('dangerous packages are refused and nothing is written', async (t) => {
  const cases = [
    ['a path that climbs out', [{ name: 'files/../../evil.txt', data: 'x' }], /outside its folder/],
    ['an absolute path', [{ name: '/etc/evil', data: 'x' }], /outside its folder/],
    ['a drive letter', [{ name: 'C:/Windows/evil.txt', data: 'x' }], /outside its folder/],
    ['a backslash path', [{ name: 'files/..\\..\\evil.txt', data: 'x' }], /backslash/],
    ['a symlink', [{ name: 'files/link', type: '2', linkname: '/etc/passwd' }], /link/i],
    ['a hardlink', [{ name: 'files/hard', type: '1', linkname: 'files/a.txt' }], /link/i],
    ['a device', [{ name: 'files/dev', type: '3' }], /not a file or a folder/],
    ['a Windows device name', [{ name: 'files/CON.txt', data: 'x' }], /Windows can't use/],
    ['an unexpected entry', [{ name: 'other/x.txt', data: 'x' }], /unexpected entry/],
    ['a damaged header', [{ name: 'files/a.txt', data: 'x', badChecksum: true }], /damaged/],
  ];
  for (const [what, entries, error] of cases) {
    await t.test(what, async () => {
      const file = rawPackage(path.join(dir('evil'), 'p.tar.gz'), [{ name: 'files/ok.txt', data: 'fine' }, ...entries]);
      const dest = dir('dest');
      await assert.rejects(openPackage(file, dest, { strip: 'files/' }), error);
      assert.deepEqual(tree(dest), [], 'nothing was written');
      assert.ok(!fs.existsSync(path.join(path.dirname(dest), 'evil.txt')));
    });
  }

  await t.test('more bytes than the limit (zip bomb guard)', async () => {
    const file = rawPackage(path.join(dir('bomb'), 'p.tar.gz'), [{ name: 'files/zeros.bin', data: Buffer.alloc(3 * 1024 * 1024) }]);
    assert.ok(fs.statSync(file).size < 10 * 1024, 'a tiny package');
    const dest = dir('dest');
    await assert.rejects(openPackage(file, dest, { strip: 'files/', maxBytes: 20 * fs.statSync(file).size }), /safety limit/);
    assert.deepEqual(tree(dest), []);
  });

  await t.test('too many entries', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ name: `files/f${i}.txt`, data: 'x' }));
    const file = rawPackage(path.join(dir('many'), 'p.tar.gz'), entries);
    await assert.rejects(openPackage(file, dir('dest'), { strip: 'files/', maxEntries: 20 }), /too many files/);
  });

  await t.test('a cut-off package', async () => {
    const good = rawPackage(path.join(dir('cut'), 'p.tar.gz'), [{ name: 'files/a.bin', data: crypto.randomBytes(200000) }]);
    const cut = path.join(path.dirname(good), 'cut.tar.gz');
    fs.writeFileSync(cut, fs.readFileSync(good).subarray(0, 60000));
    const dest = dir('dest');
    await assert.rejects(openPackage(cut, dest, { strip: 'files/' }), /damaged/);
    assert.deepEqual(tree(dest), []);
  });

  await t.test('endless metadata headers (pax / global) are refused, a few are fine', async () => {
    const rec = (k, v) => {
      const body = ` ${k}=${v}\n`;
      let len = body.length + 1;
      while (String(len).length + body.length !== len) len = String(len).length + body.length;
      return `${len}${body}`;
    };
    const pax = (i, type = 'x') => ({ name: `PaxHeader/${i}`, type, data: rec(`junk.key.${i}`, 'x'.repeat(100)) });
    const ok = rawPackage(path.join(dir('pax'), 'ok.tar.gz'), [...Array.from({ length: 16 }, (_, i) => pax(i)), { name: 'files/a.txt', data: 'fine' }]);
    const dest = dir('dest');
    await openPackage(ok, dest, { strip: 'files/' });
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'fine', '16 extra headers with unknown keys are ignored');
    for (const type of ['x', 'g']) {
      const bad = rawPackage(path.join(dir('pax'), `bad-${type}.tar.gz`), [...Array.from({ length: 17 }, (_, i) => pax(i, type)), { name: 'files/a.txt', data: 'x' }]);
      const d = dir('dest');
      await assert.rejects(openPackage(bad, d, { strip: 'files/' }), /too many extra headers/);
      assert.deepEqual(tree(d), []);
    }
    // the total budget: 3 headers before each of 10 entries is over 2 per entry + 16
    const many = [];
    for (let e = 0; e < 10; e += 1) many.push(pax(`${e}a`), pax(`${e}b`), pax(`${e}c`), pax(`${e}d`), { name: `files/f${e}.txt`, data: 'x' });
    const budget = rawPackage(path.join(dir('pax'), 'budget.tar.gz'), many);
    await assert.rejects(openPackage(budget, dir('dest'), { strip: 'files/', maxEntries: 10 }), /too many extra headers/);
  });

  await t.test('verify() can refuse before anything is moved into place', async () => {
    const file = rawPackage(path.join(dir('verify'), 'p.tar.gz'), [{ name: 'files/a.txt', data: 'x' }]);
    const dest = dir('dest');
    await assert.rejects(openPackage(file, dest, { strip: 'files/', verify: () => { throw new Error('list mismatch'); } }), /list mismatch/);
    assert.deepEqual(tree(dest), []);
  });

  await t.test('results only replace files when allowed (fc run)', async () => {
    const dest = dir('dest');
    write(path.join(dest, 'a.txt'), 'old');
    const file = rawPackage(path.join(dir('over'), 'p.tar.gz'), [{ name: 'files/a.txt', data: 'new' }]);
    await assert.rejects(openPackage(file, dest, { strip: 'files/' }), /already in the result folder/);
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'old');
    await openPackage(file, dest, { strip: 'files/', overwrite: true });
    assert.equal(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8'), 'new');
  });
});

test('the unpack limit is 20x the package, at least 1 GB and at most 20 GB', () => {
  assert.equal(unpackLimit(1000), 1024 ** 3);
  assert.equal(unpackLimit(100 * 1024 ** 2), 2000 * 1024 ** 2);
  assert.equal(unpackLimit(10 * 1024 ** 3), 20 * 1024 ** 3);
});

// The guest runner, run locally: needs Python and bash (Git Bash on Windows).
const PYTHON = ['python', 'python3'].find((p) => spawnSync(p, ['-c', 'import tarfile'], { windowsHide: true }).status === 0);
const BASH = ['C:\\Program Files\\Git\\bin\\bash.exe', 'bash'].find((p) => spawnSync(p, ['-c', 'exit 0'], { windowsHide: true }).status === 0);
test('the guest runner runs the job and packs only new and changed files', { skip: !(PYTHON && BASH) && 'needs python and bash' }, async () => {
  const job = dir('job');
  fs.copyFileSync(path.join(__dirname, '..', 'engine', 'packages', 'guest', 'fc-run.py'), path.join(job, 'fc-run.py'));
  write(path.join(job, 'files', 'keep.txt'), 'unchanged input');
  write(path.join(job, 'files', 'change.txt'), 'before');
  write(path.join(job, 'job.json'), JSON.stringify({ tool: 'program', command: 'echo printing; echo after > change.txt; mkdir -p out && echo made > out/new.txt; exit 3' }));
  const env = { ...process.env, PATH: `${path.dirname(BASH)}${path.delimiter}${process.env.PATH}` };
  const r = spawnSync(PYTHON, ['fc-run.py'], { cwd: job, env, windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /printing/);
  const m = /@@fc:result:([0-9a-f]{64}):(\d+)@@/.exec(r.stderr);
  assert.ok(m, `result marker in: ${r.stderr}`);
  assert.match(r.stderr, /@@fc:computing@@[\s\S]*@@fc:packing@@/);
  const out = path.join(job, 'out.tar.gz');
  assert.equal(sha256(fs.readFileSync(out)), m[1]);
  assert.equal(fs.statSync(out).size, Number(m[2]));
  const dest = dir('dest');
  const opened = await openPackage(out, dest, { strip: 'files/', keep: { 'result.json': 1 << 20 } });
  const result = JSON.parse(opened.meta['result.json']);
  assert.equal(result.exitCode, 3);
  assert.match(result.outputTail, /printing/);
  assert.deepEqual(opened.files.map((f) => f.path).sort(), ['change.txt', 'out/new.txt']);
  assert.deepEqual(result.files.map((f) => [f.path, f.sha256]).sort(), opened.files.map((f) => [f.path, f.sha256]).sort());
  assert.equal(fs.readFileSync(path.join(dest, 'change.txt'), 'utf8').trim(), 'after');
});

test('offers: most trusted first then cheapest, with a separate cheapest choice; offers without prices are skipped', () => {
  const offer = (host, trust, ramPrice, extra = {}) => ({
    offer_id: `o-${host}`, host, trust, online: true, available: { cores: 8, ram_gb: 64, disk_gb: 100 },
    prices: { cpu_core_h: 1e6, ram_gb_h: ramPrice, disk_gb_day: 2e5 }, ...extra,
  });
  const rows = [
    offer('AAAA', 5, 300000),
    offer('BBBB', 40, 500000),
    offer('CCCC', 40, 450000),
    offer('DDDD', 1, 100000),
    offer('EEEE', 99, 1, { prices: null }), // a Cash-only offer that a hub from before v4 can still list
  ];
  const r = C.buildChoices('ram', 8, rows);
  assert.deepEqual(r.recommended.map((o) => o.hosts[0]), ['Host #CCCC', 'Host #BBBB', 'Host #AAAA']);
  assert.equal(r.cheapest.hosts[0], 'Host #DDDD');
  // 8 GB at 0.45/GB-hour, the one CPU core is free, 1 GB disk at 0.2/day
  assert.equal(r.recommended[0].perHour, Math.round((8 * 0.45 + 0.2 / 24) * 10000) / 10000);
  assert.ok(!('accepts' in r.recommended[0]) && !('sortPrice' in r.recommended[0]));
  assert.deepEqual(r.recommended[0].spec, { cores: 1, ramGb: 8, diskGb: 1 });
  assert.deepEqual(C.specFor('cpu', 4, { ram_gb: 3 }), { cores: 4, ram_gb: 3, disk_gb: 1 });
  const s = C.buildChoices('storage', 10, rows.map((o) => ({ ...o, prices: o.prices && { gb_day: 200000 } })));
  assert.equal(s.recommended[0].copies, 2, 'storage keeps 2 copies on 2 hosts');
  assert.equal(s.recommended[0].perHour, Math.round(((2 * 10 * 0.2) / 24) * 10000) / 10000);
  assert.ok(!s.recommended[0].hosts.includes('Host #EEEE'));
  assert.deepEqual(C.buildChoices('gpu', 1, [offer('FFFF', 1, 1, { prices: null })]).recommended, []);
  assert.throws(() => C.checkAmount('ram', 7), /amounts in the list/);
});

test('live samples: memory in use and CPU percent from /proc', () => {
  const a = parseSample('cpu  100 0 100 800 0 0 0 0 0 0\nMemTotal: 2048000 kB\nMemAvailable: 1024000 kB\n');
  const b = parseSample('cpu  150 0 150 900 0 0 0 0 0 0\nMemTotal: 2048000 kB\nMemFree: 512000 kB\nBuffers: 0 kB\nCached: 0 kB\n');
  assert.equal(Math.round(a.memUsedGb * 1000) / 1000, Math.round((1024000 / 1048576) * 1000) / 1000);
  assert.equal(cpuPercent(a.cpu, b.cpu), 50);
  const s = new Series(3);
  for (const v of [1, 2, 3, 4]) s.push(v);
  assert.deepEqual(s.points, [2, 3, 4]);
});
