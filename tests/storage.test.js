'use strict';
// Storage end to end over real loopback tunnels: two (or three) HostStore holders in their own
// folders, a StorageClient with an in-memory vault, the real secure channel in between.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');
const { defaultRoot } = require('../engine/profile');
const { HostStore } = require('../engine/storage/host-store');
const { StorageClient } = require('../engine/storage/client');
const { Connection } = require('../engine/storage/protocol');
const { RenterRole } = require('../engine/roles/renter');

// Test data lives under %LOCALAPPDATA%\FastCompute\test, never in the OneDrive-synced repo.
const ROOT = path.join(defaultRoot(), 'test', `storage-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
const MARKER = Buffer.from('FASTCOMPUTE-PLAINTEXT-MARKER-0123456789');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function identity() {
  const k = newDeviceKey();
  return { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) };
}
const RENTER = identity();

let cleanups = [];
const clientSockets = new Set();
test.before(() => fs.mkdirSync(ROOT, { recursive: true }));
test.afterEach(async () => {
  const list = cleanups.reverse();
  cleanups = [];
  for (const fn of list) await fn();
  for (const s of clientSockets) s.destroy();
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

async function makeHolder(name, { quotaBytes = 1e9, gb = 1 } = {}) {
  const dir = path.join(ROOT, `${name}-${crypto.randomBytes(3).toString('hex')}`);
  const store = new HostStore({ indexFile: path.join(dir, 'storage-index.json'), folder: path.join(dir, 'shared') });
  const id = identity();
  const sockets = new Set();
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    (async () => {
      const stream = await secureAccept(socket, {
        identity: id,
        timeoutMs: 5000,
        authorize: async (peer, purpose) => (peer === RENTER.publicKey && purpose.kind === 'storage') || 'not allowed',
      });
      sendStatus(stream, { ok: true });
      await store.handle(stream, { rentalId: stream.purpose.rental, quotaBytes });
    })().catch(() => socket.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const holder = {
    dir,
    store,
    rental: {
      rental_id: `rental-${name}`,
      kind: 'storage',
      state: 'active',
      epoch: 1,
      spec: { gb },
      host: { alias: name.toUpperCase(), pubkey: id.publicKey, address: { tcp: `127.0.0.1:${server.address().port}` }, online: true },
    },
    stop() {
      server.close();
      for (const s of sockets) s.destroy();
    },
    drop() {
      for (const s of sockets) s.destroy();
    },
    blobs: () => listFiles(dir).filter((p) => p.endsWith('.blob')),
  };
  cleanups.push(() => {
    holder.stop();
    store.close();
  });
  return holder;
}

// Same contract as the renter role's openTunnel: resolves with the stream after the host's {ok:true}.
async function openTunnel(rental, purpose) {
  const [host, port] = rental.host.address.tcp.split(':');
  const socket = net.connect(Number(port), host);
  clientSockets.add(socket);
  socket.on('close', () => clientSockets.delete(socket));
  socket.on('error', () => {});
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.pause();
  const stream = await secureConnect(socket, {
    identity: RENTER, expectedPeer: rental.host.pubkey, purpose: { ...purpose, rental: rental.rental_id, epoch: rental.epoch }, timeoutMs: 5000,
  });
  const status = await readStatus(stream, 5000);
  if (!status.ok) {
    stream.destroy();
    throw new Error(status.message || 'refused');
  }
  return stream;
}

async function rawConnection(holder, rental = holder.rental) {
  const conn = new Connection(await openTunnel(rental, { kind: 'storage' }));
  cleanups.push(() => conn.close());
  return conn;
}

function fakeVault() {
  const secrets = new Map();
  return {
    secrets,
    readSecret: (name, fallback = null) => (secrets.has(name) ? JSON.parse(secrets.get(name)) : fallback),
    writeSecret: (name, value) => secrets.set(name, JSON.stringify(value)),
  };
}

function makeClient(getRentals, vault = fakeVault()) {
  const logs = [];
  let changes = 0;
  const client = new StorageClient({
    profile: vault, userId: 'user-1', openTunnel, getRentals, log: (l) => logs.push(l), onChange: () => changes++,
  });
  cleanups.push(() => client.close());
  return { client, vault, logs, changes: () => changes };
}

function makeFile(name, size) {
  const dir = path.join(ROOT, `src-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir);
  const data = crypto.randomBytes(size);
  for (const at of [0, Math.floor(size / 2), size - MARKER.length]) MARKER.copy(data, at);
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return { file, data };
}

async function downloadAndHash(client, fileId) {
  const out = path.join(ROOT, `out-${crypto.randomBytes(3).toString('hex')}.bin`);
  const res = await client.download(fileId, out);
  assert.equal(res.path, out);
  return sha256(fs.readFileSync(out));
}

// The host holds back every chunk until open() is called; reached: the first one has arrived there.
function holdPuts(holder) {
  const put = holder.store.put.bind(holder.store);
  const held = {};
  held.reached = new Promise((resolve) => (held.arrived = resolve));
  const opened = new Promise((resolve) => (held.open = resolve));
  holder.store.put = async (...args) => {
    held.arrived();
    await opened;
    return put(...args);
  };
  return held;
}

// An upload that stops halfway: its first chunk stays on the host.
async function stoppedUpload(client, holder, name) {
  const put = holder.store.put.bind(holder.store);
  let n = 0;
  holder.store.put = async (...args) => {
    if (n++) throw new Error('disk trouble');
    return put(...args);
  };
  await client.upload([makeFile(name, 5_000_000).file]);
  await client.whenIdle();
  holder.store.put = put;
  assert.ok(client.state().files[0].error, 'the upload stopped');
}

test('a 10 MB file is encrypted, stored on both hosts and downloads intact', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client, vault, changes } = makeClient(() => [a.rental, b.rental]);
  const { file, data } = makeFile('holiday-plans-secret.bin', 10_000_000);

  assert.deepEqual(await client.upload([file]), { started: 1 });
  await client.whenIdle();
  const st = client.state();
  assert.equal(st.files.length, 1);
  const f = st.files[0];
  assert.equal(f.error, undefined);
  assert.equal(f.progress, undefined);
  assert.equal(f.name, 'holiday-plans-secret.bin');
  assert.equal(f.size, 10_000_000);
  assert.equal(f.copies, 2);
  assert.equal(st.quotaGb, 1);
  assert.equal(st.usedGb, 0.01);

  for (const h of [a, b]) {
    const blobs = h.blobs();
    assert.equal(blobs.length, 3, '4 + 4 + ~1.5 MiB chunks');
    let total = 0;
    for (const p of blobs) {
      const buf = fs.readFileSync(p);
      total += buf.length;
      assert.equal(path.basename(p), `${sha256(buf)}.blob`);
      assert.ok(!buf.includes(MARKER), 'plaintext reached a host');
      assert.ok(!buf.includes(Buffer.from('holiday-plans')), 'the file name reached a host');
      assert.ok(!p.includes('holiday'), 'the file name is in a host path');
    }
    assert.equal(total, 10_000_000 + 3 * 16);
    assert.equal(h.store.usedBytes(h.rental.rental_id), total);
    assert.equal(h.store.totalUsedBytes(), total);
    assert.deepEqual(h.store.rentals(), [h.rental.rental_id]);
    assert.ok(!fs.readFileSync(path.join(h.dir, 'storage-index.json'), 'utf8').includes('holiday'));
  }
  // names and keys are only in the renter's vault
  assert.match(vault.secrets.get('storage-user-1'), /holiday-plans-secret\.bin/);

  assert.equal(await downloadAndHash(client, f.id), sha256(data));
  assert.deepEqual(listFiles(ROOT).filter((p) => p.endsWith('.fcpart')), [], 'no temp file left behind');
  assert.ok(changes() > 0, 'onChange was called');

  // the file list survives a restart (new client, same vault)
  client.close();
  const { client: again } = makeClient(() => [a.rental, b.rental], vault);
  assert.equal(again.state().files[0].copies, 2);
  assert.equal(await downloadAndHash(again, f.id), sha256(data));
});

test('download still works when one host is offline', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client, logs } = makeClient(() => [a.rental, b.rental]);
  const { file, data } = makeFile('notes.bin', 6_000_000);
  await client.upload([file]);
  await client.whenIdle();
  const f = client.state().files[0];
  assert.equal(f.copies, 2);

  a.stop(); // unreachable, though the hub still says online
  assert.equal(await downloadAndHash(client, f.id), sha256(data));
  assert.ok(logs.some((l) => /from host A/.test(l)), 'host A was tried first and skipped');
  a.rental.host.online = false; // now the hub knows too
  assert.equal(await downloadAndHash(client, f.id), sha256(data));
});

test('an upload survives a tunnel that drops midway', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client } = makeClient(() => [a.rental, b.rental]);
  const { file, data } = makeFile('video.bin', 12_000_000);
  // cut A's tunnel right after its first chunk is stored
  let dropped = false;
  const put = a.store.put.bind(a.store);
  a.store.put = async (...args) => {
    const r = await put(...args);
    if (!dropped) {
      dropped = true;
      setImmediate(() => a.drop());
    }
    return r;
  };
  await client.upload([file]);
  await client.whenIdle();
  assert.ok(dropped);
  const f = client.state().files[0];
  assert.equal(f.error, undefined);
  assert.equal(f.copies, 2);
  assert.equal(a.blobs().length, 3);
  b.stop();
  assert.equal(await downloadAndHash(client, f.id), sha256(data));
});

test('several files at once, including an empty one', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client } = makeClient(() => [a.rental, b.rental]);
  const one = makeFile('one.bin', 1_234_567);
  const empty = path.join(path.dirname(one.file), 'empty.txt');
  fs.writeFileSync(empty, '');
  assert.deepEqual(await client.upload([one.file, empty]), { started: 2 });
  await client.whenIdle();
  const files = client.state().files;
  assert.deepEqual(files.map((f) => [f.name, f.size, f.copies, f.error]), [['empty.txt', 0, 2, undefined], ['one.bin', 1_234_567, 2, undefined]]);
  assert.equal(await downloadAndHash(client, files[1].id), sha256(one.data));
  assert.equal(await downloadAndHash(client, files[0].id), sha256(Buffer.alloc(0)));
  assert.equal(a.blobs().length, 2);
  await assert.rejects(client.upload([path.dirname(one.file)]), /is a folder/);
  await assert.rejects(client.download('nope', path.join(ROOT, 'x.bin')), /not in your storage/);
});

test('a damaged copy is detected and the other host\'s copy is used', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client, logs } = makeClient(() => [a.rental, b.rental]);
  const { file, data } = makeFile('photo.bin', 9_000_000);
  await client.upload([file]);
  await client.whenIdle();
  const f = client.state().files[0];
  // break a different chunk on each host, so every chunk still has one good copy
  const names = a.blobs().map((p) => path.basename(p)).sort();
  const breakBlob = (h, name) => {
    const p = h.blobs().find((x) => path.basename(x) === name);
    fs.writeFileSync(p, crypto.randomBytes(fs.statSync(p).size));
  };
  breakBlob(a, names[0]);
  breakBlob(b, names[1]);
  assert.equal(await downloadAndHash(client, f.id), sha256(data));
  assert.ok(logs.some((l) => /damaged chunk/.test(l)));
});

test('quota: hosts refuse chunks past the quota and the renter gets a clean error', { timeout: 60000 }, async () => {
  const h = await makeHolder('q', { quotaBytes: 6_000_000 });
  const conn = await rawConnection(h);
  const one = crypto.randomBytes(4 * 1024 * 1024);
  assert.equal((await conn.request({ op: 'put', chunk: sha256(one) }, one)).header.stored, true);
  assert.equal((await conn.request({ op: 'put', chunk: sha256(one) }, one)).header.stored, false, 'already there, no double count');
  const two = crypto.randomBytes(4 * 1024 * 1024);
  await assert.rejects(conn.request({ op: 'put', chunk: sha256(two) }, two), (e) => e.code === 'QUOTA' && /Not enough space/.test(e.message));
  const stat = (await conn.request({ op: 'stat' })).header;
  assert.equal(stat.used, one.length);
  assert.equal(stat.quota, 6_000_000);
  assert.equal(h.blobs().length, 1);

  // the client checks each host's free space and puts a clear error on the file
  const small = await makeHolder('q2', { quotaBytes: 3_000_000 });
  const { client } = makeClient(() => [small.rental]);
  const { file } = makeFile('big.bin', 5_000_000);
  assert.deepEqual(await client.upload([file]), { started: 1 });
  await client.whenIdle();
  const f = client.state().files[0];
  assert.match(f.error, /Not enough space/);
  assert.equal(f.copies, 0);
  assert.equal(small.blobs().length, 0);

  // rentals that are too small anyway are refused before anything is sent
  const { client: tiny } = makeClient(() => [{ ...small.rental, spec: { gb: 0.001 } }]);
  await assert.rejects(tiny.upload([file]), /Not enough space/);
  assert.deepEqual(tiny.state().files, []);
});

test('invalid chunk ids and requests are rejected; nothing is written outside the rental folder', { timeout: 30000 }, async () => {
  const h = await makeHolder('v');
  const conn = await rawConnection(h);
  const data = Buffer.from('hello');
  const bad = ['../../../../outside', '..\\..\\outside', `${'a'.repeat(62)}\\.`, 'A'.repeat(64), 'g'.repeat(64),
    'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}.blob`, '', 42, null, undefined, ['a'.repeat(64)]];
  for (const chunk of bad) {
    await assert.rejects(conn.request({ op: 'put', chunk }, data), (e) => e.code === 'BAD_ID', `put ${chunk}`);
    await assert.rejects(conn.request({ op: 'get', chunk }), (e) => e.code === 'BAD_ID', `get ${chunk}`);
    await assert.rejects(conn.request({ op: 'del', chunk }), (e) => e.code === 'BAD_ID', `del ${chunk}`);
  }
  await assert.rejects(conn.request({ op: 'put', chunk: 'a'.repeat(64) }, data), (e) => e.code === 'BAD_HASH');
  await assert.rejects(conn.request({ op: 'put', chunk: sha256(Buffer.alloc(0)) }), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(conn.request({ op: 'get', chunk: sha256(data) }), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(conn.request({ op: 'has' }, Buffer.alloc(33)), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(conn.request({ op: 'run', cmd: 'calc.exe' }), (e) => e.code === 'BAD_OP');
  // the tunnel still works and the host wrote nothing but its index
  assert.equal((await conn.request({ op: 'stat' })).header.used, 0);
  assert.deepEqual(listFiles(h.dir).map((p) => path.basename(p)), ['storage-index.json']);
  assert.ok(!fs.existsSync(path.join(ROOT, 'outside')));
});

test('a rental that gives a mini-PC more space holds one disk and takes no files, also after a restart', { timeout: 30000 }, async () => {
  const h = await makeHolder('space');
  const { store } = h;
  const id = h.rental.rental_id;
  const conn = await rawConnection(h);
  const data = crypto.randomBytes(1000);
  await conn.request({ op: 'put', chunk: sha256(data) }, data);
  assert.throws(() => store.giveSpace(id, 'pc-1'), (e) => e.code === 'HAS_FILES');
  assert.equal(store.spaceDisk(id), null, 'it stays a storage for files');
  await conn.request({ op: 'del', chunk: sha256(data) });

  const file = store.giveSpace(id, 'pc-1');
  assert.equal(path.dirname(file), path.join(h.dir, 'shared', id));
  assert.equal(store.giveSpace(id, 'pc-1'), file, 'the same question again');
  assert.throws(() => store.giveSpace(id, 'pc-2'), (e) => e.code === 'OTHER_PC');
  await assert.rejects(conn.request({ op: 'put', chunk: sha256(data) }, data), (e) => e.code === 'NO_FILES' && /keeps no files/.test(e.message));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x'.repeat(5000));
  assert.equal(store.usedBytes(id), 5000);

  const again = new HostStore({ indexFile: store.indexFile, folder: path.join(h.dir, 'other') });
  assert.deepEqual([again.spaceDisk(id), again.spacesOf('pc-1'), again.spacesOf('pc-2')], [file, [id], []]);
  await again.deleteRental(id);
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('delete removes the chunks from every host', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client, vault } = makeClient(() => [a.rental, b.rental]);
  const { file } = makeFile('old.bin', 5_000_000);
  await client.upload([file]);
  await client.whenIdle();
  const f = client.state().files[0];
  assert.equal(a.blobs().length, 2);
  assert.equal(b.blobs().length, 2);

  assert.deepEqual(await client.delete(f.id), { deleted: true });
  for (const h of [a, b]) {
    assert.equal(h.blobs().length, 0);
    assert.equal(h.store.usedBytes(h.rental.rental_id), 0);
  }
  assert.deepEqual(client.state(), { files: [], usedGb: 0, quotaGb: 1 });
  assert.deepEqual(JSON.parse(vault.secrets.get('storage-user-1')).files, []);
  assert.deepEqual(await client.delete(f.id), { deleted: false });

  // a host that is offline during the delete is cleaned up by the next repair
  const later = makeFile('later.bin', 2_000_000);
  await client.upload([later.file]);
  await client.whenIdle();
  a.rental.host.online = false;
  await client.delete(client.state().files[0].id);
  assert.equal(a.blobs().length, 1);
  assert.equal(b.blobs().length, 0);
  a.rental.host.online = true;
  await client.repair();
  assert.equal(a.blobs().length, 0);
  assert.deepEqual(JSON.parse(vault.secrets.get('storage-user-1')).trash, {});
});

test('deleting several files at once: gone from every host after one save and one wait, the others stay', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const { client, vault } = makeClient(() => [a.rental, b.rental]);
  const files = ['one.bin', 'two.bin', 'three.bin', 'keep.bin'].map((name) => makeFile(name, 1_000_000));
  await client.upload(files.map((f) => f.file));
  await client.whenIdle();
  const id = (name) => client.state().files.find((f) => f.name === name).id;
  const keep = id('keep.bin');

  for (const nothing of [undefined, [], ['nope', null, 7]]) assert.deepEqual(await client.deleteMany(nothing), { deleted: 0 });
  assert.equal(client.state().files.length, 4);

  let saves = 0;
  const write = vault.writeSecret;
  vault.writeSecret = (...args) => {
    saves++;
    return write(...args);
  };
  const removeChunks = client.removeChunks.bind(client);
  let rounds = 0;
  client.removeChunks = (ids) => {
    rounds++;
    return removeChunks(ids);
  };
  const chosen = [id('one.bin'), id('two.bin'), id('one.bin'), 'nope', id('three.bin')];
  assert.deepEqual(await client.deleteMany(chosen), { deleted: 3 });
  assert.deepEqual([rounds, saves], [1, 2], 'the hosts are asked once; saved at once and when they are done');
  for (const h of [a, b]) assert.equal(h.blobs().length, 1);
  assert.deepEqual(client.state().files.map((f) => [f.id, f.copies]), [[keep, 2]]);
  assert.equal(await downloadAndHash(client, keep), sha256(files[3].data));
  assert.deepEqual(JSON.parse(vault.secrets.get('storage-user-1')).trash, {});
});

test('deleting uploads takes them off the list at once and cancels them; another waiting file still finishes', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const { client } = makeClient(() => [a.rental]);
  const stays = makeFile('stays.bin', 1_000_000);
  const held = holdPuts(a);
  await client.upload([makeFile('running.bin', 9_000_000).file, makeFile('waiting.bin', 1_000_000).file, stays.file]);
  await held.reached;
  const deleting = client.deleteMany(client.state().files.filter((f) => f.name !== 'stays.bin').map((f) => f.id));
  assert.deepEqual(client.state().files.map((f) => f.name), ['stays.bin'], 'before the running upload has stopped');
  held.open();
  assert.deepEqual(await deleting, { deleted: 2 });
  await client.whenIdle();
  const [f] = client.state().files;
  assert.deepEqual([f.copies, f.error], [1, undefined]);
  assert.equal(await downloadAndHash(client, f.id), sha256(stays.data));
  assert.equal(a.blobs().length, 1, 'nothing of the cancelled uploads is left on the host');
});

test('clearing failed uploads: only those go; stored, uploading and waiting files stay', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const { client } = makeClient(() => [a.rental]);
  const good = makeFile('good.bin', 1_000_000);
  await client.upload([good.file]);
  await client.whenIdle();
  await stoppedUpload(client, a, 'stopped.bin');
  assert.equal(a.blobs().length, 2, 'good.bin and a part of stopped.bin');

  const held = holdPuts(a);
  await client.upload([makeFile('running.bin', 1_000_000).file, makeFile('waiting.bin', 1_000_000).file]);
  await held.reached;
  const clearing = client.clearFailed();
  held.open();
  assert.deepEqual(await clearing, { cleared: 1 });
  await client.whenIdle();
  assert.deepEqual(client.state().files.map((f) => [f.name, f.copies, f.error]),
    [['waiting.bin', 1, undefined], ['running.bin', 1, undefined], ['good.bin', 1, undefined]]);
  assert.equal(a.blobs().length, 3, 'the part of stopped.bin is gone from the host too');
  assert.equal(await downloadAndHash(client, client.state().files[2].id), sha256(good.data));
  assert.deepEqual(await client.clearFailed(), { cleared: 0 });
});

test('no finished file is cleared while nobody knows what is rented, or while its host is only offline', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  let rentals = () => [a.rental];
  const { client } = makeClient(() => rentals());
  const good = makeFile('good.bin', 1_000_000);
  await client.upload([good.file]);
  await client.whenIdle();
  await stoppedUpload(client, a, 'stopped.bin');

  rentals = () => null; // the hub has not answered yet
  assert.deepEqual(await client.clearFailed(), { cleared: 1 }, 'the stopped upload can go at any time');
  assert.deepEqual(client.state().files.map((f) => [f.name, f.copies, f.gone]), [['good.bin', 0, undefined]]);
  assert.equal(a.blobs().length, 2, 'the host could not be asked yet');
  rentals = () => {
    throw new Error('no internet');
  };
  assert.deepEqual(await client.clearFailed(), { cleared: 0 });

  rentals = () => [a.rental];
  a.rental.host.online = false;
  await client.repair();
  assert.deepEqual(await client.clearFailed(), { cleared: 0 });
  a.rental.host.online = true;
  await client.repair();
  assert.equal(a.blobs().length, 1, 'the part of the stopped upload is cleaned up later');
  assert.equal(await downloadAndHash(client, client.state().files[0].id), sha256(good.data));
});

test('a finished file is cleared only after every storage that is still rented said it does not have it', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const vault = fakeVault();
  let rentals = [a.rental];
  const { client } = makeClient(() => rentals, vault);
  await client.upload([makeFile('only-on-a.bin', 1_000_000).file]);
  await client.whenIdle();
  rentals = [b.rental]; // a's storage ended before b got a copy
  b.rental.host.online = false;
  await client.repair();
  assert.equal(client.state().files[0].gone, undefined, 'b was not asked yet');
  assert.deepEqual(await client.clearFailed(), { cleared: 0 });
  b.rental.host.online = true;
  await client.repair();
  assert.equal(client.state().files[0].gone, true);
  assert.deepEqual(await client.clearFailed(), { cleared: 1 });

  // b has a whole copy the list doesn't know about (the app closed before it was written down)
  rentals = [a.rental, b.rental];
  const both = makeFile('on-both.bin', 1_000_000);
  await client.upload([both.file]);
  await client.whenIdle();
  client.close();
  const saved = JSON.parse(vault.secrets.get('storage-user-1'));
  saved.files[0].holders = [a.rental.rental_id];
  vault.writeSecret('storage-user-1', saved);
  const { client: again } = makeClient(() => [b.rental], vault);
  assert.deepEqual(await again.clearFailed(), { cleared: 0 });
  await again.repair();
  const [f] = again.state().files;
  assert.deepEqual([f.copies, f.gone], [1, undefined]);
  assert.equal(await downloadAndHash(again, f.id), sha256(both.data));
});

test('stopped uploads can be cleared without rented storage, and another account\'s rentals never count', async () => {
  const record = (n, more) => ({
    id: String(n).padStart(32, '0'), name: `file-${n}.bin`, size: 10, uploadedAt: '2026-12-01T10:00:00.000Z', key: crypto.randomBytes(32).toString('base64'),
    chunkSize: 4 * 1024 * 1024, chunks: [], holders: [], done: false, error: 'The upload was interrupted.', ...more,
  });
  const finished = (n) => record(n, { chunks: [sha256(`part ${n}`)], holders: ['rental-old'], done: true, error: null });
  const unreadable = { id: 'from-a-newer-version' };
  const vault = fakeVault();
  vault.writeSecret('storage-user-1', { v: 1, files: [...Array.from({ length: 8 }, (_, n) => record(n)), finished(8), unreadable], trash: {} });
  vault.writeSecret('storage-user-2', { v: 1, files: [finished(9)], trash: {} });
  const role = new RenterRole({ user: { id: 'user-1' }, profile: vault, log() {} });
  cleanups.push(() => role.stop());
  role.initStorage();
  assert.deepEqual(await role.clearFailedFiles(), { cleared: 8 });
  assert.deepEqual(role.storageState().files.map((f) => [f.name, f.gone]), [['file-8.bin', undefined]], 'the hub has not answered yet');
  role.onSync({ renting: [] });
  assert.equal(role.storageState().files[0].gone, true);

  await role.stop();
  role.engine.user = { id: 'user-2' };
  role.initStorage();
  assert.deepEqual(await role.clearFailedFiles(), { cleared: 0 });
  role.onSync({ renting: [] });
  assert.deepEqual(await role.clearFailedFiles(), { cleared: 1 });
  const left = JSON.parse(vault.secrets.get('storage-user-1')).files;
  assert.deepEqual([left.length, left[0].name, left[1]], [2, 'file-8.bin', unreadable]);
});

test('repair copies files to a new storage rental when a host goes away', { timeout: 60000 }, async () => {
  const a = await makeHolder('a');
  const b = await makeHolder('b');
  const c = await makeHolder('c');
  let rentals = [a.rental, b.rental];
  const { client } = makeClient(() => rentals);
  const { file, data } = makeFile('thesis.bin', 5_000_000);
  await client.upload([file]);
  await client.whenIdle();
  const f = client.state().files[0];
  assert.equal(f.copies, 2);

  rentals = [b.rental, c.rental]; // a's rental ended, c replaces it
  assert.equal(client.state().files[0].copies, 1);
  assert.deepEqual(await client.repair(), { copied: 1 });
  assert.equal(client.state().files[0].copies, 2);
  assert.equal(c.blobs().length, 2);
  assert.deepEqual(await client.repair(), { copied: 0 }, 'nothing left to do');

  b.stop();
  assert.equal(await downloadAndHash(client, f.id), sha256(data));
});

test('host: rentals keep their folder, deleteRental removes everything', { timeout: 30000 }, async () => {
  const h = await makeHolder('f');
  const conn = await rawConnection(h);
  const blob = crypto.randomBytes(1000);
  await conn.request({ op: 'put', chunk: sha256(blob) }, blob);
  assert.equal(h.store.usedBytes(h.rental.rental_id), 4096, 'small chunks count as one disk cluster');

  h.store.setFolder(path.join(h.dir, 'other'));
  const second = { ...h.rental, rental_id: 'rental-f2' };
  const conn2 = await rawConnection(h, second);
  await conn2.request({ op: 'put', chunk: sha256(blob) }, blob);
  await conn.request({ op: 'put', chunk: sha256(Buffer.from('x')) }, Buffer.from('x'));
  const rel = h.blobs().map((p) => path.relative(h.dir, path.dirname(path.dirname(p)))).sort();
  assert.deepEqual(rel, [path.join('other', 'rental-f2'), path.join('shared', 'rental-f'), path.join('shared', 'rental-f')]);
  assert.deepEqual(h.store.rentals().sort(), ['rental-f', 'rental-f2']);

  assert.equal(await h.store.deleteRental('rental-f'), true);
  assert.ok(!fs.existsSync(path.join(h.dir, 'shared', 'rental-f')));
  assert.equal(h.store.usedBytes('rental-f'), 0);
  assert.deepEqual(h.store.rentals(), ['rental-f2']);
  await assert.rejects(conn.request({ op: 'stat' }), (e) => e.code === 'CONN', 'its tunnels were closed');
  // the index on disk agrees after a restart
  const reopened = new HostStore({ indexFile: path.join(h.dir, 'storage-index.json'), folder: path.join(h.dir, 'shared') });
  assert.deepEqual(reopened.rentals(), ['rental-f2']);
  assert.equal(reopened.usedBytes('rental-f2'), 4096);
  await assert.rejects(h.store.deleteRental('..\\..'), /bad rental id/);
  await assert.rejects(h.store.handle(new PassThrough(), { rentalId: 'CON', quotaBytes: 1 }), /bad rental id/);
});
