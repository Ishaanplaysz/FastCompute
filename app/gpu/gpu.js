'use strict';
// Hidden GPU worker page: runs the predefined WebGPU compute demos for app/main/gpu-runner.js.
// No Node and no network here (CSP default-src 'none'); jobs arrive through window.fcGpu (preload.js).
// Every GPU submission is kept short (well under Windows' 2 s GPU watchdog), so a job never
// freezes the graphics driver.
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

  function getGpu() {
    if (!gpuPromise) {
      gpuPromise = (async () => {
        if (!navigator.gpu) throw new Error('WebGPU is not available on this computer.');
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw new Error('No usable GPU was found.');
        const info = adapter.info || {};
        if (info.isFallbackAdapter || adapter.isFallbackAdapter) throw new Error('Only a software GPU is available.');
        const device = await adapter.requestDevice();
        device.lost.then((l) => {
          gpuPromise = null;
          console.warn(`GPU device lost: ${l.reason || ''} ${l.message || ''}`);
        });
        device.addEventListener('uncapturederror', (e) => console.error(`WebGPU error: ${e.error && e.error.message}`));
        return { adapter, device, info, pipelines: new Map() };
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
      return { supported: false, reason: String((e && e.message) || e) };
    }
  }

  async function runJob(job) {
    if (job && job.type === 'info') return info();
    if (job && job.demo === 'fractal') return fractal(job);
    if (job && job.demo === 'speedtest') return speedtest();
    throw new Error('Unknown GPU job.');
  }

  window.fcGpu.onJob(async ({ id, job }) => {
    try {
      window.fcGpu.reply({ id, ok: true, result: await runJob(job) });
    } catch (e) {
      window.fcGpu.reply({ id, ok: false, error: String((e && e.message) || e) });
    }
  });
  window.fcGpu.reply({ id: 'ready' });
})();
