'use strict';
// Runs ONE work package on a mini-PC over its SSH connection (SSH runs end to end inside the encrypted tunnel, and
// through Tor in private mode; the host app only relays encrypted bytes):
//   1. pack the files into package 1: one .tar.gz on this PC (job.json + files/... + the small fc-run.py runner)
//   2. send that one file (SFTP, with progress)
//   3. one command on the mini-PC: check its sha256, open it, run the job, pack ONLY new/changed files into
//      package 2 (result.json + files/...) and print package 2's sha256
//   4. bring that one file back (SFTP, with progress), check its sha256 and open it safely into the result folder
// Used by "Add to My Computer" packages and by Turbo jobs (engine/turbo.js).
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { createPackage, openPackage, sha256File, unpackLimit, packageError } = require('./pack');

const GUEST_DATA = '/home/fc/data';
const DRIVER = fs.readFileSync(path.join(__dirname, 'guest', 'fc-run.py'));
const RESULT_JSON_MAX = 8 * 1024 * 1024;

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const isId = (s) => /^[A-Za-z0-9_-]{4,64}$/.test(String(s));

const GUEST_ERRORS = {
  folder: 'The part could not make a work folder. Its disk may be full.',
  missing: 'The package did not arrive on the part. Try again.',
  damaged: 'The package was damaged on the way. Try again.',
  'no-python': "This host's mini-PC can't open packages yet. Try another part.",
  unpack: 'The part could not open the package. Its disk may be full.',
  start: 'The part could not start the command.',
  runner: 'Something went wrong on the part while it packed the results.',
};

function offlineError() {
  const e = new Error('The part went offline.');
  e.offline = true;
  return e;
}

function stoppedError() {
  const e = new Error('The package was stopped.');
  e.stopped = true;
  return e;
}

// One SFTP session per SSH connection, opened on first use and shared by every package on that part.
const sftps = new WeakMap();
function sftpFor(conn) {
  let p = sftps.get(conn);
  if (!p) {
    p = new Promise((resolve, reject) => {
      try {
        conn.sftp((err, s) => (err ? reject(err) : resolve(s)));
      } catch (e) {
        reject(e);
      }
    });
    sftps.set(conn, p);
    const drop = () => {
      if (sftps.get(conn) === p) sftps.delete(conn);
    };
    p.then((s) => {
      s.on('close', drop);
      s.on('end', drop);
      s.on('error', drop);
    }, drop);
  }
  return p;
}

// Rejects once the SSH connection ends or closes (the host went away).
function watchConn(conn) {
  let off = () => {};
  const promise = new Promise((_, reject) => {
    const fail = () => reject(offlineError());
    conn.once('end', fail);
    conn.once('close', fail);
    off = () => {
      conn.off('end', fail);
      conn.off('close', fail);
    };
  });
  promise.catch(() => {});
  return { promise, off };
}

function putFile(sftp, local, remote, step) {
  return new Promise((resolve, reject) => {
    sftp.fastPut(local, remote, { step: (sent) => step(sent) }, (err) => (err ? reject(err) : resolve()));
  });
}

function getFile(sftp, remote, local, step) {
  return new Promise((resolve, reject) => {
    sftp.fastGet(remote, local, { step: (got) => step(got) }, (err) => (err ? reject(err) : resolve()));
  });
}

// The one command that opens and runs a package in the mini-PC (bash, busybox tools, python3).
function runScript(id, sha256, staleIds = []) {
  const stale = staleIds.filter(isId);
  return [
    `B=${GUEST_DATA}; D="$B/fc-packages/${id}"; IN="$B/.fc-${id}.in.tar.gz"`,
    // packages this PC gave up on (e.g. after a disconnect), then anything older than a day that is not running
    'fc_drop() { g=$(cat "$1/pgid" 2>/dev/null); [ -n "$g" ] && kill -TERM -- "-$g" 2>/dev/null; rm -rf -- "$1"; }',
    ...stale.map((s) => `[ -d "$B/fc-packages/${s}" ] && fc_drop "$B/fc-packages/${s}"`),
    'for d in $(find "$B/fc-packages" -mindepth 1 -maxdepth 1 -type d -mmin +1440 2>/dev/null); do '
      + 'p=$(cat "$d/pid" 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then continue; fi; fc_drop "$d"; done',
    'find "$B" -maxdepth 1 -name ".fc-*.in.tar.gz" -mmin +1440 -exec rm -f {} + 2>/dev/null',
    'mkdir -p "$D" && cd "$D" || { echo "@@fc:error:folder@@" >&2; exit 90; }',
    'echo $$ > pid',
    'echo "@@fc:opening@@" >&2',
    'mv -f "$IN" in.tar.gz || { echo "@@fc:error:missing@@" >&2; exit 91; }',
    `[ "$(sha256sum in.tar.gz | cut -d' ' -f1)" = "${sha256}" ] || { echo "@@fc:error:damaged@@" >&2; exit 92; }`,
    'command -v python3 >/dev/null 2>&1 || { echo "@@fc:error:no-python@@" >&2; exit 93; }',
    // busybox tar first; Python's tarfile (safe "data" filter) for anything busybox can't read, e.g. long pax names
    'tar -xzf in.tar.gz 2>/dev/null || python3 -c \'import tarfile\nt = tarfile.open("in.tar.gz")\n'
      + 'try:\n    t.extractall(".", filter="data")\nexcept TypeError:\n    t.extractall(".")\' '
      + '|| { echo "@@fc:error:unpack@@" >&2; exit 94; }',
    'rm -f in.tar.gz',
    'exec python3 fc-run.py',
  ].join('\n');
}

// Runs the script; stdout is the job's own output, stderr carries "@@fc:...@@" progress markers.
function execPackage(conn, script, { onOutput, onMarker }) {
  return new Promise((resolve, reject) => {
    try {
      conn.exec(`bash -lc ${shq(script)}`, (err, ch) => {
        if (err) {
          reject(err);
          return;
        }
        const text = new StringDecoder('utf8');
        let errBuf = '';
        const diag = [];
        let code = null;
        let signal = null;
        ch.on('data', (d) => {
          const s = text.write(d);
          if (s) onOutput(s);
        });
        ch.stderr.on('data', (d) => {
          errBuf += d.toString('utf8');
          for (let i = errBuf.indexOf('\n'); i >= 0; i = errBuf.indexOf('\n')) {
            const line = errBuf.slice(0, i).replace(/\r$/, '');
            errBuf = errBuf.slice(i + 1);
            const m = /^@@fc:([a-z-]+)(?::(.*))?@@$/.exec(line);
            if (m) onMarker(m[1], m[2] === undefined ? [] : m[2].split(':'));
            else if (line.trim()) {
              diag.push(line.slice(0, 300));
              if (diag.length > 12) diag.shift();
            }
          }
          if (errBuf.length > 65536) errBuf = errBuf.slice(-4096);
        });
        ch.on('exit', (c, sig) => {
          code = c;
          signal = sig || null;
        });
        ch.on('close', () => {
          const rest = text.end();
          if (rest) onOutput(rest);
          resolve({ code, signal, diag });
        });
      });
    } catch (e) {
      reject(e);
    }
  });
}

// Best effort, never waits long: stops anything still running for these packages on the mini-PC and removes
// their folders (and uploads that never got opened). Resolves true when the mini-PC ran it.
function dropRemote(conn, ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter(isId);
  if (!list.length) return Promise.resolve(false);
  const script = [
    `B=${GUEST_DATA}`,
    'fc_drop() { g=$(cat "$1/pgid" 2>/dev/null); [ -n "$g" ] && kill -TERM -- "-$g" 2>/dev/null; rm -rf -- "$1"; }',
    ...list.map((s) => `fc_drop "$B/fc-packages/${s}"; rm -f "$B/.fc-${s}.in.tar.gz"`),
    'true',
  ].join('\n');
  return new Promise((resolve) => {
    try {
      conn.exec(`bash -lc ${shq(script)}`, (err, ch) => {
        if (err) {
          resolve(false);
          return;
        }
        const timer = setTimeout(() => {
          try {
            ch.close();
          } catch {
            // already closed
          }
        }, 60000);
        timer.unref?.();
        ch.on('data', () => {});
        ch.stderr.on('data', () => {});
        ch.on('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    } catch {
      resolve(false); // the connection is gone; a later package cleans up
    }
  });
}
const cleanupRemote = (conn, id) => {
  dropRemote(conn, [id]).catch(() => {});
};

// Errors that mean "the connection to the part is gone" rather than "the package is bad".
const LOST = /Not connected|No response from server|connection closed|Channel open failure|socket hang up|ECONNRESET|EPIPE/i;

// Folder names in a package must be unique: two picked files with the same name become "a.txt" and "a (2).txt".
function uniqueRels(list) {
  const seen = new Set();
  return list.map((f) => {
    let rel = f.rel;
    const ext = path.posix.extname(rel);
    const stem = rel.slice(0, rel.length - ext.length);
    for (let i = 2; seen.has(rel.toLowerCase()); i += 1) rel = `${stem} (${i})${ext}`;
    seen.add(rel.toLowerCase());
    return { local: f.local, rel };
  });
}

/**
 * @param o.conn       ssh2 Client of the part's mini-PC (ready, private disk unlocked)
 * @param o.id         package id (letters/digits), also the name of its work folder on the mini-PC
 * @param o.files      [{ local, rel }] what to send (rel: '/'-separated path inside the package)
 * @param o.command    shell command, runs in the folder that holds the files
 * @param o.dest       folder for the results on this PC; o.overwrite lets results replace files there (fc run)
 * @param o.tempDir    folder for the two package files on this PC (removed at the end)
 * @param o.onStep(step, info)  'packing' | 'sending' | 'opening' | 'computing' | 'packing-results' | 'receiving' | 'unpacking'
 * @param o.onOutput(text)      what the command prints, live
 * @param o.shouldStop()        true = stop as soon as possible
 * @returns { exitCode, seconds, files: [{ path, size, sha256 }], skipped, outputTail, in: { bytes, files, rawBytes }, out: { bytes } }
 */
async function runPackage(o) {
  const {
    conn, id, tool = 'command', command, files = [], dirs = [], dest, overwrite = false, tempDir, staleIds = [],
    onStep = () => {}, onOutput = () => {}, shouldStop = () => false,
  } = o;
  if (!isId(id)) throw new Error('bad package id');
  const gone = watchConn(conn);
  const guard = async (p) => {
    const v = await Promise.race([p, gone.promise]);
    if (shouldStop()) throw stoppedError();
    return v;
  };
  const inFile = path.join(tempDir, 'in.tar.gz');
  const outFile = path.join(tempDir, 'out.tar.gz');
  const remoteIn = `${GUEST_DATA}/.fc-${id}.in.tar.gz`;
  let ran = false;
  try {
    await fsp.mkdir(tempDir, { recursive: true });
    const list = uniqueRels(files);
    onStep('packing', { done: 0, total: 0, files: list.length });
    const p1 = await createPackage({
      out: inFile,
      files: list.map((f) => ({ local: f.local, rel: `files/${f.rel}` })),
      dirs: dirs.map((d) => `files/${d}`),
      before: [{ name: 'fc-run.py', data: DRIVER }],
      after: (done) => [{
        name: 'job.json',
        data: JSON.stringify({
          v: 1, tool, command, created: new Date().toISOString(),
          files: done.map((f) => ({ path: f.path.replace(/^files\//, ''), size: f.size, sha256: f.sha256 })),
        }, null, 1),
      }],
      onProgress: (done, total) => onStep('packing', { done, total, files: list.length }),
    });
    if (shouldStop()) throw stoppedError();
    const pkgIn = { bytes: p1.bytes, files: list.length, rawBytes: p1.rawBytes, sha256: p1.sha256 };
    onStep('sending', { sent: 0, total: p1.bytes, package: pkgIn });
    const sftp = await guard(sftpFor(conn));
    await guard(putFile(sftp, inFile, remoteIn, (sent) => onStep('sending', { sent, total: p1.bytes, package: pkgIn })));
    await fsp.rm(inFile, { force: true });

    let result = null;
    let guestError = null;
    ran = true;
    const res = await guard(execPackage(conn, runScript(id, p1.sha256, staleIds), {
      onOutput,
      onMarker: (what, args) => {
        if (what === 'opening') onStep('opening', {});
        else if (what === 'computing') onStep('computing', {});
        else if (what === 'packing') onStep('packing-results', {});
        else if (what === 'result') result = { sha256: String(args[0] || ''), bytes: Number(args[1]) };
        else if (what === 'error') guestError = { kind: args[0], detail: args.slice(1).join(':') };
      },
    }));
    if (guestError) {
      const base = GUEST_ERRORS[guestError.kind] || 'Something went wrong on the part.';
      const e = new Error(guestError.detail ? `${base} (${guestError.detail})` : base);
      e.user = true;
      throw e;
    }
    if (!result || !/^[0-9a-f]{64}$/.test(result.sha256) || !Number.isSafeInteger(result.bytes)) {
      if (res.code === null) throw offlineError();
      const e = new Error(`The part stopped before the package was finished${res.diag.length ? `: ${res.diag.slice(-2).join(' ')}` : '.'}`);
      e.user = true;
      throw e;
    }

    onStep('receiving', { got: 0, total: result.bytes });
    try {
      const st = await fsp.statfs(path.dirname(outFile));
      if (Number(st.bavail) * Number(st.bsize) < result.bytes * 1.1) {
        throw packageError('There is not enough free space on your PC for the result package.', 'disk-full');
      }
    } catch (e) {
      if (e.user) throw e;
    }
    await guard(getFile(sftp, `${GUEST_DATA}/fc-packages/${id}/out.tar.gz`, outFile, (got) => onStep('receiving', { got, total: result.bytes })));
    gone.off();
    cleanupRemote(conn, id);
    const got = await sha256File(outFile);
    if (got !== result.sha256) throw packageError('The result package was damaged on the way back. Try again.', 'damaged');

    onStep('unpacking', { done: 0, total: result.bytes });
    let summary = null;
    const opened = await openPackage(outFile, dest, {
      strip: 'files/',
      keep: { 'result.json': RESULT_JSON_MAX },
      maxBytes: unpackLimit(result.bytes),
      overwrite,
      onProgress: (done, total) => onStep('unpacking', { done, total }),
      verify: ({ meta, files: opened }) => {
        try {
          summary = JSON.parse(meta['result.json'].toString('utf8'));
        } catch {
          throw packageError('The result package has no readable result.json.', 'damaged');
        }
        const want = new Map((Array.isArray(summary.files) ? summary.files : []).map((f) => [String(f.path), f]));
        const ok = opened.length === want.size && opened.every((f) => {
          const w = want.get(f.path);
          return w && Number(w.size) === f.size && String(w.sha256) === f.sha256;
        });
        if (!ok) throw packageError('The result package does not match its own list. It may be damaged.', 'damaged');
      },
    });
    return {
      exitCode: Number.isInteger(summary.exitCode) ? summary.exitCode : null,
      seconds: Number(summary.seconds) || 0,
      files: opened.files,
      skipped: Array.isArray(summary.skipped) ? summary.skipped.slice(0, 50) : [],
      outputTail: String(summary.outputTail || ''),
      in: pkgIn,
      out: { bytes: result.bytes, files: opened.files.length },
    };
  } catch (e) {
    if (ran && !e.offline) cleanupRemote(conn, id);
    if (!e.user && !e.offline && !e.stopped && LOST.test(String(e.message))) throw offlineError();
    throw e;
  } finally {
    gone.off();
    await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

module.exports = { runPackage, runScript, sftpFor, dropRemote, uniqueRels, GUEST_DATA, isId };
