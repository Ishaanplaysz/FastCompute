'use strict';
// Runs the bundled Tor (Expert Bundle) so other computers never see this computer's IP address.
//  * hosts publish an onion address that points at their local tunnel port
//  * renters reach those onion addresses through Tor's SOCKS port
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

// Tor itself gives up on a SOCKS request after SocksTimeout (120 s); let it report its own error.
const ATTEMPT_MS = 125000;
const CONNECT_MS = 180000;
const UPLOAD_MS = 180000;
// after every descriptor is on a directory, wait this long for the remaining directory uploads
const UPLOAD_SETTLE_MS = 30000;
const LOG_LINES = 200;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function torPaths(vendorDir) {
  const root = path.join(vendorDir, 'tor');
  return {
    exe: path.join(root, 'tor', 'tor.exe'),
    geoip: path.join(root, 'data', 'geoip'),
    geoip6: path.join(root, 'data', 'geoip6'),
  };
}

// Tor's HashedControlPassword value for a password, as `tor --hash-password` makes it: "16:" + hex of an 8-byte
// salt, the count byte 0x60 (65536) and SHA-1 over salt+password repeated to that many bytes (RFC 2440 S2K).
function hashControlPassword(password, salt = crypto.randomBytes(8)) {
  const c = 0x60;
  const count = (16 + (c & 15)) << ((c >> 4) + 6);
  const digest = crypto.createHash('sha1').update(Buffer.alloc(count, Buffer.concat([salt, Buffer.from(password)]))).digest();
  return `16:${Buffer.concat([salt, Buffer.from([c]), digest]).toString('hex').toUpperCase()}`;
}

// SOCKS5 reply codes; 0xF0+ are Tor's ExtendedErrors for onion services.
const SOCKS_ERRORS = {
  0x01: ['Tor failure', true],
  0x02: ['not allowed', false],
  0x03: ['network unreachable', true],
  0x04: ['host unreachable', true],
  0x05: ['connection refused by the host', false],
  0x06: ['timed out', true],
  0x07: ['command not supported', false],
  0x08: ['address type not supported', false],
  0xf0: ['the host\'s onion address is not published (offline?)', true],
  0xf1: ['the host\'s onion descriptor is invalid', false],
  0xf2: ['introduction failed', true],
  0xf3: ['rendezvous failed', true],
  0xf4: ['client authorization missing', false],
  0xf5: ['client authorization wrong', false],
  0xf6: ['bad onion address', false],
  0xf7: ['introduction timed out', true],
};

// Minimal Tor control-port client.
class TorControl {
  constructor(socket) {
    this.socket = socket;
    this.buf = '';
    this.queue = [];
    this.reply = [];
    this.event = null;
    this.data = null;
    this.onEvent = null;
    this.closed = false;
    socket.setEncoding('utf8');
    socket.on('data', (d) => this.onData(d));
    socket.on('error', () => {}); // 'close' follows
    socket.on('close', () => {
      this.closed = true;
      for (const w of this.queue.splice(0)) w.reject(new Error('Tor control connection closed'));
    });
  }

  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\r\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      this.onLine(line);
    }
  }

  // Replies end with "NNN text"; "NNN-" continues, "NNN+" starts a data block ending with ".".
  // Async events (650) can arrive between commands.
  onLine(line) {
    if (this.data) {
      if (line === '.') this.data = null;
      else this.data.push(line);
      return;
    }
    const isEvent = line.startsWith('650');
    const target = isEvent ? (this.event || (this.event = [])) : this.reply;
    target.push(line);
    if (line[3] === '+') {
      this.data = target;
      return;
    }
    if (line[3] !== ' ') return;
    if (isEvent) {
      this.event = null;
      if (this.onEvent) this.onEvent(target[0].slice(4), target);
      return;
    }
    this.reply = [];
    const w = this.queue.shift();
    if (!w) return;
    if (line.startsWith('250')) w.resolve(target);
    else w.reject(new Error(`Tor: ${line}`));
  }

  send(command) {
    if (this.closed) return Promise.reject(new Error('Tor control connection closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.socket.write(`${command}\r\n`);
    });
  }
}

class Tor extends EventEmitter {
  constructor({ vendorDir, dataDir }) {
    super();
    this.paths = torPaths(vendorDir);
    this.dataDir = dataDir;
    this.proc = null;
    this.control = null;
    this.socksPort = null;
    this.ready = null;
    this.status = { state: 'off', progress: 0, message: '' };
    this.onions = new Map(); // serviceId -> local port
    this.keys = new Map(); // keyBlob -> serviceId
    this.uploads = new Map(); // serviceId -> { descs: descriptor id -> upload state, dirs: hsdir -> descriptor id }
    this.logLines = [];
    this.logRest = '';
    this.lastNewnym = 0;
  }

  available() {
    return fs.existsSync(this.paths.exe);
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  // Recent Tor log lines (notice level), for diagnostics.
  recentLog() {
    return this.logLines.slice();
  }

  onLog(text) {
    const lines = (this.logRest + String(text)).split(/\r?\n/);
    this.logRest = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      this.logLines.push(line);
      if (this.logLines.length > LOG_LINES) this.logLines.shift();
      const m = /Bootstrapped (\d+)%[^:]*: (.*)/.exec(line);
      if (m && this.status.state === 'starting') this.setStatus({ progress: Number(m[1]), message: m[2].trim() });
    }
  }

  async start() {
    if (this.proc) return this.ready;
    if (!this.available()) {
      this.setStatus({ state: 'error', message: 'Tor is not installed' });
      throw new Error('Tor is not installed');
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const portFile = path.join(this.dataDir, 'control-port.txt');
    // a stale port file from the last run would be read before Tor rewrites it
    fs.rmSync(portFile, { force: true });
    // Password, not cookie, auth: low-rights code (an escaped mini-PC) can read this folder, and the control port can
    // make Tor start programs. The password is new for every start and kept only in this process (Tor gets its salted
    // hash); the cookie file is from versions before V0.0.2.1.
    fs.rmSync(path.join(this.dataDir, 'control_auth_cookie'), { force: true });
    const password = crypto.randomBytes(32).toString('hex');
    // empty config files of our own, so a torrc elsewhere on this computer is never picked up
    const torrc = path.join(this.dataDir, 'torrc');
    const torrcDefaults = path.join(this.dataDir, 'torrc-defaults');
    for (const f of [torrc, torrcDefaults]) if (!fs.existsSync(f)) fs.writeFileSync(f, '# settings are passed on the command line\n');
    this.setStatus({ state: 'starting', progress: 0, message: 'Starting private mode…' });

    const proc = spawn(this.paths.exe, [
      '-f', torrc,
      '--defaults-torrc', torrcDefaults,
      '--DataDirectory', this.dataDir,
      '--SocksPort', '127.0.0.1:auto ExtendedErrors',
      '--ControlPort', '127.0.0.1:auto',
      '--ControlPortWriteToFile', portFile,
      '--CookieAuthentication', '0',
      '--HashedControlPassword', hashControlPassword(password),
      '--GeoIPFile', this.paths.geoip,
      '--GeoIPv6File', this.paths.geoip6,
      '--__OwningControllerProcess', String(process.pid),
      '--Log', 'notice stdout',
      '--AvoidDiskWrites', '1',
      '--DormantCanceledByStartup', '1',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    proc.stdout.on('data', (d) => this.onLog(d));
    // always drain stderr too: a full pipe would block Tor
    proc.stderr.on('data', (d) => this.onLog(d));
    const gone = (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (this.control) this.control.socket.destroy();
      this.control = null;
      this.socksPort = null;
      this.onions.clear();
      this.keys.clear();
      this.uploads.clear();
      if (this.status.state !== 'off') this.setStatus({ state: 'error', message: `Tor stopped (${code})` });
      this.emit('exit', code);
    };
    proc.on('error', (e) => {
      this.onLog(`tor process error: ${e.message}\n`);
      gone(e.code);
    });
    proc.on('exit', gone);

    this.ready = this.connectControl(portFile, password).catch((e) => {
      if (this.proc === proc) {
        // failed by itself (not stopped by the user meanwhile)
        this.shutdown();
        this.setStatus({ state: 'error', message: e.message });
      }
      throw e;
    });
    return this.ready;
  }

  async connectControl(portFile, password) {
    const deadline = Date.now() + 30000;
    while (!fs.existsSync(portFile)) {
      if (!this.proc) throw new Error('Tor failed to start');
      if (Date.now() > deadline) throw new Error('Tor did not start');
      await sleep(200);
    }
    const m = /PORT=127\.0\.0\.1:(\d+)/.exec(fs.readFileSync(portFile, 'utf8'));
    if (!m) throw new Error('Tor control port unknown');
    const socket = net.connect(Number(m[1]), '127.0.0.1');
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    this.control = new TorControl(socket);
    this.control.onEvent = (line) => this.onEvent(line);
    await this.control.send(`AUTHENTICATE "${password}"`);
    await this.control.send('TAKEOWNERSHIP');
    await this.control.send('SETEVENTS HS_DESC');
    const socks = await this.control.send('GETINFO net/listeners/socks');
    const sm = /127\.0\.0\.1:(\d+)/.exec(socks.join('\n'));
    if (!sm) throw new Error('Tor SOCKS port unknown');
    this.socksPort = Number(sm[1]);

    // wait for Tor to be fully connected to the network
    for (;;) {
      if (!this.proc || !this.control) throw new Error('Tor stopped');
      const r = await this.control.send('GETINFO status/bootstrap-phase');
      const pm = /PROGRESS=(\d+)/.exec(r.join(' '));
      const progress = pm ? Number(pm[1]) : 0;
      if (progress > this.status.progress) this.setStatus({ progress });
      if (progress >= 100) break;
      await sleep(1000);
    }
    this.setStatus({ state: 'ready', progress: 100, message: 'Private mode is on' });
  }

  // "HS_DESC <action> <address> <auth> <hsdir> <descriptor id> ..." -> upload progress of our services.
  // A v3 service has two descriptors (current and next time period, each with its own
  // introduction points) and a client looks up only one of them, so both must be uploaded.
  onEvent(line) {
    this.emit('control-event', line);
    const [type, action, address, , hsdir, descId] = line.split(' ');
    if (type !== 'HS_DESC') return;
    let u = this.uploads.get(address);
    if (!u) {
      if (action !== 'CREATED' && action !== 'UPLOAD') return; // only our own services do these
      u = { descs: new Map(), dirs: new Map(), changed: new EventEmitter() };
      this.uploads.set(address, u);
    }
    let desc = descId;
    if (action === 'CREATED' || action === 'UPLOAD') {
      if (!u.descs.has(descId)) u.descs.set(descId, { uploaded: 0, failed: 0, pending: new Set() });
      if (action === 'UPLOAD') {
        u.descs.get(descId).pending.add(hsdir);
        u.dirs.set(hsdir, descId);
      }
    } else if (action === 'UPLOADED' || (action === 'FAILED' && !/REASON=(NOT_FOUND|QUERY_REJECTED)/.test(line))) {
      desc = u.dirs.get(hsdir);
      const d = u.descs.get(desc);
      if (!d || !d.pending.delete(hsdir)) return;
      if (action === 'UPLOADED') d.uploaded++;
      else d.failed++;
    } else {
      return;
    }
    this.emit('hsdesc', { action, address, hsdir, descriptor: desc });
    u.changed.emit('change');
  }

  // Resolves once every descriptor of the service is on at least one directory and the other
  // uploads have finished (or UPLOAD_SETTLE_MS passed), so clients find it whichever they ask.
  waitForUpload(serviceId, timeoutMs = UPLOAD_MS) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      let timer = null;
      let u = null;
      let allAt = 0;
      const finish = (err) => {
        clearTimeout(timer);
        if (u) u.changed.off('change', check);
        this.off('exit', onExit);
        if (err) reject(err);
        else resolve([...u.descs.values()].map((d) => ({ uploaded: d.uploaded, failed: d.failed, pending: d.pending.size })));
      };
      const check = () => {
        if (!u) {
          u = this.uploads.get(serviceId);
          if (u) u.changed.on('change', check);
        }
        const now = Date.now();
        const descs = u ? [...u.descs.values()] : [];
        if (!allAt && descs.length && descs.every((d) => d.uploaded > 0)) allAt = now;
        if (allAt && (descs.every((d) => d.pending.size === 0) || now >= allAt + UPLOAD_SETTLE_MS)) return finish();
        if (now >= deadline) return finish(new Error('Tor could not publish the onion address in time'));
        clearTimeout(timer);
        const next = allAt ? Math.min(deadline, allAt + UPLOAD_SETTLE_MS) : Math.min(deadline, now + 1000);
        timer = setTimeout(check, Math.max(50, next - now));
      };
      const onExit = () => finish(new Error('Tor stopped'));
      this.once('exit', onExit);
      check();
    });
  }

  // Publishes an onion service that forwards to 127.0.0.1:localPort. keyBlob keeps the address stable.
  // Resolves with { serviceId, keyBlob } once the address is reachable (descriptor uploaded),
  // unless opts.waitForUpload is false.
  async publish(localPort, keyBlob = null, { waitForUpload = true, timeoutMs = UPLOAD_MS } = {}) {
    await this.ready;
    if (!this.control) throw new Error('Tor is not running');
    // the same key may still be published (e.g. the listener was reopened)
    if (keyBlob && this.keys.has(keyBlob)) await this.unpublish(this.keys.get(keyBlob));
    const key = keyBlob || 'NEW:ED25519-V3';
    const lines = await this.control.send(`ADD_ONION ${key} Port=443,127.0.0.1:${localPort}`);
    const text = lines.join('\n');
    const serviceId = /ServiceID=([a-z2-7]{56})/.exec(text)?.[1];
    if (!serviceId) throw new Error('Tor did not create an onion address');
    const newKey = /PrivateKey=(ED25519-V3:\S+)/.exec(text)?.[1] || keyBlob;
    this.onions.set(serviceId, localPort);
    this.keys.set(newKey, serviceId);
    if (waitForUpload) {
      try {
        await this.waitForUpload(serviceId, timeoutMs);
      } catch (e) {
        await this.unpublish(serviceId);
        throw e;
      }
    }
    return { serviceId, keyBlob: newKey };
  }

  async unpublish(serviceId) {
    if (!this.control || !this.onions.has(serviceId)) return;
    this.onions.delete(serviceId);
    this.uploads.delete(serviceId);
    for (const [k, id] of this.keys) if (id === serviceId) this.keys.delete(k);
    await this.control.send(`DEL_ONION ${serviceId}`).catch(() => {});
  }

  // Forget failed onion lookups: after asking every directory, Tor refuses to ask them again
  // for 15 minutes, so a host that just came (back) online would stay unreachable.
  async forgetOnionLookups() {
    if (!this.control) return;
    await this.control.send('SIGNAL NEWNYM').catch(() => {});
    this.lastNewnym = Date.now();
  }

  // SOCKS5 CONNECT to host:port through Tor; resolves with a paused socket.
  // Temporary failures are retried until timeoutMs (at least one full Tor attempt) has passed.
  async connect(host, port, timeoutMs = CONNECT_MS) {
    const deadline = Date.now() + Math.max(timeoutMs, ATTEMPT_MS);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.connectOnce(host, port, Math.min(ATTEMPT_MS, deadline - Date.now()));
      } catch (e) {
        let wait = Math.min(2000 * attempt, 10000);
        if (e.socksCode === 0xf0) {
          await this.forgetOnionLookups();
          wait = Math.max(wait, 11000); // Tor applies NEWNYM at most every 10 s
        }
        if (!e.retry || Date.now() + wait + 10000 > deadline) throw e;
        this.emit('connect-retry', { host, attempt, error: e.message, waitMs: wait });
        await sleep(wait);
      }
    }
  }

  async connectOnce(host, port, timeoutMs) {
    await this.ready;
    if (!this.socksPort) throw new Error('Tor is not running');
    const socket = net.connect(this.socksPort, '127.0.0.1');
    socket.setNoDelay(true);
    return new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      let stage = 0;
      const fail = (msg, code, retry) => {
        cleanup();
        socket.destroy();
        const err = new Error(msg);
        err.socksCode = code;
        err.retry = retry;
        reject(err);
      };
      const onError = (e) => fail(`Tor is not reachable (${e.message})`, null, false);
      const onClose = () => fail('Tor closed the connection', null, true);
      const timer = setTimeout(() => fail('the host did not answer through Tor', null, true), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 0 && buf.length >= 2) {
          if (buf[0] !== 5 || buf[1] !== 0) return fail('Tor refused the connection', null, false);
          buf = buf.subarray(2);
          stage = 1;
          const h = Buffer.from(host, 'utf8');
          socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
        }
        if (stage === 1 && buf.length >= 5) {
          if (buf[1] !== 0) {
            const [reason, retry] = SOCKS_ERRORS[buf[1]] || [`error ${buf[1]}`, true];
            return fail(`could not reach the host (${reason})`, buf[1], retry);
          }
          const addrLen = buf[3] === 1 ? 4 : buf[3] === 4 ? 16 : 1 + buf[4];
          if (buf.length < 6 + addrLen) return;
          cleanup();
          socket.pause();
          const rest = buf.subarray(6 + addrLen);
          if (rest.length) socket.unshift(rest);
          resolve(socket);
        }
      };
      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('close', onClose);
      socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    });
  }

  stop() {
    this.setStatus({ state: 'off', progress: 0, message: '' });
    this.shutdown();
  }

  shutdown() {
    if (this.control) this.control.socket.destroy();
    if (this.proc) this.proc.kill();
    this.proc = null;
    this.control = null;
    this.socksPort = null;
    this.onions.clear();
    this.keys.clear();
    this.uploads.clear();
    this.emit('exit', null);
  }
}

module.exports = { Tor, torPaths, hashControlPassword };
