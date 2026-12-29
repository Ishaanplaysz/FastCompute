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
const { sampleScene } = require('../engine/gpu/blender');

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

async function world(t, { find = () => [{ id: 'gpu-1' }], internet = true, multiGpu, budget, now, jobSeconds = 0.1, onJob } = {}) {
  const calls = [];
  const api = createGpuApi({
    find,
    multiGpu,
    budget,
    now,
    describe: (r) => ({ name: 'Test GPU (Host #A7F3)', price: r.price ?? 0.5 }),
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
  assert.match(speed.body.toString(), /^Your GPU did 1,234 billion math steps per second\n\(1\.25 GPU-seconds, estimated 0\.02 credits\)\n$/);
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
  const none = await world(t, { find: () => [] });
  assert.deepEqual(JSON.parse((await get(none.port, '/devices')).body), []);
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
    find: () => [gpu], now: () => clock, jobSeconds: 1500, budget: (r) => ({ key: computers[r.id], seconds: 3600 }),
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

const program = { code: 'x', workgroups: 1, buffers: [{ size: 4 }] };
const devices = async (port, connected) => JSON.parse((await get(port, '/devices', connected)).body);

async function pauseUpload(port, at, reserved, value = program) {
  const body = Buffer.from(JSON.stringify(value));
  let upload;
  const response = request(port, `POST http://${GPU_HOST}${at} HTTP/1.1\r\nHost: ${GPU_HOST}\r\n${PAID}`
    + `Content-Length: ${body.length}\r\n\r\n`, body.subarray(0, 1), (_, socket) => { upload = socket; });
  assert.equal(await Promise.race([reserved, response]), undefined, 'upload must reserve the card before it ends');
  return { response, finish: () => upload.write(body.subarray(1)), interrupt: () => upload.end() };
}

test('multi-GPU: different cards can run together, but the default and explicit first card share a slot', async (t) => {
  const slow = pauseJob(t);
  const w = await world(t, {
    multiGpu: true, find: () => [{ id: 'a' }, { id: 'b' }], budget: () => ({ key: 'pc', seconds: 7200 }),
    onJob: (_, job) => job.code === 'slow' && slow.hold(),
  });
  const [a, b] = await devices(w.port);
  const first = post(w.port, { ...program, code: 'slow' });
  await slow.begun;
  assert.equal((await demo(w.port, `/devices/${a.id}/speedtest`)).status, 503);
  assert.equal((await post(w.port, program, `/devices/${b.id}/run`)).status, 200);
  slow.release();
  assert.equal((await first).status, 200);
  assert.equal((await demo(w.port, `/devices/${b.id}/fractal`, 'Origin: null\r\n')).status, 403);
  assert.deepEqual((await demo(w.port, `/devices/${b.id}/fractal`)).body, PNG);
  assert.equal((await post(w.port, { ...program, device: b.id })).status, 400);
  assert.equal((await demo(w.port, `/speedtest?device=${b.id}`)).status, 400);
  assert.deepEqual(w.calls.map((c) => c.rental.id), ['a', 'b', 'b']);
});

test('multi-GPU: reserve shared time for unfinished jobs, release unused time and failed jobs', async (t) => {
  const slow = pauseJob(t);
  const w = await world(t, {
    multiGpu: true, find: () => [{ id: 'a' }, { id: 'b' }], budget: () => ({ key: 'pc', seconds: 600 }),
    onJob: (_, job) => job.code === 'slow' && slow.hold(),
  });
  const [, b] = await devices(w.port);
  const next = (code) => post(w.port, { ...program, code }, `/devices/${b.id}/run`);
  assert.equal((await demo(w.port, '/speedtest')).status, 200); // less than two maximum jobs left
  const first = post(w.port, { ...program, code: 'slow' });
  await slow.begun;
  const held = await next('x');
  assert.equal(held.status, 429);
  assert.equal(JSON.parse(held.body).retry, true);
  assert.equal(w.calls.length, 2);
  slow.release();
  assert.equal((await first).status, 200);
  assert.equal((await next('bad')).status, 502);
  assert.equal((await next('x')).status, 200);
});

test('multi-GPU: an interrupted upload releases both its card and the shared time without starting a job', async (t) => {
  const reserved = Promise.withResolvers();
  const w = await world(t, {
    multiGpu: true, find: () => [{ id: 'a' }, { id: 'b' }],
    budget: () => { reserved.resolve(); return { key: 'pc', seconds: 300 }; },
  });
  const [a, b] = await devices(w.port);
  const upload = await pauseUpload(w.port, `/devices/${a.id}/run`, reserved.promise);
  assert.equal((await post(w.port, program)).status, 503);
  assert.equal((await post(w.port, program, `/devices/${b.id}/run`)).status, 429);
  upload.interrupt();
  const aborted = await upload.response;
  assert.equal(aborted.status, 400);
  assert.match(JSON.parse(aborted.body).error, /did not arrive in full/);
  assert.equal(w.calls.length, 0);
  assert.equal((await post(w.port, program)).status, 200);
  assert.deepEqual(w.calls.map((c) => c.rental.id), ['a']);
});

test('multi-GPU: switching off during a job keeps its slot and refuses an unfinished upload to the second card', async (t) => {
  let enabled = true;
  const cards = [{ id: 'a' }, { id: 'b' }];
  const slow = pauseJob(t);
  const reserved = Promise.withResolvers();
  const w = await world(t, {
    multiGpu: () => enabled, find: () => cards,
    budget: (r) => {
      if (r.id === 'b') reserved.resolve();
      return { key: 'pc', seconds: 7200 };
    },
    onJob: (_, job) => job.code === 'slow' && slow.hold(),
  });
  const [a, b] = await devices(w.port);
  const first = post(w.port, { ...program, code: 'slow' });
  await slow.begun;
  const upload = await pauseUpload(w.port, `/devices/${b.id}/run`, reserved.promise);
  enabled = false;
  assert.deepEqual(await devices(w.port), [a]);
  upload.finish();
  assert.equal((await upload.response).status, 404);
  assert.equal((await post(w.port, program)).status, 503);
  cards.reverse();
  assert.equal((await post(w.port, program)).status, 503, 'single mode also holds the computer if the default changes');
  cards.reverse();
  slow.release();
  assert.equal((await first).status, 200);
  assert.equal((await post(w.port, program)).status, 200);
  enabled = true;
  assert.equal((await post(w.port, program, `/devices/${b.id}/run`)).status, 200);
  assert.deepEqual(w.calls.map((c) => c.rental.id), ['a', 'a', 'b']);
});

test('multi-GPU: /run rechecks the default and quoted prices on the live card after upload', async (t) => {
  const cards = [{ id: 'a', price: 0 }, { id: 'b', price: 1 }];
  let reserved = Promise.withResolvers();
  const w = await world(t, {
    multiGpu: true, find: () => cards,
    budget: () => { reserved.resolve(); return { key: 'pc', seconds: 7200 }; },
  });
  const [a, b] = await devices(w.port);
  const original = await pauseUpload(w.port, '/run', reserved.promise);
  cards.reverse();
  original.finish();
  assert.equal((await original.response).status, 404, 'the old default is still present but no longer first');

  for (const [at, price, index] of [['/run', b.price, 0], [`/devices/${a.id}/run`, a.price, 1]]) {
    reserved = Promise.withResolvers();
    const upload = await pauseUpload(w.port, at, reserved.promise, { ...program, price });
    cards[index] = { ...cards[index], price: price + 1 };
    upload.finish();
    const stale = await upload.response;
    assert.equal(stale.status, 400);
    assert.match(JSON.parse(stale.body).error, /price changed/);
    assert.equal((await post(w.port, { ...program, price: cards[index].price }, at)).status, 200);
  }
  assert.equal((await post(w.port, { ...program, price: null })).status, 400);
  assert.equal((await post(w.port, program)).status, 200, 'older clients can omit the quote');
  assert.deepEqual(w.calls.map((c) => c.rental.id), ['b', 'a', 'b']);
});

test('multi-GPU: a card cannot borrow another card\'s hour; removing it does not reset the computer\'s hour', async (t) => {
  let clock = 0;
  const cards = [{ id: 'a' }, { id: 'b' }];
  const w = await world(t, {
    multiGpu: true, find: () => cards, now: () => clock, jobSeconds: 300,
    budget: () => ({ key: 'pc', seconds: 3600 * cards.length }),
  });
  const [, b] = await devices(w.port);
  for (let i = 0; i < 12; i++) assert.equal((await post(w.port, program)).status, 200);
  const full = await demo(w.port, '/speedtest');
  assert.equal(full.status, 429);
  assert.match(full.body.toString(), /This graphics card/);
  assert.equal((await demo(w.port, `/devices/${b.id}/speedtest`)).status, 200);
  cards.shift();
  assert.equal((await demo(w.port, '/fractal')).status, 429);
  clock += 60 * 60000;
  assert.equal((await demo(w.port, '/fractal')).status, 200);
  assert.equal(w.calls.length, 14);
});

test('multi-GPU: a rental ending during upload never sends the program to the new default card', async (t) => {
  let uploading = false;
  let cards = [{ id: 'a' }, { id: 'b' }];
  const w = await world(t, { multiGpu: true, find: () => {
    const current = cards;
    if (uploading) cards = current.filter((r) => r.id !== 'a');
    return current;
  } });
  const [a] = await devices(w.port);
  uploading = true;
  assert.equal((await post(w.port, program)).status, 404);
  assert.equal((await post(w.port, program, `/devices/${a.id}/run`)).status, 404);
  assert.equal(w.calls.length, 0);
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

test('fcgpu.py: choose a card by ID, give the next job to the free card and return results in input order', { skip: !PYTHON && 'no Python 3 here' }, async (t) => {
  const slow = pauseJob(t);
  const w = await world(t, {
    multiGpu: true, find: () => [{ id: 'a' }, { id: 'b' }], budget: () => ({ key: 'pc', seconds: 7200 }),
    onJob: (_, job) => {
      if (job.code !== 'batch') return;
      if (job.workgroups[0] === 1) return slow.hold();
      if (job.workgroups[0] === 3) slow.release();
    },
  });
  const [a, b] = await devices(w.port);
  const out = await python(w.port, [
    'assert fcgpu.main(["devices"]) == 0',
    'a, b = fcgpu.devices()',
    'assert fcgpu.main(["speedtest", "--device", b.id]) == 0',
    'assert fcgpu.run("solo", 1, [4], device=b) == [b"\\x01"*4]',
    'last = fcgpu.run.last',
    'jobs = (dict(workgroups=i, buffers=[bytes([i])*4]) for i in (1, 2, 3))',
    'print([o[0][0] for o in fcgpu.map("batch", jobs, cards=[a, b.id])])',
    'assert fcgpu.run.last is last',
    'for selection in ([a, a], [], ["not-an-id"], ["g" + "0"*24]):',
    '    try: fcgpu.map("x", [dict(workgroups=1, buffers=[4])], cards=selection)',
    '    except fcgpu.GpuError: continue',
    '    raise AssertionError("invalid selection was accepted")',
  ]);
  assert.deepEqual(out.slice(0, 2), [a, b].map((c) => `${c.id}  ${c.name}  ${c.price} credits per GPU minute`));
  assert.equal(out.at(-1), '[2, 3, 4]');
  assert.deepEqual(w.calls.slice(0, 2).map((c) => [c.rental.id, c.demo || c.job.code]), [['b', 'speedtest'], ['b', 'solo']]);
  const batch = w.calls.slice(2).sort((x, y) => x.job.workgroups[0] - y.job.workgroups[0]);
  assert.deepEqual(batch.map((c) => c.rental.id), ['a', 'b', 'b']);
});

test('fcgpu.py: an empty batch needs no card, and a failed job is never retried or followed by more work', { skip: !PYTHON && 'no Python 3 here' }, async (t) => {
  let lookups = 0;
  const none = await world(t, { find: () => { lookups++; return []; } });
  await python(none.port, ['assert fcgpu.map("x", iter(())) == []']);
  assert.equal(lookups, 0);

  const w = await world(t, { multiGpu: true, find: () => [{ id: 'a' }, { id: 'b' }] });
  const out = await python(w.port, [
    'from concurrent import futures',
    'from threading import Event',
    'failed = Event()',
    'class WatchPool(futures.ThreadPoolExecutor):',
    '    def submit(self, *args, **kwargs):',
    '        task = super().submit(*args, **kwargs)',
    '        task.add_done_callback(lambda f: failed.set() if f.exception() else None)',
    '        return task',
    'futures.ThreadPoolExecutor = WatchPool',
    'def jobs():',
    '    yield dict(workgroups=1, buffers=[4])',
    '    assert failed.wait(5)', // the first job failed while preparing the next batch item
    '    yield dict(workgroups=2, buffers=[4])',
    'try: fcgpu.map("busy", jobs())',
    'except fcgpu.GpuError as exc: print(exc)',
    'else: raise AssertionError("failure not reported")',
  ]);
  assert.match(out[0], /GPU is busy/);
  assert.deepEqual(w.calls.map((c) => c.rental.id), ['a']);
});

async function renter(t, config = {}, mode = 'local', url = 'ws://127.0.0.1:8787') {
  const { RenterRole } = require('../engine/roles/renter');
  const { Cart } = require('../engine/cart');
  const cart = new Cart({});
  cart.data = () => ({ computers: {
    A: { rentalIds: ['pc-A'] },
    B: { rentalIds: ['pc-B', 'gpu-B', 'gpu-B2', 'ram-B'] },
    C: { rentalIds: ['pc-C', 'gpu-C'] },
  } });
  const reported = [];
  const role = new RenterRole({
    config, cart,
    log() {},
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
  assert.match(b.body.toString(), /0\.016666 credits/);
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

test('renter: only an opted-in development app with a loopback test hub can use the second card', async (t) => {
  const preview = await renter(t, { multiGpu: true, packaged: false });
  preview.role.renting.push(preview.card('gpu-B2'));
  const [a, b] = await devices(preview.port, preview.connect('pc-B'));
  assert.notEqual(a.id, b.id);
  for (const [config, mode, url] of [
    [{}], [{ multiGpu: 'true' }], [{ multiGpu: true, packaged: true }],
    [{ multiGpu: true }, 'supabase'], [{ multiGpu: true }, 'local', 'ws://other.test:8787'],
  ]) {
    const w = await renter(t, config, mode, url);
    w.role.renting.push(w.card('gpu-B2'));
    const pc = w.connect('pc-B');
    assert.deepEqual(await devices(w.port, pc), [a]);
    assert.equal(w.role.gpuBudget(w.role.renting[1]).seconds, 7200, 'both rentals count toward the computer budget');
    assert.equal((await post(w.port, program, `/devices/${b.id}/run`, pc)).status, 404);
    assert.equal((await post(w.port, program, '/run', pc)).status, 200);
    assert.deepEqual(w.ran, ['gpu-B']);
  }
});

test('renter: an online GPU works before its first report, but an unavailable default never bills a different card', async (t) => {
  for (const multiGpu of [false, true]) {
    const { role, port, card, connect, reported, ran } = await renter(t, { multiGpu, packaged: false });
    const pc = connect('pc-B');
    const first = role.renting[1];
    first.state = 'starting';
    const second = card('gpu-B2');
    role.renting.push(second);
    const [a, b] = await devices(port, pc);
    assert.equal((await post(port, program, '/run', pc)).status, 200);
    const contact = first.host;
    for (const change of [
      { host: { ...contact, online: false } }, { host: { ...contact, address: null } },
      { host: { ...contact, pubkey: null } }, { host: contact, state: 'failover' },
    ]) {
      Object.assign(first, change);
      assert.deepEqual(await devices(port, pc), multiGpu ? [b] : []);
      assert.equal(role.gpuBudget(second).seconds, 3600);
      assert.equal((await get(port, '/', pc)).status, 503);
      assert.equal((await post(port, program, '/run', pc)).status, 503);
      assert.equal((await post(port, program, `/devices/${a.id}/run`, pc)).status, 404);
    }
    if (multiGpu) assert.equal((await post(port, program, `/devices/${b.id}/run`, pc)).status, 200);
    first.state = 'active';
    assert.deepEqual(await devices(port, pc), multiGpu ? [a, b] : [a]);
    assert.deepEqual(ran, multiGpu ? ['gpu-B', 'gpu-B2'] : ['gpu-B']);
    assert.deepEqual(reported.map((r) => r[1]), ran);
  }
});

test('renter: a late answer from a departed GPU and a new job on a chosen second card keep separate bills', { timeout: 20000 }, async (t) => {
  const { role, port, card, connect, reported } = await renter(t, { multiGpu: true, packaged: false });
  const pc = connect('pc-B');
  const first = role.renting[1];
  const second = card('gpu-B2');
  second.host.alias = 'B2C9';
  role.onSync({ renting: [first, second] });
  const [a, b] = await devices(port, pc);
  const late = pauseJob(t);
  const ran = [];
  role.gpuClient.runJob = async (r, job) => {
    ran.push(r.rental_id);
    const out = Buffer.from(job.buffers[0].data);
    out.writeUInt32LE(out.readUInt32LE() + 1);
    if (r === first) await late.hold();
    return { outputs: [out], text: r.rental_id, gpuSeconds: r === first ? 3 : 2 };
  };
  const run = (gpu, n) => post(port, { ...program, price: gpu?.price, buffers: [{ data: Buffer.from([n, 0, 0, 0]).toString('base64') }] },
    gpu ? `/devices/${gpu.id}/run` : '/run', pc);
  const pending = run(a, 10);
  await late.begun;
  role.onSync({ renting: [{ ...first, state: 'ended', end_reason: 'host_left' }, second] });
  assert.deepEqual(await devices(port, pc), [b]);
  assert.equal((await run(a, 12)).status, 404);
  const unselected = await run(null, 14);
  assert.equal(unselected.status, 404);
  assert.match(JSON.parse(unselected.body).error, /original graphics card.*--device ID/i);
  assert.equal(JSON.parse(unselected.body).retry, false);
  role.onSync({ renting: [second] }); // ended rentals eventually drop out of sync
  assert.deepEqual(await devices(port, pc), [b]);
  assert.equal((await run(null, 16)).status, 404);
  const next = JSON.parse((await run(b, 20)).body);
  assert.equal(Buffer.from(next.outputs[0], 'base64').readUInt32LE(), 21);
  assert.equal(next.credits, 0.05);
  late.release();
  const original = JSON.parse((await pending).body);
  assert.equal(Buffer.from(original.outputs[0], 'base64').readUInt32LE(), 11);
  assert.equal(original.credits, 0.025);
  assert.deepEqual(ran, ['gpu-B', 'gpu-B2']);
  assert.deepEqual(reported, [['report_gpu_use', 'gpu-B2', 2], ['report_gpu_use', 'gpu-B', 3]]);
  role.engine.config.multiGpu = false;
  assert.deepEqual(await devices(port, pc), []);
  assert.equal((await get(port, '/', pc)).status, 404);
  assert.equal((await run(b, 21)).status, 404, 'disabling the preview must not promote the second rental');
});

test('renter: selectors stay with the paid rental, not its position, another computer or the next epoch', async (t) => {
  const { port, connect, role, card, reported, ran } = await renter(t, { multiGpu: true, packaged: false });
  const pc = connect('pc-B');
  const second = card('gpu-B2', 'requested');
  role.renting.push(second);
  assert.equal((await devices(port, pc)).length, 1);
  second.state = 'active';
  const [a, b] = await devices(port, pc);
  assert.match(b.id, /^g[0-9a-f]{24}$/);
  assert.deepEqual(b, { id: b.id, name: 'Arc (Host #A7F3)', price: 1.5 });
  assert.equal(a.price, 0.5);
  assert.deepEqual(await devices(port, connect('ram-B')), [a, b]);
  assert.deepEqual(await devices(port, connect(null)), []);
  role.renting.reverse();
  assert.deepEqual(await devices(port, pc), [b, a]);
  assert.match((await get(port, '/', pc)).body.toString(), /Price: 0\.5 credits/, 'the original card stays the default');
  const path = `/devices/${b.id}/run`;
  const paid = await post(port, program, path, pc);
  assert.equal(paid.status, 200);
  assert.equal(JSON.parse(paid.body).credits, 0.30864);
  role.renting.find((r) => r.rental_id === 'gpu-C').state = 'active';
  assert.equal((await post(port, program, path, connect('pc-C'))).status, 404);
  second.epoch++;
  assert.equal((await post(port, program, path, pc)).status, 404);
  const [replacement] = await devices(port, pc);
  second.state = 'ended';
  assert.equal((await post(port, program, `/devices/${replacement.id}/run`, pc)).status, 404);
  assert.deepEqual(await devices(port, pc), [a]);
  assert.deepEqual(ran, ['gpu-B2']);
  assert.deepEqual(reported, [['report_gpu_use', 'gpu-B2', 12.346]]);
});

test('GPU demos show small estimates without inventing a credit charge for Bonus hours', async (t) => {
  const { role, reported } = await renter(t);
  role.gpuClient.run = async () => ({ text: 'Done', gpuSeconds: 0.21 });
  assert.equal((await role.runGpuDemo('speedtest')).credits, 0.00175);
  role.renting[0].pay_with = 'cash_hours';
  const result = await role.runGpuDemo('speedtest');
  assert.equal(result.credits, 0);
  assert.equal(result.payWith, 'cash_hours');
  assert.equal(reported.length, 2, 'both jobs still report elapsed time');
});

test('GPU helper: a one-microcredit estimate is readable and Bonus hours are not billed in credits', { skip: !PYTHON && 'no Python 3 here' }, async (t) => {
  const { role, port, connect } = await renter(t);
  role.gpuClient.runJob = async () => ({ outputs: [Buffer.alloc(4096)], text: 'Done', gpuSeconds: 0.00012 });
  const example = async () => {
    const proxy = new NetProxy({ local: { [GPU_HOST]: (client, req) => {
      connect('pc-B')(client.remotePort);
      return role.gpuApiHandler()(client, req);
    } } });
    const local = await proxy.listen();
    t.after(() => proxy.close());
    const lines = await python(local, ['assert fcgpu.main(["example"]) == 0']);
    return lines.at(-1);
  };
  assert.match(await example(), /estimated 0\.000001 credits/);
  role.renting[1].pay_with = 'cash_hours';
  assert.match(await example(), /paid with Bonus hours/);
  const info = await post(port, program, '/run', connect('pc-B'));
  assert.equal(JSON.parse(info.body).credits, 0);
});

async function previewRental(t) {
  const w = await renter(t, { packaged: false, blenderPreview: true, multiGpu: true });
  const { role } = w;
  role.started = true;
  role.engine.hubInfo = { hub: 16 };
  role.engine.identity = { deviceId: 'here' };
  const gpu = role.renting[1];
  Object.assign(gpu, { blender: 'ONEAPI', renter_device: 'here', pay_with: 'platform', prices: { gpu_min: 100_000 } });
  role.renting = [gpu];
  const args = { ...role.blenderCard(gpu), source: 'sample', requestId: 'desktop' };
  return { ...w, gpu, args, pc: w.connect('pc-B'), route: `/devices/${args.device}/blender` };
}

test('Blender: only a locally enabled, ready, credit-paid card on the renting device can render at the confirmed price', async (t) => {
  const { role, gpu, args, reported } = await previewRental(t);
  assert.equal(args.price, 0.1);
  for (const [obj, key, value] of [
    [role.engine.config, 'packaged', true], [role.engine.config, 'blenderPreview', false],
    [role.engine.hub, 'url', 'ws://other.test:8787'], [role.engine.hub, 'mode', 'supabase'],
    [role.engine.hubInfo, 'hub', 15], [gpu, 'renter_device', 'elsewhere'], [gpu, 'pay_with', 'cash_hours'],
    [gpu.host, 'online', false], [gpu, 'state', 'ended'], [gpu, 'blender', null], [gpu.prices, 'gpu_min', null],
  ]) {
    const previous = obj[key];
    obj[key] = value;
    assert.equal(role.blenderCard(gpu), null, key);
    await assert.rejects(role.renderBlender(args), /not sharing/);
    obj[key] = previous;
  }
  await assert.rejects(role.renderBlender({ ...args, price: 0 }), /price changed/);
  await assert.rejects(role.renderBlender({ ...args, backend: 'CUDA' }), /not sharing/);
  role.engine.bridge = { pickFiles: async () => [] };
  assert.equal(await role.renderBlender({ ...args, source: 'file' }), null);
  gpu.epoch++;
  await assert.rejects(role.renderBlender(args), /not sharing/);
  assert.deepEqual(reported, []);
});

test('Blender: desktop and guest use one slot, reject bad scenes, and report the same fractional credit cost', async (t) => {
  const { role, port, pc, route, args, reported } = await previewRental(t);
  const body = { mesh: sampleScene().toString('base64'), backend: args.backend, price: args.price };
  const [card] = await devices(port, pc);
  assert.deepEqual([card.id, card.blender, card.price], [args.device, args.backend, args.price]);
  assert.equal((await post(port, body, '/blender', pc)).status, 404);
  assert.equal((await post(port, body, route, () => {})).status, 404);
  assert.equal((await post(port, { ...body, backend: 'CUDA' }, route, pc)).status, 404);
  assert.equal((await post(port, { ...body, price: 0 }, route, pc)).status, 400);
  assert.equal((await post(port, { ...body, extra: 'ignored?' }, route, pc)).status, 400);
  const invalid = sampleScene();
  invalid.writeFloatLE(NaN, 4);
  assert.equal((await post(port, { ...body, mesh: invalid.toString('base64') }, route, pc)).status, 400);
  const wait = pauseJob(t);
  role.gpuClient.runBlender = async (r, backend, scene) => {
    assert.equal(r.rental_id, 'gpu-B');
    assert.equal(backend, 'ONEAPI');
    assert.deepEqual(scene, sampleScene());
    await wait.hold();
    return { image: `data:image/png;base64,${PNG.toString('base64')}`, gpuSeconds: 1.75 };
  };
  const picture = role.renderBlender(args);
  await wait.begun;
  assert.equal((await post(port, body, route, pc)).status, 503);
  await assert.rejects(role.runGpuDemo('speedtest'), /still running/);
  assert.deepEqual(reported, []);
  wait.release();
  assert.equal((await picture).credits, 0.002916);
  const guest = await post(port, body, route, pc);
  assert.equal(guest.status, 200, guest.body.toString());
  assert.equal(JSON.parse(guest.body).credits, 0.002916);
  assert.deepEqual(reported, [['report_gpu_use', 'gpu-B', 1.75], ['report_gpu_use', 'gpu-B', 1.75]]);
});

test('Blender: disconnecting the guest cancels the preview and releases the desktop slot', { timeout: 5000 }, async (t) => {
  const { role, port, pc, route, args, reported } = await previewRental(t);
  const begun = Promise.withResolvers(), stopped = Promise.withResolvers();
  role.gpuClient.runBlender = async (_r, _b, _s, signal) => {
    begun.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    stopped.resolve();
    throw new Error('Blender preview stopped.');
  };
  let guest;
  const response = post(port, { mesh: sampleScene().toString('base64'), backend: args.backend, price: args.price },
    route, (localPort, socket) => { pc(localPort); guest = socket; });
  await begun.promise;
  guest.destroy();
  await Promise.all([response, stopped.promise]);
  assert.deepEqual(reported, []);
  assert.equal((await role.runGpuDemo('speedtest')).gpuSeconds, 2);
});

test('single-card jobs still use the last seconds with Blender enabled, never the hidden card\'s hour', async () => {
  const gpu = { id: 'default' };
  let seconds = 300;
  const api = createGpuApi({
    budget: () => ({ key: 'pc', seconds: 7200 }), now: () => 0,
    describe: () => ({ blender: 'CUDA' }), runBlender: () => assert.fail('not enough time for a preview'),
    runDemo: async () => ({ gpuSeconds: seconds }),
  });
  for (let i = 0; i < 11; i++) await api.runDemo(gpu, 'speedtest');
  seconds = 299;
  await api.runDemo(gpu, 'speedtest');
  await assert.rejects(api.renderBlender(gpu, 'CUDA', sampleScene), { status: 429 });
  seconds = 1;
  await api.runDemo(gpu, 'speedtest');
  await assert.rejects(api.runDemo(gpu, 'speedtest'), { status: 429 });
});

test('Blender: cancellation and a rental ending during export release the slot without billing a replacement', async (t) => {
  const { role, args, gpu, reported } = await previewRental(t);
  const started = Promise.withResolvers();
  role.gpuClient.runBlender = async (_r, _b, _s, signal) => {
    started.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return { gpuSeconds: 1 };
  };
  const pending = role.renderBlender(args);
  await started.promise;
  assert.deepEqual(role.cancelBlender({ requestId: 'other' }), { stopped: false });
  assert.deepEqual(role.cancelBlender(args), { stopped: true });
  await assert.rejects(pending, /stopped/);
  assert.deepEqual(role.cancelBlender(args), { stopped: false });
  const exporting = role.runBlender(gpu, args.backend, async (signal) => {
    role.onSync({ renting: [{ ...gpu, epoch: 2 }] });
    assert.equal(signal.aborted, true);
    return sampleScene();
  });
  await assert.rejects(exporting, /not sharing|stopped/);
  assert.deepEqual(reported, []);
  assert.equal((await role.runGpuDemo('speedtest')).gpuSeconds, 2);
});

test('Blender: reserve the last minute exactly once, including when another card leaves during selection', async () => {
  const a = { id: 'a' }, b = { id: 'b' };
  let limit = 120, clock = 0, renders = 0;
  const api = createGpuApi({
    multiGpu: true, now: () => clock, budget: () => ({ key: 'pc', seconds: limit }),
    describe: () => ({ blender: 'CUDA' }),
    runBlender: async (_r, _backend, read) => {
      if (!await read()) return null;
      renders++;
      return { gpuSeconds: 60 };
    },
  });
  const render = (card, read = sampleScene) => api.renderBlender(card, 'CUDA', read);
  await render(a);
  assert.equal(await render(b, () => null), null);
  await assert.rejects(render(b, () => { limit = 60; return sampleScene(); }), { status: 429 });
  limit = 120;
  await render(b);
  await assert.rejects(render(a), { status: 429 });
  await assert.rejects(api.runDemo(a, 'speedtest'), { status: 429 });
  assert.equal(renders, 2);
  clock += 60 * 60 * 1000;
  await render(a);
  assert.equal(renders, 3);
});

test('multi-GPU: a desktop frame cannot start on a card disabled during export', async () => {
  let enabled = true;
  const api = createGpuApi({
    multiGpu: () => enabled, describe: () => ({ blender: enabled ? 'CUDA' : undefined }),
    runBlender: async (_r, _backend, read) => {
      await read();
      assert.fail('the disabled card received a scene');
    },
  });
  await assert.rejects(api.renderBlender({ id: 'b' }, 'CUDA', () => {
    enabled = false;
    return sampleScene();
  }), { status: 404 });
});

test('Blender: frame cancellation reaches the runner even before dispatch, holding the card and budget until it stops', async (t) => {
  const a = { id: 'a' }, b = { id: 'b' };
  const slow = pauseJob(t);
  const seen = [];
  const api = createGpuApi({
    multiGpu: true, budget: () => ({ key: 'pc', seconds: 60 }), describe: () => ({ blender: 'CUDA' }),
    runBlender: async (_r, _backend, read, options) => {
      seen.push(options);
      options.signal?.throwIfAborted();
      await read(options.signal);
      options.signal?.throwIfAborted();
      return { gpuSeconds: 60 };
    },
  });
  const before = AbortSignal.abort();
  await assert.rejects(api.renderBlender(a, 'CUDA', sampleScene, 'first', before), { name: 'AbortError' });
  assert.equal(seen[0].signal, before);
  const cancel = new AbortController();
  const frame = api.renderBlender(a, 'CUDA', async () => {
    await slow.hold();
    return sampleScene();
  }, 'next', cancel.signal);
  await slow.begun;
  assert.equal(seen[1].signal, cancel.signal);
  assert.equal(seen[1].requestId, 'next');
  cancel.abort();
  await assert.rejects(api.renderBlender(a, 'CUDA', sampleScene), { status: 503 });
  await assert.rejects(api.renderBlender(b, 'CUDA', sampleScene), { status: 429 });
  slow.release();
  await assert.rejects(frame, { name: 'AbortError' });
  await api.renderBlender(a, 'CUDA', sampleScene);
  await assert.rejects(api.renderBlender(b, 'CUDA', sampleScene), { status: 429 });
});
