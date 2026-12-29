'use strict';
// The graphics card inside a friend's Ubuntu PC, on screen: what the host sees on Share your PC (state.gpuPc), what the
// renter can pick (offer.cardInPc) and what is really sent. Plus: the hub passes the host's sign (ready + 99 or 98) on.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { HubDb } = require('../hub-local/db');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', name), 'utf8');

// Just enough of a page for the app's own h(), ui, dialog and tabs.
class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, listeners: {}, attrs: {}, dataset: {}, style: {},
      className: '', id: '', type: '', name: '', value: '', title: '', htmlFor: '', hidden: false, disabled: false, own: '', on: false });
    this.classList = {
      contains: (c) => this.className.split(' ').includes(c),
      add: (...list) => { for (const c of list) if (!this.classList.contains(c)) this.className = `${this.className} ${c}`.trim(); },
      remove: (c) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); },
      toggle: (c, on) => this.classList[on ? 'add' : 'remove'](c),
    };
  }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(' '); }
  set textContent(text) { this.children = []; this.own = String(text); }
  get options() { return this.children; }
  get checked() { return this.on; }
  set checked(v) {
    if (v && this.type === 'radio') for (const el of this.root().all()) if (el.name === this.name) el.on = false;
    this.on = !!v;
  }
  root() { return this.parent ? this.parent.root() : this; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  appendChild(child) { const c = child instanceof El ? child : Object.assign(new El('#text'), { textContent: child }); c.parent = this; this.children.push(c); return c; }
  append(...list) { for (const c of list) this.appendChild(c); }
  replaceChildren(...list) { this.children = []; this.append(...list); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  contains(el) { return this.all().includes(el); }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelector(q) { return this.all().find((el) => (q[0] === '#' ? el.id === q.slice(1) : el.classList.contains(q.slice(1)))) || null; }
  fire(type) { for (let el = this; el; el = el.parent) for (const fn of el.listeners[type] || []) fn({ type, target: this }); }
}

function page(t) {
  const layer = new El('div');
  const document = { createElement: (tag) => new El(tag), getElementById: () => layer, addEventListener() {}, contains: () => false,
    createTextNode: (text) => Object.assign(new El('#text'), { textContent: text }), activeElement: null };
  const FC = { icon: () => new El('svg'), hasIcon: () => false };
  const context = vm.createContext({ window: { FC }, FC, document, Node: El, console, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} });
  for (const file of ['util.js', 'widgets.js', 'gpu-pv.js', 'settings.js', 'tab-share.js', 'tab-rent.js', 'mods.js']) vm.runInContext(read(file), context, { filename: file });
  Object.assign(FC, {
    state: { user: { id: 'renter', credits: 5 }, hub: { version: 17 } },
    requireAccount: () => true, goTab() {}, toast: t.mock.fn(),
    askEdition: t.mock.fn(async () => 'desktop'), askUseReason: t.mock.fn(async () => 'learn'),
    askRules: t.mock.fn(async () => 'rules'), call: t.mock.fn(async () => ({})),
  });
  // (the newest dialog first: a closed one stays in this page)
  return { FC, find: (id) => [...layer.children].reverse().map((d) => d.querySelector(`#${id}`)).find(Boolean) || null };
}

const CARD = 'NVIDIA GeForce RTX 4060';
// A friend's free PC with Ubuntu 26.04 ready, like market.list gives it.
const offer = (more) => ({
  offerId: 'o1', kind: 'minipc', host: 'Host #A7F3', online: true, cap: { cores: 4, ramGb: 8, diskGb: 40 },
  prices: { cpuCoreHour: 0, ramGbHour: 0, diskGbDay: 0 }, free: true, friendOnly: true, gpuName: CARD, cardInPc: 'ready',
  desktops: { ubuntu: { state: 'ready' }, ubuntu2604: { state: 'ready' }, ubuntu2610: { state: 'ready' } },
  desktopReady: true, desktopState: 'ready', ...more,
});
const settle = () => new Promise((r) => setImmediate(r));
const SET_UP = 'Set up GPU-PV for me';

const KAI = { enabled: true, shareMode: 'friend', friendName: 'KaiBuilds' };
const PAID = { enabled: true, shareMode: 'paid', ramGb: 8, slots: 1 };
const OFF = { enabled: false, shareMode: 'paid' };
// What the engine tells this page about a PC with one graphics card. As it stands here: one friend has it, all is ready.
const pcState = ({ gpu = KAI, minipc = { ...KAI, ramGb: 8, slots: 1 }, state = 'ready', windows = 'on', ...more } = {}) => ({
  user: { id: 'host' }, hub: { status: 'ok' }, hosting: [], rented: [], machine: { gpuName: CARD, gpuSupported: true },
  sharing: { freeSharing: true, gpu, minipc },
  gpuPc: { state, percent: null, reason: null, cards: [CARD], windows: { state: windows, reason: null }, ...more },
});

test('Share: the "Graphics card" row is there on every PC with a card, and on only while one friend has this PC and its card', (t) => {
  const { FC } = page(t);
  const view = (more, opts) => FC.gpuPcView(pcState(more), opts);
  const off = { gpu: OFF, minipc: PAID, state: 'off', windows: 'setup' };
  const first = view(off);
  assert.deepEqual([first.name, first.on, first.disabled, first.status, first.button], [CARD, false, false, null, '']);
  assert.match(first.note, /let a friend use it.*free/);
  assert.equal(FC.gpuPcView({ ...pcState(off), machine: { gpuName: null } }), null, 'a PC without a graphics card');

  const locked = (change, opts) => {
    const s = pcState(off);
    change(s);
    const v = FC.gpuPcView(s, opts);
    return v.disabled && !v.on ? v.note : `can be turned on: ${v.note}`;
  };
  assert.match(locked((s) => { s.rentShareBlocked = true; }), /^Update FastCompute/);
  assert.equal(locked((s) => { Object.assign(s.gpuPc, { state: 'no', reason: 'This Windows is too old.' }); }), 'This Windows is too old.');
  assert.equal(locked((s) => { s.gpuPc.windows = { state: 'no', reason: "Windows can't lend this card." }; }), "Windows can't lend this card.");
  assert.match(locked((s) => { s.machine.gpuSupported = false; }), /can't be shared yet/);
  assert.match(locked((s) => { s.sharing.freeSharing = false; }), /next online update/);
  assert.match(locked((s) => { s.sharing.freeSharing = false; s.hub.status = 'connecting'; }), /^Connecting/);
  assert.match(locked((s) => { s.gpuPc.windows = null; }), /^Checking/);
  assert.equal(locked(() => {}, { why: 'Restart your PC first.' }), 'Restart your PC first.');

  assert.equal(view().on, true);
  assert.equal(view({ gpu: { ...KAI, friendName: 'kaibuilds' } }).on, true);
  for (const more of [{ friendName: 'nova_rigs' }, { friendName: null }, { enabled: false }, { shareMode: 'free' }, { stoppingAt: 1 }]) {
    assert.deepEqual([view({ minipc: { ...KAI, ...more } }).on, view({ gpu: { ...KAI, ...more } }).on], [false, false], JSON.stringify(more));
  }
});

test('Share: while the card is on, the row says who can use it and how far it is', (t) => {
  const { FC } = page(t);
  const view = (more) => FC.gpuPcView(pcState(more));
  const said = (more) => { const { status, button } = view(more); return [status.kind, status.text, button]; };
  assert.match(view().note, /^Only @KaiBuilds .*no backup/);
  assert.deepEqual(said({ state: 'off' }), ['busy', 'Checking your graphics card…', '']);
  const [, step, button] = said({ state: 'setup', windows: 'setup' });
  assert.match(step, /Windows asks you for a Yes once/);
  assert.equal(button, SET_UP);
  assert.deepEqual(said({ state: 'setup', reason: 'Windows said no.' }), ['warn', 'Windows said no.', 'Try again']);
  assert.match(view({ state: 'restart' }).status.text, /^Restart Windows once/);
  assert.equal(view({ state: 'building', percent: 42 }).status.progress, 42);
  assert.match(view().status.text, /^Ready! @KaiBuilds/);
  assert.match(view({ state: 'busy' }).status.text, /^@KaiBuilds's PC is using it/);
  for (const state of ['restart', 'building', 'ready', 'busy']) assert.equal(view({ state }).button, '', `${state}: nothing to click`);

  assert.match(view({ minipc: { ...KAI, ramGb: 8, slots: 4 } }).status.text, /needs 4 GB of RAM/, '2 GB for each person');
  assert.match(view({ minipc: { ...KAI, ramGb: 8, slots: 1, requireApproval: true } }).status.text, /Turn off "Approve each new PC rental"/);
  assert.equal(view().cards, '');
  assert.match(view({ cards: [CARD, 'Intel Arc A380'] }).cards, /all of your graphics cards: NVIDIA GeForce RTX 4060, Intel Arc A380\.$/);
});

test('Share: the row says why the set-up did not work, until it goes on or another account signs in', async (t) => {
  const { FC, find } = page(t);
  const row = FC.gpuPcControls();
  const part = (id) => row.el.querySelector(`#share-gpu-pc-${id}`);
  const set = (more, user = 'host') => row.set(FC.state = { ...pcState(more), user: { id: user } });
  const seen = () => [part('status').hidden ? '' : part('status').textContent.trim(), part('setup').hidden ? 'no button' : part('setup').textContent.trim()];

  FC.call = t.mock.fn(async () => ({ ok: false, error: 'Not enough free disk space.' }));
  set({ state: 'setup', windows: 'setup' });
  find('gpu-pv-setup-go').fire('click');
  await settle();
  assert.deepEqual(seen(), ['Not enough free disk space.', 'Try again'], 'also when the engine sends no new state');
  set({ state: 'off' });
  assert.deepEqual(seen(), ['Not enough free disk space.', 'no button']);
  set({ state: 'no', reason: 'This Windows is too old.' });
  assert.deepEqual([part('note').textContent, part('toggle').disabled, ...seen()], ['This Windows is too old.', true, '', 'no button']);
  set({ state: 'setup' }, 'someone else');
  assert.equal(seen()[1], SET_UP, 'another account on this PC did not click');
  set({ state: 'building' });
  set({ state: 'setup' });
  assert.equal(seen()[1], SET_UP, 'it went on in between: the old error is over');
});

test('Share: the question opens by itself once, has exactly two buttons, and only the main one sets anything up', async (t) => {
  const { FC, find } = page(t);
  const row = FC.gpuPcControls();
  const go = row.el.querySelector('#share-gpu-pc-setup');
  const set = (state, reason = null) => {
    row.set(FC.state = pcState({ state, reason, windows: 'setup' }));
    return FC.dialogCount();
  };
  for (const state of ['off', 'no', 'building', 'ready', 'busy', 'restart']) assert.equal(set(state), 0, state);
  assert.equal(set('setup', 'Not enough free disk space.'), 0, 'not after an error');
  const other = FC.dialog({ title: 'Something else' });
  assert.equal(set('setup'), 1, 'not on top of another window');
  other.close();
  row.el.offsetParent = null;
  assert.equal(set('setup'), 0, 'not while another page is open');
  delete row.el.offsetParent;

  assert.deepEqual([set('setup'), set('setup')], [1, 1]);
  const buttons = find('gpu-pv-setup-go').parent;
  assert.deepEqual(buttons.children.map((b) => b.textContent.trim()), ['Cancel', SET_UP]);
  assert.match(buttons.parent.textContent, /GPU-PV isn't set up yet.*real graphics card.*Yes once.*"Windows PowerShell".*restart Windows/s);
  find('gpu-pv-setup-cancel').fire('click');
  await settle();
  assert.equal(set('setup'), 0, 'not again by itself');

  assert.equal(go.textContent.trim(), SET_UP);
  go.fire('click');
  find('gpu-pv-setup-go').parent.parent.querySelector('.dialog-x').fire('click');
  await settle();
  assert.deepEqual([FC.dialogCount(), FC.call.mock.callCount(), FC.toast.mock.callCount()], [0, 0, 0], 'closing it changes nothing');

  FC.call = t.mock.fn(async () => ({ ok: false, error: 'No internet.' }));
  go.fire('click');
  find('gpu-pv-setup-go').fire('click');
  await settle();
  const calls = () => FC.call.mock.calls.map((c) => JSON.stringify(c.arguments));
  assert.deepEqual(calls(), ['["gpuPc.setup",{}]']);
  assert.equal(go.textContent.trim(), 'Try again');
  go.fire('click');
  await settle();
  assert.deepEqual([FC.dialogCount(), calls().length], [0, 2], '"Try again" needs no new question');
});

// The row with an engine that has the real rules: who a share is for changes only while it is off, and turning one on
// needs the host rules. open: everybody a share was open for since the page opened.
function hostPage(t, shares, fails = () => false) {
  const { FC, find } = page(t);
  const row = FC.gpuPcControls();
  const sent = [];
  const open = new Set();
  FC.state = pcState({ state: 'off', windows: 'setup', ...shares });
  FC.askHost = t.mock.fn(async () => '2');
  FC.patchState = (more) => row.set(Object.assign(FC.state, more));
  FC.call = t.mock.fn(async (method, params) => {
    sent.push(method === 'sharing.update' ? { ...params } : method);
    if (method !== 'sharing.update') return { ok: true };
    const { kind, agreeHost, ...patch } = params;
    const was = FC.state.sharing[kind];
    const problem = fails(params);
    if (problem) throw new Error(problem === true ? 'No one has this username.' : problem);
    if (patch.cardForAll && !FC.state.gpuPc.canAll) throw new Error('Only a friend can use your graphics card in this version.');
    if (was.enabled && patch.enabled !== false && (patch.shareMode || patch.friendName)) throw new Error('Turn it off first.');
    if (patch.enabled && !was.enabled && agreeHost !== '2') throw new Error('Agree first.');
    const now = { ...was, ...patch };
    if (now.shareMode !== 'friend') now.friendName = null;
    if (now.enabled) open.add(`${kind}: ${now.friendName || now.shareMode}`);
    return { ...FC.state.sharing, [kind]: now };
  });
  row.set(FC.state);
  return {
    FC, find, sent, open,
    on: () => row.el.querySelector('#share-gpu-pc-toggle').attrs['aria-checked'] === 'true',
    async click(id) {
      (row.el.querySelector(`#${id}`) || find(id)).fire('click');
      await settle();
    },
  };
}

test('Share: the switch asks for one friend, gives this PC and its card only to that friend, then gets Windows ready', async (t) => {
  const p = hostPage(t, { gpu: OFF, minipc: { ...PAID, ramGb: 2, slots: 2, requireApproval: true } });
  await p.click('share-gpu-pc-toggle');
  assert.equal(p.on(), false, 'still off while it asks');
  const rules = p.find('share-gpu-pc-rules').textContent;
  for (const said of [/Only this friend can rent your PC/, /It's free/, /no backup/, /4 GB of RAM or more/, /shares 4 GB of RAM now/, /only 1 person/, /won't ask you first/]) {
    assert.match(rules, said);
  }
  p.find('share-gpu-pc-friend').value = 'a!';
  await p.click('share-gpu-pc-on');
  assert.deepEqual([p.sent, p.find('share-gpu-pc-friend-error').hidden], [[], false], 'a name that cannot be right changes nothing');

  p.find('share-gpu-pc-friend').value = ' @KaiBuilds ';
  await p.click('share-gpu-pc-on');
  assert.deepEqual(p.sent, [
    { kind: 'gpu', ...KAI, agreeHost: '2' },
    { kind: 'minipc', enabled: false },
    { kind: 'minipc', ramGb: 4, slots: 1, requireApproval: false, ...KAI, agreeHost: '2' },
    'gpuPc.setup',
  ]);
  assert.deepEqual([...p.open], ['gpu: KaiBuilds', 'minipc: KaiBuilds'], 'never open for anybody else');
  assert.deepEqual([p.FC.dialogCount(), p.FC.askHost.mock.callCount(), p.on()], [0, 1, true]);
});

test('Share: when a step fails, this PC and its card are shared as before, and the window says why', async (t) => {
  const paid = { ...PAID, ramGb: 2, slots: 2, requireApproval: true };
  const p = hostPage(t, { gpu: OFF, minipc: paid }, (x) => x.kind === 'minipc' && x.shareMode === 'friend');
  await p.click('share-gpu-pc-toggle');
  p.find('share-gpu-pc-friend').value = 'KaiBuilds';
  await p.click('share-gpu-pc-on');
  assert.match(p.find('share-gpu-pc-friend-error').textContent, /No one has this username\./);
  const { gpu, minipc } = p.FC.state.sharing;
  assert.deepEqual([gpu, minipc], [{ ...OFF, friendName: null }, { ...paid, friendName: null }]);
  assert.deepEqual([p.FC.dialogCount(), p.sent.includes('gpuPc.setup'), p.on()], [1, false, false]);
});

test('Share: a PC that is for a friend already gives its card to the same friend, without asking for a name', async (t) => {
  const p = hostPage(t, { gpu: OFF });
  await p.click('share-gpu-pc-toggle');
  assert.equal(p.find('share-gpu-pc-friend'), null);
  assert.match(p.find('share-gpu-pc-rules').parent.textContent, /@KaiBuilds can use it/);
  await p.click('share-gpu-pc-on');
  assert.deepEqual(p.sent, [{ kind: 'gpu', ...KAI, agreeHost: '2' }, 'gpuPc.setup']);
});

test('Share: off stops lending the card and keeps this PC shared; first a question while a PC uses it', async (t) => {
  const p = hostPage(t, { state: 'busy', windows: 'on' });
  await p.click('share-gpu-pc-toggle');
  await p.click('btn-confirm-no');
  assert.deepEqual([p.sent, p.on()], [[], true]);
  await p.click('share-gpu-pc-toggle');
  await p.click('btn-confirm-yes');
  assert.deepEqual(p.sent, [{ kind: 'gpu', enabled: false }]);
  assert.deepEqual([p.on(), p.FC.state.sharing.minipc.enabled], [false, true]);
  assert.match(p.FC.toast.mock.calls[0].arguments[1], /@KaiBuilds can still rent this PC/);
});

test('Share: while somebody uses this PC or its card, the switch takes nothing away and says to wait', async (t) => {
  for (const [shares, hosting, said] of [
    [{ gpu: { ...PAID, busy: true }, minipc: OFF }, [], /using your graphics card/],
    [{ gpu: OFF, minipc: PAID }, [{ role: 'main', state: 'running', kind: 'minipc' }], /using your PC/],
  ]) {
    const p = hostPage(t, shares);
    p.FC.state.hosting = hosting;
    await p.click('share-gpu-pc-toggle');
    assert.deepEqual([p.sent, p.FC.dialogCount(), p.on()], [[], 0, false]);
    assert.match(p.FC.toast.mock.calls[0].arguments[1], said);
  }
});

test('Share: the switch asks who can use the card only while everyone is possible, else it is for a friend', async (t) => {
  // Both are shared with everyone, and "everyone gets the card" is still saved from another version.
  const old = hostPage(t, { gpu: PAID, minipc: { ...PAID, cardForAll: true } });
  assert.equal(old.on(), false);
  await old.click('share-gpu-pc-toggle');
  assert.deepEqual([old.find('share-gpu-pc-who-all'), !!old.find('share-gpu-pc-friend')], [null, true], 'asks for the friend at once');
  old.find('share-gpu-pc-friend').value = 'KaiBuilds';
  await old.click('share-gpu-pc-on');
  assert.deepEqual(old.sent, [
    { kind: 'gpu', enabled: false }, { kind: 'gpu', ...KAI, agreeHost: '2' },
    { kind: 'minipc', enabled: false }, { kind: 'minipc', cardForAll: false, ...KAI, agreeHost: '2' }, 'gpuPc.setup',
  ]);

  const p = hostPage(t, { gpu: PAID, minipc: PAID, canAll: true });
  assert.equal(p.on(), false, 'sharing both with everyone is not enough: the owner must choose it');
  await p.click('share-gpu-pc-toggle');
  assert.match(p.find('share-gpu-pc-who-all').textContent, /Everyone .*You earn credits/);
  assert.match(p.find('share-gpu-pc-who-friend').textContent, /Only a friend .*for free/);
  await p.click('share-gpu-pc-who-cancel');
  assert.deepEqual([p.sent, p.FC.dialogCount(), p.on()], [[], 0, false]);
  await p.click('share-gpu-pc-toggle');
  await p.click('share-gpu-pc-who-friend');
  assert.deepEqual([!!p.find('share-gpu-pc-friend'), p.find('share-gpu-pc-warning')], [true, null]);
});

test('Share: "Everyone" says what that means, then turns on only what is missing and keeps the prices', async (t) => {
  const p = hostPage(t, { gpu: OFF, minipc: { ...PAID, ramGb: 2, slots: 2, requireApproval: true }, canAll: true });
  await p.click('share-gpu-pc-toggle');
  await p.click('share-gpu-pc-who-all');
  assert.equal(p.find('share-gpu-pc-friend'), null, 'no friend to pick');
  const rules = p.find('share-gpu-pc-rules').textContent;
  for (const said of [/your PC price plus your graphics card price/, /also shares your graphics card with everyone/, /Only one person at a time/, /no backup copy/,
    /turn this off at any time/, /4 GB of RAM or more/, /shares 4 GB of RAM now/, /only 1 person/, /won't ask you first when someone/]) {
    assert.match(rules, said);
  }
  assert.match(p.find('share-gpu-pc-warning').textContent,
    /mistake in it to get into your real PC and your files.*freeze your screen or make your PC restart.*get slow.*forgets everything before the next person/);
  assert.deepEqual(p.sent, []);
  await p.click('share-gpu-pc-on');
  assert.deepEqual(p.sent, [
    { kind: 'gpu', shareMode: 'paid', enabled: true, agreeHost: '2' },
    { kind: 'minipc', ramGb: 4, slots: 1, requireApproval: false, cardForAll: true },
    'gpuPc.setup',
  ], 'the PC stays shared all the time');
  assert.deepEqual([p.FC.dialogCount(), p.FC.askHost.mock.callCount(), p.on()], [0, 1, true]);

  // Both are open already and somebody rents this PC: only the choice is saved, and nobody loses anything.
  const q = hostPage(t, { gpu: { ...PAID, shareMode: 'free' }, minipc: PAID, canAll: true });
  q.FC.state.hosting = [{ role: 'main', state: 'running', kind: 'minipc' }];
  await q.click('share-gpu-pc-toggle');
  await q.click('share-gpu-pc-who-all');
  assert.match(q.find('share-gpu-pc-rules').textContent, /graphics card is free, so people pay only your PC price/);
  await q.click('share-gpu-pc-on');
  assert.deepEqual([q.sent, q.FC.askHost.mock.callCount()], [[{ kind: 'minipc', cardForAll: true }, 'gpuPc.setup'], 0]);
});

test('Share: from a friend to everyone; when the hub says no, all is as before and one sentence says what to do', async (t) => {
  const gpu = { ...KAI, enabled: false };
  const minipc = { ...KAI, ramGb: 8, slots: 1 };
  const everyone = async (fails) => {
    const p = hostPage(t, { gpu, minipc, canAll: true }, fails);
    await p.click('share-gpu-pc-toggle');
    await p.click('share-gpu-pc-who-all');
    assert.match(p.find('share-gpu-pc-rules').textContent, /also shares your PC and your graphics card with everyone/);
    await p.click('share-gpu-pc-on');
    return p;
  };
  assert.deepEqual((await everyone()).sent, [
    { kind: 'gpu', shareMode: 'paid', enabled: true, agreeHost: '2' },
    { kind: 'minipc', enabled: false },
    { kind: 'minipc', cardForAll: true, shareMode: 'paid', enabled: true, agreeHost: '2' },
    'gpuPc.setup',
  ]);
  const p = await everyone((x) => x.kind === 'minipc' && x.shareMode === 'paid' && 'Stop sharing and finish existing rentals before changing friends.');
  assert.equal(p.find('share-gpu-pc-friend-error').textContent.trim(), 'Someone is still renting from you: wait until they are done, then try again.');
  assert.deepEqual([p.FC.state.sharing.gpu, p.FC.state.sharing.minipc], [gpu, { ...minipc, cardForAll: false }]);
  assert.deepEqual([p.FC.dialogCount(), p.sent.includes('gpuPc.setup'), p.on()], [1, false, false]);

  // Also when nothing can be put back any more, the card does not stay open to everyone.
  let broken = false;
  const q = await everyone((x) => {
    broken = broken || (x.kind === 'minipc' && x.shareMode === 'paid');
    return broken && x.enabled !== false && 'No internet.';
  });
  assert.match(q.find('share-gpu-pc-friend-error').textContent, /No internet\. Check your sharing switches: one may have changed\./);
  assert.deepEqual([q.FC.state.sharing.minipc.cardForAll, q.on()], [false, false]);
});

test('Share: for everyone, the row says so, and what is missing until people can use the card', (t) => {
  const { FC } = page(t);
  const open = { gpu: PAID, minipc: { ...PAID, cardForAll: true }, canAll: true };
  const view = (more) => FC.gpuPcView(pcState({ ...open, ...more }));
  assert.deepEqual([view().on, view({ minipc: PAID }).on, view({ canAll: false }).on], [true, false, false]);
  assert.match(view({ minipc: PAID }).note, /let people use it/);
  assert.equal(view().note, 'For everyone who rents this PC. You earn credits, and there is no backup.');
  assert.match(view({ gpu: { ...PAID, shareMode: 'free' }, minipc: { ...open.minipc, shareMode: 'free' } }).note, /Free, and no backup/);
  for (const [more, said] of [
    [{}, /^Ready! Anyone can use it/],
    [{ state: 'busy' }, /^Someone's PC is using it/],
    [{ minipc: { ...open.minipc, requireApproval: true } }, /Then people can use it/],
    [{ state: 'off', gpu: OFF }, /^Turn on "Graphics card" below too/],
    [{ state: 'off', minipc: { ...open.minipc, enabled: false } }, /^Turn on "CPU and RAM" too/],
    [{ state: 'off', gpu: KAI }, /^"Graphics card" below is only for a friend now/],
    [{ state: 'off', gpu: { ...PAID, stoppingAt: 1 } }, /^This stops at/],
  ]) {
    assert.match(view(more).status.text, said);
  }
  assert.match(FC.gpuPcView(pcState({ canAll: true })).note, /^Only @KaiBuilds .*To let everyone use it, turn this off and on again\.$/);
});

test('Share: off for everyone takes only the card away; first a question while a rented PC uses it', async (t) => {
  const p = hostPage(t, { gpu: PAID, minipc: { ...PAID, cardForAll: true }, canAll: true, state: 'busy', windows: 'on' });
  await p.click('share-gpu-pc-toggle');
  assert.match(p.find('btn-confirm-no').parent.parent.textContent, /A rented PC is using it right now\. It gets 1 hour/);
  await p.click('btn-confirm-no');
  assert.deepEqual([p.sent, p.on()], [[], true]);
  await p.click('share-gpu-pc-toggle');
  await p.click('btn-confirm-yes');
  assert.deepEqual(p.sent, [{ kind: 'minipc', cardForAll: false }]);
  assert.deepEqual([p.on(), p.FC.state.sharing.gpu.enabled, p.FC.state.sharing.minipc.enabled], [false, true, true]);
  assert.match(p.FC.toast.mock.calls[0].arguments[1], /without your graphics card/);
});

test('Share: the row stands on the CPU and RAM card, and no id is on the page twice', (t) => {
  const { FC } = page(t);
  const panel = new El('div');
  FC.views.sharePc.mount(panel);
  assert.ok(panel.querySelector('#share-minipc-card').querySelector('#share-gpu-pc-toggle'));
  const ids = panel.all().map((el) => el.id).filter(Boolean);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
});

test('Settings: says plainly whether GPU-PV is on, and sets it up with the same question also while nothing is shared', async (t) => {
  const { FC, find } = page(t);
  Object.assign(FC, { live: new Set(), privacyStatus: () => ({ mode: 'off', text: '' }), avatarSrc: () => '' });
  FC.openSettings();
  const go = find('btn-gpu-pv-go');
  const seen = () => [find('gpu-pv-on').textContent.trim(), go.hidden ? null : go.textContent.trim()];
  const set = (state, reason = null) => {
    FC.state.gpuPc = { state: 'off', percent: null, reason: null, cards: [], windows: state && { state, reason } };
    for (const paint of FC.live) paint(FC.state);
    return seen();
  };
  assert.deepEqual(set(null), ['Checking GPU-PV…', null]);
  assert.deepEqual(set('on'), ['GPU-PV is on.', null]);
  assert.deepEqual(set('restart'), ['Restart Windows once.', null]);
  assert.deepEqual(set('no', "Windows can't lend this graphics card to other PCs."), ["Windows can't lend this graphics card to other PCs.", null]);
  assert.deepEqual(set('setup', 'Try this first.'), ["GPU-PV isn't set up yet. Try this first.", 'Try again']);
  assert.deepEqual(set('setup'), ["GPU-PV isn't set up yet.", SET_UP]);
  assert.deepEqual([find('btn-check-gpu-pv').hidden, find('btn-setup-gpu-pv').hidden], [true, true], 'the old Hyper-V check is not there');

  go.fire('click');
  find('gpu-pv-setup-cancel').fire('click');
  await settle();
  assert.deepEqual([FC.call.mock.callCount(), FC.toast.mock.callCount()], [0, 0]);

  for (const [answer, said, line] of [
    [{ ok: false, cancelled: true }, /^Not set up yet/, "GPU-PV isn't set up yet."],
    [{ ok: true, restart: true }, /Restart Windows once\.$/, "GPU-PV isn't set up yet."],
    [{ ok: true }, /^GPU-PV is on! .*"Graphics card" in Share your PC/, "GPU-PV isn't set up yet."],
    [{ ok: false, error: 'No internet.' }, /^No internet\.$/, "GPU-PV isn't set up yet. No internet."],
  ]) {
    FC.call = t.mock.fn(async () => answer);
    FC.toast = t.mock.fn();
    go.fire('click');
    find('gpu-pv-setup-go').fire('click');
    await settle();
    assert.deepEqual(FC.call.mock.calls.map((c) => JSON.stringify(c.arguments)), ['["gpuPc.setup",{}]']);
    assert.equal(FC.toast.mock.callCount(), 1);
    assert.match(FC.toast.mock.calls[0].arguments[1], said);
    assert.equal(seen()[0], line, 'the line itself follows the engine');
  }
  assert.equal(seen()[1], 'Try again');
  assert.deepEqual(set('on'), ['GPU-PV is on.', null]);
  assert.deepEqual(set('setup'), ["GPU-PV isn't set up yet.", SET_UP], 'the old error is over');
});

test('Share: a backup PC is asked once more before it stops sharing; No changes nothing', async (t) => {
  const { FC, find } = page(t);
  Object.assign(FC.state, { machine: {}, hosting: [], sharing: { minipc: { enabled: true }, storage: { enabled: true }, gpu: { enabled: false } },
    rented: [{ role: 'backup', kind: 'minipc', backup: { until: new Date(Date.now() + 3600e3).toISOString() } }] });
  const panel = new El('div');
  FC.views.sharePc.mount(panel);
  const click = async (id, el = panel.querySelector(`#${id}`)) => { el.fire('click'); await settle(); };
  const stopped = () => FC.call.mock.calls.map((c) => c.arguments).filter(([m, p]) => m === 'sharing.update' && p.enabled === false).map(([, p]) => p.kind);
  // The switch starts as off on a new page: the first click only puts it where it is already.
  await click('share-minipc-toggle');
  await click('share-storage-toggle');

  await click('share-minipc-toggle');
  assert.deepEqual(stopped(), []);
  await click('', find('btn-confirm-no'));
  assert.deepEqual(stopped(), [], 'No: still sharing');
  await click('share-minipc-toggle');
  await click('', find('btn-confirm-yes'));
  assert.deepEqual(stopped(), ['minipc']);
  await click('share-storage-toggle');
  assert.deepEqual(stopped(), ['minipc', 'storage'], 'no backup job on the storage: no question');
});

test('Rent: "Use the graphics card" is there only for a friend\'s free PC or a card with a price, and says why it can\'t be picked', (t) => {
  const { FC } = page(t);
  const why = (more, ram = 8) => FC.cardChoice(offer(more), ram)?.why;
  assert.equal(why(), '');
  assert.match(why({ cardInPc: 'busy' }), /in use right now/);
  assert.match(why({}, 2), /4 GB of memory/);
  assert.match(why({ requireApproval: true }), /approval/);
  for (const no of [{ cardInPc: null }, { cardInPc: undefined }, { friendOnly: false }, { free: false }, { gpuName: null }, { kind: 'gpu' }]) {
    assert.equal(why(no), undefined, `no choice at all: ${JSON.stringify(no)}`);
  }
});

test('Rent: with the card ticked it is always Ubuntu 26.04 Desktop with 4 GB or more, and the engine is told so', async (t) => {
  const { FC, find } = page(t);
  FC.openRentDialog(offer());
  find('rent-ram').value = '2';
  assert.equal(find('rent-confirm').disabled, true, 'no system picked yet');
  find('rent-card').checked = true;
  find('rent-card').fire('change');
  assert.equal(find('rent-os-ubuntu2604').checked, true);
  assert.equal(find('rent-ram').value, '4');
  assert.equal(find('rent-confirm').disabled, false);
  find('rent-confirm').fire('click');
  await settle();
  const [method, sent] = FC.call.mock.calls[0].arguments;
  assert.equal(method, 'rent.minipc');
  const { offerId, os, edition, graphics, backup, ramGb, agreeRules, expectedFriendOnly } = sent;
  assert.deepEqual({ offerId, os, edition, graphics, backup, ramGb, agreeRules, expectedFriendOnly },
    { offerId: 'o1', os: 'ubuntu2604', edition: 'desktop', graphics: 'hcs-gpu-v1', backup: false, ramGb: 4, agreeRules: 'rules', expectedFriendOnly: true });
  assert.ok(FC.askRules.mock.calls[0].arguments[0].includes(`Graphics card: ${CARD}`), 'the last question names the card');
});

test('Rent: another system takes the card away again, and a PC without the card is rented exactly as before', async (t) => {
  const { FC, find } = page(t);
  FC.openRentDialog(offer());
  find('rent-card').checked = true;
  find('rent-card').fire('change');
  find('rent-os-terminal').checked = true;
  find('rent-os-terminal').fire('change');
  assert.equal(find('rent-card').checked, false);
  assert.match(find('rent-card-note').textContent, /only with Ubuntu 26\.04/);
  find('rent-confirm').fire('click');
  await settle();
  assert.equal(FC.call.mock.calls[0].arguments[1].os, 'terminal');
  assert.equal('graphics' in FC.call.mock.calls[0].arguments[1], false);

  for (const cardInPc of [null, undefined]) {
    const without = page(t);
    without.FC.openRentDialog(offer({ cardInPc }));
    assert.deepEqual([without.find('rent-card'), without.find('rent-card-note')], [null, null], 'no card to lend: nothing new in the dialog');
  }
  const busy = page(t);
  busy.FC.openRentDialog(offer({ cardInPc: 'busy' }));
  assert.equal(busy.find('rent-card'), null, 'in use: only a sentence, nothing to pick');
  assert.equal(busy.find('rent-card-note').hidden, false);
});

test('Rent: a host that is ready for it gives the card to Ubuntu 26.10 too, and the picked Ubuntu stays', async (t) => {
  const { FC, find } = page(t);
  FC.openRentDialog(offer({ cardSystems: ['ubuntu2604', 'ubuntu2610'] }));
  const change = (id) => {
    find(id).checked = true;
    find(id).fire('change');
    return [find('rent-card').checked, find('rent-card-note').textContent.split(/[.,] | with /)[0]];
  };
  change('rent-os-ubuntu2610');
  assert.deepEqual(change('rent-card'), [true, 'You get Ubuntu 26.10 Desktop']);
  assert.equal(find('rent-os-ubuntu2610').checked, true);
  assert.deepEqual(change('rent-os-ubuntu2604'), [true, 'You get Ubuntu 26.04 Desktop']);
  assert.equal(change('rent-os-terminal')[0], false);
  assert.match(find('rent-card-note').textContent, /only with Ubuntu 26\.04 and Ubuntu 26\.10/);
  assert.deepEqual(change('rent-card'), [true, 'You get Ubuntu 26.04 Desktop'], 'the card brings its first Ubuntu');

  change('rent-os-ubuntu2610');
  find('rent-confirm').fire('click');
  await settle();
  const { os, edition, graphics } = FC.call.mock.calls[0].arguments[1];
  assert.deepEqual({ os, edition, graphics }, { os: 'ubuntu2610', edition: 'desktop', graphics: 'hcs-gpu-v1' });
});

test('Rent: the card of a PC that is open to everyone costs its own price too, which I see and agree to before I rent', async (t) => {
  const open = { free: false, friendOnly: false, prices: { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.24 }, cardHour: 48 };
  const { FC, find } = page(t);
  FC.openRentDialog(offer(open));
  const seen = () => [find('rent-estimate').textContent.match(/^About ([\d.]+) credits per hour/)?.[1], find('rent-backup').parent.hidden];
  assert.deepEqual(seen(), ['8.40', false]);
  find('rent-card').checked = true;
  find('rent-card').fire('change');
  assert.deepEqual(seen(), ['56.40', true], 'the total has the card in it, and there is no backup copy');
  assert.match(find('rent-card-note').textContent, /The card costs 48\.00 credits per hour\. That is already in the price below\. There is no backup copy\./);
  find('rent-confirm').fire('click');
  await settle();
  const { graphics, backup, payWith, expectedCardHour, expectedFriendOnly } = FC.call.mock.calls[0].arguments[1];
  assert.deepEqual({ graphics, backup, payWith, expectedCardHour, expectedFriendOnly },
    { graphics: 'hcs-gpu-v1', backup: false, payWith: 'platform', expectedCardHour: 48, expectedFriendOnly: false });
  const lines = FC.askRules.mock.calls[0].arguments[0];
  assert.ok(lines.includes(`Graphics card: ${CARD}. There is no backup copy.`) && lines.some((l) => /^About 56\.40 credits per hour/.test(l)), lines.join('\n'));

  assert.match(FC.cardChoice(offer({ ...open, cardInPc: 'busy', cardHour: null }), 8).why, /^The graphics card of this PC is in use right now\.$/);
  assert.equal(FC.cardChoice(offer({ ...open, cardHour: null }), 8), null, 'a card without a price is not for rent');

  const free = page(t); // a free PC can have a card that costs credits
  free.FC.openRentDialog(offer({ free: true, friendOnly: false, cardHour: 48 }));
  assert.equal(free.find('rent-estimate').textContent, 'Free');
  free.find('rent-card').checked = true;
  free.find('rent-card').fire('change');
  assert.match(free.find('rent-estimate').textContent, /^About 48\.00 credits per hour/);
});

test('the hub passes a friend\'s sign on as it is: an Ubuntu ready at 99 (the card is free) or 98 (in use)', async () => {
  const db = await HubDb.open();
  try {
    const user = async (name) => {
      const id = await db.upsertUser({ provider: 'dev', sub: name, email: `${name}@local.test`, meta: { full_name: name } });
      await db.call(id, 'ensure_profile', { p_pc_code: crypto.createHash('sha256').update(name).digest('hex') });
      await db.query('update profiles set use_days = 7 where id = $1', [id]);
      await db.call(id, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
      const pc = await db.call(id, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: { accel: 'tcg' } });
      await db.call(id, 'device_sync', { p_device: pc.id });
      return { id, pc: pc.id };
    };
    const host = await user('card-host');
    const friend = await user('card-friend');
    const share = await db.call(host.id, 'upsert_offer', { p_device: host.pc, p_kind: 'minipc', p_active: true,
      p_cap: { cores: 4, ram_gb: 8, disk_gb: 40 }, p_prices: {}, p_internet: true, p_agreed_host: '1' });
    for (const pct of [99, 98]) {
      await db.call(host.id, 'device_sync', { p_device: host.pc, p_info: { accel: 'tcg', ubuntu2604_state: 'ready', ubuntu2604_pct: pct,
        ubuntu2610_state: 'ready', ubuntu2610_pct: pct } });
      const list = await db.call(friend.id, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
      assert.deepEqual(list.find((o) => o.offer_id === share.id).desktops, { ubuntu2604: { state: 'ready', pct }, ubuntu2610: { state: 'ready', pct } });
    }
  } finally {
    await db.close();
  }
});
