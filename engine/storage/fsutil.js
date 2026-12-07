'use strict';
// File helpers shared by the storage host and client. On Windows, antivirus and the search
// indexer briefly lock fresh files, so renames and deletes are retried a few times.
const crypto = require('node:crypto');
const fsp = require('node:fs').promises;
const path = require('node:path');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 5 || !RETRY_CODES.has(e.code)) throw e;
      await sleep(40 * 2 ** i);
    }
  }
}

// Size of a regular file, or null when there is none.
async function fileSize(file) {
  try {
    const st = await fsp.stat(file);
    return st.isFile() ? st.size : null;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

// Temp file in the same folder, flushed to disk, then renamed over the target:
// a crash never leaves a half-written file under the final name.
async function writeFileAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const fh = await fsp.open(tmp, 'wx');
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await retry(() => fsp.rename(tmp, file));
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

module.exports = { sleep, retry, fileSize, writeFileAtomic };
