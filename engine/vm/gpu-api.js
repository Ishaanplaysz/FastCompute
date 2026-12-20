'use strict';
// gpu.fastcompute.internal: the rented graphics card, from inside a rented computer. The computer's web traffic goes
// through its private link to this PC's filtering proxy (netproxy.js), which answers this one address itself; the jobs
// go on to the graphics card's PC through the encrypted 'gpu' tunnel (engine/gpu/client.js). Nothing reaches the
// internet, and only the computers rented by this PC can ask (the link only carries their traffic).
//
//   GET  /            which graphics card this computer can use, and how (text)
//   GET  /fcgpu.py    the Python helper (fcgpu.py, next to this file)
//   POST /speedtest   the speed test (text)
//   POST /fractal     a fractal picture (PNG)
//   POST /run         your own WGSL program: JSON in, JSON out (see fcgpu.py)
//
// The POSTs cost credits, so they need the headers X-FastCompute-GPU: 1 and Content-Type: application/json, and no
// Origin or page-load Sec-Fetch-* values: a web page in the computer can't add that header without asking here first (a
// CORS preflight, which is refused), and browsers send Origin on every POST. The computer's host controls the computer,
// so it could still send them: each computer only uses the graphics card built into it (find), one job at a time, and
// at most the GPU time its cards can work in an hour (budget).
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'gpu.fastcompute.internal';
const MAX_BODY = 48 * 1024 * 1024; // a 32 MiB job in base64 plus its program
const BODY_IDLE_MS = 60 * 1000;
const ANSWER_MS = 6 * 60 * 1000; // a job may take up to 5 minutes to come back over a slow link
const HELPER_FILE = path.join(__dirname, 'fcgpu.py');
const STATUS = {
  200: 'OK', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 411: 'Length Required',
  413: 'Payload Too Large', 415: 'Unsupported Media Type', 429: 'Too Many Requests', 500: 'Internal Server Error',
  502: 'Bad Gateway', 503: 'Service Unavailable',
};
const PAID = { '/speedtest': 'The speed test', '/fractal': 'The fractal picture', '/run': 'Your own program' };
const PAID_HEADERS = "-H 'X-FastCompute-GPU: 1' -H 'Content-Type: application/json'";
// Sec-Fetch-* values of a browser's page loads, links, pictures and no-cors requests (programs send none; Node's fetch
// sends mode cors)
const BROWSER_MODES = new Set(['navigate', 'nested-navigate', 'no-cors', 'websocket']);
const BROWSER_SITES = new Set(['cross-site', 'same-site']);
const HOUR_S = 60 * 60;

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
    + 'X-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n');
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

const pathOf = (target) => new URL(target).pathname.replace(/\/+$/, '') || '/';
const curlPost = (where) => `curl -X POST ${PAID_HEADERS} ${HOST}${where}${where === '/fractal' ? ' -o fractal.png' : ''}`;

function howToPay(where) {
  const why = `${PAID[where]} costs credits, so it needs a POST with the headers X-FastCompute-GPU: 1 and `
    + 'Content-Type: application/json (web pages can\'t send them).';
  const helper = `Using fcgpu.py? Get the newest one: curl -O ${HOST}/fcgpu.py`;
  return where === '/run' ? `${why} fcgpu.py sends them. ${helper}` : `${why} Type:\n  ${curlPost(where)}\n${helper}`;
}

// A job that costs credits: only from programs (curl, fcgpu.py, ...), never from a web page in the computer's browser.
function checkPaid(method, where, headers) {
  if (method !== 'POST') throw new ApiError(405, howToPay(where));
  if (headers.origin !== undefined || BROWSER_MODES.has(headers['sec-fetch-mode']) || BROWSER_SITES.has(headers['sec-fetch-site'])) {
    throw new ApiError(403, 'Web pages can\'t use the graphics card: its jobs cost credits. Use curl or fcgpu.py in the terminal.');
  }
  if (headers['x-fastcompute-gpu'] !== '1') throw new ApiError(403, howToPay(where));
  if (!/^application\/json\s*(;|$)/i.test(headers['content-type'] || '')) throw new ApiError(415, howToPay(where));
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
      'A computer can only use a graphics card that was built into it. In the FastCompute app, on the Rent page, add',
      'a PC and a graphics card to your cart and press Assemble. That computer can use the graphics card.',
    ].join('\n');
  }
  return [
    `Your graphics card: ${gpu.name}`,
    `Price: ${gpu.price} credits per GPU minute. You only pay for the seconds your jobs use.`,
    '',
    'Try it (jobs that cost credits need these two headers, so web pages can\'t start them):',
    `  ${curlPost('/speedtest')}`,
    `  ${curlPost('/fractal')}`,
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
 *   budget?: (rental: object) => { key: string, seconds: number },   the computer this rental belongs to (one paid job
 *     at a time per key) and the GPU-seconds its jobs may use per hour
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
function createGpuApi({
  find, describe, runDemo, runJob, budget = (r) => ({ key: String(r.rental_id || r.id), seconds: HOUR_S }), now = Date.now,
  log = () => {},
}) {
  let helper = null;
  const running = new Set(); // budget keys with a paid job going on
  const spent = new Map(); // budget key -> [{ minute, seconds }]: the GPU-seconds of its jobs in the last hour

  function checkHour(key, limit) {
    const minute = Math.floor(now() / 60000);
    const list = (spent.get(key) || []).filter((b) => b.minute > minute - 60);
    if (list.length) spent.set(key, list);
    else spent.delete(key);
    let used = list.reduce((sum, b) => sum + b.seconds, 0);
    if (used < limit) return;
    let wait = 60;
    for (const b of list) {
      used -= b.seconds;
      if (used < limit) {
        wait = b.minute + 60 - minute;
        break;
      }
    }
    throw new ApiError(429, `This computer has used its ${Math.round(limit / 60)} GPU-minutes for this hour (a graphics card `
      + `can work at most 60 minutes an hour). Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
  }

  function spend(key, seconds) {
    if (!(seconds > 0)) return;
    const minute = Math.floor(now() / 60000);
    const list = spent.get(key) || [];
    const last = list[list.length - 1];
    if (last && last.minute === minute) last.seconds += seconds;
    else list.push({ minute, seconds });
    spent.set(key, list);
  }

  async function answer(client, { method, target, lines, rest }) {
    const where = pathOf(target);
    if (method === 'GET' && (where === '/' || where === '/info')) {
      const rental = find(client);
      sendText(client, rental ? 200 : 404, infoText(rental && describe(rental)));
      return;
    }
    if (method === 'GET' && where === '/fcgpu.py') {
      // (Linux line endings, whatever this checkout has: "#!/usr/bin/env python3\r" would not run)
      helper = helper || Buffer.from(fs.readFileSync(HELPER_FILE, 'utf8').replace(/\r\n/g, '\n'));
      send(client, 200, 'text/x-python; charset=utf-8', helper);
      return;
    }
    if (!PAID[where]) {
      if (method === 'GET') throw new ApiError(404, `There is nothing at ${where}. Try: curl ${HOST}`);
      throw new ApiError(405, `Use GET, or POST for the jobs that cost credits. Try: curl ${HOST}`);
    }

    const headers = headersOf(lines);
    checkPaid(method, where, headers);
    let length = 0;
    if (where === '/run') {
      if (/chunked/i.test(headers['transfer-encoding'] || '')) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      length = Number(headers['content-length']);
      if (!Number.isInteger(length) || length < 2) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      if (length > MAX_BODY) throw new ApiError(413, 'That job is too big: at most 32 MB of buffers.');
    }
    const rental = find(client);
    if (!rental) throw new ApiError(404, infoText(null));
    const { key, seconds } = budget(rental);
    if (running.has(key)) throw Object.assign(new ApiError(503, 'Your last GPU job is still running. Try again when it is done.'), { retry: true });
    checkHour(key, seconds);
    running.add(key);
    try {
      if (where === '/speedtest') {
        const r = await runDemo(rental, 'speedtest');
        spend(key, r.gpuSeconds);
        sendText(client, 200, `${r.text}\n(${r.gpuSeconds.toFixed(2)} GPU-seconds, ${r.credits} credits)`);
      } else if (where === '/fractal') {
        const r = await runDemo(rental, 'fractal');
        spend(key, r.gpuSeconds);
        const png = Buffer.from(String(r.image || '').replace(/^data:image\/png;base64,/, ''), 'base64');
        if (!png.length) throw new ApiError(502, 'The graphics card sent no picture.');
        send(client, 200, 'image/png', png);
      } else {
        let body;
        try {
          body = JSON.parse((await readBody(client, rest, length)).toString('utf8'));
        } catch (e) {
          if (e instanceof ApiError) throw e;
          throw new ApiError(400, 'The job must be JSON (see fcgpu.py).');
        }
        const r = await runJob(rental, jobOf(body));
        spend(key, r.gpuSeconds);
        sendJson(client, 200, {
          ok: true,
          outputs: r.outputs.map((b) => Buffer.from(b).toString('base64')),
          text: r.text,
          gpu_seconds: r.gpuSeconds,
          credits: r.credits,
        });
      }
    } finally {
      running.delete(key);
    }
  }

  return async function handle(client, req) {
    client.setTimeout(ANSWER_MS, () => client.destroy());
    try {
      await answer(client, req);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : e.retry ? 503 : 502;
      if (!(e instanceof ApiError)) log(`${req.method} ${String(req.target).slice(0, 80)}: ${e.message}`);
      const message = String(e.message || 'That did not work.');
      if (req.method === 'POST' && pathOf(req.target) === '/run') sendJson(client, status, { ok: false, error: message, retry: !!e.retry });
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
