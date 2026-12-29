'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { Client, Server, utils: { sftp: { STATUS_CODE, flagsToString } } } = require('ssh2');
const { Engine } = require('../engine/engine');
const { newDeviceKey, newSshKey } = require('../engine/identity');
const { RelayStream } = require('../engine/net/relay');
const { secureConnect, secureAccept } = require('../engine/net/secure-channel');
const { RenterRole } = require('../engine/roles/renter');
const { fileSlice } = require('../engine/roles/desktop-files');

function fixture(t) {
  const dir = path.resolve(`.desktop-files-${crypto.randomUUID()}`);
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function desktop(t, api = {}) {
  const bridge = { pickSaveFile: t.mock.fn(async () => null) };
  const role = new RenterRole({ bridge });
  const request = new AbortController();
  const channel = Object.assign(new EventEmitter(), {
    end: t.mock.fn(),
    ext_openssh_statvfs(_dir, cb) { cb(null, { f_bavail: 20_000_000, f_frsize: 4096 }); },
  }, api);
  channel.lstat = (file, cb) => file === '/home/fc/data'
    ? cb(null, { isDirectory: () => true }) : api.lstat(file, cb);
  const conn = { sftp: t.mock.fn((cb) => cb(null, channel)) };
  const id = { rentalId: 'pc', desktopId: 'current' };
  role.sessions.set(id.rentalId, { state: 'ready', conn, desktopRequest: request });
  role.desktops.set(id.rentalId, { desktopId: id.desktopId, request, wss: { clients: [], close() {} } });
  const run = (action, args) => role.desktopFiles({ ...id, action, ...args });
  return { run, bridge, conn, channel, role, id, close: () => role.closeDesktop(id) };
}

test('desktop files: no paths, hidden names, devices, invalid sizes or arbitrary destinations', async (t) => {
  const { run, bridge, conn } = desktop(t);
  for (const name of ['../x', '/etc/example', 'D:\\file', 'a:stream', 'NUL', 'COM1.txt', 'Lpt\u00b9.txt', 'Con .txt',
    '.hidden', 'bad.', 'test\nname', 'x\u202e.txt', 'a'.repeat(181)]) {
    await assert.rejects(run('save', { name, size: 1 }), /plain file name/);
  }
  for (const size of [-1, 1.1, NaN, Infinity, 2 ** 53]) {
    await assert.rejects(run('save', { name: 'picture.jpg', size }), /valid size/);
  }
  await assert.rejects(run('send', { name: 'big.bin', size: 1048577, data: new ArrayBuffer(1048577) }), /Choose the file/);
  await assert.rejects(run('send', { name: 'note.txt', size: 2, data: new ArrayBuffer(1) }), /Choose the file/);
  await assert.rejects(run('send', { name: 'note.txt', size: 2, path: 'C:\\file' }), /Choose the file/);
  assert.equal(bridge.pickSaveFile.mock.callCount(), 0);
  const file = { name: 'project.sh', size: 50_000_000_001 };
  assert.deepEqual(await run('save', file), { saved: false });
  assert.equal(bridge.pickSaveFile.mock.calls[0].arguments[0].defaultPath, 'project.sh.bin');
  bridge.pickSaveFile = async () => path.resolve('project.exe');
  await assert.rejects(run('save', file), /new local file/);
  assert.equal(conn.sftp.mock.callCount(), 0);
});

test('desktop files: only regular data files are listed and a large folder is bounded', async (t) => {
  const attrs = { isFile: () => true, size: 33 };
  let pages = 0;
  const close = t.mock.fn((_, cb) => cb());
  const { run, channel } = desktop(t, {
    opendir(dir, cb) { assert.equal(dir, '/home/fc/data'); cb(null, 'handle'); },
    readdir(handle, cb) {
      assert.equal(handle, 'handle');
      pages++;
      cb(null, [
        { filename: 'folder', attrs: { ...attrs, isFile: () => false } },
        { filename: 'invalid', attrs: { ...attrs, size: 2 ** 53 } },
        { filename: '../outside', attrs }, { filename: '.hidden', attrs },
        ...Array.from({ length: 70 }, (_, i) => ({ filename: `test-${pages}-${i}.txt`, attrs })),
      ]);
    },
    close,
  });
  const { files, limited } = await run('list');
  assert.equal(pages, 2);
  assert.equal(limited, true);
  assert.equal(files.length, 100);
  assert.ok(files.every((f) => f.name.startsWith('test-') && f.size === 33));
  assert.equal(close.mock.calls[0].arguments[0], 'handle');
  channel.readdir = (_, cb) => cb(new Error('private guest details'));
  await assert.rejects(run('list'), /^Error: Could not transfer files\.[^.]+\.$/);
  assert.equal(close.mock.callCount(), 2);
  channel.lstat = (_, cb) => cb(null, { isDirectory: () => false });
  await assert.rejects(run('list'), /data folder is unavailable/);
  assert.equal(channel.end.mock.callCount(), 3);
});

test('desktop files: publish only a closed, complete upload and clean up a failed write', async (t) => {
  const events = [];
  const name = 'New project.blend';
  const target = `/home/fc/data/${name}`;
  const data = new Uint8Array([0, 4, 255]).buffer;
  const send = () => run('send', { name, size: data.byteLength, data });
  let exists = false, temp;
  const { run, channel } = desktop(t, {
    lstat(file, cb) {
      assert.equal(file, target);
      exists ? cb(null, {}) : cb({ code: STATUS_CODE.NO_SUCH_FILE });
    },
    open(file, flags, mode, cb) {
      assert.match(file, /^\/home\/fc\/data\/\.fc-[\w-]+\.part$/);
      assert.equal(flags, 'wx');
      assert.equal(mode, 0o600);
      temp = file;
      events.push('open');
      cb(null, 'file');
    },
    write(_, b, off, len, pos, cb) {
      assert.deepEqual([...b], [0, 4, 255]);
      assert.deepEqual([off, len, pos], [0, 3, 0]);
      events.push('write');
      cb();
    },
    fstat(_, cb) { cb(null, { isFile: () => true, size: data.byteLength }); },
    close(_, cb) { events.push('close'); cb(); },
    rename(from, to, cb) {
      assert.deepEqual([from, to], [temp, target]);
      events.push('rename');
      exists = true;
      cb();
    },
    unlink(file, cb) { assert.equal(file, temp); events.push('unlink'); cb(); },
  });
  assert.deepEqual(await send(), { sent: true });
  await assert.rejects(send(), /already in Ubuntu/);
  assert.deepEqual(events, ['open', 'write', 'close', 'rename']);
  exists = false;
  events.length = 0;
  channel.write = (...args) => args.pop()(new Error('no space in /private/path'));
  await assert.rejects(send(), /Could not transfer files/);
  assert.deepEqual(events, ['open', 'close', 'unlink']);
  let complete;
  channel.write = (...args) => { complete = args.pop(); };
  const writing = send();
  await new Promise(setImmediate);
  channel.emit('error', new Error('disconnected'));
  await assert.rejects(writing, /Could not transfer files/);
  complete();
  await new Promise(setImmediate);
  assert.equal(exists, false);
  assert.equal(channel.end.mock.callCount(), 4);
});

test('desktop files: even an empty upload must match the size before publication', async (t) => {
  const rename = t.mock.fn((_, to, cb) => cb());
  const unlink = t.mock.fn((_, cb) => cb());
  let size = 1;
  const { run } = desktop(t, {
    lstat(_, cb) { cb({ code: STATUS_CODE.NO_SUCH_FILE }); },
    open(_, flags, mode, cb) { cb(null, 'out'); },
    fstat(_, cb) { cb(null, { isFile: () => true, size }); },
    close(_, cb) { cb(); }, rename, unlink,
  });
  const send = () => run('send', { name: 'empty.txt', size: 0, data: new ArrayBuffer(0) });
  await assert.rejects(send(), /changed/);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(unlink.mock.callCount(), 1);
  size = 0;
  assert.deepEqual(await send(), { sent: true });
  assert.equal(rename.mock.callCount(), 1);
});

test('desktop files: slices stop at each decimal 50 GB boundary, without a trailing empty part', () => {
  const part = 50_000_000_000;
  const chunk = 1024 * 1024;
  for (const n of [1, 2, 3]) {
    const end = n * part;
    assert.deepEqual(fileSlice(end, end - 11), { offset: end - 11, length: 11, part: n, parts: n });
    assert.deepEqual(fileSlice(end + chunk, end - 1), { offset: end - 1, length: 1, part: n, parts: n + 1 });
    assert.deepEqual(fileSlice(end + 1, end), { offset: end, length: 1, part: n + 1, parts: n + 1 });
  }
});

test('desktop files: reassemble across the 50 GB boundary in Ubuntu, with a bounded buffer and no early publish', async (t) => {
  const part = 50_000_000_000;
  const size = part + 23;
  const chunk = new ArrayBuffer(1024 * 1024);
  let received = 0;
  const checked = [];
  const rename = t.mock.fn((_, to, cb) => {
    assert.equal(to, '/home/fc/data/big.bin');
    assert.equal(received, size);
    cb();
  });
  const { run, conn } = desktop(t, {
    lstat(_, cb) { cb({ code: STATUS_CODE.NO_SUCH_FILE }); },
    open(_, flags, mode, cb) { cb(null, 'out'); },
    write(_, bytes, off, len, pos, cb) {
      assert.ok(bytes.length <= chunk.byteLength);
      assert.equal(pos, received);
      assert.ok(pos >= part || pos + len <= part);
      received += len;
      cb();
    },
    fstat(_, cb) { checked.push(received); cb(null, { isFile: () => true, size: received }); },
    close(_, cb) { cb(); }, rename,
  });
  let step = await run('send', { name: 'big.bin', size, data: chunk });
  while (step.transferId) {
    const { transferId, offset, length } = step;
    assert.equal(offset, received);
    assert.equal(step.parts, 2);
    assert.equal(step.part, received < part ? 1 : 2);
    assert.ok(length > 0 && length <= chunk.byteLength);
    step = await run('next', { transferId, offset, data: length === chunk.byteLength ? chunk : new ArrayBuffer(length) });
  }
  assert.deepEqual(step, { sent: true });
  assert.deepEqual(checked, [part, size]);
  assert.equal(conn.sftp.mock.callCount(), 1);
  assert.equal(rename.mock.callCount(), 1);
});

test('desktop files: refuse insufficient space, stale steps and wrong offsets; clean up on cancel or disconnect', async (t) => {
  const open = t.mock.fn((_, flags, mode, cb) => cb(null, 'out'));
  const unlink = t.mock.fn((_, cb) => cb());
  const { run, close } = desktop(t, {
    lstat(_, cb) { cb({ code: STATUS_CODE.NO_SUCH_FILE }); },
    open, unlink, close(_, cb) { cb(); },
    write(_, b, off, len, pos, cb) { cb(); },
  });
  const send = (size = 50_000_000_000) => run('send', { name: 'video.mp4', size, data: new ArrayBuffer(1024 * 1024) });
  await assert.rejects(send(85_000_000_000), /free space in Ubuntu/);
  assert.equal(open.mock.callCount(), 0);
  const a = await send();
  assert.equal(a.parts, 1);
  await run('cancel', a);
  const b = await send();
  await assert.rejects(run('next', a), /stopped/);
  await assert.rejects(run('next', { ...b, offset: 0, data: new ArrayBuffer(b.length) }), /changed/);
  const c = await send();
  await run('cancel', b);
  await assert.rejects(run('list'), /other file/);
  await assert.rejects(run('next', { ...c, data: new ArrayBuffer(c.length - 1) }), /changed/);
  await send();
  close();
  await new Promise(setImmediate);
  assert.equal(unlink.mock.callCount(), 4);
});

test('desktop files: closing during a picker or SFTP startup retires the transfer, not the rental', async (t) => {
  const d = desktop(t);
  let finish;
  d.bridge.pickSaveFile = () => new Promise((resolve) => { finish = resolve; });
  const saving = d.run('save', { name: 'test.txt', size: 1 });
  await assert.rejects(d.run('list'), /other file/);
  await d.run('cancel');
  await assert.rejects(saving, /stopped/);
  finish(path.resolve('test.txt'));
  assert.equal(d.conn.sftp.mock.callCount(), 0);
  await assert.rejects(d.run('list', { desktopId: 'old' }), /Open the desktop/);
  let open;
  d.conn.sftp = (cb) => { open = cb; };
  const checking = d.run('list');
  d.close();
  await assert.rejects(checking, /stopped/);
  open(null, d.channel);
  assert.equal(d.channel.end.mock.callCount(), 1);
});

test('desktop files: cancelling during exclusive open or a stalled write waits for cleanup, not the write', async (t) => {
  for (const stalled of ['open', 'write']) {
    const events = [];
    let finish, temp;
    const { run } = desktop(t, {
      lstat(_, cb) { cb({ code: STATUS_CODE.NO_SUCH_FILE }); },
      open(file, flags, mode, cb) {
        temp = file;
        if (stalled === 'open') finish = () => cb(null, 'out');
        else cb(null, 'out');
      },
      write(_, bytes, off, len, pos, cb) { events.push('write'); finish = cb; },
      close(_, cb) { events.push('close'); cb(); },
      unlink(file, cb) {
        assert.equal(file, temp);
        setImmediate(() => { events.push('unlink'); cb(); });
      },
      end() { events.push('end'); },
    });
    const sending = assert.rejects(run('send', { name: 'upload.bin', size: 1, data: new ArrayBuffer(1) }), /stopped/);
    await new Promise(setImmediate);
    const cancelled = run('cancel');
    if (stalled === 'open') finish();
    await Promise.all([cancelled, sending]);
    if (stalled === 'write') finish();
    assert.deepEqual(events, [...(stalled === 'write' ? ['write'] : []), 'close', 'unlink', 'end']);
  }
});

test('desktop files: a silent peer cannot block a timed-out transfer during cleanup', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, channel } = desktop(t, {
    lstat(_, cb) { cb({ code: STATUS_CODE.NO_SUCH_FILE }); },
    open(_, flags, mode, cb) { cb(null, 'out'); },
    write() {},
    close() {},
  });
  const sending = assert.rejects(run('send', { name: 'stalled.bin', size: 1, data: new ArrayBuffer(1) }), /timed out/);
  await new Promise(setImmediate);
  t.mock.timers.tick(180000);
  await new Promise(setImmediate);
  t.mock.timers.tick(3000);
  await sending;
  assert.equal(channel.end.mock.callCount(), 1);
  assert.deepEqual(await run('save', { name: 'after.bin', size: 0 }), { saved: false });
});

test('desktop files: save only a complete, unchanged-length file and never replace existing data', async (t) => {
  const dir = fixture(t);
  const file = { name: 'picture.bin', size: 3 };
  const dest = path.join(dir, file.name);
  let regular = false;
  const info = (_, cb) => cb(null, { isFile: () => regular, size: 3 });
  let src;
  const { run, bridge } = desktop(t, {
    lstat: info, fstat: info,
    open(_, flags, cb) { assert.equal(flags, 'r'); cb(null, 'file'); },
    read(_, b, off, len, pos, cb) { cb(null, src.copy(b, off, pos, pos + Math.min(len, 2))); },
    close(_, cb) { cb(); },
  });
  bridge.pickSaveFile = async () => dest;
  await assert.rejects(run('save', file), /changed/);
  regular = true;
  for (src of [Buffer.from('a'), Buffer.from('abcd')]) await assert.rejects(run('save', file), /changed/);
  assert.deepEqual(fs.readdirSync(dir), []);
  src = Buffer.from([0, 255, 32]);
  assert.deepEqual(await run('save', file), { saved: true });
  if (process.platform === 'win32') assert.match(fs.readFileSync(`${dest}:Zone.Identifier`, 'utf8'), /ZoneId=3/);
  src = Buffer.from('new');
  await assert.rejects(run('save', file), /already exists/);
  assert.deepEqual(fs.readFileSync(dest), Buffer.from([0, 255, 32]));
  assert.deepEqual(fs.readdirSync(dir), [file.name]);
});

test('desktop files: large Save as keeps partial data private, and cancellation removes it', async (t) => {
  const dir = fixture(t);
  const file = { name: 'movie.mp4', size: 2 * 1024 * 1024 + 47 };
  const dest = path.join(dir, file.name);
  const src = crypto.randomBytes(file.size);
  const info = (_, cb) => cb(null, { isFile: () => true, size: src.length });
  const { run, bridge } = desktop(t, {
    lstat: info, fstat: info,
    open(_, flags, cb) { cb(null, 'file'); },
    read(_, b, off, len, pos, cb) {
      assert.ok(b.length <= 1024 * 1024);
      cb(null, src.copy(b, off, pos, pos + Math.min(len, 33333)));
    },
    close(_, cb) { cb(); },
  });
  bridge.pickSaveFile = async () => dest;
  const part = await run('save', file);
  assert.ok(part.transferId);
  assert.equal(part.offset, 1024 * 1024);
  assert.ok(!fs.existsSync(dest));
  await run('cancel', part);
  assert.deepEqual(fs.readdirSync(dir), []);
  let race = await run('save', file);
  fs.writeFileSync(dest, 'keep this one');
  await assert.rejects(async () => {
    while (race.transferId) race = await run('next', race);
  }, /already exists/);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'keep this one');
  assert.deepEqual(fs.readdirSync(dir), [file.name]);
  fs.unlinkSync(dest);
  let step = await run('save', file);
  while (step.transferId) {
    assert.ok(!fs.existsSync(dest));
    step = await run('next', step);
  }
  assert.deepEqual(step, { saved: true });
  assert.deepEqual(fs.readFileSync(dest), src);
});

test('desktop files: 20 MiB round trip through the engine, Direct adapter and SSH/SFTP', { timeout: 60000 }, async (t) => {
  const dir = fixture(t);
  const chunk = 1024 * 1024;
  const file = { name: 'Round trip.bin', size: 20 * chunk + 37 };
  const source = path.join(dir, 'source.bin');
  const partial = path.join(dir, 'guest.part');
  const guestFile = path.join(dir, file.name);
  const saved = path.join(dir, 'saved.bin');
  const expected = crypto.createHash('sha256');
  for (let off = 0; off < file.size; off += chunk) {
    const bytes = crypto.randomBytes(Math.min(chunk, file.size - off));
    fs.appendFileSync(source, bytes);
    expected.update(bytes);
  }
  const blob = await fs.openAsBlob(source);
  const hash = expected.digest('hex');

  // An isolated guest with a single data file. Never interpret a guest path as a local path.
  function serve(sftp) {
    const folder = '/home/fc/data';
    const target = `${folder}/${file.name}`;
    const ok = (id) => sftp.status(id, STATUS_CODE.OK);
    let fd, temp, listed;
    sftp.on('LSTAT', (id, name) => {
      if (name === folder) return sftp.attrs(id, fs.statSync(dir));
      assert.equal(name, target);
      if (fs.existsSync(guestFile)) sftp.attrs(id, fs.statSync(guestFile));
      else sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
    });
    sftp.on('OPENDIR', (id) => sftp.handle(id, Buffer.from('dir')));
    sftp.on('READDIR', (id) => {
      if (listed) return sftp.status(id, STATUS_CODE.EOF);
      listed = true;
      sftp.name(id, [{ filename: file.name, longname: file.name, attrs: fs.statSync(guestFile) }]);
    });
    sftp.on('OPEN', (id, name, flags) => {
      if (name !== target) temp = name;
      assert.equal(flagsToString(flags), temp ? 'wx' : 'r');
      fd = fs.openSync(temp ? partial : guestFile, flagsToString(flags));
      sftp.handle(id, Buffer.from('file'));
    });
    sftp.on('FSTAT', (id) => sftp.attrs(id, fs.fstatSync(fd)));
    sftp.on('WRITE', (id, handle, offset, bytes) => {
      assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, offset), bytes.length);
      ok(id);
    });
    sftp.on('READ', (id, handle, offset, length) => {
      const bytes = Buffer.alloc(length);
      const n = fs.readSync(fd, bytes, 0, length, offset);
      if (n) sftp.data(id, bytes.subarray(0, n));
      else sftp.status(id, STATUS_CODE.EOF);
    });
    sftp.on('CLOSE', (id) => {
      if (fd !== undefined) fs.closeSync(fd);
      fd = undefined;
      ok(id);
    });
    sftp.on('REMOVE', (id, name) => { assert.equal(name, temp); fs.unlinkSync(partial); ok(id); });
    sftp.on('RENAME', (id, from, to) => {
      assert.deepEqual([from, to], [temp, target]);
      fs.linkSync(partial, guestFile);
      fs.unlinkSync(partial);
      ok(id);
    });
    sftp.on('close', () => { if (fd !== undefined) fs.closeSync(fd); });
  }

  // Loop the Direct adapter back in memory: no listener, real account or VM.
  const a = new RelayStream({ send: (frame) => setImmediate(() => b.onFrame(frame)), close() {} });
  const b = new RelayStream({ send: (frame) => setImmediate(() => a.onFrame(frame)), close() {} });
  function identity() {
    const key = newDeviceKey();
    return { publicKey: key.public, privateKey: crypto.createPrivateKey(key.private) };
  }
  const hostId = identity(), renterId = identity();
  const [host, renter] = await Promise.all([
    secureAccept(a, { identity: hostId, authorize: (peer) => peer === renterId.publicKey }),
    secureConnect(b, { identity: renterId, expectedPeer: hostId.publicKey, purpose: { kind: 'ssh' } }),
  ]);
  const guest = new Server({ hostKeys: [newSshKey('test').private] }, (peer) => {
    peer.on('authentication', (ctx) => ctx.accept());
    peer.on('session', (accept) => accept().on('sftp', (start) => serve(start())));
  });
  const client = new Client();
  const d = desktop(t);
  t.after(() => { d.close(); client.destroy(); renter.destroy(); host.destroy(); });
  guest.injectSocket(host);
  const ready = once(client, 'ready');
  client.connect({ sock: renter, username: 'fc' });
  await ready;
  d.conn.sftp = (cb) => client.sftp((err, channel) => {
    // The ssh2 test server doesn't advertise OpenSSH's free-space extension.
    if (channel) channel.ext_openssh_statvfs = d.channel.ext_openssh_statvfs;
    cb(err, channel);
  });
  d.bridge.pickSaveFile = async () => saved;
  const engine = Object.assign(Object.create(Engine.prototype), { renterRole: d.role, user: {}, identity: { deviceId: 'fixture' } });
  const call = (action, args) => engine.call('desktop.files', structuredClone({ ...d.id, action, ...args }));
  const send = async () => call('send', { ...file, data: await blob.slice(0, chunk).arrayBuffer() });
  await call('cancel', await send());
  assert.deepEqual(fs.readdirSync(dir), ['source.bin']);
  for (const upload of [true, false]) {
    let step = upload ? await send() : await call('save', file);
    while (step.transferId) {
      const { transferId, offset, length } = step;
      assert.equal(length, Math.min(chunk, file.size - offset));
      assert.ok(!fs.existsSync(upload ? guestFile : saved));
      const data = upload ? await blob.slice(offset, offset + length).arrayBuffer() : undefined;
      step = await call('next', { transferId, offset, data });
    }
    assert.deepEqual(step, upload ? { sent: true } : { saved: true });
    const actual = crypto.createHash('sha256');
    for await (const bytes of fs.createReadStream(upload ? guestFile : saved)) actual.update(bytes);
    assert.equal(actual.digest('hex'), hash);
    if (upload) assert.deepEqual((await call('list')).files, [file]);
  }
});
