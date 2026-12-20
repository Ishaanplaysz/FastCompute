'use strict';
// gpu.fastcompute.internal (engine/vm/gpu-api.js) through the real filtering proxy (engine/vm/netproxy.js), with a fake
// graphics card: info, the demos, the Python helper, your own programs, and plain errors. The address is answered on
// this PC even when the computer's internet is off, and never sent to the internet. Jobs that cost credits only run for
// programs (never for a web page in the computer), one at a time, within the hour's GPU time, on the computer's own card.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { NetProxy } = require('../engine/vm/netproxy');
const { createGpuApi, GPU_HOST } = require('../engine/vm/gpu-api');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
// What a job that costs credits needs (curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json').
const PAID = 'X-FastCompute-GPU: 1\r\nContent-Type: application/json\r\n';

// One raw HTTP request through the proxy (like curl with http_proxy set). Resolves { status, headers, body }.
// connected(localPort, socket) runs before the request is sent (this PC's end, as in the renter's vmPorts).
function request(port, head, body = null, connected = () => {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      connected(sock.localPort, sock);
      sock.write(head);
      if (body) sock.write(body);
    });
    const parts = [];
    sock.on('data', (d) => parts.push(d));
    sock.on('error', reject);
    sock.on('close', () => {
      const all = Buffer.concat(parts);
      const end = all.indexOf('\r\n\r\n');
      const lines = all.subarray(0, end).toString('latin1').split('\r\n');
      const headers = {};
      for (const l of lines.slice(1)) headers[l.split(':')[0].toLowerCase()] = l.slice(l.indexOf(':') + 1).trim();
      resolve({ status: Number(lines[0].split(' ')[1]), headers, body: all.subarray(end + 4) });
    });
  });
}

const get = (port, at, connected) => request(port, `GET http://${GPU_HOST}${at} HTTP/1.1\r\nHost: ${GPU_HOST}\r\nUser-Agent: curl/8\r\n\r\n`, null, connected);
// A demo like curl -X POST: with the two headers (or `headers`) and `extra` header lines.
const demo = (port, at, extra = '', headers = PAID) => request(port, `POST http://${GPU_HOST}${at} HTTP/1.1\r\nHost: ${GPU_HOST}\r\n`
  + `User-Agent: curl/8\r\n${headers}${extra}\r\n`);
const post = (port, value, at = '/run', connected) => {
  const body = Buffer.from(JSON.stringify(value));
  return request(port, `POST http://${GPU_HOST}${at} HTTP/1.1\r\nHost: ${GPU_HOST}\r\n${PAID}`
    + `Content-Length: ${body.length}\r\n\r\n`, body, connected);
};

function pauseJob(t) {
  let started;
  let release;
  const begun = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  return { begun, release, hold: () => { started(); return gate; } };
}

async function world(t, { find = () => ({ id: 'gpu-1' }), internet = true, multiGpu, budget, now, jobSeconds = 0.1, onJob } = {}) {
  const calls = [];
  const api = createGpuApi({
    find,
    multiGpu,
    budget,
    now,
    describe: () => ({ name: 'Test GPU (Host #A7F3)', price: 0.5 }),
    runDemo: async (rental, which) => {
      calls.push({ rental, demo: which });
      return which === 'fractal'
        ? { image: `data:image/png;base64,${PNG.toString('base64')}`, text: 'Drew it', gpuSeconds: 0.5, credits: 0.01 }
        : { text: 'Your GPU did 1,234 billion math steps per second', gpuSeconds: 1.25, credits: 0.02 };
    },
    runJob: async (rental, job) => {
      calls.push({ rental, job });
      if (onJob) await onJob(rental, job);
      if (job.code === 'busy') throw Object.assign(new Error('This GPU is busy. Try again in a moment.'), { retry: true });
      if (job.code === 'bad') throw new Error('Your GPU program has a mistake on line 3: unknown type');
      // the fake card adds 1 to every byte of every buffer that is read back
      const outputs = job.buffers.filter((b) => b.read !== false)
        .map((b) => Buffer.from((b.data || Buffer.alloc(b.size)).map((x) => (x + 1) & 255)));
      return { outputs, text: 'Ran your program 1 time in 0.10 seconds', gpuSeconds: jobSeconds, credits: 0.001 };
    },
  });
  const proxy = new NetProxy({ allow: () => internet, local: { [GPU_HOST]: api } });
  const port = await proxy.listen();
  t.after(() => proxy.close());
  return { port, calls };
}

test('gpu.fastcompute.internal: info, both demos and the Python helper, answered on this PC (also with the internet off)', async (t) => {
  const w = await world(t, { internet: false });
  const info = await get(w.port, '/');
  assert.equal(info.status, 200);
  const text = info.body.toString();
  assert.match(text, /Your graphics card: Test GPU \(Host #A7F3\)/);
  assert.match(text, /0\.5 credits per GPU minute/);
  assert.ok(text.includes("\n  curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/speedtest\n"), text);
  assert.ok(text.includes("\n  curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/fractal -o fractal.png\n"), text);
  assert.match(text, /curl -O gpu\.fastcompute\.internal\/fcgpu\.py/);
  assert.match(text, /Games and normal apps can't use/);

  const speed = await demo(w.port, '/speedtest');
  assert.equal(speed.status, 200);
  assert.match(speed.body.toString(), /^Your GPU did 1,234 billion math steps per second\n\(1\.25 GPU-seconds, 0\.02 credits\)\n$/);
  const pic = await demo(w.port, '/fractal');
  assert.equal(pic.headers['content-type'], 'image/png');
  assert.deepEqual(pic.body, PNG);
  assert.deepEqual(w.calls.map((c) => c.demo), ['speedtest', 'fractal']);

  const helper = await get(w.port, '/fcgpu.py');
  assert.equal(helper.status, 200);
  assert.match(helper.body.toString(), /^#!\/usr\/bin\/env python3\n/);
  assert.ok(!helper.body.includes('\r\n'), 'Linux line endings');
  assert.equal(Number(helper.headers['content-length']), helper.body.length);

  assert.equal((await get(w.port, '/nothing-here')).status, 404);
  const tls = await request(w.port, `CONNECT ${GPU_HOST}:443 HTTP/1.1\r\nHost: ${GPU_HOST}:443\r\n\r\n`);
  assert.equal(tls.status, 400, 'https is refused, not sent to the internet');
  const other = await request(w.port, 'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n');
  assert.equal(other.status, 403, 'other addresses still need the internet to be on');
});

test('gpu.fastcompute.internal: your own program goes to the card with its buffers, and the answer comes back', async (t) => {
  const w = await world(t);
  const data = Buffer.from([1, 2, 3, 250]);
  const r = await post(w.port, {
    code: '@compute @workgroup_size(1) fn main() {}', workgroups: [4, 1], passes: 2,
    buffers: [{ data: data.toString('base64') }, { size: 8 }, { size: 4, read: false }],
  });
  assert.equal(r.status, 200, r.body.toString());
  const answer = JSON.parse(r.body);
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.outputs.map((b) => [...Buffer.from(b, 'base64')]), [[2, 3, 4, 251], [1, 1, 1, 1, 1, 1, 1, 1]]);
  assert.deepEqual([answer.gpu_seconds, answer.credits], [0.1, 0.001]);
  const { job } = w.calls[0];
  assert.deepEqual(job.workgroups, [4, 1]);
  assert.equal(job.passes, 2);
  assert.ok(Buffer.isBuffer(job.buffers[0].data) && job.buffers[0].data.equals(data));
  assert.deepEqual([job.buffers[1].size, job.buffers[2].read], [8, false]);

  // A big job arrives in many pieces.
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  const r2 = await post(w.port, { code: 'x', workgroups: 1, buffers: [{ data: big.toString('base64') }] });
  assert.equal(r2.status, 200);
  assert.ok(Buffer.from(JSON.parse(r2.body).outputs[0], 'base64').equals(Buffer.alloc(big.length, 8)));
});

test('gpu.fastcompute.internal: plain errors (no graphics card, busy, a mistake in the program, bad requests)', async (t) => {
  const none = await world(t, { find: () => null });
  assert.equal((await get(none.port, '/devices')).status, 404, '2.1 only supports the single-card API');
  const info = await get(none.port, '/');
  assert.equal(info.status, 404);
  assert.match(info.body.toString(), /This computer has no graphics card to use/);
  const noCard = await demo(none.port, '/speedtest');
  assert.equal(noCard.status, 404);
  assert.match(noCard.body.toString(), /can only use a graphics card that was built into it/);
  assert.equal(none.calls.length, 0);

  const w = await world(t);
  const busy = await post(w.port, { code: 'busy', workgroups: 1, buffers: [{ size: 4 }] });
  assert.equal(busy.status, 503);
  assert.deepEqual(JSON.parse(busy.body), { ok: false, error: 'This GPU is busy. Try again in a moment.', retry: true });
  const bad = await post(w.port, { code: 'bad', workgroups: 1, buffers: [{ size: 4 }] });
  assert.equal(bad.status, 502);
  assert.match(JSON.parse(bad.body).error, /mistake on line 3/);
  for (const job of [{}, { code: 'x', workgroups: 1 }, { code: 'x', workgroups: 1, buffers: [{}] }, { code: 'x', workgroups: 1, buffers: [{ data: 5 }] }]) {
    const r = await post(w.port, job);
    assert.equal(r.status, 400, JSON.stringify(job));
    assert.equal(JSON.parse(r.body).ok, false);
  }
  const notJson = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\n${PAID}Content-Length: 5\r\n\r\nhello`);
  assert.equal(notJson.status, 400);
  const chunked = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\n${PAID}Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n`);
  assert.equal(chunked.status, 411);
  const huge = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\n${PAID}Content-Length: ${60 * 1024 * 1024}\r\n\r\n`);
  assert.equal(huge.status, 413);
  assert.equal(w.calls.length, 2, 'only the two good-looking jobs reached the card');
});

test('gpu.fastcompute.internal: a web page in the computer can\'t start jobs that cost credits, programs can', async (t) => {
  const w = await world(t);
  // <img src=".../fractal">, a link or the address bar: a GET, answered with what to type instead
  for (const at of ['/speedtest', '/fractal', '/run']) {
    const r = await get(w.port, at);
    assert.equal(r.status, 405, at);
    assert.match(r.body.toString(), /costs credits, so it needs a POST with the headers X-FastCompute-GPU: 1 and Content-Type: application\/json/);
  }
  assert.ok((await get(w.port, '/fractal')).body.toString()
    .includes("\n  curl -X POST -H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json' gpu.fastcompute.internal/fractal -o fractal.png\n"));

  const job = Buffer.from(JSON.stringify({ code: 'x', workgroups: 1, buffers: [{ size: 4 }] }));
  const run = (lines) => request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: ${GPU_HOST}\r\n${lines}Content-Length: ${job.length}\r\n\r\n`, job);
  // fetch(..., { method: 'POST', mode: 'no-cors', body }) or a <form>: text/plain, no FastCompute header, an Origin
  assert.equal((await run('Content-Type: text/plain;charset=UTF-8\r\nOrigin: http://example.com\r\n')).status, 403);
  // a page's request even with both headers: browsers send Origin on every POST; Sec-Fetch values of page loads/no-cors
  for (const extra of ['Origin: http://example.com', 'Origin: null', 'Sec-Fetch-Mode: no-cors', 'Sec-Fetch-Mode: navigate', 'Sec-Fetch-Site: cross-site']) {
    const r = await run(`${PAID}${extra}\r\n`);
    assert.equal(r.status, 403, extra);
    assert.match(JSON.parse(r.body).error, /Web pages can't use the graphics card/);
    assert.equal((await demo(w.port, '/speedtest', `${extra}\r\n`)).status, 403, extra);
  }
  // before a page could send the header, its browser asks with OPTIONS (CORS): no CORS answer, so it never sends it
  const preflight = await request(w.port, `OPTIONS http://${GPU_HOST}/run HTTP/1.1\r\nHost: ${GPU_HOST}\r\nOrigin: http://example.com\r\n`
    + 'Access-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: content-type,x-fastcompute-gpu\r\n\r\n');
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  // a header missing: an fcgpu.py from before V0.0.2.1 (JSON without X-FastCompute-GPU) is told to get the new one
  const old = await run('Content-Type: application/json\r\nUser-Agent: Python-urllib/3.12\r\n');
  assert.equal(old.status, 403);
  assert.match(JSON.parse(old.body).error, /Get the newest one: curl -O gpu\.fastcompute\.internal\/fcgpu\.py/);
  assert.equal((await run('X-FastCompute-GPU: 1\r\nContent-Type: text/plain\r\n')).status, 415);
  assert.equal((await demo(w.port, '/speedtest', '', 'X-FastCompute-GPU: 1\r\n')).status, 415);
  assert.equal(w.calls.length, 0, 'none of them reached the graphics card');

  // a program: Node's fetch sends Sec-Fetch-Mode: cors (and no Origin)
  assert.equal((await run(`${PAID}Sec-Fetch-Mode: cors\r\n`)).status, 200);
  assert.equal(w.calls.length, 1);
});

test('gpu.fastcompute.internal: one paid job at a time, and at most the hour\'s GPU time per computer', async (t) => {
  const slow = pauseJob(t);
  let clock = Date.UTC(2026, 11, 16, 12, 0, 30);
  let gpu = { id: 'gpu-A' };
  const computers = { 'gpu-A': 'computer-A', 'gpu-B': 'computer-B' };
  const w = await world(t, {
    find: () => gpu, now: () => clock, jobSeconds: 1500, budget: (r) => ({ key: computers[r.id], seconds: 3600 }),
    onJob: (_, job) => job.code === 'slow' && slow.hold(),
  });
  const job = (code = 'x') => post(w.port, { code, workgroups: 1, buffers: [{ size: 4 }] });

  // a second job while the first one runs is refused (as the graphics card's PC does); the first one still finishes
  const first = job('slow');
  await slow.begun;
  const second = await job();
  assert.equal(second.status, 503);
  assert.deepEqual(JSON.parse(second.body), { ok: false, error: 'Your last GPU job is still running. Try again when it is done.', retry: true });
  slow.release();
  assert.equal((await first).status, 200);

  // 1500 GPU-seconds a job: 3 jobs start within the hour's 3600, then nothing until the first one is an hour old
  clock += 20 * 60000;
  assert.equal((await job()).status, 200);
  clock += 20 * 60000;
  assert.equal((await job()).status, 200);
  clock += 5 * 60000;
  const full = await job();
  assert.equal(full.status, 429);
  assert.equal(JSON.parse(full.body).error, 'This computer has used its 60 GPU-minutes for this hour (a graphics card can work '
    + 'at most 60 minutes an hour). Try again in 15 minutes.');
  const pic = await demo(w.port, '/fractal');
  assert.equal(pic.status, 429, 'the demos count too');
  assert.match(pic.body.toString(), /^This computer has used its 60 GPU-minutes/);
  gpu = { id: 'gpu-B' };
  assert.equal((await job()).status, 200, 'another computer has its own hour');
  gpu = { id: 'gpu-A' };
  clock += 15 * 60000;
  assert.equal((await job()).status, 200, 'an hour after the first job, its GPU time counts no more');
  assert.equal(w.calls.length, 5, 'the refused ones never reached the graphics card');
});

function findPython() {
  for (const exe of ['python3', 'python']) {
    const r = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return exe;
  }
  return null;
}
const PYTHON = findPython();

async function python(port, lines) {
  const script = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'engine', 'vm'))})`,
    'import fcgpu',
    ...lines,
  ].join('\n');
  // through the proxy, as inside the computer (-B: no __pycache__ next to fcgpu.py)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all|no)_proxy$/i.test(k)));
  env.http_proxy = `http://127.0.0.1:${port}`;
  const out = await new Promise((resolve, reject) => {
    execFile(PYTHON, ['-B', '-c', script], { env, timeout: 60000, windowsHide: true },
      (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)));
  });
  return out.trim().split(/\r?\n/);
}

test('fcgpu.py, the helper inside the computer, sends what jobs that cost credits need', { skip: !PYTHON && 'no Python 3 here' }, async (t) => {
  const w = await world(t);
  const out = await python(w.port, [
    'print(fcgpu.info().splitlines()[0])',
    'print(fcgpu.speedtest().splitlines()[0])',
    'print(list(fcgpu.run("x", 1, [bytes([1, 2, 250]), 2])[0]))',
  ]);
  assert.deepEqual(out, ['Your graphics card: Test GPU (Host #A7F3)', 'Your GPU did 1,234 billion math steps per second', '[2, 3, 251]']);
  assert.deepEqual(w.calls.map((c) => c.demo || 'job'), ['speedtest', 'job']);
});

async function renter(t, config = {}, mode = 'local', url = 'ws://127.0.0.1:8787') {
  const { RenterRole } = require('../engine/roles/renter');
  const computerOf = { 'pc-A': 'A', 'pc-B': 'B', 'ram-B': 'B', 'gpu-B': 'B', 'gpu-B2': 'B', 'pc-C': 'C', 'gpu-C': 'C' };
  const reported = [];
  const role = new RenterRole({
    config,
    log() {},
    cart: { computerOf: (id) => computerOf[id] ?? null },
    hub: { mode, url, rpc: async (name, args) => { reported.push([name, args.p_rental, args.p_gpu_s]); return { ok: true }; } },
  });
  const card = (id, state = 'active') => ({
    rental_id: id, epoch: 1, kind: 'gpu', state, gpu_name: 'Arc',
    host: { alias: 'A7F3', online: true, address: { tcp: 1234 }, pubkey: 'test-host' },
    prices: { gpu_min: id === 'gpu-B2' ? 1_500_000 : 500_000 },
  });
  role.renting = [card('gpu-alone'), card('gpu-B'), card('gpu-C', 'requested')];
  const ran = [];
  role.gpuClient = {
    run: async (r, which) => { ran.push(r.rental_id); return { text: `ran ${which}`, gpuSeconds: 2 }; },
    runJob: async (r) => { ran.push(r.rental_id); return { outputs: [], text: 'ran program', gpuSeconds: 12.3456 }; },
  };
  const proxy = new NetProxy({ local: { [GPU_HOST]: (client, req) => role.gpuApiHandler()(client, req) } });
  const port = await proxy.listen();
  t.after(() => proxy.close());
  const connect = (pc) => (localPort) => { if (pc) role.vmPorts.set(localPort, pc); };
  return { port, role, card, connect, reported, ran };
}

test('renter: a computer only uses the graphics card built into it, and one GPU-hour an hour per card', async (t) => {
  const { role, port, card, connect, reported, ran } = await renter(t);
  const from = (pc, head) => request(port, head, null, connect(pc));
  const speed = `POST http://${GPU_HOST}/speedtest HTTP/1.1\r\nHost: ${GPU_HOST}\r\n${PAID}\r\n`;

  // computer B, here from its RAM part: its own card, and the renter's app confirms the GPU time to the hub
  const b = await from('ram-B', speed);
  assert.equal(b.status, 200, b.body.toString());
  assert.deepEqual(ran, ['gpu-B']);
  assert.deepEqual(reported, [['report_gpu_use', 'gpu-B', 2]]);
  // computer A has no card of its own: not the one rented on its own, nor B's; nor a connection from no computer of mine
  for (const pc of ['pc-A', null]) {
    assert.equal((await from(pc, speed)).status, 404, String(pc));
    assert.match((await from(pc, `GET http://${GPU_HOST}/ HTTP/1.1\r\nHost: ${GPU_HOST}\r\n\r\n`)).body.toString(), /no graphics card to use/);
  }
  assert.equal(ran.length, 1);
  // the hour's GPU time: one hour for each card built into the computer (not a 'requested' or ended one)
  assert.deepEqual(role.gpuBudget(role.renting[1]), { key: 'B', seconds: 3600 });
  role.renting.push(card('gpu-B2'));
  assert.deepEqual(role.gpuBudget(role.renting[1]), { key: 'B', seconds: 7200 });
  role.renting[3].state = 'ended';
  assert.deepEqual(role.gpuBudget(role.renting[1]), { key: 'B', seconds: 3600 });
});

