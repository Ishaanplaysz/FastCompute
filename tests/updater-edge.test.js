'use strict';
// More auto-updater cases (engine/updater.js) against a local stand-in for GitHub's release URLs: signed but unsafe
// latest.json files, downloads of the wrong size, failures while downloading or starting the installer, "Update now"
// during a when_free wait, stopping, the hub catching up, progress, and the known-problems notices.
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
const CANT_CHECK = "Can't check for updates right now.";
const KEYS = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUBLIC_PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' });
const INSTALLER = crypto.randomBytes(200 * 1024);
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
  site = { latest: null, sig: null, latestStatus: null, files: new Map(), notices: null, downloads: 0 };
}

// Publishes a latest.json made from `json` exactly as given (signed with the test key unless badSig).
function publishRaw(json, { bom = false, badSig = false } = {}) {
  const text = Buffer.from(JSON.stringify(json, null, 2));
  site.latest = bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text]) : text;
  const signed = badSig ? Buffer.concat([site.latest, Buffer.from(' ')]) : site.latest;
  site.sig = crypto.sign('sha256', signed, KEYS.privateKey).toString('base64');
}

function release(version = NEXT, { installer = INSTALLER, size = installer.length, hash = sha256(installer) } = {}) {
  const tag = `V${version}`;
  const file = `FastCompute-Setup-V${version}.exe`;
  return { app: 'FastCompute', version, tag, minSupported: APP, notes: 'New things.', windows: { file, size, sha256: hash } };
}

function publish(version = NEXT, opts = {}) {
  const json = release(version, opts);
  publishRaw(json, opts);
  site.files.set(`${json.tag}/${json.windows.file}`, { body: opts.installer || INSTALLER, status: opts.status, chunkMs: opts.chunkMs });
  return json;
}

const newDir = () => fs.mkdtempSync(path.join(runDir, 'd-'));
const updatesDir = (dataDir) => path.join(dataDir, 'updates');
const listUpdates = (dataDir) => (fs.existsSync(updatesDir(dataDir)) ? fs.readdirSync(updatesDir(dataDir)).sort() : []);

function make(opts = {}) {
  const logs = [];
  const launched = [];
  const u = new Updater({
    appVersion: APP,
    baseUrl: base,
    noticesUrl: `${base}/status/notices.json`,
    publicKeyPem: PUBLIC_PEM,
    hubLatest: () => NEXT,
    busyHosting: () => 0,
    launchInstaller: async (x) => {
      launched.push(x);
    },
    log: (line) => logs.push(line),
    ...opts,
    dataDir: opts.dataDir || newDir(),
  });
  Object.assign(u, { logs, launched, dataDir: opts.dataDir || path.dirname(u.dir) });
  updaters.push(u);
  return u;
}

async function until(fn, ms = 5000, what = 'a change') {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

test.before(async () => {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  runDir = fs.mkdtempSync(path.join(TEST_ROOT, 'updater-edge-'));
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
    if (pathname === '/assets/latest.json') return send(site.latestStatus || (site.latest ? 200 : 404), site.latest || 'Not Found');
    if (pathname === '/assets/latest.json.sig') return send(site.latestStatus || (site.sig ? 200 : 404), site.sig || 'Not Found');
    if (pathname === '/status/notices.json') {
      if (site.notices === null) return send(404, 'Not Found');
      return send(200, typeof site.notices === 'string' ? site.notices : JSON.stringify(site.notices));
    }
    const asset = /^\/releases\/download\/([^/]+)\/([^/]+)$/.exec(pathname);
    const file = asset && site.files.get(`${asset[1]}/${asset[2]}`);
    if (!file) return send(404, 'Not Found');
    site.downloads++;
    if (file.status) return send(file.status, 'Server Error');
    if (!file.chunkMs) return send(200, file.body);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.body.length });
    let at = 0;
    const tick = () => {
      if (res.destroyed) return;
      res.write(file.body.subarray(at, at + 32 * 1024));
      at += 32 * 1024;
      if (at >= file.body.length) res.end();
      else setTimeout(tick, file.chunkMs);
    };
    tick();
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

test('a correctly signed latest.json that is malformed or points outside the updates folder is never used', async () => {
  const good = release();
  const win = (patch) => ({ ...good, windows: { ...good.windows, ...patch } });
  const variants = {
    'climbs out of the folder': win({ file: '../FastCompute-Setup-V0.0.1.5.exe' }),
    'climbs out with backslashes': win({ file: '..\\..\\Startup\\FastCompute.exe' }),
    'an absolute path': win({ file: 'C:\\Windows\\System32\\evil.exe' }),
    'not an .exe': win({ file: 'FastCompute-Setup.msi' }),
    'a space in the name': win({ file: 'Fast Compute.exe' }),
    'size 0': win({ size: 0 }),
    'a negative size': win({ size: -5 }),
    'a fractional size': win({ size: 1.5 }),
    'a size as text': win({ size: '204800' }),
    'a size over 2 GB': win({ size: 2 ** 31 }),
    'a short hash': win({ sha256: 'abc' }),
    'a hash that is not hex': win({ sha256: 'z'.repeat(64) }),
    'no Windows part': { ...good, windows: undefined },
    'a version that is a word': { ...good, version: 'latest' },
    'a pre-release version': { ...good, version: '0.0.1.5-beta' },
    'a version with 5 parts': { ...good, version: '0.0.1.5.1' },
    'a tag that climbs out': { ...good, tag: '..' },
    'a tag with a slash': { ...good, tag: 'V0.0.1.5/../../x' },
    'an empty tag': { ...good, tag: '' },
    'a list instead of an object': [good],
  };
  for (const [what, json] of Object.entries(variants)) {
    publishRaw(json);
    const u = make();
    assert.equal((await u.check()).state, 'none', what);
    const loud = await u.check({ quiet: false });
    assert.equal(loud.state, 'error', what);
    assert.equal(loud.message, CANT_CHECK, what);
    assert.ok(u.logs.some((l) => /not valid/.test(l)), what);
    await assert.rejects(u.install(), { message: 'There is no update to install.' }, what);
    assert.equal(u.launched.length, 0, what);
  }
  assert.equal(site.downloads, 0, 'nothing was downloaded');
  assert.ok(!fs.existsSync(path.join(runDir, 'FastCompute-Setup-V0.0.1.5.exe')));
});

test('a download bigger or smaller than latest.json says is damaged, deleted and never started', async () => {
  for (const size of [INSTALLER.length - 1, INSTALLER.length + 1]) {
    publish(NEXT, { size });
    const u = make();
    const s = await u.install();
    assert.equal(s.state, 'error', String(size));
    assert.equal(s.message, 'The update download was damaged. Please try again.');
    assert.equal(u.launched.length, 0);
    assert.deepEqual(listUpdates(u.dataDir).filter((n) => /\.exe|pending/.test(n)), [], 'no installer, part file or pending.json left');
  }
});

test('a failed download says so, leaves nothing behind, and can be tried again', async () => {
  const json = publish(NEXT, { status: 500 });
  const u = make();
  const s = await u.install();
  assert.equal(s.state, 'error');
  assert.equal(s.message, "The update couldn't be downloaded. Please try again.");
  assert.equal(s.version, NEXT, 'the update is still known');
  assert.deepEqual(listUpdates(u.dataDir).filter((n) => /\.exe|pending/.test(n)), []);

  site.files.get(`${json.tag}/${json.windows.file}`).status = null;
  assert.equal((await u.install()).state, 'installing');
  assert.equal(u.launched.length, 1);
});

test("an installer that can't be started leaves no \"What's new\" behind", async () => {
  publish(NEXT);
  const dataDir = newDir();
  const u = make({ dataDir, launchInstaller: async () => { throw new Error('Access is denied.'); } });
  const s = await u.install();
  assert.equal(s.state, 'error');
  assert.equal(s.message, "The update couldn't be started. Please try again.");
  assert.ok(!listUpdates(dataDir).includes('pending.json'), 'pending.json is only kept for an installer that started');
  assert.ok(u.logs.some((l) => /while trying to launch: Access is denied/.test(l)));
  assert.equal(make({ dataDir, appVersion: NEXT }).whatsNew(), null, 'the next start does not claim an update happened');
});

test('"Update now" ends a when_free wait at once', async () => {
  publish(NEXT);
  const u = make({ busyHosting: () => 1, pollMs: 60 * 1000 });
  await u.check();
  const waiting = u.install({ when: 'when_free' });
  await until(() => u.state().state === 'waiting', 5000, 'waiting');
  assert.equal(u.state().busyHosting, 1);
  const now = u.install({ when: 'now' });
  assert.equal(now, waiting, 'one install, not two');
  assert.equal((await now).state, 'installing');
  assert.equal(u.launched.length, 1);
});

test('stopping the updater while it waits for a free PC starts nothing and keeps the update on offer', async () => {
  publish(NEXT);
  const u = make({ busyHosting: () => 2, pollMs: 60 * 1000 });
  const waiting = u.install({ when: 'when_free' });
  await until(() => u.state().state === 'waiting', 5000, 'waiting');
  u.stop();
  const s = await waiting;
  assert.equal(s.state, 'available');
  assert.equal(s.version, NEXT);
  assert.equal(u.launched.length, 0);
  assert.ok(!listUpdates(u.dataDir).includes('pending.json'));
});

test('the update shows up by itself once the hub serves that version', async () => {
  publish(NEXT);
  let hub = APP;
  const u = make({ hubLatest: () => hub, hubRetryMs: 40 });
  assert.equal((await u.check()).state, 'none');
  await sleep(150);
  assert.equal(u.state().state, 'none', 'still waiting for the hub');
  hub = `V${NEXT}`;
  await until(() => u.state().state === 'available', 5000, 'the update after the hub caught up');
  assert.equal(u.state().version, NEXT);
});

test('a quiet check that fails keeps the verified update; a release that is gone clears it', async () => {
  publish(NEXT);
  const u = make();
  assert.equal((await u.check()).state, 'available');
  site.latestStatus = 503;
  const quiet = await u.check();
  assert.equal(quiet.state, 'available', 'a hiccup at GitHub does not take the update away');
  assert.equal(quiet.version, NEXT);
  assert.equal((await u.check({ quiet: false })).state, 'error');
  site.latestStatus = null;
  site.latest = null;
  site.sig = null;
  const gone = await u.check();
  assert.equal(gone.state, 'none');
  assert.equal(gone.version, null);
});

test('a byte-order mark, a "V" in the hub version and an upper-case hash are all fine', async () => {
  const json = release(NEXT, { hash: sha256(INSTALLER).toUpperCase() });
  publishRaw(json, { bom: true });
  site.files.set(`${json.tag}/${json.windows.file}`, { body: INSTALLER });
  const u = make({ hubLatest: () => ` V${NEXT} ` });
  assert.equal((await u.check()).state, 'available');
  assert.equal((await u.install()).state, 'installing');
  assert.equal(sha256(fs.readFileSync(u.launched[0].installer)), sha256(INSTALLER));
});

test('a latest.json over 1 MB is refused', async () => {
  publishRaw({ ...release(), padding: 'x'.repeat(1100 * 1024) });
  const u = make();
  assert.equal((await u.check()).state, 'none');
  assert.ok(u.logs.some((l) => /too large/.test(l)));
});

test('installers from earlier updates are deleted before a new download; other files stay', async () => {
  publish(NEXT);
  const dataDir = newDir();
  fs.mkdirSync(updatesDir(dataDir));
  for (const name of ['FastCompute-Setup-V0.0.1.3.exe', 'FastCompute-Setup-V0.0.1.5.exe.part', 'OLD.EXE', 'notes.txt']) {
    fs.writeFileSync(path.join(updatesDir(dataDir), name), 'old');
  }
  const u = make({ dataDir });
  assert.equal((await u.install()).state, 'installing');
  assert.deepEqual(listUpdates(dataDir), ['FastCompute-Setup-V0.0.1.5.exe', 'last-version.json', 'notes.txt', 'pending.json']);
});

test('download progress is reported while it downloads, then it installs', async () => {
  const big = crypto.randomBytes(1024 * 1024);
  publish(NEXT, { installer: big, chunkMs: 15 });
  const u = make();
  const seen = [];
  u.on('changed', (s) => seen.push([s.state, s.progress]));
  assert.equal((await u.install()).state, 'installing');
  const during = seen.filter(([state, p]) => state === 'downloading' && p > 0 && p < 100).map(([, p]) => p);
  assert.ok(during.length >= 1, `progress while downloading: ${JSON.stringify(seen)}`);
  assert.deepEqual(during, [...during].sort((a, b) => a - b), 'progress only goes up');
  assert.deepEqual(seen.at(-1), ['installing', 100]);
  assert.ok(seen.some(([state]) => state === 'ready'), 'ready before installing');
});

test('notices: at most 20, each id once, broken version ranges hidden; a broken file keeps the old list', async () => {
  site.notices = {
    notices: [
      { id: 'dup', text: 'First.' },
      { id: 'dup', text: 'Second.' },
      { id: 'bad-from', text: 'x', from: 'soon' },
      { id: 'bad-to', text: 'x', to: '0.0.1.x' },
      { id: 'loud', level: 'error', text: 'Not a real level.' },
      null,
      'text',
      ...Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, text: `Notice ${i}.` })),
    ],
  };
  const u = make();
  const list = await u.refreshNotices();
  assert.equal(list.length, 20);
  assert.deepEqual(list.slice(0, 3).map((n) => [n.id, n.level, n.text]), [['dup', 'info', 'First.'], ['loud', 'info', 'Not a real level.'], ['n0', 'info', 'Notice 0.']]);

  site.notices = '{"notices": [ oops';
  assert.equal((await u.refreshNotices()).length, 20, 'a broken file keeps what was there');
  site.notices = { notices: [] };
  assert.deepEqual(await u.refreshNotices(), [], 'notices that were taken down go away');

  let changed = 0;
  u.on('changed', () => changed++);
  assert.deepEqual(u.dismissNotice('not an id!'), []);
  assert.deepEqual(u.dismissNotice(42), []);
  assert.equal(changed, 0);
  assert.ok(!listUpdates(u.dataDir).includes('dismissed-notices.json'));
});

test('the updater needs a readable app version and a data folder', () => {
  for (const appVersion of [undefined, '', 'latest', '1.2.3.4.5']) {
    assert.throws(() => new Updater({ appVersion, dataDir: newDir() }), /appVersion is missing or unreadable/, String(appVersion));
  }
  assert.throws(() => new Updater({ appVersion: APP }), /dataDir is required/);
  assert.equal(new Updater({ appVersion: 'V0.0.1.4', dataDir: newDir() }).appVersion, APP);
});
