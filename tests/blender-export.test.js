'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { exportFrames, exportScene, sampleScene } = require('../engine/gpu/blender');
const { MAX_SCENE_BYTES } = require('../engine/gpu/protocol');

const blend = 'C:\\my scenes\\local.blend';
const exe = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Blender Foundation', 'Blender 5.2', 'blender.exe');
const packet = (frame, mesh = sampleScene().toString('base64')) => `FC_SCENE:${JSON.stringify({ frame, mesh })}`;

function fakeBlender(t, respond) {
  const { existsSync, statSync } = fs;
  t.mock.method(fs, 'existsSync', (file) => file === exe || existsSync(file));
  t.mock.method(fs, 'statSync', (file, ...args) => file === blend ? { isFile: () => true } : statSync(file, ...args));
  return t.mock.method(childProcess, 'execFile', (file, args, options, done) => {
    assert.equal(file, exe);
    respond(args, options, done);
    return { stdin: new PassThrough() };
  });
}

test('one offline Blender process returns eight full meshes, in order, without the export envelope', async (t) => {
  const expected = Array.from({ length: 8 }, (_, i) => {
    const scene = Buffer.alloc(MAX_SCENE_BYTES);
    scene.writeFloatLE(0.85, 0);
    scene.writeFloatLE(i + 1, 4);
    return scene;
  });
  const lines = expected.map((scene, i) => packet(249993 + i, scene.toString('base64')));
  const stdout = ['Blender 5.2', ...lines, 'Blender quit'].join('\r\n');
  const run = fakeBlender(t, (args, options, done) => {
    assert.deepEqual(args.slice(0, 8), ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
      '--python-exit-code', '1', blend, '--python-expr']);
    assert.deepEqual(args.slice(9), ['--', 'export', '249993', '250000']);
    assert.ok(Number.isFinite(options.maxBuffer) && options.maxBuffer >= Buffer.byteLength(stdout));
    assert.ok(Number.isFinite(options.timeout) && options.timeout > 0);
    done(null, stdout, '');
  });
  assert.deepEqual(await exportFrames(blend, 249993, 250000), expected);
  assert.equal(run.mock.callCount(), 1);
});

test('the current-frame preview still uses export without a range or frame number', async (t) => {
  fakeBlender(t, (args, _, done) => {
    assert.deepEqual(args.slice(args.indexOf('--')), ['--', 'export']);
    done(null, packet(), '');
  });
  assert.deepEqual(await exportScene(blend), sampleScene());
});

test('bad ranges, invalid files and pre-cancellation never launch Blender', async (t) => {
  const run = fakeBlender(t, assert.fail);
  for (const [first, last] of [[0, 2], [2, 1], [1, 1], [1, 9], [250000, 250001], ['1', 2], [1, '2'], [1.5, 3], [1, 2.5], [1, NaN]]) {
    await assert.rejects(exportFrames(blend, first, last), /2 to 8 consecutive frames/);
  }
  await assert.rejects(exportFrames('relative.blend', 1, 2), /trusted/);
  await assert.rejects(exportFrames(blend, 1, 2, AbortSignal.abort()), /stopped/);
  assert.equal(run.mock.callCount(), 0);
});

test('a missing, duplicate, reordered, malformed or invalid frame rejects the entire batch', async (t) => {
  let stdout;
  fakeBlender(t, (_, options, done) => done(null, stdout, ''));
  const a = packet(1), b = packet(2);
  for (const lines of [[a], [a, a], [b, a], [a, packet(3)], [a, packet('2')], [a, b, packet(3)],
    [a, 'FC_SCENE:{'], [a, packet(2, sampleScene().toString('base64') + '!')]]) {
    stdout = lines.join('\n');
    await assert.rejects(exportFrames(blend, 1, 2), /requested frames/);
  }
  const bad = sampleScene();
  bad.writeFloatLE(Infinity, 4);
  stdout = `${a}\n${packet(2, bad.toString('base64'))}`;
  await assert.rejects(exportFrames(blend, 1, 2), /invalid positions/);
  stdout = `${a}\nFC_SCENE:{"error":"No visible mesh found."}`;
  await assert.rejects(exportFrames(blend, 1, 2), /No visible mesh/);
});

test('aborting the running exporter discards its output even if Blender finishes', async (t) => {
  const controller = new AbortController();
  fakeBlender(t, (_, options, done) => {
    assert.equal(options.signal, controller.signal);
    options.signal.addEventListener('abort', () => done(null, `${packet(1)}\n${packet(2)}`, ''), { once: true });
  });
  const pending = exportFrames(blend, 1, 2, controller.signal);
  controller.abort();
  await assert.rejects(pending, /stopped/);
});
