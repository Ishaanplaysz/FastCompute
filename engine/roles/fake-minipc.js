'use strict';
// A pretend mini-PC for fast end-to-end tests (config.fakeVm): a tiny SSH server inside this process
// that accepts only the renter's key, fakes fc-unlock and offers a toy shell. Same API as vm/minipc.js.
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Server, utils } = require('ssh2');
const { newSshKey } = require('../identity');

// The pretend extra disk (vm/extra-disk.js): a small file with the hash of its key, once it has one.
async function makeExtraDisk({ file, gb }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ gb }));
}

async function tryFolder() {}

class FakeMiniPC extends EventEmitter {
  constructor({ id, renterKey, restoreDataDisk, extraDisk, log = () => {} }) {
    super();
    this.id = id;
    this.renterKey = utils.parseKey(renterKey);
    if (this.renterKey instanceof Error) throw this.renterKey;
    this.log = log;
    this.state = 'stopped';
    this.sshPort = null;
    this.passHash = null;
    this.unlocked = false;
    this.extraDisk = extraDisk || null;
    this.extraOpen = false;
    this.cpu = 0;
    this.clients = new Set();
    if (restoreDataDisk) {
      try {
        this.passHash = JSON.parse(fs.readFileSync(restoreDataDisk, 'utf8')).passHash || null;
      } catch {
        // unreadable backup: start blank
      }
    }
  }

  // The pretend "disk" is just the hash of the renter's passphrase.
  async backupDataDisk(dest) {
    fs.writeFileSync(dest, JSON.stringify({ passHash: this.passHash, pad: 'x'.repeat(200000) }));
    return { bytes: fs.statSync(dest).size };
  }

  setState(s) {
    this.state = s;
    this.emit('state', s);
  }

  async start() {
    this.setState('booting');
    const hostKey = newSshKey('fake-minipc').private;
    this.server = new Server({ hostKeys: [hostKey] }, (client) => this.onClient(client));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.sshPort = this.server.address().port;
    this.setState('running');
  }

  onClient(client) {
    this.clients.add(client);
    client.on('close', () => this.clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      const k = this.renterKey;
      if (ctx.method === 'publickey' && ctx.username === 'fc' && ctx.key.algo === k.type && ctx.key.data.equals(k.getPublicSSH())) {
        if (ctx.signature && !k.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.reject();
        return ctx.accept();
      }
      return ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acc) => acc && acc());
        session.on('window-change', (acc) => acc && acc());
        session.on('exec', (acc, _rej, info) => this.exec(acc(), info.command));
        session.on('shell', (acc) => this.shell(acc()));
      });
    });
  }

  exec(ch, command) {
    if (/fc-unlock/.test(command)) {
      let buf = '';
      ch.on('data', (d) => {
        buf += d;
        const nl = buf.indexOf('\n');
        if (nl < 0 || ch.done) return;
        ch.done = true;
        const h = crypto.createHash('sha256').update(buf.slice(0, nl)).digest('hex');
        let code = 0;
        if (!this.passHash) {
          this.passHash = h;
          ch.write('formatted\n');
        } else if (this.passHash === h) {
          ch.write(this.unlocked ? 'already\n' : 'unlocked\n');
        } else {
          ch.stderr.write('wrong passphrase\n');
          code = 2;
        }
        if (code === 0) this.unlocked = true;
        ch.exit(code);
        ch.end();
      });
      return;
    }
    if (/fc-extra/.test(command)) {
      this.openExtra(ch);
      return;
    }
    if (this.extraDisk && /fc-setpass/.test(command)) {
      ch.write('set\n');
      ch.exit(0);
      ch.end();
      return;
    }
    ch.write(`pretend: ${command}\n`);
    ch.exit(0);
    ch.end();
  }

  // sudo (reads the login password) and vm/guest/fc-extra (asks for the disk's key only then).
  openExtra(ch) {
    let buf = '';
    let asked = false;
    const end = (code, text) => {
      ch.done = true;
      (code ? ch.stderr : ch).write(`${text}\n`);
      ch.exit(code);
      ch.end();
    };
    ch.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0 || ch.done) return;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!asked) {
        asked = true;
        if (buf) end(1, 'the key came too early');
        else if (this.extraOpen) end(0, 'already');
        else if (!this.extraDisk) end(5, 'extra disk not found');
        else ch.write('key?\n');
        return;
      }
      const disk = JSON.parse(fs.readFileSync(this.extraDisk, 'utf8'));
      const key = crypto.createHash('sha256').update(line).digest('hex');
      if (disk.key && disk.key !== key) {
        end(2, 'wrong key');
        return;
      }
      if (!disk.key) fs.writeFileSync(this.extraDisk, JSON.stringify({ ...disk, key }));
      this.extraOpen = true;
      end(0, disk.key ? 'unlocked' : 'formatted');
    });
  }

  shell(ch) {
    let line = '';
    const prompt = () => ch.write('fc@minipc:~$ ');
    ch.write('Welcome to your FastCompute mini-PC (test mode)\r\n');
    prompt();
    ch.on('data', (d) => {
      for (const c of d.toString('utf8')) {
        if (c === '\r' || c === '\n') {
          ch.write('\r\n');
          const cmd = line.trim();
          line = '';
          if (cmd === 'exit') {
            ch.exit(0);
            ch.end();
            return;
          }
          if (cmd.startsWith('echo ')) ch.write(`${cmd.slice(5).replace(/\$\(\((\d+)\+(\d+)\)\)/g, (_, a, b) => String(Number(a) + Number(b)))}\r\n`);
          else if (cmd) ch.write(`${cmd}: done (pretend)\r\n`);
          this.cpu += 0.05;
          prompt();
        } else if (c === '\x7f') {
          if (line) {
            line = line.slice(0, -1);
            ch.write('\b \b');
          }
        } else {
          line += c;
          ch.write(c);
        }
      }
    });
  }

  async stats() {
    this.cpu += 0.01;
    return { cpuSeconds: this.cpu, ramGb: 0.25, diskGb: 0.1 };
  }

  async enableInternet() {}

  async disableInternet() {}

  async stop() {
    for (const c of this.clients) c.end();
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.setState('stopped');
  }

  async destroy() {
    await this.stop();
  }
}

module.exports = { FakeMiniPC, makeExtraDisk, tryFolder };
