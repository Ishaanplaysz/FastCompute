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
      replaceChildren(...c) { this.children = c; },
      setAttribute(k, v) { this[k] = v; },
      insertBefore(c) { this.children.push(c); },
      remove() { this.removed = true; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      focus() { env.focused = this.id; },
      getBoundingClientRect: () => env.bounds,
      requestFullscreen: () => Promise.resolve(),
    };
    if (props.id) byId[props.id] = e;
    return e;
  };
  const viewer = {
    connects: [],
    disconnects: 0,
    sent: [],
    sizes: [],
    setFastView(on) { this.sizes.push(on); return true; },
    sendClipboard(text) { this.sent.push(text); return true; },
    connect(url, onNews, fastInput, { fixedPixels = false } = {}) { this.connects.push({ url, onNews, fastInput, fixedPixels }); },
    disconnect() { this.disconnects += 1; },
    focus() {},
  };
  const env = { bounds: { width: 1600, height: 900 }, open: () => ({ url: 'ws://127.0.0.1:1/secret', fastInput: true }) };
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
    ui: { button: (label, o = {}) => el('button', { label, ...o }), setLabel(e, label) { e.label = label; },
      busy: (button, work) => work() },
    icon: () => el('svg'),
    dialog: ({ onClose }) => ({ close: onClose }),
    call: async (name, params) => {
      calls.push(name);
      if (name === 'gpuPv.rent') return env.rent();
      return name === 'desktop.open' || name === 'gpuPv.open' ? env.open(params) : {};
    },
    live: new Set(),
    requireAccount: () => true,
    osName: () => 'Ubuntu 26.04',
    toast() {},
  };
  const layer = el('div', { id: 'desktop-layer' });
  const sandbox = {
    FC,
    document: Object.assign(new EventTarget(), { getElementById: (id) => byId[id], fullscreenElement: null, hidden: false }),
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
  return { FC, byId, frames, timers, calls, viewer, env, fire, tell, state, sandbox };
}

test('desktop clipboard: both directions require a click, preview is stable and reconnect clears it', async () => {
  const p = page();
  const copied = [];
  p.FC.copyText = async (value) => { copied.push(value); return true; };
  const click = (id) => p.byId[id].listeners.click[0]();
  const open = () => click('desktop-clipboard');
  const receive = (text) => p.tell({ type: 'clipboard', text });
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu2604' });
  assert.equal(p.byId['desktop-clipboard'].disabled, true);
  await flush();
  p.frames[0].listeners.load[0]();
  await flush();
  p.tell({ type: 'connected' });
  receive('First line\n<plain text>');
  open();
  receive('Replaced after opening');
  assert.equal(p.byId['clipboard-in'].value, 'First line\n<plain text>');
  assert.deepEqual(copied, []);
  await click('clipboard-copy');
  assert.deepEqual(copied, ['First line\n<plain text>']);
  for (const text of ['', 'x'.repeat(16001), 'a\0b']) {
    p.byId['clipboard-out'].value = text;
    click('clipboard-send');
    assert.match(p.byId['clipboard-status'].text, /16,000/);
  }
  assert.deepEqual(p.viewer.sent, []);
  p.byId['clipboard-out'].value = 'two\nlines';
  click('clipboard-send');
  assert.deepEqual(p.viewer.sent, ['two\nlines']);
  receive('x'.repeat(16001));
  open();
  assert.equal(p.byId['clipboard-copy'].disabled, true);
  receive('keep this only until disconnect');
  p.byId['clipboard-out'].value = 'unsent';
  const stale = p.viewer.connects[0].onNews;
  const oldSend = p.byId['clipboard-send'];
  p.tell({ type: 'disconnected' });
  assert.equal(p.byId['desktop-clipboard'].disabled, true);
  assert.equal(p.byId['clipboard-out'].value, '');
  p.fire(2000);
  await flush();
  p.tell({ type: 'connected' });
  stale({ type: 'clipboard', text: 'late event from the old connection' });
  open();
  assert.equal(p.byId['clipboard-in'].value, '');
  assert.equal(p.byId['clipboard-copy'].disabled, true);
  oldSend.listeners.click[0]();
  assert.deepEqual(p.viewer.sent, ['two\nlines']);
  p.FC.closeDesktop();
});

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

test('desktop window: preload and size the first screen in whole pixels before the guest is ready', async () => {
  const p = page();
  p.env.bounds = { width: 948.75, height: 684.667 };
  let finish;
  p.env.open = ({ width, height }) => {
    assert.deepEqual([width, height], [948, 684]);
    return new Promise((resolve) => { finish = resolve; });
  };
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu2604' });
  assert.equal(p.frames.length, 1);
  p.frames[0].listeners.load[0]();
  await flush();
  assert.equal(p.viewer.connects.length, 0);
  assert.equal(p.timers.length, 0, 'the VNC handshake timer must not cut short a cold GNOME login');
  const url = 'ws://127.0.0.1:1/secret';
  finish({ url });
  await flush();
  assert.equal(p.frames.length, 1);
  assert.equal(p.viewer.connects[0].url, url);
  p.FC.closeDesktop();
});

test('desktop window: stopping during desktop.open never connects the preloaded viewer', async () => {
  const p = page();
  let finish;
  p.env.open = () => new Promise((resolve) => { finish = resolve; });
  p.FC.openDesktop({ id: 'r1', os: 'ubuntu' });
  p.frames[0].listeners.load[0]();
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

test('Fast view follows a reconnect, not a different rental', async () => {
  const p = page();
  const start = async (id) => {
    p.FC.openDesktop({ id, os: 'ubuntu2604' });
    await flush();
    p.frames.at(-1).listeners.load[0]();
    await flush();
    p.tell({ type: 'connected' });
  };
  await start('r1');
  const button = p.byId['desktop-fast'];
  button.listeners.click[0]();
  assert.equal(button['aria-pressed'], 'true');
  p.tell({ type: 'disconnected' });
  assert.ok(button.disabled);
  p.fire(2000);
  await flush();
  p.tell({ type: 'connected' });
  assert.deepEqual(p.viewer.sizes, [true, true]);
  await start('r2');
  assert.equal(button['aria-pressed'], 'false');
  assert.deepEqual(p.viewer.sizes, [true, true]);
});

const gpuPreview = () => ({
  url: 'ws://127.0.0.1:1/preview', width: 320, height: 200, graphics: 'hyperv-gpu-pv', fixedPixels: true, fastInput: true,
});

test('private Rent card: cancel either agreement or switch accounts without creating a PC', async () => {
  const { FC, byId, calls } = page();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'gpu-pv.js'), 'utf8'), { FC });
  const card = FC.gpuPv.desktopCard();
  FC.state = { hub: { connected: true }, user: { id: 'user' } };
  card.update(FC.state);
  assert.ok(card.el.hidden);
  FC.state.gpuPvDesktop = { state: 'idle' };
  card.update(FC.state);
  assert.ok(!card.el.hidden && !byId['pv-rent'].hidden && byId['pv-open'].hidden && byId['pv-stop'].hidden);
  FC.askHost = async () => null;
  FC.askRules = () => assert.fail('Rules must follow host consent');
  await byId['pv-rent'].onClick();
  FC.askHost = async () => '1';
  FC.askRules = async () => null;
  await byId['pv-rent'].onClick();
  FC.askRules = async () => { FC.state.user.id = 'different'; return '2'; };
  await byId['pv-rent'].onClick();
  assert.deepEqual(calls, []);
  FC.state.gpuPvDesktop = { state: 'blocked', message: 'Cleanup unverified.' };
  card.update(FC.state);
  assert.ok(byId['pv-rent'].hidden && byId['pv-open'].hidden && byId['pv-stop'].hidden);
  assert.match(byId['pv-desktop-status'].text, /unverified/);
  assert.match(byId['pv-desktop-status'].text, /only this test is paused/i);
  FC.state.gpuPvDesktop = { state: 'blocked' };
  card.update(FC.state);
  assert.doesNotMatch(byId['pv-desktop-status'].text, /Free private test/);
});

function privateDesktop() {
  const p = page();
  const { FC, env, sandbox } = p;
  const accounts = [];
  FC.onAccount = fn => accounts.push(fn);
  p.switchAccount = () => {
    FC.state.user.id = 'other';
    for (const fn of accounts) fn('other');
  };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'gpu-pv.js'), 'utf8'), sandbox);
  const card = FC.gpuPv.desktopCard();
  FC.state = { hub: { connected: true }, user: { id: 'user' }, rentals: [] };
  FC.goTab = (tab, opts) => { env.tab = [tab, opts.view]; };
  p.state = (value) => {
    FC.state.gpuPvDesktop = value;
    card.update(FC.state);
    for (const fn of FC.live) fn(FC.state);
  };
  p.state({ state: 'idle' });
  FC.askHost = async () => '1';
  FC.askRules = async charges => { assert.match(charges[0], /0 credits.*offline/); return '2'; };
  env.rent = () => ({ rentalId: 'pc' });
  env.open = () => ({ ...gpuPreview(), width: 1280, height: 720 });
  return p;
}

const privateSize = { cores: 3, ramGb: 9, diskGb: 48 };
test('a configurable private offer asks only for Desktop or Server and rents the edition shown in the review', async t => {
  for (const [label, desktop] of [['Desktop', 'gnome'], ['Server', 'server'], ['Cancel', null]]) {
    const { FC, byId, state, calls, frames, fire } = privateDesktop();
    const call = t.mock.method(FC, 'call');
    const server = FC.openPrivateTerminal = t.mock.fn();
    const offer = { configurable: true, state: 'shared', share: { id: 'offer', ...privateSize } };
    state(offer);
    FC.askHost = () => assert.fail('hosting was already approved');
    FC.askRules = async lines => {
      assert.match(lines.join(' '), new RegExp(`Ubuntu ${label} on Intel Arc.*3 CPU cores, 9 GB RAM and 48 GB storage`));
      return 'rules';
    };
    FC.dialog = ({ actions, body, onClose }) => {
      if (!actions) return { close: onClose };
      assert.deepEqual(Array.from(actions, a => a.label), ['Cancel', 'Server', 'Desktop']);
      assert.doesNotMatch(body.map(p => p.text).join(' '), /GNOME|XFCE/i);
      assert.equal(actions.find(a => a.autofocus).label, 'Cancel');
      return { closed: Promise.resolve(actions.find(a => a.label === label).value) };
    };
    await byId['pv-rent'].onClick();
    if (!desktop) {
      assert.deepEqual(calls, []);
      continue;
    }
    assert.deepEqual({ ...call.mock.calls[0].arguments[1] }, { userId: 'user', shareId: 'offer', desktop, agreeRules: 'rules' });
    state({ configurable: true, state: 'ready', rentalId: 'pc', choice: { ...privateSize, desktop } });
    assert.equal(byId['pv-start-open'].label, desktop === 'server' ? 'Open terminal' : 'Open desktop');
    fire(2000);
    if (desktop === 'server') {
      assert.deepEqual([...server.mock.calls[0].arguments], ['pc', 'Ubuntu Server on Intel Arc']);
      assert.equal(frames.length, 0);
    } else {
      assert.equal(server.mock.callCount(), 0);
      assert.equal(frames[0].src, 'desktop.html');
    }
  }
});

test('the private edition picker is retired on account switch and stale quoted amounts cannot be rented', async () => {
  const offer = { configurable: true, state: 'shared', share: { id: 'offer', ...privateSize } };
  for (const stage of ['chooser', 'rules']) {
    const { FC, byId, calls, state, switchAccount } = privateDesktop();
    state(offer);
    let choose;
    let closed = false;
    FC.dialog = () => ({
      closed: new Promise(resolve => { choose = resolve; }),
      close() { closed = true; choose(); },
    });
    FC.askRules = async () => {
      assert.equal(stage, 'rules');
      state({ ...offer, share: { ...offer.share, ramGb: 5 } });
      return 'rules';
    };
    const renting = byId['pv-rent'].onClick();
    if (stage === 'chooser') {
      switchAccount();
      assert.ok(closed);
    } else choose('server');
    await renting;
    assert.deepEqual(calls, []);
  }
});

const serverLink = { graphics: 'hyperv-gpu-pv', terminal: true, url: `ws://127.0.0.1:4321/${'x'.repeat(32)}` };
const serverReady = { configurable: true, state: 'ready', rentalId: 'pc', choice: { ...privateSize, desktop: 'server' } };

// Run the real renderer and its separate loopback frame. No Electron, network or guest.
function privateServer() {
  const p = privateDesktop();
  const { FC, env, frames, sandbox } = p;
  const sockets = p.sockets = [];
  const terms = p.terms = [];
  const script = name => fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', name), 'utf8');
  FC.h('div', { id: 'terminal-layer' });
  FC.debounce = fn => fn;
  Object.assign(sandbox, { TextEncoder, addEventListener() {}, removeEventListener() {},
    FitAddon: { FitAddon: class { fit() {} } },
    Terminal: class {
      cols = 132;
      rows = 42;
      output = [];
      constructor() { terms.push(this); }
      loadAddon() {}
      open() {}
      focus() {}
      onData(fn) { this.type = fn; }
      onResize(fn) { this.resize = fn; }
      write(data) { this.output.push(data); }
      dispose() { this.disposed = true; }
    },
  });
  vm.runInContext(script('terminal.js'), sandbox);
  p.load = () => {
    const frame = frames.at(-1);
    assert.equal(frame.src, 'desktop.html#server');
    frame.contentWindow = {};
    vm.runInNewContext(script('pc-frame.js'), {
      location: { hash: '#server' }, window: frame.contentWindow,
      WebSocket: class {
        sent = [];
        readyState = 1;
        constructor(url, protocol) {
          this.url = url;
          this.protocol = protocol;
          sockets.push(this);
        }
        send(data) { this.sent.push(Buffer.from(new Uint8Array(data))); }
        close() { this.readyState = 3; }
      },
    });
    frame.listeners.load[0]();
  };
  env.open = () => serverLink;
  p.state(serverReady);
  return p;
}

test('private Server uses xterm with raw output, framed UTF-8 and bounded resizes; Hide keeps the one link', async t => {
  const { FC, byId, env, calls, frames, load, sockets, terms, state, timers } = privateServer();
  const call = t.mock.method(FC, 'call');
  const opening = byId['pv-start-open'].onClick();
  byId['pv-open'].onClick();
  load();
  await opening;
  const [socket] = sockets;
  const [term] = terms;
  assert.equal(socket.url, serverLink.url);
  assert.equal(socket.protocol, 'binary');
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.throws(() => frames[0].contentWindow.fcServerSocket(socket.url), /fresh/);
  socket.onopen();
  assert.equal(byId['term-close'].label, 'Stop');
  assert.ok(byId['term-ping'].hidden && byId['term-cmd-bar'].hidden && !byId['term-hide'].hidden);
  assert.equal(timers.length, 0);
  assert.deepEqual([...socket.sent[0]], [0, 0, 0, 0, 132, 0, 42, 0]);
  term.resize({ cols: 1200, rows: 510 });
  term.resize({ cols: 0, rows: -1 });
  assert.deepEqual([...socket.sent[1]], [0, 0, 0, 0, 232, 3, 244, 1]);
  assert.deepEqual([...socket.sent[2]], [0, 0, 0, 0, 1, 0, 1, 0]);
  const paste = 'a'.repeat(16383) + '😀' + 'b'.repeat(16384);
  term.type('');
  term.type(paste);
  const packets = socket.sent.slice(3);
  assert.equal(packets.length, 3);
  assert.equal(packets.map(packet => {
    const size = packet.readUInt32LE();
    assert.ok(size >= 1 && size <= 16384 && size === packet.length - 4);
    return packet.subarray(4).toString('utf8');
  }).join(''), paste);
  state({ ...serverReady, state: 'open' });
  byId['term-hide'].listeners.click[0]();
  assert.ok(byId['terminal-layer'].hidden);
  assert.deepEqual(env.tab, ['rent', 'market']);
  assert.equal(byId['pv-open'].label, 'Show terminal');
  const output = socket.onmessage;
  output({ data: Uint8Array.of(0, 27, 255).buffer });
  assert.equal(term.output[0].constructor.name, 'Uint8Array');
  assert.deepEqual([...term.output[0]], [0, 27, 255]);
  byId['pv-open'].onClick();
  assert.ok(!byId['terminal-layer'].hidden);
  assert.equal(terms.length, 1);
  assert.equal(sockets.length, 1);
  byId['term-close'].listeners.click[0]();
  output({ data: Uint8Array.of(1).buffer });
  term.type('discarded');
  assert.equal(term.output.length, 1);
  assert.equal(socket.sent.length, 6);
  assert.ok(term.disposed && frames[0].removed && socket.readyState === 3);
  assert.deepEqual(calls, ['gpuPv.open', 'gpuPv.stop']);
  assert.deepEqual(call.mock.calls.map(c => ({ ...c.arguments[1] })), [{ rentalId: 'pc' }, { rentalId: 'pc' }]);

  const ordinary = [];
  FC.call = async (name, params) => { ordinary.push(name); return { termId: 1 }; };
  FC.on = () => () => {};
  FC.watchRentalPing = () => { ordinary.push('ping'); };
  await FC.openTerminal({ id: 'normal' });
  assert.ok(!byId['term-cmd-bar'].hidden && !byId['term-ping'].hidden && byId['term-hide'].hidden);
  byId['term-cmd'].listeners.keydown[0]({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(byId['term-cmd'].value, '');
  terms[1].type('ls\r');
  FC.closeTerminal();
  assert.deepEqual(ordinary, ['terminal.open', 'terminal.resize', 'ping', 'terminal.write', 'terminal.close']);
});

test('private Server never connects a stale link after Stop, account change, revoked edition or blocked cleanup', async () => {
  for (const why of ['stop', 'account', 'rental', 'edition', 'blocked']) {
    const { byId, env, calls, frames, load, sockets, terms, state, timers, switchAccount } = privateServer();
    let done;
    env.open = () => new Promise(resolve => { done = resolve; });
    const opening = byId['pv-start-open'].onClick();
    load();
    await flush();
    if (why === 'stop') {
      byId['term-hide'].listeners.click[0]();
      await byId['pv-stop'].onClick();
    } else if (why === 'account') switchAccount();
    else if (why === 'rental') state({ ...serverReady, rentalId: 'different' });
    else if (why === 'edition') state({ ...serverReady, choice: { ...privateSize, desktop: 'gnome' } });
    else state({ configurable: true, state: 'blocked' });
    done(serverLink);
    await opening;
    assert.equal(sockets.length, 0, why);
    assert.ok(frames[0].removed && terms[0].disposed && byId['terminal-layer'].hidden, why);
    assert.deepEqual(calls, ['stop', 'account'].includes(why) ? ['gpuPv.open', 'gpuPv.stop'] : ['gpuPv.open'], why);
    assert.equal(timers.length, 0, why);
  }
});

test('private Server fails closed on setup failure, bad reply, wrong loopback links and socket loss; no reconnect', async () => {
  for (const why of ['load', 'frame', 'graphics', 'desktop', 'host', 'port', 'path', 'query', 'timeout', 'setup', 'send', 'error', 'close', 'text']) {
    const { FC, byId, env, calls, frames, load, sockets, terms, sandbox, fire, timers } = privateServer();
    if (why === 'load') {
      sandbox.Terminal = null;
      FC.loadScript = async () => { throw new Error('Unavailable'); };
    }
    const reply = { ...serverLink };
    if (why === 'graphics') reply.graphics = 'other';
    if (why === 'desktop') reply.terminal = false;
    if (why === 'host') reply.url = reply.url.replace('127.0.0.1', 'localhost');
    if (why === 'port') reply.url = reply.url.replace('4321', '65536');
    if (why === 'path') reply.url = reply.url.slice(0, -1);
    if (why === 'query') reply.url += '?extra';
    env.open = () => reply;
    const opening = byId['pv-start-open'].onClick();
    if (why === 'frame') frames[0].listeners.error[0]();
    else load();
    await opening;
    if (why === 'timeout') fire(45000);
    else if (['setup', 'send', 'error', 'close', 'text'].includes(why)) {
      const [s] = sockets;
      const late = s.onclose;
      if (why === 'setup') terms[0].onData = () => { throw new Error('Cannot connect xterm'); };
      if (why === 'send') s.send = () => { throw new Error('Disconnected'); };
      s.onopen();
      if (why === 'text') s.onmessage({ data: 'not binary' });
      else if (why === 'error' || why === 'close') s[`on${why}`]();
      assert.equal(s.readyState, 3, why);
      late();
    } else assert.equal(sockets.length, 0, why);
    byId['pv-open'].onClick();
    assert.equal(frames.length, 1, why);
    assert.ok(frames[0].removed && byId['terminal-layer'].hidden, why);
    assert.deepEqual(calls, ['load', 'frame'].includes(why) ? ['gpuPv.stop'] : ['gpuPv.open', 'gpuPv.stop'], why);
    assert.equal(timers.length, 0, why);
    assert.equal(FC.live.size, 0, why);
  }
});

test('private Rent card: show real steps, automatically open once, hide and show the same desktop until Stop', async t => {
  const { FC, byId, calls, env, frames, viewer, tell, state, fire } = privateDesktop();
  const call = t.mock.method(FC, 'call');
  let booked;
  env.rent = () => new Promise(resolve => { booked = resolve; });
  const renting = byId['pv-rent'].onClick();
  await flush();
  assert.deepEqual({ ...call.mock.calls[0].arguments[1] }, { userId: 'user', agreeHost: '1', agreeRules: '2' });
  assert.equal(byId['pv-start-percent'].text, '0%');
  state({ state: 'starting', startup: { completed: 3, total: 8 }, message: 'Type Y or N in PowerShell.' });
  assert.equal(byId['pv-start-progress'].value, 38);
  assert.equal(byId['pv-start-message'].text, 'Type Y or N in PowerShell.');
  assert.ok(byId['pv-start-open'].hidden);
  assert.ok(!byId['pv-stop'].hidden && byId['pv-open'].hidden && byId['pv-rent'].hidden);
  assert.equal(byId['pv-stop'].label, 'Cancel');
  const ready = { state: 'ready', rentalId: 'pc', startup: { completed: 8, total: 8 } };
  state(ready);
  assert.equal(byId['pv-start-percent'].text, '100%');
  assert.equal(byId['pv-start-cancel'].label, 'Stop');
  assert.ok(!byId['pv-open'].hidden && !byId['pv-stop'].hidden);
  assert.deepEqual(calls, ['gpuPv.rent']);
  booked({ rentalId: 'pc' });
  await renting;
  state(ready);
  fire(2000);
  assert.equal(frames.length, 1);
  state(ready); // The open request can still be in flight when an old state is rendered.
  byId['pv-open'].onClick();
  frames[0].listeners.load[0]();
  await flush();
  tell({ type: 'connected' });
  state({ state: 'open', rentalId: 'pc' });
  assert.equal(viewer.connects[0].fixedPixels, true);
  assert.ok(byId['desktop-files'].hidden && byId['desktop-clipboard'].hidden);
  assert.equal(byId['desktop-close'].label, 'Stop');
  assert.equal(byId['desktop-status'].text, 'Connected');
  byId['desktop-hide'].listeners.click[0]();
  assert.ok(byId['desktop-layer'].hidden);
  assert.deepEqual(env.tab, ['rent', 'market']);
  assert.equal(env.focused, 'pv-open');
  assert.equal(byId['pv-open'].label, 'Show desktop');
  assert.equal(viewer.disconnects, 0);
  byId['pv-open'].onClick();
  assert.ok(!byId['desktop-layer'].hidden);
  assert.equal(frames.length, 1);
  assert.equal(viewer.connects.length, 1);
  byId['desktop-close'].listeners.click[0]();
  assert.deepEqual(calls, ['gpuPv.rent', 'gpuPv.open', 'gpuPv.stop']);
  assert.deepEqual(call.mock.calls.slice(1).map(c => ({ ...c.arguments[1] })), [{ rentalId: 'pc' }, { rentalId: 'pc' }]);
  assert.equal(viewer.disconnects, 1);
});

test('private Rent card: manual open wins the race, and a hidden desktop shuts down without a second Stop', async () => {
  const { byId, state, calls, frames, timers, viewer } = privateDesktop();
  await byId['pv-rent'].onClick();
  state({ state: 'ready', rentalId: 'pc' });
  assert.equal(timers.length, 1);
  byId['pv-start-open'].onClick();
  assert.equal(timers.length, 0);
  byId['desktop-hide'].listeners.click[0]();
  await byId['pv-stop'].onClick();
  state({ state: 'stopping' });
  frames[0].listeners.load[0]();
  await flush();
  assert.ok(frames[0].removed);
  assert.equal(viewer.connects.length, 0);
  assert.deepEqual(calls, ['gpuPv.rent', 'gpuPv.open', 'gpuPv.stop']);
});

test('private Rent card: when ready while minimized, open once on return unless stopped', async () => {
  for (const stop of [false, true]) {
    const { byId, calls, fire, frames, sandbox, state } = privateDesktop();
    await byId['pv-rent'].onClick();
    const { document } = sandbox;
    document.hidden = true;
    state({ state: 'ready', rentalId: 'pc' });
    fire(2000);
    assert.deepEqual(calls, ['gpuPv.rent']);
    if (stop) await byId['pv-start-cancel'].onClick();
    document.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(calls, ['gpuPv.rent', stop ? 'gpuPv.stop' : 'gpuPv.open']);
    assert.equal(frames.length, stop ? 0 : 1);
  }
});

test('private Rent card: never auto-open after cancellation, account change, another rental or a blocked trial', async () => {
  for (const reason of ['cancel', 'user', 'rental', 'blocked']) {
    const { FC, byId, calls, state, timers } = privateDesktop();
    await byId['pv-rent'].onClick();
    state({ state: 'ready', rentalId: 'pc' });
    const pending = timers[0];
    if (reason === 'cancel') await byId['pv-start-cancel'].onClick();
    if (reason === 'user') FC.state.user.id = 'different';
    if (reason === 'rental') state({ state: 'ready', rentalId: 'other' });
    if (reason === 'blocked') state({ state: 'blocked', message: 'Could not connect to Ubuntu. Cleanup unverified.' });
    pending.fn();
    assert.deepEqual(calls, reason === 'cancel' ? ['gpuPv.rent', 'gpuPv.stop'] : ['gpuPv.rent'], reason);
    if (reason === 'blocked') assert.match(byId['pv-desktop-status'].text, /connect to Ubuntu.*No new permission/);
  }
});

test('the private desktop cannot fall back to a normal desktop or retry it on error', async () => {
  const p = page();
  p.FC.openDesktop({ id: 'trial', privateGpuPv: true });
  await flush();
  assert.equal(p.viewer.connects.length, 0);
  assert.equal(p.timers.length, 0);
  assert.deepEqual(p.calls, ['gpuPv.open', 'gpuPv.stop']);
  assert.equal(p.byId['desktop-reconnect'].hidden, true);
  p.FC.closeDesktop();
  assert.equal(p.calls.length, 2);
});

test('desktop window: the local GPU preview only uses the screen; closing restores Ubuntu controls', async (t) => {
  const p = page();
  const audio = {
    controls: p.FC.h('div'), note: p.FC.h('div'), connect: t.mock.fn(), disconnect() {},
  };
  p.FC.createDesktopAudio = () => audio;
  p.FC.watchRentalPing = t.mock.fn();
  const call = t.mock.method(p.FC, 'call');
  const click = (id) => p.byId[id].listeners.click[0]();
  const start = async (id, open) => {
    p.env.open = open;
    p.FC.openDesktop({ id, os: 'ubuntu2604' });
    p.frames.at(-1).listeners.load[0]();
    await flush();
    p.tell({ type: 'connected' });
    return p.viewer.connects.at(-1);
  };
  const preview = await start('trial', gpuPreview);
  assert.equal(preview.fixedPixels, true);
  assert.equal(preview.fastInput, true);
  assert.match(p.byId['desktop-title'].text, /GPU preview/);
  assert.equal(p.byId['desktop-cover'].hidden, true);
  assert.equal(p.byId['desktop-fullscreen'].hidden, false);
  assert.equal(p.byId['desktop-close'].hidden, false);
  const guestButtons = ['desktop-fast', 'desktop-files', 'desktop-clipboard'];
  p.tell({ type: 'clipboard', text: 'not a desktop' });
  for (const id of guestButtons) {
    assert.ok(p.byId[id].disabled && p.byId[id].hidden, id);
    click(id);
  }
  assert.equal(p.byId['clipboard-in'], undefined);
  assert.deepEqual(p.viewer.sizes, []);
  assert.ok(audio.controls.hidden && audio.note.hidden);
  assert.equal(audio.connect.mock.callCount(), 0);
  assert.equal(p.FC.watchRentalPing.mock.callCount(), 0);
  click('desktop-close');
  assert.deepEqual(p.calls, ['desktop.open', 'desktop.close']);
  assert.equal(call.mock.calls.at(-1).arguments[1].rentalId, 'trial');
  assert.equal(p.viewer.disconnects, 1);
  assert.equal(p.byId['desktop-status'].text, '');
  assert.equal(p.byId['desktop-cover-text'].text, '');

  const normal = await start('pc', () => ({ url: 'ws://127.0.0.1:2/desktop', desktopId: 'screen' }));
  preview.onNews({ type: 'disconnected' });
  assert.equal(normal.fixedPixels, false);
  assert.match(p.byId['desktop-title'].text, /Ubuntu/);
  assert.equal(p.byId['desktop-status'].text, 'Connected');
  for (const id of guestButtons) assert.ok(!p.byId[id].disabled && !p.byId[id].hidden, id);
  assert.ok(!audio.controls.hidden && !audio.note.hidden);
  assert.equal(audio.connect.mock.calls[0].arguments[0].desktopId, 'screen');
  assert.equal(p.FC.watchRentalPing.mock.calls[0].arguments[1].desktopId, 'screen');
  click('desktop-fast');
  assert.deepEqual(p.viewer.sizes, [true]);
  click('desktop-clipboard');
  assert.equal(p.byId['clipboard-in'].value, '');
  p.FC.closeDesktop();
});

test('desktop window: a one-shot GPU preview never reconnects after end, disconnect, failure or timeout', async () => {
  for (const reason of ['ended', 'disconnected', 'failed', 'timeout']) {
    const p = page();
    p.env.open = gpuPreview;
    p.FC.openDesktop({ id: 'trial' });
    await flush();
    if (reason === 'timeout') p.fire(45000);
    p.frames[0].listeners.load[0]();
    await flush();
    if (reason === 'timeout') assert.equal(p.viewer.connects.length, 0);
    else if (reason === 'failed') p.tell({ type: 'failed' });
    else {
      p.tell({ type: 'connected' });
      if (reason === 'ended') p.state({ id: 'trial', state: 'ended' });
      else p.tell({ type: 'disconnected', clean: false });
      p.tell({ type: 'connected' });
    }
    const failed = reason === 'failed' || reason === 'timeout';
    assert.match(p.byId['desktop-cover-text'].text, failed ? /could not open the GPU preview/i : /GPU preview has ended/i, reason);
    assert.deepEqual(p.calls, ['desktop.open', 'desktop.close'], reason);
    assert.equal(p.byId['desktop-reconnect'].hidden, true);
    p.byId['desktop-reconnect'].listeners.click[0]();
    assert.equal(p.timers.length, 0, reason);
    p.FC.closeDesktop();
    assert.deepEqual(p.calls, ['desktop.open', 'desktop.close'], reason);
    assert.equal(p.byId['desktop-status'].text, '');
  }
});

function viewerPage(Bytes = Uint8Array) {
  let now = 100;
  let resize;
  const viewers = [];
  const timers = [];
  class RFB {
    constructor() {
      this._mouseMoveTimer = null;
      this._mouseLastMoveTime = 0;
      this._rfbConnectionState = 'connected';
      this._clipboardServerCapabilitiesFormats = {};
      this._clipboardServerCapabilitiesActions = {};
      this._FBU = { rects: 0 };
      this._sock = { rQlen: () => this.queued };
      this.events = {};
      this.pastes = [];
      this.moves = [];
      viewers.push(this);
    }

    _framebufferUpdate() {
      this.queued = 0;
      this._FBU.rects = this.more ? 1 : 0;
      return !this.more;
    }

    _screenSize() { return this.viewport; }
    _requestRemoteResize() { this.requested = this._screenSize(); }
    _handleMouseMove(x, y) { this.standard = [x, y]; }

    _handleDelayedMouseMove() {
      this._mouseMoveTimer = null;
      this._mouseLastMoveTime = now;
      this.moves.push([now, this._mousePos.x, this._mousePos.y]);
    }

    addEventListener(name, fn) { this.events[name] = fn; }
    clipboardPasteFrom(text) { this.pastes.push(text); }
    disconnect() {}
  }
  const Base64 = { encode: (bytes) => Buffer.from(bytes).toString('base64') };
  const context = {
    Base64, Uint8Array: Bytes,
    RFB, initLogging() {}, window: { addEventListener(type, fn) { if (type === 'resize') resize = fn; } },
    document: { getElementById: () => ({}) }, Date: { now: () => now },
    performance: { now: () => now },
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
  return { api, viewers, RFB, Base64, timers, resize, setNow: (value) => { now = value; } };
}

test('desktop viewer: a fixed-pixel session stays lossless and does not resize the guest', () => {
  const { api, viewers, RFB, resize, timers } = viewerPage();
  RFB.messages = { clientEncodings(sock, encs) { sock.encodings = [...encs]; } };
  RFB.prototype._sendEncodings = function () { this._sock.encodings = 'adaptive'; };
  api.connect('ws://127.0.0.1:1/test', null, true, { fixedPixels: true });
  const fixed = viewers[0];
  fixed._sendEncodings();
  resize();
  assert.deepEqual(fixed._sock.encodings, [0]);
  assert.equal(fixed.resizeSession, false);
  assert.equal(timers.length, 0);
  assert.equal(api.setFastView(true), false);
  api.connect('ws://127.0.0.1:1/test');
  viewers[1]._sendEncodings();
  assert.equal(viewers[1]._sock.encodings, 'adaptive');
  assert.equal(viewers[1].resizeSession, true);
});

test('desktop viewer: encode just the tile bytes natively and keep the noVNC fallback', () => {
  let nativeCalls = 0;
  class FrameBytes extends Uint8Array {
    toBase64() {
      nativeCalls++;
      return Buffer.from(this).toString('base64');
    }
  }
  const { Base64 } = viewerPage(FrameBytes);
  const tile = FrameBytes.of(1, 251, 255, 2).subarray(1, 3);
  assert.equal(Base64.encode(tile), '+/8=');
  assert.equal(nativeCalls, 1);
  assert.equal(Base64.encode([251, 255]), '+/8=');
  class LegacyBytes extends Uint8Array {}
  LegacyBytes.prototype.toBase64 = undefined;
  assert.equal(viewerPage(LegacyBytes).Base64.encode(LegacyBytes.of(251, 255)), '+/8=');
});

test('desktop viewer: only the settled whole-pixel size goes to Ubuntu; reconnect cancels the pending resize', () => {
  const { api, viewers, resize, timers, setNow } = viewerPage();
  for (const direct of [false, true]) {
    api.connect('ws://127.0.0.1:1/test', null, direct);
    assert.equal(timers.length, 0, 'a new connection cannot inherit the previous resize');
    const r = viewers.at(-1);
    r.viewport = { w: 948.75, h: 684.667 };
    r._requestRemoteResize();
    assert.deepEqual({ ...r.requested }, { w: 948, h: 684 });
    setNow(200);
    resize();
    setNow(250);
    r.viewport = { w: 1664, h: 1110.667 };
    resize();
    assert.equal(r.scaleViewport, true);
    assert.equal(r.resizeSession, false);
    assert.equal(timers.length, 1);
    const timer = timers.shift();
    assert.equal(timer.at, 430);
    timer.fn();
    assert.equal(r.resizeSession, true);
    r._requestRemoteResize();
    assert.deepEqual({ ...r.requested }, { w: 1664, h: 1110 });
    resize();
  }
  api.disconnect();
  assert.equal(timers.length, 0);
});

test('desktop viewer: no lossy legacy clipboard pastes or events from a retired viewer', () => {
  const { api, viewers } = viewerPage();
  const received = [];
  const listen = (e) => received.push(e.text);
  api.connect('ws://127.0.0.1:1/test', listen);
  const first = viewers[0];
  assert.equal(api.sendClipboard('caf\u00e9'), true);
  assert.equal(api.sendClipboard('\u0939\u0940'), false);
  assert.deepEqual(first.pastes, ['caf\u00e9']);
  api.connect('ws://127.0.0.1:2/test', listen, true);
  const next = viewers[1];
  next._clipboardServerCapabilitiesFormats[1] = true;
  next._clipboardServerCapabilitiesActions[1 << 27] = true;
  assert.equal(api.sendClipboard('\u0939\u0940'), true);
  assert.deepEqual(next.pastes, ['\u0939\u0940']);
  first.events.clipboard({ detail: { text: 'stale' } });
  next.events.clipboard({ detail: { text: 'current' } });
  api.disconnect();
  next.events.clipboard({ detail: { text: 'closed' } });
  assert.deepEqual(received, ['current']);
  assert.throws(() => api.sendClipboard('offline'), /disconnected/);
});

test('desktop viewer: slow large redraws use less data and recover without counting idle time or cursor updates', () => {
  const { api, viewers, setNow } = viewerPage();
  for (const fast of [false, true]) {
    api.connect('ws://127.0.0.1:1/test', null, fast);
    const r = viewers.at(-1);
    let at = 1000;
    const frame = (duration, bytes = 48000) => {
      setNow(at);
      r.queued = bytes / 2;
      r.more = true;
      assert.equal(r._framebufferUpdate(), false);
      setNow(at + duration);
      r.queued = bytes / 2;
      r.more = false;
      assert.equal(r._framebufferUpdate(), true);
      at += duration + 2000;
    };
    assert.equal(r.qualityLevel, 6, 'each connection starts fresh');
    frame(180);
    frame(170, 200);
    assert.equal(r.qualityLevel, 6);
    frame(20);
    frame(150);
    assert.equal(r.qualityLevel, 6, 'one isolated stall is not a slow link');
    frame(160);
    assert.equal(r.qualityLevel, 3);
    for (let i = 0; i < 5; i++) {
      frame(1, 200);
      frame(60);
    }
    assert.equal(r.qualityLevel, 3, 'small or borderline updates cannot cause oscillation');
    for (let i = 0; i < 4; i++) frame(15);
    assert.equal(r.qualityLevel, 6, 'normal quality returns after sustained fast delivery');
  }
});

test('desktop viewer: direct bursts send the latest point next task without a fixed delay', () => {
  const { api, viewers, timers, setNow } = viewerPage();
  api.connect('ws://127.0.0.1:1/secret');
  viewers[0]._handleMouseMove(1, 2);
  assert.deepEqual(viewers[0].standard, [1, 2], 'non-direct links keep standard mouse handling');
  api.connect('ws://127.0.0.1:1/secret', null, true);
  const fast = viewers[1];
  fast._handleMouseMove(0, 0);
  setNow(101);
  fast._handleMouseMove(1, 1);
  fast._handleMouseMove(2, 3);
  assert.deepEqual(fast.moves, [[100, 0, 0]]);
  assert.equal(timers.length, 1, 'a burst queues only the most recent position');
  const timer = timers.pop();
  assert.equal(timer.at, 101);
  setNow(timer.at);
  timer.fn();
  assert.deepEqual(fast.moves, [[100, 0, 0], [101, 2, 3]]);
  setNow(80);
  fast._handleMouseMove(4, 5);
  assert.deepEqual(fast.moves.at(-1), [80, 4, 5], 'a clock correction cannot freeze the pointer');
});

test('Fast view caps the guest redraw, not the local viewport, and restores normal quality and input', () => {
  const { api, viewers, timers, setNow } = viewerPage();
  for (const direct of [false, true]) {
    api.connect('ws://127.0.0.1:1/test', null, direct);
    const r = viewers.at(-1);
    r.viewport = { w: 1920, h: 1080 };
    assert.equal(api.setFastView(true), true);
    assert.deepEqual({ ...r.requested }, direct ? { w: 1280, h: 720 } : { w: 960, h: 540 });
    assert.deepEqual({ ...r._screenSize() }, r.viewport);
    r.viewport = { w: 800, h: 500 };
    r._requestRemoteResize();
    assert.deepEqual({ ...r.requested }, r.viewport, 'never enlarge a small window');
    r.viewport = { w: 1600, h: 1200 };
    r._requestRemoteResize();
    assert.deepEqual({ ...r.requested }, direct ? { w: 960, h: 720 } : { w: 720, h: 540 });
    for (let i = 0; i < 6; i++) {
      r.queued = 65536;
      r._framebufferUpdate();
    }
    assert.equal(r.qualityLevel, 3);
    setNow(100);
    r._handleMouseMove(1, 2);
    setNow(101);
    r._handleMouseMove(3, 4);
    const timer = timers.pop();
    assert.equal(timer.at, direct ? 101 : 108);
    setNow(timer.at);
    timer.fn();
    assert.deepEqual(r.moves.at(-1), [timer.at, 3, 4]);
    api.setFastView(false);
    assert.equal(r.qualityLevel, 6);
    assert.deepEqual({ ...r.requested }, r.viewport);
    api.disconnect();
    assert.equal(api.setFastView(true), false);
  }
});
