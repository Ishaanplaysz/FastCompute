'use strict';
// gpu.fastcompute.internal (engine/vm/gpu-api.js) through the real filtering proxy (engine/vm/netproxy.js), with a fake
// graphics card: info, the demos, the Python helper, your own programs, and plain errors. The address is answered on
// this PC even when the computer's internet is off, and never sent to the internet.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { NetProxy } = require('../engine/vm/netproxy');
const { createGpuApi, GPU_HOST } = require('../engine/vm/gpu-api');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

// One raw HTTP request through the proxy (like curl with http_proxy set). Resolves { status, headers, body }.
function request(port, head, body = null) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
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
    sock.write(head);
    if (body) sock.write(body);
  });
}

const get = (port, path) => request(port, `GET http://${GPU_HOST}${path} HTTP/1.1\r\nHost: ${GPU_HOST}\r\nUser-Agent: curl/8\r\n\r\n`);
const post = (port, value, extra = '') => {
  const body = Buffer.from(JSON.stringify(value));
  return request(port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: ${GPU_HOST}\r\nContent-Type: application/json\r\n`
    + `Content-Length: ${body.length}\r\n${extra}\r\n`, body);
};

async function world(t, { gpu = { id: 'gpu-1' }, internet = true } = {}) {
  const calls = [];
  const api = createGpuApi({
    find: () => gpu,
    describe: () => ({ name: 'Test GPU (Host #A7F3)', price: 0.5 }),
    runDemo: async (rental, demo) => {
      calls.push({ rental, demo });
      return demo === 'fractal'
        ? { image: `data:image/png;base64,${PNG.toString('base64')}`, text: 'Drew it', gpuSeconds: 0.5, credits: 0.01 }
        : { text: 'Your GPU did 1,234 billion math steps per second', gpuSeconds: 1.25, credits: 0.02 };
    },
    runJob: async (rental, job) => {
      calls.push({ rental, job });
      if (job.code === 'busy') throw Object.assign(new Error('This GPU is busy. Try again in a moment.'), { retry: true });
      if (job.code === 'bad') throw new Error('Your GPU program has a mistake on line 3: unknown type');
      // the fake card adds 1 to every byte of every buffer that is read back
      const outputs = job.buffers.filter((b) => b.read !== false)
        .map((b) => Buffer.from((b.data || Buffer.alloc(b.size)).map((x) => (x + 1) & 255)));
      return { outputs, text: 'Ran your program 1 time in 0.10 seconds', gpuSeconds: 0.1, credits: 0.001 };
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
  assert.match(text, /curl gpu\.fastcompute\.internal\/speedtest/);
  assert.match(text, /curl -O gpu\.fastcompute\.internal\/fcgpu\.py/);
  assert.match(text, /Games and normal apps can't use/);

  const speed = await get(w.port, '/speedtest');
  assert.equal(speed.status, 200);
  assert.match(speed.body.toString(), /^Your GPU did 1,234 billion math steps per second\n\(1\.25 GPU-seconds, 0\.02 credits\)\n$/);
  const pic = await get(w.port, '/fractal');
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
  const none = await world(t, { gpu: null });
  const info = await get(none.port, '/');
  assert.equal(info.status, 404);
  assert.match(info.body.toString(), /This computer has no graphics card to use/);
  assert.equal((await get(none.port, '/speedtest')).status, 404);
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
  const notJson = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello`);
  assert.equal(notJson.status, 400);
  const chunked = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`);
  assert.equal(chunked.status, 411);
  const huge = await request(w.port, `POST http://${GPU_HOST}/run HTTP/1.1\r\nHost: x\r\nContent-Length: ${60 * 1024 * 1024}\r\n\r\n`);
  assert.equal(huge.status, 413);
  assert.equal(w.calls.length, 2, 'only the two good-looking jobs reached the card');
});
