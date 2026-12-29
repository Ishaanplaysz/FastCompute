'use strict';
// One file at a time on the renter's existing SSH login. The renderer supplies bytes, never a local path.
const fs = require('node:fs/promises');
const path = require('node:path');
const { utils: { sftp: { STATUS_CODE } } } = require('ssh2');
const { newId } = require('../util');
const { retry } = require('../storage/fsutil');

const DIR = '/home/fc/data';
const PART_BYTES = 50_000_000_000;
const CHUNK_BYTES = 1024 * 1024;
const PACKET_BYTES = 128 * 1024;
const IDLE_MS = 180000;
const CLEANUP_MS = 2000;
const MAX_FILES = 100;
const DATA_EXT = /\.(?:txt|json|csv|pdf|png|jpe?g|webp|gif|mp4|wav|mp3|blend|zip|gz|bin)$/i;
class FileProblem extends Error {}

function plainName(name) {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 180 &&
    name.trim() === name && !name.startsWith('.') && !name.endsWith('.') &&
    !/[\p{C}\p{Zl}\p{Zp}<>:"/\\|?*\ufffd]/u.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d) *(?:\.|$)/i.test(name.normalize('NFKC'));
}

const validSize = (size) => Number.isSafeInteger(size) && size >= 0;
const changed = () => new FileProblem('That file changed. Press Refresh and choose it again.');

// Never send a chunk across a part boundary. Offsets are absolute, including past 4 GB.
function fileSlice(size, offset) {
  const part = Math.floor(offset / PART_BYTES);
  return {
    offset, part: part + 1, parts: Math.max(1, Math.ceil(size / PART_BYTES)),
    length: Math.min(CHUNK_BYTES, size - offset, PART_BYTES - offset % PART_BYTES),
  };
}

// Use a directory handle, not readdir(path), so a guest cannot make us collect an unlimited list.
async function* list(call) {
  const dir = await call('opendir', DIR);
  const files = [];
  let limited = true;
  try {
    for (let page = 0; page < 10; page++) {
      let entries;
      try {
        entries = await call('readdir', dir);
      } catch (e) {
        if (e.code !== STATUS_CODE.EOF) throw e;
        limited = false;
        break;
      }
      for (const { filename: name, attrs } of entries) {
        if (!plainName(name) || !attrs?.isFile() || !validSize(attrs.size)) continue;
        files.push({ name, size: attrs.size });
        if (files.length === MAX_FILES) break;
      }
      if (files.length === MAX_FILES) break;
    }
  } finally {
    await call('close', dir);
  }
  return { files: files.sort((a, b) => a.name.localeCompare(b.name)), limited };
}

// Keep a small window of SFTP packets in flight on high-latency connections.
async function packets(length, work) {
  const pending = [];
  for (let off = 0; off < length; off += PACKET_BYTES) {
    pending.push(work(off, Math.min(PACKET_BYTES, length - off)));
  }
  await Promise.all(pending);
}

async function* send(call, name, size, data) {
  const target = `${DIR}/${name}`;
  try {
    await call('lstat', target);
    throw new FileProblem('That name is already in Ubuntu. Rename the file and try again.');
  } catch (e) {
    if (e.code !== STATUS_CODE.NO_SUCH_FILE) throw e;
  }
  const space = await call('ext_openssh_statvfs', DIR);
  const free = Number(space.f_bavail) * Number(space.f_frsize);
  if (!Number.isFinite(free) || free < size) throw new FileProblem('Not enough free space in Ubuntu for the whole file.');
  const temp = `${DIR}/.fc-${newId(16)}.part`;
  const handle = await call('open', temp, 'wx', 0o600);
  let sent = false;
  try {
    try {
      // Assemble each part at its final position in Ubuntu. No second copy of a large file is needed.
      let offset = 0;
      do {
        const slice = fileSlice(size, offset);
        if (offset) {
          const next = yield slice;
          if (next.offset !== offset) throw changed();
          data = next.data;
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength !== slice.length) throw changed();
        const bytes = Buffer.from(data);
        await packets(bytes.length, (off, len) => call('write', handle, bytes, off, len, offset + off));
        offset += bytes.length;
        if (offset % PART_BYTES === 0 || offset === size) {
          const stat = await call('fstat', handle);
          if (!stat.isFile() || stat.size !== offset) throw changed();
        }
      } while (offset < size);
    } finally {
      await call('close', handle);
    }
    // OpenSSH's standard SFTP v3 rename refuses an existing destination (NOT posix-rename).
    await call('rename', temp, target);
    sent = true;
    return { sent: true };
  } finally {
    if (!sent) await call('unlink', temp);
  }
}

async function* read(call, name, size, dest, signal) {
  const file = `${DIR}/${name}`;
  const first = await call('lstat', file);
  const check = (st) => {
    if (!st?.isFile() || st.size !== size || st.mtime !== first.mtime) throw changed();
  };
  check(first);
  const handle = await call('open', file, 'r');
  try {
    check(await call('fstat', handle));
    const bytes = Buffer.alloc(CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
      const slice = fileSlice(size, offset);
      if (offset && (yield slice).offset !== offset) throw changed();
      await packets(slice.length, async (off, len) => {
        while (len > 0) {
          const count = await call('read', handle, bytes, off, len, offset + off);
          if (!Number.isSafeInteger(count) || count <= 0 || count > len) throw changed();
          off += count;
          len -= count;
        }
      });
      await dest.writeFile(bytes.subarray(0, slice.length), { signal });
      offset += slice.length;
    }
    if (await call('read', handle, bytes, 0, 1, size) !== 0) throw changed();
    check(await call('fstat', handle));
  } finally {
    await call('close', handle);
  }
}

async function* saveNew(call, name, size, dest, signal) {
  const space = await fs.statfs(path.dirname(dest));
  if (space.bavail * space.bsize < size) throw new FileProblem('Not enough free space on this PC for the whole file.');
  try {
    await fs.lstat(dest);
    throw new FileProblem('That file already exists. Choose a new name.');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const temp = path.join(path.dirname(dest), `.fc-${newId(16)}.part`);
  const file = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      yield* read(call, name, size, file, signal);
      await file.sync();
    } finally {
      await file.close();
    }
    if (process.platform === 'win32') {
      await fs.writeFile(`${temp}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    }
    signal.throwIfAborted();
    // Publish only complete files, atomically and without replacing an existing file or link.
    await fs.link(temp, dest);
    return { saved: true };
  } finally {
    await retry(() => fs.unlink(temp));
  }
}

async function* withSftp(conn, signal, work) {
  signal.throwIfAborted();
  let channel, stopped, cleanupTimer;
  const pending = new Map();
  const stop = (err) => {
    stopped = err;
    for (const fail of pending.keys()) fail(err);
    pending.clear();
  };
  const abort = () => {
    if (!channel) return stop(signal.reason);
    // Interrupt data immediately. Give an exclusive open (so we know we own the temp),
    // an already-issued rename, and cleanup a short chance to finish before closing SSH's channel.
    cleanupTimer = setTimeout(() => stop(signal.reason), CLEANUP_MS);
    for (const [fail, method] of pending) {
      if (['open', 'rename', 'close', 'unlink'].includes(method)) continue;
      pending.delete(fail);
      fail(signal.reason);
    }
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      pending.set(reject, 'sftp');
      conn.sftp((err, sftp) => {
        pending.delete(reject);
        if (err) return reject(err);
        sftp.on('error', stop);
        if (signal.aborted) return sftp.end();
        channel = sftp;
        sftp.once('close', () => stop(new FileProblem('Ubuntu closed the file connection. Try again.')));
        resolve();
      });
    });
    const call = (method, ...args) => new Promise((resolve, reject) => {
      if (stopped) return reject(stopped);
      if (signal.aborted && method !== 'close' && method !== 'unlink') return reject(signal.reason);
      pending.set(reject, method);
      channel[method](...args, (err, value) => {
        pending.delete(reject);
        if (err) reject(err);
        else resolve(value);
      });
    });
    const dir = await call('lstat', DIR);
    if (!dir.isDirectory()) throw new FileProblem('The Ubuntu data folder is unavailable.');
    return yield* work(call);
  } finally {
    clearTimeout(cleanupTimer);
    signal.removeEventListener('abort', abort);
    channel?.end();
  }
}

async function pickDestination(bridge, name, signal) {
  const suggested = DATA_EXT.test(name) ? name : `${name}.bin`;
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      bridge.pickSaveFile({
        title: 'Save a new file from Ubuntu', defaultPath: plainName(suggested) ? suggested : 'Download.bin',
      }).then(resolve, reject);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function* copy(conn, bridge, signal, { action, name, size, data }) {
  try {
    if (action === 'list') return yield* withSftp(conn, signal, list);
    if (!plainName(name)) throw new FileProblem('Use a plain file name that works on Windows, not a folder or hidden file.');
    if (!validSize(size)) throw new FileProblem('Choose a file with a valid size.');
    if (action === 'send') {
      if (!(data instanceof ArrayBuffer) || data.byteLength !== fileSlice(size, 0).length) throw new FileProblem('Choose the file again.');
      return yield* withSftp(conn, signal, (call) => send(call, name, size, data));
    }
    if (action !== 'save') throw new FileProblem('Choose Send or Save.');
    const dest = await pickDestination(bridge, name, signal);
    signal.throwIfAborted();
    if (!dest) return { saved: false };
    if (!path.isAbsolute(dest) || !plainName(path.basename(dest)) || !DATA_EXT.test(dest) ||
        (process.platform === 'win32' && (!/^[a-z]:\\/i.test(dest) || dest.slice(2).includes(':')))) {
      throw new FileProblem('Choose a new local file. Use .bin for unrecognized file types.');
    }
    return yield* withSftp(conn, signal, (call) => saveNew(call, name, size, dest, signal));
  } catch (e) {
    if (signal.aborted) throw new Error(signal.reason?.name === 'TimeoutError' ? 'File transfer timed out.' : 'File transfer stopped.');
    if (e instanceof FileProblem) throw e;
    if (e.code === 'EEXIST') throw new Error('That file already exists. Choose a new name.');
    // SFTP errors can contain the guest's own text; local file errors can include private paths.
    throw new Error('Could not transfer files. Check the connection, folder and free space, then try again.');
  }
}

// A step is one bounded RPC. The timeout applies to a stalled step or idle picker, not the whole file.
async function desktopFiles(conn, bridge, desktop, p) {
  let transfer = desktop.transfer;
  if (p.action === 'cancel') {
    if (transfer && (!p.transferId || transfer.id === p.transferId)) await transfer.stop();
    return {};
  }
  if (p.action === 'next') {
    if (!transfer || transfer.id !== p.transferId) throw new Error('That transfer stopped. Choose the file again.');
  } else {
    if (transfer) throw new Error('Wait for the other file to finish.');
    const controller = new AbortController();
    const session = desktop.request.signal;
    const iterator = copy(conn, bridge, controller.signal, p);
    const clear = () => {
      clearTimeout(transfer.timer);
      session.removeEventListener('abort', cancel);
      if (desktop.transfer === transfer) desktop.transfer = null;
    };
    const stop = async (reason) => {
      clear();
      controller.abort(reason);
      await iterator.return();
    };
    const cancel = () => stop().catch(() => console.warn('Could not finish desktop file cleanup.'));
    transfer = desktop.transfer = { id: newId(16), iterator, clear, stop, cancel };
    session.addEventListener('abort', cancel, { once: true });
  }
  if (transfer.busy) throw new Error('Wait for the other file step to finish.');
  transfer.busy = true;
  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(() => transfer.stop(new DOMException('File transfer timed out.', 'TimeoutError'))
    .catch(() => console.warn('Could not finish timed-out desktop file cleanup.')), IDLE_MS);
  try {
    const { done, value } = await transfer.iterator.next(p);
    if (!done) {
      if (desktop.transfer !== transfer) throw new Error('File transfer stopped.');
      transfer.timer.refresh();
      return { transferId: transfer.id, ...value };
    }
    transfer.clear();
    return value;
  } catch (e) {
    transfer.clear();
    throw e;
  } finally {
    transfer.busy = false;
  }
}

module.exports = { desktopFiles, fileSlice };
