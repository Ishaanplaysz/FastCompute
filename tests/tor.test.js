'use strict';
// Tor's control port: a password kept only in the engine's memory, never the cookie file. Low-rights code (an escaped
// mini-PC) can read the profile's tor folder, and with the control port it could make Tor start programs.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

// tor.js keeps the spawn it sees when loaded: a fake Tor process that checks the password like the real one.
let fakeTor = null;
const realSpawn = childProcess.spawn;
childProcess.spawn = (exe, args) => fakeTor(args);
const { Tor, hashControlPassword } = require('../engine/net/tor');
childProcess.spawn = realSpawn;

test('the control password hash is what tor --hash-password makes', () => {
  // printed by the bundled tor.exe 0.4.9.17; the first 8 bytes are its random salt
  for (const [password, hashed] of [
    ['fastcompute-tor-test', '16:CEAFBB805EFEAEC9605A44A867628F64EB33B85E1AFA379002CF2679C8'],
    ['0123456789abcdef'.repeat(4), '16:390A9E885691C0B2605F4E0DE2E042C03D88964FABD0424B796719602B'],
  ]) assert.equal(hashControlPassword(password, Buffer.from(hashed.slice(3, 19), 'hex')), hashed);
});

test('Tor gets a new password hash on every start and no cookie file is used', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-tor-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cookie = path.join(dataDir, 'control_auth_cookie');
  fs.writeFileSync(cookie, Buffer.alloc(32, 7)); // left by a version before V0.0.2.1
  const runs = [];
  fakeTor = (args) => {
    const opt = (name) => args[args.indexOf(name) + 1];
    const hashed = opt('--HashedControlPassword');
    const run = { args, passwords: [] };
    runs.push(run);
    const proc = Object.assign(new EventEmitter(), { pid: 1, stdout: new PassThrough(), stderr: new PassThrough() });
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      let authed = false;
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const auth = /^AUTHENTICATE "([^"]*)"$/.exec(line);
          if (auth) {
            run.passwords.push(auth[1]);
            authed = hashControlPassword(auth[1], Buffer.from(hashed.slice(3, 19), 'hex')) === hashed;
            socket.write(authed ? '250 OK\r\n' : '515 Authentication failed\r\n');
          } else if (!authed) socket.end('514 Authentication required.\r\n');
          else if (line === 'GETINFO net/listeners/socks') socket.write('250-net/listeners/socks="127.0.0.1:9050"\r\n250 OK\r\n');
          else if (line === 'GETINFO status/bootstrap-phase') socket.write('250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=100 TAG=done SUMMARY="Done"\r\n250 OK\r\n');
          else socket.write('250 OK\r\n');
        }
      });
    });
    server.listen(0, '127.0.0.1', () => fs.writeFileSync(opt('--ControlPortWriteToFile'), `PORT=127.0.0.1:${server.address().port}\n`));
    proc.kill = () => {
      server.close();
      for (const s of sockets) s.destroy();
      setImmediate(() => proc.emit('exit', null));
    };
    return proc;
  };

  const tor = new Tor({ vendorDir: dataDir, dataDir });
  tor.paths.exe = process.execPath;
  t.after(() => tor.stop());
  await tor.start();
  assert.equal(tor.status.state, 'ready');
  assert.equal(tor.socksPort, 9050);
  const [first] = runs;
  assert.equal(first.args[first.args.indexOf('--CookieAuthentication') + 1], '0');
  assert.match(first.passwords[0], /^[0-9a-f]{64}$/);
  assert.equal(fs.existsSync(cookie), false, 'the old cookie is deleted');
  assert.ok(!first.args.join(' ').includes(first.passwords[0]), 'Tor gets only the hash');
  for (const f of fs.readdirSync(dataDir)) assert.ok(!fs.readFileSync(path.join(dataDir, f), 'utf8').includes(first.passwords[0]), f);

  tor.stop();
  await tor.start();
  assert.equal(tor.status.state, 'ready');
  assert.notEqual(runs[1].passwords[0], first.passwords[0], 'a new password for every start');
});
