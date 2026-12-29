'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createGpuPool } = require('../app/main/gpu-pool');
const { GPU_STOPPED } = require('../engine/gpu/protocol');

const card = (n, fields) => ({
  key: `a${n.toString(16).padStart(16, '0')}`, name: 'Identical cards', luid: `0,${n}`,
  vendorId: 0x8086, deviceId: 123, ...fields,
});
const main = card(1), extra = card(2), other = card(3);
const userData = path.resolve('Fake Profile');

function fixture(t, options = {}) {
  const f = {
    cards: [extra, main, other], luid: main.luid, gpu: { type: 'GPU', pid: 123, creationTime: 45 },
    children: [], first: Promise.withResolvers(), autoReady: true, autoExit: true,
  };
  const app = {
    getAppMetrics: () => [{ type: 'Tab', pid: 12 }, f.gpu],
    getPath: (name) => { assert.equal(name, 'userData'); return userData; },
  };
  function spawn(file, args, opts) {
    const child = Object.assign(new EventEmitter(), { file, args, opts, connected: true, sent: [], kills: [] });
    child.send = (msg, callback) => {
      child.sent.push(msg);
      callback?.();
      if (msg.type === 'init' && f.autoReady) {
        queueMicrotask(() => child.emit('message', { type: 'ready', key: msg.adapter.key }));
      }
      return false; // backpressure is not a failed send
    };
    child.disconnect = () => {
      child.connected = false;
      child.emit('disconnect');
      if (f.autoExit) child.emit('exit', 0);
    };
    child.kill = (signal) => { child.kills.push(signal); return true; };
    f.children.push(child);
    f.first.resolve(child);
    return child;
  }
  f.pool = createGpuPool({
    app, spawn, listAdapters: async () => f.cards,
    activeLuid: async (pid) => { assert.equal(pid, f.gpu.pid); return f.luid; },
    ...options,
  });
  t.after(() => {
    for (const child of f.children) child.emit('close');
    return f.pool.close();
  });
  return f;
}

test('GPU pool: expose only unambiguous hardware, never start a helper from discovery or an unlisted key', async (t) => {
  const { pool, cards, children } = fixture(t);
  cards.push(card(4, { vendorId: 0x1414 }), card(5, { name: 'SwiftShader' }), card(6, { software: true }),
    card(7, { key: '..' }), card(8, { luid: '0,0xff' }),
    card(9), card(10, { key: card(9).key }), card(11), card(12, { luid: card(11).luid }));
  await assert.rejects(pool.enable(extra.key), /not available/);
  assert.deepEqual(await pool.list(), [{ key: extra.key, name: extra.name }, { key: other.key, name: other.name }]);
  for (const key of [main.key, card(9).key, card(11).key, '..']) await assert.rejects(pool.enable(key), /not available/);
  await assert.rejects(pool.run(extra.key, {}), /not enabled/);
  assert.equal(children.length, 0);
});

test('GPU pool: a missing, ambiguous or changing primary is never guessed', async (t) => {
  const f = fixture(t);
  f.gpu.type = 'Tab';
  await assert.rejects(f.pool.list(), /primary/);
  f.gpu.type = 'GPU';
  f.luid = '0,999';
  await assert.rejects(f.pool.list(), /primary/);
  f.luid = main.luid;
  f.cards.push(card(4, { luid: main.luid }));
  await assert.rejects(f.pool.list(), /primary/);
  f.cards.pop();
  await f.pool.list();
  f.luid = other.luid;
  await assert.rejects(f.pool.enable(extra.key), /primary/);
  f.luid = main.luid;
  await f.pool.list();
  f.cards[0] = { ...extra, luid: '0,888' };
  await assert.rejects(f.pool.enable(extra.key), /changed/);
  assert.equal(f.children.length, 0);
});

test('GPU pool: loss of primary verification revokes existing opt-ins before more work is sent', async (t) => {
  const f = fixture(t);
  await f.pool.list();
  await f.pool.enable(extra.key);
  f.luid = extra.luid;
  await assert.rejects(f.pool.enable(extra.key), /primary/);
  await assert.rejects(f.pool.run(extra.key, {}), /not enabled/);
  f.luid = main.luid;
  await f.pool.list();
  await f.pool.enable(extra.key);
  f.gpu.creationTime++; // PID reused by a different GPU process
  await assert.rejects(f.pool.run(extra.key, {}), /primary/);
  assert.ok(f.children.every((c) => !c.connected && !c.sent.some((m) => m.type === 'run')));
});

test('GPU pool: only the matching verified helper can run a job; preserve binary results and GPU_STOPPED', async (t) => {
  const f = fixture(t);
  const { pool } = f;
  f.autoReady = false;
  await pool.list();
  const enabling = pool.enable(extra.key);
  const child = await f.first.promise;
  await assert.rejects(pool.run(extra.key, {}), /not enabled/);
  assert.equal(child.file, process.execPath);
  assert.deepEqual(child.args, [path.join(__dirname, '..', 'app', 'main', 'gpu-helper.js'), '--use-adapter-luid=0,2',
    `--user-data-dir=${path.join(userData, 'gpu-helpers', extra.key)}`]);
  assert.deepEqual(child.opts.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
  assert.equal(child.opts.serialization, 'advanced');
  assert.equal(child.opts.windowsHide, true);
  assert.equal(child.opts.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(child.sent, [{ type: 'init', adapter: extra }]);
  child.emit('message', { type: 'ready', key: extra.key });
  assert.deepEqual(await enabling, { key: extra.key, name: extra.name });

  const job = { type: 'custom', buffers: [{ data: Uint8Array.of(1, 2, 3, 4) }] };
  const packet = Uint8Array.of(99, 4, 3, 2, 1, 98);
  const result = { gpuSeconds: 0.1, outputs: [packet.subarray(1, 5)] };
  const first = pool.run(extra.key, job);
  const second = assert.rejects(pool.run(extra.key, job), { message: GPU_STOPPED });
  const [, a, b] = child.sent;
  assert.deepEqual(a, { type: 'run', id: a.id, job });
  assert.notEqual(a.id, b.id);
  child.emit('message', { type: 'error', id: b.id, error: GPU_STOPPED });
  child.emit('message', { type: 'result', id: b.id, result: 'late' });
  child.emit('message', { type: 'result', id: a.id, result });
  await second;
  const received = await first;
  assert.deepEqual(received, { gpuSeconds: 0.1, outputs: [Uint8Array.of(4, 3, 2, 1)] });
  assert.equal(received.outputs[0].byteOffset, 0);
  assert.equal(received.outputs[0].buffer.byteLength, 4);
  assert.equal(child.sent.length, 3);
});

test('GPU pool: no more than seven distinct helpers, including simultaneous opt-ins', async (t) => {
  const f = fixture(t);
  f.cards = Array.from({ length: 10 }, (_, i) => card(i + 1));
  const choices = await f.pool.list();
  assert.equal(choices.length, 7);
  await Promise.all([...choices, choices[0]].map(({ key }) => f.pool.enable(key)));
  assert.equal(f.children.length, 7);
  assert.equal(new Set(f.children.map((c) => c.args[2])).size, 7);
  await assert.rejects(f.pool.enable(card(10).key));
  await f.pool.close();
  assert.ok(f.children.every((c) => c.sent.at(-1).type === 'close' && !c.connected && !c.kills.length));
});

test('GPU pool: refuse a stale or failed pin, including a primary change during startup', async (t) => {
  for (const failure of ['wrong key', 'changed primary', 'error']) {
    const f = fixture(t);
    f.autoReady = false;
    await f.pool.list();
    const rejected = assert.rejects(f.pool.enable(extra.key), /changed|pin failed/);
    const c = await f.first.promise;
    if (failure === 'changed primary') f.luid = extra.luid;
    c.emit('message', failure === 'error' ? { type: 'error', error: 'pin failed' }
      : { type: 'ready', key: failure === 'wrong key' ? other.key : extra.key });
    await rejected;
    await assert.rejects(f.pool.run(extra.key, {}), /not enabled/);
    assert.equal(c.connected, false);
  }
});

test('GPU pool: crash rejects all outstanding jobs once, without retrying, replacing or affecting another card', async (t) => {
  const { pool, children } = fixture(t);
  await pool.list();
  await pool.enable(extra.key);
  await pool.enable(other.key);
  const [a, b] = children;
  const jobs = [1, 2].map(() => assert.rejects(pool.run(extra.key, {}), /stopped/));
  const separate = pool.run(other.key, {});
  a.emit('exit', 1);
  await Promise.all(jobs);
  await assert.rejects(pool.run(extra.key, {}), /not enabled/);
  assert.equal(children.length, 2);
  assert.equal(a.sent.filter((m) => m.type === 'run').length, 2);
  b.emit('message', { type: 'result', id: b.sent.at(-1).id, result: { text: 'other' } });
  assert.deepEqual(await separate, { text: 'other' });
  await pool.enable(extra.key);
  a.emit('close'); // an old close must never remove the new slot
  const running = assert.rejects(pool.run(extra.key, {}), /closed/);
  await pool.close();
  await running;
  await assert.rejects(pool.enable(extra.key), /closed/);
  assert.equal(a.kills.length, 0);
});

test('GPU pool: disable cancels an in-flight probe, and close cancels startup before late readiness', async (t) => {
  const f = fixture(t);
  f.autoReady = false;
  await f.pool.list();
  const cancelled = assert.rejects(f.pool.enable(extra.key), /disabled/);
  await f.pool.disable(extra.key);
  await cancelled;
  assert.equal(f.children.length, 0);
  const closed = assert.rejects(f.pool.enable(extra.key), /closed/);
  const c = await f.first.promise;
  await f.pool.close();
  c.emit('message', { type: 'ready', key: extra.key });
  await closed;
  await assert.rejects(f.pool.run(extra.key, {}), /closed/);
});

test('GPU pool: a failed IPC write or disconnect cannot leave a paid job pending or cause a replay', async (t) => {
  for (const event of ['disconnect', 'callback', 'throw']) {
    const { pool, children } = fixture(t);
    await pool.list();
    await pool.enable(extra.key);
    const c = children[0], send = c.send;
    c.send = (msg, callback) => {
      if (msg.type !== 'run') return send(msg, callback);
      c.sent.push(msg);
      if (event === 'disconnect') c.disconnect();
      else if (event === 'callback') queueMicrotask(() => callback(new Error('pipe closed')));
      else throw new Error('pipe closed');
    };
    await assert.rejects(pool.run(extra.key, {}), /stopped/);
    await assert.rejects(pool.run(extra.key, {}), /not enabled/);
    assert.equal(children.length, 1);
    assert.equal(c.sent.filter((m) => m.type === 'run').length, 1);
  }
});

test('GPU pool: bound startup, paid work and teardown; never reuse an unconfirmed process or profile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const slow = fixture(t, { listAdapters: () => pending.promise, probeTimeoutMs: 25 });
  const timedOut = assert.rejects(slow.pool.list(), /timed out/);
  t.mock.timers.tick(25);
  await timedOut;
  pending.resolve(slow.cards);
  await assert.rejects(slow.pool.enable(extra.key), /not available/);

  const f = fixture(t, { startTimeoutMs: 50, jobTimeoutMs: 100, stopTimeoutMs: 10 });
  f.autoReady = false;
  await f.pool.list();
  const late = assert.rejects(f.pool.enable(extra.key), /too long/);
  const old = await f.first.promise;
  t.mock.timers.tick(50);
  await late;
  old.emit('message', { type: 'ready', key: extra.key });
  f.autoReady = true;
  f.autoExit = false;
  await f.pool.enable(extra.key);
  const c = f.children[1];
  const job = assert.rejects(f.pool.run(extra.key, {}), /too long/);
  t.mock.timers.tick(100);
  await job;
  const stopping = f.pool.disable(extra.key);
  t.mock.timers.tick(10);
  await stopping;
  assert.equal(old.kills.length, 0);
  assert.deepEqual(c.kills, ['SIGKILL']);
  await assert.rejects(f.pool.enable(extra.key), /stopped/);
  assert.equal(f.children.length, 2);
});
