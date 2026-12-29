'use strict';
// The page "Rented" (state.rented): who rents, hosts and backs up a PC, how long it has been up, where it ran before, and
// the question after a move to a PC that costs a lot more. Names and texts come from other people.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');
const { Engine, rentedState } = require('../engine/engine');
const { endText, leavingText } = require('../engine/roles/renter');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', name), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));

// Just enough of a page for the app's own h(), lists and buttons. Text that is set as HTML is an error.
class El {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), children: [], parentNode: null, listeners: {}, attrs: {}, dataset: {}, style: {},
      className: '', id: '', title: '', hidden: false, disabled: false, own: '' });
    this.classList = {
      contains: (c) => this.className.split(' ').includes(c),
      add: (...list) => { for (const c of list) if (!this.classList.contains(c)) this.className = `${this.className} ${c}`.trim(); },
      remove: (c) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); },
      toggle: (c, on) => this.classList[on ? 'add' : 'remove'](c),
    };
  }
  set innerHTML(html) { throw new Error(`HTML: ${html}`); }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(' '); }
  set textContent(text) { this.children = []; this.own = String(text); }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { return this.parentNode.children[this.parentNode.children.indexOf(this) + 1] || null; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  insertBefore(c, before) {
    c.remove();
    c.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, c);
    return c;
  }
  appendChild(c) { return this.insertBefore(c, null); }
  append(...list) { for (const c of list) this.appendChild(c); }
  replaceChildren(...list) { this.children = []; this.append(...list); }
  replaceWith(c) { this.parentNode.insertBefore(c, this); this.remove(); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); }
  contains(el) { return this.all().includes(el); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelectorAll(q) { return this.all().filter((el) => (q[0] === '#' ? el.id === q.slice(1) : el.classList.contains(q.slice(1)))); }
  querySelector(q) { return this.querySelectorAll(q)[0] || null; }
  fire(type) { for (const fn of this.listeners[type] || []) fn({ type, target: this }); }
}

function page(t) {
  const document = { createElement: (tag) => new El(tag), addEventListener() {}, hidden: false, contains: () => false,
    createTextNode: (text) => Object.assign(new El('#text'), { textContent: text }), activeElement: null };
  const FC = { icon: () => new El('svg'), hasIcon: () => false, live: new Set() };
  const context = vm.createContext({ window: { FC }, FC, document, Node: El, console, setTimeout() {}, clearTimeout() {} });
  for (const file of ['util.js', 'widgets.js', 'tab-rented.js']) vm.runInContext(read(file), context, { filename: file });
  const at = { tab: 'rented' };
  const dialogs = [];
  Object.assign(FC, {
    currentTab: () => at.tab, dialogCount: () => 0, avatarSrc: (p) => (p && p.avatar) || 'assets/avatar-blank.svg', goTab() {}, goRent() {},
    call: t.mock.fn(async () => ({})), toast: t.mock.fn(), stopRental: t.mock.fn(),
    dialog(options) {
      const d = { options };
      d.closed = new Promise((done) => { d.close = done; });
      dialogs.push(d);
      return d;
    },
  });
  const panel = new El('section');
  FC.tabs.rented.mount(panel);
  const show = (rented, more) => {
    FC.state = { ready: true, user: { id: 'me', name: 'Sam' }, rentals: [], rented, ...more };
    FC.tabs.rented.update(FC.state);
    for (const live of FC.live) live(FC.state);
    return panel.querySelectorAll('.rented-card');
  };
  return { FC, panel, show, at, dialogs, logic: FC.rentedLogic, first: (r) => FC.rentedLogic.listOf({ rented: [r] })[0] };
}

const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const rental = (more) => ({
  id: 'r1', role: 'renter', kind: 'minipc', name: 'My Ubuntu PC', state: 'active', startedAt: ago(75), readyAt: ago(74),
  spec: { cores: 4, ramMb: 8192, diskGb: 40, gpuName: '' },
  renter: { name: 'Sam', avatar: null },
  host: { name: 'nova_rigs', avatar: null, since: ago(75),
    pc: { cpuModel: 'AMD Ryzen 9 7950X 16-Core Processor', cores: 16, ramMb: 65536, gpuName: 'NVIDIA GeForce RTX 4070', diskGb: 931 } },
  pricePerHour: 25, pay: 'platform', free: false, storage: null, ask: null,
  backup: { on: true, why: '', name: 'KaiBuilds', avatar: null, since: ago(9), until: ago(-20.5), ready: true, copyAt: ago(3.5), pricePerHour: 24, extraPerHour: 5, over: false },
  switches: [], ...more,
});
const moveTo = (toName, more) => ({ at: ago(5), fromName: 'nova_rigs', toName, reason: 'went_offline', priceBefore: 20, priceAfter: 24, copyAt: ago(8), ...more });
const settle = () => new Promise((r) => setImmediate(r));
// What a person can really read (textContent also has the hidden parts).
const readable = (el) => (el.hidden ? '' : [el.own, ...el.children.map(readable)].filter(Boolean).join(' '));

test('The big clock counts up in simple steps, the time of a backup counts down in minutes', (t) => {
  const { logic } = page(t);
  const clock = (ms) => logic.clock(ms).map((x) => x.join(' ')).join(' ');
  assert.equal(clock(8049000), '2 h 14 min 09 s');
  assert.deepEqual([5000, 65000, 90061000, 2 * 86400000].map(clock), ['5 s', '1 min 05 s', '1 day 1 h 01 min 01 s', '2 days 0 h 00 min 00 s']);
  assert.equal(clock(-9000), '0 s', 'a PC clock that is a little behind never shows a minus');
  assert.deepEqual([751000, 3661000, -1].map(logic.countdown), ['13 min', '62 min', '1 min']);
});

test('The big clock says "Up for" only while the PC can be used, and counts from then', (t) => {
  const { show } = page(t);
  const clock = (more) => {
    const [card] = show([rental({ readyAt: null, ...more })]);
    return ['.rented-label', '.rented-clock'].map((c) => readable(card.querySelector(c))).join(' ').replace(/ \d\d s$/, '');
  };
  const moved = { switches: [moveTo('KaiBuilds')] };
  assert.deepEqual([
    clock({ state: 'starting' }), clock({ readyAt: ago(74) }), clock({ ...moved, state: 'failover' }), clock({ ...moved, state: 'starting' }),
    clock({ ...moved, readyAt: ago(3) }), clock({ role: 'backup', state: 'starting' }), clock({ ...moved, state: 'failover', ask: { before: 20, after: 40 } }),
  ], ['Starting for 1 h 15 min', 'Up for 1 h 14 min', 'Rented for 1 h 15 min', 'Rented for 1 h 15 min',
    'Up for 3 min', 'Rented for 1 h 15 min', 'Rented for 1 h 15 min']);
});

test('The move is played once: when the host changes, and not again when the PC runs there', async (t) => {
  let finish;
  const finished = new Promise((r) => { finish = r; });
  Object.assign(El.prototype, { animate: () => ({ finished }), cloneNode() { return new El(this.tagName); }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200 }) });
  t.after(() => { for (const name of ['animate', 'cloneNode', 'getBoundingClientRect']) delete El.prototype[name]; });
  const { show } = page(t);
  const [card] = show([rental()]);
  const leaving = () => card.querySelectorAll('.rented-ghost').length;
  assert.equal(leaving(), 0);
  // The hub changes the host and says "failover" in one step.
  const there = { host: { ...rental().host, name: 'KaiBuilds', since: ago(0) }, switches: [moveTo('KaiBuilds')], backup: { on: false, why: 'searching' } };
  show([rental({ ...there, state: 'failover', readyAt: null })]);
  assert.equal(leaving(), 1, 'the old host goes out of the picture');
  finish();
  await settle();
  assert.deepEqual([leaving(), card.classList.contains('is-moving')], [0, false]);
  show([rental({ ...there, readyAt: ago(0) })]);
  assert.equal(leaving(), 0, 'it runs on the PC it already moved to');
});

test('The same rental reads right for the renter, the host and the backup', (t) => {
  const { logic, first } = page(t);
  const read3 = (more) => ['renter', 'host', 'backup'].map((role) => logic.headOf(first(rental({ role, ...more }))));
  const [renter, host, backup] = read3();
  assert.deepEqual(plain(renter), { title: 'My Ubuntu PC', text: 'It runs on the PC of nova_rigs.' });
  assert.deepEqual(plain(host), { title: 'Sam rents your PC', text: 'Please keep your PC on. If it goes off, KaiBuilds takes over.' });
  assert.equal(backup.title, 'You are the backup for nova_rigs');
  assert.equal(logic.headOf(first(rental({ role: 'backup', host: null }))).title, 'You are the backup for Sam', 'an older hub does not name the host');
  assert.equal(backup.text, 'You are the backup for 21 more minutes. If you leave before that, you lose 3 Trust Score points. From the 3rd time in a row, you lose 10.');
  const over = first(rental({ role: 'backup', backup: { ...rental().backup, until: ago(1) } }));
  assert.match(logic.headOf(over).text, /turn is over/);

  const moving = (more) => read3({ state: 'failover', host: { ...rental().host, name: 'KaiBuilds' }, switches: [moveTo('KaiBuilds', more)] }).map((x) => x.text);
  const move = moving();
  assert.equal(move[0], 'Your host left. It starts again on the PC of KaiBuilds with the last copy of your files.');
  assert.equal(moving({ copyAt: null })[0], 'Your host left. It starts again on the PC of KaiBuilds. The copy of your files was not ready, so the disk may be empty.');
  assert.equal(logic.headOf(first(rental({ state: 'failover', host: null, switches: [{ at: ago(1) }] }))).text, 'Your host left. It is moving to another PC.',
    'an older hub does not say if there was a copy');
  assert.match(move[1], /moving to your PC/);
  assert.match(move[2], /^The PC is moving to a new host\. Your PC is the next backup\. You are the backup for 21 more minutes\./, 'the new host is somebody else by then');
  assert.match(read3({ state: 'starting' })[0].text, /getting ready/);
  assert.deepEqual(['starting', 'active', 'failover'].map((state) => logic.stateOf(first(rental({ state })))[0]), ['Starting', 'Running', 'Moving to the backup PC']);
  assert.deepEqual(['host', 'backup'].map((role) => logic.stateOf(first(rental({ role, state: 'failover' })))[0]), ['Moving to your PC', 'Moving to a new host']);
  assert.match(logic.headOf(first(rental({ role: 'host', ask: { before: null, after: 40 } }))).text, /Sam must say yes to your price first/);
  assert.equal(first(rental({ role: 'host', name: 'My secret project' })).name, '', "the computer's own name is only for the renter");
});

test('A host that is silent or leaves soon: the card says since when, what happens then and what it costs', (t) => {
  const { FC, logic, first, show } = page(t);
  const at = (minutes) => FC.fmt.time(ago(minutes)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const text = (more) => logic.headOf(first(rental(more))).text;
  const none = { backup: { on: false, why: 'off' } };
  const gone = { host: { ...rental().host, goneSince: ago(4) } };
  assert.match(text({ ...gone, ...none }), new RegExp(`^The PC of nova_rigs has not answered since ${at(4)}\\. If it is not back by ${at(-11)}, the rental ends and you pay nothing for this time\\.$`));
  assert.match(text(gone), /moves to the backup PC in a few minutes, and you pay nothing for this time/);
  assert.match(text({ ...gone, ...none, kind: 'storage' }), /can't open your files right now\. If it stays away for 7 days/);
  assert.equal(logic.stateOf(first(rental(gone)))[0], 'Not answering');
  assert.equal(show([rental(gone)])[0].dataset.flow, 'off', 'nothing moves on the picture');

  const leaves = { leavesAt: ago(-20) };
  assert.match(text(leaves), new RegExp(`^nova_rigs stops sharing at ${at(-20)}\\. Then your PC moves to the backup PC by itself, and that PC's own price counts\\. Save your work before that\\.$`));
  assert.doesNotMatch(text({ ...leaves, pay: 'cash_hours' }), /price/);
  assert.match(text({ ...leaves, ...none }), /Then the rental ends\. Save your files before that/);
  assert.match(text({ ...leaves, role: 'host' }), /^You stop sharing at .* Then KaiBuilds takes over\. Please keep your PC on until then\.$/);
  assert.match(text({ ...leaves, role: 'backup' }), /^nova_rigs stops sharing at .* Then your PC takes over\. You are the backup for 21 more minutes\./);
  assert.deepEqual([rental(leaves), rental({ ...leaves, role: 'host' })].map((r) => logic.stateOf(first(r))[0]), ['Host leaves soon', 'Running']);
});

test('My stuff says why a rental ended and what a leaving host means', () => {
  assert.match(endText({ end_reason: 'never_ready' }), /never got ready/);
  assert.match(endText({ end_reason: 'never_ready', price_ok: false }), /did not answer the price question within 45 minutes.*Nothing was charged for the new PC/);
  assert.equal(endText({ end_reason: 'something new' }), 'Ended.');
  const leaving = (more) => leavingText({ kind: 'minipc', quit_at: new Date(2026, 11, 28, 20, 36).toISOString(), has_standby: true, prices: { cpu_core_h: 5 }, ...more });
  assert.match(leaving(), /^The host is leaving at 8:36\sPM\. .*From then on that PC's own price counts\./);
  assert.doesNotMatch(leaving({ prices: { cpu_core_h: 0 } }) + leaving({ pay_with: 'cash_hours' }), /price/);
});

test('Graphics cards have short names', (t) => {
  const { logic, first } = page(t);
  assert.deepEqual(['NVIDIA GeForce RTX 3060 Laptop GPU', 'Intel(R) Arc(TM) Graphics', 'AMD Radeon RX 7800 XT', 'NVIDIA GeForce GTX 1650 with Max-Q Design', 'NVIDIA RTX A2000 Laptop GPU', ''].map(logic.cardName),
    ['RTX 3060', 'Intel Arc Graphics', 'Radeon RX 7800 XT', 'GTX 1650', 'RTX A2000', '']);
  const card = first(rental({ kind: 'gpu', spec: { gpuName: 'NVIDIA GeForce RTX 3060 Laptop GPU' } }));
  assert.deepEqual([logic.partsOf(card)[0].name, logic.rentedParts(card).at(-1)], ['RTX 3060', 'RTX 3060']);
});

test('The price is what the renter really pays, and the line below says what is in it', (t) => {
  const { logic, first } = page(t);
  const price = (more) => { const e = first(rental(more)); return [logic.priceText(e), logic.priceNote(e)]; };
  const backup = (more) => ({ backup: { ...rental().backup, extraPerHour: 0, ...more } });
  assert.deepEqual(price(), ['You pay up to 25 credits per hour', '20 for the PC, 5 for the backup copy']);
  assert.deepEqual(price({ pricePerHour: 20, ...backup({ ready: false }) }), ['You pay up to 20 credits per hour', '23 when the backup PC has a copy']);
  assert.deepEqual(price({ pricePerHour: 20, ...backup({ on: false, why: 'searching' }) }), ['You pay up to 20 credits per hour', '15% more when a backup PC has a copy']);
  assert.deepEqual([{ ready: false }, { on: false, why: 'searching' }].map((b) => price({ pricePerHour: 20, ...backup({ ...b, extraPct: 25 }) })[1]),
    ['25 when the backup PC has a copy', '25% more when a backup PC has a copy'], 'rented before 15%: the price it agreed to');
  assert.deepEqual(price({ pricePerHour: 20, ...backup({ on: false, why: 'off' }) }), ['You pay up to 20 credits per hour', '']);
  assert.deepEqual(price({ role: 'host', pricePerHour: 20, ...backup({ extraPerHour: null }) }), ['You earn up to 20 credits per hour', ''], 'the extra goes to the backup PC');
  assert.deepEqual(price({ role: 'backup', pricePerHour: null, pay: '', ...backup({ extraPerHour: null }) }), ['', '']);
  assert.deepEqual(price({ ask: { before: 20, after: 40 } }), ['Nothing is charged right now', '']);
  assert.deepEqual(price({ pricePerHour: 6.255 + 0.0001, ...backup({ extraPerHour: 1.25102 }) }), ['You pay up to 6.26 credits per hour', '5 for the PC, 1.26 for the backup copy'],
    'two decimals, and the parts add up');
  assert.deepEqual(price({ pricePerHour: 1234.5, ...backup({ extraPerHour: 246.9 }) }), ['You pay up to 1,234.50 credits per hour', '987.60 for the PC, 246.90 for the backup copy']);
  assert.deepEqual([0.0752, 0.0055].map((pricePerHour) => price({ pricePerHour, ...backup({ on: false, why: 'off' }) })[0]),
    ['You pay up to 0.08 credits per hour', 'You pay up to 0.0055 credits per hour'], 'very little: four');
  assert.deepEqual(price({ free: true, pricePerHour: 0, ...backup({ on: false, why: 'free' }) }), ['Free', '']);
  assert.deepEqual(price({ pay: 'cash_hours', ...backup() }), ['Paid with Bonus hours', '']);
});

test('Rented storage reads as storage, not as a PC', (t) => {
  const { FC, show, logic, first } = page(t);
  const renewsAt = ago(-20 * 1440);
  const storage = (more) => rental({ kind: 'storage', name: '', spec: { cores: null, ramMb: null, diskGb: 20, gpuName: '' }, pricePerHour: null,
    storage: { price: 6, renewsAt }, backup: { on: false, why: 'off' }, ...more });
  const [mine, hosted] = [storage(), storage({ role: 'host', storage: { price: 6, renewsAt: null } })].map(first);
  assert.deepEqual([logic.headOf(mine), logic.headOf(hosted)].map(plain), [
    { title: 'Your rented storage', text: 'Your files are kept on the PC of nova_rigs.' },
    { title: 'Sam rents your storage', text: 'Please keep your PC on, so Sam can reach the files.' }]);
  assert.deepEqual([mine, hosted].map((e) => [logic.priceText(e), logic.priceNote(e)]), [
    ['You pay 6 credits every 30 days', `Next payment: ${FC.fmt.date(renewsAt)}`], ['6 credits every 30 days', '']]);
  assert.deepEqual([{ storage: { price: null, renewsAt: null } }, { free: true, storage: { price: 0, renewsAt: null } }].map((x) => logic.priceText(first(storage(x)))), ['Already paid', 'Free']);
  assert.deepEqual([plain(logic.partsOf(mine)), plain(logic.rentedParts(mine))], [
    [{ id: 'disk', icon: 'storage', name: 'Storage', sub: '20 GB rented', on: true }], ['20 GB storage']], 'only the storage, not the processor or the graphics card');
  assert.deepEqual([logic.stateOf(mine)[0], logic.clockLabel(mine), logic.backupOf(mine).title], ['Ready', 'Rented for', 'No backup PC for storage']);
  assert.match(logic.backupOf(mine).text, /Two copies on two PCs are safer/);
  const [card] = show([storage()]);
  assert.match(card.textContent, /Rents this storage[\s\S]*Hosts this storage[\s\S]*Storage always stays on the same PC/);
  assert.doesNotMatch(card.textContent, /Rents this PC|the rental ends|null|undefined/);
});

test('Only my own picture is shown. Everybody else is a letter in a coloured circle', (t) => {
  const { show, logic } = page(t);
  const mine = 'data:image/png;base64,AAAA';
  const [card] = show([rental({ renter: { name: 'Sam', avatar: mine } })]);
  const seen = card.querySelectorAll('.rented-face').map((face) => {
    const [img, letter] = face.children;
    return [img.hidden ? '' : img.getAttribute('src'), letter.hidden ? '' : letter.textContent, face.dataset.tint !== ''];
  });
  assert.deepEqual(seen, [[mine, '', false], ['', 'N', true], ['', 'K', true]], 'renter, host, backup');
  assert.deepEqual(['élan', '  _7up', '🙂', ''].map((name) => logic.faceOf(name).letter), ['É', '7', '?', '?']);
  assert.equal(logic.faceOf('nova_rigs').tint, logic.faceOf('nova_rigs').tint);
  assert.ok(['a', 'b', 'c', 'd', 'e', 'f', 'g'].every((name) => /^[0-5]$/.test(logic.faceOf(name).tint)));
});

test('Without a backup the card says why, with one it says what a move would cost', (t) => {
  const { logic, first } = page(t);
  const none = (why, more) => logic.backupOf(first(rental({ backup: { on: false, why }, ...more })));
  assert.deepEqual(['free', 'off', 'searching', ''].map((why) => [none(why).mode, none(why).title]), [
    ['none', 'Free PCs have no backup'], ['none', 'The backup is switched off'], ['searching', 'Looking for a backup PC…'], ['none', 'No backup right now']]);
  assert.match(none('', { kind: 'gpu' }).text, /Graphics cards have no backup/);

  const on = (backup, more) => logic.backupOf(first(rental({ backup: { ...rental().backup, ...backup }, ...more })));
  assert.deepEqual([on().copy, on().copyAt, on().timer, on().left], ['The copy is up to date', 'Last copy 3 min ago', 'Backup for another', '21 min']);
  assert.deepEqual([on().price, on().ask], ['If nova_rigs leaves, you pay 24 credits per hour for the PC (now 20)', ''], 'both numbers without the extra for the copy');
  assert.deepEqual([on({ pricePerHour: 40, over: true }).price, on({ pricePerHour: 40, over: true }).ask],
    ['If nova_rigs leaves, you pay 40 credits per hour for the PC (now 20)', "We'll ask you first."]);
  assert.equal(on({ over: true }, { role: 'host' }).ask, '', 'only the renter is asked');
  assert.match(on({ ready: false, copyAt: null }).copy, /not ready yet/, 'nobody is told that a copy exists before it does');
});

test('The list of moves: where it started, why it moved, the price before and after', (t) => {
  const { logic, first } = page(t);
  const moves = (switches, more) => logic.movesOf(first(rental({ host: { ...rental().host, name: 'KaiBuilds' }, switches, ...more })));
  assert.deepEqual(plain(moves([moveTo('KaiBuilds')])).map((x) => [x.text, x.price]), [
    ['Started on nova_rigs', ''], ['Moved to KaiBuilds because nova_rigs went offline', '20 → 24 credits per hour for the PC']]);
  assert.equal(moves([moveTo('KaiBuilds')], { role: 'host' })[1].text, 'Moved to your PC because nova_rigs went offline');
  assert.match(moves([moveTo('KaiBuilds', { reason: 'stopped_early' })])[1].text, /stopped sharing$/);
  assert.equal(moves([moveTo('KaiBuilds', { reason: '', priceBefore: null, priceAfter: null })])[1].price, '');
  assert.deepEqual(plain(moves([])).map((x) => x.text), ['Started on KaiBuilds']);
  const many = moves(Array.from({ length: 9 }, (_, i) => moveTo(`PC ${i}`)));
  assert.deepEqual([many.length, many[1].text], [6, '5 earlier moves'], 'a long story stays short');
});

test('A move to a PC that costs a lot more: one clear question, and only a yes is sent to the engine', async (t) => {
  const { FC, show, at, dialogs } = page(t);
  const asking = rental({ state: 'failover', readyAt: null, host: { ...rental().host, name: 'KaiBuilds' }, switches: [moveTo('KaiBuilds')], ask: { before: 20, after: 40 } });
  let [card] = show([asking]);
  const ask = card.querySelector('.rented-ask');
  assert.equal(ask.hidden, false);
  assert.match(ask.textContent, /Your first host left\. KaiBuilds's PC has a copy of your files from about .*\d:\d\d.*, but it costs 40 credits per hour instead of 20\. Nothing is charged until you say yes\./);
  assert.match(ask.textContent, /45 minutes, the rental ends without extra cost\. Once a new backup PC has a copy, you pay 15% more\./);
  const asks = (more) => show([{ ...asking, ...more }])[0].querySelector('.rented-ask').textContent;
  assert.doesNotMatch(asks({ backup: { on: false, why: 'off' } }), /15% more/);
  assert.match(asks({ switches: [moveTo('KaiBuilds', { copyAt: null })] }),
    /KaiBuilds's PC can take over\. The copy of your files was not ready, so the disk may be empty\. It costs 40 credits per hour instead of 20\. Nothing is charged/,
    'nobody pays more for files that may not be there without knowing it');
  [card] = show([asking]);
  assert.match(card.querySelector('.rented-price').textContent, /Nothing is charged right now/);
  assert.equal(FC.rentedWaiting(FC.state), true);
  assert.equal(dialogs.length, 0, 'on the page itself no window is needed');

  const [yes, stop] = ask.querySelectorAll('.btn');
  assert.deepEqual([yes, stop].map((b) => b.textContent.trim()), ['Go on for 40 credits per hour', 'Stop']);
  yes.fire('click');
  await settle();
  assert.deepEqual(plain(FC.call.mock.calls.map((c) => c.arguments)), [['rental.acceptPrice', { id: 'r1', price: 40 }]]);
  stop.fire('click');
  assert.equal(FC.stopRental.mock.callCount(), 1, 'Stop asks its own question first, like in My stuff');

  [card] = show([{ ...asking, ask: null, pricePerHour: 40 }]);
  assert.equal(card.querySelector('.rented-ask').hidden, true);
  [card] = show([{ ...asking, role: 'host' }]);
  assert.equal(card.querySelector('.rented-ask').hidden, true, 'the host sees no buttons for the renter');

  // On another page it comes as a window: once for every move, and it goes away when the question is gone.
  at.tab = 'home';
  const next = { ...asking, switches: [moveTo('nova_rigs'), moveTo('KaiBuilds')], ask: { before: 20, after: 44 } };
  show([next]);
  show([next]);
  assert.equal(dialogs.length, 1);
  let answer = 'open';
  dialogs[0].closed.then((x) => { answer = x; });
  show([{ ...next, ask: null }]);
  await settle();
  assert.equal(answer, 'done');
  show([next]);
  assert.equal(dialogs.length, 1, 'the same move never asks twice');
});

test('Names from other people stay plain, short text and wrong data never breaks the page', (t) => {
  const { show, logic, first } = page(t);
  const evil = '<img src=x onerror=alert(1)>';
  const [card] = show([rental({ host: { ...rental().host, name: evil }, renter: { name: `a\u202Eb\n${'x'.repeat(500)}` }, switches: [moveTo(evil)] })]);
  assert.ok(card.textContent.includes(evil), 'shown as text (setting HTML throws in this test)');
  assert.equal(card.all().some((el) => el.tagName === 'IMG' && el.getAttribute('src') === 'x'), false);
  const { name } = first(rental({ renter: { name: `a\u202Eb\n${'x'.repeat(500)}` } })).renter;
  assert.match(name, /^a b x+$/);
  assert.equal(name.length, 80);

  const odd = [null, 5, 'x', {}, { id: '' }, rental({ id: 'r2', host: null, renter: 7, spec: 'x', backup: [], switches: 'x', startedAt: 'never', readyAt: {}, pricePerHour: -3, state: '?' })];
  const cards = show(odd);
  assert.equal(cards.length, 1);
  assert.doesNotMatch(cards[0].textContent, /NaN|undefined|null|\[object/);
  assert.equal(logic.listOf({ rented: [rental(), rental()] }).length, 1, 'the same rental twice is one card');
});

test('The last box: the moves for the renter and the host, the fairness rule for the backup', (t) => {
  const { show } = page(t);
  const box = (more) => readable(show([rental(more)])[0].querySelector('.rented-moves'));
  assert.match(box(), /^Host switches Started on nova_rigs .*No switch so far/);
  assert.match(box({ role: 'host', switches: [moveTo('nova_rigs')] }), /^Host switches .*Moved to your PC/);
  assert.equal(box({ role: 'backup' }), 'Good to know If you finish your 30 minutes, the times you left early are forgotten. Being offline for less than 5 minutes doesn\'t count.');
});

test('With the real hub: everybody reads what is true in every step of a rental, and the yes fits what the hub asks for', async (t) => {
  const db = await HubDb.open();
  t.after(() => db.close());
  await db.query("update hub_beat set at = now(), up_since = now() - interval '1 day'");
  const person = async (name, price = null, kind = 'minipc') => {
    const uid = await db.upsertUser({ provider: 'dev', sub: `page-${name}`, email: `page-${name}@local.test`, meta: { full_name: name } });
    const call = (fn, args) => db.call(uid, fn, args);
    await call('ensure_profile', { p_pc_code: crypto.createHash('sha256').update(`page-${name}`).digest('hex') });
    await call('accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
    await db.query('update profiles set use_days = 7, public_name = $2 where id = $1', [uid, name]);
    const { id: dev } = await call('register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: 'pc',
      p_info: { accel: 'tcg', cpu: 'AMD Ryzen 7 7700X 8-Core Processor', cores: 8, ram_gb: 32 } });
    const p = { uid, dev, call, screen: page(t) };
    p.look = async () => {
      p.sync = await call('device_sync', { p_device: dev });
      const text = p.screen.show(rentedState(p.sync.rented)).map(readable).join(' | ');
      assert.doesNotMatch(text, /NaN|undefined|null|\[object/);
      return text;
    };
    await p.look();
    if (price !== null) {
      p.offer = await call('upsert_offer', { p_device: dev, p_kind: kind, p_active: true, p_agreed_host: '2', p_internet: true,
        ...(kind === 'storage' ? { p_cap: { gb: 100 }, p_prices: { gb: price * 1e6 } }
          : { p_cap: { cores: 4, ram_gb: 16, disk_gb: 100 }, p_prices: { cpu_core_h: price * 1e6, ...(price ? {} : { ram_gb_h: 0, disk_gb_day: 0 }) } }) });
    }
    return p;
  };
  const says = async (p, ...wanted) => { const text = await p.look(); for (const w of wanted) assert.match(text, w); };
  const hire = async (host, spec, backup = true) => (await sam.call('create_rental', { p_offer: host.offer.id, p_renter_device: sam.dev, p_spec: spec,
    p_backup: backup, p_agreed_rules: '2' })).rental_id;
  const runs = async (host) => { // the host says it is on, then the renter's app that it can be used
    await host.call('report_usage', { p_rental: id, p_device: host.dev, p_usage: {} });
    for (const p of [sam, host]) assert.doesNotMatch(await p.look(), /Up for|Running|You pay|It runs/, 'nobody can use it yet');
    await sam.call('rental_ready', { p_rental: id });
  };
  const away = (p) => db.query("update devices set last_seen = now() - interval '10 minutes' where id = $1", [p.dev]);
  const credits = async () => Number((await db.query('select credits_micro from profiles where id = $1', [sam.uid])).rows[0].credits_micro) / 1e6;
  const hour = async (host) => { // what one full hour really costs
    await db.query("update rentals set last_report = now() - interval '1 hour', ready_at = now() - interval '1 hour' where id = $1", [id]);
    const had = await credits();
    await host.call('report_usage', { p_rental: id, p_device: host.dev, p_usage: { cpu_core_s: 3600, ram_gb_s: 3600, disk_gb_s: 5 * 3600 } });
    return Math.round((had - await credits()) * 100) / 100;
  };

  const sam = await person('Sam');
  const [nova, kai, dora] = [await person('Nova', 5), await person('Kai', 6), await person('Dora', 12)];
  const id = await hire(nova, { cores: 1, ram_gb: 1, disk_gb: 5 });
  // (the memory and the disk have the normal prices: 0.54 on top)
  await says(sam, /getting ready on the PC of Nova/, /Up to 5\.54 credits per hour/, /6\.37 when the backup PC has a copy/, /copy is not ready yet/, /Kai/);
  // my own picture is only at my own role: the app doesn't know anybody else's
  for (const [p, mine] of [[sam, 'renter'], [nova, 'host'], [kai, 'backup']]) {
    await p.look();
    const [r] = rentedState(p.sync.rented, 'me.png');
    for (const role of ['renter', 'host', 'backup']) assert.equal(r[role].avatar, role === mine ? 'me.png' : '', `${mine} looks at the ${role}`);
  }
  await says(nova, /Sam rents your PC/, /getting it ready for Sam/, /You earn up to 2\.77 credits per hour/); // half is the platform fee
  await says(kai, /You are the backup for Nova/, /for 30 more minutes/, /Good to know/);
  assert.equal(await dora.look(), '');

  await runs(nova);
  for (const p of [nova, kai]) await p.call('backup_received', { p_rental: id, p_copy: `${'a'.repeat(64)}:1000` });
  await says(sam, /It runs on the PC of Nova/, /You pay up to 6\.37 credits per hour/, /5\.54 for the PC, 0\.83 for the backup copy/, /copy is up to date/, /1 of 8 cores rented/);
  await says(nova, /If it goes off, Kai takes over/, /You earn up to 2\.77 credits per hour/);
  assert.equal(await hour(nova), 6.37, 'the price on the page');

  await away(nova);
  await sam.call('check_failover', { p_rental: id });
  await says(sam, /Your host left\. It starts again on the PC of Kai with the last copy of your files\./, /Up to 6\.54 credits per hour/,
    /If Kai leaves, you pay 12\.54 credits per hour for the PC \(now 6\.54\)/, /We'll ask you first/);
  await says(kai, /Sam rents your PC/, /moving to your PC right now/);
  await says(dora, /The PC is moving to a new host\. Your PC is the next backup/);
  assert.equal(await nova.look(), '', 'the first host has nothing to do with it any more');
  await runs(kai);
  await says(sam, /It runs on the PC of Kai/, /Up for 1 h 0\d min/, // since it ran on the first PC
    /You pay up to 6\.54 credits per hour/);
  assert.equal(await hour(kai), 6.54);

  await away(nova);
  await away(kai);
  await sam.call('check_failover', { p_rental: id });
  await says(sam, /Go on with a PC that costs more\?/, /Nothing is charged right now/, // (Dora's PC never got a copy)
    /Dora's PC can take over\. The copy of your files was not ready, so the disk may be empty\. It costs about 12\.54 credits per hour instead of 6\.54/);
  await says(dora, /Sam must say yes to your price first/, /Waiting for the renter/);
  assert.equal(await hour(dora), 0);
  sam.screen.panel.querySelector('.rented-ask').querySelector('.btn').fire('click');
  await settle();
  const [name, answer] = plain(sam.screen.FC.call.mock.calls.at(-1).arguments);
  assert.equal(name, 'rental.acceptPrice');
  await Engine.prototype.acceptPrice.call({ requireUser() {}, sync: sam.sync, hub: { rpc: sam.call }, freshSync: async () => {} }, answer);
  await says(sam, /It starts again on the PC of Dora\. The copy of your files was not ready/, /Up to 12\.54 credits per hour/);
  await sam.call('rental_ready', { p_rental: id }); // this time before the first report of the new host
  await says(sam, /It runs on the PC of Dora/, /Running/, /You pay up to 12\.54 credits per hour/, /15% more when a backup PC has a copy/,
    /Started on Nova .*Moved to Kai because Nova went offline .*5\.54 → 6\.54 credits per hour .*Moved to Dora because Kai went offline .*6\.54 → 12\.54 credits per hour/);
  assert.equal(await hour(dora), 12.54);
  await sam.call('end_rental', { p_rental: id });
  assert.deepEqual([await sam.look(), await dora.look()], ['', '']);

  await hire(await person('Fay', 0), { cores: 1, ram_gb: 1, disk_gb: 5 });
  await says(sam, /It is getting ready on the PC of Fay/, /Free /, /Free PCs have no backup/);
  const stan = await person('Stan', 0.3, 'storage');
  await hire(stan, { gb: 20 }, false);
  await says(sam, /Your rented storage/, /You pay 6 credits every 30 days/, /No backup PC for storage/);
  await says(stan, /Sam rents your storage/, /20 GB rented/);
});

test('An older hub without the list still shows my own running rentals', (t) => {
  const { FC, panel, show } = page(t);
  const mine = { id: 'm1', kind: 'minipc', state: 'active', os: 'ubuntu', hostName: 'nova_rigs', startedAt: ago(14), ratePerHour: 12,
    spec: { cores: 4, ramGb: 8, diskGb: 40 }, backup: false };
  const cards = show(undefined, { rentals: [mine, { ...mine, id: 'm2', state: 'ended' },
    { id: 'm3', kind: 'storage', state: 'active', hostName: 'KaiBuilds', startedAt: ago(90), ratePerHour: 0.01, spec: { gb: 20 }, storageCost: 6, storageRenewsAt: ago(-1440) }] });
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /You pay up to 12 credits per hour[\s\S]*nova_rigs[\s\S]*4 cores rented/);
  assert.match(cards[1].textContent, /Your rented storage[\s\S]*You pay 6 credits every 30 days[\s\S]*20 GB storage[\s\S]*KaiBuilds/);
  assert.equal(FC.rentedCount(FC.state), 2);
  assert.equal(show([rental()], { rentals: [mine] }).length, 1, 'the new list wins');
  assert.equal(show([]).length, 0);
  assert.equal(panel.querySelector('.empty').hidden, false);
});

test('Switching sharing off while being the backup: the warning names the PCs, the time and the cost', (t) => {
  const { FC } = page(t);
  const until = ago(-25);
  const job = (id, more) => rental({ id, role: 'backup', backup: { ...rental().backup, until }, ...more });
  const warn = (rented, kind) => FC.backupLeaveWarning({ rented }, kind);
  assert.equal(warn([job('a'), job('b'), rental()]),
    `You are the backup for 2 PCs until ${FC.fmt.time(until)}. If you leave now, you lose 3 Trust Score points. From the 3rd time in a row, you lose 10.`);
  assert.match(warn([job('a')]), /^You are the backup for 1 PC until/);
  assert.equal(warn([job('a')], 'gpu'), '', 'the switch for the graphics card has nothing to do with it');
  assert.deepEqual([warn([rental()]), warn(undefined), warn([job('a', { backup: { until: ago(1) } })])], ['', '', ''], 'no job, an older hub, a finished turn');
});
