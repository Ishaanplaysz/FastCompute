'use strict';
// Opt-in Windows check: node scripts\gpu-handoff-e2e.js (uses existing dev dependencies).
// Three hidden Electron profiles, one in-memory loopback hub. Both operators use the
// same PC's actual WebGPU adapter. Only the notice and heartbeat clocks are advanced.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

process.env.NODE_PATH = process.env.FASTCOMPUTE_DEPS || path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules');
require('node:module').Module._initPaths();

// A small test main process: production renderer, preload, engine, GPU tunnels and
// worker. Do not start the installed app, updater, WebRTC, Tor, VM probes or downloads.
async function desktop() {
  const { app, BrowserWindow, ipcMain, net, protocol, session } = require('electron');
  const { registerSchemes, handleProtocol, setUiPermissions } = require('../app/main/protocol');
  const { METHOD_NAMES } = require('../app/shared/contract');
  const { createGpuRunner } = require('../app/main/gpu-runner');
  const { FC_HANDOFF_PROFILE: name, FC_HANDOFF_HUB: url, FASTCOMPUTE_ROOT: root } = process.env;
  assert.match(name, /^(operator-a|operator-b|renter)$/);
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(path.basename(root), name);
  app.setPath('userData', path.join(root, 'electron'));
  registerSchemes(protocol);

  // As in e2e-failover.js, use test PC identities, not the machine's ID. Only
  // runner.info() can enable a GPU, and it rejects software adapters.
  const machine = require('../engine/machine');
  machine.detectMachine = async () => ({ cpuModel: 'Test CPU', cores: 4, ramGb: 8, diskFreeGb: 50, accel: 'tcg', gpuSupported: false });
  machine.pcCode = async ({ extra }) => require('node:crypto').createHash('sha256').update(extra).digest('hex');
  const { Engine } = require('../engine/engine');
  await app.whenReady();
  handleProtocol(protocol, net);
  const win = new BrowserWindow({
    width: 1160, height: 780, show: false, skipTaskbar: true, focusable: false,
    webPreferences: { preload: path.resolve(__dirname, '..', 'app', 'main', 'preload.js'),
      sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, spellcheck: false },
  });
  setUiPermissions(session.defaultSession, () => win.webContents);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // pinned disables the GPU-process restart/retry path. Use only tiny, distinguishable fractals.
  const runner = name === 'renter' ? null : createGpuRunner({ pinned: true });
  const jobs = [];
  const calls = [];
  const delayed = Promise.withResolvers();
  const engine = new Engine({
    profileName: name,
    config: { root, hub: { mode: 'local', url }, transport: 'tcp', fakeVm: true, updates: false, hotfix: false },
    bridge: {
      gpuInfo: async () => runner ? runner.info() : { supported: false },
      checkGpuPv: async () => ({ setup: name === 'operator-a' ? 'needed' : 'unavailable',
        cards: [], partitionQuery: 'unavailable', hcsRunning: false, hcsQuery: 'unavailable' }),
      async gpuRun(job, unit) {
        const entry = { rentals: [...engine.hostRole.gpu.running.keys()], demo: job.demo };
        jobs.push(entry);
        assert.equal(unit, undefined);
        assert.equal(job.demo, 'fractal');
        assert.ok(jobs.length <= (name === 'operator-a' ? 2 : 1), 'unexpected GPU replay');
        const result = await runner.run({ demo: job.demo, size: name === 'operator-a' ? 128 : 192, view: 0 });
        entry.seconds = result.gpuSeconds;
        // Hold the second real readback at the bridge until A has lost the lease.
        if (name === 'operator-a' && jobs.length === 2) await delayed.promise;
        return result;
      },
    },
    log: (line) => { if (/failed|refused|replace_gpu:|GPU check:|sync:/.test(line)) console.error(name, line); },
  });
  globalThis.handoff = { engine, runner, jobs, calls, delayed };
  const ready = (async () => {
    await engine.start();
    await engine.signInDev(name, { version: require('../engine/legal').load().termsVersion, ageGroup: 'adult' });
    await engine.checkHub();
  })();
  ipcMain.handle('fc:call', async (event, method, params) => {
    assert.ok(event.sender === win.webContents && event.senderFrame.url === 'fc://app/index.html' && METHOD_NAMES.includes(method));
    await ready;
    if (method !== 'gpu.runDemo') return engine.call(method, params);
    const call = { ...params };
    calls.push(call);
    try {
      const result = await engine.call(method, params);
      call.seconds = result.gpuSeconds;
      return result;
    } catch (e) {
      call.error = e.message;
      throw e;
    }
  });
  for (const event of ['state', 'toast']) engine.on(event, (data) => {
    if (!win.isDestroyed()) win.webContents.send('fc:event', event, data);
  });
  await Promise.all([ready, win.loadURL('fc://app/index.html')]);
}

async function until(what, read) {
  const end = Date.now() + 15000;
  do {
    const value = await read();
    if (value) return value;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${what}`);
}

async function launch(root, url, name, apps) {
  const dir = path.join(root, name);
  const data = path.join(dir, 'electron');
  fs.mkdirSync(data, { recursive: true });
  const env = { ...process.env, FASTCOMPUTE_DEPS: process.env.NODE_PATH, FASTCOMPUTE_ROOT: dir,
    FASTCOMPUTE_PREPARE_IMAGES: '0', FC_HANDOFF_PROFILE: name, FC_HANDOFF_HUB: url, LOCALAPPDATA: dir, APPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await require('playwright')._electron.launch({
    executablePath: require('electron'), env, timeout: 30000,
    args: [__filename, `--user-data-dir=${data}`, '--disable-background-networking', '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
  });
  apps.add(app);
  const page = await until(`${name} renderer`, () => app.windows().find((p) => p.url() === 'fc://app/index.html'));
  page.setDefaultTimeout(15000);
  await page.waitForFunction(() => window.FC?.state?.user && document.body.dataset.ready === '1');
  const state = await page.evaluate(() => ({ mock: FC.isMock, mode: FC.state.hub.mode, version: FC.state.hub.version,
    name: FC.state.user.name, uid: FC.state.user.id, app: FC.state.app.version }));
  assert.deepEqual([state.mock, state.mode, state.name], [false, 'local', name]);
  assert.ok(state.version >= 17, 'requires hub v17');
  const info = await app.evaluate(async () => {
    const { engine, runner } = globalThis.handoff;
    return { device: engine.identity.deviceId, host: `Host #${engine.identity.deviceAlias}`, gpu: await runner?.info() };
  });
  if (name !== 'renter') {
    assert.ok(info.gpu.supported, info.gpu.reason);
    await page.waitForFunction((model) => FC.state.machine.gpuName === model, info.gpu.name);
    console.log(`${name}: ${info.host}, WebGPU ${info.gpu.name} (${info.gpu.vendor}, ${info.gpu.architecture})`);
    await page.locator('#tab-rent').click();
    await page.locator('#rent-view-share-pc').click();
  } else console.log(`FastCompute V${state.app}, local hub v${state.version}, ${url}`);
  return { app, page, uid: state.uid, ...info, sync: () => app.evaluate(() => globalThis.handoff.engine.freshSync()),
    jobs: () => app.evaluate(() => globalThis.handoff.jobs) };
}

async function price(page, hourly) {
  const input = page.locator('#share-price-gpu');
  await input.fill(String(hourly));
  await input.blur();
  await page.waitForFunction((rate) => FC.state.sharing.gpu.prices.gpuMinute === rate, hourly / 60);
}

async function share(host, hourly) {
  await price(host.page, hourly);
  const toggle = host.page.locator('#share-gpu-toggle');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.match(await host.page.locator('#host-intro').innerText(), /short jobs/);
  assert.equal(await host.page.evaluate(() => FC.state.sharing.gpu.enabled), false);
  await host.page.locator('#btn-host-agree').click();
  await host.page.waitForFunction(() => FC.state.sharing.gpu.enabled);
  await host.sync();
  const address = await host.app.evaluate(() => globalThis.handoff.engine.publishedAddress());
  assert.deepEqual(Object.keys(address), ['tcp']);
  assert.match(address.tcp, /^127\.0\.0\.1:\d+$/);
}

async function draw(page, width) {
  await page.locator('#gpu-demo-fractal').click();
  await page.locator('#gpu-result:is([data-mode=image],[data-mode=error])').waitFor();
  const image = page.locator('#gpu-result img');
  assert.equal(await image.count(), 1, await page.locator('#gpu-result').innerText());
  await image.evaluate((img) => img.decode());
  assert.deepEqual(await image.evaluate((img) => [img.naturalWidth, img.naturalHeight]), [width, width]);
  console.log(await page.locator('#gpu-cost').innerText());
}

async function exercise(root, hub, apps) {
  const { db } = hub;
  const row = async (sql, ...args) => (await db.query(sql, args)).rows[0];
  const lease = (id) => row('select * from rentals where id = $1', id);
  const a = await launch(root, hub.url, 'operator-a', apps);
  await a.page.locator('#share-gpu-toggle').click();
  await a.page.locator('#btn-host-cancel').click();
  await a.page.locator('#share-gpu-toggle:enabled[aria-checked="false"]').waitFor();
  assert.equal(await a.page.evaluate(() => FC.state.sharing.gpu.enabled), false);
  const b = await launch(root, hub.url, 'operator-b', apps);
  const renter = await launch(root, hub.url, 'renter', apps);
  const { page } = renter;
  const balance = async () => Number((await row('select credits_micro from profiles where id = $1', renter.uid)).credits_micro);
  const calls = () => renter.app.evaluate(() => globalThis.handoff.calls);
  const check = () => renter.app.evaluate(() => globalThis.handoff.engine.renterRole.checkFailovers());
  const card = (id) => page.locator(`#mystuff-rentals .rental[data-key="${id}"]`);
  const toast = async (part, timeout = 15000) => {
    const message = page.locator('#toasts .toast-text').filter({ hasText: part });
    await message.waitFor({ timeout });
    console.log(await message.innerText());
  };
  const before = await balance();
  await share(a, 36);
  await share(b, 18);
  assert.notEqual(a.device, b.device);
  assert.equal(a.gpu.name, b.gpu.name);
  await page.locator('#tab-rent').click();
  await page.locator('#rent-cat-gpu').click();
  const offer = page.locator('#rent-results .offer[data-kind=gpu]').filter({ hasText: a.host });
  await offer.locator('[data-act=rent]').click();
  const replace = page.locator('label[for=rent-gpu-replace]');
  await replace.waitFor();
  if (!await page.locator('#rent-gpu-replace').isChecked()) await replace.click();
  assert.match(await page.locator('#rent-estimate').innerText(), /0\.60 credits per GPU-minute/);
  await page.locator('#rent-confirm').click();
  await page.locator('#mystuff-rentals .rental[data-state=active]').waitFor();
  const first = await page.evaluate(() => FC.state.rentals.find((r) => r.gpuDemo));
  assert.deepEqual([first.host, first.gpuName, first.gpuDemo.price, first.autoReplace], [a.host, a.gpu.name, 0.6, true]);
  await draw(page, 128);
  await a.page.waitForFunction((id) => FC.state.hosting.some((h) => h.id === id), first.id);
  await a.page.locator('#share-gpu-toggle').click();
  await a.page.locator('#stop-notice-10').click();
  const notice = card(first.id).locator('.rental-quit-text');
  await notice.waitFor();
  const text = await notice.innerText();
  assert.ok(text.includes(`${a.host} (${a.gpu.name}) is leaving`) && text.includes('Jobs do not move'), text);
  console.log(text);

  await page.locator('#gpu-demo-fractal').click();
  await until('second A readback', async () => (await a.jobs())[1]?.seconds);
  await db.query("update rentals set quit_notice_at = now() - interval '10 minutes', quit_at = now() where id = $1", [first.id]);
  await a.sync();
  await renter.sync();
  await toast(`${a.host} left (${a.gpu.name})`);
  await card(first.id).getByText(/No charge while searching/).waitFor();
  await check();
  assert.equal((await db.query('select id from rentals')).rows.length, 1, 'no handover while A has a pending job');
  assert.deepEqual(await b.jobs(), []);
  await a.app.evaluate(() => globalThis.handoff.delayed.resolve());
  const failure = await until('interrupted job to stop', async () => (await calls())[1]?.error);
  assert.match(failure, /no longer sharing that graphics card/);
  console.log(`A pending job stopped: ${failure}`);
  // The first search was blocked by the job. Let the renter's own 30 s timer try again.
  await toast(`Replacement GPU active: ${b.gpu.name} on ${b.host} · 0.3 credits per GPU-minute`, 50000);
  await page.locator('#gpu-demo-device').waitFor();
  const next = await page.evaluate(() => FC.state.rentals.find((r) => r.gpuDemo));
  assert.deepEqual([next.host, next.gpuName, next.gpuDemo.price, next.gpuReplaced], [b.host, b.gpu.name, 0.3, true]);
  assert.notEqual(first.gpuDemo.device, next.gpuDemo.device);
  const replacement = await lease(next.id);
  assert.ok(replacement.host_up_at && replacement.gpu_root === first.id);
  assert.ok((await lease(first.id)).ended_at <= replacement.started_at);
  assert.equal(Number(replacement.charged_micro), 0);
  const active = await card(next.id).innerText();
  for (const part of [b.host, b.gpu.name, 'Replacement GPU active', '0.30 credits per GPU-minute']) assert.ok(active.includes(part), active);
  const picker = page.locator('#gpu-demo-device');
  assert.equal(await page.locator('#gpu-result').getAttribute('data-mode'), 'idle', 'no stale result on B');
  assert.equal(await picker.inputValue(), '');
  assert.ok(await page.locator('#gpu-demo-fractal').isDisabled());
  await assert.rejects(page.evaluate((quote) => window.fc.call('gpu.runDemo', { demo: 'fractal', ...quote }), first.gpuDemo),
    /no longer available/);
  assert.deepEqual(await b.jobs(), [], 'no replay or use of stale selection');
  await picker.selectOption(next.gpuDemo.device);
  await draw(page, 192);
  const quotes = (await calls()).map(({ device, price, payWith }) => ({ device, price, payWith }));
  assert.deepEqual(quotes, [first.gpuDemo, first.gpuDemo, first.gpuDemo, next.gpuDemo], 'each request keeps its selected quote');
  await b.app.evaluate(() => globalThis.handoff.engine.hostRole.reportAll());
  const jobsB = await b.jobs();
  assert.deepEqual(jobsB.map((j) => j.rentals), [[next.id]]);

  // B stops heartbeating without releasing its lease. A is back but above the original ceiling.
  const posted = (rate) => until(`A to publish ${rate} microcredits/min`, () =>
    row(`select id from offers where device_id = $1 and kind = 'gpu' and active
         and (prices->>'gpu_min')::int = $2`, a.device, rate));
  await a.page.waitForFunction(() => !FC.state.sharing.gpu.enabled);
  await share(a, 72);
  await posted(1_200_000);
  await b.app.evaluate(() => globalThis.handoff.engine.stop());
  await b.app.close();
  apps.delete(b.app);
  await db.query("update devices set last_seen = now() - interval '91 seconds' where id = $1", [b.device]);
  await renter.sync();
  await toast(`${b.host} left (${b.gpu.name})`);
  await card(next.id).getByText(/No charge while searching/).waitFor();
  await check();
  assert.equal((await lease(next.id)).gpu_match?.max, 600_000, 'search still respects the original price ceiling');
  assert.equal((await db.query('select id from rentals')).rows.length, 2, 'no switch to the higher rate');
  assert.equal(await page.locator('#gpu-demo-fractal').isVisible(), false);
  const stop = card(next.id).getByRole('button', { name: 'Stop search' });
  await stop.click();
  await page.locator('#btn-confirm-no').click();
  assert.ok((await lease(next.id)).gpu_match, 'Cancel must leave the search on');
  await stop.click();
  await page.locator('#btn-confirm-yes').click();
  await until('search cancelled', async () => !(await lease(next.id)).gpu_match);
  await price(a.page, 36);
  await posted(600_000);
  await renter.sync();
  await check();
  await renter.sync();
  await page.waitForFunction(() => FC.state.rentals.every((r) => r.state === 'ended' && !r.gpuDemo));
  assert.equal((await db.query('select id from rentals')).rows.length, 2, 'no new lease after Stop search');
  const jobsA = await a.jobs();
  assert.deepEqual(jobsA.map((j) => j.rentals), [[first.id], [first.id]]);
  let total = 0;
  for (const [host, id, job, rate, reason] of [[a, first.id, jobsA[0], 600000, 'host_left'], [b, next.id, jobsB[0], 300000, 'host_lost']]) {
    const r = await lease(id);
    assert.deepEqual([r.host_device, r.renter, r.state, r.end_reason, r.prices.gpu_min, r.gpu_match],
      [host.device, renter.uid, 'ended', reason, rate, null]);
    assert.equal((await row('select used from offers where id = $1', r.host_offer)).used.slots, 0);
    assert.deepEqual([r.gpu_host_s, r.gpu_billed_s, r.gpu_renter_s].map(Number),
      [job.seconds, job.seconds, Math.round(job.seconds * 1000) / 1000]);
    const cost = Number(r.charged_micro);
    assert.ok(cost > 0);
    assert.equal(cost, (await row('select floor(gpu_billed_s / 60 * (prices->>\'gpu_min\')::numeric)::int cost from rentals where id = $1', id)).cost);
    const earned = host === a ? Math.floor(cost / 2) : cost;
    const ledger = await db.query('select user_id, reason, delta_micro from ledger where rental_id = $1 order by id', [id]);
    assert.deepEqual(ledger.rows.map((l) => [l.user_id, l.reason, Number(l.delta_micro)]),
      [[renter.uid, 'rent', -cost], [host.uid, 'earn', earned]]);
    console.log(`${host.host} ${id}: ${reason}, ${job.seconds}s at ${rate / 1e6}/min; charged ${cost}, earned ${earned} microcredits`);
    total += cost;
  }
  assert.equal(before - await balance(), total);
  console.log(`PASS: ${total} local microcredits, two settled leases, no replay, no higher-priced switch or restart after cancellation.`);
}

async function main() {
  const { startHub } = require('../hub-local/server');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-gpu-handoff-'));
  const apps = new Set();
  let hub;
  try {
    hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
    await exercise(root, hub, apps);
  } finally {
    try {
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      await hub?.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

if (process.versions.electron) {
  desktop().catch((err) => {
    console.error(err);
    require('electron').app.exit(1);
  });
} else {
  main().catch((err) => { console.error(err); process.exitCode = 1; });
}
