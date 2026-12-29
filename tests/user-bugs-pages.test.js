'use strict';
// Bugs a tester found by using the app like a real person: quitting from the tray, the start screen, My stuff, the
// wallet, dropped files and Settings.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const root = path.join(__dirname, '..');
const read = (...file) => fs.readFileSync(path.join(root, ...file), 'utf8').replace(/\r\n/g, '\n');
const plain = (value) => JSON.parse(JSON.stringify(value));
// One function out of a file that can't be loaded here (Electron's main process, the page's start).
function cut(source, name) {
  const found = source.match(new RegExp(`\\n( *)(?:async )?function ${name}\\([\\s\\S]*?\\n\\1}\\n`));
  assert.ok(found, `${name} is there`);
  return found[0];
}

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = '';
    this.value = '';
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.parentNode = null;
    this.offsetHeight = 0;
    this.attributes = {};
    this.listeners = {};
    this._text = '';
    const names = new Set();
    this.classList = {
      add: (...list) => list.forEach((name) => names.add(name)),
      remove: (...list) => list.forEach((name) => names.delete(name)),
      contains: (name) => names.has(name),
      toggle: (name, on) => ((on ?? !names.has(name)) ? names.add(name) : names.delete(name)),
    };
  }
  set className(value) { String(value).split(/\s+/).filter(Boolean).forEach((name) => this.classList.add(name)); }
  get isConnected() { return true; }
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes.flat(Infinity)) {
      if (node === null || node === undefined || node === false) continue;
      const child = typeof node === 'object' ? node : Object.assign(new Node('#text'), { _text: String(node) });
      child.remove();
      child.parentNode = this;
      this.children.push(child);
    }
  }
  appendChild(node) { this.append(node); return node; }
  insertBefore(node, before) {
    node.remove();
    node.parentNode = this;
    const at = before ? this.children.indexOf(before) : -1;
    if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
    return node;
  }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((child) => child !== this); this.parentNode = null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(name, run) { (this.listeners[name] ||= []).push(run); }
  removeEventListener() {}
  fire(name, event = {}) { return (this.listeners[name] || []).map((run) => run({ preventDefault() {}, currentTarget: this, ...event })); }
  find(test) { return test(this) ? this : this.children.reduce((hit, child) => hit || child.find(test), null); }
  all(test) { return [...(test(this) ? [this] : []), ...this.children.flatMap((child) => child.all(test))]; }
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

// The real My stuff scripts on a small pretend page.
function page() {
  const document = {
    createElement: (tag) => new Node(tag), createElementNS: (_ns, tag) => new Node(tag),
    createTextNode: (text) => Object.assign(new Node('#text'), { _text: String(text) }),
    addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    body: new Node('body'), documentElement: new Node('html'),
  };
  const asked = [];
  const context = vm.createContext({
    document, console, setTimeout, clearTimeout, setInterval, clearInterval, Intl, Date, Node, HTMLElement: Node,
    localStorage: { getItem: () => null, setItem() {} }, navigator: { userAgent: '' }, location: { search: '' },
    addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
  });
  context.window = context;
  for (const file of ['util.js', 'widgets.js']) vm.runInContext(read('app', 'ui', 'js', file), context, { filename: file });
  const { FC } = context;
  Object.assign(FC, {
    state: { user: { id: 'me' }, hub: { connected: true, version: 16 }, rented: [], rentals: [], hosting: [] },
    icon: () => new Node('svg'), hasIcon: () => true, toast() {}, call: async () => ({}), confirm: async (question) => { asked.push(question); return false; },
    requireAccount: () => true, goTab() {}, goRent() {}, dialog() {},
    reportButton: () => new Node('button'), renderFarm: () => ({ el: new Node('div'), update() {} }),
  });
  for (const file of ['files.js', 'computers.js', 'tab-mystuff.js', 'wallet.js']) vm.runInContext(read('app', 'ui', 'js', file), context, { filename: file });
  FC.gpuDemoBox = () => ({ el: new Node('div'), update() {} });
  return { FC, context, asked };
}

const usage = { cpuPct: 1, ramGb: 1, diskGb: 1 };
const pc = (id, state, more) => ({ id, kind: 'minipc', os: 'terminal', state, host: 'Host #B3E1', spec: { cores: 1, ramGb: 2, diskGb: 8 }, usage,
  startedAt: '2026-12-28T10:00:00Z', ratePerHour: 5.416667, spentCredits: 0.128, storageOnStop: null, ...more });

function myStuff() {
  const { FC, asked, context } = page();
  const panel = new Node('section');
  FC.tabs.mystuff.mount(panel);
  const sharing = { minipc: {}, storage: {}, gpu: {} };
  const draw = (rentals, more) => {
    Object.assign(FC.state, { rentals, sharing, storage: { quotaGb: 0, usedGb: 0, files: [] } }, more);
    FC.tabs.mystuff.update(FC.state);
  };
  const byId = (id) => panel.find((node) => node.id === id);
  const act = (card, name) => card.find((node) => node.dataset.act === name);
  return { FC, asked, context, panel, draw, byId, act, cards: () => byId('mystuff-rentals').children, old: () => byId('mystuff-older').children };
}

// ---- No. 8: Quit in the tray menu

const quitReasons = (() => {
  const main = read('app', 'main', 'main.js');
  const context = vm.createContext({ Date });
  vm.runInContext(`${main.match(/const ownGpuPcOn = .+;/)[0]}\n${cut(main, 'quitReasons')}`, context);
  return (state) => plain(context.quitReasons(state));
})();

test('Quit asks when somebody uses this PC or it is a backup PC, and quits at once when nobody does', () => {
  assert.deepEqual(quitReasons({ hosting: [], rented: [] }), []);
  assert.deepEqual(quitReasons(null), [], 'no state yet: Quit must still work');
  assert.deepEqual(quitReasons({ hosting: [{ id: 'a', kind: 'minipc', state: 'ended', role: 'main' }] }), []);
  const used = quitReasons({ hosting: [{ id: 'a', kind: 'minipc', state: 'active', role: 'main' }] });
  assert.equal(used.length, 1);
  assert.match(used[0], /^Someone is using your PC right now\. If you quit, their PC stops and you can lose Trust Score points\./);
  const until = new Date(Date.now() + 3600000).toISOString();
  const backup = quitReasons({ hosting: [{ id: 'a', kind: 'minipc', state: 'active', role: 'backup' }], rented: [{ id: 'a', role: 'backup', backup: { until } }] });
  assert.equal(backup.length, 1, 'a backup PC does not run the rented PC');
  assert.match(backup[0], /^Your PC is a backup PC for someone until .+ you can lose 3 Trust Score points/);
});

test('No. 8: the question keeps FastCompute open unless the person presses "Quit anyway"', async () => {
  const main = read('app', 'main', 'main.js');
  const asked = [];
  let quits = 0;
  let answer = 0;
  const context = vm.createContext({ Date, quitting: false, lastState: { hosting: [] }, app: { quit: () => { quits++; } },
    dialog: { showMessageBox: async (question) => { asked.push(question); return { response: answer }; } } });
  vm.runInContext(`${main.match(/const ownGpuPcOn = .+;/)[0]}\n${main.match(/let askingToQuit = .+;/)[0]}\n${cut(main, 'quitReasons')}\n${cut(main, 'quitFromTray')}`, context);
  context.lastState = { hosting: [{ id: 'a', kind: 'minipc', state: 'active', role: 'main' }] };
  await context.quitFromTray();
  assert.deepEqual([quits, context.quitting], [0, false]);
  const { buttons, defaultId, cancelId, message } = asked[0];
  assert.deepEqual(plain([buttons, defaultId, cancelId]), [['Keep FastCompute open', 'Quit anyway'], 0, 0], 'Enter and Esc keep it open');
  assert.equal(message, 'Someone is using your PC right now.');
  answer = 1;
  await context.quitFromTray();
  assert.deepEqual([quits, context.quitting], [1, true]);
  Object.assign(context, { quitting: false, lastState: { hosting: [] } });
  await context.quitFromTray();
  assert.deepEqual([quits, asked.length], [2, 2], 'nobody uses this PC: no question');
});

// ---- No. 9: everything ends after Quit

function stopEngineWith(parts) {
  const main = read('app', 'main', 'main.js');
  const context = vm.createContext({ log() {}, gpuPv: null, lastState: null, afterStop: null, ...parts });
  vm.runInContext(`${main.match(/const STOP_LIMIT_MS = [\s\S]+?const ownGpuPcOn = .+;/)[0]}\n${cut(main, 'stopEngine')}\n${cut(main, 'isGone')}`, context);
  return context.stopEngine();
}

// Quit with a made-up engine and clock. The engine starts, ends by itself and is reported as ended at these times (ms).
// Gives back when Quit went on and when the engine was ended.
async function quit({ starts = 0, ends = Infinity, reported = ends, stubborn = false, ...parts } = {}) {
  let now = 0;
  let endedAt = null;
  const engine = Object.assign(new EventEmitter(), { postMessage: (message) => assert.equal(message.type, 'stop') });
  Object.defineProperty(engine, 'pid', { get: () => (now < starts ? undefined : 7) });
  const kill = (pid, signal) => {
    if (pid !== 7) throw Object.assign(new TypeError('not a PID'), { code: 'ERR_INVALID_ARG_TYPE' });
    if (now >= ends) throw Object.assign(new Error('it has ended'), { code: 'ESRCH' });
    if (!signal) return;
    endedAt ??= now;
    if (!stubborn) ends = Math.min(ends, endedAt + 200);
  };
  const wait = (run, ms) => { now += ms; if (now >= reported) engine.emit('exit', 0); setImmediate(run); };
  await stopEngineWith({ engineProc: engine, process: { kill }, performance: { now: () => now }, setTimeout: wait, ...parts });
  return [now, endedAt];
}
const ownGpuPc = { gpuPv: {}, lastState: { gpuPvDesktop: { state: 'ready' } } };

test('No. 9: on Quit rented PCs get their time to turn off, and an engine that ends by itself is never ended', async () => {
  assert.deepEqual(await quit({ ends: 10000 }), [10000, null]);
  assert.deepEqual(await quit({ ends: 80000, ...ownGpuPc }), [80000, null], 'the own GPU PC may need longer');
  assert.deepEqual(await quit({ starts: 3000, ends: 5000 }), [5000, null], 'the engine was still starting');
});

test('No. 9: an engine that never answers is ended after its time, and Quit goes on when it is gone', async () => {
  assert.deepEqual(await quit(), [15200, 15000]);
  assert.deepEqual(await quit(ownGpuPc), [90200, 90000]);
  assert.deepEqual(await quit({ stubborn: true }), [20000, 15000], 'even if Windows does not end it');
});

test('No. 9: Quit does not wait for a late report that the engine has ended, except to take a hotfix back out', async () => {
  assert.deepEqual(await quit({ ends: 300, reported: Infinity }), [300, null]);
  assert.deepEqual(await quit({ ends: 300, reported: 2000, afterStop() {} }), [2000, null]);
});

test('No. 9: on Quit every process of the app gets a high priority first, so that a busy PC does not keep it for minutes', async () => {
  const did = [];
  let quitHandler;
  const os = { constants: require('node:os').constants, setPriority(pid, priority) {
    if (pid === 2) throw new Error('it has ended already');
    did.push([pid, priority]);
  } };
  const app = { on: (name, run) => { quitHandler = run; }, quit: () => did.push('quit'), getAppMetrics: () => [{ pid: 1 }, { pid: 2 }, { pid: 3 }] };
  const context = vm.createContext({ app, require: (name) => ({ 'node:os': os })[name], stopEngine: async () => did.push('stop'), BrowserWindow: { getAllWindows: () => [] }, tray: null, afterStop: null,
    engineStopped: false, engineStopping: false, trialCleanExit() {}, closeGpuPool() {}, log() {}, gpuRunner: null, relayRunner: null, hubProc: null });
  const main = read('app', 'main', 'main.js');
  vm.runInContext(`${main.match(/^const os = .+;/m)?.[0]}\n${main.match(/app\.on\('before-quit', [\s\S]+?\n  \}\);/)[0]}`, context);
  quitHandler({ preventDefault() {} });
  await new Promise((next) => setImmediate(next));
  const high = os.constants.priority.PRIORITY_HIGH;
  assert.deepEqual(did, [[1, high], [3, high], 'stop', 'quit']);
});

test('No. 9: with an engine that hangs its helpers end too, but not what the person opened', async () => {
  const runs = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
  const engine = spawn(process.execPath, ['-e', `const wait = 'setTimeout(() => {}, 60000)';
    const start = (more) => require('node:child_process').spawn(process.execPath, ['-e', wait], { stdio: 'ignore', windowsHide: true, ...more }).pid;
    console.log(start() + ' ' + start({ detached: true }));
    eval(wait);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [helper, opened] = String(await new Promise((done) => engine.stdout.once('data', done))).split(' ').map(Number);
  assert.ok([engine.pid, helper, opened].every(runs));
  engine.postMessage = () => {}; // told to stop, but never does
  let now = 0;
  await stopEngineWith({ engineProc: engine, process, performance: { now: () => now },
    setTimeout: (run, ms) => { now += ms; if (now < 15000) setImmediate(run); else setTimeout(run, ms); } });
  for (let i = 0; i < 250 && (runs(engine.pid) || runs(helper)); i++) await new Promise((next) => setTimeout(next, 20));
  const left = [engine.pid, helper, opened].filter(runs);
  left.forEach((pid) => process.kill(pid));
  assert.deepEqual(left, [opened]);
});
// ---- links to other sites

test('on Discord only an invite opens, exactly as Discord writes it; other https pages open as before', async () => {
  const main = read('app', 'main', 'main.js');
  const opened = [];
  const context = vm.createContext({ URL, shell: { openExternal: async (url) => { opened.push(url); } } });
  const fromPage = main.match(/setWindowOpenHandler\((\(\{ url \}\) => \{[\s\S]+?\n {2}\})\);/)[1];
  vm.runInContext(`${cut(main, 'mayOpen')}\n${cut(main, 'handleBridge')}\nvar fromPage = ${fromPage};`, context);
  const open = async (url) => {
    opened.length = 0;
    const said = await context.handleBridge({ op: 'openExternal', args: { url } }).then(() => 'opened', (err) => err.message);
    context.fromPage({ url });
    return [said, ...opened];
  };
  for (const url of ['https://discord.gg/ApKMYvJSjB', 'https://discord.com/invite/ApKMYvJSjB', 'https://discord.gg/fast-compute-1',
    'https://github.com/Ishaanplaysz/FastCompute/releases/latest', 'https://example.com:8443/a/?b=c#d']) {
    assert.deepEqual(await open(url), ['opened', url, url], url);
  }
  for (const url of ['http://discord.gg/ApKMYvJSjB', 'discord://discord.gg/ApKMYvJSjB', 'javascript:alert(1)//https://discord.gg/ApKMYvJSjB', 'https://', '',
    'https://me@discord.gg/ApKMYvJSjB', 'https://me:pw@discord.gg/ApKMYvJSjB', 'https://discord.gg:443/ApKMYvJSjB', 'https://discord.com:8443/invite/ApKMYvJSjB',
    'https://discord.gg', 'https://discord.gg/', 'https://discord.gg/ApKMYvJSjB/', 'https://discord.gg/ApKMYvJSjB/more', 'https://discord.gg/invite/ApKMYvJSjB',
    'https://discord.gg/ApKMYvJSjB?a=b', 'https://discord.gg/ApKMYvJSjB#a', 'https://discord.gg/ApKMYvJSjB\n', 'https://discord.gg/a_b', 'https://discord.gg/a%62',
    'https://discord.gg/é', 'https://discord.com', 'https://discord.com/ApKMYvJSjB', 'https://discord.com/invite/', 'https://discord.com/invite/a/b',
    'https://discord.com/invite/../login', 'https://discord.com/Invite/ApKMYvJSjB', 'https://discord.com/channels/1/2', 'https://discord.com/api/webhooks/1/a',
    'https://www.discord.com/invite/ApKMYvJSjB', 'https://cdn.discord.com/a', 'https://discord.gg./ApKMYvJSjB', 'https://DISCORD.gg/ApKMYvJSjB',
    'https://%64iscord.gg/ApKMYvJSjB', 'https://ｄiscord.gg/ApKMYvJSjB', 'https:\\\\discord.gg\\ApKMYvJSjB', 'https:///discord.gg/ApKMYvJSjB']) {
    assert.deepEqual(await open(url), ['only https links can be opened'], url);
  }
});

// ---- No. 18: the start screen

test('a signed-in person sees the start screen until the account is here, not the sign-in page', () => {
  const app = read('app', 'ui', 'js', 'app.js');
  const context = vm.createContext({});
  vm.runInContext(`${app.match(/const SIGN_IN_MS = \d+;/)[0]}\n${cut(app, 'waitsForAccount')}`, context);
  const state = { user: null, blocked: null, hub: { status: 'ok' }, accounts: [] };
  assert.equal(context.waitsForAccount(state, true, 0), true, 'signed in last time: wait');
  assert.equal(context.waitsForAccount({ ...state, user: { id: 'me' } }, true, 0), false);
  assert.equal(context.waitsForAccount(state, false, 0), false, 'signed out: the sign-in page at once');
  assert.equal(context.waitsForAccount(state, true, 60000), false, 'the hub answers but no account comes: sign in again');
  assert.equal(context.waitsForAccount({ ...state, hub: { status: 'old' } }, true, 0), false, 'the "too old" page must show');
});

// ---- My stuff

test('No. 14: a PC that ran says "Connecting again", not "Booting", while the internet is gone', () => {
  const { FC, draw, cards } = myStuff();
  draw([pc('a', 'booting', { reconnecting: true })], { hub: { connected: false, version: 16 } });
  assert.match(cards()[0].textContent, /Connecting again….*Your internet is gone\. Your PC connects again by itself/);
  assert.doesNotMatch(cards()[0].textContent, /Booting|Turning the computer on/);
  assert.equal(FC.rentalSpecial(pc('a', 'booting')), null, 'without the new field the page works as before');
  assert.equal(FC.rentalSpecial(pc('a', 'ended', { reconnecting: true })), null);
});

test('No. 12: a PC started on the other PC says so and shows only what works here', () => {
  const { draw, cards, act } = myStuff();
  draw([pc('a', 'booting', { otherPc: true, message: 'This rental is not yours.', login: { username: 'fc' } })]);
  const card = cards()[0];
  assert.match(card.textContent, /You started this on your other PC\. Open FastCompute there to use it\. You can stop it here\./);
  assert.doesNotMatch(card.textContent, /not yours|Booting/);
  assert.deepEqual(['terminal', 'desktop', 'timer', 'stop'].map((name) => act(card, name).hidden), [true, true, true, false]);
});

test('No. 17: while the price question waits, the card says that nothing is charged', () => {
  const { FC, draw, cards } = myStuff();
  const waits = { rented: [{ id: 'a', role: 'renter', ask: { before: 1, after: 5.42 } }] };
  draw([pc('a', 'failover')], waits);
  assert.match(cards()[0].textContent, /Paused\. Nothing is charged until you answer\. · spent 0\.13/);
  assert.doesNotMatch(cards()[0].textContent, /credits per hour/);
  draw([pc('a', 'active')], { rented: [] });
  assert.match(cards()[0].textContent, /5\.42 credits per hour/, 'two decimals, not 5.416667');
  assert.equal(FC.shortCredits(0.002625), '0.0026');
});

test('No. 25: the card and the stop question use the same name', async () => {
  const { draw, cards, act, asked } = myStuff();
  draw([pc('a', 'active')]);
  const title = cards()[0].find((node) => node.classList.contains('rental-title')).textContent;
  assert.equal(title, 'PC @ Host #B3E1');
  await Promise.all(act(cards()[0], 'stop').fire('click'));
  assert.ok(asked[0].text.startsWith(`${title} will be turned off.`), asked[0].text);
});

test('No. 21: a card keeps its place, its buttons and its height when a PC gets ready or stops', () => {
  const { FC, draw, cards, act } = myStuff();
  const other = pc('b', 'active', { startedAt: '2026-12-27T10:00:00Z' });
  draw([pc('a', 'booting'), other]);
  FC.tabs.mystuff.onShow();
  const order = () => Array.from(cards(), (el) => el.fcRental.id);
  assert.deepEqual(order(), ['b', 'a']);
  const card = cards()[1];
  card.offsetHeight = 372;
  assert.deepEqual([act(card, 'terminal').hidden, act(card, 'terminal').disabled], [false, true], 'its button has its place already');
  draw([pc('a', 'active'), other]);
  assert.deepEqual(order(), ['b', 'a'], 'it does not jump to the top');
  assert.deepEqual([act(card, 'terminal').hidden, act(card, 'terminal').disabled], [false, false]);
  assert.match(card.textContent, /Your PC is ready\. Press Open terminal\./);
  draw([pc('a', 'ended', { message: 'You stopped it.' }), other]);
  assert.equal(card.style.minHeight, '372px');
  FC.tabs.mystuff.onShow();
  assert.equal(card.style.minHeight, '', 'the next visit starts fresh');
});

test('No. 29: running first, then the newest stopped one; older ones are lines, and nothing useful is hidden', () => {
  const { draw, cards, old, byId } = myStuff();
  const stopped = [1, 2, 3, 4, 5, 6].map((day) => pc(`old${day}`, 'ended', { startedAt: `2026-12-0${day}T10:00:00Z` }));
  draw([...stopped, pc('live', 'active', { startedAt: '2026-11-01T10:00:00Z' })]);
  assert.deepEqual(Array.from(cards(), (el) => el.fcRental.id), ['live', 'old6']);
  assert.deepEqual(Array.from(old(), (el) => el.fcItem.id), ['old5', 'old4', 'old3']);
  assert.match(old()[0].textContent, /^PC @ Host #B3E1Stopped.*0\.13 credits$/);
  assert.equal(byId('mystuff-show-older').hidden, false);
  byId('mystuff-show-older').fire('click');
  assert.equal(old().length, 5);
  assert.equal(byId('mystuff-show-older').hidden, true);
});

test('No. 29: a stopped computer whose storage still costs money stays a big card', () => {
  const { FC } = page();
  const copy = { id: 's', kind: 'storage', computerId: 'c', state: 'active' };
  const items = [{ id: 'x', state: 'ended' }, { id: 'computer-c', isComputer: true, parts: [pc('p', 'ended', { computerId: 'c' }), copy] }, { id: 'y', state: 'ended' }];
  assert.deepEqual(plain(FC.splitRentals(items)).old.map((item) => item.id), ['y']);
});

test('No. 24: a stopped computer says "You stopped it." once', () => {
  const { draw, cards } = myStuff();
  draw([pc('p', 'ended', { computerId: 'c', message: 'You stopped it.' })]);
  assert.equal(cards()[0].textContent.split('You stopped it.').length - 1, 1);
});

test('No. 41: "spent" is only the rent, and storage paid ahead has its own number', () => {
  const { draw, cards } = myStuff();
  const parts = [pc('p', 'active', { computerId: 'c', ratePerHour: 3.08, spentCredits: 0.02 }),
    { id: 's', kind: 'storage', computerId: 'c', state: 'active', spec: { gb: 10 }, spentCredits: 10 }];
  draw(parts);
  assert.match(cards()[0].textContent, /3\.08 credits per hour · spent 0\.02 credits · storage 10\.00 credits/);
  draw(parts.map((part) => ({ ...part, state: 'ended' })));
  assert.match(cards()[0].textContent, /Spent 0\.02 credits · storage 10\.00 credits/);
});

// ---- No. 30: the wallet

test('No. 30: minutes of one rental are one line per day with the exact sum', () => {
  const { FC } = page();
  const minute = (n, more) => ({ amount: -0.002625, unit: 'credits', reason: 'rent', at: new Date(Date.UTC(2026, 11, 28, 12, n)).toISOString(), rentalId: 'a', hold: null, ...more });
  const ledger = Array.from({ length: 10 }, (_, n) => minute(n));
  const known = { rentals: [{ id: 'a', kind: 'minipc', host: 'Host #B3E1' }] };
  const [row, ...rest] = FC.creditRows(ledger, known);
  assert.equal(rest.length, 0);
  assert.deepEqual([row.text, row.value], ['You rented a PC from Host #B3E1 · 10 minutes', '-0.03 credits']);
  // 40 x 0.002625 = 0.105: rounding every line first would give 0.12
  assert.equal(FC.creditRows(Array.from({ length: 40 }, (_, n) => minute(n)), known)[0].value, '-0.11 credits');
  assert.equal(FC.creditRows([minute(0), minute(1, { rentalId: 'b' }), minute(2, { at: '2026-12-26T12:00:00Z' })], known).length, 3, 'other rental, other day');
  assert.equal(FC.creditRows([minute(0, { rentalId: null }), minute(1, { rentalId: null })]).length, 2, 'without a rental id: as before');
  assert.match(FC.creditRows(ledger, { ...known, cut: true })[0].text, /the last 10 minutes$/);
});

test('No. 30: the open wallet shows one line per rental and no six-digit amounts', async () => {
  const { FC } = page();
  let body;
  FC.dialog = (d) => { body = d.body; return { closed: new Promise(() => {}), close() {} }; };
  const ledger = [0, 1, 2].map((n) => ({ amount: -0.002625, unit: 'credits', reason: 'rent', at: `2026-12-28T12:0${n}:00Z`, rentalId: 'a', kind: 'minipc', name: 'Host #B3E1' }));
  FC.call = async (name) => (name === 'wallet.earnings'
    ? [{ day: '2026-12-27', credits: 0.003481 }, { day: '2026-12-28', credits: 2 }] : { ledger, trust: [] });
  FC.state.user = { id: 'me', credits: 5, trust: 10 };
  FC.openWallet();
  await new Promise(setImmediate);
  const text = (id) => body.find((node) => node.id === id).textContent;
  assert.match(text('wallet-week'), /^2 credits in 7 days.*0\.0035.*2$/);
  assert.equal(body.find((node) => node.id === 'wallet-history').children.length, 1);
  assert.match(text('wallet-history'), /^You rented a PC from Host #B3E1 · 3 minutes.*-0\.0079 credits$/);
});

// ---- No. 19: dropping files

test('No. 19: dropped files are added without opening the file window', async () => {
  const { FC, context } = page();
  const calls = [];
  FC.call = async (method) => { calls.push(method); return {}; };
  context.fc = { dropFiles: async (files) => { calls.push(files.map((file) => file.name)); return { started: files.length }; } };
  const zone = FC.filesBox().el.find((node) => node.id === 'files-dropzone');
  await Promise.all(zone.fire('drop', { dataTransfer: { files: [{ name: 'cat.png' }] } }));
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(plain(calls), [['cat.png']]);
});

test('No. 19: only real files go on, never folders or made-up paths', () => {
  const context = vm.createContext({ path, fs });
  vm.runInContext(cut(read('app', 'main', 'main.js'), 'droppedFiles'), context);
  const file = path.join(root, 'package.json');
  assert.deepEqual(plain(context.droppedFiles([file, root, 'package.json', path.join(root, 'no-such-file'), '', 5])), [file]);
  assert.deepEqual(plain(context.droppedFiles('x')), []);
});

// ---- My safe files: deleting several files and clearing failed uploads

function safeFiles() {
  const { FC, context } = page();
  const timers = new Map();
  const keys = [];
  const calls = [];
  const asked = [];
  const answer = { yes: true };
  let n = 0;
  Object.assign(context, { setTimeout: (run, ms) => { timers.set(++n, { run, ms }); return n; }, clearTimeout: (id) => timers.delete(id) });
  context.document.addEventListener = (name, run) => { if (name === 'keydown') keys.push(run); };
  FC.call = async (method, params) => { calls.push([method, params]); return {}; };
  FC.confirm = async (question) => { asked.push(question.title); return answer.yes; };
  FC.ui.setLabel = (btn, label) => { btn.label = label; };
  const box = FC.filesBox();
  const byId = (id) => box.el.find((node) => node.id === id);
  const rows = () => byId('files-list').children;
  return {
    timers, keys, calls, asked, answer, byId, rows,
    draw: (files, user = 'me') => box.update({ user: { id: user }, storage: { quotaGb: 0, usedGb: 0, files } }),
    picked: () => rows().filter((row) => row.getAttribute('aria-checked') === 'true').map((row) => row.fcFile.id),
    shown: () => (byId('files-select').parentNode.hidden ? [] : ['select', 'clear-failed', 'clear-all', 'cancel', 'delete-picked'].filter((id) => !byId(`files-${id}`).hidden)),
    press: (id) => Promise.all(byId(`files-${id}`).fire('click')),
  };
}
const safeFile = (id, more) => ({ id, name: `${id}.txt`, size: 5, uploadedAt: '2026-12-28T10:00:00Z', copies: 0, ...more });

test('My safe files: hold a file, tap or type to pick more, and only those are deleted', async () => {
  const { timers, keys, calls, asked, byId, rows, draw, picked, shown, press } = safeFiles();
  const files = ['a', 'b', 'c'].map((id) => safeFile(id, { copies: 2 }));
  const down = (row) => row.fire('pointerdown', { clientX: 10, clientY: 10 });
  const tap = (row) => { down(row); row.fire('pointerup'); row.fire('click'); };
  draw(files);
  tap(rows()[0]);
  down(rows()[0]);
  rows()[0].fire('pointermove', { clientX: 10, clientY: 40 });
  assert.deepEqual([timers.size, picked(), shown()], [0, [], ['select', 'clear-all']], 'a tap and scrolling pick nothing');

  down(rows()[0]);
  const [{ run, ms }] = timers.values();
  run();
  rows()[0].fire('pointerup');
  rows()[0].fire('click');
  assert.deepEqual([ms, picked(), shown()], [500, ['a'], ['cancel', 'delete-picked']], 'letting go keeps it picked');
  tap(rows()[1]);
  rows()[2].fire('keydown', { key: ' ' });
  assert.equal(byId('files-delete-picked').label, 'Delete (3)');
  rows()[2].fire('keydown', { key: 'Enter' });
  draw(files.slice(1));
  assert.deepEqual(picked(), ['b'], 'a went away meanwhile, c was taken off again');
  await press('delete-picked');
  assert.deepEqual(plain(calls), [['files.deleteMany', { fileIds: ['b'] }]]);
  assert.deepEqual([asked, picked(), shown()], [['Delete this file?'], [], ['select', 'clear-all']]);

  for (const leave of [() => keys.forEach((key) => key({ key: 'Escape', preventDefault() {} })), () => press('cancel'), () => draw(files, 'somebody-else')]) {
    await press('select');
    assert.equal(byId('files-delete-picked').disabled, true);
    tap(rows()[0]);
    assert.equal(picked().length, 1);
    await leave();
    assert.deepEqual([picked(), shown(), calls.length], [[], ['select', 'clear-all'], 1]);
  }
});

test('My safe files: a clear button shows only when it can do something; Clear all asks first', async () => {
  const { calls, asked, answer, draw, shown, press } = safeFiles();
  const shownFor = (...files) => { draw(files); return shown(); };
  assert.deepEqual(shownFor(), []);
  assert.deepEqual(shownFor(safeFile('stored', { copies: 1 })), ['clear-all']);
  assert.deepEqual(shownFor(safeFile('uploading', { progress: 10 }), safeFile('checking')), ['select', 'clear-all']);
  assert.deepEqual(shownFor(safeFile('ended', { gone: true })), ['clear-failed', 'clear-all']);
  const files = [safeFile('stored', { copies: 1 }), safeFile('stopped', { error: 'interrupted' })];
  assert.deepEqual(shownFor(...files), ['select', 'clear-failed', 'clear-all']);
  await press('clear-failed');
  assert.deepEqual([plain(calls.splice(0)), asked], [[['files.clearFailed', {}]], []]);

  answer.yes = false;
  await press('clear-all');
  assert.deepEqual([calls, asked], [[], ['Delete all your files?']]);
  answer.yes = true;
  const clearing = press('clear-all');
  draw([safeFile('added-meanwhile', { progress: 0 }), ...files]);
  await clearing;
  assert.deepEqual(plain(calls), [['files.deleteMany', { fileIds: ['stored', 'stopped'] }]]);
});

// ---- No. 32: "Checking GPU-PV…" in Settings

test('No. 32: the GPU-PV check always ends with an answer', () => {
  const { FC, context } = page();
  const layer = new Node('div');
  context.document.contains = () => false;
  for (const file of ['gpu-pv.js', 'settings.js', 'mods.js']) vm.runInContext(read('app', 'ui', 'js', file), context, { filename: file });
  let now = 1000;
  const later = [];
  Object.assign(context, { Date: Object.assign(function () { return new Date(now); }, Date, { now: () => now }), setTimeout: (run) => later.push(run), clearTimeout() {} });
  Object.assign(FC, { live: new Set(), privacyStatus: () => ({ mode: 'off', text: '' }), avatarSrc: () => '', dialog: ({ body }) => { layer.append(body); return { close() {} }; } });
  FC.state.gpuPc = { state: 'off', cards: [], windows: null };
  FC.openSettings();
  const text = () => layer.find((node) => node.id === 'gpu-pv-on').textContent;
  assert.equal(text(), 'Checking GPU-PV…');
  now += 21_000;
  later.splice(0).forEach((run) => run());
  assert.equal(text(), "Couldn't check your graphics card. FastCompute tries again by itself.");
  FC.state.gpuPc.windows = { state: 'on', reason: null };
  FC.live.forEach((paint) => paint(FC.state));
  assert.equal(text(), 'GPU-PV is on.');
  assert.equal(layer.find((node) => node.id === 'btn-setup-gpu-pv').textContent, 'Set up GPU-PV for me');
});

// ---- Delete my account

function deletePage() {
  const { FC, context, asked } = page();
  const layer = new Node('div');
  const said = [];
  const answer = { yes: false, refusal: 'FastCompute is not online right now. Nothing was deleted on this PC.' };
  const did = { deletes: 0, closed: 0 };
  Object.assign(context, { setTimeout: () => 0 });
  for (const file of ['gpu-pv.js', 'settings.js', 'mods.js']) vm.runInContext(read('app', 'ui', 'js', file), context, { filename: file });
  Object.assign(FC, {
    live: new Set(), privacyStatus: () => ({ mode: 'off', text: '' }), avatarSrc: () => '', toast: (_kind, text) => said.push(text),
    dialog: ({ body }) => { layer.append(body); return { close: () => { did.closed += 1; } }; },
    confirm: async (question) => { asked.push(question); return answer.yes; },
    call: async (method) => {
      if (method !== 'account.delete') return {};
      did.deletes += 1;
      if (answer.refusal) throw new Error(answer.refusal);
      FC.state.user = null; // (the account is signed out before the answer comes)
      return { ok: true };
    },
  });
  FC.openSettings();
  const byId = (id) => layer.find((node) => node.id === id);
  return { FC, context, asked, said, answer, did, byId, press: () => Promise.all(byId('btn-delete-account').fire('click')) };
}

test('Delete my account: only "Delete everything" deletes, and a refusal is shown while everything stays', async () => {
  const { FC, asked, said, answer, did, byId, press } = deletePage();
  const now = () => [did.deletes, did.closed, byId('set-delete-error').textContent, said.length];

  await press();
  assert.deepEqual([asked[0].danger, asked[0].no], [true, 'Keep my account']);
  assert.match(asked[0].text, /account, your files and your credits will be gone for good\..*scrambled code stays.*gift twice/);
  assert.deepEqual(now(), [0, 0, '', 0]);
  answer.yes = true;
  await press();
  assert.deepEqual(now(), [1, 0, answer.refusal, 0]);
  answer.refusal = '';
  await press();
  assert.deepEqual([now(), said], [[2, 1, '', 1], ['Your account is deleted.']]);

  FC.live.forEach((paint) => paint(FC.state));
  assert.equal(byId('set-delete').hidden, true, 'nobody is signed in');
});

test('Delete my account: its favorite hosts leave this PC too, but only when the account is really gone', async () => {
  const { context, answer, press } = deletePage();
  const mine = 'fc.favoriteHosts.cloud.me';
  const others = ['fc.favoriteHosts.cloud.you', 'fc.rentShareView'];
  context.localStorage = Object.create({ removeItem(key) { delete this[key]; } });
  for (const key of [mine, ...others]) context.localStorage[key] = 'saved';
  const kept = () => Object.keys(context.localStorage);

  await press();
  assert.deepEqual(kept(), [mine, ...others], 'Keep my account');
  answer.yes = true;
  await press();
  assert.deepEqual(kept(), [mine, ...others], 'it was refused');
  answer.refusal = '';
  await press();
  assert.deepEqual(kept(), others);
});
