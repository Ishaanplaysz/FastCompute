'use strict';
// gpu.fastcompute.internal: the rented graphics card, from inside a rented computer. The computer's web traffic goes
// through its private link to this PC's filtering proxy (netproxy.js), which answers this one address itself; the jobs
// go on to the graphics card's PC through the encrypted 'gpu' tunnel (engine/gpu/client.js). Nothing reaches the
// internet, and only the computers rented by this PC can ask (the link only carries their traffic).
//
//   GET  /            which graphics card this computer can use, and how (text)
//   GET  /devices     this computer's ready cards and prices (JSON)
//   GET  /fcgpu.py    the Python helper (fcgpu.py, next to this file)
//   POST /speedtest   the speed test (text)
//   POST /fractal     a fractal picture (PNG)
//   POST /run         your own WGSL program (see fcgpu.py); optional price must match the rate from /devices
//   POST /devices/<id>/run, /speedtest or /fractal to pick a card instead of the first one
//   POST /devices/<id>/blender   local preview only; explicit card, backend and camera-space mesh
//
// The POSTs cost credits, so they need the headers X-FastCompute-GPU: 1 and Content-Type: application/json, and no
// Origin or page-load Sec-Fetch-* values: a web page in the computer can't add that header without asking here first (a
// CORS preflight, which is refused), and browsers send Origin on every POST. The computer's host controls the computer,
// so it could still send them: only cards built into this computer (find), one job per card at a time in the local
// multi-GPU preview (otherwise one per computer), and at most the GPU time its cards can work in an hour (budget).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MAX_GPU_SECONDS, MAX_PREVIEW_SECONDS, MAX_SCENE_BYTES, BLENDER_BACKENDS, BLENDER_OFF, checkScene } = require('../gpu/protocol');

const HOST = 'gpu.fastcompute.internal';
const MAX_BODY = 48 * 1024 * 1024; // a 32 MiB job in base64 plus its program
const MAX_PREVIEW_BODY = 4 * Math.ceil(MAX_SCENE_BYTES / 3) + 128;
const BODY_IDLE_MS = 60 * 1000;
const ANSWER_MS = 6 * 60 * 1000; // a job may take up to 5 minutes to come back over a slow link
const HELPER_FILE = path.join(__dirname, 'fcgpu.py');
const STATUS = {
  200: 'OK', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 411: 'Length Required',
  413: 'Payload Too Large', 415: 'Unsupported Media Type', 429: 'Too Many Requests', 500: 'Internal Server Error',
  502: 'Bad Gateway', 503: 'Service Unavailable',
};
const PAID = { '/speedtest': 'The speed test', '/fractal': 'The fractal picture', '/run': 'Your own program', '/blender': 'A Blender preview' };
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

const curlPost = (where, device) => `curl -X POST ${PAID_HEADERS} ${HOST}${device ? `/devices/${device}` : ''}${where}`
  + (where === '/fractal' ? ' -o fractal.png' : '');

// A list index could silently select a different paid rental after an update. Never give a guest a hub ID.
function deviceId(rental) {
  const key = JSON.stringify([rental.rental_id || rental.id, rental.epoch]);
  return 'g' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
}

// A replacement shares the original slot's concurrency and hour limits, never its device ID.
const cardKey = (rental) => `gpu:${rental.gpu_root || rental.rental_id || rental.id}`;

function howToPay(where, device) {
  const why = `${PAID[where]} costs credits, so it needs a POST with the headers X-FastCompute-GPU: 1 and `
    + 'Content-Type: application/json (web pages can\'t send them).';
  const helper = `Using fcgpu.py? Get the newest one: curl -O ${HOST}/fcgpu.py`;
  return where === '/run' || where === '/blender' ? `${why} fcgpu.py sends them. ${helper}` : `${why} Type:\n  ${curlPost(where, device)}\n${helper}`;
}

// A job that costs credits: only from programs (curl, fcgpu.py, ...), never from a web page in the computer's browser.
function checkPaid(method, where, headers, device) {
  if (method !== 'POST') throw new ApiError(405, howToPay(where, device));
  if (headers.origin !== undefined || BROWSER_MODES.has(headers['sec-fetch-mode']) || BROWSER_SITES.has(headers['sec-fetch-site'])) {
    throw new ApiError(403, 'Web pages can\'t use the graphics card: its jobs cost credits. Use curl or fcgpu.py in the terminal.');
  }
  if (headers['x-fastcompute-gpu'] !== '1') throw new ApiError(403, howToPay(where, device));
  if (!/^application\/json\s*(;|$)/i.test(headers['content-type'] || '')) throw new ApiError(415, howToPay(where, device));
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

function infoText(gpu, count) {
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
    ...(count > 1 ? [`This is the default. See all ${count} cards and prices: python3 fcgpu.py devices`] : []),
    '',
    'Try it (jobs that cost credits need these two headers, so web pages can\'t start them):',
    `  ${curlPost('/speedtest')}`,
    `  ${curlPost('/fractal')}`,
    '',
    'Run your own GPU programs (written in WGSL):',
    `  curl -O ${HOST}/fcgpu.py`,
    '  python3 fcgpu.py --help',
    ...(gpu.blender ? [`Blender preview: ${gpu.blender}. Use python3 fcgpu.py devices to choose a card. The GPU host sees the mesh.`] : []),
    '',
    'Games and normal apps can\'t use this graphics card. It runs GPU programs written in WGSL.',
  ].join('\n');
}

/**
 * @param {{
 *   find: (client: import('node:net').Socket) => object[],   GPU rentals assembled with this computer
 *   isDefault?: (rental: object) => boolean,   original card, even if the order of live rentals changes
 *   isReady?: (rental: object) => boolean,
 *   multiGpu?: boolean | (() => boolean),
 *   describe: (rental: object) => { name: string, price: number, blender?: string },
 *   runDemo: (rental: object, demo: 'speedtest'|'fractal') => Promise<{ text: string, image?: string, gpuSeconds: number, credits: number, payWith?: string }>,
 *   runJob: (rental: object, job: object) => Promise<{ outputs: Buffer[], text: string, gpuSeconds: number, credits: number, payWith?: string }>,
 *   runBlender?: (rental: object, backend: string, readScene: Function, options: {requestId?: string, signal?: AbortSignal}) => Promise<{ image: string, gpuSeconds: number, credits: number, payWith?: string } | null>,
 *   budget?: (rental: object) => { key: string, seconds: number },   the computer and its GPU-seconds per hour
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
function createGpuApi({
  find, isDefault = () => true, isReady = () => true, describe, runDemo, runJob, runBlender, multiGpu = false,
  budget = (r) => ({ key: String(r.rental_id || r.id), seconds: HOUR_S }), now = Date.now,
  log = () => {},
}) {
  let helper = null;
  const multiEnabled = typeof multiGpu === 'function' ? multiGpu : () => multiGpu;
  const running = new Set(); // Keep both card and computer on every reservation, including unfinished uploads.
  const spent = new Map(); // budget key -> [{ minute, seconds }]: the GPU-seconds of its jobs in the last hour

  function available(client, useDefault = false) {
    const cards = find(client);
    const first = cards.find(isDefault);
    const ready = (multiEnabled() ? cards : first ? [first] : []).filter(isReady);
    if (useDefault && cards.length && !ready.includes(first)) {
      const other = ready.length ? ' Choose another card with python3 fcgpu.py devices and --device ID.' : '';
      if (!first) throw new ApiError(404, `The original graphics card is no longer available.${other}`);
      throw Object.assign(new ApiError(503, `The first graphics card is not ready. Try again later.${other}`), { retry: true });
    }
    return { first, ready };
  }

  function selectCard(client, device) {
    const { first, ready } = available(client, !device);
    return device ? ready.find((r) => deviceId(r) === device) : first;
  }

  function remainingHour(key, limit, maximum, subject = 'This computer') {
    const minute = Math.floor(now() / 60000);
    const list = (spent.get(key) || []).filter((b) => b.minute > minute - 60);
    if (list.length) spent.set(key, list);
    else spent.delete(key);
    let used = list.reduce((sum, b) => sum + b.seconds, 0);
    const fits = () => maximum ? used + maximum <= limit : used < limit;
    if (fits()) return limit - used;
    let wait = 60;
    for (const b of list) {
      used -= b.seconds;
      if (fits()) {
        wait = b.minute + 60 - minute;
        break;
      }
    }
    const reason = maximum ? `${subject} needs ${maximum / 60} free GPU-minute${maximum === 60 ? '' : 's'} to start another job.`
      : `${subject} has used its ${Math.round(limit / 60)} GPU-minutes for this hour (a graphics card can work at most 60 minutes an hour).`;
    throw new ApiError(429, `${reason} Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
  }

  function checkSlot(slot, seconds) {
    const { card, key, maximum, blender } = slot;
    const multi = multiEnabled();
    let reserved = maximum;
    for (const other of running) {
      if (other === slot) continue;
      if (other.card === card || (!multi && other.key === key)) {
        if (other.changing) throw new ApiError(503, 'Checking for a replacement GPU. Check the card again in a moment.');
        throw Object.assign(new ApiError(503, 'Your last GPU job is still running. Try again when it is done.'), { retry: true });
      }
      if (other.key === key) reserved += other.maximum;
    }
    // A single non-preview job may use the last seconds, but reserve its full possible
    // time against parallel jobs if multi-GPU is switched on while it is running.
    const needed = multi || blender ? maximum : 0;
    const remaining = remainingHour(key, seconds, needed);
    if (card !== key) remainingHour(card, HOUR_S, needed, 'This graphics card');
    if (multi && reserved > remaining) {
      throw Object.assign(new ApiError(429, 'Other jobs have reserved this computer\'s GPU time. Try again when they finish.'), { retry: true });
    }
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

  // The desktop and guest must not be able to run separate jobs on the same rental.
  async function withSlot(rental, where, work) {
    const { key, seconds } = budget(rental);
    // A single job slot does not let the default card borrow another card's hour.
    const card = cardKey(rental);
    const blender = where === '/blender';
    const slot = { card, key, blender, maximum: blender ? MAX_PREVIEW_SECONDS : MAX_GPU_SECONDS };
    checkSlot(slot, seconds);
    running.add(slot);
    try {
      const result = await work((current) => {
        const live = budget(current);
        if (live.key !== key) throw new ApiError(404, 'That graphics card is no longer available to this computer.');
        checkSlot(slot, live.seconds);
      });
      if (!result && where === '/blender') return null; // cancelled the desktop file chooser
      spend(key, result.gpuSeconds);
      if (card !== key) spend(card, result.gpuSeconds);
      return result;
    } finally {
      running.delete(slot);
    }
  }

  function checkPrice(rental, price, action) {
    if (!Number.isFinite(price) || price !== describe(rental).price) {
      throw new ApiError(400, `The GPU price changed. Review the price before ${action}.`);
    }
  }

  function checkPreview(rental, backend) {
    if (!runBlender || !isReady(rental) || !BLENDER_BACKENDS.includes(backend) || describe(rental).blender !== backend) {
      throw new ApiError(404, BLENDER_OFF);
    }
  }

  async function answer(client, { method, lines, rest }, where, device) {
    if (method === 'GET' && where === '/devices') {
      sendJson(client, 200, available(client).ready.map((r) => {
        const { name, price, blender } = describe(r);
        return { id: deviceId(r), name, price, ...(runBlender && blender ? { blender } : {}) };
      }));
      return;
    }
    if (method === 'GET' && (where === '/' || where === '/info')) {
      const { first, ready } = available(client, true);
      sendText(client, first ? 200 : 404, infoText(first && describe(first), ready.length));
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
    checkPaid(method, where, headers, device);
    let length = 0;
    if (where === '/blender' && (!device || !runBlender)) throw new ApiError(404, 'Choose a Blender preview card with python3 fcgpu.py devices.');
    if (where === '/run' || where === '/blender') {
      if (/chunked/i.test(headers['transfer-encoding'] || '')) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      length = Number(headers['content-length']);
      if (!Number.isInteger(length) || length < 2) throw new ApiError(411, 'Send the program with a Content-Length (fcgpu.py does).');
      if (where === '/blender' && length > MAX_PREVIEW_BODY) throw new ApiError(413, 'A Blender preview can have at most 8,192 triangles.');
      if (length > MAX_BODY) throw new ApiError(413, 'That job is too big: at most 32 MB of buffers.');
    }
    // Select and reserve before reading up to 48 MiB. Older servers refuse a device path instead of billing card one.
    const rental = selectCard(client, device);
    const missing = 'That graphics card is not available to this computer. Run python3 fcgpu.py devices to check.';
    if (!rental) throw new ApiError(404, device ? missing : infoText(null));
    const id = deviceId(rental);
    if (where === '/blender' && !describe(rental).blender) throw new ApiError(404, BLENDER_OFF);
    const r = await withSlot(rental, where, async (recheck) => {
      if (where === '/speedtest' || where === '/fractal') return runDemo(rental, where.slice(1));
      let body;
      try {
        body = JSON.parse((await readBody(client, rest, length)).toString('utf8'));
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new ApiError(400, 'The job must be JSON (see fcgpu.py).');
      }
      if (body?.device !== undefined) throw new ApiError(400, 'Select a graphics card with /devices/<id>/run, not in the job.');
      const current = selectCard(client, device);
      if (!current || deviceId(current) !== id || client.destroyed) throw new ApiError(404, missing);
      recheck(current);
      if (where === '/blender') {
        if (typeof body?.mesh !== 'string' || Object.keys(body).some((k) => !['mesh', 'backend', 'price'].includes(k))) {
          throw new ApiError(400, 'Send only a Blender mesh, backend and price.');
        }
        checkPrice(current, body.price, 'rendering');
        const scene = Buffer.from(body.mesh, 'base64');
        if (scene.toString('base64') !== body.mesh) throw new ApiError(400, 'The Blender mesh must be base64 text.');
        try {
          checkScene(scene);
        } catch (e) {
          throw new ApiError(400, e.message);
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        // The proxy leaves requests paused and allows half-open sockets. The preview
        // client keeps its write side open until the picture arrives.
        client.once('end', stop);
        client.once('close', stop);
        client.resume();
        try {
          checkPreview(current, body.backend);
          return await runBlender(current, body.backend, () => scene, { signal: controller.signal });
        } finally {
          client.off('end', stop);
          client.off('close', stop);
        }
      }
      if (body?.price !== undefined) checkPrice(current, body.price, 'running the program');
      return runJob(current, jobOf(body));
    });
    if (where === '/speedtest') {
      const cost = r.payWith === 'cash_hours' ? 'paid with Bonus hours' : `estimated ${r.credits} credits`;
      sendText(client, 200, `${r.text}\n(${r.gpuSeconds.toFixed(2)} GPU-seconds, ${cost})`);
    } else if (where === '/fractal') {
      const png = Buffer.from(String(r.image || '').replace(/^data:image\/png;base64,/, ''), 'base64');
      if (!png.length) throw new ApiError(502, 'The graphics card sent no picture.');
      send(client, 200, 'image/png', png);
    } else {
      const data = where === '/blender' ? { png: r.image.slice('data:image/png;base64,'.length) }
        : { outputs: r.outputs.map((b) => Buffer.from(b).toString('base64')) };
      sendJson(client, 200, { ok: true, ...data, text: r.text, gpu_seconds: r.gpuSeconds, credits: r.credits, pay_with: r.payWith });
    }
  }

  async function handle(client, req) {
    client.setTimeout(ANSWER_MS, () => client.destroy());
    const url = new URL(req.target);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const selected = /^\/devices\/(g[0-9a-f]{24})(\/(?:run|speedtest|fractal|blender))$/.exec(pathname);
    const where = selected ? selected[2] : pathname;
    try {
      if (pathname.startsWith('/devices/') && !selected) throw new ApiError(404, 'Use a graphics card ID from python3 fcgpu.py devices.');
      if (PAID[where] && url.searchParams.has('device')) throw new ApiError(400, 'Select a graphics card with /devices/<id> in the path.');
      await answer(client, req, where, selected?.[1]);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : e.retry ? 503 : 502;
      if (!(e instanceof ApiError)) log(`${req.method} ${String(req.target).slice(0, 80)}: ${e.message}`);
      const message = String(e.message || 'That did not work.');
      if (req.method === 'POST' && (where === '/run' || where === '/blender')) sendJson(client, status, { ok: false, error: message, retry: !!e.retry });
      else sendText(client, status, message);
    }
  }
  // Reserve before asking the hub: no upload, job or second search can start halfway through a switch.
  handle.whenIdle = async (rental, work) => {
    const slot = { card: cardKey(rental), changing: true };
    if ([...running].some((other) => other.card === slot.card)) return;
    running.add(slot);
    try {
      await work();
    } finally {
      running.delete(slot);
    }
  };
  handle.runDemo = (rental, demo) => withSlot(rental, `/${demo}`, () => runDemo(rental, demo));
  handle.renderBlender = (rental, backend, readScene, requestId, signal) => withSlot(rental, '/blender', (recheck) => {
    checkPreview(rental, backend);
    return runBlender(rental, backend, async (stop = signal) => {
      const scene = await readScene(stop);
      if (scene) {
        checkPreview(rental, backend);
        recheck(rental);
      }
      return scene;
    }, { requestId, signal });
  });
  return handle;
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

module.exports = { createGpuApi, GPU_HOST: HOST, jobOf, deviceId };
