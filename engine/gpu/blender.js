'use strict';
// Only the renter's own file picker can open a .blend. A host starts an empty, offline
// Blender, receives validated numbers through stdin and returns one bounded PNG.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BLENDER_BACKENDS, MAX_PREVIEW_SECONDS, MAX_SCENE_BYTES, checkScene, cleanResult, fail } = require('./protocol');

const MAX_FRAMES = 8;
const MAX_MESH_CHARS = 4 * Math.ceil(MAX_SCENE_BYTES / 3);
const script = path.join(__dirname, 'cycles.py');
const helper = path.join(__dirname, '..', 'vm', 'fcgpu.py');
const executable = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Blender Foundation', 'Blender 5.2', 'blender.exe');

// Blender is not a Node module. Check the actual script bytes before passing them to --python-expr.
function readScript(file) {
  const bytes = fs.readFileSync(file);
  const installDir = path.dirname(process.execPath);
  const asar = path.join(installDir, 'resources', 'app.asar');
  if (fs.existsSync(asar)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(asar, 'manifest.json'), 'utf8'));
    const dataDir = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'hotfix');
    const guard = require(path.join(asar, 'check.js')).createGuard({ installDir, manifest, dataDir });
    if (!guard.verify(file, bytes).ok) throw fail('The Blender tool changed. Reinstall FastCompute.');
  }
  return bytes.toString('utf8').replace(/\r\n/g, '\n');
}

function run(file, { blend, input, signal, timeout, range = [] }) {
  if (signal?.aborted) throw fail('Blender preview stopped.');
  if (!fs.existsSync(executable)) throw fail('Install Blender 5.2 in Program Files to use Blender previews.');
  const args = ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode', '--python-exit-code', '1',
    ...(blend ? [blend] : ['--debug-cycles']), '--python-expr', readScript(file), ...(blend ? ['--', 'export', ...range.map(String)] : [])];
  // Eight full base64 meshes alone exceed 4 MiB. Allow another MiB for JSON and Blender's log.
  const maxBuffer = range.length ? MAX_FRAMES * MAX_MESH_CHARS + 1024 * 1024 : 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(executable, args, {
      cwd: path.dirname(executable), windowsHide: true, maxBuffer, timeout, signal,
    }, (err, stdout, stderr) => {
      if (signal?.aborted) return reject(fail('Blender preview stopped.'));
      if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(fail('Blender returned too much output. Try a smaller scene.'));
      if (err?.killed) return reject(fail('The Blender preview took too long. Try a smaller scene.'));
      if (err) return reject(fail(blend ? 'Could not open this file in Blender 5.2.' : 'Blender could not render. Check the graphics driver and try again.'));
      resolve(blend ? stdout : `${stdout}\n${stderr}`);
    });
    child.stdin.on('error', (e) => {
      child.kill();
      if (signal?.aborted) return reject(fail('Blender preview stopped.'));
      reject(fail(`Could not send the preview to Blender (${e.code}).`));
    });
    child.stdin.end(input ? `${JSON.stringify(input)}\n` : '');
  });
}

async function exportLocal(blend, signal, range = []) {
  if (signal?.aborted) throw fail('Blender preview stopped.');
  if (typeof blend !== 'string' || !/^[a-z]:\\.+\.blend$/i.test(blend) || !fs.statSync(blend, { throwIfNoEntry: false })?.isFile()) {
    throw fail('Choose one trusted .blend file on this PC.');
  }
  const [first, last] = range;
  const count = range.length ? last - first + 1 : 1;
  const log = await run(helper, { blend, range, signal, timeout: range.length ? 120000 : 90000 });
  const invalid = range.length ? 'Blender did not export the requested frames in order.' : 'Blender could not read this scene.';
  const scenes = [];
  for (const [, line] of log.matchAll(/^FC_SCENE:(.*)$/gm)) {
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      throw fail(invalid);
    }
    if (typeof data?.error === 'string' && data.error) throw fail(data.error);
    if (scenes.length >= count || typeof data?.mesh !== 'string' || data.mesh.length > MAX_MESH_CHARS
      || Object.keys(data).length !== (range.length ? 2 : 1) || (range.length && data.frame !== first + scenes.length)) {
      throw fail(invalid);
    }
    const scene = Buffer.from(data.mesh, 'base64');
    if (scene.toString('base64') !== data.mesh) throw fail(invalid);
    scenes.push(checkScene(scene));
  }
  if (scenes.length !== count) throw fail(invalid);
  return scenes;
}

async function exportScene(blend, signal) {
  const [scene] = await exportLocal(blend, signal);
  return scene;
}

async function exportFrames(blend, first, last, signal) {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 250000
    || last <= first || last - first >= MAX_FRAMES) {
    throw fail('Choose 2 to 8 consecutive frames between 1 and 250000.');
  }
  return exportLocal(blend, signal, [first, last]);
}

// A free device check and a paid sample use the same small three-dimensional shape.
function sampleScene() {
  const top = [0, 1, -3], bottom = [0, -1, -3];
  const rim = [[-1, 0, -3], [0, 0, -2], [1, 0, -3], [0, 0, -4]];
  const values = [0.85];
  for (let i = 0; i < 4; i++) {
    const a = rim[i], b = rim[(i + 1) % 4];
    values.push(...top, ...a, ...b, 0.05, 0.55, 1, ...bottom, ...b, ...a, 0.48, 0.18, 1);
  }
  const scene = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => scene.writeFloatLE(v, i * 4));
  return scene;
}

async function renderScene(scene, { backend = 'auto', id = '' } = {}, signal) {
  if (backend !== 'auto' && !BLENDER_BACKENDS.includes(backend)) throw fail('Choose CUDA or oneAPI.');
  const mesh = checkScene(scene).toString('base64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-blender-'));
  const output = path.join(dir, 'preview.png');
  try {
    const log = await run(script, {
      input: { mesh, backend, device: id, output }, signal, timeout: id ? MAX_PREVIEW_SECONDS * 1000 : 180000,
    });
    const line = /^FC_CYCLES:([^\r\n]+)$/m.exec(log)?.[1];
    if (!line) throw fail('Blender did not return a preview.');
    const result = JSON.parse(line);
    if (result.error === 'no-device') {
      throw fail(backend === 'auto' ? 'Blender needs an NVIDIA CUDA or Intel oneAPI GPU. No supported GPU was found.'
        : `Blender cannot use the selected ${backend} device. CPU fallback is off.`);
    }
    // The preference by itself isn't proof: require Cycles to confirm exactly one path-tracing device.
    const tracing = log.split(/\r?\n/).filter((s) => s.includes('Path tracing on:'));
    if (!BLENDER_BACKENDS.includes(result.backend) || (backend !== 'auto' && result.backend !== backend)
      || !result.id || (id && result.id !== id) || tracing.length !== 1 || !tracing[0].includes(`[${result.id}]`)) {
      throw fail('Blender did not confirm the selected graphics card. CPU fallback is off.');
    }
    if (!fs.existsSync(output) || fs.statSync(output).size > 1024 * 1024) throw fail('Blender did not save a preview.');
    const image = `data:image/png;base64,${fs.readFileSync(output).toString('base64')}`;
    return {
      device: { backend: result.backend, id: result.id, name: result.name },
      ...cleanResult({ image, text: `Blender Cycles (${result.backend})`, gpuSeconds: result.gpuSeconds }, 'blender'),
    };
  } finally {
    fs.rmSync(output, { force: true });
    fs.rmdirSync(dir);
  }
}

module.exports = { renderScene, sampleScene, exportScene, exportFrames };
