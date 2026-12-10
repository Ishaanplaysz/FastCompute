'use strict';
// Auto-updater for the Windows app. Reads latest.json from the newest GitHub release (trusted only when its
// signature matches the update key), waits until the hub serves that version, downloads and verifies the
// installer and hands it to the engine to run. Also carries "What's new" across the update and fetches the
// "known problems" notices. Everything it saves lives in <dataDir>\updates.
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { versionParts, compareVersions } = require('./version');
const { UPDATE_PUBLIC_KEY_PEM, DEFAULT_REPO } = require('./update-key');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const FIRST_CHECK_MS = 15 * SECOND;
const CHECK_EVERY_MS = 6 * HOUR;
const FIRST_NOTICES_MS = 20 * SECOND;
const NOTICES_EVERY_MS = HOUR;
const HUB_RETRY_MS = 30 * MINUTE;
const POLL_MS = 20 * SECOND;
const REQUEST_TIMEOUT_MS = 30 * SECOND;
const STALL_MS = 60 * SECOND;
const PROGRESS_EVERY_MS = 250;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_NOTES = 4000;
const MAX_NOTICE_TEXT = 300;
const MAX_NOTICES = 20;
const MAX_DISMISSED = 500;
const INSTALLER_ARGS = Object.freeze(['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/UPDATE=1']);

const VERSION_RE = /^\d{1,5}(\.\d{1,5}){1,3}$/;
const INSTALLER_RE = /^[A-Za-z0-9._-]{1,100}\.exe$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const TAG_RE = /^[A-Za-z0-9._-]{1,40}$/;
const NOTICE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

const MESSAGES = {
  cantCheck: "Can't check for updates right now.",
  newest: 'You have the newest version.',
  damaged: 'The update download was damaged. Please try again.',
  downloadFailed: "The update couldn't be downloaded. Please try again.",
  installFailed: "The update couldn't be started. Please try again.",
  waiting: 'FastCompute will update when nobody is using your PC.',
  installing: 'Updating... FastCompute will open again by itself.',
  noUpdate: 'There is no update to install.',
};

function codeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function wasStopped(signal) {
  return signal.aborted && !!signal.reason && signal.reason.code === 'UPDATE_STOPPED';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Locked or already gone; nothing more to do.
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// Release notes: plain text lines, control characters other than newlines removed.
function cleanNotes(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, '')
    .trim()
    .slice(0, MAX_NOTES);
}

// Notice text: one plain line.
function cleanLine(text) {
  return String(text)
    .replace(/[\t\n\v\f\r]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .trim()
    .slice(0, MAX_NOTICE_TEXT)
    .trim();
}

// The parts of a (signature-checked) latest.json the Windows app needs, or null if anything is off.
function parseRelease(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const { version, windows: win } = json;
  if (typeof version !== 'string' || !VERSION_RE.test(version)) return null;
  if (!win || typeof win !== 'object') return null;
  if (typeof win.file !== 'string' || !INSTALLER_RE.test(win.file)) return null;
  if (!Number.isInteger(win.size) || win.size < 1 || win.size > 2147483647) return null;
  if (typeof win.sha256 !== 'string' || !SHA256_RE.test(win.sha256)) return null;
  const tag = json.tag == null ? `V${version}` : json.tag;
  if (typeof tag !== 'string' || !TAG_RE.test(tag) || /^\.+$/.test(tag)) return null;
  const notes = typeof json.notes === 'string' ? cleanNotes(json.notes) : '';
  return { version, tag, notes, file: win.file, size: win.size, sha256: win.sha256.toLowerCase() };
}

class Updater extends EventEmitter {
  constructor({
    appVersion,
    dataDir,
    repo = DEFAULT_REPO,
    baseUrl = `https://github.com/${repo}`,
    noticesUrl = `https://raw.githubusercontent.com/${repo}/main/status/notices.json`,
    publicKeyPem = UPDATE_PUBLIC_KEY_PEM,
    hubLatest = () => null,
    busyHosting = () => 0,
    launchInstaller = null,
    log = () => {},
    fetchImpl = globalThis.fetch,
    pollMs = POLL_MS,
    hubRetryMs = HUB_RETRY_MS,
  } = {}) {
    super();
    if (!versionParts(appVersion)) throw new Error('Updater: appVersion is missing or unreadable.');
    if (!dataDir) throw new Error('Updater: dataDir is required.');
    this.appVersion = String(appVersion).trim().replace(/^[vV]/, '');
    this.dir = path.join(dataDir, 'updates');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.noticesUrl = String(noticesUrl);
    this._publicKeyPem = publicKeyPem;
    this._hubLatest = hubLatest;
    this._busyHosting = busyHosting;
    this._launchInstaller = launchInstaller;
    this._log = typeof log === 'function' ? log : () => {};
    this._fetch = (...args) => fetchImpl(...args);
    this._pollMs = pollMs;
    this._hubRetryMs = hubRetryMs;

    this._state = 'none';
    this._message = '';
    this._progress = 0;
    this._release = null;
    this._checking = null;
    this._loud = false;
    this._installing = null;
    this._when = 'now';
    this._abort = null;
    this._wake = null;
    this._timers = [];
    this._hubTimer = null;
    this._lastEmit = 0;
    this._notices = [];

    const later = readJson(this._file('later.json'));
    this._laterVersion = later && typeof later.version === 'string' ? later.version : null;
    const dismissed = readJson(this._file('dismissed-notices.json'));
    const ids = dismissed && Array.isArray(dismissed.ids) ? dismissed.ids : [];
    this._dismissed = new Set(ids.filter((id) => typeof id === 'string'));
    this._whatsNew = this._readWhatsNew();
    const last = this._lastVersion();
    // A fresh install (or a version installed by hand) has nothing to announce.
    if (!this._whatsNew && (!last || compareVersions(last, this.appVersion) < 0)) {
      this._writeJson('last-version.json', { version: this.appVersion });
    }
  }

  state() {
    const r = this._release;
    return {
      state: this._state,
      version: r ? r.version : null,
      notes: r ? r.notes : '',
      sizeMb: r ? Math.round((r.size / 1048576) * 10) / 10 : null,
      progress: this._progress,
      message: this._message,
      later: !!r && this._laterVersion === r.version,
      busyHosting: this._busy(),
    };
  }

  start() {
    if (this._timers.length) return this;
    const repeat = (firstMs, everyMs, fn) => {
      const first = setTimeout(() => {
        fn();
        const every = setInterval(fn, everyMs);
        every.unref();
        this._timers.push(every);
      }, firstMs);
      first.unref();
      this._timers.push(first);
    };
    repeat(FIRST_CHECK_MS, CHECK_EVERY_MS, () => this.check().catch(() => {}));
    repeat(FIRST_NOTICES_MS, NOTICES_EVERY_MS, () => this.refreshNotices().catch(() => {}));
    return this;
  }

  stop() {
    for (const t of this._timers) clearTimeout(t);
    this._timers = [];
    if (this._hubTimer) clearTimeout(this._hubTimer);
    this._hubTimer = null;
    if (this._abort) this._abort.abort(codeError('UPDATE_STOPPED', 'The updater was stopped.'));
    if (this._wake) this._wake();
  }

  // Never rejects for network problems. While an update is downloading, waiting or installing it only
  // reports the current state.
  check({ quiet = true } = {}) {
    if (this._installing || this._state === 'installing') return Promise.resolve(this.state());
    return this._check(quiet);
  }

  _check(quiet) {
    if (!quiet) {
      this._loud = true;
      if (this._state !== 'checking') this._set('checking');
    }
    if (!this._checking) {
      this._checking = this._runCheck().finally(() => {
        this._checking = null;
        this._loud = false;
      });
    }
    return this._checking;
  }

  async _runCheck() {
    let bytes;
    let sig;
    try {
      [bytes, sig] = await Promise.all([
        this._getBytes(`${this.baseUrl}/releases/latest/download/latest.json`),
        this._getBytes(`${this.baseUrl}/releases/latest/download/latest.json.sig`),
      ]);
    } catch (err) {
      if (err.status === 404) {
        // No release has been published yet, so this is the newest version there is.
        this._log('updater: no release has been published yet');
        this._release = null;
        this._set('none', this._loud ? MESSAGES.newest : '');
        return this.state();
      }
      this._log(`updater: can't check for updates: ${err.message}`);
      return this._checkFailed();
    }
    if (!this._verify(bytes, sig)) {
      this._log('updater: ignored latest.json because its signature is wrong');
      return this._checkFailed();
    }
    let release = null;
    try {
      release = parseRelease(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
    } catch {
      release = null;
    }
    if (!release) {
      this._log('updater: ignored latest.json because it is not valid');
      return this._checkFailed();
    }
    if (compareVersions(release.version, this.appVersion) <= 0) {
      this._release = null;
      this._set('none', this._loud ? MESSAGES.newest : '');
      return this.state();
    }
    const hub = this._hubVersion();
    if (!hub || compareVersions(hub, release.version) < 0) {
      this._release = null;
      this._log(`updater: V${release.version} is out but the hub serves ${hub ? `V${hub}` : 'no version'} yet; ` +
        `checking again in ${Math.round(this._hubRetryMs / MINUTE)} minutes`);
      this._scheduleHubRetry();
      this._set('none', this._loud ? MESSAGES.newest : '');
      return this.state();
    }
    if (!this._release || this._release.version !== release.version) this._log(`updater: V${release.version} is available`);
    this._release = release;
    this._set('available');
    return this.state();
  }

  // A quiet failure keeps an already verified update on offer; a 404 clears it beforehand.
  _checkFailed() {
    if (this._loud) this._set('error', MESSAGES.cantCheck);
    else this._set(this._release ? 'available' : 'none');
    return this.state();
  }

  async _getBytes(url) {
    const res = await this._fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      if (res.body) res.body.cancel().catch(() => {});
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    }
    if (Number(res.headers.get('content-length')) > MAX_JSON_BYTES) throw new Error('response is too large');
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

  _hubVersion() {
    try {
      const v = this._hubLatest();
      return typeof v === 'string' && versionParts(v) ? v.trim().replace(/^[vV]/, '') : null;
    } catch {
      return null;
    }
  }

  _scheduleHubRetry() {
    if (this._hubTimer) clearTimeout(this._hubTimer);
    this._hubTimer = setTimeout(() => {
      this._hubTimer = null;
      this.check().catch(() => {});
    }, this._hubRetryMs);
    this._hubTimer.unref();
  }

  // Concurrent calls share one promise. A later when: 'now' call ends an ongoing when_free wait.
  install({ when = 'now' } = {}) {
    const mode = when === 'when_free' ? 'when_free' : 'now';
    if (this._installing) {
      if (mode === 'now' && this._when !== 'now') {
        this._when = 'now';
        if (this._wake) this._wake();
      }
      return this._installing;
    }
    if (this._state === 'installing') return Promise.resolve(this.state());
    this._when = mode;
    this._installing = Promise.resolve()
      .then(() => this._install())
      .finally(() => {
        this._installing = null;
      });
    return this._installing;
  }

  async _install() {
    if (!this._release) await this._check(true);
    const release = this._release;
    if (!release) throw new Error(MESSAGES.noUpdate);
    const abort = new AbortController();
    this._abort = abort;
    let step = 'download';
    try {
      const installer = await this._download(release, abort);
      step = 'wait';
      this._set('ready', '', 100);
      await this._waitUntilFree(abort.signal);
      step = 'launch';
      this._abort = null;
      this._writeJson('pending.json', {
        version: release.version,
        notes: release.notes,
        from: this.appVersion,
        at: new Date().toISOString(),
      });
      this._set('installing', MESSAGES.installing, 100);
      if (typeof this._launchInstaller !== 'function') throw new Error('no launchInstaller was given');
      await this._launchInstaller({ installer, args: [...INSTALLER_ARGS], version: release.version });
      this._log(`updater: started the V${release.version} installer`);
    } catch (err) {
      if (wasStopped(abort.signal)) {
        this._log('updater: update stopped');
        this._set(this._release ? 'available' : 'none');
      } else {
        if (step === 'launch') removeFile(this._file('pending.json'));
        this._log(`updater: update failed while trying to ${step}: ${err && err.message}`);
        let message = MESSAGES.installFailed;
        if (err && err.code === 'UPDATE_DAMAGED') message = MESSAGES.damaged;
        else if (step === 'download') message = MESSAGES.downloadFailed;
        this._set('error', message);
      }
    } finally {
      if (this._abort === abort) this._abort = null;
    }
    return this.state();
  }

  async _download(release, abort) {
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this._file(release.file);
    if (await this._hasGoodFile(target, release)) {
      this._log(`updater: reusing the downloaded ${release.file}`);
      return target;
    }
    this._removeOldInstallers();
    const part = `${target}.part`;
    this._set('downloading', '', 0);
    let lastData = Date.now();
    const stall = setInterval(() => {
      if (Date.now() - lastData > STALL_MS) abort.abort(codeError('UPDATE_STALLED', 'The download stalled.'));
    }, 5 * SECOND);
    stall.unref();
    try {
      const url = `${this.baseUrl}/releases/download/${release.tag}/${release.file}`;
      const res = await this._fetch(url, { redirect: 'follow', signal: abort.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const hash = crypto.createHash('sha256');
      let got = 0;
      const meter = new Transform({
        transform: (chunk, _encoding, done) => {
          lastData = Date.now();
          got += chunk.length;
          if (got > release.size) {
            done(codeError('UPDATE_DAMAGED', 'The download is bigger than expected.'));
            return;
          }
          hash.update(chunk);
          this._downloadProgress(Math.floor((got * 100) / release.size));
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
      if (got !== release.size || hash.digest('hex') !== release.sha256) {
        throw codeError('UPDATE_DAMAGED', 'The download does not match latest.json.');
      }
      fs.renameSync(part, target);
      return target;
    } catch (err) {
      removeFile(part);
      throw err;
    } finally {
      clearInterval(stall);
    }
  }

  async _hasGoodFile(file, release) {
    try {
      if (fs.statSync(file).size === release.size && (await sha256File(file)) === release.sha256) return true;
    } catch {
      return false;
    }
    removeFile(file);
    return false;
  }

  // Installers from earlier updates are no longer needed.
  _removeOldInstallers() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (/\.exe(\.part)?$/i.test(name)) removeFile(this._file(name));
    }
  }

  _downloadProgress(percent) {
    const p = Math.min(100, Math.max(0, percent));
    if (p === this._progress) return;
    this._progress = p;
    if (Date.now() - this._lastEmit >= PROGRESS_EVERY_MS) this._changed();
  }

  async _waitUntilFree(signal) {
    let busy = this._busy();
    if (this._when !== 'when_free' || busy === 0) return;
    this._set('waiting', MESSAGES.waiting, 100);
    while (this._when === 'when_free' && busy > 0) {
      await this._sleep(this._pollMs);
      if (signal.aborted) throw signal.reason;
      const now = this._busy();
      if (now !== busy && now > 0) this._changed();
      busy = now;
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this._wake === done) this._wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref();
      this._wake = done;
    });
  }

  later() {
    const r = this._release;
    if (!r) return this.state();
    this._laterVersion = r.version;
    this._writeJson('later.json', { version: r.version });
    this._changed();
    return this.state();
  }

  whatsNew() {
    return this._whatsNew ? { ...this._whatsNew } : null;
  }

  whatsNewSeen() {
    this._writeJson('last-version.json', { version: this.appVersion });
    removeFile(this._file('pending.json'));
    this._whatsNew = null;
    this._changed();
  }

  _readWhatsNew() {
    const pending = readJson(this._file('pending.json'));
    if (!pending || typeof pending.version !== 'string' || !versionParts(pending.version)) return null;
    if (compareVersions(pending.version, this.appVersion) !== 0) return null;
    const last = this._lastVersion();
    if (last && compareVersions(last, this.appVersion) >= 0) return null;
    return { version: pending.version, notes: typeof pending.notes === 'string' ? cleanNotes(pending.notes) : '' };
  }

  _lastVersion() {
    const last = readJson(this._file('last-version.json'));
    return last && typeof last.version === 'string' && versionParts(last.version) ? last.version : null;
  }

  // Keeps the previous list when the notices file can't be fetched or read.
  async refreshNotices() {
    let body;
    try {
      body = JSON.parse((await this._getBytes(this.noticesUrl)).toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      this._log(`updater: can't read the notices: ${err.message}`);
      return this.notices();
    }
    const list = [];
    const seen = new Set();
    for (const raw of body && Array.isArray(body.notices) ? body.notices : []) {
      const notice = this._parseNotice(raw);
      if (!notice || seen.has(notice.id)) continue;
      seen.add(notice.id);
      list.push(notice);
      if (list.length >= MAX_NOTICES) break;
    }
    if (JSON.stringify(list) !== JSON.stringify(this._notices)) {
      this._notices = list;
      this._changed();
    }
    return this.notices();
  }

  _parseNotice(n) {
    if (!n || typeof n !== 'object') return null;
    if (typeof n.id !== 'string' || !NOTICE_ID_RE.test(n.id) || typeof n.text !== 'string') return null;
    const text = cleanLine(n.text);
    if (!text) return null;
    if (n.from != null && (!versionParts(n.from) || compareVersions(this.appVersion, n.from) < 0)) return null;
    if (n.to != null && (!versionParts(n.to) || compareVersions(this.appVersion, n.to) > 0)) return null;
    return { id: n.id, level: n.level === 'warn' ? 'warn' : 'info', text };
  }

  notices() {
    return this._notices.filter((n) => !this._dismissed.has(n.id)).map((n) => ({ ...n }));
  }

  isDismissed(id) {
    return this._dismissed.has(id);
  }

  dismissNotice(id) {
    if (typeof id !== 'string' || !NOTICE_ID_RE.test(id) || this._dismissed.has(id)) return this.notices();
    this._dismissed.add(id);
    const ids = [...this._dismissed].slice(-MAX_DISMISSED);
    this._dismissed = new Set(ids);
    this._writeJson('dismissed-notices.json', { ids });
    this._changed();
    return this.notices();
  }

  _busy() {
    try {
      const n = Number(this._busyHosting());
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch {
      return 0;
    }
  }

  _set(state, message = '', progress = 0) {
    this._state = state;
    this._message = message;
    this._progress = progress;
    this._changed();
  }

  _changed() {
    this._lastEmit = Date.now();
    try {
      this.emit('changed', this.state());
    } catch (err) {
      this._log(`updater: a 'changed' listener failed: ${err && err.message}`);
    }
  }

  _file(name) {
    return path.join(this.dir, name);
  }

  _writeJson(name, value) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this._file(name), `${JSON.stringify(value, null, 2)}\n`);
    } catch (err) {
      this._log(`updater: can't save ${name}: ${err.message}`);
    }
  }
}

module.exports = { Updater, INSTALLER_ARGS };
