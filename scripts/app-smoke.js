'use strict';
// Launches the real app with Playwright, signs in with the local test hub, prints errors and saves a
// screenshot.   node scripts/dev.mjs node scripts/app-smoke.js [--profile smoke] [--out <png>] [--signin <name>] [--fullscreen]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { _electron: electron } = require('playwright');

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'smoke' },
    out: { type: 'string', default: path.join(os.tmpdir(), 'fastcompute-smoke.png') },
    signin: { type: 'string' },
    fullscreen: { type: 'boolean' },
    wait: { type: 'string', default: '6000' },
  },
});

// Use the real main window's permission handlers, not the UI preview's separate session.
async function checkFullscreen(app, page) {
  const win = await app.browserWindow(page);
  await page.goto('fc://app/index.html?mock=1&scenario=busy');
  await page.locator('body[data-ready="1"]').waitFor();
  await page.locator('#tab-mystuff').click();
  await page.locator('#mystuff-rentals [data-state="active"] [data-act="desktop"]:visible').first().click();
  await page.locator('#desktop-demo').waitFor();
  const toggle = page.locator('#desktop-fullscreen');
  const check = async (full) => {
    await page.waitForFunction((on) => {
      const layer = document.getElementById('desktop-layer');
      const label = document.getElementById('desktop-fullscreen').textContent.trim();
      return on
        ? document.fullscreenElement === layer && label === 'Exit full screen'
          && layer.offsetWidth === innerWidth && layer.offsetHeight === innerHeight
          && document.getElementById('desktop-stage').offsetWidth === innerWidth
          && document.getElementById('desktop-stage').offsetHeight === innerHeight
        : !document.fullscreenElement && label === 'Full screen';
    }, full, { timeout: 5000 });
    assert.equal(await win.evaluate((w) => w.isFullScreen()), full, 'native window full screen');
    if (full) {
      const center = await page.evaluate(() => innerWidth / 2);
      await page.mouse.move(center, 200);
      await page.waitForFunction(() => document.querySelector('#desktop-layer .term-bar').getBoundingClientRect().bottom <= 1);
      await page.mouse.move(center, 2);
      await page.waitForFunction(() => document.getElementById('desktop-fullscreen').getBoundingClientRect().top >= 0);
    }
  };
  await toggle.click();
  await check(true);
  await page.screenshot({ path: values.out });
  await toggle.click();
  await check(false);
  await toggle.click();
  await check(true);
  await page.locator('#desktop-close').click();
  await page.locator('#desktop-layer').waitFor({ state: 'hidden' });
  await check(false);
  console.log('Desktop full screen: enter, exit and close passed');
}

async function smoke(app) {
  const page = await app.firstWindow();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`console.${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`));
  // A fixed emulated viewport would hide the effect of the native window resizing.
  if (!values.fullscreen) await page.setViewportSize({ width: 1100, height: 760 }).catch(() => {});
  await page.waitForTimeout(Number(values.wait));
  if (values.signin) {
    const r = await page.evaluate((name) => window.fc.call('auth.signInDev', { name }), values.signin);
    console.log('signInDev:', JSON.stringify(r));
    await page.waitForTimeout(3000);
  }
  const state = await page.evaluate(() => window.fc.call('app.getState'));
  console.log('state:', JSON.stringify({ ready: state.ready, hub: state.hub, user: state.user && { ...state.user, avatar: !!state.user.avatar }, machine: state.machine, privacy: state.privacy }));
  fs.mkdirSync(path.dirname(values.out), { recursive: true });
  if (values.fullscreen) await checkFullscreen(app, page);
  else await page.screenshot({ path: values.out });
  console.log(`screenshot: ${values.out}`);
}

(async () => {
  const exe = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, FASTCOMPUTE_HUB: 'local' };
  if (values.fullscreen) env.FASTCOMPUTE_PREPARE_IMAGES = '0';
  const app = await electron.launch({
    executablePath: exe,
    args: [path.join(__dirname, '..'), `--profile=${values.profile}`, '--force-device-scale-factor=1'],
    env,
    timeout: 60000,
  });
  const lines = [];
  app.process().stdout?.on('data', (d) => lines.push(String(d)));
  try {
    await smoke(app);
  } finally {
    await app.close();
  }
  console.log(lines.join('').split('\n').filter((l) => /error|fail|cannot|unavailable/i.test(l)).slice(-15).join('\n'));
})().catch((e) => {
  console.error('app-smoke failed:', e.stack || e.message);
  process.exit(1);
});
