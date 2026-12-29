'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { keyboardSmoke } = require('../scripts/build-ubuntu-desktop-image');

const desktop = { mean: 44, bright: 0 };
const launching = '3937 ? Sl ptyxis\n4011 ? S bash\n4012 pts/1 Ss bash';
const ready = `${launching}\n4013 pts/2 Ss+ bash`;
const shortcut = [[0xffe3, true], [0xffe9, true], [116, true], [116, false], [0xffe9, false], [0xffe3, false]];

function screen(brightness) {
  return {
    width: 320, height: 200, keys: [],
    key(sym, down) { this.keys.push([sym, down]); },
    frame() { return Buffer.alloc(this.width * this.height * 4, brightness()); },
  };
}

test('GNOME keyboard waits for a new foreground shell and a drawn window before typing once', async () => {
  let polls = 0, checks = 0;
  const s = screen(() => polls < 45 ? 44 : 25);
  const inspect = async (command) => {
    if (command.startsWith('ps ')) {
      if (polls > 0) assert.deepEqual(s.keys, shortcut);
      polls += 1;
      return { stdout: `3900 pts/0 Ss+ bash\n${polls < 42 ? launching : ready}` };
    }
    assert.equal(polls, 45);
    const chars = s.keys.slice(shortcut.length, -2);
    const text = chars.filter(([, down]) => down).map(([sym]) => String.fromCodePoint(sym)).join('');
    assert.match(text, /^touch \/home\/fc\/\.fc-vnc-typed-[a-f0-9]+$/);
    assert.deepEqual(s.keys.slice(-2), [[0xff0d, true], [0xff0d, false]]);
    const marker = text.slice('touch '.length);
    assert.equal(command, `test -f ${marker} && rm ${marker}`);
    return { code: ++checks === 3 ? 0 : 1 };
  };
  assert.equal((await keyboardSmoke(s, desktop, inspect, async () => {})).ok, true);
  assert.equal(checks, 3);
});

test('a running Ptyxis without a foreground shell never receives the command or passes', async () => {
  const s = screen(() => 25);
  const result = await keyboardSmoke(s, desktop, async () => ({ stdout: launching }), async () => {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /foreground shell/);
  assert.deepEqual(s.keys, shortcut);
});

test('a visible terminal without the keyboard-created marker fails even if diagnostics mention typed', async () => {
  let first = true;
  const result = await keyboardSmoke(screen(() => 25), desktop, async (command) => {
    if (!command.startsWith('ps ')) return { code: 1, stdout: 'typed' };
    const stdout = first ? launching : ready;
    first = false;
    return { stdout };
  }, async () => {});
  assert.equal(result.ok, false);
  assert.match(result.detail, /no marker/);
});
