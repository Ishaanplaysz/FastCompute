'use strict';
// Help (support/help.txt), the "Report a problem" / "Report" checks, log collection with private things taken out,
// the support e-mail link and the open-source licenses list.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { defaultRoot } = require('../engine/profile');
const S = require('../engine/support');
const { listLicenses } = require('../engine/licenses');

// Test data lives under %LOCALAPPDATA%\FastCompute\test, never in the OneDrive-synced repo.
const ROOT = path.join(defaultRoot(), 'test', `support-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test('help.txt: the bundled questions and multi-line answers are readable', () => {
  const help = S.loadHelp();
  assert.equal(help.version, 19);
  assert.equal(help.faq.length, 57);
  assert.equal(new Set(help.faq.map(({ q }) => q)).size, help.faq.length);
  assert.match(help.faq.find(({ q }) => q === 'How do I find the same host again?')?.a, /heart.*Favorites.*on this PC for your account.*price.*system/);
  const timer = help.faq.find(({ q }) => q === 'How can I stop a computer later?')?.a;
  assert.match(timer, /Stop timer.*local date.*remove the timer.*\n.*app is closed.*paid storage keeps renewing/);
  assert.match(timer, /host is online.*full 30-day share.*no refund/);
  assert.match(help.faq.find(({ q }) => q === 'How much does storage cost?')?.a, /every 30 days.*all copies due soon.*stop each copy/);
  assert.match(help.faq.find(({ q }) => q === 'Which system should I pick?')?.a, /Server needs 1 GB.*light desktop needs 2 GB.*full Ubuntu Desktop needs at least 4 GB/);
  assert.match(help.faq.find(({ q }) => q === 'Can the host see my IP address?')?.a, /off by default.*\nTor can also run as a backup/);
  assert.match(help.faq.find(({ q }) => q === 'How do I stop spending at a limit?')?.a, /Wallet limit.*storage purchases and renewals.*\n.*computer limit.*not storage/);
  assert.match(help.faq.find(({ q }) => q === 'What if my desktop disconnects?')?.a, /press Reconnect/);
  assert.match(help.faq.find(({ q }) => q === 'How do I copy text between this PC and Ubuntu?')?.a,
    /Send to Ubuntu.*Ctrl\+Shift\+V.*\n.*Copy to this PC.*preview clears/);
  const transfer = help.faq.find(({ q }) => q === 'How do I copy a file between this PC and Ubuntu?')?.a;
  assert.match(transfer, /Send to Ubuntu.*parts of up to 50 GB.*one file.*Home > data.*\n.*Refresh.*Save as/);
  assert.match(transfer, /Cancel transfer.*never replaced.*\n.*stopping the rental deletes/);
  assert.match(help.faq.find(({ q }) => q === 'Why does my desktop feel slow?')?.a,
    /Ping.*rented PC and back.*\n.*picture takes extra time.*Fast view.*privacy/);
  assert.match(help.faq.find(({ q }) => q === 'How do I know if my mini-PC switched to its backup?')?.a, /Backup history/);
  assert.equal(help.faq[0].q, 'What is FastCompute?');
  assert.match(help.faq[0].a, /^FastCompute lets people share/);
  for (const { q, a } of help.faq) {
    assert.ok(q.endsWith('?'), q);
    assert.ok(a.length > 10, q);
    assert.doesNotMatch(a, /^A:|\nQ:/);
  }
  assert.match(help.faq.at(-1).a, /Support\.FastCompute@gmail\.com/);
});

test('docs/terms.html: the website shows the same Terms as the app, word for word', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const words = (text) => text.replace(/\s+/g, ' ').trim();
  const page = /<div id="terms-text">([\s\S]*?)<\/div>/.exec(read('docs/terms.html'))[1]
    .replace(/<\/?(?:strong|a|code)\b[^>]*>/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.equal(words(page), words(read('legal/terms.txt').replace(/^ {2}- /gm, '')));
  for (const name of ['index', 'privacy', 'delete-account']) {
    const html = read(`docs/${name}.html`);
    assert.match(html, /href="terms\.html"/, name);
    assert.doesNotMatch(html, /legal\/terms\.txt/, name);
  }
});

test('help: multi-line answers, CRLF, cache per path and a clear error when missing', () => {
  const dir = path.join(ROOT, 'help');
  write(path.join(dir, 'support', 'help.txt'), [
    'Test Help', 'Version 7', '',
    'Q: One?', 'A: Line one.', 'Line two.', '', 'Not part of any answer.', '',
    'Q: Two?', 'A: Only this.', 'Q: Three?', 'A: Ends at the next Q.', '',
  ].join('\r\n'));
  const help = S.loadHelp(dir);
  assert.equal(help.title, 'Test Help');
  assert.equal(help.version, 7);
  assert.deepEqual(help.faq, [
    { q: 'One?', a: 'Line one.\nLine two.' },
    { q: 'Two?', a: 'Only this.' },
    { q: 'Three?', a: 'Ends at the next Q.' },
  ]);
  help.faq[0].a = 'changed by the caller';
  assert.equal(S.loadHelp(dir).faq[0].a, 'Line one.\nLine two.');
  assert.throws(() => S.loadHelp(path.join(ROOT, 'nowhere')), /help file is missing/);
});

test('checkProblem', () => {
  assert.deepEqual(S.checkProblem({ text: '  It broke. ', includeLogs: 1 }), { text: 'It broke.', includeLogs: true });
  assert.deepEqual(S.checkProblem({ text: 'abc' }), { text: 'abc', includeLogs: false });
  for (const text of [undefined, '', '  a  ', 'ab', 42]) {
    assert.throws(() => S.checkProblem({ text }), { message: 'Please write a few words about what went wrong.' });
  }
  assert.equal(S.checkProblem({ text: 'x'.repeat(4000) }).text.length, 4000);
  assert.throws(() => S.checkProblem({ text: 'x'.repeat(4001) }),
    { message: 'That is too long. Please keep it under 4000 letters.' });
});

test('checkReport', () => {
  const id = '123E4567-E89B-12D3-A456-426614174000';
  assert.deepEqual(S.checkReport({ rentalId: id, reason: 'mining' }),
    { rentalId: id.toLowerCase(), reason: 'mining', text: '' });
  assert.deepEqual(S.checkReport({ rentalId: id, reason: ' Rude ', text: ' Said bad words. ' }),
    { rentalId: id.toLowerCase(), reason: 'rude', text: 'Said bad words.' });
  assert.deepEqual(S.REPORT_REASONS, ['illegal', 'deepfake', 'mining', 'rude', 'other']);
  for (const rentalId of [undefined, '', '42', `${id}0`, 'zzzzzzzz-e89b-12d3-a456-426614174000']) {
    assert.throws(() => S.checkReport({ rentalId, reason: 'other' }), { message: 'Pick the rental to report.' });
  }
  for (const reason of [undefined, '', 'spam']) {
    assert.throws(() => S.checkReport({ rentalId: id, reason }), { message: 'Pick what happened.' });
  }
  assert.throws(() => S.checkReport({ rentalId: id, reason: 'other', text: 'x'.repeat(4001) }),
    { message: 'That is too long. Please keep it under 4000 letters.' });
});

test('collectLogs: takes out private things and keeps the rest', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const hex = '0123456789abcdef0123456789abcdef01234567';
  const onion = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion';
  const b64 = 'Qk3xZ9vT2LmP8sR4wY6nB1cD5fG7hJ0kAeUo+/Iz';
  const file = write(path.join(ROOT, 'logs', 'engine.log'), [
    `12:34:56 signed in with ${jwt}`,
    'Authorization: Bearer abc123secretvalue',
    '{"refresh_token":"r3fr3sh-value","access_token": "acc", "ok":true, "token":null}',
    'url https://x.example/cb?code=1&token=tok123&apikey=k3y&next=1 password=hunter2',
    `hash ${hex} key ${b64}`,
    `tor ${onion}:443 ok`,
    'dns 8.8.8.8 and 192.168.1.20:53 local 127.0.0.1 any 0.0.0.0 version 0.0.1.4',
    'peer [2001:db8:85a3::8a2e:370:7334]:443 full 2001:0db8:0000:0000:0000:ff00:0042:8329 loopback ::1',
    'mail alice.smith+fc@example.co.uk',
    String.raw`path C:\Users\alice\AppData\Local\FastCompute\engine.log and c:/users/Alice Smith/Downloads`,
    String.raw`json "C:\\Users\\alice\\AppData"`,
    'rental 123e4567-e89b-12d3-a456-426614174000 at 2026-12-06T21:06:25.882+05:30 took 12:34:56',
  ].join('\r\n'));
  const out = S.collectLogs([path.join(ROOT, 'logs', 'missing.log'), file]);
  const lines = out.split('\n');
  assert.equal(lines[0], '== engine.log');
  assert.doesNotMatch(out, /missing\.log/);
  assert.equal(lines[1], '12:34:56 signed in with [token]');
  assert.equal(lines[2], 'Authorization: Bearer [token]');
  assert.equal(lines[3], '{"refresh_token":"[hidden]","access_token": "[hidden]", "ok":true, "token":null}');
  assert.equal(lines[4], 'url https://x.example/cb?code=1&token=[hidden]&apikey=[hidden]&next=1 password=[hidden]');
  assert.equal(lines[5], 'hash [hidden] key [hidden]');
  assert.equal(lines[6], 'tor [onion]:443 ok');
  assert.equal(lines[7], 'dns [ip] and [ip]:53 local 127.0.0.1 any 0.0.0.0 version 0.0.1.4');
  assert.equal(lines[8], 'peer [[ip]]:443 full [ip] loopback ::1');
  assert.equal(lines[9], 'mail [email]');
  assert.equal(lines[10], String.raw`path C:\Users\[user]\AppData\Local\FastCompute\engine.log and c:/users/[user]/Downloads`);
  assert.equal(lines[11], String.raw`json "C:\\Users\\[user]\\AppData"`);
  assert.equal(lines[12], 'rental 123e4567-e89b-12d3-a456-426614174000 at 2026-12-06T21:06:25.882+05:30 took 12:34:56');
  for (const secret of [jwt, 'abc123secretvalue', 'r3fr3sh', 'tok123', 'hunter2', hex, b64, '8.8.8.8', '2001:', 'alice']) {
    assert.ok(!out.includes(secret), secret);
  }
});

test('collectLogs: last maxLines lines, at most maxBytes, tail of big files', () => {
  const file = write(path.join(ROOT, 'logs', 'many.log'), `${Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n')}\n`);
  const five = S.collectLogs([file], { maxLines: 5 }).split('\n');
  assert.deepEqual(five, ['== many.log', 'line 995', 'line 996', 'line 997', 'line 998', 'line 999']);
  assert.equal(S.collectLogs([file]).split('\n').length, 301);

  const small = S.collectLogs([file], { maxBytes: 200 });
  assert.ok(Buffer.byteLength(small) <= 200, String(Buffer.byteLength(small)));
  assert.match(small, /^line \d+\n/);
  assert.ok(small.endsWith('line 999'));

  const big = write(path.join(ROOT, 'logs', 'big.log'), `${Array.from({ length: 30000 }, (_, i) => `entry ${i} ${'.'.repeat(30)}`).join('\r\n')}\r\n`);
  assert.ok(fs.statSync(big).size > 512 * 1024);
  const tail = S.collectLogs([big, file], { maxLines: 3 });
  assert.equal(tail, [
    '== big.log', `entry 29997 ${'.'.repeat(30)}`, `entry 29998 ${'.'.repeat(30)}`, `entry 29999 ${'.'.repeat(30)}`,
    '', '== many.log', 'line 997', 'line 998', 'line 999',
  ].join('\n'));
  assert.equal(S.collectLogs([path.join(ROOT, 'nope.log')]), '');
});

test('mailtoUrl', () => {
  assert.equal(S.SUPPORT_EMAIL, 'Support.FastCompute@gmail.com');
  assert.equal(S.mailtoUrl({ ticket: 'FC-1234', version: '0.0.1.4' }),
    'mailto:Support.FastCompute@gmail.com?subject=FastCompute%20help%20FC-1234%20(V0.0.1.4)');
  assert.equal(S.mailtoUrl({ version: '1.2' }), 'mailto:Support.FastCompute@gmail.com?subject=FastCompute%20help%20(V1.2)');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(S.mailtoUrl({}).endsWith(encodeURIComponent(`(V${pkg.version})`)));
});

test('listLicenses: FastCompute parts first, then the npm packages A-Z', () => {
  const list = listLicenses();
  assert.deepEqual(list.slice(0, 8).map((x) => x.name),
    ['Electron', 'Chromium', 'Node.js', 'QEMU', 'SeaBIOS', 'Tor', 'Alpine Linux', 'Ubuntu']);
  for (const x of list) {
    assert.deepEqual(Object.keys(x).sort(), ['license', 'name', 'note', 'text', 'url', 'version']);
  }
  const byName = Object.fromEntries(list.slice(0, 8).map((x) => [x.name, x]));
  assert.equal(byName.Electron.license, 'MIT');
  assert.match(byName.Electron.text, /MIT|Permission is hereby granted/);
  assert.ok(byName.Electron.version, 'Electron version');
  assert.doesNotMatch(byName.Chromium.text, /<html/i);
  assert.match(byName.Chromium.note, /LICENSES\.chromium\.html/);
  assert.equal(byName['Node.js'].version, process.versions.node);

  const vendor = process.env.FASTCOMPUTE_VENDOR || path.join(defaultRoot(), 'vendor');
  if (fs.existsSync(path.join(vendor, 'qemu', 'COPYING'))) {
    assert.match(byName.QEMU.text, /GNU GENERAL PUBLIC LICENSE/);
    assert.match(byName.QEMU.text, /GNU LESSER GENERAL PUBLIC LICENSE/);
    assert.ok(byName.QEMU.version);
    assert.match(byName.QEMU.note, /^Source code: https:\/\/download\.qemu\.org\/qemu-[\w.-]+\.tar\.xz \./);
  }
  if (fs.existsSync(path.join(vendor, 'qemu', 'share', 'bios-256k.bin'))) {
    assert.match(byName.SeaBIOS.version, /^\d+\.\d+(\.\d+)?$/);
  }

  const npm = list.slice(8);
  assert.ok(npm.length >= 10, `only ${npm.length} npm packages`);
  for (const p of npm) {
    assert.ok(p.name && p.version && p.license, JSON.stringify({ name: p.name, license: p.license }));
    assert.ok(p.text.length <= 64 * 1024 + 4, p.name);
  }
  const names = npm.map((p) => p.name);
  for (const dep of ['ws', 'ssh2', '@supabase/supabase-js', '@xterm/xterm']) assert.ok(names.includes(dep), dep);
  const key = (n) => n.replace(/^@/, '').toLowerCase();
  assert.deepEqual(names, [...names].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)));
  assert.ok(npm.filter((p) => p.text).length >= 10);
  assert.deepEqual(listLicenses(), list);
});

test('listLicenses: never throws when nothing is installed', () => {
  const empty = path.join(ROOT, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  const list = listLicenses({ appRoot: empty, nodeModulesDirs: [], vendorDir: empty, electronDir: '' });
  assert.deepEqual(list.map((x) => x.name), ['Electron', 'Chromium', 'Node.js', 'QEMU', 'SeaBIOS', 'Tor', 'Alpine Linux', 'Ubuntu']);
  assert.equal(list[0].text, '');
  assert.equal(list[3].text, '');
});
