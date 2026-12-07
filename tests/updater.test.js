'use strict';
// Auto-updater against a local stand-in for GitHub's release URLs (302 redirects included), signed with a
// test key pair made here.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { defaultRoot } = require('../engine/profile');
const { Updater } = require('../engine/updater');

const APP = '0.0.1.4';
const NEXT = '0.0.1.5';
const ARGS = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/UPDATE=1'];
const NOTES = 'Faster renting.\nFixed a crash.';
const CANT_CHECK = "Can't check for updates right now.";
const KEYS = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUBLIC_PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' });
const INSTALLER = crypto.randomBytes(300 * 1024);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Test data lives under %LOCALAPPDATA%\FastCompute\test, never in the OneDrive-synced repo.
const TEST_ROOT = path.join(defaultRoot(), 'test');
let runDir;
let server;
let base;
let site;
let updaters = [];

function resetSite() {
  site = { latest: null, sig: null, files: new Map(), notices: null, downloads: 0 };
}

function publish(version, { installer = INSTALLER, hash = sha256(installer), notes = NOTES, badSig = false } = {}) {
  const tag = `V${version}`;
  const file = `FastCompute-Setup-V${version}.exe`;
  const json = {
    app: 'FastCompute',
    version,
    tag,
    released: new Date().toISOString(),
    minSupported: APP,
    notes,
    windows: { file, size: installer.length, sha256: hash },
    android: { file: `FastCompute-V${version}.apk`, size: 1, sha256: '0'.repeat(64), versionCode: 5 },
  };
  site.latest = Buffer.from(JSON.stringify(json, null, 2));
  const signed = badSig ? Buffer.concat([site.latest, Buffer.from(' ')]) : site.latest;
  site.sig = crypto.sign('sha256', signed, KEYS.privateKey).toString('base64');
  site.files.set(`${tag}/${file}`, installer);
  return { tag, file };
}

const newDir = () => fs.mkdtempSync(path.join(runDir, 'd-'));
const updatesFile = (dataDir, name) => path.join(dataDir, 'updates', name);
const readUpdatesJson = (dataDir, name) => JSON.parse(fs.readFileSync(updatesFile(dataDir, name), 'utf8'));
function writeUpdatesJson(dataDir, name, value) {
  fs.mkdirSync(path.join(dataDir, 'updates'), { recursive: true });
  fs.writeFileSync(updatesFile(dataDir, name), JSON.stringify(value));
}

function make(opts = {}) {
  const logs = [];
  const u = new Updater({
    appVersion: APP,
    baseUrl: base,
    noticesUrl: `${base}/status/notices.json`,
    publicKeyPem: PUBLIC_PEM,
    hubLatest: () => NEXT,
    busyHosting: () => 0,
    launchInstaller: async () => {},
    log: (line) => logs.push(line),
    ...opts,
    dataDir: opts.dataDir || newDir(),
  });
  u.logs = logs;
  updaters.push(u);
  return u;
}

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

test.before(async () => {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  runDir = fs.mkdtempSync(path.join(TEST_ROOT, 'updater-'));
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/octet-stream' });
      res.end(body);
    };
    const redirect = /^\/releases\/latest\/download\/(latest\.json(?:\.sig)?)$/.exec(pathname);
    if (redirect) {
      res.writeHead(302, { location: `/assets/${redirect[1]}` });
      res.end();
      return;
    }
    if (pathname === '/assets/latest.json') return send(site.latest ? 200 : 404, site.latest || 'Not Found');
    if (pathname === '/assets/latest.json.sig') return send(site.sig ? 200 : 404, site.sig || 'Not Found');
    if (pathname === '/status/notices.json') {
      return send(site.notices ? 200 : 404, site.notices ? JSON.stringify(site.notices) : 'Not Found');
    }
    const asset = /^\/releases\/download\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (asset && site.files.has(`${asset[1]}/${asset[2]}`)) {
      site.downloads++;
      return send(200, site.files.get(`${asset[1]}/${asset[2]}`));
    }
    return send(404, 'Not Found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.beforeEach(() => resetSite());

test.afterEach(() => {
  for (const u of updaters) u.stop();
  updaters = [];
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a newer signed release is offered once the hub serves it', async () => {
  publish(NEXT, { notes: 'Faster renting.\r\nFixed a crash.\u0007' });
  const u = make();
  const seen = [];
  u.on('changed', (s) => seen.push(s.state));
  const s = await u.check();
  assert.equal(s.state, 'available');
  assert.equal(s.version, NEXT);
  assert.equal(s.notes, NOTES);
  assert.equal(s.sizeMb, Math.round((INSTALLER.length / 1048576) * 10) / 10);
  assert.equal(s.later, false);
  assert.equal(s.busyHosting, 0);
  assert.deepEqual(seen, ['available']);
});

test('a bad signature is ignored', async () => {
  publish(NEXT, { badSig: true });
  const u = make();
  assert.equal((await u.check()).state, 'none');
  assert.ok(u.logs.some((line) => /signature/.test(line)));
  const loud = await u.check({ quiet: false });
  assert.equal(loud.state, 'error');
  assert.equal(loud.message, CANT_CHECK);
  assert.equal(loud.version, null);

  publish(NEXT);
  const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' });
  assert.equal((await make({ publicKeyPem: otherKey }).check()).state, 'none');
});

test('no newer version, no release yet, or no network', async () => {
  publish(APP);
  const u = make();
  const newest = await u.check({ quiet: false });
  assert.equal(newest.state, 'none');
  assert.equal(newest.message, 'You have the newest version.');

  resetSite();
  assert.equal((await u.check()).state, 'none');
  const missing = await u.check({ quiet: false });
  assert.equal(missing.state, 'none', 'no release published yet: this is the newest version');
  assert.equal(missing.message, 'You have the newest version.');

  const offline = make({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal((await offline.check()).state, 'none');
  assert.equal((await offline.check({ quiet: false })).message, CANT_CHECK);
});

test('apps wait until the hub serves the new version', async () => {
  publish(NEXT);
  for (const hub of [null, APP]) {
    const u = make({ hubLatest: () => hub });
    const s = await u.check();
    assert.equal(s.state, 'none');
    assert.equal(s.version, null);
    assert.ok(u.logs.some((line) => /hub serves/.test(line) && /30 minutes/.test(line)));
  }
});

test('install downloads, verifies and starts the installer', async () => {
  const { file } = publish(NEXT);
  const dataDir = newDir();
  const launched = [];
  const u = make({ dataDir, launchInstaller: async (x) => { launched.push(x); } });
  await u.check();
  const first = u.install();
  assert.equal(u.install(), first);
  const s = await first;
  assert.equal(s.state, 'installing');
  assert.equal(s.message, 'Updating... FastCompute will open again by itself.');

  const installer = updatesFile(dataDir, file);
  assert.ok(path.isAbsolute(installer));
  assert.deepEqual(launched, [{ installer, args: ARGS, version: NEXT }]);
  assert.equal(sha256(fs.readFileSync(installer)), sha256(INSTALLER));
  assert.equal(fs.existsSync(`${installer}.part`), false);
  const pending = readUpdatesJson(dataDir, 'pending.json');
  assert.equal(pending.version, NEXT);
  assert.equal(pending.notes, NOTES);
  assert.equal(pending.from, APP);
  assert.ok(Number.isFinite(Date.parse(pending.at)));
  assert.equal(site.downloads, 1);

  // Without an earlier check install() checks first, and a verified download is reused.
  const again = make({ dataDir, launchInstaller: async (x) => { launched.push(x); } });
  assert.equal((await again.install()).state, 'installing');
  assert.equal(site.downloads, 1);
  assert.equal(launched.length, 2);
});

test('install refuses when there is nothing newer', async () => {
  publish(APP);
  await assert.rejects(make().install(), { message: 'There is no update to install.' });
});

test('a damaged download is deleted and never started', async () => {
  publish(NEXT, { hash: sha256(Buffer.from('something else')) });
  const dataDir = newDir();
  const launched = [];
  const u = make({ dataDir, launchInstaller: async (x) => { launched.push(x); } });
  const s = await u.install();
  assert.equal(s.state, 'error');
  assert.equal(s.message, 'The update download was damaged. Please try again.');
  assert.equal(launched.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'updates')).filter((n) => /\.exe/.test(n)), []);
  assert.equal(fs.existsSync(updatesFile(dataDir, 'pending.json')), false);
});

test('when_free waits until nobody is using the PC', async () => {
  publish(NEXT);
  let busy = 2;
  const launched = [];
  const u = make({ busyHosting: () => busy, pollMs: 20, launchInstaller: async (x) => { launched.push(x); } });
  await u.check();
  const done = u.install({ when: 'when_free' });
  await until(() => u.state().state === 'waiting');
  assert.equal(u.state().message, 'FastCompute will update when nobody is using your PC.');
  assert.equal(u.state().busyHosting, 2);
  assert.equal((await u.check()).state, 'waiting');
  await sleep(100);
  assert.equal(launched.length, 0);
  assert.equal(u.state().state, 'waiting');
  busy = 0;
  assert.equal((await done).state, 'installing');
  assert.equal(launched.length, 1);
});

test('later is remembered for that version only', async () => {
  publish(NEXT);
  const dataDir = newDir();
  const u = make({ dataDir });
  await u.check();
  let changed = 0;
  u.on('changed', () => changed++);
  assert.equal(u.later().later, true);
  assert.equal(changed, 1);
  assert.equal((await make({ dataDir }).check()).later, true);

  publish('0.0.1.6');
  const newer = await make({ dataDir, hubLatest: () => '0.0.1.6' }).check();
  assert.equal(newer.version, '0.0.1.6');
  assert.equal(newer.later, false);
});

test("what's new shows after an update until it is seen", () => {
  const fresh = newDir();
  assert.equal(make({ dataDir: fresh }).whatsNew(), null);
  assert.equal(readUpdatesJson(fresh, 'last-version.json').version, APP);

  const dataDir = newDir();
  writeUpdatesJson(dataDir, 'pending.json', { version: APP, notes: 'New wallet.', from: '0.0.1.3', at: new Date().toISOString() });
  writeUpdatesJson(dataDir, 'last-version.json', { version: '0.0.1.3' });
  const u = make({ dataDir });
  assert.deepEqual(u.whatsNew(), { version: APP, notes: 'New wallet.' });
  let changed = 0;
  u.on('changed', () => changed++);
  u.whatsNewSeen();
  assert.equal(u.whatsNew(), null);
  assert.equal(changed, 1);
  assert.equal(fs.existsSync(updatesFile(dataDir, 'pending.json')), false);
  assert.equal(readUpdatesJson(dataDir, 'last-version.json').version, APP);
  assert.equal(make({ dataDir }).whatsNew(), null);

  const firstUpdate = newDir();
  writeUpdatesJson(firstUpdate, 'pending.json', { version: APP, notes: 'Hello.' });
  assert.deepEqual(make({ dataDir: firstUpdate }).whatsNew(), { version: APP, notes: 'Hello.' });

  const corrupt = newDir();
  fs.mkdirSync(path.join(corrupt, 'updates'));
  fs.writeFileSync(updatesFile(corrupt, 'pending.json'), '{oops');
  fs.writeFileSync(updatesFile(corrupt, 'last-version.json'), 'nope');
  assert.equal(make({ dataDir: corrupt }).whatsNew(), null);
  assert.equal(readUpdatesJson(corrupt, 'last-version.json').version, APP);
});

test('notices are filtered by version and dismissals persist', async () => {
  site.notices = {
    notices: [
      { id: 'slow-login', text: '  Signing in is slow today.  ' },
      { id: 'payouts', level: 'warn', text: 'Payouts are late.', from: '0.0.1.0', to: APP },
      { id: 'old-only', text: 'Only for old versions.', to: '0.0.1.3' },
      { id: 'new-only', text: 'Only for new versions.', from: NEXT },
      { id: 'bad id!', text: 'Bad id.' },
      { id: 'long', level: 'error', text: `a\u0000b\nc${'x'.repeat(400)}` },
      { id: 'empty', text: '   ' },
      { id: 'not-text', text: 42 },
    ],
  };
  const dataDir = newDir();
  const u = make({ dataDir });
  const list = await u.refreshNotices();
  assert.deepEqual(list.map((n) => [n.id, n.level]), [['slow-login', 'info'], ['payouts', 'warn'], ['long', 'info']]);
  assert.equal(list[0].text, 'Signing in is slow today.');
  assert.equal(list[2].text, `ab c${'x'.repeat(296)}`);

  let changed = 0;
  u.on('changed', () => changed++);
  assert.deepEqual(u.dismissNotice('slow-login').map((n) => n.id), ['payouts', 'long']);
  assert.equal(changed, 1);

  const later = make({ dataDir });
  assert.deepEqual((await later.refreshNotices()).map((n) => n.id), ['payouts', 'long']);
  site.notices = null;
  assert.deepEqual((await later.refreshNotices()).map((n) => n.id), ['payouts', 'long']);
});
