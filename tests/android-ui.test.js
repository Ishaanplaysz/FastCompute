'use strict';
// scripts/android-ui.js: reading uiautomator's screen dump (the phone app's e2e tests).
const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('../scripts/android-ui');

test('a text with double quotes is read even when the dump writes it in single quotes', () => {
  // Newer Android writes such a value as text='...'; the old reader only knew text="..." and saw an empty text.
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
    <node index="0" text='What does "Keep my files" do?' resource-id="" class="android.widget.TextView" bounds="[84,1567][922,1623]" />
    <node index="1" text="Why can&apos;t I watch &quot;more&quot; ads?" resource-id="com.fastcompute.app:id/help_question" bounds="[42,1525][1038,1665]" />
  </hierarchy>`;
  const [a, b] = parse(xml);
  assert.equal(a.text, 'What does "Keep my files" do?');
  assert.equal(a.class, 'android.widget.TextView');
  assert.deepEqual([a.x1, a.y1, a.x2, a.y2], [84, 1567, 922, 1623]);
  assert.equal(b.text, 'Why can\'t I watch "more" ads?');
  assert.equal(b.id, 'help_question');
});
