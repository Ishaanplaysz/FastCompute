'use strict';
// Diagnostics for slow onion transfers. Two Tor instances (data folders kept between runs for a
// faster start; delete with --clean), a raw TCP transfer through an onion address while printing
// Tor's per-circuit congestion-control state (CIRC_BW: CWND cells, RTT ms), plus an optional
// download through an exit circuit for comparison.
//   node scripts/dev.mjs node scripts/tor-diag.js [--kb 512] [--exit-url http://...] [--clean]
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { Tor } = require('../engine/net/tor');

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const KB = Number(arg('kb', 512));
const EXIT_URL = arg('exit-url', null);
const root = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const vendorDir = path.join(root, 'vendor');
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s] ${m}`);
const dirs = ['host', 'renter'].map((n) => path.join(root, `tor-test-diag-${n}`));

if (args.includes('--clean')) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  console.log('removed', dirs.join(', '));
  process.exit(0);
}

const tors = [];
async function start(name, dataDir) {
  const tor = new Tor({ vendorDir, dataDir });
  tors.push(tor);
  const s = Date.now();
  await tor.start();
  log(`${name}: bootstrapped in ${((Date.now() - s) / 1000).toFixed(1)} s, pid ${tor.proc.pid}`);
  await tor.control.send('SETEVENTS HS_DESC CIRC_BW STREAM');
  const last = new Map();
  tor.on('control-event', (line) => {
    if (line.startsWith('CIRC_BW')) {
      const f = Object.fromEntries(line.split(' ').slice(1).map((kv) => kv.split('=')));
      if (Number(f.READ) + Number(f.WRITTEN) < 2000) return;
      const now = Date.now();
      if (now - (last.get(f.ID) || 0) < 1000) return;
      last.set(f.ID, now);
      log(`${name}: circ ${f.ID} read ${f.READ} written ${f.WRITTEN} cwnd ${f.CWND ?? '-'} rtt ${f.RTT ?? '-'} min_rtt ${f.MIN_RTT ?? '-'} ss ${f.SS ?? '-'}`);
    } else if (line.startsWith('STREAM') && /SUCCEEDED|FAILED|CLOSED/.test(line)) {
      log(`${name}: ${line.split(' ').slice(0, 5).join(' ')}`);
    }
  });
  return tor;
}

function server() {
  const block = crypto.randomBytes(64 * 1024);
  return net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.on('error', () => {});
    let head = '';
    const onData = (d) => {
      head += d.toString('latin1');
      const nl = head.indexOf('\n');
      if (nl < 0) return;
      socket.off('data', onData);
      const [kind, n] = head.slice(0, nl).split(' ');
      const bytes = Number(n);
      if (kind === 'up') {
        let got = head.length - nl - 1;
        const done = () => got >= bytes && socket.end('ok\n');
        socket.on('data', (c) => { got += c.length; done(); });
        done();
      } else {
        let left = bytes;
        const pump = () => {
          while (left > 0) {
            const n2 = Math.min(left, block.length);
            left -= n2;
            if (!socket.write(block.subarray(0, n2))) return socket.once('drain', pump);
          }
          socket.end();
        };
        pump();
      }
    };
    socket.on('data', onData);
  });
}

async function transfer(tor, onion, kind, bytes) {
  const socket = await tor.connect(onion, 443, 300000);
  socket.on('error', () => {});
  const s = Date.now();
  await new Promise((resolve, reject) => {
    let n = 0;
    socket.on('data', (d) => { n += d.length; });
    socket.on('end', () => (kind === 'down' && n !== bytes ? reject(new Error(`got ${n}`)) : resolve()));
    socket.on('error', reject);
    socket.write(`${kind} ${bytes}\n`);
    if (kind === 'up') {
      const block = crypto.randomBytes(bytes);
      socket.write(block);
    }
    socket.resume();
  });
  const ms = Date.now() - s;
  socket.destroy();
  return `${(bytes / 1024 / (ms / 1000)).toFixed(1)} KB/s (${(ms / 1000).toFixed(1)} s)`;
}

// POST random bytes through the SOCKS port (exit circuit); measures upload speed.
async function exitUpload(tor, url, bytes) {
  const u = new URL(url);
  const raw = await tor.connectOnce(u.hostname, Number(u.port || 443), 125000);
  raw.on('error', () => {});
  const socket = require('node:tls').connect({ socket: raw, servername: u.hostname });
  socket.on('error', () => {});
  const s = Date.now();
  const reply = await new Promise((resolve, reject) => {
    let text = '';
    socket.on('data', (d) => { text += d; });
    socket.on('end', () => resolve(text));
    socket.on('close', () => resolve(text));
    socket.on('error', reject);
    socket.write(`POST ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/octet-stream\r\n` +
      `Content-Length: ${bytes}\r\nConnection: close\r\nUser-Agent: fastcompute-diag\r\n\r\n`);
    socket.write(crypto.randomBytes(bytes));
    socket.resume();
  });
  const ms = Date.now() - s;
  return `${(bytes / 1024).toFixed(0)} KB in ${(ms / 1000).toFixed(1)} s = ${(bytes / 1024 / (ms / 1000)).toFixed(1)} KB/s (${reply.split('\r\n')[0]})`;
}

// GET through the SOCKS port (exit circuit), printing progress every second.
async function exitDownload(tor, url) {
  const u = new URL(url);
  const https = u.protocol === 'https:';
  const raw = await tor.connectOnce(u.hostname, Number(u.port || (https ? 443 : 80)), 125000);
  raw.on('error', () => {});
  const socket = https ? require('node:tls').connect({ socket: raw, servername: u.hostname }) : raw;
  socket.on('error', () => {});
  const s = Date.now();
  let n = 0;
  let lastN = 0;
  const tick = setInterval(() => {
    log(`renter: exit download ${((n - lastN) / 1024).toFixed(1)} KB/s (total ${(n / 1024).toFixed(0)} KB)`);
    lastN = n;
  }, 1000);
  await new Promise((resolve, reject) => {
    socket.on('data', (d) => { n += d.length; });
    socket.on('end', resolve);
    socket.on('close', resolve);
    socket.on('error', reject);
    socket.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nRange: bytes=0-${KB * 1024 - 1}\r\n` +
      'Connection: close\r\nUser-Agent: fastcompute-diag\r\n\r\n');
    if (!https) socket.resume();
  });
  clearInterval(tick);
  const ms = Date.now() - s;
  return `${(n / 1024).toFixed(0)} KB in ${(ms / 1000).toFixed(1)} s = ${(n / 1024 / (ms / 1000)).toFixed(1)} KB/s`;
}

(async () => {
  const [host, renter] = await Promise.all([start('host', dirs[0]), start('renter', dirs[1])]);
  if (args.includes('--info-log')) {
    for (const [t, d] of [[host, dirs[0]], [renter, dirs[1]]]) {
      const file = path.join(d, 'info.log').replace(/\\/g, '\\\\');
      await t.control.send(`SETCONF Log="notice stdout" Log="info file ${file}"`);
    }
  }
  if (EXIT_URL) {
    try {
      log(`renter: exit download ${EXIT_URL}: ${await exitDownload(renter, EXIT_URL)}`);
    } catch (e) {
      log(`renter: exit download failed: ${e.message}`);
    }
  }
  if (arg('exit-upload', null)) {
    try {
      log(`renter: exit upload: ${await exitUpload(renter, arg('exit-upload'), KB * 1024)}`);
    } catch (e) {
      log(`renter: exit upload failed: ${e.message}`);
    }
  }
  if (args.includes('--exit-only')) return;
  const srv = server();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = Date.now();
  const { serviceId } = await host.publish(srv.address().port);
  log(`host: published in ${((Date.now() - p) / 1000).toFixed(1)} s`);
  const onion = `${serviceId}.onion`;
  const bytes = KB * 1024;
  log(`renter: raw up ${KB} KB: ${await transfer(renter, onion, 'up', bytes)}`);
  log(`renter: raw down ${KB} KB: ${await transfer(renter, onion, 'down', bytes)}`);
  srv.close();
})().catch((e) => log(`FAIL ${e.stack}`)).finally(async () => {
  for (const [i, t] of tors.entries()) {
    console.log(`--- ${i ? 'renter' : 'host'} tor log (last 25 lines)`);
    for (const line of t.recentLog().slice(-25)) console.log(`  ${line}`);
  }
  for (const t of tors) {
    const proc = t.proc;
    t.stop();
    if (proc && proc.exitCode === null) await new Promise((r) => { proc.once('exit', r); setTimeout(r, 5000); });
  }
  process.exit(0);
});
