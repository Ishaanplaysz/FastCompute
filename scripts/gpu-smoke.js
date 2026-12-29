'use strict';
// GPU smoke test. Runs under Electron (not plain Node):
//   $env:NODE_PATH = "$env:LOCALAPPDATA\FastCompute\dev\node_modules"
//   & "$env:LOCALAPPDATA\FastCompute\dev\node_modules\electron\dist\electron.exe" scripts\gpu-smoke.js [--all-views] [--adapters | --recovery]
// Prints info(), runs both demos, saves the fractal to %LOCALAPPDATA%\FastCompute\gpu-smoke\fractal.png.
// Then runs custom jobs (renters' own WGSL programs) on this PC's GPU: squares 1,048,576 numbers, a
// 2-pass and a 1000-pass job, program mistakes, a 32 MB job, and the same jobs once more the way the
// app does it: from an engine utility process (GpuClient -> socket -> GpuHost -> bridge -> this
// process, which plays app/main/main.js) to the GPU worker and back.
// --all-views also saves every fractal view as fractal-<n>.png.
// --adapters checks the default GPU's Windows LUID and tests each extra card through its own helper.
// On a one-card PC it tests the helper on that card, not simultaneous use of different hardware.
// --recovery crashes and then freezes the worker mid-job and checks the next job still works; it also
// runs a custom job whose one step runs far too long (Windows may reset the graphics card for it),
// expects the plain "graphics card stopped" error, and checks the next job still works.
const fs = require('node:fs');
const path = require('node:path');

const SQUARE_WGSL = `@group(0) @binding(0) var<storage, read_write> data: array<f32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x < arrayLength(&data)) {
    data[g.x] = data[g.x] * data[g.x];
  }
}
`;
const SQUARE_COUNT = 1048576;

// every pass: a = a * 2 + 1 (0 -> 1 -> 3 -> 7 ...), so the result shows how many passes ran on kept contents
const DOUBLE_WGSL = `@group(0) @binding(0) var<storage, read_write> a: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3u) {
  a[g.x] = a[g.x] * 2u + 1u;
}
`;

const TRIPLE_WGSL = `@group(0) @binding(0) var<storage, read_write> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) g: vec3u) {
  dst[g.x] = src[g.x] * 3u;
}
`;
const MB16 = 16 * 1024 * 1024;

// a[0] = loop count; every thread runs that many dependent steps
const SPIN_WGSL = `@group(0) @binding(0) var<storage, read_write> a: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let n = a[0];
  var x = g.x + 1u;
  for (var i = 0u; i < n; i = i + 1u) {
    x = x * 1664525u + 1013904223u;
  }
  a[g.x + 1u] = x;
}
`;

const u32s = (u) => new Uint32Array(u.buffer, u.byteOffset, u.byteLength / 4);
const f32s = (u) => new Float32Array(u.buffer, u.byteOffset, u.byteLength / 4);

function squareJob(count = SQUARE_COUNT) {
  const input = new Float32Array(count);
  for (let i = 0; i < count; i++) input[i] = (i % 4096) / 64 - 32; // squares are exact in f32
  return { input, job: { code: SQUARE_WGSL, workgroups: [count / 256], buffers: [{ data: new Uint8Array(input.buffer) }] } };
}

function checkSquares(input, out) {
  const got = f32s(out);
  if (got.length !== input.length) throw new Error(`squares: got ${got.length} numbers`);
  let wrong = 0;
  for (let i = 0; i < input.length; i++) if (got[i] !== input[i] * input[i]) wrong++;
  if (wrong) throw new Error(`squares: ${wrong} of ${input.length} are wrong`);
}

function tripleJob() {
  const src = new Uint32Array(MB16 / 4);
  for (let i = 0; i < src.length; i++) src[i] = i * 7919;
  return { src, job: { code: TRIPLE_WGSL, workgroups: [src.length / 256], buffers: [{ data: new Uint8Array(src.buffer), read: false }, { size: MB16 }] } };
}

function checkTriples(src, out) {
  const got = u32s(out);
  if (got.length !== src.length) throw new Error(`32 MB job: got ${got.length} numbers`);
  for (let i = 0; i < src.length; i++) {
    if (got[i] !== Math.imul(src[i], 3) >>> 0) throw new Error(`32 MB job: number ${i} is wrong`);
  }
}

function checkAll(out, value, label) {
  const got = u32s(out);
  const wrong = got.filter((v) => v !== value).length;
  if (wrong) throw new Error(`${label}: ${wrong} of ${got.length} numbers are not ${value}`);
}

// ---------------------------------------------------------------------------- engine side
// Runs inside an Electron utility process, like engine/main.js: the GPU jobs travel over a real
// socket from a GpuClient to a GpuHost, whose bridge is the real parent-port bridge.
async function engineSide() {
  const net = require('node:net');
  const { createParentPortBridge } = require('../engine/bridge');
  const { GpuHost } = require('../engine/gpu/host-gpu');
  const { GpuClient } = require('../engine/gpu/client');
  const port = process.parentPort;
  const say = (line) => port.postMessage({ type: 'smoke-log', line });
  try {
    const host = new GpuHost({ bridge: createParentPortBridge(port), log: (l) => say(`host: ${l}`) });
    const server = net.createServer((socket) => host.handle(socket, { rentalId: 'smoke-rental' }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = new GpuClient({
      openTunnel: () => new Promise((resolve, reject) => {
        const socket = net.connect(server.address().port, '127.0.0.1', () => resolve(socket));
        socket.once('error', reject);
      }),
      log: (l) => say(`client: ${l}`),
    });
    const rental = { rental_id: 'smoke-rental', epoch: 1 };

    const sq = squareJob();
    let t = Date.now();
    const r1 = await client.runJob(rental, sq.job);
    checkSquares(sq.input, r1.outputs[0]);
    say(`squared ${SQUARE_COUNT.toLocaleString('en-US')} numbers through the engine: right (${r1.text}; ${Date.now() - t} ms in all)`);

    const big = tripleJob();
    t = Date.now();
    const r2 = await client.runJob(rental, big.job);
    checkTriples(big.src, r2.outputs[0]);
    say(`32 MB job through the engine: right (${r2.text}; ${Date.now() - t} ms in all)`);
    say(`billed ${host.secondsFor('smoke-rental').toFixed(3)} GPU seconds`);
    server.close();
    port.postMessage({ type: 'smoke-done', ok: true });
  } catch (e) {
    port.postMessage({ type: 'smoke-done', ok: false, error: e.stack || e.message });
  }
}

// ---------------------------------------------------------------------------- main process side

function mainSide() {
  const { app, BrowserWindow, utilityProcess } = require('electron');
  const { createGpuRunner } = require('../app/main/gpu-runner');
  const { cleanResult, GPU_STOPPED } = require('../engine/gpu/protocol');

  const OUT = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'gpu-smoke');
  const VIEW_COUNT = 6;
  const HANG_TIMEOUT_MS = 5000;
  const adapters = process.argv.includes('--adapters');

  fs.mkdirSync(OUT, { recursive: true });
  app.setPath('userData', path.join(OUT, 'electron-data'));
  app.on('window-all-closed', () => {}); // the runner's hidden window coming and going must not quit the app

  const watchdog = setTimeout(() => {
    console.error('gpu-smoke: timed out');
    app.exit(2);
  }, 300 * 1000);

  function savePng(file, dataUrl) {
    const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
    fs.writeFileSync(file, bytes);
    return bytes.length;
  }

  async function timed(label, fn) {
    const t = Date.now();
    const r = await fn();
    console.log(`${label}: ${Date.now() - t} ms`);
    return r;
  }

  const workerWindow = () => BrowserWindow.getAllWindows()[0];

  // Breaks the worker 150 ms into a speed test, then checks the job fails and the next one works.
  async function recoveryCheck(runner, label, breakIt) {
    const job = runner.run({ demo: 'speedtest' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const win = workerWindow();
    if (!win) throw new Error('no worker window');
    breakIt(win.webContents);
    const t = Date.now();
    const outcome = await job.then(() => 'UNEXPECTEDLY SUCCEEDED', (e) => `failed as expected: ${e.message}`);
    console.log(`${label}: ${outcome} (after ${Date.now() - t} ms)`);
    if (outcome.startsWith('UNEXPECTED')) throw new Error(`${label} was not detected`);
    if (!win.isDestroyed()) throw new Error(`${label}: the broken window is still open`);
    const next = await runner.run({ demo: 'fractal', size: 256 });
    console.log(`${label}: next job OK in a new window: ${next.text}`);
  }

  async function expectError(runner, label, job, pattern) {
    const message = await runner.run(job).then(() => null, (e) => e.message);
    if (message === null) throw new Error(`${label}: the job UNEXPECTEDLY worked`);
    console.log(`${label}: ${message}`);
    if (!pattern.test(message)) throw new Error(`${label}: unexpected message`);
  }

  async function adapterChecks(runner) {
    const assert = require('node:assert/strict');
    const { listAdapters, activeLuid } = require('../app/main/gpu-adapters');
    const { createGpuPool } = require('../app/main/gpu-pool');
    const expected = squareJob(256).input;
    const probe = () => ({ type: 'custom', ...squareJob(expected.length).job });
    function checkReadback({ outputs }, label) {
      assert.equal(outputs.length, 1, `${label}: expected one output`);
      assert.ok(outputs[0] instanceof Uint8Array && outputs[0].byteLength === expected.byteLength, `${label}: bad readback`);
      checkSquares(expected, outputs[0]);
    }

    const cards = await listAdapters();
    assert.equal(new Set(cards.map((c) => c.key)).size, cards.length, 'duplicate adapter key');
    assert.equal(new Set(cards.map((c) => c.luid)).size, cards.length, 'duplicate adapter LUID');
    const gpuProcess = () => {
      const processes = app.getAppMetrics().filter((m) => m.type === 'GPU');
      assert.equal(processes.length, 1, 'expected exactly one default GPU process');
      const { pid, creationTime } = processes[0];
      assert.ok(Number.isSafeInteger(pid) && pid > 0, 'invalid GPU process ID');
      return { pid, creationTime };
    };
    const gpu = gpuProcess();
    checkReadback(await runner.run(probe()), 'default GPU');
    const luid = await activeLuid(gpu.pid);
    assert.deepEqual(gpuProcess(), gpu, 'the default GPU process changed during the probe');
    const primary = cards.find((c) => c.luid === luid);
    assert.ok(primary, `GPU PID ${gpu.pid}: LUID ${luid} does not match a hardware adapter`);
    console.log(`adapters: default GPU PID ${gpu.pid} -> LUID ${luid} -> ${primary.name} (${primary.key}); ${expected.length} squares OK`);

    const pool = createGpuPool({ app, log: (m) => console.log(`[pool] ${m}`) });
    async function expectDisabled(key, label) {
      const job = probe();
      await assert.rejects(async () => pool.run(key, job), { name: 'Error' }, `${label}: disabled route accepted a job`);
    }
    try {
      const extras = await pool.list();
      const keys = cards.filter((c) => c.luid !== luid).map((c) => c.key);
      assert.deepEqual(extras.map((c) => c.key).sort(), keys.sort(), 'expected each non-primary card exactly once');
      await expectDisabled(primary.key, 'default card in helper pool');
      if (!extras.length) {
        console.log('adapters: one-card-only; testing helper IPC with a simulated primary, not a second GPU');
        // Only substitute discovery in this test pool. The helper still checks its actual Windows GPU process.
        const placeholder = { ...primary, key: 'a0000000000000000', luid: '0,4294967293' };
        const stale = { ...primary, luid: '0,4294967294' };
        assert.notEqual(primary.key, placeholder.key);
        assert.ok(![placeholder.luid, stale.luid].includes(primary.luid));
        let candidate = primary;
        const lab = createGpuPool({
          app, listAdapters: async () => [placeholder, candidate], activeLuid: async () => placeholder.luid,
        });
        try {
          await lab.list();
          await lab.enable(primary.key);
          checkReadback(await lab.run(primary.key, probe()), 'single-card helper');
          await lab.disable(primary.key);
          candidate = stale;
          await lab.list();
          await assert.rejects(lab.enable(primary.key), /could not be verified/);
          await assert.rejects(lab.run(primary.key, probe()), /not enabled/);
          console.log(`adapters: single-card helper: ${expected.length} squares OK; stale pin refused`);
        } finally {
          await lab.close();
        }
      }
      for (const { key, name } of extras) {
        const label = `adapters: ${name} (${key})`;
        await expectDisabled(key, `${label} before enable`);
        try {
          await timed(`${label} enable`, () => pool.enable(key));
          const [main, extra] = await Promise.all([runner.run(probe()), pool.run(key, probe())]);
          checkReadback(main, 'default GPU');
          checkReadback(extra, label);
          assert.deepEqual(gpuProcess(), gpu, 'the default GPU process changed during the jobs');
        } finally {
          await pool.disable(key);
        }
        await expectDisabled(key, `${label} after disable`);
        console.log(`${label}: ${expected.length} squares OK; disabled route refused`);
      }
    } finally {
      await pool.close();
    }
  }

  async function customChecks(runner) {
    const sq = squareJob();
    const r = await timed('custom: square 1,048,576 numbers', () => runner.run({ type: 'custom', ...sq.job }));
    checkSquares(sq.input, r.outputs[0]);
    console.log(`custom: squares are right | ${r.text} | gpuSeconds ${r.gpuSeconds.toFixed(4)}`);

    const two = await runner.run({ type: 'custom', code: DOUBLE_WGSL, workgroups: [16], passes: 2, buffers: [{ size: 4096 }] });
    checkAll(two.outputs[0], 3, '2 passes');
    console.log(`custom: 2 passes kept the buffer between passes (all 3) | ${two.text}`);

    const many = await timed('custom: 1000 passes', () => runner.run({ type: 'custom', code: DOUBLE_WGSL, workgroups: [16], passes: 1000, buffers: [{ size: 4096 }] }));
    checkAll(many.outputs[0], 0xffffffff, '1000 passes');
    console.log(`custom: 1000 passes right | ${many.text}`);

    const broken = DOUBLE_WGSL.replace('a[g.x] * 2u + 1u;', 'a[g.x] * 2u + 1u');
    await expectError(runner, 'custom: missing ;', { type: 'custom', code: broken, workgroups: [1], buffers: [{ size: 256 }] }, /^Your GPU program has a mistake on line \d+: /);
    const unknown = DOUBLE_WGSL.replace('a[g.x] * 2u + 1u;', 'b[g.x] * 2u + 1u;');
    await expectError(runner, 'custom: unknown name', { type: 'custom', code: unknown, workgroups: [1], buffers: [{ size: 256 }] }, /^Your GPU program has a mistake on line 5: /);
    const wrongBinding = DOUBLE_WGSL.replace('@binding(0)', '@binding(1)');
    await expectError(runner, 'custom: wrong binding', { type: 'custom', code: wrongBinding, workgroups: [1], buffers: [{ size: 256 }] }, /does not match its buffers/);
    const readOnly = DOUBLE_WGSL.replace('read_write', 'read').replace('a[g.x] = a[g.x] * 2u + 1u;', '_ = a[g.x];');
    await expectError(runner, 'custom: read-only buffer', { type: 'custom', code: readOnly, workgroups: [1], buffers: [{ size: 256 }] }, /var<storage, read_write>/);
    const noMain = DOUBLE_WGSL.replace('fn main', 'fn start');
    await expectError(runner, 'custom: no main', { type: 'custom', code: noMain, workgroups: [1], buffers: [{ size: 256 }] }, /function called main/);
    await expectError(runner, 'custom: 9 buffers', { type: 'custom', code: DOUBLE_WGSL, workgroups: [1], buffers: Array(9).fill({ size: 4 }) }, /at most 8 buffers/);

    const big = tripleJob();
    const r3 = await timed('custom: 32 MB job (16 MB in, 16 MB out)', () => runner.run({ type: 'custom', ...big.job }));
    checkTriples(big.src, r3.outputs[0]);
    console.log(`custom: 32 MB job right | ${r3.text}`);
  }

  // The jobs again, from an engine utility process; this process answers its bridge calls like
  // handleBridge in app/main/main.js does.
  function engineHop(runner) {
    return new Promise((resolve, reject) => {
      const child = utilityProcess.fork(__filename, [], { serviceName: 'gpu-smoke engine', stdio: 'pipe' });
      child.stdout.on('data', (d) => console.log(`[engine] ${String(d).trim()}`));
      child.stderr.on('data', (d) => console.log(`[engine] ${String(d).trim()}`));
      let done = false;
      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'bridge') {
          const work = msg.op === 'gpuRun' ? runner.run(msg.args) : Promise.reject(new Error(`unexpected bridge call ${msg.op}`));
          work.then(
            (result) => child.postMessage({ type: 'bridge-result', id: msg.id, result: result ?? null }),
            (err) => child.postMessage({ type: 'bridge-result', id: msg.id, error: err.message || String(err) }),
          );
        } else if (msg.type === 'smoke-log') {
          console.log(`[engine] ${msg.line}`);
        } else if (msg.type === 'smoke-done') {
          done = true;
          child.kill();
          if (msg.ok) resolve();
          else reject(new Error(`engine side: ${msg.error}`));
        }
      });
      child.on('exit', (code) => {
        if (!done) reject(new Error(`the engine process stopped (${code})`));
      });
    });
  }

  // A custom job whose one step runs far too long must give the plain error, and the next job must work.
  // Uses its own runner with the app's real time limits.
  async function customRecovery() {
    const runner = createGpuRunner({ log: (m) => console.log(`[runner] ${m}`) });
    try {
      await customRecoverySteps(runner);
    } finally {
      runner.close();
    }
  }

  async function customRecoverySteps(runner) {
    const spin = (loops, groups) => {
      const a = new Uint32Array(groups * 64 + 1);
      a[0] = loops;
      return { type: 'custom', code: SPIN_WGSL, workgroups: [groups], buffers: [{ data: new Uint8Array(a.buffer), read: false }] };
    };
    // measure the speed, then aim one step at about 20 s (Windows resets a GPU after about 2 s)
    let loops = 1 << 18;
    let r = await runner.run(spin(loops, 256));
    while (r.gpuSeconds < 0.05 && loops < 2 ** 30) {
      loops *= 8;
      r = await runner.run(spin(loops, 256));
    }
    const perSecond = (loops * 256 * 64) / r.gpuSeconds;
    const total = perSecond * 20;
    const bigLoops = Math.min(2 ** 32 - 1, Math.ceil(total / (256 * 64)));
    const groups = Math.min(65535, Math.max(256, Math.ceil(total / (bigLoops * 64))));
    console.log(`custom recovery: ${(perSecond / 1e9).toFixed(1)} billion steps/s measured; one step of ${bigLoops.toLocaleString('en-US')} loops x ${(groups * 64).toLocaleString('en-US')} threads (about ${((bigLoops * groups * 64) / perSecond).toFixed(0)} s)`);
    const t = Date.now();
    const message = await runner.run(spin(bigLoops, groups)).then(() => null, (e) => e.message);
    console.log(`custom recovery: after ${Date.now() - t} ms: ${message === null ? 'UNEXPECTEDLY FINISHED' : message}`);
    if (message !== GPU_STOPPED) throw new Error('custom recovery: expected the plain graphics card stopped message');
    const sq = squareJob();
    const t2 = Date.now();
    const next = await runner.run({ type: 'custom', ...sq.job }).catch((e) => e);
    if (next instanceof Error) {
      console.log(`custom recovery: next job FAILED after ${Date.now() - t2} ms: ${next.message}`);
      // find out whether a new GPU process would have helped
      const gpuProcess = app.getAppMetrics().find((m) => m.type === 'GPU');
      if (gpuProcess) {
        process.kill(gpuProcess.pid);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const again = await runner.run({ type: 'custom', ...sq.job }).then((r) => `OK: ${r.text}`, (e) => `failed: ${e.message}`);
        console.log(`custom recovery: after ending the GPU process, the job ${again}`);
      }
      throw new Error('custom recovery: the next job did not work');
    }
    checkSquares(sq.input, next.outputs[0]);
    console.log(`custom recovery: next job OK after ${Date.now() - t2} ms: ${next.text}`);
  }

  async function main() {
    await app.whenReady();
    if (adapters) {
      if (process.platform !== 'win32' || app.isPackaged) throw new Error('--adapters requires Windows development Electron');
      if (process.argv.includes('--recovery')) throw new Error('Run --adapters separately from --recovery');
      for (const flag of ['use-adapter-luid', 'ignore-gpu-blocklist', 'enable-unsafe-webgpu']) {
        if (app.commandLine.hasSwitch(flag)) throw new Error(`Run --adapters without --${flag}`);
      }
    }
    console.log(`electron ${process.versions.electron}, chrome ${process.versions.chrome}`);
    const runner = createGpuRunner({
      log: (m) => console.log(`[runner] ${m}`),
      jobTimeoutMs: process.argv.includes('--recovery') ? HANG_TIMEOUT_MS : undefined,
    });
    try {
      const info = await timed('info (incl. window start)', () => runner.info());
      console.log('info:', JSON.stringify(info));
      if (!info.supported) throw new Error('WebGPU is not supported here');

      const fractal = await timed('fractal job', () => runner.run({ demo: 'fractal', view: 1 }));
      const size = savePng(path.join(OUT, 'fractal.png'), fractal.image);
      console.log(`fractal: ${fractal.text} | gpuSeconds ${fractal.gpuSeconds.toFixed(3)} | png ${(size / 1024).toFixed(0)} KB, data URL ${(fractal.image.length / 1024).toFixed(0)} KB`);

      const again = await timed('fractal job (warm)', () => runner.run({ demo: 'fractal' }));
      console.log(`fractal: ${again.text} | gpuSeconds ${again.gpuSeconds.toFixed(3)}`);

      const speed = await timed('speedtest job', () => runner.run({ demo: 'speedtest' }));
      console.log(`speedtest: ${speed.text} | gpuSeconds ${speed.gpuSeconds.toFixed(3)}`);

      // the real results must pass the same checks the GPU tunnel applies on both sides
      cleanResult(fractal, 'fractal');
      cleanResult(speed, 'speedtest');
      if (!/^Drew a 768\u00d7768 fractal \(.+\) in \d+\.\d\d seconds$/.test(fractal.text)) throw new Error(`odd fractal text: ${JSON.stringify(fractal.text)}`);
      if (!/^Your GPU did [\d,]+ billion math steps per second$/.test(speed.text)) throw new Error(`odd speedtest text: ${JSON.stringify(speed.text)}`);
      console.log('wire-protocol and text checks: OK');
      fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({
        info,
        fractal: { text: fractal.text, gpuSeconds: fractal.gpuSeconds, dataUrlChars: fractal.image.length },
        speedtest: speed,
      }, null, 2));

      await runner.run({ demo: 'nope' }).then(
        () => console.log('bad job: UNEXPECTEDLY ACCEPTED'),
        (e) => console.log(`bad job rejected: ${e.message}`),
      );

      await customChecks(runner);
      await timed('custom jobs through an engine process', () => engineHop(runner));
      if (adapters) await adapterChecks(runner);

      if (process.argv.includes('--all-views')) {
        for (let view = 0; view < VIEW_COUNT; view++) {
          const r = await runner.run({ demo: 'fractal', view });
          const bytes = savePng(path.join(OUT, `fractal-${view}.png`), r.image);
          console.log(`view ${view}: ${r.text} | png ${(bytes / 1024).toFixed(0)} KB`);
        }
      }

      if (process.argv.includes('--recovery')) {
        await recoveryCheck(runner, 'crash', (wc) => wc.forcefullyCrashRenderer());
        await recoveryCheck(runner, 'hang', (wc) => {
          wc.executeJavaScript('for (;;) {}').catch(() => {});
        });
        runner.close();
        await customRecovery();
      }
      console.log(`webgpu feature status: ${app.getGPUFeatureStatus().webgpu}`);
    } finally {
      runner.close();
    }
  }

  main().then(
    () => {
      clearTimeout(watchdog);
      console.log('gpu-smoke: OK');
      app.exit(0);
    },
    (e) => {
      clearTimeout(watchdog);
      console.error(`gpu-smoke: FAILED: ${e.stack || e.message}`);
      app.exit(1);
    },
  );
}

if (process.parentPort) engineSide();
else mainSide();