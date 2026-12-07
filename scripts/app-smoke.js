'use strict';
// Launches the real app with Playwright, signs in with the local test hub, prints errors and saves a
// screenshot.   node scripts/dev.mjs node scripts/app-smoke.js [--profile smoke] [--out <png>] [--signin <name>]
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
    wait: { type: 'string', default: '6000' },
  },
});

(async () => {
  const exe = path.join(process.env.LOCALAPPDATA, 'FastCompute', 'dev', 'node_modules', 'electron', 'dist', 'electron.exe');
  const app = await electron.launch({
    executablePath: exe,
    args: [path.join(__dirname, '..'), `--profile=${values.profile}`, '--force-device-scale-factor=1'],
    env: { ...process.env, FASTCOMPUTE_HUB: 'local' },
    timeout: 60000,
  });
  const lines = [];
  app.process().stdout?.on('data', (d) => lines.push(String(d)));
  const page = await app.firstWindow();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(`console.${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`));
  await page.setViewportSize({ width: 1100, height: 760 }).catch(() => {});
  await page.waitForTimeout(Number(values.wait));
  if (values.signin) {
    const r = await page.evaluate((name) => window.fc.call('auth.signInDev', { name }), values.signin);
    console.log('signInDev:', JSON.stringify(r));
    await page.waitForTimeout(3000);
  }
  const state = await page.evaluate(() => window.fc.call('app.getState'));
  console.log('state:', JSON.stringify({ ready: state.ready, hub: state.hub, user: state.user && { ...state.user, avatar: !!state.user.avatar }, machine: state.machine, privacy: state.privacy }));
  fs.mkdirSync(path.dirname(values.out), { recursive: true });
  await page.screenshot({ path: values.out });
  console.log(`screenshot: ${values.out}`);
  await app.close();
  console.log(lines.join('').split('\n').filter((l) => /error|fail|cannot|unavailable/i.test(l)).slice(-15).join('\n'));
})().catch((e) => {
  console.error('app-smoke failed:', e.stack || e.message);
  process.exit(1);
});
