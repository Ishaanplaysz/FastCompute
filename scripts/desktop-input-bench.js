'use strict';
// node scripts\desktop-input-bench.js [--click-to-pixel]  (installed deps or read-only Windows dev cache).
// Real desktop.html + noVNC, synthetic canvas mouse, wheel and key events, one loopback RFB 3.8 fixture.
// One monotonic clock in the Electron main process: submit a renderer task -> decode its input
// packet at the fixture. Includes test IPC/scheduling, DOM dispatch, noVNC and local WebSocket;
// excludes hardware/OS mouse capture, a remote tunnel, guest handling, frame encoding and display.
// Optional clicks also exercise the return path to the visible canvas, not physical screen scanout.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');

if (!process.env.NODE_PATH && process.env.LOCALAPPDATA) {
  process.env.NODE_PATH = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules');
}
require('node:module')._initPaths(); // Electron doesn't pick up NODE_PATH on its own.

const WIDTH = 1600, HEIGHT = 900, FIRST_X = 20, LAST_X = 32;
const WARMUP = 5, SAMPLES_PER_BLOCK = 50;
const CLICK_TO_PIXEL = process.argv.includes('--click-to-pixel');

// Keep even Chromium's on-disk state off real profiles. The Node parent can reclaim this unique
// directory after Electron has exited on Windows, and bound a hung browser as well as a hung test.
function launch() {
  const { spawnSync } = require('node:child_process');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-input-bench-'));
  try {
    const env = { ...process.env, FC_INPUT_BENCH_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [`--user-data-dir=${profile}`, __filename];
    if (CLICK_TO_PIXEL) args.push('--click-to-pixel');
    const r = spawnSync(require('electron'), args, {
      env, windowsHide: true, timeout: 90000, stdio: 'inherit',
    });
    if (r.error) throw r.error;
    return r.status ?? 1;
  } finally {
    fs.rmSync(profile, { recursive: true, maxRetries: 10, retryDelay: 100 });
  }
}

function clickPatch(x, y, rgb) {
  const side = 8;
  const frame = Buffer.alloc(16 + side * side * 4);
  frame.writeUInt16BE(1, 2); // one Raw rectangle, RGBX as requested by noVNC
  frame.writeUInt16BE(x - side / 2, 4);
  frame.writeUInt16BE(y - side / 2, 6);
  frame.writeUInt16BE(side, 8);
  frame.writeUInt16BE(side, 10);
  frame.fill(Buffer.from([...rgb, 0]), 16);
  return frame;
}

function serveRfb(ws, onInput, onResize, onPatch, onFailure) {
  const version = Buffer.from('RFB 003.008\n');
  const init = Buffer.alloc(24); // unnamed RGB888 framebuffer; no guest, clipboard or desktop data
  init.writeUInt16BE(WIDTH);
  init.writeUInt16BE(HEIGHT, 2);
  Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0]).copy(init, 4);
  let step = 0, pending = Buffer.alloc(0);
  let advertised = false, patchPending = false;
  function size(width, height, reply) {
    const frame = Buffer.alloc(36);
    frame.writeUInt16BE(1, 2); // one ExtendedDesktopSize rectangle, one screen
    frame.writeUInt16BE(reply ? 1 : 0, 4);
    frame.writeUInt16BE(width, 8);
    frame.writeUInt16BE(height, 10);
    frame.writeInt32BE(-308, 12);
    frame[16] = 1;
    frame.writeUInt16BE(width, 28);
    frame.writeUInt16BE(height, 30);
    ws.send(frame);
  }
  ws.on('error', onFailure);
  ws.on('message', (data) => {
    try {
      pending = Buffer.concat([pending, data]);
      while (pending.length) {
        const type = pending[0];
        let length;
        if (step < 3) length = [12, 1, 1][step];
        else if (type === 0) length = 20; // SetPixelFormat
        else if (type === 2) { // SetEncodings
          if (pending.length < 4) return;
          length = 4 + 4 * pending.readUInt16BE(2);
        } else if (type === 3) length = 10; // FramebufferUpdateRequest
        else if (type === 4) length = 8; // KeyEvent
        else if (type === 5) length = 6; // PointerEvent (no extensions negotiated)
        else if (type === 251) length = 24; // SetDesktopSize
        else throw new Error(`unexpected RFB message type ${type}`);
        if (pending.length < length) return;
        const msg = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (step === 0) {
          assert.ok(msg.equals(version), 'expected RFB 3.8');
          ws.send(Buffer.from([1, 1])); // one security type: None
        } else if (step === 1) {
          assert.equal(msg[0], 1, 'expected fixture security type');
          ws.send(Buffer.alloc(4)); // SecurityResult: OK
        } else if (step === 2) {
          assert.equal(msg[0], 1, 'expected shared ClientInit');
          ws.send(init);
        } else if (type === 3 && !advertised) {
          advertised = true;
          size(WIDTH, HEIGHT, false);
        } else if (type === 3 && patchPending) {
          // noVNC requests another update after flipping Raw pixels to its visible canvas.
          // Use that as a cue for one readback, not as proof that the pixel changed.
          patchPending = false;
          onPatch();
        } else if (type === 251) {
          const width = msg.readUInt16BE(2), height = msg.readUInt16BE(4);
          assert.equal(msg[6], 1);
          assert.equal(msg.readUInt16BE(16), width);
          assert.equal(msg.readUInt16BE(18), height);
          onResize([width, height]);
          size(width, height, true);
        } else if (type === 4) {
          onInput([msg.readUInt32BE(4), msg[1]]);
        } else if (type === 5) {
          const xyMask = [msg.readUInt16BE(2), msg.readUInt16BE(4), msg[1]];
          const rgb = onInput(xyMask);
          if (rgb && xyMask[2] === 1) {
            patchPending = true;
            ws.send(clickPatch(xyMask[0], xyMask[1], rgb));
          }
        }
        if (step < 3) step++;
      }
    } catch (e) {
      onFailure(e);
    }
  });
  ws.send(version);
}

// Runs in the sandboxed renderer. Do not call noVNC internals, patch its timer or replace its WS.
function prepareInput(width, height, firstX, lastX) {
  const canvas = document.querySelector('#screen canvas');
  const r = canvas.getBoundingClientRect();
  if (r.width !== width || r.height !== height) throw new Error(`unexpected canvas size ${r.width}x${r.height}`);
  const emit = (type, x, y, buttons) => canvas.dispatchEvent(new MouseEvent(type, {
    view: window, bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, button: 0, buttons,
  }));
  window.inputBurst = (y) => {
    for (let x = firstX; x <= lastX; x++) emit('mousemove', x, y, 0);
  };
  window.inputButton = (y, down) => {
    const before = down ? 0 : 1;
    emit('mousemove', firstX, y, before);       // idle: goes out immediately
    emit('mousemove', firstX + 1, y, before);   // pending
    emit(down ? 'mousedown' : 'mouseup', lastX, y, down ? 1 : 0);
  };
  window.inputClick = (x, y) => {
    emit('mousedown', x, y, 1);
    emit('mouseup', x, y, 0);
  };
  window.inputControl = (type, x, y) => {
    if (type === 'keydown' || type === 'keyup') {
      canvas.dispatchEvent(new KeyboardEvent(type, { key: 'w', code: 'KeyW', bubbles: true, cancelable: true }));
    } else if (type === 'wheel') {
      canvas.dispatchEvent(new WheelEvent(type, {
        clientX: r.left + x, clientY: r.top + y, deltaY: 100, bubbles: true, cancelable: true,
      }));
    } else {
      emit(type, x, y, type === 'mouseup' ? 0 : 1);
    }
  };
  window.inputOrder = (y, disconnect) => {
    const ctrl = (type) => canvas.dispatchEvent(new KeyboardEvent(type, {
      key: 'Control', code: 'ControlLeft', location: 1, bubbles: true, cancelable: true,
    }));
    ctrl('keydown');
    window.inputClick(firstX, y);
    ctrl('keyup');
    emit('mousedown', firstX, y, 1);
    emit('mousemove', firstX, y, 1);
    emit('mousemove', lastX, y, 1);
    window.inputControl('keydown');
    if (disconnect) window.fcDesktop.disconnect();
    else window.dispatchEvent(new Event('blur'));
    if (document.captureElement) throw new Error('mouse still captured after leaving the desktop');
  };
  window.pixelAt = (x, y) => {
    const px = Math.floor(x * canvas.width / r.width);
    const py = Math.floor(y * canvas.height / r.height);
    return [...canvas.getContext('2d').getImageData(px, py, 1, 1).data];
  };
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (q) => Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(2));
  return { p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) };
}

async function benchmark() {
  const { app, BrowserWindow, protocol, net } = require('electron');
  const { registerSchemes, handleProtocol, resolveRequest } = require('../app/main/protocol');
  const { WebSocketServer } = require('ws');
  const profile = process.env.FC_INPUT_BENCH_PROFILE;
  assert.ok(profile && app.commandLine.getSwitchValue('user-data-dir') === profile,
    'run with node scripts\\desktop-input-bench.js to use an isolated temporary Electron profile');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  registerSchemes(protocol);
  const pins = require('../package.json');
  const novnc = JSON.parse(fs.readFileSync(resolveRequest('fc://app/vendor/novnc/package.json'), 'utf8')).version;
  assert.equal(novnc, pins.dependencies['@novnc/novnc']);
  assert.equal(process.versions.electron, pins.devDependencies.electron);
  const viewerSha256 = crypto.createHash('sha256')
    .update(fs.readFileSync(resolveRequest('fc://app/js/desktop-frame.js'))).digest('hex');
  const route = `/${crypto.randomUUID()}`;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: route, maxPayload: 65536, perMessageDeflate: false });
  const signal = new EventEmitter(), wire = [], sizes = [];
  let win, timer, clickColor, stage = 'starting the fixture';
  const fail = (e) => signal.emit('failure', e);
  const failure = new Promise((_, reject) => {
    signal.once('failure', reject);
    timer = setTimeout(() => fail(new Error(`desktop input benchmark timed out (60 s) while ${stage}`)), 60000);
  });
  wss.on('error', fail);
  wss.on('connection', (ws) => serveRfb(ws, (fields) => {
    wire.push({ fields, at: performance.now() });
    signal.emit('input');
    return clickColor;
  }, (size) => sizes.push(size), () => signal.emit('patch'), fail));

  async function measure() {
    await once(wss, 'listening');
    const url = `ws://127.0.0.1:${wss.address().port}${route}`;
    stage = 'starting Electron';
    await app.whenReady();
    handleProtocol(protocol, net);
    win = new BrowserWindow({
      show: false, useContentSize: true, width: WIDTH, height: HEIGHT,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    win.setMenu(null);
    win.setContentSize(WIDTH, HEIGHT);
    win.webContents.on('render-process-gone', (_, details) => fail(new Error(`renderer exited: ${details.reason}`)));
    win.webContents.on('console-message', (details) => {
      if (details.level === 'error') fail(new Error(`viewer: ${details.message}`));
    });
    win.webContents.on('did-fail-load', (_, code, desc) => fail(new Error(`viewer: ${code} ${desc}`)));
    const js = (code) => win.webContents.executeJavaScript(code);
    const rows = { standard: [], fast: [], privateFastView: [] };
    const clicks = { standard: [], fast: [], privateFastView: [] };
    const controls = { standard: {}, fast: {}, privateFastView: {} };
    let consumed = 0;
    async function record(code, expected, burst = false) {
      stage = `measuring ${code} (packet ${consumed})`;
      assert.equal(wire.length, consumed, 'unexpected late/stale input');
      const start = performance.now(); // Same clock as serveRfb. Never subtract clocks across processes.
      await js(code);
      const deadline = AbortSignal.timeout(3000);
      const last = expected.at(-1);
      while (wire.length === consumed || !last.every((v, i) => wire.at(-1).fields[i] === v)) {
        try {
          await once(signal, 'input', { signal: deadline });
        } catch (e) {
          if (!deadline.aborted) throw e;
          throw new Error(`timed out waiting for ${code}: received ${JSON.stringify(wire.slice(consumed).map((p) => p.fields))}`);
        }
      }
      const packets = wire.slice(consumed);
      const order = `RFB wire order for ${code}`;
      if (burst) {
        // A burst can span a throttle interval. Count through the final point, not just the second packet.
        assert.deepEqual(packets[0].fields, expected[0], order);
        for (let i = 1; i < packets.length; i++) {
          const [x, y, mask] = packets[i].fields;
          assert.ok(x > packets[i - 1].fields[0] && x <= last[0] && y === last[1] && mask === last[2], order);
        }
      } else {
        assert.deepEqual(packets.map((p) => p.fields), expected, order);
      }
      consumed += packets.length;
      return [packets[0].at - start, packets.at(-1).at - start];
    }
    stage = 'loading desktop.html';
    win.webContents.once('dom-ready', () => { stage = 'waiting for viewer dependencies'; });
    await win.loadURL('fc://app/desktop.html');
    // Real reconnects reuse the frame. Wait for noVNC's asynchronous codec probe once.
    stage = 'initializing noVNC';
    const until = performance.now() + 10000;
    while (!await js('typeof window.fcDesktop?.connect === "function"')) {
      if (performance.now() > until) throw new Error('desktop.html did not initialize its viewer');
      await sleep(20);
    }
    for (const mode of ['standard', 'fast', 'privateFastView', 'privateFastView', 'fast', 'standard']) {
      const fast = mode === 'fast';
      stage = `connecting ${mode}`;
      await js(`new Promise((resolve, reject) => window.fcDesktop.connect(${JSON.stringify(url)}, e => {
        if (e.type === 'connected') resolve(true);
        else reject(new Error('fixture connection: ' + e.type + ' ' + (e.reason || '')));
      }, ${fast}))`);
      await js(`(${prepareInput})(${WIDTH}, ${HEIGHT}, ${FIRST_X}, ${LAST_X})`);
      async function resize(on, expected) {
        stage = `resizing ${mode} to ${expected.join('x')}`;
        const count = sizes.length;
        assert.equal(await js(`window.fcDesktop.setFastView(${on})`), true);
        const deadline = performance.now() + 5000;
        for (;;) {
          const [w, h, cw, ch] = await js(`(() => {
            const c = document.querySelector('#screen canvas');
            return [c.width, c.height, c.clientWidth, c.clientHeight];
          })()`);
          if (w === expected[0] && h === expected[1] && cw === WIDTH && ch === HEIGHT) break;
          if (performance.now() > deadline) throw new Error(`resize stalled at ${w}x${h} in ${cw}x${ch}`);
          await sleep(25);
        }
        assert.deepEqual(sizes.slice(count), [expected], 'the guest received one request, not a local CSS resize');
      }
      if (mode === 'privateFastView') await resize(true, [960, 540]);
      const xy = (x, y) => mode === 'privateFastView' ? [Math.floor(x * 0.6), Math.floor(y * 0.6)] : [x, y];
      for (let i = 0; i < WARMUP + SAMPLES_PER_BLOCK; i++) {
        const y = 40 + i;
        await sleep(30); // longer than all motion timers
        const [idle, latest] = await record(`inputBurst(${y})`, [[...xy(FIRST_X, y), 0], [...xy(LAST_X, y), 0]], true);
        if (i >= WARMUP) rows[mode].push({ idle, latest, gap: latest - idle });
      }
      for (const down of [true, false]) {
        const y = down ? 130 : 140, oldMask = down ? 0 : 1, newMask = down ? 1 : 0;
        // noVNC flushes a pending move at the button's NEW coordinates with the OLD mask first.
        await sleep(30);
        await record(`inputButton(${y},${down})`, [[...xy(FIRST_X, y), oldMask], [...xy(LAST_X, y), oldMask], [...xy(LAST_X, y), newMask]]);
      }
      await sleep(30);
      assert.equal(wire.length, consumed, 'button release left a stale pointer timer');
      // Keep W held through a drag. Each action has its own timestamp and exact wire assertion.
      for (let i = 0; i < WARMUP + SAMPLES_PER_BLOCK; i++) {
        const y = 160 + i;
        for (const [type, x, expected] of [
          ['keydown', 0, [[119, 1]]],
          ['mousedown', FIRST_X, [[...xy(FIRST_X, y), 1]]],
          ['mousemove', LAST_X, [[...xy(LAST_X, y), 1]]],
          ['mouseup', LAST_X, [[...xy(LAST_X, y), 0]]],
          ['keyup', 0, [[119, 0]]],
          ['wheel', LAST_X, [[...xy(LAST_X, y), 16], [...xy(LAST_X, y), 0]]],
        ]) {
          const [, elapsed] = await record(`inputControl('${type}',${x},${y})`, expected);
          if (i >= WARMUP) (controls[mode][type] ??= []).push(elapsed);
        }
        await sleep(20);
      }
      if (CLICK_TO_PIXEL) {
        for (let i = 0; i < WARMUP + SAMPLES_PER_BLOCK; i++) {
          await sleep(30);
          const x = 421 + 15 * i, y = 317;
          const target = xy(x, y), rgb = [32 + 3 * i, 188, 223];
          stage = `checking ${mode} click ${i} at ${x},${y}`;
          const deadline = AbortSignal.timeout(3000);
          const patch = once(signal, 'patch', { signal: deadline });
          clickColor = rgb;
          const start = performance.now();
          try {
            await Promise.all([js(`inputClick(${x},${y})`), patch]);
          } catch (e) {
            if (!deadline.aborted) throw e;
            throw new Error(`no frame while ${stage}: ${JSON.stringify(wire.slice(consumed).map((p) => p.fields))}`);
          }
          const pixel = await js(`pixelAt(${x},${y})`);
          const elapsed = performance.now() - start;
          clickColor = null;
          assert.deepEqual(wire.slice(consumed).map((p) => p.fields), [[...target, 1], [...target, 0]], stage);
          consumed += 2;
          assert.deepEqual(pixel, [...rgb, 255], `wrong canvas pixel while ${stage}`);
          if (i >= WARMUP) clicks[mode].push(elapsed);
        }
      }
      if (fast) await resize(true, [1280, 720]);
      if (mode !== 'standard') await resize(false, [WIDTH, HEIGHT]);
      // At native size: Ctrl precedes its click; the latest drag precedes W. Both
      // held inputs must be released even when the operating system never sends up.
      for (const disconnect of [false, true]) {
        await sleep(30);
        const y = disconnect ? 430 : 420;
        await record(`inputOrder(${y},${disconnect})`, [
          [65507, 1], [FIRST_X, y, 1], [FIRST_X, y, 0], [65507, 0],
          [FIRST_X, y, 1], [FIRST_X, y, 1], [LAST_X, y, 1], [119, 1], [LAST_X, y, 0], [119, 0],
        ]);
      }
    }
    const results = Object.fromEntries(Object.entries(rows).map(([key, samples]) => [key, {
      samples: samples.length,
      submitToIdleMs: stats(samples.map((s) => s.idle)),
      submitToLatestMs: stats(samples.map((s) => s.latest)),
      firstToLatestOnWireMs: stats(samples.map((s) => s.gap)),
      submitToControlMs: Object.fromEntries(Object.entries(controls[key]).map(([type, values]) => [type, stats(values)])),
      clickToVisiblePixelMs: CLICK_TO_PIXEL ? { samples: clicks[key].length, ...stats(clicks[key]) } : undefined,
    }]));
    console.log(JSON.stringify({
      electron: process.versions.electron, chromium: process.versions.chrome, novnc, viewerSha256,
      input: `${LAST_X - FIRST_X + 1} same-task DOM moves after 30 ms idle; ${WARMUP} warmups/block; ABCCBA; hidden, backgroundThrottling off`,
      clock: 'Electron main submission to last local RFB packet per action; mousemove in controls is a held drag. Not physical input-to-display.',
      clickToVisiblePixel: CLICK_TO_PIXEL ? 'Loopback only: Electron main DOM click submission to confirmed visible canvas pixel, including RFB update request and 1 px readback/IPC. Not guest, internet or physical display latency.' : undefined,
      buttonOrder: 'old mask before new mask; Ctrl before click; drag before W; blur and disconnect release both in all 6 blocks',
      sizes, results,
    }, null, 2));
    // Not a hardware SLA. Catch an ignored fastInput flag (e.g. running against a pre-change tree).
    assert.ok(results.fast.firstToLatestOnWireMs.p50 < results.standard.firstToLatestOnWireMs.p50 - 4,
      'no clear reduction in median packet spacing: check that this viewer implements fastInput, or rerun without load');
    assert.ok(results.privateFastView.firstToLatestOnWireMs.p50 < results.standard.firstToLatestOnWireMs.p50 - 2,
      'Fast view did not reduce median packet spacing on the non-direct setting');
  }
  try {
    await Promise.race([measure(), failure]);
  } finally {
    clearTimeout(timer);
    if (win) win.destroy();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
}

if (!process.versions.electron) {
  process.exitCode = launch();
} else {
  const { app } = require('electron');
  benchmark().then(
    () => app.exit(0),
    (e) => { console.error(e.stack || e); app.exit(1); },
  );
}
