'use strict';
// node scripts\dev.mjs node scripts\os-storage-smoke.js [--out <screenshots>]
// Real Electron and engine, offline. Only the OS dialog's answer is supplied by Playwright.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { _electron: electron } = require('playwright');
const { values } = parseArgs({ options: { out: { type: 'string' } } });

async function run(root) {
  const data = path.join(root, 'FastCompute');
  const profile = path.join(data, 'profiles', 'default');
  const disks = path.join(root, 'Local disks');
  const chosen = path.join(disks, 'FastCompute OS');
  const record = path.join(profile, 'os-storage.json');
  const env = { ...process.env, LOCALAPPDATA: root, APPDATA: root, FASTCOMPUTE_PREPARE_IMAGES: '0' };
  for (const name of ['ROOT', 'HUB', 'VENDOR', 'IMAGES', 'DOWNLOADS', 'OS_STORAGE']) delete env[`FASTCOMPUTE_${name}`];
  const legacy = path.join(data, 'profiles', 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'settings.json'), '{}');
  fs.mkdirSync(disks);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    hub: { mode: 'local', autoStart: false, url: 'ws://127.0.0.1:1' },
    transport: 'tcp', loopbackOnly: true, updates: false, hotfix: false,
  }));
  if (values.out) fs.mkdirSync(values.out, { recursive: true });
  const shot = (page, name) => values.out && page.screenshot({ path: path.join(values.out, `${name}.png`) });

  async function launch(check, ...args) {
    const app = await electron.launch({ executablePath: require('electron'), args: [path.resolve(__dirname, '..'), ...args], env });
    const proc = app.process();
    try {
      const page = await app.firstWindow();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await check(page, app);
      assert.deepEqual(errors, []);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) await app.close();
    }
  }

  const waitForPicker = (page) => page.locator('#storage-browse:enabled').waitFor();
  async function checkApp(page, expected, profileDir = profile) {
    await page.waitForURL('fc://app/index.html');
    await page.locator('body[data-ready="1"]').waitFor();
    const state = await page.evaluate(() => window.fc.call('app.getState'));
    assert.equal(state.settings.osStorageFolder, expected);
    assert.equal(state.sharing.minipc.enabled, false);
    assert.equal(state.sharing.storage.enabled, false);
    assert.equal(state.sharing.storage.folder, path.join(profileDir, 'shared-storage'));
    assert.equal(state.hub.connected, false);
    assert.equal(state.user, null);
  }

  await launch(async (page, app) => {
    await waitForPicker(page);
    const win = await app.browserWindow(page);
    // Playwright can see a loaded page before Electron's first paint (ready-to-show).
    await win.evaluate((w) => {
      if (w.isVisible()) return;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Hidden start did not show setup')), 5000);
        w.once('show', () => { clearTimeout(timer); resolve(); });
      });
    });
    await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
    const before = await page.locator('#storage-folder').textContent();
    await page.locator('#storage-browse').click();
    await waitForPicker(page);
    assert.equal(await page.locator('#storage-folder').textContent(), before);
    await assert.rejects(page.evaluate(() => window.fc.call('app.getState')), /not allowed/);
    const exit = once(app.process(), 'exit', { signal: AbortSignal.timeout(20000) });
    await page.locator('#storage-quit').click();
    assert.equal((await exit)[0], 0);
  }, '--hidden');
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.doesNotMatch(fs.readFileSync(path.join(data, 'logs', 'default.log'), 'utf8'), /engine overrides|starting the local test hub/);
  console.log('Cancel and Quit: no engine, hub, disk or saved choice');

  const quick = path.join(data, 'profiles', 'quick');
  const defaultFolder = path.join(quick, 'FastCompute OS');
  await launch(async (page) => {
    await waitForPicker(page);
    assert.equal(await page.locator('#storage-folder').textContent(), defaultFolder);
    assert.equal(fs.existsSync(defaultFolder), false);
    await page.keyboard.press('Enter');
    await checkApp(page, defaultFolder, quick);
  }, '--profile=quick');
  await launch((page) => checkApp(page, defaultFolder, quick), '--profile=quick');
  console.log('Continue without browsing and reopen the default folder: passed');

  await launch(async (page, app) => {
    await waitForPicker(page);
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async (_win, opts) => {
        if (!opts.properties.includes('openDirectory')) throw new Error('Not a directory picker');
        return { canceled: false, filePaths: [dir] };
      };
    }, disks);
    await page.locator('#storage-browse').click();
    await waitForPicker(page);
    assert.equal(await page.locator('#storage-folder').textContent(), chosen);
    assert.equal(fs.existsSync(chosen), false);
    await shot(page, 'first-launch');
    await page.locator('#storage-use').click();
    await checkApp(page, chosen);
    assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).folder, chosen);
    await page.locator('#btn-settings').click();
    assert.equal(await page.locator('#set-os-folder-path').textContent(), chosen);
    assert.equal(await page.locator('#set-folder-path').textContent(), path.join(profile, 'shared-storage'));
    await shot(page, 'settings');
  });
  await launch((page) => checkApp(page, chosen));
  console.log('Browse, confirm, separate storage, offline relaunch: passed');

  const oldKey = fs.readFileSync(path.join(profile, 'master.key'));
  fs.renameSync(disks, `${disks}-disconnected`);
  await launch(async (page) => {
    await page.locator('#storage-error').waitFor();
    assert.match(await page.locator('#storage-error').textContent(), /Reconnect/);
    assert.equal(await page.locator('#storage-browse').isVisible(), false);
    assert.equal(fs.existsSync(disks), false);
    await shot(page, 'reconnect');
    fs.renameSync(`${disks}-disconnected`, disks);
    await page.locator('#storage-use').click();
    await checkApp(page, chosen);
  });
  assert.deepEqual(fs.readFileSync(path.join(profile, 'master.key')), oldKey);
  await launch(async (page) => {
    await page.waitForURL('fc://app/index.html');
    await page.locator('body[data-ready="1"]').waitFor();
    assert.equal((await page.evaluate(() => window.fc.call('app.getState'))).settings.osStorageFolder, null);
  }, '--profile=legacy');
  console.log('Reconnect, account key retention and legacy startup: passed');
}

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fc-first-run-')));
run(root).catch((err) => {
  console.error(err.stack || err);
  process.exitCode = 1;
}).finally(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
