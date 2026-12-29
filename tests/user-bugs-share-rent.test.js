'use strict';
// Bugs people met on Share your PC, on the Rent page and in the cart (V0.0.3.0): prices typed wrong, a list that showed
// another price than its window, presses that got lost, and texts that came too late or were not true.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', name), 'utf8');

// Just enough of a page for the app's own h(), ui, dialogs and pages.
class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parentElement: null, listeners: {}, attrs: {}, dataset: {}, style: {},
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
  get firstElementChild() { return this.children[0] || null; }
  get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] || null; }
  root() { return this.parentElement ? this.parentElement.root() : this; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  insertBefore(child, before) {
    const c = child instanceof El ? child : Object.assign(new El('#text'), { textContent: child });
    c.remove();
    c.parentElement = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, c);
    return c;
  }
  appendChild(child) { return this.insertBefore(child, null); }
  append(...list) { for (const c of list) this.appendChild(c); }
  prepend(child) { this.insertBefore(child, this.children[0]); }
  after(child) { this.parentElement.insertBefore(child, this.nextElementSibling); }
  replaceChildren(...list) { this.children = []; this.append(...list); }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  contains(el) { return this.all().includes(el); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  focus() {}
  blur() {}
  querySelectorAll(q) { return this.all().filter((el) => (q[0] === '#' ? el.id === q.slice(1) : el.classList.contains(q.slice(1)))); }
  querySelector(q) { return this.querySelectorAll(q)[0] || null; }
  fire(type, more) { for (let el = this; el; el = el.parentElement) for (const fn of el.listeners[type] || []) fn({ type, target: this, ...more }); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 10, bottom: 10 }; }
}
for (const [name, same] of [['parentNode', 'parentElement'], ['firstChild', 'firstElementChild'], ['nextSibling', 'nextElementSibling']]) {
  Object.defineProperty(El.prototype, name, { get() { return this[same]; } });
}

// A page with its own clock: pass(ms) lets time go by.
function page(t, more) {
  const body = new El('body');
  const layer = body.appendChild(new El('div'));
  const toasts = body.appendChild(new El('div'));
  const docListeners = {};
  const document = { createElement: (tag) => new El(tag), getElementById: (id) => (id === 'toasts' ? toasts : layer), contains: () => false, body,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); }, removeEventListener() {},
    createTextNode: (text) => Object.assign(new El('#text'), { textContent: text }), activeElement: null };
  const FC = { icon: () => new El('svg'), hasIcon: () => false };
  let now = 1000;
  let nextTimer = 1;
  const timers = new Map();
  const context = vm.createContext({ window: { FC }, FC, document, Node: El, console, localStorage: { getItem: () => null, setItem() {} },
    clock: () => now, setInterval() {}, clearInterval() {}, clearTimeout: (id) => timers.delete(id),
    setTimeout: (fn, ms) => { timers.set(nextTimer, { fn, at: now + (ms || 0) }); return nextTimer++; } });
  vm.runInContext('Date.now = clock', context);
  for (const file of ['util.js', 'widgets.js', 'gpu-pv.js', 'settings.js', 'tab-share.js', 'tab-cart.js', 'tab-rent.js', 'tab-home.js']) {
    vm.runInContext(read(file), context, { filename: file });
  }
  const real = { toast: FC.toast, askUseReason: FC.askUseReason };
  Object.assign(FC, {
    state: { user: { id: 'renter', credits: 50 }, hub: { version: 17, mode: 'mock' }, cart: { items: [] } },
    requireAccount: () => true, goTab: t.mock.fn(), toast: t.mock.fn(), showRegisterPrompt: t.mock.fn(),
    askEdition: t.mock.fn(async () => 'desktop'), askUseReason: t.mock.fn(async () => null),
    askRules: t.mock.fn(async () => 'rules'), call: t.mock.fn(async () => ({})),
  }, more);
  return {
    FC, body, layer, toasts, real,
    find: (id) => body.querySelectorAll(`#${id}`).pop() || null, // (the newest window)
    fireDocument: (type, more) => { for (const fn of docListeners[type] || []) fn({ type, ...more }); },
    pass(ms) {
      now += ms;
      for (const [id, x] of [...timers]) if (x.at <= now && timers.delete(id)) x.fn();
    },
  };
}
function visibleText(root) {
  const seen = (el) => !el || (!el.hidden && seen(el.parentElement));
  return root.all().filter((el) => el.own && seen(el)).map((el) => el.own).join(' | ');
}
const settle = () => new Promise((r) => setImmediate(r));

const pc = (more) => ({
  offerId: 'pc1', kind: 'minipc', host: 'Host #A7F3', online: true, trust: 5, cap: { cores: 11, ramGb: 8, diskGb: 20 },
  prices: { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.2 }, estPerHour: 1.51,
  desktops: { ubuntu: { state: 'ready' }, ubuntu2604: { state: 'ready' }, ubuntu2610: { state: 'ready' } }, ...more,
});
function showRent({ FC, body }) {
  FC.views.sharePc = { mount() {}, update() {} };
  FC.tabs.cart = null;
  FC.tabs.rent.mount(body);
  FC.tabs.rent.update(FC.state);
  FC.tabs.rent.onShow();
}
async function rentPage(t, offers, more) {
  const p = page(t, more);
  p.offers = offers;
  p.FC.call = t.mock.fn(async (name) => (name === 'market.list' ? p.offers : {}));
  showRent(p);
  await settle();
  p.rows = () => p.find('rent-results').children;
  p.button = (row, act) => row.all().find((el) => el.dataset.act === act);
  return p;
}
const firstNumber = (el) => Number(/[\d.]+/.exec(el.textContent)[0]);
const calls = (fn, name) => fn.mock.calls.filter((c) => c.arguments[0] === name);

test('typed numbers: dot or comma, never a guess', (t) => {
  const { FC } = page(t);
  const good = { 1.5: 1.5, '1,5': 1.5, ' 2 ': 2, '0,05': 0.05, '.5': 0.5, 0: 0, '1.234,50': 1234.5, '1,234.50': 1234.5, '1,234,567.8': 1234567.8 };
  for (const [text, value] of Object.entries(good)) assert.equal(FC.readNumber(text), value, text);
  for (const text of ['', '  ', 'abc', '-5', '+5', '1e5', '1.2.3', '1,2,3', '1,234', '5 credits', 'Infinity', '0x10', '1 5', null, undefined]) {
    assert.equal(FC.readNumber(text), null, String(text));
  }
});

test('Share: a wrong price is never saved, the old price stays and a line says why', async (t) => {
  const { FC, body, find } = page(t);
  FC.views.sharePc.mount(body);
  for (const id of ['core', 'ram', 'disk', 'storage', 'gpu']) {
    const input = find(`share-price-${id}`);
    const hint = find(`share-price-${id}-hint`);
    const type = async (text) => {
      FC.call.mock.resetCalls();
      input.value = text;
      input.fire('input');
      input.fire('change');
      await settle();
      return FC.call.mock.calls.map((c) => Object.values(c.arguments[1].prices || c.arguments[1]).filter((v) => typeof v === 'number'));
    };
    const saved = (credits) => [[id === 'gpu' ? credits / 60 : credits]]; // (the hub keeps a price per GPU-minute)
    assert.deepEqual(await type('1,5'), saved(1.5), `${id}: a comma is a decimal point`);
    assert.deepEqual([Number(input.value), hint.hidden], [1.5, true]);
    const old = input.value;
    for (const text of ['abc', '', '0', '-5', '1e5', '1.2.3', '999999999', '0.001']) {
      assert.deepEqual(await type(text), [], `${id}: "${text}" saves nothing`);
      assert.equal(input.value, old, `${id}: "${text}" brings the old price back`);
      assert.equal(hint.hidden, false, `${id}: "${text}" says why`);
      assert.match(hint.textContent, /^(Please type a price, like 1\.50\. Your old price stays\.|That price is too (high|low)\. .+)$/);
      assert.equal(input.getAttribute('aria-invalid'), 'false', `${id}: a good price is in the field, so it is not red`);
    }
    assert.deepEqual([await type('2.25'), Number(input.value), hint.hidden], [saved(2.25), 2.25, true], 'the next good price works');
  }
});

test('Rent: the list, the card and both windows show one price for the size in the row', async (t) => {
  const { FC, find, rows, button } = await rentPage(t, [pc(), pc({ offerId: 'pc2', host: 'Host #B', trust: 1, cap: { cores: 16.5, ramGb: 31.7, diskGb: 100 }, slotCap: { cores: 4, ramGb: 8.9, diskGb: 25 } })]);
  let cardsSeen = 0;
  for (const row of rows()) {
    const shown = firstNumber(row.fcRefs.price);
    assert.match(row.fcRefs.price.textContent, /credits per hour$/);
    const size = row.fcRefs.spec.textContent.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number);
    assert.equal(shown, Number((size[0] * 1 + size[1] * 0.5 + (size[2] * 0.2) / 24).toFixed(2)), row.fcRefs.spec.textContent);
    const card = find('rent-recommended-list').children.find((c) => c.dataset.offer === row.dataset.offer);
    if (card) assert.equal(firstNumber(card.querySelector('.rec-card-price')), shown);
    cardsSeen += card ? 1 : 0;

    button(row, 'rent').fire('click');
    assert.deepEqual(['rent-cores', 'rent-ram', 'rent-disk'].map((id) => Number(find(id).value)), size);
    assert.equal(firstNumber(find('rent-estimate')), shown);
    find('rent-cancel').fire('click');
    button(row, 'add').fire('click');
    assert.deepEqual(['cart-add-cores', 'cart-add-ram', 'cart-add-disk'].map((id) => Number(find(id).value)), size);
    assert.equal(firstNumber(find('cart-add-estimate')), shown);
    find('cart-add-cancel').fire('click');
  }
  assert.equal(FC.dialogCount(), 0);
  assert.ok(cardsSeen > 0, 'a Recommended card was checked too');
});

test('Rent: the order and "Max credits/hour" use the price people see', async (t) => {
  // (The hub's number for one small PC says the big one is cheaper.)
  const { find, rows, pass } = await rentPage(t, [pc({ offerId: 'big', estPerHour: 0.1 }), pc({ offerId: 'small', host: 'Host #B', cap: { cores: 1, ramGb: 2, diskGb: 10 }, estPerHour: 3 })]);
  assert.deepEqual(rows().map((r) => r.dataset.offer), ['small', 'big']);
  const most = find('rent-f-price');
  const type = (text) => { most.value = text; most.fire('input'); pass(300); return rows().map((r) => r.dataset.offer); };
  assert.deepEqual(type('2,5'), ['small'], '2,5 is 2.50, not 25');
  assert.deepEqual(type('abc'), ['small', 'big']);
  assert.equal(most.getAttribute('aria-invalid'), 'true');
});

test('Rent: a new list never takes away the button somebody is pressing', async (t) => {
  const p = await rentPage(t, [pc({ offerId: 'a' }), pc({ offerId: 'b', host: 'Host #B', trust: 1 })]);
  const row = p.rows()[1];
  const refresh = async (offers) => {
    p.offers = offers;
    p.find('rent-refresh').fire('click');
    await settle();
  };
  p.button(row, 'rent').fire('pointerdown');
  await refresh([pc({ offerId: 'b', host: 'Host #B', trust: 1 })]);
  assert.equal(p.rows().length, 2, 'nothing moves while the button is down');
  p.fireDocument('pointerup');
  p.button(row, 'rent').fire('click');
  assert.equal(p.find('rent-estimate').root(), p.body, 'the window is open');
  p.pass(0);
  assert.deepEqual(p.rows().map((r) => r.dataset.offer), ['b'], 'then the new list comes');

  p.pass(3000); // (Refresh is ready again)
  await settle();
  p.button(p.rows()[0], 'rent').fire('pointerdown');
  await refresh([]);
  assert.equal(p.rows().length, 1);
  p.pass(3000);
  assert.equal(p.rows().length, 0, 'a button held for ever does not stop the list');
});

test('Rent: Refresh shows that it works, and that it is done', async (t) => {
  const p = await rentPage(t, [pc()]);
  const refresh = p.find('rent-refresh');
  refresh.fire('click');
  await settle();
  assert.deepEqual([refresh.disabled, /Refreshing/.test(refresh.textContent)], [true, true], 'long enough to see it');
  p.pass(500);
  await settle();
  assert.deepEqual([refresh.disabled, /Updated just now/.test(refresh.textContent)], [false, true]);
  p.pass(2500);
  assert.match(refresh.textContent, /Refresh\s*$/);
});

test('Rent, signed out: it says to sign in, not that the connection is broken', async (t) => {
  const p = page(t);
  p.FC.state.user = null;
  p.FC.call = t.mock.fn(async () => { throw new Error('sign in'); });
  showRent(p);
  await settle();
  const texts = () => visibleText(p.body);
  assert.match(texts(), /Sign in to see the PCs you can rent/);
  assert.doesNotMatch(texts(), /connection/);
  p.find('rent-sign-in').fire('click');
  assert.equal(p.FC.showRegisterPrompt.mock.callCount(), 1);

  p.FC.state = { ...p.FC.state, user: { id: 'renter', credits: 5 } };
  p.FC.tabs.rent.update(p.FC.state);
  await settle();
  assert.match(texts(), /Check your connection/, 'signed in and still no list: that is the connection');
});

test('Rent: too few credits is said in the window at once, with how to get some', async (t) => {
  const p = await rentPage(t, [pc(), pc({ offerId: 'free', host: 'Host #B', trust: 1, free: true })]);
  p.FC.state.user = { id: 'renter', credits: 0.1, cashHours: 3 };
  const [paid, free] = p.rows();
  p.button(paid, 'rent').fire('click');
  const low = p.find('rent-low-credits');
  assert.equal(low.hidden, false);
  assert.equal(low.textContent, 'You need at least 1 credit to rent this PC. You have 0.10. To get more, share your PC or watch ads in the phone app.');
  p.find('rent-os-terminal').checked = true;
  p.find('rent-os-terminal').fire('change');
  p.find('rent-confirm').fire('click');
  await settle();
  assert.deepEqual([p.FC.askUseReason.mock.callCount(), p.FC.askRules.mock.callCount(), calls(p.FC.call, 'rent.minipc').length], [0, 0, 0], 'no questions first');
  assert.equal(p.FC.toast.mock.calls[0].arguments[1], low.textContent, 'the press is answered');

  p.FC.state.user = { ...p.FC.state.user, credits: 1 };
  p.find('rent-confirm').fire('click');
  await settle();
  assert.deepEqual([low.hidden, calls(p.FC.call, 'rent.minipc').length], [true, 1], '1 credit is enough, as at the hub');

  p.FC.state.user = { ...p.FC.state.user, credits: 0 };
  p.button(free, 'rent').fire('click');
  assert.equal(p.find('rent-low-credits').hidden, true, 'a free PC needs none');
});

// What the engine tells Share your PC about a PC that shares nothing yet.
const shareState = (minipc, machine, max) => ({
  machine: { cpuCores: 8, ramGb: 32, diskFreeGb: 200, gpuSupported: true, ...machine },
  sharing: { prices: {}, freeSharing: true, max: { minipc: { cores: 6, ramGb: 24, diskGb: 100, ...max }, storage: { gb: 100 } },
    minipc: { enabled: false, cores: 4, ramGb: 8, diskGb: 40, slots: 1, prices: { cpuCoreHour: 1, ramGbHour: 0.5, diskGbDay: 0.2 }, used: { cores: 0, ramGb: 0 }, ...minipc },
    storage: { enabled: false, gb: 20, usedGb: 0, prices: { storageGb: 1 } }, gpu: { enabled: false, prices: { gpuMinute: 0.1 } } },
});

test('Share: "Ready" stands once on a card, and no Ubuntu waits for its turn while sharing is off', (t) => {
  const { FC, body, find } = page(t);
  FC.views.sharePc.mount(body);
  const desktops = { ubuntu: { state: 'ready' }, ubuntu2604: { state: 'ready' }, ubuntu2610: { state: 'idle' },
    'ubuntu2604-server': { state: 'building', progress: 0, detail: 'Waiting' } };
  const look = (more) => {
    FC.state = { ...FC.state, ...shareState({ desktops, ...more }) };
    FC.views.sharePc.update(FC.state);
    return visibleText(body);
  };
  const off = look();
  assert.match(off, /Ubuntu 26\.04: ready/);
  assert.doesNotMatch(off, /24\.04|waiting for its turn/);
  const on = look({ enabled: true, status: { kind: 'info', text: 'Ready! Waiting for someone to rent. Backup for 1.' } });
  assert.match(on, /waiting for its turn/);
  assert.equal(on.match(/Ready[.!] Waiting/g).length, 1, on);
  assert.match(on, /Backup for 1\./, 'the rest of the line stays');
  assert.equal(find('share-minipc-using').hidden, false);
});

test('Share: the graphics card switch is always there on a PC with a card, and says what this PC needs first', (t) => {
  const { FC, body, find } = page(t);
  FC.views.sharePc.mount(body);
  const card = { gpuName: 'NVIDIA GeForce RTX 4060' };
  const see = (...args) => {
    FC.state = { ...FC.state, gpuPc: { state: 'off', cards: [], windows: { state: 'setup', reason: null } }, ...shareState(...args) };
    FC.views.sharePc.update(FC.state);
    return find('share-gpu-pc').hidden ? null : [find('share-gpu-pc-toggle').disabled, find('share-gpu-pc-note').textContent];
  };
  assert.equal(see({}, {}), null, 'no graphics card');
  const [locked, note] = see({}, card);
  assert.equal(locked, false);
  assert.match(note, /^Turn this on to let a friend use it/);
  assert.match(visibleText(find('share-gpu-pc')), /Graphics card \| NVIDIA GeForce RTX 4060/);
  for (const [args, why] of [
    [[{}, { ...card, accel: 'tcg' }], /^First press "Turn on Windows Hypervisor Platform"/],
    [[{}, card, { ramGb: 3 }], /needs 4 GB of RAM/],
    [[{}, card, { diskGb: 0 }], /can't share its CPU and RAM yet/],
  ]) {
    const [off, text] = see(...args);
    assert.equal(off, true, String(why));
    assert.match(text, why);
  }
});

test('Home: "Join our Discord" is there signed in and signed out, opens only a real invite, and is gone without one', (t) => {
  const { FC, body, find } = page(t, { googleButton: () => new El('button'), savedAccounts: () => ({ el: new El('div'), set() {} }) });
  body.appendChild(new El('h1')).className = 'page-title';
  FC.tabs.home.mount(body);
  const see = (discordInvite, user) => {
    FC.state = { ...FC.state, ...shareState(), user, accounts: [], hosting: [], rentals: [], discordInvite };
    FC.tabs.home.update(FC.state);
    return visibleText(body);
  };
  const invite = 'https://discord.gg/ApKMYvJSjB';
  for (const user of [null, { id: 'mia', name: 'Mia', credits: 5 }, null]) {
    assert.match(see(invite, user), /Join our Discord \| .+ \| FREE CREDIT GIVEAWAYS/);
    for (const link of [null, undefined, 'http://discord.gg/abc', 'https://discord.gg.example.com/abc', 'https://discord.com/channels/1', 'https://discord.gg/a?b=1', `${invite}\n`]) {
      assert.doesNotMatch(see(link, user), /Discord|GIVEAWAYS/, String(link));
      find('home-discord').fire('click');
    }
  }
  assert.equal(FC.call.mock.callCount(), 0);
  for (const link of [invite, 'https://discord.com/invite/new-1']) {
    see(link, null);
    find('home-discord').fire('click');
  }
  assert.deepEqual(calls(FC.call, 'app.openExternal').map((c) => c.arguments[1].url), [invite, 'https://discord.com/invite/new-1']);
});

test('Cart: the tip after "Why are you renting this?" is true for what was picked', async (t) => {
  const p = page(t);
  const tip = async (reason, ...args) => {
    p.FC.toast.mock.resetCalls();
    const answer = p.real.askUseReason(...args);
    p.find(`reason-${reason}`).fire('click');
    p.pass(1000);
    assert.equal(await answer, reason);
    return p.FC.toast.mock.calls.map((c) => c.arguments[1]).join();
  };
  for (const reason of ['ai', 'gaming', 'render']) {
    assert.match(await tip(reason), /^This PC has no graphics card\. /);
    assert.match(await tip(reason, true), /^Your rented graphics card runs short remote jobs only\. .+ can’t use it\.$/);
  }
  assert.equal(await tip('general', true), '');
});

test('Cart: "Add a PC first" is said once; too few credits comes before every question', async (t) => {
  const p = page(t);
  const build = async (items) => {
    p.FC.state.cart = { items, warnings: [], revision: 1, perHour: 1, oneTime: 0 };
    const done = p.FC.assembleCart();
    await settle();
    const text = p.layer.textContent;
    for (const id of ['assemble-nopc-close', 'assemble-poor-ok']) p.layer.querySelector(`#${id}`)?.fire('click');
    p.pass(1000);
    await done;
    return text;
  };
  assert.equal((await build([])).match(/Add a PC first/g).length, 1);
  p.FC.state.user = { id: 'renter', credits: 0.1 };
  const poor = await build([{ id: '1', kind: 'pc', offerId: 'pc1', cores: 1, ramGb: 4, diskGb: 10 }]);
  assert.match(poor, /You need at least 1 credit to build this computer\. You have 0\.10\. To get more, share your PC or watch ads/);
  assert.equal(p.FC.call.mock.callCount(), 0);
});

test('a message is never in the way: a press goes through it, and a mouse that rests on it does not keep it for ever', (t) => {
  const p = page(t);
  const show = (text) => p.real.toast('info', text);
  const there = (el) => p.toasts.contains(el);
  const mouse = (x, el) => {
    p.fireDocument('mousemove', { clientX: x, clientY: 5 });
    el.fire(x < 10 ? 'mouseenter' : 'mouseleave');
  };
  const seconds = (n) => { for (let i = 0; i < n * 10; i++) p.pass(100); };

  const el = show('Low balance');
  const takesMouse = (x) => (x.style.pointerEvents ? x.style.pointerEvents !== 'none' : !x.parentElement || takesMouse(x.parentElement));
  const close = el.querySelector('.toast-close');
  for (const x of [p.toasts, ...el.all()]) assert.equal(takesMouse(x), close.contains(x), `only the X takes a press: ${x.className || x.tagName}`);

  mouse(5, el);
  seconds(12);
  assert.equal(there(el), true, 'it stays for somebody who reads it');
  seconds(12);
  assert.equal(there(el), false, 'but not for ever');

  const left = show('Refresh first');
  mouse(500, left);
  seconds(5);
  assert.equal(there(left), false, 'nobody points at it: gone after its normal time');

  const open = p.FC.dialog({ title: 'Rent', body: null });
  const behind = open.el.parentElement;
  const closed = show('Saved');
  behind.fire('mousedown', { clientX: 5, clientY: 5 });
  assert.equal(p.FC.dialogCount(), 1, 'a press on a message does not close the window under it');
  closed.querySelector('.toast-close').fire('click');
  seconds(1);
  assert.equal(there(closed), false, 'its X works');
  behind.fire('mousedown', { clientX: 5, clientY: 5 });
  assert.equal(p.FC.dialogCount(), 0, 'a press next to the window still closes it');
});
