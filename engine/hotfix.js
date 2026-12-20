'use strict';
// Hotfixes: an important fix for the SAME version, only the changed files (no new installer). The fix is a signed
// hotfix.json on that version's GitHub release (signed like latest.json, with the key in engine/update-key.js) that
// lists the files; each file is an asset of the same release. Only hotfixes marked critical are used.
//
// This part checks for one (soon after the start, then every 30 minutes), downloads and checks every file into
// %LOCALAPPDATA%\FastCompute\hotfix\staged\<n>, waits until nobody is using this PC (at most 1 hour) and asks the app
// to restart. app/main/hotfix-boot.js puts the files in at that start (before they are loaded), keeps them when
// FastCompute runs fine and takes them back out when it does not. The "Important notice" afterwards comes from there.
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { UPDATE_PUBLIC_KEY_PEM, DEFAULT_REPO } = require('./update-key');
const { ALLOWED_ROOTS, MAX_FILES, MAX_FILE_BYTES, safeHotfixPath } = require('../app/main/hotfix-boot');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const VERSION_RE = /^\d{1,5}(\.\d{1,5}){1,3}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const ASSET_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_NOTES = 1000;
const REQUEST_TIMEOUT_MS = 30 * SECOND;

/** The parts of a (signature-checked) hotfix.json for THIS app version, or null if anything is off. */
function parseHotfix(json, appVersion) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const app = String(appVersion || '').trim().replace(/^[vV]/, '');
  const { version, number, files } = json;
  if (typeof version !== 'string' || !VERSION_RE.test(version) || version !== app) return null;
  if (!Number.isInteger(number) || number < 1 || number > 9999) return null;
  if (json.critical !== undefined && typeof json.critical !== 'boolean') return null;
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) return null;
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const f of files) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    const p = safeHotfixPath(f.path);
    if (!p || seen.has(p.toLowerCase())) return null; // Windows paths ignore case
    seen.add(p.toLowerCase());
    if (!Number.isInteger(f.size) || f.size < 0 || f.size > MAX_FILE_BYTES) return null;
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) return null;
    if (typeof f.asset !== 'string' || !ASSET_RE.test(f.asset) || /^\.+$/.test(f.asset)) return null;
    total += f.size;
    out.push({ path: p, size: f.size, sha256: f.sha256.toLowerCase(), asset: f.asset });
  }
  if (total > MAX_TOTAL_BYTES) return null;
  const notes = typeof json.notes === 'string'
    ? json.notes.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, MAX_NOTES).trim()
    : '';
  return { version, number, critical: json.critical === true, notes, files: out };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (c) => hash.update(c)).on('end', () => resolve(hash.digest('hex')));
  });
}

class HotfixUpdater extends EventEmitter {
  constructor({
    appVersion,
    dataDir,
    repo = DEFAULT_REPO,
    baseUrl = `https://github.com/${repo}`,
    publicKeyPem = UPDATE_PUBLIC_KEY_PEM,
    busy = () => 0,
    restart = async () => {},
    log = () => {},
    fetchImpl = globalThis.fetch,
    firstMs = 45 * SECOND,
    everyMs = 30 * MINUTE,
    pollMs = 20 * SECOND,
    maxWaitMs = 60 * MINUTE,
    restartDelayMs = 10 * SECOND,
  } = {}) {
    super();
    if (!VERSION_RE.test(String(appVersion || '').replace(/^[vV]/, ''))) throw new Error('HotfixUpdater: appVersion is missing or unreadable.');
    if (!dataDir) throw new Error('HotfixUpdater: dataDir is required.');
    this.appVersion = String(appVersion).replace(/^[vV]/, '');
    this.dir = path.join(dataDir, 'hotfix');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this._publicKeyPem = publicKeyPem;
    this._busy = busy;
    this._restart = restart;
    this._log = typeof log === 'function' ? log : () => {};
    this._fetch = (...args) => fetchImpl(...args);
    Object.assign(this, { firstMs, everyMs, pollMs, maxWaitMs, restartDelayMs });
    this._timers = [];
    this._checking = null;
    this._waiting = null;
    this._abort = null;
    this._stopped = false;
    this._phase = 'none'; // none | downloading | waiting | restarting
    this._ready = null; // the downloaded hotfix waiting to go in: { number, notes }
    this._said = new Set(); // things logged once per run
    this._boot = this._readBoot();
    const seen = readJson(path.join(this.dir, 'notice-seen.json'));
    this._seenKey = seen && typeof seen.key === 'string' ? seen.key : '';
  }

  // What app/main/hotfix-boot.js wrote at this start (read only here).
  _readBoot() {
    const s = readJson(path.join(this.dir, 'state.json'));
    if (!s || s.version !== this.appVersion) return { current: null, trial: null, failed: [], event: null };
    return {
      current: s.current && Number.isInteger(s.current.number) ? s.current : null,
      trial: s.trial && Number.isInteger(s.trial.number) ? s.trial : null,
      failed: Array.isArray(s.failed) ? s.failed.filter(Number.isInteger) : [],
      event: s.event && ['applied', 'rolled-back'].includes(s.event.kind) && Number.isInteger(s.event.number) ? s.event : null,
    };
  }

  start() {
    if (this._timers.length || this._stopped) return this;
    const first = setTimeout(() => {
      this.check().catch(() => {});
      const every = setInterval(() => this.check().catch(() => {}), this.everyMs);
      every.unref?.();
      this._timers.push(every);
    }, this.firstMs);
    first.unref?.();
    this._timers.push(first);
    return this;
  }

  stop() {
    this._stopped = true;
    for (const t of this._timers) clearTimeout(t);
    this._timers = [];
    this._abort?.abort();
  }

  /** The hotfix in use (its number), or null. */
  current() {
    return this._boot.current ? this._boot.current.number : null;
  }

  status() {
    return { phase: this._phase, number: this._ready ? this._ready.number : null, notes: this._ready ? this._ready.notes : '' };
  }

  /** The "Important notice" not yet seen: { kind: 'applied'|'rolled-back', number, notes } or null. */
  notice() {
    const e = this._boot.event;
    if (!e) return null;
    const key = `${this.appVersion}|${e.number}|${e.kind}|${e.at || ''}`;
    if (key === this._seenKey) return null;
    return { kind: e.kind, number: e.number, notes: typeof e.notes === 'string' ? e.notes : '' };
  }

  noticeSeen() {
    const e = this._boot.event;
    if (!e) return;
    this._seenKey = `${this.appVersion}|${e.number}|${e.kind}|${e.at || ''}`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, 'notice-seen.json'), `${JSON.stringify({ key: this._seenKey })}\n`);
    } catch (err) {
      this._log(`hotfix: can't save that the notice was seen: ${err.message}`);
    }
    this.emit('changed');
  }

  _once(key, line) {
    if (this._said.has(key)) return;
    this._said.add(key);
    this._log(line);
  }

  _set(phase) {
    if (this._phase === phase) return;
    this._phase = phase;
    this.emit('changed');
  }

  /** Never rejects for network problems. Resolves with the hotfix that is (being) put in, or null. */
  check() {
    if (this._stopped) return Promise.resolve(null);
    if (!this._checking) this._checking = this._runCheck().finally(() => { this._checking = null; });
    return this._checking;
  }

  async _runCheck() {
    const tag = `V${this.appVersion}`;
    let bytes;
    let sig;
    try {
      [bytes, sig] = await Promise.all([
        this._getBytes(`${this.baseUrl}/releases/download/${tag}/hotfix.json`),
        this._getBytes(`${this.baseUrl}/releases/download/${tag}/hotfix.json.sig`),
      ]);
    } catch (err) {
      if (err.status === 404) this._once('none', `hotfix: there is no hotfix for ${tag}`);
      else this._log(`hotfix: can't check: ${err.message}`);
      return null;
    }
    if (!this._verify(bytes, sig)) {
      this._log('hotfix: ignored hotfix.json because its signature is wrong');
      return null;
    }
    let hf = null;
    try {
      hf = parseHotfix(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), this.appVersion);
    } catch {
      hf = null;
    }
    if (!hf) {
      this._once('invalid', 'hotfix: ignored hotfix.json because it is not valid for this version');
      return null;
    }
    if (!hf.critical) {
      this._once(`normal-${hf.number}`, `hotfix ${hf.number} is not marked critical, so it waits for the next update`);
      return null;
    }
    const b = this._readBoot();
    const have = b.current ? b.current.number : 0;
    if (hf.number <= have || b.failed.includes(hf.number) || (b.trial && b.trial.number >= hf.number)) {
      this._once(`have-${hf.number}`, `hotfix ${hf.number}: ${b.failed.includes(hf.number) ? 'it did not work here before, so it is not used again' : 'already in'}`);
      return null;
    }
    if (!this._ready || this._ready.number < hf.number) {
      this._log(`hotfix ${hf.number} for ${tag} is out: downloading ${hf.files.length} file(s)`);
      this._set('downloading');
      try {
        await this._stage(hf, tag, { json: bytes, sig });
      } catch (err) {
        this._log(`hotfix ${hf.number}: download failed: ${err.message}`);
        this._set(this._ready ? 'waiting' : 'none');
        return null;
      }
      this._ready = { number: hf.number, notes: hf.notes };
      this._log(`hotfix ${hf.number}: downloaded and checked`);
    }
    if (!this._waiting) {
      this._waiting = this._waitAndRestart().finally(() => { this._waiting = null; });
    }
    return this._ready;
  }

  async _getBytes(url) {
    const res = await this._fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      if (res.body) res.body.cancel().catch(() => {});
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_JSON_BYTES) throw new Error('response is too large');
    return bytes;
  }

  _verify(bytes, sigBytes) {
    try {
      const sig = Buffer.from(sigBytes.toString('utf8').trim(), 'base64');
      return sig.length > 0 && crypto.verify('sha256', bytes, this._publicKeyPem, sig);
    } catch {
      return false;
    }
  }

  // Every file into staged\<n>\files (size and SHA-256 checked), then the signed hotfix.json and its signature (the
  // installed app's tamper lock only accepts hotfix files that a signed list names, app/guard/check.js);
  // manifest.json last, so a half download is never used.
  async _stage(hf, tag, signed) {
    const dir = path.join(this.dir, 'staged', String(hf.number));
    if (await this._stagedOk(dir, hf)) return;
    fs.rmSync(dir, { recursive: true, force: true });
    const abort = new AbortController();
    this._abort = abort;
    try {
      for (const f of hf.files) {
        const target = path.join(dir, 'files', ...f.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const res = await this._fetch(`${this.baseUrl}/releases/download/${tag}/${f.asset}`, { redirect: 'follow', signal: abort.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${f.asset}`);
        const hash = crypto.createHash('sha256');
        let got = 0;
        const meter = new Transform({
          transform(chunk, _enc, done) {
            got += chunk.length;
            if (got > f.size) {
              done(new Error(`${f.path} is bigger than hotfix.json says`));
              return;
            }
            hash.update(chunk);
            done(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(`${target}.part`));
        if (got !== f.size || hash.digest('hex') !== f.sha256) throw new Error(`${f.path} does not match hotfix.json`);
        fs.renameSync(`${target}.part`, target);
      }
      const manifest = {
        version: hf.version, number: hf.number, critical: hf.critical, notes: hf.notes,
        files: hf.files.map(({ path: p, size, sha256 }) => ({ path: p, size, sha256 })),
      };
      fs.writeFileSync(path.join(dir, 'hotfix.json'), signed.json);
      fs.writeFileSync(path.join(dir, 'hotfix.json.sig'), signed.sig);
      fs.writeFileSync(path.join(dir, 'manifest.json.tmp'), `${JSON.stringify(manifest, null, 2)}\n`);
      fs.renameSync(path.join(dir, 'manifest.json.tmp'), path.join(dir, 'manifest.json'));
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    } finally {
      if (this._abort === abort) this._abort = null;
    }
  }

  async _stagedOk(dir, hf) {
    const man = readJson(path.join(dir, 'manifest.json'));
    if (!man || man.number !== hf.number || man.version !== hf.version || !Array.isArray(man.files) || man.files.length !== hf.files.length) return false;
    // (downloaded by an older FastCompute, without the signed list the tamper lock needs: download it again)
    if (!fs.existsSync(path.join(dir, 'hotfix.json')) || !fs.existsSync(path.join(dir, 'hotfix.json.sig'))) return false;
    for (const f of hf.files) {
      const file = path.join(dir, 'files', ...f.path.split('/'));
      try {
        if (fs.statSync(file).size !== f.size || (await sha256File(file)) !== f.sha256) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  // Waits until nobody is using this PC (at most maxWaitMs), then restarts FastCompute (the fix goes in at that start).
  async _waitAndRestart() {
    const since = Date.now();
    this._set('waiting');
    let said = false;
    for (;;) {
      if (this._stopped) return;
      const n = Number(this._busy()) || 0;
      const trial = this._readBoot().trial; // never on top of a hotfix that is still on trial
      if (!trial && (n <= 0 || Date.now() - since >= this.maxWaitMs)) {
        if (n > 0) this._log(`hotfix ${this._ready.number}: ${n} still using this PC after ${Math.round(this.maxWaitMs / MINUTE)} min, restarting anyway`);
        break;
      }
      if (!said && n > 0) {
        said = true;
        this._log(`hotfix ${this._ready.number}: waiting until nobody is using this PC (${n} now, at most ${Math.round(this.maxWaitMs / MINUTE)} min)`);
      }
      await new Promise((r) => {
        const t = setTimeout(r, this.pollMs);
        t.unref?.();
      });
    }
    this._set('restarting');
    this.emit('restarting', { number: this._ready.number, inMs: this.restartDelayMs });
    await new Promise((r) => {
      const t = setTimeout(r, this.restartDelayMs);
      t.unref?.();
    });
    if (this._stopped) return;
    try {
      this._log(`hotfix ${this._ready.number}: restarting FastCompute to put it in`);
      await this._restart({ number: this._ready.number });
    } catch (err) {
      this._log(`hotfix ${this._ready.number}: could not restart (${err.message}); it goes in at the next start`);
      this._set('waiting');
    }
  }
}

module.exports = { HotfixUpdater, parseHotfix, safeHotfixPath, ALLOWED_ROOTS, MAX_FILE_BYTES, MAX_TOTAL_BYTES };
