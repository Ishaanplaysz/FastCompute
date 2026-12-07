'use strict';
// The UI <-> engine contract (app/shared/contract.js): every method the app window may call is handled by the engine
// and every method the engine handles is in the allowlist; every event the engine sends is forwarded. And the local
// control server (engine/control.js, used by `fc` and tests): only this Windows user's token, only 127.0.0.1, only
// allowlisted methods.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// legal.licenses would read every package's license text (seconds); here it only has to be reached.
const reached = () => Object.assign(new Error('reached'), { reached: true });
const licensesModule = require.resolve('../engine/licenses');
require.cache[licensesModule] = {
  id: licensesModule, filename: licensesModule, loaded: true, exports: { listLicenses: () => { throw reached(); } },
};

const { METHODS, METHOD_NAMES, EVENT_NAMES } = require('../app/shared/contract');
const computer = require('../app/shared/contract-computer');
const { Engine } = require('../engine/engine');
const { PackagesRole } = require('../engine/packages');
const { startControlServer } = require('../engine/control');
const { defaultRoot } = require('../engine/profile');

const ENGINE_DIR = path.join(__dirname, '..', 'engine');
let ROOT;

test.before(() => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'contract-'));
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// An engine whose every part throws `reached` when used: dispatching a method shows whether the engine handles it,
// without running anything.
function hollowEngine() {
  const thrower = () => {
    throw reached();
  };
  const part = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : thrower) });
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === 'renterRole' || prop === 'updater' || prop === 'bridge') return part;
      if (prop === 'packages') {
        return { handles: (m) => PackagesRole.prototype.handles.call(part, m), call: (m, p) => PackagesRole.prototype.call.call(part, m, p) };
      }
      return prop === 'then' ? undefined : thrower;
    },
  });
}

async function dispatchError(method, params = {}) {
  try {
    await Engine.prototype.dispatch.call(hollowEngine(), method, params);
    return null;
  } catch (e) {
    return e;
  }
}

// The method names in a switch(method) of one function in an engine source file.
function casesOf(file, signature) {
  const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found in ${file}`);
  const end = src.indexOf('\n  }\n', start);
  assert.ok(end > start, `the end of ${signature} not found`);
  const body = src.slice(start, end);
  return [...body.matchAll(/case '([\w.]+)':/g)].map((m) => m[1]);
}

test('every method the app window may call is handled by the engine', async () => {
  assert.ok(METHOD_NAMES.length >= 60, `only ${METHOD_NAMES.length} methods`);
  for (const name of Object.keys(computer.METHODS)) assert.ok(METHOD_NAMES.includes(name), `${name} is merged into the allowlist`);
  const unhandled = [];
  for (const method of METHOD_NAMES) {
    const e = await dispatchError(method, {});
    if (e && /^unknown method/.test(e.message)) unhandled.push(method);
  }
  assert.deepEqual(unhandled, [], 'documented in the contract but the engine says "unknown method"');
  assert.match((await dispatchError('app.selfDestruct')).message, /^unknown method app\.selfDestruct$/, 'the check itself works');
  assert.match((await dispatchError('computer.selfDestruct')).message, /^unknown method computer\.selfDestruct$/);
});

test('every method the engine handles is in the allowlist, so nothing is unreachable or undocumented', () => {
  const handled = [
    ...casesOf(path.join(ENGINE_DIR, 'engine.js'), 'async dispatch(method'),
    ...casesOf(path.join(ENGINE_DIR, 'packages', 'index.js'), 'async call(method'),
  ];
  assert.ok(handled.length >= 60, `only ${handled.length} cases found`);
  assert.deepEqual(handled.filter((m) => !METHOD_NAMES.includes(m)), []);
  assert.deepEqual(METHOD_NAMES.filter((m) => !handled.includes(m)), [], 'the allowlist names a method with no case');
  for (const [name, doc] of Object.entries(METHODS)) assert.ok(typeof doc === 'string' && doc.length > 3, `${name} is described`);
  // The app window forwards exactly this allowlist.
  const main = fs.readFileSync(path.join(__dirname, '..', 'app', 'main', 'main.js'), 'utf8');
  assert.match(main, /const ALLOWED = new Set\(METHOD_NAMES\)/);
  assert.match(main, /if \(!ALLOWED\.has\(method\)\) throw new Error/);
});

test('every event the engine sends is one the app window forwards, and every documented event is sent', () => {
  const read = (...p) => fs.readFileSync(path.join(ENGINE_DIR, ...p), 'utf8');
  const sent = new Set();
  const add = (src, re) => {
    for (const m of src.matchAll(re)) sent.add(m[1]);
  };
  add(read('engine.js'), /\bthis\.emit\('([\w.]+)'/g);
  for (const file of ['roles/renter.js', 'roles/host.js', 'packages/index.js', 'turbo.js']) {
    add(read(...file.split('/')), /\b(?:this\.)?engine\.emit\('([\w.]+)'/g);
  }
  add(read('turbo.js'), /\bthis\.emitEvent\('([\w.]+)'/g);
  assert.deepEqual([...sent].filter((e) => !EVENT_NAMES.includes(e)), [], 'sent by the engine but not forwarded to the UI');
  assert.deepEqual(EVENT_NAMES.filter((e) => !sent.has(e)), [], 'documented but never sent');
});

// ---------------------------------------------------------------- the control server

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      if (res.headers['content-type'] === 'text/event-stream') {
        resolve({ status: res.statusCode, res });
        return;
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

class FakeEngine extends EventEmitter {
  constructor(answer = () => ({})) {
    super();
    this.calls = [];
    this.answer = answer;
  }

  async call(method, params) {
    this.calls.push([method, params]);
    return this.answer(method, params);
  }
}

async function startControl(t, engine) {
  const file = path.join(ROOT, `control-${Math.random().toString(16).slice(2)}.json`);
  const control = startControlServer({ engine, file });
  t.after(() => control.close());
  const { port, token } = await control.ready;
  return { control, file, port, token, auth: { authorization: `Bearer ${token}` } };
}

test('the control server writes where it listens, and answers only callers with its token on 127.0.0.1', async (t) => {
  const engine = new FakeEngine();
  const a = await startControl(t, engine);
  const b = await startControl(t, engine);
  const saved = JSON.parse(fs.readFileSync(a.file, 'utf8'));
  assert.deepEqual(saved, { port: a.port, token: a.token, pid: process.pid });
  assert.ok(a.token.length >= 32);
  assert.notEqual(a.token, b.token, 'a new token every start');

  const call = { method: 'POST', path: '/call', body: { method: 'app.getState' } };
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: a.token }, { authorization: `Bearer ${b.token}` }]) {
    assert.equal((await request(a.port, { ...call, headers })).status, 403, JSON.stringify(headers));
  }
  // A web page that points its own name at 127.0.0.1 (DNS rebinding) sends its own Host header.
  for (const host of [`localhost:${a.port}`, `evil.example:${a.port}`, '127.0.0.1']) {
    assert.equal((await request(a.port, { ...call, headers: { ...a.auth, host } })).status, 403, host);
  }
  assert.deepEqual(engine.calls, [], 'nothing reached the engine');
  assert.equal((await request(a.port, { ...call, headers: a.auth })).status, 200);
  assert.equal((await request(a.port, { method: 'GET', path: '/call', headers: a.auth })).status, 404);
});

test('the control server runs only allowlisted methods and returns results and errors as JSON', async (t) => {
  const engine = new FakeEngine((method, params) => {
    if (method === 'rental.end') throw new Error('That rental already ended.');
    if (method === 'notices.dismiss') return undefined;
    return { method, params };
  });
  const { port, auth } = await startControl(t, engine);
  const call = (body) => request(port, { method: 'POST', path: '/call', headers: auth, body });

  assert.deepEqual((await call({ method: 'market.list', params: { kind: 'gpu' } })).json, { result: { method: 'market.list', params: { kind: 'gpu' } } });
  assert.deepEqual((await call({ method: 'app.getState' })).json, { result: { method: 'app.getState', params: {} } });
  assert.deepEqual((await call({ method: 'notices.dismiss', params: { id: 'x' } })).json, { result: null });
  assert.deepEqual((await call({ method: 'rental.end', params: {} })).json, { error: 'That rental already ended.' });
  for (const method of ['engine.stop', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'APP.GETSTATE', '', 42]) {
    assert.deepEqual((await call({ method })).json, { error: `unknown method ${method}` }, String(method));
  }
  assert.deepEqual(engine.calls.map(([m]) => m), ['market.list', 'app.getState', 'notices.dismiss', 'rental.end']);
  const bad = await request(port, { method: 'POST', path: '/call', headers: auth, body: '{"method":' });
  assert.equal(bad.status, 400);
});

test('the control server streams the engine events by name, and stops when closed', async (t) => {
  const engine = new FakeEngine();
  const { control, port, auth } = await startControl(t, engine);
  const { status, res } = await request(port, { path: '/events', headers: auth });
  assert.equal(status, 200);
  res.setEncoding('utf8');
  let text = '';
  res.on('data', (c) => { text += c; });
  const until = async (fn) => {
    const end = Date.now() + 5000;
    while (!fn()) {
      if (Date.now() > end) throw new Error(`timed out; got: ${JSON.stringify(text)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await until(() => text.includes(': hello\n\n'));
  engine.emit('toast', { kind: 'info', text: 'line one\nline two' });
  engine.emit('changed', { secret: 'internal events are not sent' });
  engine.emit('turbo.output', { jobId: 'j1', data: 'hi' });
  await until(() => text.includes('turbo.output'));
  assert.equal(text, ': hello\n\n'
    + 'event: toast\ndata: {"kind":"info","text":"line one\\nline two"}\n\n'
    + 'event: turbo.output\ndata: {"jobId":"j1","data":"hi"}\n\n');

  const ended = new Promise((resolve) => res.once('end', resolve));
  control.close();
  await ended;
  for (const name of EVENT_NAMES) assert.equal(engine.listenerCount(name), 0, `${name} listener removed`);
});
