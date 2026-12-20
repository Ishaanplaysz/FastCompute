'use strict';
// fc-netd (engine/vm/guest/fc-netd) is Python (it runs inside the rented PCs): its unit tests are tests/fc_netd_test.py.
// This runs them with this PC's Python 3 (skipped when there is none).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function python() {
  const tries = process.platform === 'win32' ? [['python'], ['py', '-3'], ['python3']] : [['python3'], ['python']];
  for (const [exe, ...pre] of tries) {
    const r = spawnSync(exe, [...pre, '-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status === 0 && r.stdout.trim() === 'True') return [exe, pre];
  }
  return null;
}

test('fc-netd: DNS and TCP through the renter\'s proxy (tests/fc_netd_test.py)', { timeout: 300000 }, (t) => {
  const py = python();
  if (!py) {
    t.skip('no Python 3.8 or newer on this PC');
    return;
  }
  const [exe, pre] = py;
  const r = spawnSync(exe, [...pre, path.join(__dirname, 'fc_netd_test.py')], { encoding: 'utf8', windowsHide: true, timeout: 280000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /\nOK\b/);
});
