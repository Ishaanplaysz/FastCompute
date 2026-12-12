'use strict';
// gpu.fastcompute.internal: the rented graphics card, from inside a rented computer. The computer's web traffic goes
// through its private link to this PC's filtering proxy (netproxy.js), which answers this one address itself; the jobs
// go on to the graphics card's PC through the encrypted 'gpu' tunnel (engine/gpu/client.js). Nothing reaches the
// internet, and only the computers rented by this PC can ask (the link only carries their traffic).
//
//   GET  /            which graphics card this computer can use, and how (text)
//   GET  /speedtest   the speed test (text)
//   GET  /fractal     a fractal picture (PNG)
//   GET  /fcgpu.py    the Python helper (fcgpu.py, next to this file)
//   POST /run         your own WGSL program: JSON in, JSON out (see fcgpu.py)
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'gpu.fastcompute.internal';
const MAX_BODY = 48 * 1024 * 1024; // a 32 MiB job in base64 plus its program
const BODY_IDLE_MS = 60 * 1000;
const ANSWER_MS = 6 * 60 * 1000; // a job may take up to 5 minutes to come back over a slow link
const HELPER_FILE = path.join(__dirname, 'fcgpu.py');
const STATUS = {
  200: 'OK', 400: 'Bad Request', 404: 'Not Found', 405: 'Method Not Allowed', 411: 'Length Required',
  413: 'Payload Too Large', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable',
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(client, status, type, body) {
  if (client.destroyed) return;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  client.write(`HTTP/1.1 ${status} ${STATUS[status] || 'OK'}\r\nContent-Type: ${type}\r\nContent-Length: ${data.length}\r\n`
    + 'Cache-Control: no-store\r\nConnection: close\r\n\r\n');
  client.end(data);
}

const sendText = (client, status, text) => send(client, status, 'text/plain; charset=utf-8', `${text.trimEnd()}\n`);
const sendJson = (client, status, value) => send(client, status, 'application/json', `${JSON.stringify(value)}\n`);

function headersOf(lines) {
  const out = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

// The request body (the proxy has read the head and paused the socket; `rest` is what came after the head).
function readBody(client, rest, length) {
  return new Promise((resolve, reject) => {
    const parts = rest.length ? [rest] : [];
    let got = rest.length;
    if (got >= length) {
      resolve(Buffer.concat(parts).subarray(0, length));
      return;
    }
    let timer = null;
    const done = (err) => {
      clearTimeout(timer);
      client.off('data', onData);
      client.off('end', onEnd);
      client.off('close', onEnd);
      client.pause();
      if (err) reject(err);
      else resolve(Buffer.concat(parts).subarray(0, length));
    };
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => done(new ApiError(400, 'The program arrived too slowly. Try again.')), BODY_IDLE_MS);
    };
    const onData = (d) => {
      parts.push(d);
      got += d.length;
      idle();
      if (got >= length) done();
    };
    const onEnd = () => done(new ApiError(400, 'The program did not arrive in full. Try again.'));
    client.on('data', onData);
    client.on('end', onEnd);
    client.on('close', onEnd);
    idle();
    client.resume();
  });
}

function infoText(gpu) {
  if (!gpu) {
    return [
      'This computer has no graphics card to use.',
      '',
      'Rent one in the FastCompute app: on the Rent page, add a graphics card to your cart with this PC and press',
      'Assemble, or rent a graphics card on its own. Then try again.',
    ].join('\n');
  }
  return [
    `Your graphics card: ${gpu.name}`,
    `Price: ${gpu.price} credits per GPU minute. You only pay for the seconds your jobs use.`,
    '',
    'Try it:',
    `  curl ${HOST}/speedtest`,
    `  curl ${HOST}/fractal -o fractal.png`,
    '',
    'Run your own GPU programs (written in WGSL):',
    `  curl -O ${HOST}/fcgpu.py`,
    '  python3 fcgpu.py --help',
    '',
    'Games and normal apps can\'t use this graphics card. It runs GPU programs written in WGSL.',
  ].join('\n');
}

/**
 * @param {{
 *   find: (client: import('node:net').Socket) => (object|null),         the GPU rental this computer may use
 *   describe: (rental: object) => { name: string, price: string },
 *   runDemo: (rental: object, demo: 'speedtest'|'fractal') => Promise<{ text: string, image?: string, gpuSeconds: number, credits: number }>,
 *   runJob: (rental: object, job: object) => Promise<{ outputs: Buffer[], text: string, gpuSeconds: number, credits: number }>,
 *   log?: (line: string) => void,
 * }} deps
 */
function createGpuApi({ find, describe, runDemo, runJob, log = () => {} }) {
  let helper = null;

  async function answer(client, { method, target, lines, rest }) {
    const url = new URL(target);
    const where = url.pathname.replace(/\/+$/, '') || '/';
    const gpu = () => {
      const rental = find(client);
      if (!rental) throw new ApiError(404, infoText(null));
      return rental;
    };

    if (method === 'GET') {
      if (where === '/' || where === '/info') {
        const rental = find(client);
        sendText(client, rental ? 200 : 404, infoText(rental && describe(rental)));
        return;
      }
      if (where === '/fcgpu.py') {
        // (Linux line endings, whatever this checkout has: "#!/usr/bin/env python3\r" would not run)
        helper = helper || Buffer.from(fs.readFileSync(HELPER_FILE, 'utf8').replace(/\r\n/g, '\n'));
        send(client, 200, 'text/x-python; charset=utf-8', helper);
        return;
      }
      if (where === '/speedtest') {
        const r = await runDemo(gpu(), 'speedtest');
        sendText(client, 200, `${r.text}\n(${r.gpuSeconds.toFixed(2)} GPU-seconds, ${r.credits} credits)`);
        return;
      }
      if (where === '/fractal') {
        const r = await runDemo(gpu(), 'fractal');
        const png = Buffer.from(String(r.image || '').replace(/^data:image\/png;base64,/, ''), 'base64');
        if (!png.length) throw new ApiError(502, 'The graphics card sent no picture.');
        send(client, 200, 'image/png', png);
        return;
      }
      throw new ApiError(404, `There is nothing at ${where}. Try: curl ${HOST}`);
    }

    if (method === 'POST' && where === '/run') {
      const headers = headersOf(lines);
      if (/chunked/i.test(headers['transfer-encoding'] || '')) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      const length = Number(headers['content-length']);
      if (!Number.isInteger(length) || length < 2) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      if (length > MAX_BODY) throw new ApiError(413, 'That job is too big: at most 32 MB of buffers.');
      const rental = gpu();
      let body;
      try {
        body = JSON.parse((await readBody(client, rest, length)).toString('utf8'));
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new ApiError(400, 'The job must be JSON (see fcgpu.py).');
      }
      const job = jobOf(body);
      const r = await runJob(rental, job);
      sendJson(client, 200, {
        ok: true,
        outputs: r.outputs.map((b) => Buffer.from(b).toString('base64')),
        text: r.text,
        gpu_seconds: r.gpuSeconds,
        credits: r.credits,
      });
      return;
    }
    throw new ApiError(405, `Use GET (or POST /run). Try: curl ${HOST}`);
  }

  return async function handle(client, req) {
    client.setTimeout(ANSWER_MS, () => client.destroy());
    const json = req.method === 'POST';
    try {
      await answer(client, req);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : e.retry ? 503 : 502;
      if (!(e instanceof ApiError)) log(`${req.method} ${String(req.target).slice(0, 80)}: ${e.message}`);
      const message = String(e.message || 'That did not work.');
      if (json) sendJson(client, status, { ok: false, error: message, retry: !!e.retry });
      else sendText(client, status, message);
    }
  };
}

// The JSON job (fcgpu.py's format) -> the job for GpuClient.runJob (engine/gpu/client.js checks every limit).
function jobOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'The job must be a JSON object (see fcgpu.py).');
  const { code, workgroups, passes, buffers } = body;
  if (typeof code !== 'string' || !code.trim()) throw new ApiError(400, 'The job needs "code": your WGSL program.');
  if (!Array.isArray(buffers) || !buffers.length) throw new ApiError(400, 'The job needs "buffers": at least one buffer.');
  const wg = Array.isArray(workgroups) ? workgroups : [workgroups];
  const out = {
    code,
    workgroups: wg.map(Number),
    buffers: buffers.map((b, i) => {
      if (!b || typeof b !== 'object') throw new ApiError(400, `Buffer ${i} must be an object like {"data": "..."} or {"size": 1024}.`);
      const one = {};
      if (b.data !== undefined) {
        if (typeof b.data !== 'string') throw new ApiError(400, `Buffer ${i}: "data" must be base64 text.`);
        one.data = Buffer.from(b.data, 'base64');
      }
      if (b.size !== undefined) one.size = Number(b.size);
      if (b.read !== undefined) one.read = !!b.read;
      if (one.data === undefined && one.size === undefined) throw new ApiError(400, `Buffer ${i} needs "data" or "size".`);
      return one;
    }),
  };
  if (passes !== undefined) out.passes = Number(passes);
  return out;
}

module.exports = { createGpuApi, GPU_HOST: HOST, jobOf };
