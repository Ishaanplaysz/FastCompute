'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FC = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'js', 'computers.js'), 'utf8'), { FC });
const ids = (rows) => Array.from(rows, (r) => r.id);

test('My stuff shows running rentals, then pending or interrupted rentals, then history, newest first', () => {
  const rows = [
    { id: 'stopped', state: 'ended', startedAt: '2026-12-01' },
    { id: 'old', state: 'active', startedAt: '2026-11-01' },
    { id: 'waiting', state: 'waiting', startedAt: null },
    { id: 'denied', state: 'denied', startedAt: '2026-12-12' },
    { id: 'retry', state: 'error', startedAt: '2026-11-20' },
    { id: 'empty', state: 'requested', startedAt: 'unknown' },
    { id: 'boot', state: 'booting', startedAt: '2026-12-04' },
    { id: 'new', state: 'active', startedAt: '2026-11-30' },
    { id: 'empty-wallet', state: 'out_of_credit', startedAt: '2026-12-10' },
  ];
  const before = ids(rows);
  assert.deepEqual(ids(FC.rentalItems(rows)), [
    'new', 'old', 'boot', 'retry', 'waiting', 'empty', 'denied', 'empty-wallet', 'stopped',
  ]);
  assert.deepEqual(ids(rows), before, 'do not reorder the engine state or change default GPU selection');
});

test('My stuff sorts a computer by its PC, keeping parts together and retained storage accessible', () => {
  const parts = [
    { id: 'gpu', computerId: 'one', kind: 'gpu', state: 'ended', startedAt: '2026-12-09' },
    { id: 'disk', computerId: 'one', kind: 'storage', state: 'active', startedAt: '2026-12-08' },
    { id: 'pc', computerId: 'one', kind: 'minipc', state: 'active', startedAt: '2026-12-03' },
  ];
  const rows = [...parts, { id: 'other', kind: 'minipc', state: 'active', startedAt: '2026-12-05' }];
  const cards = FC.rentalItems(rows);
  assert.deepEqual(ids(cards), ['other', 'computer-one']);
  assert.deepEqual(ids(cards[1].parts), ids(parts));
  parts[2].state = 'ended';
  assert.deepEqual(ids(FC.rentalItems(rows)), ['disk', 'other', 'computer-one']);
});
