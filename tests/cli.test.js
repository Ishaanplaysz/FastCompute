'use strict';
// The `fc` command line (bin/fc.js) against the local control server (engine/control.js) of a stand-in app:
// finding the running app, `fc status` and its error messages (`fc run` went away with Turbo).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { startControlServer } = require('../engine/control');
const { defaultRoot } = require('../engine/profile');

const FC = path.join(__dirname, '..', 'bin', 'fc.js');
const NOT_RUNNING = 'fc: FastCompute is not running. Open the FastCompute app first.';
let ROOT;

test.before(() => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'cli-'));
});
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

class FakeApp extends EventEmitter {
  constructor(answer) {
    super();
    this.calls = [];
    this.answer = answer;
  }

  async call(method, params) {
    this.calls.push([method, params]);
    return this.answer(method, params, this);
  }
}

// Starts a stand-in FastCompute app for one profile (its control.json is where `fc` looks for it).
async function app(t, profile, answer) {
  const engine = new FakeApp(answer);
  const control = startControlServer({ engine, file: path.join(ROOT, 'profiles', profile, 'control.json') });
  t.after(() => control.close());
  await control.ready;
  return engine;
}

function fc(args, { env = {}, cwd = ROOT } = {}) {
  const base = { ...process.env, FASTCOMPUTE_ROOT: ROOT };
  delete base.FC_PROFILE;
  delete base.NODE_TEST_CONTEXT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FC, ...args], { cwd, env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`fc ${args.join(' ')} did not finish: ${stdout} ${stderr}`));
    }, 20000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, lines: stdout.split(/\r?\n/).filter(Boolean) });
    });
  });
}

const STATE = {
  user: { name: 'Mia', credits: 187.5 },
  rentals: [
    { kind: 'minipc', host: 'Host #A7F3', state: 'active', message: 'Ready' },
    { kind: 'storage', host: 'Host #9C2B', state: 'ended', message: 'Ended.' },
    { kind: 'gpu', host: 'Host #77D1', state: 'out_of_credit', message: 'Stopped: out of credits.' },
    { kind: 'storage', host: 'Host #B0B0', state: 'active', message: 'Keeping your locked files' },
  ],
};

test('fc without a command, or with help, says how to use it', async () => {
  for (const args of [[], ['help'], ['--help']]) {
    const r = await fc(args);
    assert.equal(r.code, 0, args.join(' '));
    assert.deepEqual(r.lines, ['fc status             credits and rentals']);
  }
});

test('fc says the app is not running when it is closed, or when it closed without cleaning up', async () => {
  const none = await fc(['status'], { env: { FC_PROFILE: 'nobody-here' } });
  assert.equal(none.code, 1);
  assert.equal(none.stderr.trim(), NOT_RUNNING);

  // control.json is left over from an app that crashed: nothing listens on its port any more.
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  fs.mkdirSync(path.join(ROOT, 'profiles', 'crashed'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'profiles', 'crashed', 'control.json'), JSON.stringify({ port, token: 'x', pid: 1 }));
  const stale = await fc(['status', '--profile', 'crashed']);
  assert.equal(stale.code, 1);
  assert.equal(stale.stderr.trim(), NOT_RUNNING);
  // ... or nothing listens on its named pipe any more.
  fs.writeFileSync(path.join(ROOT, 'profiles', 'crashed', 'control.json'),
    JSON.stringify({ pipe: '\\\\.\\pipe\\fastcompute-crashed-00000000000000000000000000000000', token: 'x', pid: 1 }));
  assert.equal((await fc(['status', '--profile', 'crashed'])).stderr.trim(), NOT_RUNNING);

  fs.mkdirSync(path.join(ROOT, 'profiles', 'broken'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'profiles', 'broken', 'control.json'), '{"port":');
  assert.equal((await fc(['status'], { env: { FC_PROFILE: 'broken' } })).stderr.trim(), NOT_RUNNING);
});

test('fc status shows the credits and what is still rented, or that nobody is signed in', async (t) => {
  await app(t, 'default', () => STATE);
  const r = await fc(['status']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.lines, [
    'Mia: 187.5 credits',
    '  minipc from Host #A7F3: active (Ready)',
    '  storage from Host #B0B0: active (Keeping your locked files)',
  ]);

  await app(t, 'idle', () => ({ user: { name: '', credits: 200 }, rentals: [] }));
  assert.deepEqual((await fc(['status'], { env: { FC_PROFILE: 'idle' } })).lines, ['You: 200 credits', 'Renting nothing right now.']);
  await app(t, 'signed-out', () => ({ user: null, rentals: [] }));
  assert.deepEqual((await fc(['status'], { env: { FC_PROFILE: 'signed-out' } })).lines, ['Not signed in. Open the FastCompute app and register.']);
});

test('fc still talks to an older app (a 127.0.0.1 port in control.json instead of a named pipe)', async (t) => {
  const file = path.join(ROOT, 'profiles', 'older', 'control.json');
  const control = startControlServer({ engine: new FakeApp(() => ({ user: { name: 'Old', credits: 3 }, rentals: [] })), file, usePipe: false });
  t.after(() => control.close());
  await control.ready;
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).port);
  assert.deepEqual((await fc(['status', '--profile', 'older'])).lines, ['Old: 3 credits', 'Renting nothing right now.']);
});

test('--profile and FC_PROFILE pick which running app fc talks to; --profile wins', async (t) => {
  await app(t, 'work', () => ({ user: { name: 'Work', credits: 1 }, rentals: [] }));
  await app(t, 'home', () => ({ user: { name: 'Home', credits: 2 }, rentals: [] }));
  assert.equal((await fc(['status'], { env: { FC_PROFILE: 'work' } })).lines[0], 'Work: 1 credits');
  assert.equal((await fc(['--profile', 'home', 'status'])).lines[0], 'Home: 2 credits');
  assert.equal((await fc(['status', '--profile', 'home'], { env: { FC_PROFILE: 'work' } })).lines[0], 'Home: 2 credits');
});

test('fc reports what the app says went wrong, and refuses unknown commands', async (t) => {
  const grumpy = await app(t, 'grumpy', () => {
    throw new Error('Please register first (it is free and gives you 200 credits).');
  });
  const r = await fc(['status', '--profile', 'grumpy']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim(), 'fc: Please register first (it is free and gives you 200 credits).');

  const unknown = await fc(['launch', '--profile', 'grumpy']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stderr.trim(), 'fc: unknown command "launch" (try: fc status)');
  const run = await fc(['run', 'make', '--profile', 'grumpy']);
  assert.equal(run.code, 2, 'fc run went away with Turbo');
  assert.equal(run.stderr.trim(), 'fc: unknown command "run" (try: fc status)');
  assert.deepEqual(grumpy.calls.map(([m]) => m), ['app.getState'], 'unknown commands never reach the app');
});
