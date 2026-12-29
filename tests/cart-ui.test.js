'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'tab-cart.js'), 'utf8');

// Drive the real Assemble flow with a terminal-only host and the selected dialog actions.
function page(t, ...answers) {
  const items = [{ kind: 'pc', offerId: 'pc', ramGb: 4 }, { kind: 'gpu', gpuName: 'Test GPU', perHour: 6 }];
  const FC = {
    state: { user: { id: 'renter' }, hub: { version: 17 }, cart: { items, revision: 4, perHour: 7 } },
    BACKUP: { maxExtra: 25 }, requireAccount: () => true, UBUNTUS: [], isDesktopOs: (os) => os?.startsWith('ubuntu'), osName: String,
    show() {}, setText() {}, icon() {}, toast() {}, num: Number, fmt: { price: String, computePrice: String },
    h: (_, props) => ({
      ...props, dataset: props.data || {}, classList: { add() {} }, setAttribute() {},
      addEventListener(key, callback) { this[key] = callback; },
    }),
    ui: {
      busy: (_, send) => send(), checkbox: () => ({ get: () => false }),
      computerLimit: () => ({ get: () => null, valid: () => true }),
    },
    dialog: t.mock.fn(({ actions, initialFocus }) => {
      const id = answers.shift();
      const action = actions.find((a) => a.id === id);
      if (id) assert.ok(action, `missing ${id}`);
      return { el: { querySelector: () => ({}) }, closed: Promise.resolve().then(() => {
        if (id === 'assemble-build') initialFocus.click();
        return action?.value;
      }) };
    }),
    call: t.mock.fn(async () => []),
    askRules: t.mock.fn(async () => 'rules'),
  };
  vm.runInNewContext(source, { FC, setTimeout() {} });
  return FC;
}

test('Assemble: the safe default and closing the GPU decision both stop before pricing or booking', async (t) => {
  for (const id of ['assemble-gpu-back', undefined]) {
    const FC = page(t, id);
    await FC.assembleCart();
    const choice = FC.dialog.mock.calls[0].arguments[0];
    assert.match(choice.body.map((p) => p.text).join(' '), /graphics card inside your computer.*short remote jobs only/);
    assert.equal(choice.actions.find((a) => a.autofocus).id, 'assemble-gpu-back');
    assert.equal(FC.call.mock.callCount(), 0);
    assert.equal(FC.askRules.mock.callCount(), 0);
  }
});

test('Assemble: only the explicit jobs choice reaches review as remote jobs; a PC alone skips that choice', async (t) => {
  for (const gpu of [true, false]) {
    const FC = page(t, ...(gpu ? ['assemble-gpu-jobs'] : []), 'assemble-build', 'reason-skip');
    if (!gpu) FC.state.cart.items.pop();
    await FC.assembleCart();
    const review = FC.askRules.mock.calls[0].arguments[0].join(' ');
    if (gpu) assert.match(review, /short remote jobs only.*Test GPU.*0\.1 credits per GPU-minute/);
    else assert.doesNotMatch(review, /GPU/);
    assert.deepEqual(FC.call.mock.calls.map((c) => c.arguments[0]), ['market.list', 'cart.assemble']);
    const checkout = FC.call.mock.calls[1].arguments[1];
    assert.equal(checkout.graphics, gpu ? 'jobs' : false);
    assert.equal(checkout.revision, FC.state.cart.revision);
    assert.equal(checkout.agreeRules, 'rules');
  }
});
