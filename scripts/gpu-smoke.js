'use strict';
// GPU smoke test. Runs under Electron (not plain Node):
//   $env:NODE_PATH = "$env:LOCALAPPDATA\FastCompute\dev\node_modules"
//   & "$env:LOCALAPPDATA\FastCompute\dev\node_modules\electron\dist\electron.exe" scripts\gpu-smoke.js [--all-views] [--recovery]
// Prints info(), runs both demos, saves the fractal to %LOCALAPPDATA%\FastCompute\gpu-smoke\fractal.png.
// --all-views also saves every fractal view as fractal-<n>.png.
// --recovery crashes and then freezes the worker mid-job and checks the next job still works.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { createGpuRunner } = require('../app/main/gpu-runner');
const { cleanResult } = require('../engine/gpu/protocol');

const OUT = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'gpu-smoke');
const VIEW_COUNT = 6;
const HANG_TIMEOUT_MS = 5000;

fs.mkdirSync(OUT, { recursive: true });
app.setPath('userData', path.join(OUT, 'electron-data'));
app.on('window-all-closed', () => {}); // the runner's hidden window coming and going must not quit the app

const watchdog = setTimeout(() => {
  console.error('gpu-smoke: timed out');
  app.exit(2);
}, 180 * 1000);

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

async function main() {
  await app.whenReady();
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
