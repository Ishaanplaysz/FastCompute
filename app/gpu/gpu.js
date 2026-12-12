'use strict';
// Hidden GPU worker page: runs the predefined WebGPU compute demos, and renters' own WGSL programs
// (custom jobs), for app/main/gpu-runner.js. No Node and no network here (CSP default-src 'none');
// jobs arrive through window.fcGpu (preload.js), their bytes as Uint8Arrays.
// The demos keep every GPU submission short (well under Windows' 2 s GPU watchdog), so they never
// freeze the graphics driver. A custom job's step can be too long; then the device is lost and the
// job fails with { stopped: true }, which the engine's GPU host counts per rental.
(() => {
  const BAND_ROWS = 64; // fractal rows per dispatch

  const FRACTAL_WGSL = /* wgsl */ `
struct Params {
  center: vec2f,
  scale: f32,      // half the image height, in complex-plane units
  maxIter: u32,
  size: vec2u,
  rowOffset: u32,
  samples: u32,    // anti-aliasing samples per axis
  palette: vec4f,  // xyz = colour phase, w = colour bands per iteration
}

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> pixels: array<u32>;

fn inMainBulbs(c: vec2f) -> bool {
  let x = c.x - 0.25;
  let q = x * x + c.y * c.y;
  if (q * (q + x) <= 0.25 * c.y * c.y) { return true; }
  let x2 = c.x + 1.0;
  return x2 * x2 + c.y * c.y <= 0.0625;
}

fn shade(c: vec2f) -> vec3f {
  if (inMainBulbs(c)) { return vec3f(0.0); }
  var z = vec2f(0.0);
  var m2 = 0.0;
  var i = 0u;
  loop {
    if (i >= P.maxIter) { return vec3f(0.0); }
    z = vec2f(z.x * z.x - z.y * z.y, 2.0 * z.x * z.y) + c;
    m2 = dot(z, z);
    if (m2 > 65536.0) { break; }
    i = i + 1u;
  }
  // smooth (continuous) iteration count, then a cosine colour palette
  let sn = f32(i) - log2(log2(m2)) + 4.0;
  return 0.5 + 0.5 * cos(6.2831853 * (P.palette.w * sn + P.palette.xyz));
}

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let y = gid.y + P.rowOffset;
  if (gid.x >= P.size.x || y >= P.size.y) { return; }
  let step = 2.0 * P.scale / f32(P.size.y);
  let half = 0.5 * vec2f(P.size);
  let n = max(P.samples, 1u);
  var col = vec3f(0.0);
  for (var sy = 0u; sy < n; sy = sy + 1u) {
    for (var sx = 0u; sx < n; sx = sx + 1u) {
      let o = (vec2f(f32(sx), f32(sy)) + 0.5) / f32(n);
      let p = vec2f(f32(gid.x), f32(y)) + o - half;
      col = col + shade(P.center + vec2f(p.x, -p.y) * step);
    }
  }
  col = col / f32(n * n);
  pixels[y * P.size.x + gid.x] = pack4x8unorm(vec4f(col, 1.0));
}
`;

  // Every invocation runs `loops` rounds of 32 independent vec4 multiply-adds (= 256 math steps per
  // round). Written as a * m + k: on this Electron build that measured ~1.7x faster than WGSL fma().
  const SPEED_WGSL = /* wgsl */ `
struct Params {
  loops: u32,
  mul: f32,
  add: f32,
  pad: f32,
}

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> sink: array<vec4f>;

@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let s = f32(gid.x & 1023u) * 0.0001;
  var a0 = vec4f(s, s + 0.01, s + 0.02, s + 0.03);
  var a1 = a0 + 0.1;
  var a2 = a0 + 0.2;
  var a3 = a0 + 0.3;
  var a4 = a0 + 0.4;
  var a5 = a0 + 0.5;
  var a6 = a0 + 0.6;
  var a7 = a0 + 0.7;
  let m = vec4f(P.mul);
  let k = vec4f(P.add);
  for (var i = 0u; i < P.loops; i = i + 1u) {
    a0 = a0 * m + k; a1 = a1 * m + k; a2 = a2 * m + k; a3 = a3 * m + k;
    a4 = a4 * m + k; a5 = a5 * m + k; a6 = a6 * m + k; a7 = a7 * m + k;
    a0 = a0 * m + k; a1 = a1 * m + k; a2 = a2 * m + k; a3 = a3 * m + k;
    a4 = a4 * m + k; a5 = a5 * m + k; a6 = a6 * m + k; a7 = a7 * m + k;
    a0 = a0 * m + k; a1 = a1 * m + k; a2 = a2 * m + k; a3 = a3 * m + k;
    a4 = a4 * m + k; a5 = a5 * m + k; a6 = a6 * m + k; a7 = a7 * m + k;
    a0 = a0 * m + k; a1 = a1 * m + k; a2 = a2 * m + k; a3 = a3 * m + k;
    a4 = a4 * m + k; a5 = a5 * m + k; a6 = a6 * m + k; a7 = a7 * m + k;
  }
  sink[gid.x] = a0 + a1 + a2 + a3 + a4 + a5 + a6 + a7;
}
`;
  const SPEED_GROUPS = 4096;
  const SPEED_THREADS = SPEED_GROUPS * 256;
  const STEPS_PER_LOOP = 256;

  // Pretty places in the Mandelbrot set. scale = half the image height.
  const VIEWS = [
    { name: 'the whole Mandelbrot set', cx: -0.75, cy: 0, scale: 1.25, iter: 600, palette: [0.48, 0.57, 0.64, 0.024] },
    { name: 'Seahorse Valley', cx: -0.7453, cy: 0.1127, scale: 0.0065, iter: 1500, palette: [0.0, 0.10, 0.20, 0.005] },
    { name: 'Elephant Valley', cx: 0.2925, cy: 0.0161, scale: 0.012, iter: 1500, palette: [0.5, 0.45, 0.25, 0.015] },
    { name: 'Triple Spiral Valley', cx: -0.0881, cy: 0.6536, scale: 0.012, iter: 1500, palette: [0.0, 0.33, 0.67, 0.012] },
    { name: 'a tiny copy of itself', cx: -1.7549, cy: 0, scale: 0.025, iter: 2000, palette: [0.8, 0.9, 0.3, 0.02] },
    { name: 'Double Spiral', cx: -0.761574, cy: -0.0847596, scale: 0.0015, iter: 2500, palette: [0.3, 0.2, 0.2, 0.004] },
  ];

  let gpuPromise = null;
  let currentGpu = null;
  let lostAt = 0; // when this page last lost its GPU device, or was told the graphics card just stopped
  const RECOVER_MS = 60 * 1000; // that long after, a failing device means "the graphics card was reset"

  async function openGpu() {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No usable GPU was found.');
    const info = adapter.info || {};
    if (info.isFallbackAdapter || adapter.isFallbackAdapter) {
      const e = new Error('Only a software GPU is available.');
      e.final = true;
      throw e;
    }
    const device = await adapter.requestDevice();
    const gpu = { adapter, device, info, pipelines: new Map(), lost: false };
    currentGpu = gpu;
    device.lost.then((l) => {
      gpu.lost = true;
      if (l.reason !== 'destroyed') lostAt = Date.now();
      if (currentGpu === gpu) {
        currentGpu = null;
        gpuPromise = null;
      }
      console.warn(`GPU device lost: ${l.reason || ''} ${l.message || ''}`);
    });
    device.addEventListener('uncapturederror', (e) => console.error(`WebGPU error: ${e.error && e.error.message}`));
    return gpu;
  }

  // Right after Windows reset the graphics card, the GPU process only has the old ("removed") device
  // and getting a new one keeps failing; then the app starts a new GPU process and tries again.
  function getGpu() {
    if (!gpuPromise) {
      gpuPromise = (async () => {
        if (!navigator.gpu) throw new Error('WebGPU is not available on this computer.');
        try {
          return await openGpu();
        } catch (e) {
          if (e.final || Date.now() - lostAt > RECOVER_MS) throw e;
          console.warn(`GPU not ready after a reset: ${shortLine(e && e.message)}`);
          const gone = new Error('The graphics card is restarting. Try again in a moment.');
          gone.gpuGone = true;
          throw gone;
        }
      })();
      gpuPromise.catch(() => {
        gpuPromise = null;
      });
    }
    return gpuPromise;
  }

  async function getPipeline(gpu, name, code) {
    let pipeline = gpu.pipelines.get(name);
    if (pipeline) return pipeline;
    const { device } = gpu;
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ code });
    try {
      pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    } finally {
      const err = await device.popErrorScope();
      if (err) throw new Error(`GPU program error: ${err.message}`);
    }
    gpu.pipelines.set(name, pipeline);
    return pipeline;
  }

  function fractalParams(view, size, rowOffset, samples) {
    const buf = new ArrayBuffer(48);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    f[0] = view.cx;
    f[1] = view.cy;
    f[2] = view.scale;
    u[3] = view.iter;
    u[4] = size;
    u[5] = size;
    u[6] = rowOffset;
    u[7] = samples;
    f.set(view.palette, 8);
    return buf;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Could not encode the picture.'));
      reader.readAsDataURL(blob);
    });
  }

  async function toPng(pixels, width, height) {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
    return blobToDataUrl(await canvas.convertToBlob({ type: 'image/png' }));
  }

  async function fractal(job) {
    const size = job.size;
    const samples = 4;
    const view = VIEWS[job.view % VIEWS.length];
    const gpu = await getGpu();
    const { device } = gpu;
    const pipeline = await getPipeline(gpu, 'fractal', FRACTAL_WGSL);
    const bytes = size * size * 4;
    const out = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const uniforms = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    try {
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: { buffer: out } }],
      });
      const started = performance.now();
      for (let row = 0; row < size; row += BAND_ROWS) {
        // queue order guarantees each band's dispatch sees its own rowOffset
        device.queue.writeBuffer(uniforms, 0, fractalParams(view, size, row, samples));
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(Math.ceil(size / 16), Math.ceil(Math.min(BAND_ROWS, size - row) / 16));
        pass.end();
        device.queue.submit([enc.finish()]);
      }
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(out, 0, readback, 0, bytes);
      device.queue.submit([enc.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Uint8ClampedArray(readback.getMappedRange().slice(0));
      readback.unmap();
      const gpuSeconds = (performance.now() - started) / 1000;
      const image = await toPng(pixels, size, size);
      return {
        image,
        text: `Drew a ${size}\u00d7${size} fractal (${view.name}) in ${gpuSeconds.toFixed(2)} seconds`,
        gpuSeconds,
      };
    } finally {
      out.destroy();
      readback.destroy();
      uniforms.destroy();
    }
  }

  async function speedtest() {
    const gpu = await getGpu();
    const { device } = gpu;
    const pipeline = await getPipeline(gpu, 'speedtest', SPEED_WGSL);
    const sink = device.createBuffer({ size: SPEED_THREADS * 16, usage: GPUBufferUsage.STORAGE });
    const uniforms = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    try {
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: { buffer: sink } }],
      });
      // Runs `count` dispatches, each its own submission; returns the wall time in seconds.
      const batch = async (loops, count) => {
        const params = new ArrayBuffer(16);
        new Uint32Array(params, 0, 1)[0] = loops;
        new Float32Array(params, 4, 2).set([0.9999, 0.0001]);
        device.queue.writeBuffer(uniforms, 0, params);
        const t = performance.now();
        for (let i = 0; i < count; i++) {
          const enc = device.createCommandEncoder();
          const pass = enc.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.dispatchWorkgroups(SPEED_GROUPS);
          pass.end();
          device.queue.submit([enc.finish()]);
        }
        await device.queue.onSubmittedWorkDone();
        return (performance.now() - t) / 1000;
      };

      const started = performance.now();
      await batch(16, 1); // warm-up: the first dispatch pays one-time setup costs
      // calibrate: about 50 ms of work per dispatch
      let loops = 64;
      let dt = await batch(loops, 1);
      while (dt < 0.025 && loops < 65536) {
        loops *= 2;
        dt = await batch(loops, 1);
      }
      loops = Math.max(16, Math.round(loops * 0.05 / Math.max(dt, 1e-4)));
      // timed batches of 4 dispatches (~0.2 s each); the GPU clocks up during the first ones, so
      // the result is the best batch
      const steps = 4 * SPEED_THREADS * loops * STEPS_PER_LOOP;
      let best = 0;
      let time = 0;
      while (time < 1.0) {
        const t = await batch(loops, 4);
        time += t;
        best = Math.max(best, steps / t);
      }
      const gpuSeconds = (performance.now() - started) / 1000;
      const billions = Math.round(best / 1e9);
      return {
        text: `Your GPU did ${billions.toLocaleString('en-US')} billion math steps per second`,
        gpuSeconds,
      };
    } finally {
      sink.destroy();
      uniforms.destroy();
    }
  }

  // ---- custom jobs: the renter's own WGSL program (already checked by app/main/gpu-runner.js) ----
  // Buffer i is @group(0) @binding(i) var<storage, read_write>; every pass is its own submission.
  const CUSTOM_BUDGET_MS = 45 * 1000; // no new passes after this (the app stops any job at 60 s)
  const MAX_IN_FLIGHT = 4; // passes waiting on the GPU at once, so a stopped job leaves little work behind

  function stoppedError() {
    const e = new Error('The graphics card stopped.');
    e.stopped = true;
    return e;
  }

  // the first line of a GPU message, kept short
  function shortLine(text, max = 120) {
    const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || 'unknown problem';
    return line.length > max ? `${line.slice(0, max - 3)}...` : line;
  }

  function pipelineProblem(line, count, limits) {
    if (/entry ?point/i.test(line)) return 'Your GPU program needs a function called main, marked @compute with a @workgroup_size.';
    if (/workgroup/i.test(line)) {
      return `Your program's @workgroup_size or var<workgroup> memory is too big for this graphics card (at most ${limits.maxComputeInvocationsPerWorkgroup} threads in a workgroup).`;
    }
    const last = count - 1;
    return `Your GPU program does not match its buffers. Every buffer must be var<storage, read_write> at @group(0) @binding(0)${last ? ` to @binding(${last})` : ''}.`;
  }

  function dispatchProblem(line) {
    if (/binding size/i.test(line)) return 'A buffer is smaller than your program needs. Make the buffer bigger or the array in your program smaller.';
    return `The GPU could not run your program: ${line}`;
  }

  async function custom(job) {
    const begun = performance.now();
    const gpu = await getGpu();
    const { device } = gpu;
    const { limits } = device;
    const lost = device.lost.then(() => {
      throw stoppedError();
    });
    lost.catch(() => {});
    const guard = (p) => Promise.race([p, lost]);
    const pop = () => Promise.race([device.popErrorScope().catch(() => null), lost.catch(() => null)]);
    const count = job.buffers.length;
    const [x, y, z] = job.workgroups;
    const most = limits.maxComputeWorkgroupsPerDimension;
    if (x > most || y > most || z > most) {
      throw new Error(`This graphics card can run at most ${most.toLocaleString('en-US')} workgroups in each direction.`);
    }
    if (count > limits.maxStorageBuffersPerShaderStage) {
      throw new Error(`This graphics card can give one program at most ${limits.maxStorageBuffersPerShaderStage} buffers.`);
    }
    const biggest = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    if (job.buffers.some((b) => b.size > biggest)) {
      throw new Error(`This graphics card can use buffers of at most ${biggest.toLocaleString('en-US')} bytes.`);
    }

    // compile (the compiler's messages say more than the error scope would)
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ code: job.code });
    let compiled;
    try {
      compiled = await guard(module.getCompilationInfo());
    } finally {
      await pop();
    }
    const mistake = compiled.messages.find((m) => m.type === 'error');
    if (mistake) {
      throw new Error(mistake.lineNum > 0
        ? `Your GPU program has a mistake on line ${mistake.lineNum}: ${shortLine(mistake.message)}`
        : `Your GPU program has a mistake: ${shortLine(mistake.message)}`);
    }

    // one storage buffer per binding, in an explicit layout
    device.pushErrorScope('validation');
    let layout = null;
    let pipeline = null;
    let problem = null;
    try {
      layout = device.createBindGroupLayout({
        entries: job.buffers.map((_b, i) => ({ binding: i, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } })),
      });
      pipeline = await guard(device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module, entryPoint: 'main' },
      }));
    } catch (e) {
      if (e && e.stopped) {
        await pop();
        throw e;
      }
      problem = e;
    }
    const scoped = await pop();
    if (problem || scoped) throw new Error(pipelineProblem(shortLine((problem || scoped).message), count, limits));

    const buffers = [];
    const staging = [];
    try {
      device.pushErrorScope('out-of-memory');
      device.pushErrorScope('validation');
      for (const b of job.buffers) {
        buffers.push(device.createBuffer({ size: b.size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }));
        if (b.read) staging.push(device.createBuffer({ size: b.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
      }
      job.buffers.forEach((b, i) => {
        if (b.data) device.queue.writeBuffer(buffers[i], 0, b.data);
      });
      const bindGroup = device.createBindGroup({ layout, entries: buffers.map((buffer, i) => ({ binding: i, resource: { buffer } })) });
      const encode = () => {
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(x, y, z);
        pass.end();
        return enc.finish();
      };
      const first = encode();
      const invalid = await pop();
      const noMemory = await pop();
      if (noMemory) throw new Error('This graphics card does not have enough free memory for your buffers right now.');
      if (invalid) throw new Error(dispatchProblem(shortLine(invalid.message)));

      const started = performance.now();
      const waiting = [];
      for (let p = 0; p < job.passes; p++) {
        if (performance.now() - begun > CUSTOM_BUDGET_MS) {
          throw new Error(`Your program ran for more than ${CUSTOM_BUDGET_MS / 1000} seconds, so it was stopped. Use fewer passes or less work in each pass.`);
        }
        device.queue.submit([p === 0 ? first : encode()]);
        const done = device.queue.onSubmittedWorkDone();
        done.catch(() => {});
        waiting.push(done);
        if (waiting.length >= MAX_IN_FLIGHT) await guard(waiting.shift());
      }
      await guard(device.queue.onSubmittedWorkDone());
      const gpuSeconds = (performance.now() - started) / 1000;

      if (staging.length) {
        const enc = device.createCommandEncoder();
        let k = 0;
        job.buffers.forEach((b, i) => {
          if (b.read) enc.copyBufferToBuffer(buffers[i], 0, staging[k++], 0, b.size);
        });
        device.queue.submit([enc.finish()]);
        await guard(Promise.all(staging.map((s) => s.mapAsync(GPUMapMode.READ))));
      }
      const outputs = staging.map((s) => {
        const bytes = new Uint8Array(s.getMappedRange().slice(0));
        s.unmap();
        return bytes;
      });
      if (gpu.lost) throw stoppedError();
      const times = job.passes === 1 ? 'once' : `${job.passes.toLocaleString('en-US')} times`;
      const took = gpuSeconds < 0.005 ? 'less than 0.01 seconds' : `${gpuSeconds.toFixed(2)} seconds`;
      return { outputs, text: `Ran your program ${times} in ${took}`, gpuSeconds };
    } catch (e) {
      if (e && e.stopped) throw e;
      // a failed map or wait just as the device goes away: report the stop, not its side effect
      await Promise.race([lost.catch(() => null), new Promise((resolve) => setTimeout(resolve, 100))]);
      if (gpu.lost) throw stoppedError();
      throw e;
    } finally {
      for (const b of buffers) b.destroy();
      for (const s of staging) s.destroy();
    }
  }

  async function info() {
    try {
      const gpu = await getGpu();
      const i = gpu.info;
      return {
        supported: true,
        vendor: String(i.vendor || ''),
        architecture: String(i.architecture || ''),
        device: String(i.device || ''),
        description: String(i.description || ''),
      };
    } catch (e) {
      if (e && e.gpuGone) throw e;
      return { supported: false, reason: String((e && e.message) || e) };
    }
  }

  async function runJob(job) {
    if (job && job.type === 'info') return info();
    if (job && job.type === 'custom') return custom(job);
    if (job && job.demo === 'fractal') return fractal(job);
    if (job && job.demo === 'speedtest') return speedtest();
    throw new Error('Unknown GPU job.');
  }

  window.fcGpu.onJob(async ({ id, job }) => {
    if (job && job.afterStop) lostAt = Date.now(); // the last job stopped the graphics card (maybe in an old window)
    try {
      window.fcGpu.reply({ id, ok: true, result: await runJob(job) });
    } catch (e) {
      window.fcGpu.reply({
        id,
        ok: false,
        error: String((e && e.message) || e),
        stopped: !!(e && e.stopped),
        gpuGone: !!(e && e.gpuGone),
      });
    }
  });
  window.fcGpu.reply({ id: 'ready' });
})();
