'use strict';
// Real-app check: two FastCompute windows on this PC ("test-alice" hosts, "test-bob" rents), driven by
// clicking the actual UI like a person would. Saves screenshots of every step.
//   node scripts/dev.mjs node scripts/app-e2e.js [--out <folder>] [--tor]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? process.argv[outArg + 1] : path.join(os.tmpdir(), 'fastcompute-app-e2e');
const TOR = process.argv.includes('--tor');
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

async function launch(profile) {
  const exe = path.join(DATA, 'dev', 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, FASTCOMPUTE_HUB: 'local' };
  if (!TOR) env.FASTCOMPUTE_TRANSPORT = 'tcp';
  // Test-only switches: keep painting windows that are covered by the other test window (screenshots).
  const args = [ROOT, `--profile=${profile}`, '--force-device-scale-factor=1',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion'];
  const app = await electron.launch({ executablePath: exe, args, env, timeout: 90000 });
  const page = await app.firstWindow();
  page.on('pageerror', (e) => console.log(`  [${profile}] pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(`  [${profile}] console.error: ${m.text()}`);
  });
  await page.setViewportSize({ width: 1100, height: 760 }).catch(() => {});
  return { app, page, profile };
}

const shot = async (w, name) => {
  try {
    await w.page.screenshot({ path: path.join(OUT, `${name}.png`), timeout: 15000 });
  } catch (e) {
    console.log(`  [${stamp()}] (screenshot ${name} skipped: ${e.message.split('\n')[0]})`);
    return;
  }
  console.log(`  [${stamp()}] screenshot ${name}.png`);
};

async function waitFor(w, fn, arg, ms, what) {
  try {
    return await w.page.waitForFunction(fn, arg, { timeout: ms, polling: 250 });
  } catch (e) {
    await shot(w, `FAIL-${w.profile}`);
    throw new Error(`[${w.profile}] timed out waiting for ${what}`);
  }
}

async function click(w, sel, ms = 20000) {
  await w.page.locator(sel).first().click({ timeout: ms });
}

// Terms and Privacy through the real dialog: pick "I am 18 or older" and press Agree (sign-in or blocking dialog).
async function agreeTerms(w, what) {
  await waitFor(w, () => !!document.querySelector('.dialog-terms #btn-terms-agree'), null, 30000, `the Terms dialog (${what})`);
  if (!(await w.page.evaluate(() => document.querySelector('.dialog-terms #btn-terms-agree').disabled))) throw new Error('Agree should be off until an age choice is picked');
  await click(w, 'label[for="terms-age-adult"]');
  await click(w, '.dialog-terms #btn-terms-agree');
  await waitFor(w, () => !document.querySelector('.dialog-terms:not(.leaving)') || !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-terms'), null, 30000, `the Terms dialog to close (${what})`);
  console.log(`  [${stamp()}] ${w.profile}: agreed to the Terms (${what})`);
}
// The FastCompute rules through the real dialog, before a PC starts.
async function agreeRules(w) {
  await waitFor(w, () => !!document.querySelector('#btn-rules-agree'), null, 30000, 'the rules dialog');
  const title = await w.page.locator('.dialog-rules .dialog-title').innerText();
  await click(w, '#btn-rules-agree');
  console.log(`  [${stamp()}] ${w.profile}: agreed to "${title}"`);
}
// The host rules through the real dialog, before a share is turned on.
async function agreeHost(w) {
  await waitFor(w, () => !!document.querySelector('.dialog-host #btn-host-agree'), null, 30000, 'the host rules dialog');
  const title = await w.page.locator('.dialog-host .dialog-title').innerText();
  const bullets = await w.page.locator('.dialog-host #host-text li').count();
  if (!bullets) throw new Error('The host rules dialog shows no rules');
  await click(w, '.dialog-host #btn-host-agree');
  await waitFor(w, () => !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-host'), null, 30000, 'the host rules dialog to close');
  console.log(`  [${stamp()}] ${w.profile}: agreed to "${title}" (${bullets} rules)`);
}

async function signIn(w, name) {
  await waitFor(w, () => !document.body.classList.contains('is-loading'), null, 60000, 'the app to load');
  // A saved account signs in again by itself at start (the account row says "Switching…" until then).
  await waitFor(w, () => ['#credits-pill', '#btn-test-login'].some((sel) => {
    const el = document.querySelector(sel);
    return !!el && el.getClientRects().length > 0;
  }), null, 90000, 'signed in, or the test login');
  await sleep(1500);
  const already = await w.page.evaluate(() => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0);
  if (!already) {
    await click(w, '#btn-test-login');
    await w.page.locator('#test-login-name').fill(name);
    await click(w, '#btn-test-login-go');
    await agreeTerms(w, 'test login');
    await waitFor(w, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0, null, 30000, 'sign-in');
  }
  const accounts = await onlyAccount(w, name);
  // An account that has not agreed to this version gets the Terms as a dialog that can't be closed.
  if (await w.page.evaluate(() => !!(window.FC.state && window.FC.state.legal && window.FC.state.legal.termsNeeded))) {
    await agreeTerms(w, 'blocking, this account had not agreed yet');
    await waitFor(w, () => window.FC.state?.legal?.termsNeeded === false, null, 30000, 'termsNeeded to be false');
  }
  const credits = await w.page.locator('#credits-pill').innerText();
  console.log(`  [${stamp()}] ${w.profile} ${already ? 'was already' : ''} signed in as ${accounts.user}, credits pill: ${credits.replace(/\s+/g, ' ')}`);
  await settle(w);
}

// Popups the app may show by itself after start: What's new (after an update), a newer version (Later), and the host
// rules for sharing from before they existed (state.legal.hostNeeded: agree through the real dialog).
async function settle(w) {
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const what = await w.page.evaluate(() => {
      const shown = (sel) => { const el = document.querySelector(sel); return !!el && el.getClientRects().length > 0; };
      if (shown('.dialog-whats-new #btn-whats-new-ok')) return 'whatsnew';
      if (shown('.dialog-update #btn-update-later')) return 'update';
      if (shown('.dialog-host #btn-host-agree')) return 'host';
      return '';
    });
    if (what === 'whatsnew') {
      console.log(`  [${stamp()}] ${w.profile}: "${(await w.page.locator('.dialog-whats-new .dialog-title').innerText()).trim()}" -> OK`);
      await click(w, '#btn-whats-new-ok');
    } else if (what === 'update') {
      console.log(`  [${stamp()}] ${w.profile}: "${(await w.page.locator('.dialog-update .dialog-title').innerText()).trim()}" -> Later`);
      await click(w, '#btn-update-later');
    } else if (what === 'host') {
      console.log(`  [${stamp()}] ${w.profile}: sharing waits for the host rules (hostNeeded)`);
      await agreeHost(w);
      await waitFor(w, () => window.FC.state?.legal?.hostNeeded !== true, null, 30000, 'hostNeeded to be false');
    } else {
      await sleep(400);
      continue;
    }
    await sleep(500);
  }
}

// A failed earlier run can leave another account current or saved in a test profile: make `name` the current
// account and remove the others from this test PC.
async function onlyAccount(w, name) {
  const res = await w.page.evaluate(async (nm) => {
    let s = await window.fc.call('app.getState');
    if (s.user && s.user.name !== nm) {
      const keep = (s.accounts || []).find((a) => a.name === nm);
      if (keep) await window.fc.call('auth.switchAccount', { id: keep.id });
      else await window.fc.call('auth.signInDev', { name: nm, acceptTerms: { version: s.legal && s.legal.termsVersion, ageGroup: 'adult' } });
    }
    s = await window.fc.call('app.getState');
    for (const a of s.accounts || []) if (!a.current) await window.fc.call('auth.forgetAccount', { id: a.id }).catch(() => {});
    s = await window.fc.call('app.getState');
    return { user: s.user && s.user.name, accounts: (s.accounts || []).map((a) => a.name) };
  }, name);
  if (res.user !== name) throw new Error(`[${w.profile}] expected ${name} to be signed in, got ${res.user}`);
  await waitFor(w, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0, null, 30000, 'the credits pill');
  return res;
}

// Ends leftovers from an earlier (failed) run: rentals, sharing and "Let people pay with Bonus hours".
async function reset(w) {
  await w.page.evaluate(async () => {
    const s = await window.fc.call('app.getState');
    for (const r of s.rentals || []) {
      if (!['ended', 'out_of_credit', 'denied'].includes(r.state)) await window.fc.call('rental.end', { rentalId: r.id }).catch(() => {});
    }
    for (const kind of ['minipc', 'storage', 'gpu']) {
      if (s.sharing?.[kind]?.enabled) await window.fc.call('sharing.update', { kind, enabled: false }).catch(() => {});
      if (s.sharing?.[kind]?.acceptCashHours) await window.fc.call('sharing.update', { kind, acceptCashHours: false }).catch(() => {});
    }
    for (const part of ['ram', 'cpu', 'gpu', 'storage']) {
      if (s.sharing?.parts?.[part]?.enabled) await window.fc.call('sharing.update', { part, enabled: false }).catch(() => {});
    }
  });
}

// Rent & Share has three tabs at the top: market (Rent), share-pc (Share your PC) and share-part (Share a part).
async function rentView(w, view) {
  await click(w, '#tab-rent');
  await click(w, `#rent-view-${view}`);
}

(async () => {
  console.log(`=== FastCompute app e2e (${TOR ? 'private mode / Tor' : 'direct mode'}), screenshots in ${OUT}`);
  const alice = await launch('test-alice');
  await signIn(alice, 'Alice');
  const bob = await launch('test-bob');
  await signIn(bob, 'Bob');
  await reset(bob);
  await reset(alice);
  await sleep(3000);
  await rentView(alice, 'share-pc');
  await shot(alice, '01-alice-signed-in');

  console.log(`=== [${stamp()}] Alice turns on mini-PC sharing (Rent & Share > Share your PC)`);
  await click(alice, '#share-minipc-toggle');
  await agreeHost(alice);
  await waitFor(alice, () => /Ready|Waiting for someone|Others are using/.test((document.querySelector('#share-minipc-status')?.textContent || '') + ' ' + (document.querySelector('#share-minipc-using')?.textContent || '')) && !document.querySelector('#share-minipc-status:not([hidden])[data-kind="busy"]'), null, TOR ? 600000 : 120000, 'Alice ready to share');
  await shot(alice, '02-alice-sharing-ready');

  console.log(`=== [${stamp()}] Alice lets people pay with Bonus hours`);
  if (await alice.page.evaluate(() => document.querySelector('#share-minipc-cash-hours')?.checked)) throw new Error('"Let people pay with Bonus hours" should start off');
  await click(alice, 'label[for="share-minipc-cash-hours"]');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.acceptCashHours === true, null, 30000, 'Bonus hours to be on');
  const aliceAlias = await alice.page.evaluate(() => window.FC.state.user.alias);

  await rentView(bob, 'market');
  console.log(`=== [${stamp()}] Bob rents a mini-PC from the Rent page (Host #${aliceAlias})`);
  await click(bob, '#rent-cat-cpu');
  const aliceOffer = bob.page.locator('#rent-results .offer[data-kind="minipc"]:not(.is-offline)')
    .filter({ has: bob.page.locator('.market-host', { hasText: `Host #${aliceAlias}` }) });
  const hoursBadge = aliceOffer.locator('.badge', { hasText: 'Takes Bonus hours' });
  for (let i = 0; i < 20 && !(await hoursBadge.count()); i++) {
    await sleep(3000);
    await click(bob, '#rent-refresh').catch(() => {});
  }
  if (!(await aliceOffer.count())) {
    await shot(bob, 'FAIL-bob');
    throw new Error(`Alice's mini-PC (Host #${aliceAlias}) is not on Bob's Rent page`);
  }
  if (!(await hoursBadge.count())) throw new Error(`Alice's offer has no "Takes Bonus hours" badge`);
  await shot(bob, '03-bob-market');
  await aliceOffer.first().locator('[data-act="rent"]').click({ timeout: 20000 });
  await waitFor(bob, () => !!document.querySelector('#rent-confirm'), null, 20000, 'the rent dialog');
  const pay = await bob.page.evaluate(() => {
    const s = document.querySelector('#rent-pay');
    const o = s && Array.from(s.options).find((x) => x.value === 'cash_hours');
    return { shown: !!s && s.getClientRects().length > 0, hoursDisabled: !!o && o.disabled, note: document.querySelector('#rent-pay-note')?.textContent || '',
      hours: window.FC.state.user.cashHours, balance: document.querySelector('#rent-balance')?.textContent || '' };
  });
  console.log(`  [${stamp()}] Bob's Pay with: ${JSON.stringify(pay)}`);
  if (!pay.shown) throw new Error('no "Pay with" choice in the rent dialog');
  if (pay.hours < 0.25 && (!pay.hoursDisabled || !/at least 0.25 Bonus hours/.test(pay.note))) throw new Error('Bonus hours should be off: Bob has none');
  await shot(bob, '03b-bob-rent-dialog');
  for (const [sel, v] of [['#rent-cores', '1'], ['#rent-ram', '1'], ['#rent-disk', '10']]) {
    await bob.page.evaluate(([s, val]) => {
      const el = document.querySelector(s);
      if (!el || !Array.from(el.options).some((o) => o.value === val)) return;
      el.value = val;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, [sel, v]);
  }
  await click(bob, '#rent-confirm');
  await shot(bob, '03c-bob-rules');
  await agreeRules(bob);
  await waitFor(bob, () => document.body.dataset.tab === 'mystuff', null, 30000, 'My Stuff tab');
  await shot(bob, '04-bob-starting');
  await waitFor(bob, () => !!document.querySelector('#mystuff-rentals [data-state="active"]'), null, TOR ? 900000 : 300000, 'the mini-PC to be ready');
  await shot(bob, '05-bob-ready');
  await shot(alice, '06-alice-hosting');

  console.log(`=== [${stamp()}] Bob opens the terminal and types`);
  await click(bob, '#mystuff-rentals [data-state="active"] [data-act="terminal"]');
  await waitFor(bob, () => !!document.querySelector('#term-host .xterm-helper-textarea'), null, 60000, 'the terminal');
  await waitFor(bob, () => /\$ ?$/m.test(window.FC.terminalText ? window.FC.terminalText() : ''), null, 60000, 'a prompt');
  await bob.page.locator('#term-host .xterm-helper-textarea').focus();
  await bob.page.keyboard.type('echo "hi from the mini-PC: $((6*7))"; uname -sr\n', { delay: 15 });
  await waitFor(bob, () => (window.FC.terminalText ? window.FC.terminalText() : '').includes('mini-PC: 42'), null, 60000, 'the command output');
  await sleep(500);
  await shot(bob, '07-bob-terminal');
  await click(bob, '#term-close');

  console.log(`=== [${stamp()}] Alice turns sharing off while Bob uses it: 60 minutes notice, then she keeps sharing`);
  await rentView(alice, 'share-pc');
  const trustBefore = await alice.page.evaluate(() => window.FC.state.user.trust);
  const desktopLine = await alice.page.evaluate(() => document.querySelector('#share-minipc-desktop')?.textContent || '(none)');
  console.log(`  [${stamp()}] Alice's desktop line: ${desktopLine}`);
  await click(alice, '#share-minipc-toggle');
  await waitFor(alice, () => !!document.querySelector('#stop-notice-60'), null, 20000, 'the "When should it stop?" question');
  await shot(alice, '08a-alice-when-to-stop');
  await click(alice, '#stop-notice-60');
  await waitFor(alice, () => !!window.FC.state?.sharing?.minipc?.stoppingAt && !!document.querySelector('#share-minipc-notice:not([hidden])'), null, 30000, 'Stopping at ...');
  console.log(`  [${stamp()}] Alice sees: ${(await alice.page.locator('#share-minipc-stopping').innerText()).trim()}`);
  await waitFor(bob, () => (window.FC.state?.rentals || []).some((r) => r.quitAt) && !!document.querySelector('#mystuff-rentals .rental-quit:not([hidden])'), null, 90000, "Bob's 'the host is leaving' banner");
  console.log(`  [${stamp()}] Bob sees: ${(await bob.page.locator('#mystuff-rentals .rental-quit:not([hidden])').first().innerText()).replace(/\s+/g, ' ').trim()}`);
  await shot(alice, '08b-alice-stopping-at');
  await shot(bob, '08c-bob-host-leaving');
  await click(alice, '#share-minipc-keep');
  await waitFor(alice, () => !window.FC.state?.sharing?.minipc?.stoppingAt && !!window.FC.state?.sharing?.minipc?.enabled, null, 30000, 'the notice to be cancelled');
  await waitFor(bob, () => !(window.FC.state?.rentals || []).some((r) => r.quitAt), null, 90000, "Bob's banner to go away");
  const trustAfter = await alice.page.evaluate(() => window.FC.state.user.trust);
  console.log(`  [${stamp()}] Alice kept sharing, Bob's banner is gone. Alice's Trust Score ${trustBefore} -> ${trustAfter}`);
  if (trustAfter < trustBefore) throw new Error('60 minutes notice should not cost Trust Score');

  console.log(`=== [${stamp()}] Bob stops the mini-PC`);
  await click(bob, '#mystuff-rentals [data-state="active"] [data-act="stop"]');
  await click(bob, '#btn-confirm-yes').catch(() => {});
  await waitFor(bob, () => !document.querySelector('#mystuff-rentals [data-state="active"]'), null, 60000, 'the rental to stop');
  await shot(bob, '08-bob-stopped');

  console.log(`=== [${stamp()}] Alice turns sharing off (no one uses it now, so it stops at once)`);
  await rentView(alice, 'share-pc').catch(() => {});
  await waitFor(alice, () => !(window.FC.state?.hosting || []).some((x) => x.kind === 'minipc' && !['ended', 'denied', 'requested'].includes(x.state)), null, 90000, 'Bob to be gone from Alice\'s list');
  await click(alice, '#share-minipc-toggle');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.enabled === false, null, 30000, 'sharing to be off');
  if (await alice.page.locator('#stop-notice-60').count()) throw new Error('no one uses it: it should not ask when to stop');
  await click(alice, 'label[for="share-minipc-cash-hours"]');
  await waitFor(alice, () => window.FC.state?.sharing?.minipc?.acceptCashHours === false, null, 30000, 'Bonus hours to be off');
  await sleep(2000);
  await shot(alice, '09-alice-stopped-sharing');

  console.log(`=== [${stamp()}] Bob's wallet: credits, Bonus hours and history`);
  await click(bob, '#btn-wallet');
  await waitFor(bob, () => !!document.querySelector('#wallet-hours') && !/Loading/.test(document.querySelector('#wallet-history')?.textContent || 'Loading'), null, 30000, 'the wallet');
  const wallet = await bob.page.evaluate(() => ['wallet-credits', 'wallet-hours', 'wallet-hours-progress', 'wallet-fee'].map((id) => document.getElementById(id)?.textContent || ''));
  console.log(`  [${stamp()}] wallet: ${wallet.join(' | ')}`);
  if (!/of 500 credits to your next free Bonus hour/.test(wallet[2])) throw new Error(`no Bonus-hours meter in the wallet: ${wallet[2]}`);
  if (await bob.page.evaluate(() => /Cash credits|Platform credits/i.test(document.querySelector('.dialog-wallet')?.textContent || ''))) throw new Error('the wallet still talks about Cash credits');
  await shot(bob, '10-bob-wallet');
  await click(bob, '#wallet-close');

  console.log(`=== [${stamp()}] Bob reads the open-source licenses (Settings)`);
  await click(bob, '#btn-settings');
  await click(bob, '#btn-settings-licenses');
  await waitFor(bob, () => document.querySelectorAll('.dialog-licenses .license-row').length > 0 || /Could not load/.test(document.querySelector('#licenses-list')?.textContent || ''), null, 30000, 'the licenses list');
  const lic = await bob.page.evaluate(() => ({ rows: document.querySelectorAll('.dialog-licenses .license-row').length, msg: document.querySelector('#licenses-list')?.textContent || '',
    first: document.getElementById('license-title')?.textContent || '', chars: (document.getElementById('license-text')?.textContent || '').length }));
  // Until the engine has legal.licenses the dialog says so (only that error is allowed).
  if (!lic.rows && !/unknown method legal\.licenses/i.test(lic.msg)) throw new Error(`no licenses: ${lic.msg}`);
  console.log(`  [${stamp()}] licenses: ${lic.rows ? `${lic.rows} programs; first: ${lic.first} (${lic.chars} characters of text)` : `not in this engine yet (${lic.msg})`}`);
  await shot(bob, '10a-bob-licenses');
  await click(bob, '#btn-licenses-close');

  console.log(`=== [${stamp()}] Bob: Settings > About > Check for updates`);
  await waitFor(bob, () => !document.querySelector('.dialog-backdrop:not(.leaving) .dialog-licenses'), null, 10000, 'the licenses to close');
  const about = await bob.page.evaluate(() => document.getElementById('about-version')?.textContent || '');
  if (!/FastCompute V\d/.test(about)) throw new Error(`About shows no version: "${about}"`);
  await click(bob, '#btn-check-updates');
  await waitFor(bob, () => /newest version|Could not check|Can't check/.test(document.getElementById('about-update-text')?.textContent || '')
    || !!document.querySelector('.dialog-backdrop:not(.leaving) .dialog-update'), null, 60000, 'the update check');
  const check = await bob.page.evaluate(() => ({ text: document.getElementById('about-update-text')?.textContent || '',
    dialog: document.querySelector('.dialog-backdrop:not(.leaving) .dialog-update .dialog-title')?.textContent || '' }));
  console.log(`  [${stamp()}] ${about}: ${check.text || `update dialog "${check.dialog}"`}`);
  await shot(bob, '10b-bob-about');
  if (check.dialog) await click(bob, '.dialog-update .dialog-x');
  // A failed check must not leave an "Update" button in the top bar.
  if (await bob.page.evaluate(() => !!document.getElementById('btn-update') && !document.getElementById('btn-update').hidden)) throw new Error('an "Update" button showed after the check');
  if (/Can't check for updates/.test(check.text)) console.log(`  [${stamp()}] WARN: the engine could not check GitHub (no release published yet, or offline): "${check.text}"`);
  else if (!/newest version/.test(check.text)) throw new Error(`Check for updates should say "You have the newest version": ${check.text || check.dialog}`);
  await click(bob, '.dialog-settings .dialog-x');
  await waitFor(bob, () => !document.querySelector('.dialog-backdrop:not(.leaving)'), null, 30000, 'the settings to close');

  console.log(`=== [${stamp()}] Status light, Help (a problem report gets a ticket number) and Report a host`);
  const light = await bob.page.evaluate(() => ({ word: document.getElementById('status-word')?.textContent || '', status: document.getElementById('status-light')?.dataset.status || '',
    hub: window.FC.state?.hub?.status || '' }));
  console.log(`  [${stamp()}] status light: ${light.word} (${light.status}; hub.status ${light.hub})`);
  if (light.status !== 'ok' || light.word !== 'Working') throw new Error(`the status light should say Working: ${JSON.stringify(light)}`);
  await click(bob, '#btn-help');
  await waitFor(bob, () => document.querySelectorAll('.dialog-help .faq-q').length > 0 || !!document.getElementById('help-faq-error'), null, 30000, 'the questions');
  if (await bob.page.locator('#help-faq-error').count()) throw new Error(await bob.page.locator('#help-faq-error').innerText());
  await click(bob, '.dialog-help .faq-q');
  const faq = await bob.page.evaluate(() => ({ n: document.querySelectorAll('.dialog-help .faq-q').length, q: document.querySelector('.dialog-help .faq-q')?.textContent || '',
    open: !document.querySelector('.dialog-help .faq-a')?.hidden }));
  console.log(`  [${stamp()}] Help: ${faq.n} questions; first "${faq.q}" (answer shown: ${faq.open})`);
  await click(bob, '#btn-help-report');
  await bob.page.locator('#help-problem-text').fill('app-e2e test: please ignore this report.');
  if (!(await bob.page.locator('#help-include-logs').isChecked())) throw new Error('"Add the app\'s notes" should start ticked');
  await click(bob, '#btn-help-send');
  await waitFor(bob, () => /FC-\d{6}/.test(document.getElementById('help-ticket-text')?.textContent || '') || !!document.querySelector('#help-problem-error:not([hidden])'), null, 60000, 'the ticket number');
  const ticket = await bob.page.evaluate(() => document.getElementById('help-ticket-text')?.textContent || document.getElementById('help-problem-error')?.textContent || '');
  console.log(`  [${stamp()}] ${ticket}`);
  await shot(bob, '10c-bob-help-ticket');
  if (!/FC-\d{6}/.test(ticket)) throw new Error(`no ticket number: ${ticket}`);
  await click(bob, '#btn-help-done');
  await click(bob, '#tab-mystuff');
  await click(bob, '#mystuff-rentals .rental [data-act="report"]');
  await click(bob, 'label[for="report-reason-rude"]');
  await click(bob, '#btn-report-send');
  await waitFor(bob, () => /FC-\d{6}/.test(document.getElementById('report-ticket-text')?.textContent || '') || !!document.querySelector('#report-error:not([hidden])'), null, 60000, 'the report ticket');
  const rep = await bob.page.evaluate(() => document.getElementById('report-ticket-text')?.textContent || document.getElementById('report-error')?.textContent || '');
  console.log(`  [${stamp()}] Report this host: ${rep}`);
  await shot(bob, '10d-bob-report-host');
  if (!/FC-\d{6}/.test(rep)) throw new Error(`no report ticket: ${rep}`);
  await click(bob, '#btn-report-done');

  console.log(`=== [${stamp()}] Accounts: Alice adds Bob on her PC, switches back, then removes Bob`);
  const before = await alice.page.evaluate(() => ({ name: window.FC.state.user.name, credits: window.FC.state.user.credits }));
  await click(alice, '#avatar-btn');
  await click(alice, '#btn-add-account');
  await click(alice, '#btn-add-account-test');
  await alice.page.locator('#test-login-name').fill('Bob');
  await click(alice, '#btn-test-login-go');
  await agreeTerms(alice, 'Add another account');
  await waitFor(alice, () => window.FC.state?.user?.name === 'Bob', null, 60000, 'Bob to be the current account');
  await waitFor(alice, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0
    && !(document.querySelector('#switch-cover')?.getClientRects().length), null, 30000, 'Bob signed in');
  await sleep(1000);
  await shot(alice, '11-alice-pc-now-bob');
  await click(alice, '#avatar-btn');
  await waitFor(alice, () => !!document.querySelector('#account-switch-list .account-switch-row'), null, 10000, 'the switch list');
  const rows = await alice.page.evaluate(() => Array.from(document.querySelectorAll('#account-switch-list .account-switch-row')).map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
  console.log(`  [${stamp()}] switch list: ${JSON.stringify(rows)}`);
  if (rows.length !== 1 || !rows[0].includes('Alice')) throw new Error(`the switch list should hold only Alice: ${JSON.stringify(rows)}`);
  await shot(alice, '12-switch-list');
  await click(alice, '#account-switch-list .account-switch-row');
  await waitFor(alice, () => window.FC.state?.user?.name === 'Alice', null, 60000, 'switching back to Alice');
  await waitFor(alice, () => !!document.querySelector('#credits-pill') && document.querySelector('#credits-pill').getClientRects().length > 0
    && !(document.querySelector('#switch-cover')?.getClientRects().length), null, 30000, 'Alice signed in again');
  const back = await alice.page.evaluate(() => ({ name: window.FC.state.user.name, credits: window.FC.state.user.credits,
    pill: document.querySelector('#credits-pill').innerText.replace(/\s+/g, ' '), accounts: window.FC.state.accounts.map((a) => `${a.name}${a.current ? ' (current)' : ''}`) }));
  console.log(`  [${stamp()}] back to ${back.name}: credits ${before.credits} -> ${back.credits} (${back.pill}); accounts ${back.accounts.join(', ')}`);
  if (Math.abs(back.credits - before.credits) > 5) throw new Error(`Alice's credits changed after switching: ${before.credits} -> ${back.credits}`);
  await shot(alice, '13-back-to-alice');
  await click(alice, '#avatar-btn');
  await click(alice, '#account-switch-list .account-remove');
  await click(alice, '#btn-confirm-yes');
  await waitFor(alice, () => !(window.FC.state?.accounts || []).some((a) => a.name === 'Bob'), null, 20000, 'Bob to be removed from Alice\'s PC');
  await sleep(500);
  await shot(alice, '14-bob-removed');

  const creditsA = await alice.page.locator('#credits-pill').innerText();
  const creditsB = await bob.page.locator('#credits-pill').innerText();
  console.log(`=== [${stamp()}] ALL GOOD. credits: alice ${creditsA.replace(/\s+/g, ' ')}, bob ${creditsB.replace(/\s+/g, ' ')}`);
  await bob.app.close();
  await alice.app.close();
})().catch(async (e) => {
  console.error(`FAILED at ${stamp()}: ${e.message}`);
  process.exit(1);
});
