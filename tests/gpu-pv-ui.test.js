'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { attachGpuPv } = require('../engine/main');

const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'gpu-pv.js'), 'utf8');
const ready = {
  setup: 'installed', cards: [{ name: 'Intel Arc', listed: true, privateArc: true }],
  partitionQuery: 'checked', hcsQuery: 'checked', hcsRunning: true,
};
const needed = { ...ready, setup: 'needed', cards: [] };
const size = { desktop: 'gnome', cores: 4, ramGb: 8, diskGb: 48 };

function page(choices, ...results) {
  const calls = [], prompts = [];
  const status = { set(value) { this.last = value; } };
  const FC = {
    state: { machine: { gpuName: 'Intel Arc' }, user: { id: 'owner' } },
    h: (_, attrs) => attrs,
    async askHost({ intro }) {
      prompts.push(intro);
      return choices.shift();
    },
    async call(method, params) {
      calls.push(method);
      if (method === 'gpuPv.share') {
        assert.deepEqual({ ...params }, { userId: 'owner', agreeHost: 'agreed', ...size });
      } else {
        assert.equal(JSON.stringify(params), method === 'settings.enableGpuPv' ? '{"confirmed":true}' : '{}');
      }
      const result = results.shift();
      if (result instanceof Error) throw result;
      return result;
    },
    dialog({ actions, body }) {
      prompts.push(body.text);
      const id = choices.shift();
      const button = actions.find((a) => a && a.id === id);
      assert.ok(button, `unexpected prompt: ${body.text} (tried ${id})`);
      return { closed: Promise.resolve(button.value) };
    },
  };
  vm.runInNewContext(source, { FC });
  return {
    calls, prompts, status, gpuPv: FC.gpuPv,
    host: (current = () => true) => FC.gpuPv.hostDesktop(size, status, current),
  };
}

test('a GPU-PV startup error leaves a normal build open but still stops a private candidate', () => {
  const lines = [];
  const engine = { config: { packaged: false }, hub: {}, bridge: {}, log: (line) => lines.push(line),
    emitState: () => assert.fail('no GPU PC was attached') };
  const approval = { candidate: { gpuPv: {} } };
  assert.throws(() => attachGpuPv(engine, approval), /requires an approved Windows app/);
  attachGpuPv(engine, { ...approval, release: true });
  assert.equal(engine.gpuPvDesktop, undefined);
  assert.deepEqual(lines, ['GPU-PV is unavailable: GPU-PV requires an approved Windows app.']);
});

test('private Arc offer can wait for Windows permission but still needs current host consent', async () => {
  const denied = { ...ready, partitionQuery: 'denied', hcsQuery: 'denied',
    cards: [{ name: 'Intel(R) Arc(TM) Graphics', listed: null, privateArc: true }] };
  for (const report of [denied, { ...denied, hcsQuery: 'checked' }, { ...ready, hcsQuery: 'denied' }, ready]) {
    const offer = page(['agreed'], report, { shareId: 'private' });
    assert.deepEqual(await offer.host(), { shareId: 'private' });
    assert.match(offer.prompts[0], report === ready ? /Windows lists Intel Arc/ : /permission to check.*Intel Arc/);
    assert.match(offer.prompts[0], /Ubuntu Desktop/);
    assert.doesNotMatch(offer.prompts[0], /gnome|xfce|choose Desktop or Server in Rent/i);
    assert.deepEqual(offer.calls, ['settings.checkGpuPv', 'gpuPv.share']);
  }

  const cancel = page([null], denied);
  assert.equal(await cancel.host(), undefined);
  assert.deepEqual(cancel.calls, ['settings.checkGpuPv']);
  const stale = page(['agreed'], denied);
  assert.equal(await stale.host(() => !stale.prompts.length), undefined);
  assert.deepEqual(stale.calls, ['settings.checkGpuPv']);
});

test('the staged edition is part of consent and a release terminal does not depend on the public hub', () => {
  const { gpuPv } = page([]);
  const shared = { id: 'offer', ...size };
  assert.equal(gpuPv.sameOffer(shared, { ...shared }), true);
  assert.equal(gpuPv.sameOffer(shared, { ...shared, desktop: 'server' }), false);
  const state = { hub: { connected: false }, gpuPvDesktop: { state: 'open', release: true, choice: { ...size, desktop: 'server' } } };
  assert.equal(gpuPv.available(state), true);
  assert.equal(gpuPv.available({ ...state, blocked: true }), false);
  assert.equal(gpuPv.available({ ...state, gpuPvDesktop: { ...state.gpuPvDesktop, state: 'unavailable' } }), false);
  assert.equal(gpuPv.available({ ...state, gpuPvDesktop: { ...state.gpuPvDesktop, release: false } }), false);
});

test('private Share never defers a failed check, unsupported card or ambiguous Arc display', async () => {
  const arc = { name: 'Intel Arc', listed: null, privateArc: true };
  for (const report of [
    { ...ready, partitionQuery: 'failed', cards: [arc] },
    { ...ready, partitionQuery: 'unavailable', cards: [arc] },
    { ...ready, hcsQuery: 'failed' },
    { ...ready, hcsQuery: 'unavailable', hcsRunning: false },
    { ...ready, hcsQuery: 'denied', hcsRunning: false },
    { ...ready, partitionQuery: 'denied', cards: [arc], hcsQuery: 'failed' },
    { ...ready, partitionQuery: 'denied', cards: [arc], hcsQuery: 'unavailable' },
    { ...ready, partitionQuery: 'denied', cards: [{ ...arc, privateArc: false }] },
    { ...ready, partitionQuery: 'denied' },
    { ...ready, cards: [arc] },
    { ...ready, cards: [{ ...arc, listed: false }] },
    { ...ready, partitionQuery: 'denied', cards: [] },
    { ...ready, partitionQuery: 'denied', cards: [arc, arc] },
    { ...ready, partitionQuery: 'denied', cards: [{ name: 'Other GPU', listed: null }] },
    { ...ready, partitionQuery: 'denied', cards: [arc], setup: 'restart' },
  ]) {
    const p = page(['agreed'], report);
    await assert.rejects(p.host(), /GPU-PV|Intel Arc|Restart/);
    assert.deepEqual(p.prompts, []);
    assert.deepEqual(p.calls, ['settings.checkGpuPv']);
  }
});

test('cancelling the Windows setup never asks Windows for a change or continues to hosting', async () => {
  const cancel = page(['gpu-pv-enable-cancel'], needed);
  assert.equal(await cancel.host(), undefined);
  assert.deepEqual(cancel.calls, ['settings.checkGpuPv']);
  const stale = page([], needed);
  assert.equal(await stale.host(() => !stale.calls.length), undefined);
  assert.deepEqual(stale.prompts, []);
});

test('Windows cancellation, pending restart or failure stops hosting and explains why', async () => {
  for (const [result, message] of [
    [{ status: 'cancelled' }, /cancelled/], [{ status: 'restart' }, /Restart/],
    [{ status: 'failed', code: 5 }, /code 5/], [new Error('Timed out'), /Timed out/],
  ]) {
    const p = page(['gpu-pv-enable'], needed, result);
    await assert.rejects(p.host(), message);
    assert.deepEqual(p.calls, ['settings.checkGpuPv', 'settings.enableGpuPv']);
  }
});

test('setup rechecks the actual card and VM service, not just the feature installer result', async () => {
  const yes = page(['gpu-pv-enable', 'agreed'], needed, { status: 'installed' }, ready, { shareId: 'private' });
  assert.deepEqual(await yes.host(), { shareId: 'private' });
  assert.deepEqual(yes.calls, ['settings.checkGpuPv', 'settings.enableGpuPv', 'settings.checkGpuPv', 'gpuPv.share']);
  const no = page(['gpu-pv-enable'], needed, { status: 'installed' }, { ...ready, hcsQuery: 'failed' });
  await assert.rejects(no.host(), /VM service/);
});
