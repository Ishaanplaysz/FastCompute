'use strict';
// The desktop window (app/ui/js/desktop.js) tries again by itself while the rented PC still runs (16 Dec 2026: a frozen
// host left it on "Connecting…" until the renter pressed Stop). Loads the real script into a tiny fake page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const flush = () => new Promise((r) => setImmediate(r));

test('desktop full screen belongs only to the current main UI document, not its viewer or boot window', () => {
  const { setUiPermissions } = require('../app/main/protocol');
  let check, request;
  const page = (url) => ({ getURL: () => url, isDestroyed: () => false });
  const main = page('fc://app/index.html');
  let current = main;
  setUiPermissions({
    setPermissionCheckHandler(fn) { check = fn; },
    setPermissionRequestHandler(fn) { request = fn; },
  }, () => current);
  const expect = (wc, permission, result, extra) => {
    const details = { isMainFrame: true, requestingUrl: wc?.getURL(), ...extra };
    assert.equal(check(wc, permission, 'fc://app', details), result);
    let granted;
    request(wc, permission, (ok) => { granted = ok; }, details);
    assert.equal(granted, result);
  };
  expect(main, 'fullscreen', true);
  expect(main, 'fullscreen', false, { isMainFrame: false });
  expect(main, 'fullscreen', false, { requestingUrl: 'fc://app/desktop.html' });
  expect(main, 'automatic-fullscreen', false);
  expect(main, 'clipboard-read', false);
  expect(main, 'clipboard-sanitized-write', true);
  const boot = page('fc://app/boot.html?id=r1');
  expect(boot, 'clipboard-sanitized-write', true);
  expect(boot, 'fullscreen', false);
  expect(null, 'fullscreen', false);
  current = page('fc://app/index.html?mock=1&scenario=busy');
  expect(main, 'fullscreen', false);
  expect(current, 'fullscreen', true);
  for (const url of ['fc://app/desktop.html', 'fc://app/index.html.other', 'https://app/index.html']) {
    current = page(url);
    expect(current, 'fullscreen', false);
  }
});

function page() {
  const byId = {};
  const frames = [];
  const timers = [];
  const calls = [];
  const el = (tag, props = {}) => {
    const e = {
      tag, hidden: false, dataset: {}, listeners: {}, text: '', children: [], ...props,
      append(...c) { this.children.push(...c); },
      insertBefore(c) { this.children.push(c); },
      remove() { this.removed = true; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      getBoundingClientRect: () => ({ width: 1600, height: 900 }),
      requestFullscreen: () => Promise.resolve(),
    };
    if (props.id) byId[props.id] = e;
    return e;
  };
  const viewer = {
    connects: [],
    disconnects: 0,
    connect(url, onNews, fastInput) { this.connects.push({ url, onNews, fastInput }); },
    disconnect() { this.disconnects += 1; },
    focus() {},
  };
  const env = { open: () => ({ url: 'ws://127.0.0.1:1/secret', fastInput: true }) };
  const FC = {
    h: (tag, props = {}, ...kids) => {
      const e = el(tag, props);
      e.children.push(...kids.filter(Boolean));
      if (tag === 'iframe') {
        e.contentWindow = { fcDesktop: viewer };
        frames.push(e);
      }
      return e;
    },
    setText: (e, t) => { e.text = t; },
    show: (e, on) => { e.hidden = !on; },
    num: (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d),
    ui: { button: (label, o = {}) => el('button', { label, ...o }), setLabel() {} },
    icon: () => el('svg'),
    call: async (name, params) => {
      calls.push(name);
      return name === 'desktop.open' ? env.open(params) : {};
    },
    live: new Set(),
    requireAccount: () => true,
    osName: () => 'Ubuntu 26.04',
    toast() {},
  };
  const layer = el('div', { id: 'desktop-layer' });
  const sandbox = {
    FC,
    document: { getElementById: (id) => (id === 'desktop-layer' ? layer : null), addEventListener() {}, fullscreenElement: null },
    setTimeout: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      const i = timers.indexOf(t);
      if (i >= 0) timers.splice(i, 1);
    },
    Math,
    Promise,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'desktop.js'), 'utf8'), sandbox);
  // Runs (and removes) the waiting timer that is due after `ms`.
  const fire = (ms) => {
    const t = timers.find((x) => x.ms === ms);
    assert.ok(t, `a timer for ${ms} ms (have ${timers.map((x) => x.ms).join(', ') || 'none'})`);
    timers.splice(timers.indexOf(t), 1);
    t.fn();
  };
  const tell = (news) => viewer.connects.at(-1).onNews(news);
  const state = (rental) => { for (const fn of FC.live) fn({ rentals: [rental] }); };
  return { FC, byId, frames, timers, calls, viewer, env, fire, tell, state };
}

test('desktop window: reconnects by itself while the PC runs, says what it waits for, gives up with a button', async () => {
  const p = page();
  const cover = () => p.byId['desktop-cover-text'].text;
  const status = () => p.byId['desktop-status'].text;
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu2604', host: 'Alice' });
  assert.equal(cover(), 'Connecting to your desktop…');
  await flush();
  p.frames[0].listeners.load[0]();
  await flush();
  assert.equal(p.viewer.connects.length, 1);
  assert.equal(p.viewer.connects[0].fastInput, true);
  p.tell({ type: 'connected' });
  assert.equal(p.byId['desktop-cover'].hidden, true);
  assert.equal(status(), 'Connected');

  // the screen drops while the PC still runs: it tries again by itself
  p.tell({ type: 'disconnected', clean: false });
  assert.equal(p.calls.at(-1), 'desktop.close', 'retire the broken connection before retrying');
  assert.equal(cover(), 'The desktop was disconnected. Trying again…');
  assert.equal(status(), 'Reconnecting…');
  assert.equal(p.byId['desktop-reconnect'].hidden, true, 'no button while it tries by itself');
  p.env.open = () => ({ url: 'ws://127.0.0.1:2/secret' });
  p.fire(2000);
  assert.equal(cover(), 'Reconnecting to your desktop…');
  // while it waits it says what the PC is doing
  p.state({ id: 'r1', state: 'active', message: 'The host is taking a while to answer. Trying again…' });
  assert.equal(cover(), 'Reconnecting to your desktop… (The host is taking a while to answer. Trying again…)');
  await flush();
  assert.equal(p.calls.filter((c) => c === 'desktop.open').length, 2);
  assert.equal(p.viewer.connects.length, 2);
  assert.equal(p.viewer.connects[1].fastInput, false);
  // a screen that never answers (a frozen host) counts as failed after 45 seconds
  const beforeTimeout = p.viewer.disconnects;
  p.fire(45000);
  assert.equal(p.viewer.disconnects, beforeTimeout + 1);
  assert.equal(p.calls.at(-1), 'desktop.close');
  p.tell({ type: 'connected' });
  p.tell({ type: 'disconnected' });
  assert.equal(cover(), 'The desktop did not answer. Trying again…');
  p.fire(4000);
  await flush();
  p.tell({ type: 'connected' });
  assert.equal(status(), 'Connected');

  // the host stays away: after 8 tries in a row the Reconnect button shows (and starts the count again)
  p.env.open = () => { throw new Error('The host is not reachable right now.'); };
  p.tell({ type: 'disconnected', clean: false });
  for (const ms of [2000, 4000, 8000, 15000, 15000, 15000, 15000, 15000]) {
    p.fire(ms);
    await flush();
  }
  assert.equal(cover(), 'Could not open the desktop. The host is not reachable right now.');
  assert.equal(status(), 'Not connected');
  assert.equal(p.byId['desktop-reconnect'].hidden, false);
  assert.equal(p.timers.length, 0, 'no more tries by itself');
  p.env.open = () => ({ url: 'ws://127.0.0.1:1/secret' });
  p.byId['desktop-reconnect'].listeners.click[0]();
  assert.equal(cover(), 'Connecting to your desktop…');
  await flush();

  // the rental ends: no more tries
  p.state({ id: 'r1', state: 'ended', message: 'Ended.' });
  assert.equal(cover(), 'This PC is not running any more.');
  assert.equal(p.timers.length, 0);
});

test('desktop window: the first screen uses the same whole pixels as noVNC on a scaled display', async () => {
  const p = page();
  let size;
  p.env.open = (params) => {
    size = params;
    return { url: 'ws://127.0.0.1:1/secret' };
  };
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu2604' });
  p.byId['desktop-stage'].getBoundingClientRect = () => ({ width: 948.75, height: 684.667 });
  p.FC.closeDesktop();
  p.FC.openDesktop({ id: 'r2', os: 'ubuntu2604' });
  await flush();
  assert.deepEqual([size.rentalId, size.width, size.height], ['r2', 948, 684]);
  p.FC.closeDesktop();
});

test('desktop window: preload during desktop.open, but never connect if stopped before the URL arrives', async () => {
  const p = page();
  let finish;
  p.env.open = () => new Promise((resolve) => { finish = resolve; });
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu' });
  p.frames[0].listeners.load[0]();
  await flush();
  assert.equal(p.viewer.connects.length, 0);
  p.state({ id: 'r1', state: 'out_of_credit' });
  p.byId['desktop-reconnect'].listeners.click[0]();
  assert.deepEqual(p.calls, ['desktop.open', 'desktop.close']);
  finish({ url: 'ws://127.0.0.1:1/secret', fastInput: true });
  await flush();
  assert.equal(p.viewer.connects.length, 0);
  assert.equal(p.byId['desktop-status'].text, 'Stopped');
  assert.equal(p.timers.length, 0);
});

test('desktop window: a stalled frame retries and late events cannot reopen a stopped rental', async () => {
  const p = page();
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu2604' });
  await flush();
  p.fire(45000);
  p.frames[0].listeners.load[0]();
  assert.equal(p.viewer.connects.length, 0, 'the timed-out frame cannot connect');
  p.fire(2000);
  await flush();
  assert.equal(p.viewer.connects.length, 1);
  p.state({ id: 'r1', state: 'ended' });
  p.tell({ type: 'connected' });
  p.tell({ type: 'disconnected' });
  assert.equal(p.byId['desktop-status'].text, 'Stopped');
  assert.equal(p.timers.length, 0);
});

test('desktop viewer: scaled sizes settle on both routes and only direct links speed up the pointer', () => {
  let now = 100;
  let resize;
  const viewers = [];
  const timers = [];
  class RFB {
    constructor() {
      this._mouseMoveTimer = null;
      this._mouseLastMoveTime = 0;
      this.moves = [];
      viewers.push(this);
    }

    _screenSize() { return { w: 948.75, h: 684.667 }; }
    _handleMouseMove() {}

    _handleDelayedMouseMove() {
      this._mouseMoveTimer = null;
      this._mouseLastMoveTime = now;
      this.moves.push([now, this._mousePos.x, this._mousePos.y]);
    }

    addEventListener() {}
    disconnect() {}
  }
  const context = {
    RFB, initLogging() {}, window: { addEventListener(type, fn) { if (type === 'resize') resize = fn; } },
    document: { getElementById: () => ({}) }, Date: { now: () => now },
    clearTimeout(timer) {
      const i = timers.indexOf(timer);
      if (i >= 0) timers.splice(i, 1);
    },
    setTimeout(fn, delay) {
      const timer = { fn, at: now + delay };
      timers.push(timer);
      return timer;
    },
  };
  const script = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'desktop-frame.js'), 'utf8');
  vm.runInNewContext(script.replace(/^import .+;\r?$/gm, ''), context);
  const api = context.window.fcDesktop;
  api.connect('ws://127.0.0.1:1/secret');
  assert.equal(viewers[0]._handleMouseMove, RFB.prototype._handleMouseMove);
  resize();
  resize();
  assert.equal(viewers[0].scaleViewport, true, 'the existing picture still fits while the window changes');
  assert.equal(viewers[0].resizeSession, false, 'do not send intermediate sizes to Ubuntu');
  assert.equal(timers.length, 1);
  timers.shift().fn();
  assert.equal(viewers[0].resizeSession, true, 'request the final size');
  resize();
  api.connect('ws://127.0.0.1:1/secret', null, true);
  assert.equal(timers.length, 0, 'reconnecting cancels a pending resize');
  for (const viewer of viewers) {
    const { w, h } = viewer._screenSize();
    assert.deepEqual([w, h], [948, 684], 'matches the whole-pixel SetDesktopSize reply');
  }
  const fast = viewers[1];
  fast._handleMouseMove(0, 0);
  now += 1;
  fast._handleMouseMove(1, 1);
  fast._handleMouseMove(2, 3);
  assert.deepEqual(fast.moves, [[100, 0, 0]]);
  assert.equal(timers.length, 1, 'a burst queues only the most recent position');
  const timer = timers.pop();
  assert.equal(timer.at, 102);
  now = timer.at;
  timer.fn();
  assert.deepEqual(fast.moves, [[100, 0, 0], [102, 2, 3]]);
  now = 80;
  fast._handleMouseMove(4, 5);
  assert.deepEqual(fast.moves.at(-1), [80, 4, 5], 'a clock correction cannot freeze the pointer');
});
