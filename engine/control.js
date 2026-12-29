'use strict';
// Local control server: lets the `fc` command line and tests drive a running engine.
// On Windows it is HTTP over a named pipe (\\.\pipe\fastcompute-<profile>-<random>), not a TCP port: a program running
// with low rights (QEMU runs a mini-PC with low rights, engine/vm/lowrights.js) can open 127.0.0.1 ports, and without the
// second lock (engine/vm/jail.js) also READ control.json, but Windows does not let it write to a pipe a normal program
// made, so it can not call this server.
// Elsewhere (developer machines) HTTP on 127.0.0.1 with a Host check against DNS-rebinding pages.
// A random bearer token is saved with it in control.json in the profile folder ({ pipe, token, pid }; older apps wrote
// { port, token, pid } and clients still understand that). App methods except interactive GPU-PV operations and deleting
// the account; events come as Server-Sent Events.
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { METHOD_NAMES, EVENT_NAMES } = require('../app/shared/contract');
const { writeJson } = require('./util');

const MAX_BODY = 8 << 20;
const ALLOWED = new Set(METHOD_NAMES);
ALLOWED.delete('settings.enableGpuPv');
ALLOWED.delete('account.delete'); // (only the app window asks "for good?" first)
for (const method of METHOD_NAMES) if (method.startsWith('gpuPv.')) ALLOWED.delete(method);

// A new name every start; the profile name only makes it easier to recognise.
function pipeName(file) {
  const profile = path.basename(path.dirname(file)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'app';
  return `\\\\.\\pipe\\fastcompute-${profile}-${crypto.randomBytes(16).toString('hex')}`;
}

function startControlServer({ engine, file, log = () => {}, usePipe = process.platform === 'win32' }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const clients = new Set();
  const pipe = usePipe ? pipeName(file) : null;
  let port = 0;

  const server = http.createServer((req, res) => {
    // Host check (TCP only) stops DNS-rebinding pages; the token stops everything else. Web pages can't open a pipe.
    if ((!pipe && req.headers.host !== `127.0.0.1:${port}`) || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'POST' && req.url === '/call') {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on('end', async () => {
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400).end();
          return;
        }
        res.setHeader('content-type', 'application/json');
        if (!ALLOWED.has(body.method)) {
          res.end(JSON.stringify({ error: `unknown method ${body.method}` }));
          return;
        }
        try {
          const result = await engine.call(body.method, body.params || {});
          res.end(JSON.stringify({ result: result ?? null }));
        } catch (e) {
          res.end(JSON.stringify({ error: e.message || String(e) }));
        }
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': hello\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.writeHead(404).end();
  });

  const listeners = EVENT_NAMES.map((name) => {
    const fn = (data) => {
      const line = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const c of clients) c.write(line);
    };
    engine.on(name, fn);
    return [name, fn];
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    const listening = () => {
      let where;
      if (pipe) {
        where = { pipe };
        log(`control server on ${pipe}`);
      } else {
        port = server.address().port;
        where = { port };
        log(`control server on 127.0.0.1:${port}`);
      }
      writeJson(file, { ...where, token, pid: process.pid });
      resolve({ ...where, token });
    };
    if (pipe) server.listen(pipe, listening);
    else server.listen(0, '127.0.0.1', listening);
  });

  return {
    ready,
    close() {
      for (const [name, fn] of listeners) engine.off(name, fn);
      for (const c of clients) c.end();
      server.close();
    },
  };
}

module.exports = { startControlServer };
