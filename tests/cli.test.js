'use strict';
// The `fc` command line (bin/fc.js) against the local control server (engine/control.js) of a stand-in app:
// finding the running app, `fc status`, `fc run` (sends this folder, streams the job's output, exits with its code)
// and its error messages.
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
    assert.deepEqual(r.lines, ['fc run <command...>   run a command on your mini-PC with this folder', 'fc status             credits and rentals']);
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

test('--profile and FC_PROFILE pick which running app fc talks to; --profile wins', async (t) => {
  await app(t, 'work', () => ({ user: { name: 'Work', credits: 1 }, rentals: [] }));
  await app(t, 'home', () => ({ user: { name: 'Home', credits: 2 }, rentals: [] }));
  assert.equal((await fc(['status'], { env: { FC_PROFILE: 'work' } })).lines[0], 'Work: 1 credits');
  assert.equal((await fc(['--profile', 'home', 'status'])).lines[0], 'Home: 2 credits');
  assert.equal((await fc(['status', '--profile', 'home'], { env: { FC_PROFILE: 'work' } })).lines[0], 'Home: 2 credits');
});

test('fc reports what the app says went wrong, and refuses unknown commands', async (t) => {
  await app(t, 'grumpy', () => {
    throw new Error('Please register first (it is free and gives you 200 credits).');
  });
  const r = await fc(['status', '--profile', 'grumpy']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim(), 'fc: Please register first (it is free and gives you 200 credits).');

  const unknown = await fc(['launch', '--profile', 'grumpy']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stderr.trim(), 'fc: unknown command "launch" (try: fc run, fc status)');
  const empty = await fc(['run', '--profile', 'grumpy']);
  assert.equal(empty.code, 2);
  assert.equal(empty.stderr.trim(), 'fc: usage: fc run <command...>   e.g.  fc run python3 train.py');
});

// A stand-in app that runs a Turbo job: some output comes before the app answers with the job id, the rest after.
function turboApp(job) {
  return (method, params, engine) => {
    if (method !== 'turbo.sendJob') throw new Error(`unexpected ${method}`);
    engine.emit('turbo.output', { jobId: 'j1', data: 'starting\n' });
    setTimeout(() => {
      engine.emit('turbo.output', { jobId: 'someone-else', data: 'not this job\n' });
      engine.emit('turbo.output', { jobId: 'j1', data: 'epoch 1 done\n' });
      engine.emit('state', { turbo: { jobs: [{ id: 'j1', state: 'uploading', progress: 40, message: 'Sending your package (locked)…' }] } });
      // (repeated: fc only starts reading job states once it knows its job id)
      const timer = setInterval(() => engine.emit('state', { turbo: { jobs: [job] } }), 50);
      engine.once('stop', () => clearInterval(timer));
    }, 100);
    return { jobId: 'j1' };
  };
}

test('fc run sends this folder and the command, shows only its own output and exits with the job\'s exit code', async (t) => {
  const work = fs.mkdtempSync(path.join(ROOT, 'project-'));
  const done = { id: 'j1', state: 'failed', exitCode: 3, message: 'It stopped with an error (code 3). See output.txt.' };
  const engine = await app(t, 'runner', turboApp(done));
  t.after(() => engine.emit('stop'));
  // The command's own --profile is left for the command (fc's own goes before the command, or in FC_PROFILE).
  const r = await fc(['run', 'cargo', 'build', '--profile', 'release'], { cwd: work, env: { FC_PROFILE: 'runner' } });
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, 'starting\nepoch 1 done\n');
  assert.match(r.stderr, /^fc: sending project-\w+ to your mini-PC…\n/);
  assert.match(r.stderr, /Sending your package \(locked\)… 40%/);
  assert.ok(r.stderr.trimEnd().endsWith('fc: It stopped with an error (code 3). See output.txt.'), r.stderr);
  assert.equal(engine.calls.length, 1);
  const [method, params] = engine.calls[0];
  assert.equal(method, 'turbo.sendJob');
  assert.equal(params.preset, 'custom');
  assert.equal(params.command, 'cargo build --profile release');
  assert.equal(params.baseDir.toLowerCase(), work.toLowerCase());
  assert.equal(params.resultDir.toLowerCase(), work.toLowerCase(), 'results come back into the same folder');
});

test('fc run exits 0 when the job is done, and 1 when it failed without an exit code', async (t) => {
  const ok = await app(t, 'ok', turboApp({ id: 'j1', state: 'done', exitCode: 0, message: 'Done! 2 files came back.' }));
  const bad = await app(t, 'bad', turboApp({ id: 'j1', state: 'failed', exitCode: null, message: 'Your mini-PC is not connected right now.' }));
  t.after(() => {
    ok.emit('stop');
    bad.emit('stop');
  });
  const good = await fc(['--profile', 'ok', 'run', 'make']);
  assert.equal(good.code, 0, good.stderr);
  assert.ok(good.stderr.trimEnd().endsWith('fc: Done! 2 files came back.'));
  const failed = await fc(['run', '--profile', 'bad', 'make']);
  assert.equal(failed.code, 1);
  assert.ok(failed.stderr.trimEnd().endsWith('fc: Your mini-PC is not connected right now.'));
  assert.equal(bad.calls[0][1].command, 'make');
});
