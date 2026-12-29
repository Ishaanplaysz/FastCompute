'use strict';
// End-to-end check of the FastCompute Android app on an emulator (or USB phone) against an in-memory local
// test hub with seeded data (hub v4: Platform credits only). Takes screenshots and prints a pass/fail list
// (no tokens are printed).
//
//   node scripts/dev.mjs node scripts/android-e2e.js --apk <app-debug.apk> --out <folder>
//        [--serial emulator-5560] [--port 8799] [--device-hub-url http://10.0.2.2:8799]
//        [--skip-google] [--skip-ad] [--skip-offline]
//        [--tour]      every screen at normal, small (360 x 640 dp), tablet and big-text sizes, with layout checks
//                      (48 dp buttons, TalkBack labels, overlapping or cut-off text); then
//                      python scripts/android-contrast.py <folder> measures the text contrast on the screenshots
//        [--ads]       hub v9 ad safety on the Wallet, "Check my connection", trying again by itself when back in
//                      front after a connection problem, and sign-in staying awake for 60+ s
//        [--only-new]  Terms update, licenses, bans, version / Help / Report
//        [--account]   MOD badge, price question, Discord button, and "Delete my account" for real (also in the full run)
//        [--names]     only the hub v10 screens: Market (no parts, the storage price, usernames), History >
//                      Everyone (one plain sentence per rental) and Me > "Show a username instead of my ID"
//        [--audit]     the layout checks again on a --tour folder's saved screens (no phone needed)
//
// Needs a running emulator/phone with the given serial. Google sign-in is only checked up to Google's own page
// (it needs a real Google account): the app's loopback answers (wrong state, a code Google refuses, cancel) are
// tested, and the "You're signed in!" page is checked through the Developer screen's preview.
// The hub runs in a child process (scripts/android-seed-hub.js --serve): adb calls here are synchronous and
// would otherwise block the hub while the app is talking to it.
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
process.env.ANDROID_SERIAL = opt('--serial', process.env.ANDROID_SERIAL || 'emulator-5560');
const ui = require('./android-ui');
const { HubApi, termsVersion } = require('./android-seed-hub');

const PKG = 'com.fastcompute.app';
const PORT = Number(opt('--port', 8799));
const DEVICE_HUB_URL = opt('--device-hub-url', `http://10.0.2.2:${PORT}`);
const APK = opt('--apk', null);
const OUT = path.resolve(opt('--out', 'android-e2e'));
const APP_USER = 'Alice Test';
const SECOND_USER = 'Ben Test';
// A brand-new account (not seeded): it has not agreed to the Terms yet.
const NEW_USER = 'Nia New';
const STORAGE_PRICE = /^[\d.,]+ credits per GB per copy now and every 30 days$/;
let networkOff = false;

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
  return Boolean(ok);
};
const emojiSeen = [];
const cashSeen = [];
const shot = (file, { audit = true } = {}) => {
  ui.screenshot(path.join(OUT, file));
  console.log(`      screenshot ${file}`);
  if (!audit) return;
  // The brief: no emojis anywhere in the app, no Cash credits (hub v4), and Cash hours are called Bonus hours.
  try {
    const nodes = ui.dump();
    for (const n of nodes) {
      if (n.package && n.package !== PKG) continue;
      const text = `${n.text || ''} ${n['content-desc'] || ''}`;
      if (/\p{Extended_Pictographic}/u.test(text)) emojiSeen.push(`${file}: ${text.trim()}`);
      if (/\bcash\b/i.test(text)) cashSeen.push(`${file}: ${text.trim()}`);
    }
    // The screen's nodes next to the picture, like --tour (where each button and text is, in screenshot pixels).
    fs.writeFileSync(path.join(OUT, file.replace(/\.png$/, '.json')), JSON.stringify({ screen: screenNow(), nodes: nodes.filter((n) => n.package === PKG) }));
  } catch {
    // ignore
  }
};
const num = (text) => {
  const m = /-?[\d,]+(\.\d+)?/.exec(text || '');
  return m ? Number(m[0].replace(/,/g, '')) : NaN;
};
const credits = (micro) => Math.floor(Number(micro) / 10_000) / 100;
const texts = (nodes, re) => ui.findAll(nodes, re).map((n) => n.text || n['content-desc']);

function topActivity() {
  const out = ui.adb(['shell', 'dumpsys', 'activity', 'activities']);
  const m = /topResumedActivity=ActivityRecord\{[^}]*?\s(\S+\/\S+)/.exec(out);
  return m ? m[1] : '';
}

/** The installed phone's visible versionName, not the version used in hub requests. */
function installedVersion() {
  const m = /versionName=([\d.]+)/.exec(ui.adb(['shell', 'dumpsys', 'package', PKG]));
  if (!m) throw new Error('Could not read the installed APK version');
  return m[1];
}

/** The next version after [v] ("0.0.1.4" -> "0.0.1.5"). */
function nextVersion(v) {
  const parts = v.split('.').map(Number);
  parts[parts.length - 1] += 1;
  return parts.join('.');
}

async function waitUntil(label, fn, timeout = 30_000, interval = 800) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await ui.sleep(interval);
  }
  throw new Error(`timed out: ${label}${last instanceof Error ? ` (${last.message})` : ''}`);
}

/** Taps using a fresh look at the screen (positions move while screens settle). */
function tapNow(what) {
  return ui.tap(ui.dump(), what);
}

/**
 * Slow emulators can show Android's "isn't responding" dialog (Wait) or the one-time "Viewing full screen"
 * hint (Got it) over a video ad. Returns true if one was dismissed.
 */
async function dismissSystemDialogs(nodes = ui.dump()) {
  const button = ui.find(nodes, 'aerr_wait') || (ui.find(nodes, 'immersive_cling_title') && ui.find(nodes, 'ok'));
  if (!button) return false;
  ui.tapAt(button.x, button.y);
  await ui.sleep(1500);
  return true;
}

/**
 * Starts the app and waits for the sign-in screen. On a busy PC a first start can take so long that Android says the
 * app "isn't responding". That dialog can come back 5 seconds after every "Wait" although the app answers again:
 * only a new start ends it.
 */
async function startFreshApp() {
  for (let i = 1; ; i += 1) {
    ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
    const first = await ui.waitFor('signin_google', { timeout: 120_000 }).catch((e) => e);
    await ui.sleep(6000);
    if (!ui.adb(['shell', 'dumpsys window | grep mCurrentFocus']).includes(`Application Not Responding: ${PKG}`)) {
      if (first instanceof Error) throw first;
      return first;
    }
    if (i === 3) throw new Error('Android still says "FastCompute isn\'t responding" after 3 starts');
    console.log('      Android said "FastCompute isn\'t responding" (busy PC): starting the app again');
    ui.adb(['shell', 'am', 'force-stop', PKG]);
    await ui.sleep(4000);
  }
}

/** Long-press on the FastCompute title (signed out) or on a screen title (signed in). */
async function openDeveloper(title = 'app_title') {
  for (let i = 0; i < 4; i += 1) {
    await ui.sleep(1000);
    ui.longPress(ui.dump(), title);
    try {
      return await ui.waitFor('developer_screen', { timeout: 6000 });
    } catch {
      // the screen was still settling; try again
    }
  }
  throw new Error('the Developer screen did not open');
}

/** Test login with a name on the Developer screen (closes by itself when it worked). */
async function devLogin(name) {
  tapNow('dev_name');
  await ui.sleep(600);
  ui.clearField(40);
  ui.typeText(name);
  await ui.sleep(400);
  ui.key('KEYCODE_ENTER');
  await waitUntil('the Developer screen closes', () => !ui.find(ui.dump(), 'developer_screen'), 40_000);
}

/** Signed in already: the Developer screen from a screen title, then Test login (adds the account and uses it). */
async function devLoginAgain(name) {
  await openDeveloper('screen_title');
  await devLogin(name);
  await ui.waitFor('tab_market', { timeout: 30_000 });
}

/** The Terms screen (before Google, or blocking): pick who agrees, then "Agree". Returns what was on screen first. */
async function agreeToTerms(choice = 'terms_adult') {
  const { nodes: first } = await ui.waitFor('terms_screen', { timeout: 30_000 });
  tapNow(choice);
  await ui.waitFor((ns) => ui.find(ns, 'terms_agree')?.enabled === 'true', { timeout: 10_000 });
  tapNow('terms_agree');
  return first;
}

async function scrollTo(what, { maxSwipes = 45, down = true } = {}) {
  let last = '';
  let still = 0;
  for (let i = 0; i <= maxSwipes; i += 1) {
    const nodes = ui.dump();
    const hit = ui.find(nodes, what);
    if (hit && hit.y > 250 && hit.y < 2050) return { nodes, hit };
    // The list did not move (its end): an item low on the screen is as far up as it gets.
    const sig = nodes.map((n) => `${n.text || n.id}@${n.y}`).join('|');
    if (hit && hit.y > 250 && sig === last) return { nodes, hit };
    // Several looks without a change: this is the end of the list, and it is not there.
    still = sig === last ? still + 1 : 0;
    if (still >= 4) break;
    last = sig;
    if (down) ui.swipeUp(1700, 900);
    else ui.swipeUp(700, 1500);
    await ui.sleep(700);
  }
  throw new Error(`could not scroll to ${what}`);
}

/** Scrolls (slow drags, no fling) until every one of [whats] is on screen at once. */
async function scrollToAll(whats, maxSwipes = 14) {
  for (let i = 0; i <= maxSwipes; i += 1) {
    const nodes = ui.dump();
    const hits = whats.map((w) => ui.find(nodes, w));
    if (hits.every((h) => h && h.y > 250 && h.y < 2050)) return { nodes };
    // Something is above the top: drag down a little; otherwise drag up.
    if (hits.some((h) => h && h.y <= 250)) ui.adb(['shell', 'input', 'swipe', '540', '900', '540', '1300', '900']);
    else ui.adb(['shell', 'input', 'swipe', '540', '1700', '540', '1100', '900']);
    await ui.sleep(700);
  }
  throw new Error(`could not show ${whats.join(' and ')} together`);
}

async function scrollTop() {
  for (let i = 0; i < 6; i += 1) {
    ui.swipeUp(600, 1900);
    await ui.sleep(300);
  }
  await ui.sleep(500);
}

/** Every screen seen while scrolling a list from top to bottom (one node list per screen). */
async function collectScreens(maxSwipes = 8) {
  await scrollTop();
  const screens = [];
  let lastSig = '';
  for (let i = 0; i <= maxSwipes; i += 1) {
    const nodes = ui.dump();
    const sig = nodes.map((n) => n.text).join('|');
    if (sig === lastSig) break;
    screens.push(nodes);
    lastSig = sig;
    ui.swipeUp(1700, 900);
    await ui.sleep(700);
  }
  await scrollTop();
  return screens;
}

/** For each fully visible row: its title and whether a "You" badge is inside it. */
function rowsWithBadges(nodes, rowTag) {
  const list = ui.find(nodes, 'market_list') || ui.find(nodes, 'history_list') || { y1: 0, y2: 99_999 };
  return ui.findAll(nodes, rowTag).filter((r) => r.y1 > list.y1 + 4 && r.y2 < list.y2 - 4).map((r) => {
    const inside = nodes.filter((n) => n !== r && n.x1 >= r.x1 && n.x2 <= r.x2 && n.y1 >= r.y1 && n.y2 <= r.y2);
    return { title: (inside.find((n) => n.text) || {}).text || '', you: inside.some((n) => n.id === 'you_badge') };
  });
}

/** History > Wallet: each fully visible row as { title, amount, when }. */
function creditRows(nodes) {
  const list = ui.find(nodes, 'history_list') || { y1: 0, y2: 99_999 };
  return ui.findAll(nodes, 'credit_row').filter((r) => r.y1 > list.y1 + 4 && r.y2 < list.y2 - 4).map((r) => {
    const inside = nodes.filter((n) => n !== r && n.x1 >= r.x1 && n.x2 <= r.x2 && n.y1 >= r.y1 && n.y2 <= r.y2);
    const pick = (id) => (inside.find((n) => n.id === id) || {}).text || '';
    const when = inside.find((n) => n.text && n.id !== 'credit_title' && n.id !== 'credit_amount');
    return { title: pick('credit_title'), amount: pick('credit_amount'), when: when ? when.text : '' };
  });
}

/** Chrome's first-run and notification prompts (fresh emulators only). */
async function dismissChromePrompts() {
  for (let i = 0; i < 6; i += 1) {
    const nodes = ui.dump();
    const button = ui.find(nodes, 'signin_fre_dismiss_button') || ui.find(nodes, 'Use without an account')
      || ui.find(nodes, 'No thanks') || ui.find(nodes, 'terms_accept') || ui.find(nodes, 'Accept & continue');
    if (!button) return;
    ui.tapAt(button.x, button.y);
    await ui.sleep(2500);
  }
}

/**
 * Waits until the app has sent its own sign-in page with this title to the browser. Chrome does not share web page
 * text with uiautomator on this emulator, so the debug build logs the page it sent; the words are unit-tested.
 */
async function waitForPage(title, timeout = 20_000) {
  try {
    return await waitUntil(`the "${title}" page`, () => ui.adb(['logcat', '-d', '-s', 'FastCompute:D']).includes(`Sign-in page sent: ${title}`), timeout, 1500);
  } catch {
    return null;
  }
}

/** The newest "Sign-in helper" port and state the debug build logged. */
function signInHelper() {
  const log = ui.adb(['logcat', '-d', '-s', 'FastCompute:D']);
  const ports = [...log.matchAll(/waiting on 127\.0\.0\.1:(\d+)/g)].map((m) => m[1]);
  const states = [...log.matchAll(/Sign-in state for tests: (\S+)/g)].map((m) => m[1]);
  return { port: ports[ports.length - 1], state: states[states.length - 1], ports: ports.map(Number) };
}

/** Opens an address in Chrome (the loopback helper lives inside the app, on the phone's 127.0.0.1). */
function openInChrome(url) {
  ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`, 'com.android.chrome']);
}

function setNetwork(on) {
  // Each part on its own: right after boot the emulator's "phone" service (mobile data) may not exist yet.
  for (const cmd of [`svc wifi ${on ? 'enable' : 'disable'}`, `svc data ${on ? 'enable' : 'disable'}`]) {
    try {
      ui.adb(['shell', cmd]);
    } catch (e) {
      console.log(`      (${cmd}: ${String(e.message).trim().split('\n').pop()})`);
    }
  }
}

/** Starts the seeded local test hub in a child process. Returns { hubUrl, appUid, secondUid, ids, sql(), close() }. */
async function startSeededHub() {
  const child = fork(path.join(__dirname, 'android-seed-hub.js'),
    ['--serve', '--port', String(PORT), '--user', APP_USER, '--second', SECOND_USER], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const relay = (stream) => stream.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => console.log(`      hub: ${l}`)));
  relay(child.stdout);
  relay(child.stderr);
  const pending = new Map();
  let nextId = 0;
  const ready = await new Promise((resolve, reject) => {
    child.on('message', (m) => {
      if (m && m.type === 'ready') resolve(m);
      else if (m && pending.has(m.id)) {
        const { ok, fail } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) fail(new Error(m.error));
        else ok(m.rows);
      }
    });
    child.once('exit', (code) => reject(new Error(`the test hub stopped (exit ${code})`)));
  });
  return {
    ...ready,
    sql: (text, params = [], { reloadApi = false } = {}) => new Promise((ok, fail) => {
      nextId += 1;
      pending.set(nextId, { ok, fail });
      child.send({ type: 'query', id: nextId, sql: text, params, reloadApi });
    }),
    close: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.disconnect();
      setTimeout(() => child.kill(), 5000).unref();
    }),
  };
}

/** History > Everyone (already open): one plain sentence per finished rental, grouped by day, IDs or chosen usernames. */
async function everyoneChecks(hub, activity) {
  const { nodes } = await ui.waitFor((ns) => ui.findAll(ns, 'everyone_row').length > 2, { timeout: 30_000 });
  check('"Everyone" starts with one simple line about names',
    ui.textOf(nodes, 'everyone_intro') === 'What people did on FastCompute. Names stay hidden unless someone chooses to show one.',
    ui.textOf(nodes, 'everyone_intro'));
  shot('09-history-everyone.png');
  const everyoneScreens = await collectScreens();
  const everyone = everyoneScreens.flat();
  const sentences = [...new Set(texts(everyone, 'everyone_sentence'))];
  const who = '(You|Renter #\\w{4}|[A-Za-z0-9_]{3,20})';
  const sentenceRe = new RegExp(`^${who} (rented .+ from (you|Host #\\w{4}|[A-Za-z0-9_]{3,20})( for .+)?|asked .+ for .+, (but .+|then canceled))\\.$`);
  check('"Everyone" shows all finished rentals of the last 7 days, one plain sentence each',
    sentences.length === activity.history.length && sentences.every((t) => sentenceRe.test(t)),
    `${sentences.length} rows (hub ${activity.history.length}): ${sentences.filter((t) => !sentenceRe.test(t)).join(' | ') || sentences.slice(0, 3).join(' | ')}`);
  check('other people keep their IDs ("Renter #9C2B rented ... from Host #30BB for ...")',
    sentences.some((t) => /^Renter #\w{4} rented .+ from Host #\w{4} for (about )?\d+ (minutes?|hours?|days?)\.$/.test(t)), sentences.join(' | '));
  check('my own rows say "You" or "you"', sentences.some((t) => /^You rented /.test(t)) && sentences.some((t) => / from you for /.test(t)),
    sentences.filter((t) => /\b[Yy]ou\b/.test(t)).join(' | '));
  check('a refused request is one plain sentence too', sentences.some((t) => /, but (the host said no|you said no)\.$/.test(t)),
    sentences.filter((t) => / but /.test(t)).join(' | '));
  check('rows are grouped Today / Yesterday / Earlier',
    ui.find(everyone, 'everyone_today') && (ui.find(everyone, 'everyone_yesterday') || ui.find(everyone, 'everyone_earlier')),
    ['everyone_today', 'everyone_yesterday', 'everyone_earlier'].filter((t) => ui.find(everyone, t)).join(', '));
  check('no extra labels: no badges, end reasons or "Ended ..." lines',
    !ui.find(everyone, 'history_row') && !ui.find(everyone, 'you_badge') && !ui.find(everyone, /^Ended /) && !ui.find(everyone, 'activity_detail'));
  if (hub.ids?.carolName) {
    check('a username someone chose shows instead of their ID', sentences.some((t) => t.includes(` from ${hub.ids.carolName} `)),
      sentences.filter((t) => t.includes(hub.ids.carolName)).join(' | ') || 'not shown');
  }
  fs.writeFileSync(path.join(OUT, 'everyone-sentences.txt'), sentences.join('\n'));
}

/**
 * --names: only the screens changed for hub v10 (shorter than the full run, for a busy PC): Market (no parts, the
 * storage price, usernames), History > Everyone and Me > "Show a username instead of my ID".
 */
async function namesRun(hub, api) {
  ui.adb(['shell', 'pm', 'clear', PKG]);
  ui.adb(['shell', 'am', 'force-stop', 'com.android.chrome']);
  ui.adb(['shell', 'settings', 'put', 'secure', 'immersive_mode_confirmations', 'confirmed']);
  await startFreshApp();
  let { nodes } = await openDeveloper();
  if (ui.textOf(nodes, 'dev_hub_url') !== DEVICE_HUB_URL) {
    tapNow('dev_hub_url');
    await ui.sleep(500);
    ui.clearField(60);
    ui.typeText(DEVICE_HUB_URL);
    await ui.sleep(500);
  }
  tapNow('dev_use_local');
  await ui.waitFor((ns) => /Local test hub/.test(ui.textOf(ns, 'dev_hub_now') || ''), { timeout: 30_000 });
  await devLogin(APP_USER);
  await ui.waitFor((ns) => ui.find(ns, 'sharing_row'), { timeout: 90_000 });
  shot('04-market-sharing.png');
  const market = (await collectScreens()).flat();
  check('no "Share a part" leftovers on the Market (whole PCs, GPUs and storage only)',
    !ui.find(market, / part\b|^Memory: |^CPU cores: /), texts(market, 'sharing_what').join(' | '));
  check('storage is priced per GB per copy, now and every 30 days', ui.find(market, STORAGE_PRICE), texts(market, /per GB/).join(' | '));
  if (hub.ids?.carolName) {
    check('a host who chose a username shows it instead of the ID (hub v10)',
      texts(market, /^[A-Za-z0-9_]{3,20}$/).includes(hub.ids.carolName), texts(market, /^Host #|^[A-Za-z0-9_]{3,20}$/).slice(0, 10).join(' | '));
  }
  ({ nodes } = await scrollTo(STORAGE_PRICE));
  shot('05-market-storage.png');
  await scrollTop();
  const activity = await api.rpc(APP_USER, 'market_activity', { p_limit: 100 });
  tapNow('tab_history');
  await ui.waitFor('seg_everyone', { timeout: 30_000 });
  tapNow('seg_everyone');
  await everyoneChecks(hub, activity);
  tapNow('tab_me');
  await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === APP_USER, { timeout: 30_000 });
  shot('13-me.png');
  const meAll = (await collectScreens()).flat();
  await usernameChecks(hub, api, meAll);
}

/**
 * Me > "Show a username instead of my ID" (hub v10): off by default (others see an ID), a taken username gets the hub's
 * own words, a new one is saved on the hub, and turning it off removes it. Older hubs: the option is hidden.
 */
async function usernameChecks(hub, api, meAll) {
  if (!hub.ids?.carolName) {
    check('Me hides "Show a username instead of my ID" on hubs before v10', !ui.find(meAll, 'public_name_card'));
    return;
  }
  const profileName = async () => (await api.rpc(APP_USER, 'ensure_profile')).public_name ?? null;
  await scrollTop();
  let { nodes } = await scrollTo('public_name_switch');
  check('Me offers "Show a username instead of my ID" (off: others see an ID)',
    ui.find(nodes, 'Show a username instead of my ID') && ui.textOf(nodes, 'public_name_now') === 'Others see an ID like Host #30BB, not your name.'
      && !ui.find(nodes, 'public_name_field'),
    ui.textOf(nodes, 'public_name_now'));
  tapNow('public_name_switch');
  ({ nodes } = await ui.waitFor('public_name_field', { timeout: 10_000 }));
  check('turning it on shows a username box that says not to use the real name',
    ui.textOf(nodes, 'public_name_hint') === '3 to 20 letters, numbers or _. Do not use your real name.', ui.textOf(nodes, 'public_name_hint'));
  shot('13b-me-username.png');
  // Someone else has this username (another case): the hub says no, and the app shows the hub's own words.
  const taken = hub.ids.carolName.toLowerCase();
  let hubSaid = '';
  try {
    await api.rpc('Dave Renter', 'set_public_name', { p_name: taken });
    await api.rpc('Dave Renter', 'set_public_name', { p_name: '' });
  } catch (e) {
    hubSaid = String(e.message).replace(/^\d+ /, '');
  }
  tapNow('public_name_field');
  await ui.sleep(500);
  ui.clearField(30);
  ui.typeText(taken);
  await ui.sleep(400);
  ui.key('KEYCODE_ENTER');
  ({ nodes } = await ui.waitFor('public_name_error', { timeout: 20_000 }));
  check('a username someone else has: the app shows the hub\'s words', hubSaid && ui.textOf(nodes, 'public_name_error') === hubSaid,
    `${ui.textOf(nodes, 'public_name_error')} (hub: ${hubSaid || 'it accepted the name'})`);
  shot('13c-me-username-taken.png');
  tapNow('public_name_field');
  await ui.sleep(500);
  ui.clearField(30);
  ui.typeText('Sky_Rider7');
  await ui.sleep(400);
  ui.key('KEYCODE_ENTER');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'public_name_now') === 'Others see you as Sky_Rider7.', { timeout: 20_000 }));
  const saved = await profileName();
  check('Save: the hub has the username and Me says "Others see you as ..."', saved === 'Sky_Rider7', `hub: ${saved}`);
  shot('13d-me-username-saved.png');
  ({ nodes } = await scrollTo('public_name_switch'));
  tapNow('public_name_switch');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'public_name_now') === 'Others see an ID like Host #30BB, not your name.', { timeout: 20_000 }));
  const cleared = await profileName();
  check('turning it off removes the username (others see the ID again)', cleared === null && !ui.find(nodes, 'public_name_field'), `hub: ${cleared}`);
}

/** The full check: every screen, ads, accounts, offline and the Google sign-in plumbing. */
async function fullRun(hub, api, hubUrl) {
  // ------------------------------------------------------------------ start fresh
  ui.adb(['shell', 'pm', 'clear', PKG]);
  // Test device setup: free memory (the emulator's Chrome is only needed for the sign-in checks), make sure the
  // network is on, and turn off Android's one-time "Viewing full screen" hint (it covers the first full-screen ad).
  ui.adb(['shell', 'am', 'force-stop', 'com.android.chrome']);
  // A slow emulator's launcher can sit in an invisible "isn't responding" dialog that takes every tap: reset it.
  ui.adb(['shell', 'am force-stop com.google.android.apps.nexuslauncher; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null']);
  setNetwork(true);
  ui.adb(['shell', 'settings', 'put', 'secure', 'immersive_mode_confirmations', 'confirmed']);
  ui.adb(['logcat', '-c']);

  // ------------------------------------------------------------------ 01 sign-in screen
  let { nodes } = await startFreshApp();
  check('sign-in screen shows "Sign in with Google"', ui.find(nodes, 'Sign in with Google'));
  check('a fresh phone has no "Continue as" buttons', !ui.find(nodes, 'continue_as'));
  check('Google sign-in is set up in this build', !ui.find(nodes, 'google_not_set_up'));
  shot('01-signin.png');

  // ------------------------------------------------------------------ 02 developer screen + test login
  ({ nodes } = await openDeveloper());
  shot('02-developer.png');
  if (ui.textOf(nodes, 'dev_hub_url') !== DEVICE_HUB_URL) {
    tapNow('dev_hub_url');
    await ui.sleep(500);
    ui.clearField(60);
    ui.typeText(DEVICE_HUB_URL);
    await ui.sleep(500);
  }
  tapNow('dev_use_local');
  ({ nodes } = await ui.waitFor((ns) => /Local test hub/.test(ui.textOf(ns, 'dev_hub_now') || '')));
  check('developer screen switches to the local test hub', true);
  await devLogin(APP_USER);
  ({ nodes } = await ui.waitFor('tab_market', { timeout: 40_000 }));
  check('test login signs in and opens Market', true);
  check('the bottom bar is Market | History | Wallet | Me',
    ['tab_market', 'tab_history', 'tab_wallet', 'tab_me'].every((t) => ui.find(nodes, t))
      && ['tab_market', 'tab_history', 'tab_wallet', 'tab_me'].map((t) => ui.find(nodes, t).x).every((x, i, a) => i === 0 || x > a[i - 1]));

  // ------------------------------------------------------------------ 03 requests for you (Bonus hours): No, then Yes
  const aliasOf = (rentalId) => crypto.createHash('md5').update(`renter:${rentalId}`).digest('hex').slice(0, 4).toUpperCase();
  const frankId = hub.ids?.frankRequest?.rental_id;
  const ginaId = hub.ids?.ginaRequest?.rental_id;
  ({ nodes } = await ui.waitFor((ns) => ui.findAll(ns, 'request_card').length === 2, { timeout: 40_000 }));
  check('"Requests for you" is at the top of Market with 2 requests',
    ui.textOf(nodes, 'requests_title') === 'Requests for you (2)' && ui.find(nodes, 'Someone wants to use your computer with Bonus hours. Say yes or no.')
      && ui.find(nodes, 'requests_title').y < ui.find(nodes, 'request_card').y,
    texts(nodes, 'request_title').join(' | '));
  const timeLeft = texts(nodes, 'request_time_left');
  check('each request shows the time left to answer', timeLeft.length === 2 && timeLeft.every((t) => /^\d+ min left$/.test(t)), timeLeft.join(' | '));
  check('each request has Yes and No', ui.findAll(nodes, 'request_yes').length === 2 && ui.findAll(nodes, 'request_no').length === 2);
  check('requests say who asks, with aliases only',
    texts(nodes, 'request_title').every((t) => /^Renter #\w{4} wants to use your computer \(Host #\w{4}\)$/.test(t)), texts(nodes, 'request_title').join(' | '));
  shot('03-market-requests.png');
  // uiautomator cannot read the number Material draws on a tab badge: look for the badge's amber (#d29922) pixels
  // on the Market tab in the screenshot instead (0 without a badge).
  const AMBER = [210, 153, 34];
  const marketTab = ui.find(nodes, 'tab_market');
  const badgePixels = marketTab ? ui.countColor(path.join(OUT, '03-market-requests.png'), marketTab, AMBER) : 0;
  check('the Market tab shows a badge while requests wait', badgePixels > 200, `${badgePixels} badge pixels on the Market tab`);
  const firstTitle = texts(nodes, 'request_title')[0] || '';
  const noId = [frankId, ginaId].find((id) => id && firstTitle.includes(`#${aliasOf(id)} `));
  const yesId = [frankId, ginaId].find((id) => id && id !== noId);
  tapNow('request_no');
  ({ nodes } = await ui.waitFor((ns) => ui.findAll(ns, 'request_card').length === 1, { timeout: 30_000 }));
  let rows = noId ? await hub.sql('select state, end_reason from rentals where id = $1', [noId]) : [];
  check('No: the request goes away and the hub says "denied"', rows[0]?.state === 'denied' && rows[0]?.end_reason === 'host_denied',
    `${rows[0]?.state} / ${rows[0]?.end_reason}`);
  tapNow('request_yes');
  ({ nodes } = await ui.waitFor((ns) => !ui.find(ns, 'request_card'), { timeout: 30_000 }));
  rows = yesId ? await hub.sql('select state, pay_with from rentals where id = $1', [yesId]) : [];
  check('Yes: the request goes away and the rental starts on the hub', ['starting', 'active'].includes(rows[0]?.state) && rows[0]?.pay_with === 'cash_hours',
    `${rows[0]?.state} / ${rows[0]?.pay_with}`);
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'sharing_row') && !ui.find(ns, 'requests_title'), { timeout: 30_000 }));
  shot('03b-market-requests-answered.png');
  const tabAfter = ui.find(nodes, 'tab_market');
  const pixelsAfter = tabAfter ? ui.countColor(path.join(OUT, '03b-market-requests-answered.png'), tabAfter, AMBER) : -1;
  check('no requests left: the badge is gone', pixelsAfter >= 0 && pixelsAfter < 20, `${pixelsAfter} badge pixels on the Market tab`);

  // ------------------------------------------------------------------ 04-06 market: Sharing now / Renting now
  check('Market has no number boxes or filters', !['stat_hosts', 'stat_cores', 'stat_ram', 'filter_all', 'filter_gpu'].some((t) => ui.find(nodes, t)));
  check('"Sharing now" lists hosts with what they share', ui.find(nodes, 'sharing_title') && ui.findAll(nodes, /^Host #/).length > 0,
    texts(nodes, 'sharing_what').slice(0, 4).join(' | '));
  check('prices are in credits only', ui.findAll(nodes, /credits per (hour|GB per copy now and every 30 days)$/).length > 0 && !ui.find(nodes, /platform \/|cash \//i),
    texts(nodes, 'sharing_price').slice(0, 3).join(' | '));
  const badges = ui.findAll(nodes, 'recommended_badge').length;
  check('the most trusted rows have a Recommended badge', badges >= 1 && badges <= 3, `${badges} on screen`);
  shot('04-market-sharing.png');
  ({ nodes } = await scrollTo(STORAGE_PRICE));
  check('storage is priced per GB per copy, now and every 30 days', ui.find(nodes, STORAGE_PRICE), texts(nodes, /per GB/).join(' | '));
  shot('05-market-storage.png');
  ({ nodes } = await scrollTo('renting_row'));
  const activity = await api.rpc(APP_USER, 'market_activity', { p_limit: 30 });
  const renting = texts(nodes, / (is|are) using /);
  check('"Renting now" shows who rents what from whom', renting.length > 0, `${renting.slice(0, 3).join(' | ')} (hub: ${activity.renting.length})`);
  const marketScreens = await collectScreens();
  const market = marketScreens.flat();
  const rentingAll = [...new Set(texts(market, / (is|are) using | asked to use /))];
  check('my own rentals read "You are using" and "is using your computer"',
    rentingAll.some((t) => /^You are using Host #/.test(t)) && rentingAll.some((t) => /^Renter #\w+ is using your computer \(Host #\w+\)$/.test(t)),
    rentingAll.join(' | '));
  check('the request I said yes to is now "using your computer"',
    yesId && rentingAll.some((t) => t.startsWith(`Renter #${aliasOf(yesId)} is using your computer`)), yesId ? `Renter #${aliasOf(yesId)}` : 'no id');
  check('my own Bonus-hours request says it waits for the host',
    rentingAll.some((t) => /^You asked to use Host #\w+$/.test(t)) && ui.find(market, /· waiting for the host to say yes$/));
  check('other people\'s rentals show aliases only', rentingAll.some((t) => /^Renter #\w+ is using Host #\w+$/.test(t)));
  check('hosts that take Bonus hours say so', ui.find(market, 'takes_cash_hours'), `${ui.findAll(market, 'takes_cash_hours').length} rows`);
  const rentingBadges = marketScreens.flatMap((s) => rowsWithBadges(s, 'renting_row'));
  check('rows that involve me have a You badge (and only those)',
    rentingBadges.some((r) => r.you) && rentingBadges.every((r) => r.you === /^You |your computer/.test(r.title)),
    rentingBadges.map((r) => `${r.you ? '[You] ' : ''}${r.title}`).join(' | '));
  check('Market shows only "Sharing now" and "Renting now"',
    ui.find(market, 'sharing_title') && ui.find(market, 'renting_title') && !ui.find(market, 'history_title') && !ui.find(market, 'history_row'));
  check('no "Share a part" leftovers on the Market (whole PCs, GPUs and storage only)',
    !ui.find(market, / part\b|^Memory: |^CPU cores: /), texts(market, 'sharing_what').join(' | '));
  if (hub.ids?.carolName) {
    check('a host who chose a username shows it instead of the ID (hub v10)',
      texts(market, /^[A-Za-z0-9_]{3,20}$/).includes(hub.ids.carolName), `${hub.ids.carolName}: ${texts(market, /^Host #|^[A-Za-z0-9_]{3,20}$/).slice(0, 8).join(' | ')}`);
  }
  ({ nodes } = await scrollTo('renting_row'));
  shot('06-market-renting.png');
  await scrollTop();

  // ------------------------------------------------------------------ 07-09 history tab
  tapNow('tab_history');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'mine_now_title') || ui.find(ns, 'history_row') || ui.find(ns, 'history_empty'), { timeout: 30_000 }));
  const mineSeg = ui.find(nodes, 'seg_mine');
  check('History opens on "My rentals"', mineSeg && mineSeg.selected === 'true' && ui.find(nodes, 'seg_credits') && ui.find(nodes, 'seg_everyone'));
  check('the History choices are My rentals | Wallet | Everyone', ['My rentals', 'Wallet', 'Everyone'].every((t) => ui.find(nodes, t)));
  const mineAct = await api.rpc(APP_USER, 'market_activity', { p_limit: 100, p_mine: true });
  const mineScreens = await collectScreens();
  const mineNow = [...new Map(mineScreens.flatMap((s) => rowsWithBadges(s, 'renting_row')).map((r) => [r.title, r])).values()];
  const mineDone = [...new Map(mineScreens.flatMap((s) => rowsWithBadges(s, 'history_row')).map((r) => [r.title, r])).values()];
  const mineAll = mineScreens.flat();
  const mineRows = mineDone.length;
  check('"My rentals" shows my rentals now (waiting and running) and the finished ones (p_mine)',
    mineNow.length === mineAct.renting.length && mineRows === mineAct.history.length && mineDone.some((r) => /^You used/.test(r.title))
      && mineDone.some((r) => /used your computer/.test(r.title)),
    `now ${mineNow.length} (hub ${mineAct.renting.length}), finished ${mineRows} (hub ${mineAct.history.length})`);
  check('waiting: "waiting for the host to say yes" and "Pays with Bonus hours"',
    ui.find(mineAll, /^You asked to use Host #\w+$/) && ui.find(mineAll, /· waiting for the host to say yes$/) && ui.find(mineAll, 'Pays with Bonus hours'));
  check('refused: "the host said no" (and "you said no" for the request I refused)',
    ui.find(mineAll, /· the host said no$/) && ui.find(mineAll, /· you said no$/), texts(mineAll, /said no$/).join(' | '));
  const used = mineAct.history.find((r) => r.pay_with === 'cash_hours' && r.state === 'ended');
  check('paid with Bonus hours: hours used instead of credits', used && ui.find(mineAll, 'Paid with Bonus hours · 0.42 hours used'),
    texts(mineAll, 'pay_line').join(' | '));
  const reasons = texts(mineAll, / · (you stopped it|the renter stopped it|the host stopped sharing|you ran out of credits|the host said no|you said no|it ended)$/);
  check('each finished row says what and why it ended', new Set(reasons).size >= mineRows - 1, [...new Set(reasons)].join(' | '));
  ({ nodes } = await scrollTo('mine_finished_title'));
  shot('07-history-mine.png');
  await scrollTop();

  tapNow('seg_credits');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'credit_row'), { timeout: 20_000 }));
  shot('08-history-wallet.png');
  const creditList = [...new Map((await collectScreens()).flatMap(creditRows).map((r) => [`${r.title}|${r.amount}|${r.when}`, r])).values()];
  const creditTitles = creditList.map((r) => r.title);
  const amounts = creditList.map((r) => r.amount);
  check('"Wallet" history explains each change in plain words',
    creditTitles.includes('Welcome gift') && creditTitles.includes('Rented a computer') && creditTitles.includes('Earned from sharing'),
    creditList.map((r) => `${r.title} ${r.amount}`).join(' | '));
  check('changes have a sign and a date', amounts.includes('+200') && amounts.some((a) => /^-\d/.test(a)) && ui.find(nodes, /^Today, /));
  const hourRows = (await api.rpc(APP_USER, 'list_ledger', { p_limit: 500 })).filter((l) => l.currency === 'cash_hours');
  const rowWith = (amount) => creditList.find((r) => r.amount === amount) || {};
  check('Bonus hours spent show as hours ("-0.42 Bonus hours")',
    hourRows.some((l) => l.reason === 'rent' && l.delta_micro < 0) && rowWith('-0.42 Bonus hours').title === 'Rented memory',
    `${hourRows.map((l) => `${l.reason} ${l.delta_micro}`).join(', ')} (milli-hours on the hub)`);
  check('a backup bonus shows as "Backup bonus +0.25 Bonus hours"',
    hourRows.some((l) => l.reason === 'backup_bonus' && l.delta_micro === 250) && rowWith('+0.25 Bonus hours').title === 'Backup bonus',
    `${rowWith('+0.25 Bonus hours').title || 'no +0.25 row'}`);

  tapNow('seg_everyone');
  await everyoneChecks(hub, activity);
  tapNow('seg_mine');
  await ui.sleep(800);

  // ------------------------------------------------------------------ 10-13 wallet
  tapNow('tab_wallet');
  ({ nodes } = await ui.waitFor((ns) => /\d/.test(ui.textOf(ns, 'platform_balance') || ''), { timeout: 30_000 }));
  let overview = await api.rpc(APP_USER, 'account_overview');
  const before = credits(overview.profile.credits_micro);
  check('Wallet shows my credits from the hub', num(ui.textOf(nodes, 'platform_balance')) === before,
    `${ui.textOf(nodes, 'platform_balance')} (hub: ${before})`);
  check('ad area says no fee', /^\+50 credits - you keep all 50, no fee$/.test(ui.textOf(nodes, 'ad_no_fee') || ''), ui.textOf(nodes, 'ad_no_fee'));
  const block = ui.find(nodes, 'platform_block');
  const feeTexts = nodes.filter((n) => /\d+(\.\d+)?% fee/.test(n.text || '') && block && n.y >= block.y1 && n.y <= block.y2);
  check('no "% fee" text near the ad button', feeTexts.length === 0, feeTexts.map((n) => n.text).join(' | '));
  shot('10-wallet.png');
  ({ nodes } = await scrollTo('fee_note'));
  const prof = overview.profile;
  check('Wallet shows my Bonus hours from the hub', num(ui.textOf(nodes, 'cash_hours')) === Math.floor(Number(prof.cash_hours) * 100) / 100,
    `${ui.textOf(nodes, 'cash_hours')} (hub: ${prof.cash_hours})`);
  const meter = `${credits(prof.cash_progress_micro)} of ${credits(prof.cash_hour_micro)} credits to your next free Bonus hour`;
  check('a meter shows the credits to the next free Bonus hour', ui.find(nodes, 'cash_hour_meter') && ui.textOf(nodes, 'cash_hour_progress') === meter,
    ui.textOf(nodes, 'cash_hour_progress'));
  check('one simple line explains Bonus hours', ui.textOf(nodes, 'cash_hours_rule') === 'Every 500 credits you earn by sharing = 1 free Bonus hour.',
    ui.textOf(nodes, 'cash_hours_rule'));
  check('one fee line at the bottom', ui.textOf(nodes, 'fee_note') === 'When someone rents, the host gets 50% of the credits.', ui.textOf(nodes, 'fee_note'));
  check('no Cash credits or test-buy buttons', !['cash_block', 'buy_100', 'buy_500', 'buy_1000'].some((t) => ui.find(nodes, t)));
  shot('11-wallet-cash-hours.png');
  await scrollTop();

  let adDone = false;
  if (!args.includes('--skip-ad')) {
    ({ nodes } = await ui.waitFor((ns) => {
      const b = ui.find(ns, 'watch_ad');
      return b && b.enabled !== 'false' && /Watch a short ad/.test(ui.textOf(ns, 'ad_status') || '');
    }, { timeout: 90_000 }));
    check('a test ad is loaded in advance', true, ui.textOf(nodes, 'ad_status'));
    tapNow('watch_ad');
    await waitUntil('the ad opens', () => /AdActivity/.test(topActivity()), 30_000);
    await ui.sleep(4000);
    shot('10-test-ad.png', { audit: false });
    await waitUntil('AdMob grants the reward', () => /reward earned/.test(ui.adb(['logcat', '-d', '-s', 'FastComputeAds:D'])), 150_000, 2000);
    check('AdMob test ad played and granted the reward', true);
    await waitUntil('the ad closes', async () => {
      if (!/AdActivity/.test(topActivity())) return true;
      await dismissSystemDialogs();
      ui.key('KEYCODE_BACK');
      await ui.sleep(2500);
      return !/AdActivity/.test(topActivity());
    }, 120_000, 500);
    await ui.sleep(1500);
    await dismissSystemDialogs();
    ({ nodes } = await ui.waitFor((ns) => num(ui.textOf(ns, 'platform_balance')) === before + 50, { timeout: 30_000 }));
    check('the full +50 credits were added (no fee)', true, `${before} -> ${ui.textOf(nodes, 'platform_balance')}`);
    check('the ad asks AdMob for non-personalized ads (npa=1), as the Terms say',
      /non-personalized test ad \(npa=1\)/.test(ui.adb(['logcat', '-d', '-s', 'FastComputeAds:D'])));
    ({ nodes } = await ui.waitFor((ns) => /^Next ad in [1-5]:\d\d$/.test(ui.textOf(ns, 'ad_status') || '')));
    check('countdown "Next ad in" appears', true, ui.textOf(nodes, 'ad_status'));
    check('Watch an ad button is disabled during the wait', ui.find(nodes, 'watch_ad').enabled === 'false');
    shot('11-wallet-after-ad.png');
    adDone = true;

    // A second claim (as the same user, straight to the hub) is refused until the wait is over.
    const again = new HubApi(hubUrl);
    const second = await again.rpc(APP_USER, 'claim_ad_reward');
    const waitMs = Date.parse(second.next_ad_at) - Date.now();
    check('hub refuses a second claim during the 5 minute wait',
      second.ok === false && waitMs > 0 && credits(second.credits_micro) === before + 50,
      `ok=${second.ok}, next ad in ${Math.round(waitMs / 1000)} s, credits ${credits(second.credits_micro)}`);

    // Shorten the wait in the test database: the button comes back when the hub's time is reached.
    await hub.sql(`update profiles set next_ad_at = now() + interval '45 seconds' where id = $1`, [hub.appUid]);
    tapNow('Refresh');
    ({ nodes } = await ui.waitFor((ns) => /^Next ad in 0:[0-4]\d$/.test(ui.textOf(ns, 'ad_status') || ''), { timeout: 40_000 }));
    check('countdown follows the hub time', true, ui.textOf(nodes, 'ad_status'));
    ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'watch_ad')?.enabled !== 'false', { timeout: 90_000 }));
    check('Watch an ad is enabled again after the wait', true, ui.textOf(nodes, 'ad_status'));
  }

  ({ nodes } = await scrollTo('open_credits'));
  tapNow('open_credits');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'credit_row') && ui.find(ns, 'seg_credits')?.selected === 'true', { timeout: 20_000 }));
  check('"See your wallet history" opens History > Wallet', true);
  if (adDone) {
    check('the ad shows in Credits as "Watched an ad +50"',
      texts(nodes, 'credit_title').includes('Watched an ad') && texts(nodes, 'credit_amount').includes('+50'),
      texts(nodes, 'credit_title').slice(0, 3).join(' | '));
  }
  shot('12-history-after-ad.png');
  tapNow('seg_mine');
  await ui.sleep(500);

  // ------------------------------------------------------------------ 13-15 me
  // Google accounts have an HTTPS profile picture; give the test user Google's default one.
  await hub.sql('update profiles set avatar_url = $2 where id = $1', [hub.appUid, 'https://lh3.googleusercontent.com/a/default-user=s96-c']);
  overview = await api.rpc(APP_USER, 'account_overview');
  const p = overview.profile;
  tapNow('tab_me');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === APP_USER, { timeout: 20_000 }));
  check('Me shows name and e-mail', ui.textOf(nodes, 'profile_email') === p.email, ui.textOf(nodes, 'profile_email'));
  ({ nodes } = await ui.waitFor('Profile picture', { timeout: 20_000 }).catch(() => ({ nodes: ui.dump() })));
  check('Me loads the profile picture over HTTPS', ui.find(nodes, 'Profile picture'));
  const aliceCredits = num(ui.textOf(nodes, 'me_platform'));
  check('Me shows my credits and Bonus hours (no Cash credits)',
    aliceCredits === credits(p.credits_micro) && num(ui.textOf(nodes, 'me_cash_hours')) === Math.floor(Number(p.cash_hours) * 100) / 100
      && !ui.find(nodes, 'me_cash'),
    `${ui.textOf(nodes, 'me_platform')} credits, ${ui.textOf(nodes, 'me_cash_hours')} Bonus hours (hub ${credits(p.credits_micro)}, ${p.cash_hours})`);
  ({ nodes } = await scrollToAll(['me_trust', 'trust_minipc', 'trust_storage']));
  check('Me shows the Trust Score (overall and per kind)',
    num(ui.textOf(nodes, 'me_trust')) === p.trust && ['trust_minipc', 'trust_gpu', 'trust_storage'].every((t) => ui.find(nodes, t)),
    `${ui.textOf(nodes, 'me_trust')} (hub ${p.trust})`);
  shot('13-me.png');
  const meAll = (await collectScreens()).flat();
  check('"My rentals" shows my waiting Bonus-hours request and what I rent now',
    ui.find(meAll, 'Waiting for the host to say yes') && ui.find(meAll, 'Pays with Bonus hours') && ui.find(meAll, /^Paid so far: [\d.,]+ credits$/),
    texts(meAll, 'rental_pay').join(' | '));
  check('the rental I said yes to is paid with Bonus hours (I get Trust Score)', ui.find(meAll, /Paid with Bonus hours · you get Trust Score/));
  const notice = texts(meAll, 'quit_notice');
  let leaveAt = null;
  try {
    const tz = ui.adb(['shell', 'getprop', 'persist.sys.timezone']).trim() || 'UTC';
    const quitAt = ((await api.rpc(APP_USER, 'account_overview', {})).renting || []).map((r) => r.quit_at).find(Boolean);
    if (quitAt) leaveAt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).format(new Date(quitAt)).replace('\u202f', ' ');
  } catch (e) {
    console.log(`      (could not work out the leave time: ${e.message})`);
  }
  check('the host\'s notice says when they leave (phone time), that the PC moves if a host is free, and whose price counts then',
    notice.some((t) => /^Host #\w{4} is leaving at \d{1,2}:\d\d [AP]M\. Your PC moves to another host by itself if one is free\. Then that PC's own price counts\.$/.test(t)
      && (!leaveAt || t.includes(` at ${leaveAt}.`))),
    `${notice.join(' | ') || 'no notice'} (hub: ${leaveAt || '?'})`);
  const trustReasons = texts(meAll, 'trust_event_reason');
  check('Trust Score changes are explained in plain words',
    trustReasons.includes('Stopped sharing with short notice') && trustReasons.includes('Stopped sharing without notice'), trustReasons.join(' | '));
  ({ nodes } = await scrollTo('hosting_card'));
  check('"My sharing" shows my computer and who uses it now', ui.find(nodes, 'sharing_card') || ui.find(nodes, 'hosting_title'),
    texts(nodes, /^Renter #/).join(', '));
  check('no request cards or Accept / Deny buttons on Me', !['request_card', 'request_yes', 'request_no', 'request_accept', 'my_history_title'].some((t) => ui.find(meAll, t)));
  shot('14-me-sharing.png');
  await usernameChecks(hub, api, meAll);
  ({ nodes } = await scrollTo('open_history'));
  tapNow('open_history');
  // My rentals opens with "Now" first; the finished ones follow below it.
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'seg_mine')?.selected === 'true' && (ui.find(ns, 'mine_now_title') || ui.find(ns, 'history_row')), { timeout: 20_000 }));
  ({ nodes } = await scrollTo('mine_finished_title'));
  check('"See my finished rentals" opens History > My rentals', ui.find(nodes, 'mine_finished_title'));
  tapNow('tab_me');
  ({ nodes } = await ui.waitFor('profile_name', { timeout: 20_000 }));

  // ------------------------------------------------------------------ 15-19 accounts: add, switch, remove, sign out
  ({ nodes } = await scrollTo('sign_out'));
  check('Accounts card lists this account as "Using now"',
    ui.findAll(nodes, 'account_current').length === 1 && ui.find(nodes, 'using_now') && !ui.find(nodes, 'account_row'),
    texts(nodes, 'account_name').join(', '));
  check('"Add another account" is there', ui.find(nodes, 'add_account') && ui.find(nodes, 'add_account').enabled !== 'false');
  // (the note sits under "Sign out"; the Terms and licenses rows below it can leave it just off screen)
  if (!ui.find(nodes, 'accounts_note')) ({ nodes } = await scrollTo('accounts_note'));
  check('the card says switching or signing out only changes this phone',
    ui.textOf(nodes, 'accounts_note') === 'Switching or signing out only changes this phone. Rentals started on a PC keep running.',
    ui.textOf(nodes, 'accounts_note'));
  shot('15-me-accounts.png');
  await scrollTop();
  ({ nodes } = await openDeveloper('screen_title'));
  check('Developer says who is signed in', /Signed in as Alice Test/.test(ui.textOf(nodes, 'dev_signed_in') || ''), ui.textOf(nodes, 'dev_signed_in'));
  await devLogin(SECOND_USER);
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === SECOND_USER && /\d/.test(ui.textOf(ns, 'me_platform') || ''), { timeout: 30_000 }));
  const benCredits = num(ui.textOf(nodes, 'me_platform'));
  check('a second account is added and used at once (its own credits and Bonus hours)',
    benCredits === 1234.5 && ui.textOf(nodes, 'me_cash_hours') === '0.75',
    `${ui.textOf(nodes, 'profile_name')}: ${ui.textOf(nodes, 'me_platform')} credits, ${ui.textOf(nodes, 'me_cash_hours')} Bonus hours`);
  ({ nodes } = await scrollTo('sign_out'));
  check('both accounts are saved, the new one is "Using now"',
    ui.findAll(nodes, 'account_row').length === 1 && ui.textOf(nodes, 'account_current').includes(SECOND_USER),
    texts(nodes, 'account_name').join(', '));
  shot('16-me-two-accounts.png');

  tapNow('tab_history');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'history_row') || ui.find(ns, 'history_empty'), { timeout: 20_000 }));
  const benTitles = texts(nodes, / used /);
  check('History shows the second account\'s own rentals', benTitles.length === 1 && /^You used Host #/.test(benTitles[0]),
    benTitles.join(' | '));
  tapNow('tab_me');
  ({ nodes } = await scrollTo('account_row'));
  // One tap switches (a second quick tap could land on whatever moves under the finger).
  tapNow('account_row');
  // The list keeps its place (the Accounts card); the name and balance are at the top.
  await waitUntil('the switch', () => ui.find(ui.dump(), 'account_current') && /Alice/.test(ui.textOf(ui.dump(), 'account_current') || ''), 20_000)
    .catch(() => null);
  await scrollTop();
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === APP_USER && /\d/.test(ui.textOf(ns, 'me_platform') || ''), { timeout: 30_000 }));
  check('tapping an account switches to it (name and balance change)',
    num(ui.textOf(nodes, 'me_platform')) !== benCredits && num(ui.textOf(nodes, 'me_platform')) >= aliceCredits,
    `${ui.textOf(nodes, 'profile_name')}: ${ui.textOf(nodes, 'me_platform')} (was ${SECOND_USER}: ${benCredits})`);
  tapNow('tab_history');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'mine_now_title') && ui.find(ns, /^You asked to use Host #\w+$/), { timeout: 20_000 })
    .catch(() => ({ nodes: ui.dump() })));
  check('History follows the switch (my own waiting request, not the second account\'s rows)',
    ui.find(nodes, /^You asked to use Host #\w+$/) && !ui.find(nodes, 'history_empty'), texts(nodes, 'activity_detail').join(' | '));
  tapNow('tab_me');
  await ui.waitFor('profile_name', { timeout: 20_000 });

  // The app is killed in the background (Android does this): it comes back with the same account.
  ui.key('KEYCODE_HOME');
  await ui.sleep(1500);
  ui.adb(['shell', 'am', 'kill', PKG]);
  await ui.sleep(1500);
  ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
  ({ nodes } = await ui.waitFor('tab_me', { timeout: 40_000 }));
  tapNow('tab_me');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === APP_USER, { timeout: 30_000 }));
  check('after the app was killed, it opens with the same account', true);

  ({ nodes } = await scrollTo('account_remove'));
  tapNow('account_remove');
  ({ nodes } = await ui.waitFor('confirm_remove', { timeout: 10_000 }));
  check('Remove asks first', ui.find(nodes, `Remove ${SECOND_USER}?`), texts(nodes, /^Remove /).join(' | '));
  shot('17-remove-account.png');
  tapNow('confirm_remove');
  ({ nodes } = await ui.waitFor((ns) => !ui.find(ns, 'account_row') && ui.find(ns, 'account_current'), { timeout: 20_000 }));
  check('Remove deletes the other account from the phone', ui.textOf(nodes, 'profile_name') === APP_USER || ui.find(nodes, 'using_now'));

  // Add the second account again, then sign it out: the signed-out screen offers "Continue as" the first one.
  await scrollTop();
  await openDeveloper('screen_title');
  await devLogin(SECOND_USER);
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === SECOND_USER, { timeout: 30_000 }));
  ({ nodes } = await scrollTo('sign_out'));
  // Sign out asks first; "Stay signed in" keeps everything as it was.
  tapNow('sign_out');
  ({ nodes } = await ui.waitFor('confirm_sign_out', { timeout: 10_000 }));
  check('Sign out asks first ("Sign out of <name>?")', ui.find(nodes, `Sign out of ${SECOND_USER}?`) && ui.find(nodes, 'Stay signed in'),
    texts(nodes, /^Sign out of /).join(' | '));
  shot('18a-sign-out-confirm.png');
  tapNow('cancel_sign_out');
  ({ nodes } = await ui.waitFor((ns) => !ui.find(ns, 'confirm_sign_out') && (ui.textOf(ns, 'account_current') || '').includes(SECOND_USER), { timeout: 10_000 })
    .catch(() => ({ nodes: ui.dump() })));
  check('"Stay signed in" keeps you signed in', (ui.textOf(nodes, 'account_current') || '').includes(SECOND_USER)
    && ui.find(nodes, 'sign_out') && !ui.find(nodes, 'signin_google'), ui.textOf(nodes, 'account_current'));
  ({ nodes } = await scrollTo('sign_out'));
  tapNow('sign_out');
  await ui.waitFor('confirm_sign_out', { timeout: 10_000 });
  tapNow('confirm_sign_out');
  ({ nodes } = await ui.waitFor('signin_google', { timeout: 20_000 }));
  check('Sign out leaves the app to the sign-in screen', true);
  check('the signed-out screen offers "Continue as" the saved account',
    ui.findAll(nodes, 'continue_as').length === 1 && ui.find(nodes, `Continue as ${APP_USER}`) && ui.find(nodes, 'Continue with Google'),
    texts(nodes, /^Continue /).join(' | '));
  shot('18-signed-out-continue-as.png');
  tapNow(`Continue as ${APP_USER}`);
  ({ nodes } = await ui.waitFor('tab_market', { timeout: 30_000 }));
  tapNow('tab_me');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === APP_USER, { timeout: 30_000 }));
  ({ nodes } = await scrollTo('sign_out'));
  check('"Continue as" signs straight in, and the signed-out account is gone',
    ui.findAll(nodes, 'account_row').length === 0 && !ui.find(nodes, SECOND_USER), texts(nodes, 'account_name').join(', '));

  // ------------------------------------------------------------------ 19 offline hub
  if (!args.includes('--skip-offline')) {
    await scrollTop();
    tapNow('tab_market');
    await ui.waitFor('sharing_row', { timeout: 30_000 });
    setNetwork(false);
    networkOff = true;
    await ui.sleep(4000);
    ({ nodes } = await waitUntil('the offline message', async () => {
      const ns = ui.dump();
      if (ui.find(ns, /^Can't reach the FastCompute hub\. Check your internet connection\.$/)) return { nodes: ns };
      if (ui.find(ns, 'Refresh')) ui.tap(ns, 'Refresh');
      return null;
    }, 60_000, 2500));
    check('no internet: a plain message, and the last lists stay on screen', ui.find(nodes, 'sharing_row'));
    shot('19-offline.png');
    setNetwork(true);
    networkOff = false;
    await waitUntil('back online', async () => {
      const ns = ui.dump();
      if (!ui.find(ns, /^Can't reach the FastCompute hub/) && ui.find(ns, 'Refresh')) return true;
      if (ui.find(ns, 'Refresh')) ui.tap(ns, 'Refresh');
      return false;
    }, 90_000, 4000);
    check('back online: the message goes away by itself', true);
  }

  // ------------------------------------------------------------------ 20-21 sign-in page preview, add account cancel
  if (!args.includes('--skip-google')) {
    tapNow('tab_me');
    await ui.waitFor('profile_name', { timeout: 20_000 });
    await openDeveloper('screen_title');
    await scrollTo('dev_preview_page');
    ui.adb(['logcat', '-c']);
    tapNow('dev_preview_page');
    await waitUntil('Chrome opens', () => /com\.android\.chrome/.test(topActivity()), 30_000);
    await ui.sleep(2000);
    await dismissChromePrompts();
    const okPage = await waitForPage("You're signed in!", 25_000);
    check('the "You\'re signed in!" page is sent to the browser', okPage, okPage ? 'page sent' : 'page not sent');
    await ui.sleep(1500); // let the animation finish
    shot('20-signed-in-page.png', { audit: false });
    // The Custom Tab may have its own back history: press Back until the app is in front again.
    for (let i = 0; i < 4 && !/com\.fastcompute\.app/.test(topActivity()); i += 1) {
      ui.key('KEYCODE_BACK');
      await ui.sleep(1500);
    }
    await ui.waitFor('developer_screen', { timeout: 20_000 });
    ui.key('KEYCODE_BACK'); // closes the Developer screen
    ({ nodes } = await ui.waitFor('profile_name', { timeout: 20_000 }));

    ({ nodes } = await scrollTo('add_account'));
    ui.adb(['logcat', '-c']);
    tapNow('add_account');
    const termsFirst = await agreeToTerms('terms_minor');
    check('"Add another account" shows the Terms first', ui.find(termsFirst, 'terms_title') && ui.find(termsFirst, 'Agree and continue'));
    await waitUntil('Chrome opens', () => /com\.android\.chrome/.test(topActivity()), 30_000);
    await ui.sleep(3000);
    await dismissChromePrompts();
    ({ nodes } = await ui.waitFor((ns) => /Google Accounts|Sign in|Error/.test(ui.textOf(ns, 'title_bar') || ''), { timeout: 40_000 }));
    check('"Add another account" opens Google\'s account chooser', /Sign in - Google Accounts/.test(ui.textOf(nodes, 'title_bar')), ui.textOf(nodes, 'title_bar'));
    shot('21-add-account-google.png', { audit: false });
    // Google's page may have its own back history: press Back until the app is in front again.
    for (let i = 0; i < 3 && !/com\.fastcompute\.app/.test(topActivity()); i += 1) {
      ui.key('KEYCODE_BACK');
      await ui.sleep(1500);
    }
    ({ nodes } = await ui.waitFor((ns) => /cancelled/.test(ui.textOf(ns, 'message') || ''), { timeout: 20_000 })
      .catch(() => ({ nodes: ui.dump() })));
    // The "cancelled" message shows for 4 seconds only: the app's log says it too (debug builds).
    const cancelLogged = /sign-in cancelled: back from the browser/.test(ui.adb(['logcat', '-d', '-s', 'FastCompute:D']));
    check('closing Google keeps you signed in and says it was cancelled',
      ui.find(nodes, 'tab_me') && (/cancelled/.test(ui.textOf(nodes, 'message') || '') || cancelLogged),
      ui.textOf(nodes, 'message') || (cancelLogged ? 'message seen in the log' : 'no message'));
  }

  // ------------------------------------------------------------------ 22-26 sign out, Google sign-in plumbing
  tapNow('tab_me');
  ({ nodes } = await scrollTo('sign_out'));
  tapNow('sign_out');
  await ui.waitFor('confirm_sign_out', { timeout: 10_000 });
  tapNow('confirm_sign_out');
  ({ nodes } = await ui.waitFor('signin_google', { timeout: 20_000 }));
  check('signing out the last account shows "Sign in with Google" only', ui.find(nodes, 'Sign in with Google') && !ui.find(nodes, 'continue_as'));
  shot('22-signed-out.png');
  // The phone runs no rentals: switching and signing out on it must not end any (they belong to the PC that started them).
  const liveIds = [hub.ids?.aliceRental?.rental_id, hub.ids?.daveRental?.rental_id].filter(Boolean);
  const liveStates = [];
  for (const id of liveIds) liveStates.push((await hub.sql('select state from rentals where id = $1', [id]))[0]?.state);
  check('switching and signing out on the phone end no rentals',
    liveIds.length === 2 && liveStates.every((s) => ['starting', 'active', 'failover'].includes(s)), liveStates.join(', '));

  if (!args.includes('--skip-google')) {
    ui.adb(['logcat', '-c']);
    tapNow('signin_google');
    // The Terms come first: title, version, the full text, three age choices (none picked) and the buttons.
    ({ nodes } = await ui.waitFor('terms_screen', { timeout: 20_000 }));
    const version = termsVersion();
    check('"Sign in with Google" shows the Terms first, with the version and the full text',
      ui.find(nodes, 'Terms and Privacy') && ui.textOf(nodes, 'terms_version') === `Version ${version}`
        && ui.find(nodes, /^FastCompute .*Terms and Conditions/) && ui.find(nodes, 'terms_text'),
      `${ui.textOf(nodes, 'terms_version')} (file: ${version})`);
    check('three age choices (like the PC app), none picked, and "Agree and continue" waits for one',
      ui.find(nodes, 'I am 18 or older. I agree to the Terms and the Privacy Notice.')
        && ui.find(nodes, 'I am 13 to 17. My parent or guardian read this with me and agrees for me.')
        && ui.find(nodes, 'I am under 13.') && !ui.find(nodes, 'terms_under13_note')
        && ['terms_adult', 'terms_minor', 'terms_under13'].every((t) => ui.find(nodes, t) && ui.find(nodes, t).checked !== 'true')
        && ui.find(nodes, 'terms_agree')?.enabled === 'false' && ui.find(nodes, 'Cancel'));
    shot('27-terms-before-sign-in.png');
    const box = ui.find(nodes, 'terms_text');
    // Scroll until the last part of the Terms ("8. ...") is on screen (the text gets longer with new versions).
    let lastSeen = null;
    for (let i = 0; i < 60 && !lastSeen; i += 1) {
      ui.swipeUp(box.y2 - 30, box.y1 + 30);
      await ui.sleep(500);
      nodes = ui.dump();
      lastSeen = ui.find(nodes, /^8\. /);
    }
    check('the Terms text scrolls to the end', lastSeen && !ui.find(nodes, /^1\. What FastCompute Is/), texts(nodes, /^\d+\. /).join(' | ') || 'no part heading on screen');
    shot('27b-terms-end.png');
    // "I am under 13": the same note as the PC app, and Agree stays off (the hub only knows adult and minor_with_parent).
    tapNow('terms_under13');
    ({ nodes } = await ui.waitFor('terms_under13_note', { timeout: 10_000 }).catch(() => ({ nodes: ui.dump() })));
    check('"I am under 13" says FastCompute is for 13 and older, and "Agree and continue" stays off',
      ui.textOf(nodes, 'terms_under13_note') === "Sorry, FastCompute is only for people who are 13 or older. You can't make an account yet."
        && ui.find(nodes, 'terms_under13')?.checked === 'true' && ui.find(nodes, 'terms_agree')?.enabled === 'false',
      ui.textOf(nodes, 'terms_under13_note'));
    shot('27c-terms-under-13.png');
    tapNow('terms_minor');
    ({ nodes } = await ui.waitFor((ns) => !ui.find(ns, 'terms_under13_note') && ui.find(ns, 'terms_agree')?.enabled === 'true', { timeout: 10_000 })
      .catch(() => ({ nodes: ui.dump() })));
    check('choosing "13 to 17" instead hides the note and lets you agree',
      !ui.find(nodes, 'terms_under13_note') && ui.find(nodes, 'terms_agree')?.enabled === 'true');
    tapNow('terms_cancel');
    ({ nodes } = await ui.waitFor('signin_google', { timeout: 15_000 }));
    check('"Cancel" goes back without opening Google', !/com\.android\.chrome/.test(topActivity()));
    tapNow('signin_google');
    await agreeToTerms('terms_adult');
    await waitUntil('Chrome opens', () => /com\.android\.chrome/.test(topActivity()), 30_000);
    await ui.sleep(3000);
    await dismissChromePrompts();
    ({ nodes } = await ui.waitFor((ns) => /Google Accounts|Sign in|Error/.test(ui.textOf(ns, 'title_bar') || ''), { timeout: 40_000 }));
    const title = ui.textOf(nodes, 'title_bar');
    check('Google accepts the request (Custom Tab shows Google sign-in)', /Sign in - Google Accounts/.test(title), title);
    shot('23-google-signin.png', { audit: false });
    let helper = signInHelper();
    check('the app listens on a one-time 127.0.0.1 port', helper.port && helper.state, helper.port ? `port ${helper.port}` : 'not found');
    if (helper.port) {
      openInChrome(`http://127.0.0.1:${helper.port}/?state=wrong-state&code=fake`);
      await ui.sleep(3000);
      await dismissChromePrompts();
      const page = await waitForPage('Something went wrong', 20_000);
      check('a wrong state gets the app\'s "Something went wrong" page', page, page ? 'page sent' : 'page not sent');
      shot('24-loopback-wrong-state.png', { audit: false });
      ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'fastcompute://open']);
      ({ nodes } = await ui.waitFor('signin_error', { timeout: 20_000 }));
      check('a wrong state is refused in plain words', /^Sign-in did not work\. Please try again\.$/.test(ui.textOf(nodes, 'signin_error') || '')
        && /state_mismatch/.test(ui.adb(['logcat', '-d', '-s', 'FastCompute:D'])), ui.textOf(nodes, 'signin_error'));
      check('fastcompute:// brings the app back', /com\.fastcompute\.app/.test(topActivity()));
    }

    // The right state with a code Google refuses: the browser waits for the app, then shows the true result.
    ui.adb(['logcat', '-c']);
    tapNow('signin_google');
    await agreeToTerms();
    await waitUntil('Chrome opens again', () => /com\.android\.chrome/.test(topActivity()), 30_000);
    await ui.sleep(2500);
    helper = signInHelper();
    if (helper.port && helper.state) {
      openInChrome(`http://127.0.0.1:${helper.port}/?state=${helper.state}&code=4%2Fnot-a-real-code`);
      const page = await waitForPage('Something went wrong', 30_000);
      check('a code Google refuses ends on the app\'s "Something went wrong" page', page, page ? 'page sent after the app tried' : 'page not sent');
      shot('25-loopback-refused-code.png', { audit: false });
      ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'fastcompute://open']);
      ({ nodes } = await ui.waitFor('signin_error', { timeout: 20_000 }));
      check('the app says so in plain words', /^Google did not finish the sign-in\. Please try again\.$/.test(ui.textOf(nodes, 'signin_error') || ''),
        ui.textOf(nodes, 'signin_error'));
    } else {
      check('the app listens again for the second try', false, 'no port/state in the log');
    }

    tapNow('signin_google');
    await agreeToTerms();
    await waitUntil('Chrome opens a third time', () => /com\.android\.chrome/.test(topActivity()), 30_000);
    await ui.sleep(2500);
    ui.key('KEYCODE_BACK');
    ({ nodes } = await ui.waitFor((ns) => /cancelled/.test(ui.textOf(ns, 'signin_error') || ''), { timeout: 20_000 }));
    check('closing the Google page cancels the sign-in', true, ui.textOf(nodes, 'signin_error'));
    shot('26-cancelled.png');
    const ports = [...ui.adb(['logcat', '-d', '-s', 'FastCompute:D']).matchAll(/waiting on 127\.0\.0\.1:(\d+)/g)].map((m) => Number(m[1]));
    // Listening sockets only (state 0A); Chrome's finished connections may linger in TIME_WAIT.
    const listening = new Set(ui.adb(['shell', 'cat', '/proc/net/tcp', '/proc/net/tcp6']).split('\n')
      .map((line) => /^\s*\d+:\s+[0-9A-F]+:([0-9A-F]{4})\s+[0-9A-F]+:[0-9A-F]{4}\s+0A\s/.exec(line))
      .filter(Boolean)
      .map((m) => parseInt(m[1], 16)));
    const open = ports.filter((pt) => listening.has(pt));
    check('sign-in helpers are closed afterwards', ports.length >= 2 && open.length === 0, `ports ${ports.join(', ')}; still listening: ${open.length}`);
  }

  // ------------------------------------------------------------------ 28-30 Terms: a new account must agree first
  ({ nodes } = await openDeveloper());
  await devLogin(NEW_USER);
  ({ nodes } = await ui.waitFor('terms_screen', { timeout: 40_000 }));
  check('a new account sees the Terms before anything else', ui.find(nodes, 'terms_needed') && !ui.find(nodes, 'tab_market'),
    ui.textOf(nodes, 'terms_needed'));
  check('blocking Terms: nothing picked, "Agree" waits, and "Sign out" is offered',
    ui.find(nodes, 'terms_agree')?.enabled === 'false' && ui.find(nodes, 'Agree') && ui.find(nodes, 'Sign out'));
  shot('28-terms-blocking.png');
  // Someone under 13 can only sign out: "Agree" stays off and nothing is sent to the hub.
  tapNow('terms_under13');
  ({ nodes } = await ui.waitFor('terms_under13_note', { timeout: 10_000 }).catch(() => ({ nodes: ui.dump() })));
  check('blocking Terms, "I am under 13": the note, "Agree" off, "Sign out" still there',
    ui.find(nodes, 'terms_under13_note') && ui.find(nodes, 'terms_agree')?.enabled === 'false' && ui.find(nodes, 'terms_cancel')?.enabled === 'true');
  tapNow('terms_cancel');
  ({ nodes } = await ui.waitFor('signin_google', { timeout: 20_000 }));
  check('"Sign out" on the Terms leaves without agreeing', !ui.find(nodes, `Continue as ${NEW_USER}`));
  const [young] = await hub.sql('select terms_version, age_group from profiles where display_name = $1', [NEW_USER]);
  check('"I am under 13" sends nothing to the hub (no Terms version, no age)', young && !young.terms_version && !young.age_group,
    young ? `${young.terms_version} / ${young.age_group}` : 'no profile');
  ({ nodes } = await openDeveloper());
  await devLogin(NEW_USER);
  await agreeToTerms('terms_minor');
  ({ nodes } = await ui.waitFor('tab_market', { timeout: 30_000 }));
  const agreed = await new HubApi(hubUrl, { agreeToTerms: false }).rpc(NEW_USER, 'ensure_profile');
  check('"Agree" saves the version and who agreed on the hub',
    agreed.terms_version === termsVersion() && agreed.age_group === 'minor_with_parent' && Boolean(agreed.terms_accepted_at),
    `${agreed.terms_version} / ${agreed.age_group}`);
  const adLog = () => ui.adb(['logcat', '-d', '-s', 'FastComputeAds:D']).match(/ad settings: .*/g) || [];
  await waitUntil('the ad settings follow the account', () => /UnderAge/.test(adLog().pop() || ''), 30_000).catch(() => null);
  check('under 18: ads are tagged for under-age users and family-friendly only (rating G)',
    /^ad settings: UnderAge \(under-age tag 1, max rating 'G'\)$/.test(adLog().pop() || ''), adLog().pop());
  tapNow('tab_me');
  ({ nodes } = await scrollTo('open_terms'));
  check('Me has a "Terms and Privacy" row', /^Terms and Privacy \| Version [\d.]+ · you agreed /.test(ui.textOf(nodes, 'open_terms') || ''),
    ui.textOf(nodes, 'open_terms'));
  tapNow('open_terms');
  ({ nodes } = await ui.waitFor('terms_close', { timeout: 15_000 }));
  check('the Terms can be read again, with the day I agreed', /^Version [\d.]+ · You agreed /.test(ui.textOf(nodes, 'terms_version') || '')
    && !ui.find(nodes, 'terms_agree'), ui.textOf(nodes, 'terms_version'));
  shot('29-terms-read.png');
  tapNow('terms_close');
  await ui.waitFor('tab_me', { timeout: 15_000 });

  // A small phone (360 x 640 dp): every screen still fits; nothing is cut off.
  await devLoginAgain(APP_USER);
  await waitUntil('the ad settings follow the account', () => /Standard/.test(adLog().pop() || ''), 30_000).catch(() => null);
  check('switching to an adult account switches the ad settings back', /^ad settings: Standard /.test(adLog().pop() || ''), adLog().pop());
  ui.adb(['logcat', '-c']);
  ui.adb(['shell', 'wm', 'size', '720x1280']);
  ui.adb(['shell', 'wm', 'density', '320']);
  await ui.sleep(4000);
  try {
    for (const t of ['tab_market', 'tab_history', 'tab_wallet', 'tab_me']) {
      ({ nodes } = await ui.waitFor(t, { timeout: 20_000 }));
      tapNow(t);
      await ui.sleep(3000);
      shot(`30-small-${t.slice(4)}.png`);
    }
    // (the screen is only 1280 pixels high now and the tabs start near y=1070: swipe above them)
    for (let i = 0; i < 10 && !ui.find(nodes = ui.dump(), 'open_terms'); i += 1) {
      ui.swipeUp(950, 300);
      await ui.sleep(700);
    }
    tapNow('open_terms');
    await ui.waitFor('terms_close', { timeout: 15_000 });
    shot('30-small-terms.png');
    tapNow('terms_close');
    await ui.sleep(1500);
    const cut = [...new Set(ui.adb(['logcat', '-d', '-s', 'FastComputeLayout:D']).match(/cut off: .*/g) || [])];
    check('small phone (360 x 640 dp): no text is cut off', cut.length === 0, cut.slice(0, 5).join(' | ') || '4 tabs and the Terms');
  } finally {
    ui.adb(['shell', 'wm', 'size', 'reset']);
    ui.adb(['shell', 'wm', 'density', 'reset']);
  }
  await termsLicensesAndBans(hub, api);
  await versionHelpAndReports(hub);
  await accountChecks(hub);
  check('no emoji characters in the app', emojiSeen.length === 0, emojiSeen.slice(0, 3).join(' | '));
  check('no Cash text anywhere in the app (Cash hours are now called Bonus hours)', cashSeen.length === 0, cashSeen.slice(0, 3).join(' | '));
}

/** Terms 0.1.1 after agreeing to 0.1.0, the open-source licenses, a blocked internet connection and a banned account. */
async function termsLicensesAndBans(hub, api) {
  let nodes;
  const version = termsVersion();
  // ------------------------------------------------------------------ 31 agreed to an older version of the Terms
  await hub.sql(`update profiles set terms_version = '0.1.0' where id = $1`, [hub.appUid]);
  // The app may notice by itself (it refreshes every 30 s); otherwise opening Me asks the hub again.
  nodes = ui.dump();
  if (ui.find(nodes, 'tab_me')) tapNow('tab_me');
  ({ nodes } = await ui.waitFor('terms_needed', { timeout: 45_000 }));
  check(`agreed to 0.1.0: the Terms ${version} come first, with "Agree" and "Sign out"`,
    ui.textOf(nodes, 'terms_version') === `Version ${version}` && ui.find(nodes, 'Agree') && ui.find(nodes, 'Sign out'), ui.textOf(nodes, 'terms_version'));
  shot('31-terms-new-version.png');
  const box = ui.find(nodes, 'terms_text');
  const seen = new Set();
  // Slow drags (no fling), most of a box at a time, so every line passes the screen once.
  const step = Math.floor((box.y2 - box.y1) * 0.8);
  for (let i = 0; i < 100 && !([...seen].some((s) => s.includes('Support.FastCompute@gmail.com')) && [...seen].some((s) => /^8\. /.test(s))); i += 1) {
    ui.adb(['shell', 'input', 'swipe', '540', String(box.y2 - 40), '540', String(box.y2 - 40 - step), '1200']);
    await ui.sleep(500);
    ui.dump().forEach((n) => n.text && seen.add(n.text));
  }
  check('the longer Terms read to the end (support e-mail, 8 parts)',
    [...seen].some((s) => s.includes('Support.FastCompute@gmail.com')) && [...seen].some((s) => /^8\. /.test(s)), `${seen.size} lines seen`);
  shot('31b-terms-new-version-end.png');
  await agreeToTerms('terms_adult');
  ({ nodes } = await ui.waitFor('tab_market', { timeout: 30_000 }));
  const [row] = await hub.sql('select terms_version, age_group from profiles where id = $1', [hub.appUid]);
  check(`"Agree" saves version ${version}`, row && row.terms_version === version && row.age_group === 'adult', row && `${row.terms_version} / ${row.age_group}`);

  // ------------------------------------------------------------------ 32 open-source licenses
  tapNow('tab_me');
  ({ nodes } = await scrollTo('open_delete_account'));
  check('Me has a "Delete my account" row (app stores ask for it)',
    ui.textOf(nodes, 'open_delete_account') === 'Delete my account | Your account, files and credits go away for good',
    ui.textOf(nodes, 'open_delete_account'));
  ({ nodes } = await scrollTo('open_licenses'));
  tapNow('open_licenses');
  ({ nodes } = await ui.waitFor('licenses_screen', { timeout: 15_000 }));
  check('Open-source licenses: the thank-you line and the Apache License 2.0 group first',
    ui.textOf(nodes, 'licenses_thanks') === 'FastCompute is built with these open-source programs. Thank you!'
      && texts(nodes, 'license_name')[0] === 'Apache License 2.0', texts(nodes, 'license_name').join(' | '));
  shot('32-licenses.png');
  const coords = new Set();
  let licenseText = null;
  for (let i = 0; i < 90; i += 1) {
    nodes = ui.dump();
    texts(nodes, /^[\w.-]+:[\w.-]+ · \S+$/).forEach((s) => coords.add(s));
    let toggle = ui.find(nodes, 'Read the license text');
    if (licenseText == null && toggle && toggle.y > 300 && toggle.y < 2000) {
      // Let the list stop moving first (a tap on a moving list only stops it), then tap where the button is now.
      await ui.sleep(1500);
      toggle = ui.find(ui.dump(), 'Read the license text');
      if (!toggle) continue;
      ui.tapAt(toggle.x, toggle.y);
      await ui.waitFor('Hide the license text', { timeout: 8000 }).catch(() => null);
      // The text opens under the button: drag it into view slowly, then read it.
      for (let k = 0; k < 4 && licenseText == null; k += 1) {
        const shown = ui.textOf(ui.dump(), 'license_text');
        if (shown) licenseText = shown;
        else {
          ui.adb(['shell', 'input', 'swipe', '540', '1700', '540', '1100', '1200']);
          await ui.sleep(600);
        }
      }
      if (licenseText == null) licenseText = '';
    }
    if (ui.find(nodes, 'google_terms_link')) break;
    // A slow drag, not a fling: the list stops where the finger stops, so no button flies past between two looks.
    ui.adb(['shell', 'input', 'swipe', '540', '1900', '540', '700', '1500']);
    await ui.sleep(500);
  }
  check('the Apache License 2.0 text is in the app', /^Apache License\s+Version 2\.0, January 2004/.test(licenseText || ''), (licenseText || 'not shown').slice(0, 60));
  // The list of the build this APK came from (<build>/outputs/apk/debug/<apk>), else of the usual build folder.
  let expected = null;
  const builds = [APK && path.resolve(path.dirname(APK), '..', '..', '..'), path.join(process.env.LOCALAPPDATA || '', 'FastCompute', 'android-build', 'app')];
  for (const build of builds.filter(Boolean)) {
    try {
      expected ??= JSON.parse(fs.readFileSync(path.join(build, 'generated', 'assets', 'generateDebugLicenseList', 'licenses', 'libraries.json'), 'utf8')).length;
    } catch {
      // the build folder is somewhere else: compare with what the screen shows only
    }
  }
  check('every library of the build is listed with its version', coords.size > 50 && (expected == null || coords.size === expected),
    `${coords.size} listed (build: ${expected ?? '?'})`);
  check('Google Mobile Ads and Play services are listed apart, with a link to their terms',
    ui.find(nodes, 'Google programs (not open source)') && ui.find(nodes, "Read Google's terms") && coords.has('com.google.android.gms:play-services-ads · 24.7.0'));
  shot('32b-licenses-google.png');
  tapNow('licenses_close');
  await ui.waitFor('tab_me', { timeout: 15_000 });

  // ------------------------------------------------------------------ 33 a blocked internet connection (it can end)
  const hubWords = async () => {
    try {
      await api.rpc(APP_USER, 'account_overview');
      return null;
    } catch (e) {
      return e.message.replace(/^\d+ /, '');
    }
  };
  await hub.sql(`create or replace function public._client_ip() returns inet language sql stable as $$ select '203.0.113.7'::inet $$`);
  await hub.sql(`insert into ip_bans (ip, offences, blocked_until, reason) values ('203.0.113.7', 2, now() + interval '90 days', 'ad farming')
    on conflict (ip) do update set blocked_until = excluded.blocked_until`);
  const ipText = await hubWords();
  ui.adb(['logcat', '-c']);
  tapNow('tab_market');
  ({ nodes } = await ui.waitFor('blocked_screen', { timeout: 45_000 }));
  check('a blocked connection gets a screen of its own with the hub\'s exact words',
    ipText && ui.textOf(nodes, 'blocked_text') === ipText && /blocked on this internet connection until/.test(ipText), ui.textOf(nodes, 'blocked_text'));
  check('it offers "Try again" and "Sign out", and nothing else of the app', ui.find(nodes, 'blocked_try_again') && ui.find(nodes, 'blocked_sign_out')
    && !ui.find(nodes, 'tab_market'));
  shot('33-blocked-connection.png');
  const answers = () => (ui.adb(['logcat', '-d', '-s', 'FastCompute:D']).match(/blocked by the hub/g) || []).length;
  await ui.sleep(4000); // answers that were already on their way
  const first = answers();
  await ui.sleep(35_000);
  check('while it shows, the app does not keep asking the hub', answers() === first, `${first} -> ${answers()} blocked answers in 35 s`);
  tapNow('blocked_try_again');
  await ui.sleep(4000);
  ({ nodes } = await ui.waitFor('blocked_screen', { timeout: 30_000 }));
  check('"Try again" while still blocked shows the notice again', answers() > first, `${answers() - first} more answers`);
  await hub.sql(`delete from ip_bans where ip = '203.0.113.7'`);
  tapNow('blocked_try_again');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'tab_market') && !ui.find(ns, 'blocked_screen'), { timeout: 30_000 }));
  check('when the block ends, "Try again" opens the app again', true);

  // ------------------------------------------------------------------ 34 a banned account
  await hub.sql(`update profiles set banned_at = now(), ban_reason = 'running an ad farm' where id = $1`, [hub.appUid]);
  const banText = await hubWords();
  tapNow('tab_me');
  ({ nodes } = await ui.waitFor('blocked_screen', { timeout: 45_000 }));
  check('a banned account sees the hub\'s exact words, with the support e-mail',
    banText && ui.textOf(nodes, 'blocked_text') === banText && /banned from FastCompute for running an ad farm\..*Support\.FastCompute@gmail\.com/.test(banText),
    ui.textOf(nodes, 'blocked_text'));
  check('a banned account can only sign out (no "Try again")', ui.find(nodes, 'blocked_sign_out') && !ui.find(nodes, 'blocked_try_again'));
  shot('34-banned-account.png');
  tapNow('blocked_sign_out');
  ({ nodes } = await ui.waitFor('signin_google', { timeout: 20_000 }));
  check('"Sign out" takes the banned account off the phone', !ui.find(nodes, `Continue as ${APP_USER}`), texts(nodes, /^Continue as /).join(' | '));
  await hub.sql('update profiles set banned_at = null, ban_reason = null where id = $1', [hub.appUid]);
}

/** A fresh app on the local test hub, signed in as [APP_USER], with the Market open. */
async function startSignedIn() {
  ui.adb(['shell', 'pm', 'clear', PKG]);
  ui.adb(['shell', 'am force-stop com.google.android.apps.nexuslauncher; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null']);
  setNetwork(true);
  ui.adb(['logcat', '-c']);
  await startFreshApp();
  const { nodes } = await openDeveloper();
  if (ui.textOf(nodes, 'dev_hub_url') !== DEVICE_HUB_URL) {
    tapNow('dev_hub_url');
    await ui.sleep(500);
    ui.clearField(60);
    ui.typeText(DEVICE_HUB_URL);
    await ui.sleep(500);
  }
  tapNow('dev_use_local');
  await ui.waitFor((ns) => /Local test hub/.test(ui.textOf(ns, 'dev_hub_now') || ''));
  await devLogin(APP_USER);
  await ui.waitFor('tab_market', { timeout: 40_000 });
  check('test login signs in and opens Market', true);
}

/** --only-new: sign in, then only the Accounts note, Terms 0.1.1, licenses, blocked connection and ban steps. */
async function newPartsRun(hub, api) {
  await startSignedIn();
  tapNow('tab_me');
  let { nodes } = await scrollTo('sign_out');
  if (!ui.find(nodes, 'accounts_note')) ({ nodes } = await scrollTo('accounts_note'));
  check('the card says switching or signing out only changes this phone',
    ui.textOf(nodes, 'accounts_note') === 'Switching or signing out only changes this phone. Rentals started on a PC keep running.',
    ui.textOf(nodes, 'accounts_note'));
  shot('15-me-accounts.png');
  await scrollTop();
  await termsLicensesAndBans(hub, api);
  await versionHelpAndReports(hub);
  check('no emoji characters in the app', emojiSeen.length === 0, emojiSeen.slice(0, 3).join(' | '));
  check('no Cash text anywhere in the app (Cash hours are now called Bonus hours)', cashSeen.length === 0, cashSeen.slice(0, 3).join(' | '));
}

/** --account: sign in, then only [accountChecks]. */
async function accountRun(hub) {
  await startSignedIn();
  await accountChecks(hub);
  check('no emoji characters in the app', emojiSeen.length === 0, emojiSeen.slice(0, 3).join(' | '));
}

/** V0.0.1.4: the status light, Help (questions, "Report a problem"), "Report" on a rental, and "out of support". */
async function versionHelpAndReports(hub) {
  let nodes;
  const version = installedVersion();
  const mobile = require('../android/release.json');
  check('the installed package shows the phone version', version === mobile.version, version);
  const newer = nextVersion(mobile.hubVersion);
  const unsupported = `FastCompute for Android V${version} is out of support. Please update the phone app to keep using FastCompute.`;
  const [meta] = await hub.sql('select min_app, latest_app from hub_meta where id = 1');
  // Signed out after the ban checks: sign in again.
  ({ nodes } = await openDeveloper());
  await devLogin(APP_USER);
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'tab_market') && ui.textOf(ns, 'status_word'), { timeout: 40_000 }));
  check('the status light says "Working" (a dot and the word)', ui.textOf(nodes, 'status_word') === 'Working' && ui.find(nodes, 'status_light'),
    ui.textOf(nodes, 'status_word'));
  shot('35-status-working.png');

  // ------------------------------------------------------------------ 35 "Updating": the hub says a function is missing
  // (the local hub keeps a schema cache like PostgREST: reload it, so the renamed function is "not found")
  await hub.sql('alter function public.list_trust_events(int) rename to list_trust_events_off', [], { reloadApi: true });
  tapNow('tab_me');
  await ui.sleep(1500);
  tapNow('Refresh');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Updating', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  check('"Could not find the function" turns the light to "Updating", with a plain sentence',
    ui.textOf(nodes, 'status_word') === 'Updating'
      && ui.textOf(nodes, 'status_updating') === 'FastCompute is being updated. Some things may not work for a few minutes.',
    `${ui.textOf(nodes, 'status_word')} / ${ui.textOf(nodes, 'status_updating')}`);
  shot('35b-status-updating.png');
  await hub.sql('alter function public.list_trust_events_off(int) rename to list_trust_events', [], { reloadApi: true });
  await ui.sleep(32_000);
  tapNow('Refresh');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Working', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  check('when the hub is back, the light says "Working" again', ui.textOf(nodes, 'status_word') === 'Working' && !ui.find(nodes, 'status_updating'),
    ui.textOf(nodes, 'status_word'));

  // ------------------------------------------------------------------ 36 "Offline"
  setNetwork(false);
  await ui.sleep(3000);
  tapNow('Refresh');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Offline', { timeout: 40_000 }).catch(() => ({ nodes: ui.dump() })));
  check('no internet turns the light to "Offline"', ui.textOf(nodes, 'status_word') === 'Offline', ui.textOf(nodes, 'status_word'));
  shot('36-status-offline.png');
  setNetwork(true);
  await ui.sleep(5000);
  tapNow('Refresh');
  await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Working', { timeout: 60_000 }).catch(() => null);

  // ------------------------------------------------------------------ 37 Help: questions, "Report a problem"
  ({ nodes } = await scrollTo('open_help'));
  tapNow('open_help');
  ({ nodes } = await ui.waitFor('help_screen', { timeout: 15_000 }));
  const helpFile = fs.readFileSync(path.join(__dirname, '..', 'support', 'help.txt'), 'utf8');
  const firstQ = ((/^Q:\s*(.+)$/m.exec(helpFile) || [])[1] || '').trim();
  const firstA = ((/^A:\s*(.+)$/m.exec(helpFile) || [])[1] || '').trim();
  check('Help lists the questions from support/help.txt', firstQ && ui.find(nodes, firstQ), firstQ);
  ui.tap(nodes, firstQ);
  ({ nodes } = await ui.waitFor('help_answer', { timeout: 10_000 }).catch(() => ({ nodes: ui.dump() })));
  check('tapping a question shows its answer', ui.textOf(nodes, 'help_answer') === firstA, (ui.textOf(nodes, 'help_answer') || '').slice(0, 60));
  shot('37-help.png');
  ({ nodes } = await scrollTo('report_problem'));
  tapNow('report_problem');
  ({ nodes } = await ui.waitFor('problem_text', { timeout: 10_000 }));
  tapNow('problem_text');
  await ui.sleep(800);
  ui.typeText('The Market list did not load this morning');
  await ui.sleep(800);
  ui.key('KEYCODE_BACK'); // hide the keyboard
  ({ nodes } = await scrollTo('problem_send'));
  const notesBox = ui.find(nodes, 'problem_add_notes');
  if (notesBox) ui.tapAt(notesBox.x, notesBox.y);
  await ui.sleep(600);
  tapNow('problem_send');
  ({ nodes } = await ui.waitFor('ticket_number', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  const ticketText = ui.textOf(nodes, 'ticket_number') || '';
  const code = (/FC-\d{6}/.exec(ticketText) || [])[0];
  check('"Report a problem" gives a ticket number', /^Thanks! Your ticket number is FC-\d{6}\.$/.test(ticketText), ticketText || ui.textOf(nodes, 'ticket_error'));
  shot('37b-help-ticket.png');
  const [tk] = code ? await hub.sql('select kind, platform, app_version, text, coalesce(length(logs), 0) as notes from support_tickets where code = $1', [code]) : [];
  check(`the hub has the ticket (phone, compatibility V${mobile.hubVersion} from the version header, with the app's notes)`,
    tk && tk.kind === 'problem' && tk.platform === 'phone' && tk.app_version === mobile.hubVersion && /Market list/.test(tk.text) && Number(tk.notes) > 0,
    tk ? `${tk.kind} / ${tk.platform} / V${tk.app_version} / notes ${tk.notes}` : 'not found');
  check('"Email us" is there', ui.find(nodes, 'email_us'));
  tapNow('help_close');
  await ui.waitFor('tab_me', { timeout: 15_000 });

  // ------------------------------------------------------------------ 38 "Report" on one of my rentals
  await scrollTop();
  ({ nodes } = await scrollTo('report_user'));
  tapNow('report_user');
  ({ nodes } = await ui.waitFor('report_reason_mining', { timeout: 15_000 }));
  check('Report asks why, with simple choices', ['Illegal stuff', 'Harmful AI deepfakes', 'Crypto-mining', 'Rude or harmful', 'Something else'].every((s) => ui.find(nodes, s))
    && ui.find(nodes, 'report_send')?.enabled === 'false');
  tapNow('report_reason_mining');
  await ui.sleep(500);
  tapNow('report_send');
  ({ nodes } = await ui.waitFor('report_ticket', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  const reportCode = (/FC-\d{6}/.exec(ui.textOf(nodes, 'report_ticket') || '') || [])[0];
  check('the report gets a ticket number and "We never tell them who reported them."',
    reportCode && ui.find(nodes, 'We never tell them who reported them.'), ui.textOf(nodes, 'report_ticket') || ui.textOf(nodes, 'ticket_error'));
  shot('38-report-user.png');
  const [rp] = reportCode ? await hub.sql(`select t.kind, t.reason, (select display_name from profiles where id = t.reported_user) as other
    from support_tickets t where code = $1`, [reportCode]) : [];
  check('the hub knows who it is about (the other side of the rental)', rp && rp.kind === 'report' && rp.reason === 'mining' && /Host|Renter/.test(rp.other || ''),
    rp ? `${rp.kind} / ${rp.reason} / about ${rp.other}` : 'not found');
  tapNow('report_done');
  await ui.sleep(800);

  // ------------------------------------------------------------------ 39 out of support
  await hub.sql('update hub_meta set min_app = $1, latest_app = $1 where id = 1', [newer]);
  tapNow('tab_market');
  ({ nodes } = await ui.waitFor('out_of_support_screen', { timeout: 45_000 }).catch(() => ({ nodes: ui.dump() })));
  check('an app the hub no longer serves says to update the phone, not to install a PC patch',
    ui.find(nodes, 'Please update FastCompute') && ui.textOf(nodes, 'out_of_support_text') === unsupported,
    ui.textOf(nodes, 'out_of_support_text'));
  check('only "Update now" and "Help" are left', ui.find(nodes, 'update_now') && ui.find(nodes, 'out_of_support_help') && !ui.find(nodes, 'tab_market'));
  shot('39-out-of-support.png');
  tapNow('out_of_support_help');
  ({ nodes } = await ui.waitFor('help_screen', { timeout: 15_000 }));
  ({ nodes } = await scrollTo('email_us'));
  check('Help works there too (questions and "Email us", no reports)', ui.find(nodes, 'email_us') && !ui.find(nodes, 'report_problem'));
  tapNow('help_close');
  await ui.waitFor('out_of_support_screen', { timeout: 15_000 });
  // At start the app asks the hub (hub_info, signed out too) and stays on the update screen.
  ui.adb(['logcat', '-c']);
  ui.adb(['shell', 'am', 'force-stop', PKG]);
  ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
  ({ nodes } = await ui.waitFor('out_of_support_screen', { timeout: 45_000 }).catch(() => ({ nodes: ui.dump() })));
  check('at start, hub_info says the version is too old, so the app opens on the update screen',
    ui.textOf(nodes, 'out_of_support_text') === unsupported,
    ui.textOf(nodes, 'out_of_support_text'));
  const updRe = /(no update information.*|verified latest\.json.*|latest\.json did not verify.*|update check:.*)/;
  await waitUntil('the update check', () => updRe.test(ui.adb(['logcat', '-d', '-s', 'FastCompute:D'])), 30_000).catch(() => null);
  const updLog = (ui.adb(['logcat', '-d', '-s', 'FastCompute:D']).match(updRe) || [])[1];
  check('the app looked for a signed update on GitHub (nothing to install yet)', /no update information \(HTTP 404/.test(updLog || '') || /verified latest\.json/.test(updLog || ''), updLog);
  await hub.sql('update hub_meta set min_app = $1, latest_app = $2 where id = 1', [meta.min_app, meta.latest_app]);
  ui.adb(['shell', 'am', 'force-stop', PKG]);
  ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'tab_market') || ui.find(ns, 'out_of_support_screen'), { timeout: 45_000 }).catch(() => ({ nodes: ui.dump() })));
  check('when the hub serves this version again, the app opens normally', ui.find(nodes, 'tab_market') && !ui.find(nodes, 'out_of_support_screen'));
}

/**
 * Me on the local test hub: the MOD badge, the price question, "Join our Discord", and "Delete my account" for real.
 * First every case where nothing may go (the owner, an older hub, no internet): one plain sentence, still signed in.
 * Then a new account next to Alice's goes, and at the very end Alice's own: she rents and shares.
 */
async function accountChecks(hub) {
  let nodes;
  const row = async (sql, params) => (await hub.sql(sql, params))[0];
  const openMe = async (name) => {
    tapNow('tab_me');
    await ui.sleep(1000);
    await scrollTop();
    return ui.waitFor((ns) => ui.textOf(ns, 'profile_name') === name, { timeout: 30_000 });
  };
  const askDelete = async () => {
    await scrollTo('open_delete_account');
    tapNow('open_delete_account');
    await ui.waitFor('delete_account_title', { timeout: 15_000 });
    await ui.sleep(800);
    return ui.dump();
  };
  /** Says yes to the question where the hub must refuse: the app's sentence, a picture, then "Keep my account". */
  const refused = async (picture) => {
    await askDelete();
    tapNow('confirm_delete_account');
    const { nodes: ns } = await ui.waitFor('delete_account_error', { timeout: 60_000 }).catch(() => ({ nodes: ui.dump() }));
    shot(picture);
    tapNow('keep_account');
    await ui.waitFor('tab_me', { timeout: 15_000 });
    const { n } = await row('select count(*)::int as n from profiles where id = $1', [hub.appUid]);
    return n === 1 ? ui.textOf(ns, 'delete_account_error') : 'the account is gone';
  };
  const reallyDelete = async (picture) => {
    tapNow('confirm_delete_account');
    const { nodes: ns } = await ui.waitFor('signin_google', { timeout: 60_000 }).catch(() => ({ nodes: ui.dump() }));
    shot(picture);
    return ns;
  };

  // ------------------------------------------------------------------ 50-51 the MOD badge; the owner's account stays
  ({ nodes } = await openMe(APP_USER));
  check('a normal account has no MOD badge', !ui.find(nodes, 'mod_badge'));
  const owner = await row('select owner_id from hub_meta where id = 1');
  const login = await row('select provider from auth.users where id = $1', [hub.appUid]);
  await hub.sql('update hub_meta set owner_id = $1 where id = 1', [hub.appUid]);
  // The rights count for Google accounts only. Undone below: the next test login looks for a test account.
  await hub.sql(`update auth.users set provider = 'google' where id = $1`, [hub.appUid]);
  try {
    await refreshNow();
    ({ nodes } = await ui.waitFor('mod_badge', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
    const name = ui.find(nodes, 'profile_name');
    const badge = ui.find(nodes, 'mod_badge');
    check('the owner and mods have a MOD badge right next to their name',
      ui.textOf(nodes, 'mod_badge') === 'MOD' && badge.x1 >= name.x2 && badge.y > name.y1 && badge.y < name.y2, ui.textOf(nodes, 'mod_badge'));
    shot('50-mod-badge.png');
    const why = await refused('51-delete-owner.png');
    check('the owner\'s account can\'t be deleted in the app: one plain sentence, still signed in',
      why === 'The owner\'s account can\'t be deleted in the app.', why);
  } finally {
    await hub.sql('update auth.users set provider = $2 where id = $1', [hub.appUid, login.provider]);
    await hub.sql('update hub_meta set owner_id = $1 where id = 1', [owner.owner_id]);
  }
  await scrollTop();
  await refreshNow();
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'profile_name') && !ui.find(ns, 'mod_badge'), { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  check('the badge goes away with the rights', ui.find(nodes, 'profile_name') && !ui.find(nodes, 'mod_badge'));

  // ------------------------------------------------------------------ 52-53 an older hub, and no internet
  await hub.sql('alter function public.delete_my_account() rename to delete_my_account_off', [], { reloadApi: true });
  let why = await refused('52-delete-older-hub.png');
  await hub.sql('alter function public.delete_my_account_off() rename to delete_my_account', [], { reloadApi: true });
  check('an older hub without "delete my account": nothing is deleted, still signed in', why === 'This needs an online update first, so nothing was deleted.', why);
  networkOff = true;
  setNetwork(false);
  await ui.sleep(3000);
  why = await refused('53-delete-offline.png');
  setNetwork(true);
  networkOff = false;
  check('no internet: nothing is deleted, still signed in', why === 'No internet right now. Please try again when you are back online.', why);
  await ui.sleep(5000);
  await refreshNow();
  await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Working', { timeout: 60_000 }).catch(() => null);

  // ------------------------------------------------------------------ 54-55 a dearer backup PC waits for my yes
  const live = await row(`select id, state from rentals where renter = $1 and state in ('starting', 'active', 'failover') order by kind = 'minipc' desc, created_at limit 1`, [hub.appUid]);
  // Like the hub does it: the PC has moved already ("failover") and stays so until the answer.
  await hub.sql(`update rentals set state = 'failover', price_ask_micro = 3500000, price_before_micro = 2500000 where id = $1`, [live.id]);
  await scrollTop();
  await refreshNow();
  await ui.sleep(3000);
  ({ nodes } = await scrollTo('price_question').catch(() => ({ nodes: ui.dump() })));
  check('a dearer next PC: my rental says both prices, where to answer, and that I pay nothing until then',
    ui.textOf(nodes, 'price_question') === 'Your host left and the next PC costs more: 3.5 credits per hour instead of 2.5. Say yes or no in the Windows app. You pay nothing until you say yes.',
    ui.textOf(nodes, 'price_question'));
  shot('54-price-question.png');
  await hub.sql('update rentals set state = $2, price_ask_micro = null, price_before_micro = null where id = $1', [live.id, live.state]);
  const old = await row(`select id, end_reason from rentals where renter = $1 and state = 'ended' and started_at is not null order by ended_at desc limit 1`, [hub.appUid]);
  await hub.sql(`update rentals set end_reason = 'never_ready', price_ask_micro = 3500000 where id = $1`, [old.id]);
  tapNow('tab_history');
  await ui.waitFor('seg_mine', { timeout: 20_000 });
  tapNow('seg_mine');
  await refreshNow();
  ({ nodes } = await scrollTo(/ · you did not answer the price question in 45 minutes$/).catch(() => ({ nodes: ui.dump() })));
  check('History says that I did not answer the price question', ui.find(nodes, / · you did not answer the price question in 45 minutes$/),
    texts(nodes, 'activity_detail').join(' | '));
  shot('55-history-price-question.png');
  await hub.sql('update rentals set end_reason = $2, price_ask_micro = null where id = $1', [old.id, old.end_reason]);

  // ------------------------------------------------------------------ 56 "Join our Discord" opens the hub's invite in the browser
  await openMe(APP_USER);
  ({ nodes } = await scrollTo('join_discord'));
  check('Me has "Join our Discord" with its tag', ui.textOf(nodes, 'join_discord') === 'Join our Discord | FREE CREDIT GIVEAWAYS', ui.textOf(nodes, 'join_discord'));
  shot('56-me-discord.png');
  tapNow('join_discord');
  const { discord_invite: invite } = await row('select discord_invite from hub_meta where id = 1');
  const address = await waitUntil('the invite in the browser', () => {
    const ns = ui.dump();
    // A fresh browser may ask its own first-run questions first: skip them.
    const skip = ns.find((n) => n.package !== PKG && /^(Accept & continue|Use without an account|No thanks|Got it)$/.test(n.text || ''));
    if (skip) {
      ui.tapAt(skip.x, skip.y);
      return null;
    }
    const bar = ns.find((n) => n.package !== PKG && n.id === 'url_bar');
    return /discord\.(gg|com)/.test(bar?.text || '') ? bar.text : null;
  }, 60_000).catch(() => '');
  shot('56b-discord-in-browser.png', { audit: false });
  check('"Join our Discord" opens the hub\'s invite in the browser', address.endsWith(`/${invite.split('/').pop()}`), `${address || topActivity()} (hub: ${invite})`);
  ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-f', '0x10200000', '-n', `${PKG}/.MainActivity`]);
  await ui.waitFor('tab_me', { timeout: 30_000 });
  await scrollTop();

  // ------------------------------------------------------------------ 57 a new account goes for good, the other one stays on the phone
  const known = await row('select terms_version from profiles where display_name = $1', [NEW_USER]);
  await openDeveloper('screen_title');
  await devLogin(NEW_USER);
  if (known?.terms_version !== termsVersion()) await agreeToTerms('terms_adult');
  await ui.waitFor('tab_me', { timeout: 40_000 });
  await openMe(NEW_USER);
  const nia = await row('select id, email from profiles where display_name = $1', [NEW_USER]);
  const people = async () => (await row('select count(*)::int as n from profiles', [])).n;
  let before = await people();
  nodes = await askDelete();
  check('the question says which account goes', ui.find(nodes, nia.email), texts(nodes, /@/).join(' | '));
  shot('57-delete-new-account.png');
  nodes = await reallyDelete('57b-after-delete.png');
  check('after the hub\'s OK the app is signed out and forgets this account; the other one stays on the phone',
    ui.find(nodes, 'signin_google') && ui.find(nodes, `Continue as ${APP_USER}`) && !ui.find(nodes, `Continue as ${NEW_USER}`), texts(nodes, /^Continue as /).join(' | '));
  const code = crypto.createHash('sha256').update(`fastcompute-account-v1:${nia.email.toLowerCase()}`).digest('hex');
  let left = await row(`select (select count(*)::int from profiles where id = $1) as profile, (select count(*)::int from auth.users where id = $1) as login,
    (select count(*)::int from deleted_accounts where id_hash = $2) as code`, [nia.id, code]);
  check('the hub really deleted it: no profile and no login any more, only the scrambled code stays; nobody else is gone',
    left.profile === 0 && left.login === 0 && left.code === 1 && await people() === before - 1, JSON.stringify(left));

  // ------------------------------------------------------------------ 58 at the very end: an account that rents and shares
  tapNow(`Continue as ${APP_USER}`);
  await ui.waitFor('tab_me', { timeout: 40_000 });
  await openMe(APP_USER);
  before = await people();
  const had = `select (select count(*)::int from profiles where id = $1) as profile, (select count(*)::int from auth.users where id = $1) as login,
    (select count(*)::int from devices where owner = $1) as pcs, (select count(*)::int from rentals where renter = $1) as rentals`;
  const first = await row(had, [hub.appUid]);
  await askDelete();
  nodes = await reallyDelete('58-after-delete-alice.png');
  check('an account that rents and shares can be deleted too: signed out, and the phone forgets it',
    ui.find(nodes, 'signin_google') && !ui.find(nodes, `Continue as ${APP_USER}`), texts(nodes, /^Continue as /).join(' | ') || 'no account left on the phone');
  left = await row(had, [hub.appUid]);
  check('its profile, login, PCs and rentals are gone from the hub; nobody else is gone',
    first.pcs > 0 && first.rentals > 0 && Object.values(left).every((n) => n === 0) && await people() === before - 1, `${JSON.stringify(first)} -> ${JSON.stringify(left)}`);
}

// ------------------------------------------------------------------ --tour: every screen, several sizes, layout checks

const tourIssues = { small: [], targets: [], labels: [], overlaps: [], offscreen: [] };

/** The screen's density (dots per inch, an override first) and size in pixels (asked once per screen size). */
let screenCache = null;
function screenNow() {
  if (screenCache) return screenCache;
  const d = ui.adb(['shell', 'wm', 'density']);
  const s = ui.adb(['shell', 'wm', 'size']);
  const dpi = Number((/Override density: (\d+)/.exec(d) || /Physical density: (\d+)/.exec(d) || [])[1] || 420);
  const [w, h] = ((/Override size: (\d+)x(\d+)/.exec(s) || /Physical size: (\d+)x(\d+)/.exec(s) || []).slice(1).map(Number));
  screenCache = { dpi, scale: dpi / 160, w: w || 1080, h: h || 2400 };
  return screenCache;
}

/** Changes the emulator's screen size and density (null: back to normal). */
async function setScreen(size, density) {
  ui.adb(['shell', 'wm', 'size', size || 'reset']);
  ui.adb(['shell', 'wm', 'density', density || 'reset']);
  screenCache = null;
  await ui.sleep(4000);
}

/**
 * Layout checks on what is on screen now (app nodes only):
 * - every button is at least 48 x 48 dp (rows cut by a scrolling list's edge are skipped);
 * - every button has words or a TalkBack label (on itself or inside it);
 * - no two pieces of text overlap; no text sticks out of the screen.
 */
function auditLayout(name, nodes, screen = screenNow()) {
  const { scale, w } = screen;
  const app = nodes.filter((n) => n.package === PKG && n.x2 > n.x1 && n.y2 > n.y1);
  const scrollers = app.filter((n) => n.scrollable === 'true');
  const inside = (a, b) => a.x1 >= b.x1 && a.x2 <= b.x2 && a.y1 >= b.y1 && a.y2 <= b.y2;
  const cutByScroller = (n) => scrollers.some((s) => inside(n, { x1: s.x1, x2: s.x2, y1: s.y1 - 2000, y2: s.y2 + 2000 })
    && (n.y1 <= s.y1 + 2 || n.y2 >= s.y2 - 2));
  for (const n of app.filter((x) => x.clickable === 'true')) {
    if (cutByScroller(n)) continue;
    const wDp = (n.x2 - n.x1) / scale;
    const hDp = (n.y2 - n.y1) / scale;
    const label = n.text || n['content-desc'] || app.filter((c) => c !== n && inside(c, n)).map((c) => c.text || c['content-desc']).find(Boolean);
    const what = n.id || label || `${n.class}@${n.x},${n.y}`;
    if (wDp < 47.5 || hDp < 47.5) tourIssues.targets.push(`${name}: ${what} is ${wDp.toFixed(0)} x ${hDp.toFixed(0)} dp`);
    if (!label) tourIssues.labels.push(`${name}: ${what} has no words or label`);
  }
  const textNodes = app.filter((n) => n.text);
  // A message at the bottom (snackbar) floats over the list on purpose.
  const floating = app.filter((n) => n.id === 'message');
  for (let i = 0; i < textNodes.length; i += 1) {
    const a = textNodes[i];
    if (a.x2 > w + 1 || a.x1 < -1) tourIssues.offscreen.push(`${name}: "${a.text.slice(0, 40)}"`);
    for (let j = i + 1; j < textNodes.length; j += 1) {
      const b = textNodes[j];
      if (floating.some((f) => inside(a, f) || inside(b, f))) continue;
      const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      if (ox <= 2 || oy <= 2) continue;
      // A text inside another node's bounds (a field's label inside the field) is fine.
      if (inside(a, b) || inside(b, a)) continue;
      const smaller = Math.min((a.x2 - a.x1) * (a.y2 - a.y1), (b.x2 - b.x1) * (b.y2 - b.y1));
      if (ox * oy > smaller * 0.15) tourIssues.overlaps.push(`${name}: "${a.text.slice(0, 30)}" / "${b.text.slice(0, 30)}"`);
    }
  }
}

/** A screenshot plus the screen's nodes (for the contrast measurement in scripts/android-contrast.py) and the checks. */
async function tourShot(name) {
  await ui.sleep(700);
  const nodes = ui.dump();
  shot(`${name}.png`, { audit: false });
  for (const n of nodes) {
    if (n.package !== PKG) continue;
    const text = `${n.text || ''} ${n['content-desc'] || ''}`;
    if (/\p{Extended_Pictographic}/u.test(text)) emojiSeen.push(`${name}: ${text.trim()}`);
  }
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify({ screen: screenNow(), nodes: nodes.filter((n) => n.package === PKG) }));
  auditLayout(name, nodes);
  return nodes;
}

/** Back to the top of the list on screen (works on any screen size). */
async function tourTop() {
  const { h } = screenNow();
  for (let i = 0; i < 6; i += 1) {
    ui.adb(['shell', 'input', 'swipe', '300', String(Math.round(h * 0.3)), '300', String(Math.round(h * 0.8)), '150']);
    await ui.sleep(250);
  }
  await ui.sleep(600);
}

/** Every screen of every tab: from the top, then scrolled until the list ends (at most [max] screens). */
async function tourTabs(prefix, max = 4) {
  for (const t of ['tab_market', 'tab_history', 'tab_wallet', 'tab_me']) {
    await ui.waitFor(t, { timeout: 20_000 });
    tapNow(t);
    await ui.sleep(2500);
    await tourTop();
    let last = '';
    for (let i = 0; i < max; i += 1) {
      const nodes = await tourShot(`${prefix}-${t.slice(4)}${i ? `-${i + 1}` : ''}`);
      const sig = nodes.filter((n) => n.text).map((n) => n.text).join('|');
      if (sig === last) break;
      last = sig;
      const { h } = screenNow();
      ui.adb(['shell', 'input', 'swipe', '300', String(Math.round(h * 0.7)), '300', String(Math.round(h * 0.3)), '900']);
      await ui.sleep(900);
    }
    await tourTop();
  }
}

function cutOff() {
  return [...new Set(ui.adb(['logcat', '-d', '-s', 'FastComputeLayout:D']).match(/cut off: .*/g) || [])];
}

/** --tour: screenshots of every screen (normal, small 360 x 640 dp, tablet 800 x 1280 dp, big text) and layout checks. */
async function tourRun(hub) {
  ui.adb(['shell', 'pm', 'clear', PKG]);
  ui.adb(['shell', 'am force-stop com.google.android.apps.nexuslauncher; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null']);
  setNetwork(true);
  ui.adb(['logcat', '-c']);
  let { nodes } = await startFreshApp();
  nodes = await tourShot('01-signin');
  check('sign-in: the word logo, three simple lines and "Sign in with Google"',
    ui.find(nodes, 'app_title') && ui.find(nodes, 'Free credits for short ads') && ui.find(nodes, 'Sign in with Google'));
  ({ nodes } = await openDeveloper());
  await tourShot('02-developer');
  if (ui.textOf(nodes, 'dev_hub_url') !== DEVICE_HUB_URL) {
    tapNow('dev_hub_url');
    await ui.sleep(500);
    ui.clearField(60);
    ui.typeText(DEVICE_HUB_URL);
    await ui.sleep(500);
  }
  tapNow('dev_use_local');
  await ui.waitFor((ns) => /Local test hub/.test(ui.textOf(ns, 'dev_hub_now') || ''));
  await devLogin(APP_USER);
  // For this run Alice is the owner (Google accounts only), so the MOD badge next to her name is on every screen size.
  await hub.sql('update hub_meta set owner_id = $1 where id = 1', [hub.appUid]);
  await hub.sql(`update auth.users set provider = 'google' where id = $1`, [hub.appUid]);
  ({ nodes } = await ui.waitFor((ns) => ui.findAll(ns, 'request_card').length >= 1 && ui.textOf(ns, 'status_word'), { timeout: 40_000 }));
  check('Market: the top bar has the title, the status chip and Refresh; requests come first',
    ui.find(nodes, 'screen_title') && ui.textOf(nodes, 'status_word') === 'Working' && ui.find(nodes, 'Refresh')
      && ui.find(nodes, 'requests_title').y < ui.find(nodes, 'request_card').y);
  await tourTabs('03');

  // Pages opened from Me, and the dialogs.
  tapNow('tab_me');
  ({ nodes } = await scrollTo('open_help'));
  tapNow('open_help');
  ({ nodes } = await ui.waitFor('help_question', { timeout: 15_000 }));
  tapNow('help_question');
  await ui.waitFor('help_answer', { timeout: 10_000 }).catch(() => null);
  nodes = await tourShot('04-help');
  check('Help: a Back button with a label, questions that open', ui.find(nodes, 'help_close') && ui.find(nodes, 'Back') && ui.find(nodes, 'help_answer'));
  tapNow('help_close');
  ({ nodes } = await scrollTo('open_licenses'));
  tapNow('open_licenses');
  await ui.waitFor('licenses_screen', { timeout: 15_000 });
  await tourShot('05-licenses');
  tapNow('licenses_close');
  ({ nodes } = await scrollTo('open_terms'));
  tapNow('open_terms');
  await ui.waitFor('terms_close', { timeout: 15_000 });
  await tourShot('06-terms-read');
  tapNow('terms_close');
  ({ nodes } = await scrollTo('sign_out'));
  tapNow('sign_out');
  await ui.waitFor('confirm_sign_out', { timeout: 10_000 });
  await tourShot('07-sign-out-dialog');
  tapNow('cancel_sign_out');
  await ui.sleep(800);
  await scrollTop();
  ({ nodes } = await scrollTo('report_user'));
  tapNow('report_user');
  await ui.waitFor('report_reason_mining', { timeout: 15_000 });
  await tourShot('08-report-dialog');
  ui.key('KEYCODE_BACK');
  await ui.sleep(800);

  // Small phone (360 x 640 dp).
  ui.adb(['logcat', '-c']);
  await setScreen('720x1280', '320');
  try {
    await tourTabs('09-small', 5);
    nodes = ui.dump();
    const badge = ui.find(nodes, 'mod_badge');
    check('small phone (360 x 640 dp): the MOD badge is on screen, next to the name',
      ui.textOf(nodes, 'mod_badge') === 'MOD' && badge.x2 <= screenNow().w && badge.x1 >= ui.find(nodes, 'profile_name').x2);
    const cut = cutOff();
    check('small phone (360 x 640 dp): no text is cut off', cut.length === 0, cut.slice(0, 5).join(' | ') || 'all 4 tabs, every screen');
  } finally {
    await setScreen(null, null);
  }
  // Tablet (800 x 1280 dp): the content stays a readable width, in the middle.
  ui.adb(['logcat', '-c']);
  await setScreen('1600x2560', '320');
  try {
    await tourTabs('10-tablet', 2);
    tapNow('tab_market');
    await ui.sleep(2000);
    nodes = ui.dump();
    const card = ui.find(nodes, 'sharing_row') || ui.find(nodes, 'request_card');
    const { scale, w } = screenNow();
    check('tablet: cards are at most 640 dp wide and centered', card && (card.x2 - card.x1) / scale <= 642 && Math.abs((card.x1 + card.x2) / 2 - w / 2) < 4 * scale,
      card ? `${((card.x2 - card.x1) / scale).toFixed(0)} dp wide` : 'no card');
    const cut = cutOff();
    check('tablet: no text is cut off', cut.length === 0, cut.slice(0, 5).join(' | '));
  } finally {
    await setScreen(null, null);
  }
  // Big text (Android font size 130%).
  ui.adb(['logcat', '-c']);
  ui.adb(['shell', 'settings', 'put', 'system', 'font_scale', '1.3']);
  await ui.sleep(4000);
  try {
    await tourTabs('11-bigtext', 4);
    const cut = cutOff();
    check('big text (130%): no text is cut off', cut.length === 0, cut.slice(0, 5).join(' | '));
  } finally {
    ui.adb(['shell', 'settings', 'put', 'system', 'font_scale', '1.0']);
  }
  await ui.sleep(3000);

  // A brand-new account: the Terms first, then the friendly empty lists.
  await openDeveloper('screen_title');
  await devLogin(NEW_USER);
  ({ nodes } = await ui.waitFor('terms_screen', { timeout: 30_000 }));
  await tourShot('12-terms-first');
  // "I am under 13": the note and "Agree" off; then the same on a small phone with big text (the choices scroll there).
  tapNow('terms_under13');
  await ui.waitFor('terms_under13_note', { timeout: 10_000 }).catch(() => null);
  nodes = await tourShot('12a-terms-under-13');
  check('Terms: "I am under 13" shows the note and keeps "Agree" off',
    ui.find(nodes, 'terms_under13_note') && ui.find(nodes, 'terms_agree')?.enabled === 'false');
  ui.adb(['logcat', '-c']);
  ui.adb(['shell', 'settings', 'put', 'system', 'font_scale', '1.3']);
  await setScreen('720x1280', '320');
  try {
    nodes = await tourShot('12c-terms-small-bigtext');
    const { h, scale } = screenNow();
    const note = ui.find(nodes, 'terms_under13_note');
    const agree = ui.find(nodes, 'terms_agree');
    const box = ui.find(nodes, 'terms_text');
    check('Terms on a small phone with big text: the note and the buttons are on screen, the text keeps room',
      note && agree && box && note.y2 > note.y1 && agree.y2 <= h && (box.y2 - box.y1) / scale >= 60,
      note && agree && box ? `note y ${note.y1}-${note.y2}, Agree y ${agree.y1}-${agree.y2}, Terms text ${Math.round((box.y2 - box.y1) / scale)} dp high` : 'missing');
    const cut = cutOff();
    check('Terms on a small phone with big text: no text is cut off', cut.length === 0, cut.slice(0, 5).join(' | '));
  } finally {
    ui.adb(['shell', 'settings', 'put', 'system', 'font_scale', '1.0']);
    await setScreen(null, null);
  }
  tapNow('terms_adult');
  await ui.sleep(600);
  await tourShot('12b-terms-chosen');
  tapNow('terms_agree');
  await ui.waitFor('tab_market', { timeout: 30_000 });
  tapNow('tab_history');
  ({ nodes } = await ui.waitFor('history_empty', { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  nodes = await tourShot('13-empty-history');
  check('a new account sees a friendly empty list (picture, title, one line)', ui.find(nodes, 'history_empty') && ui.find(nodes, 'Nothing yet'));
  tapNow('seg_credits');
  await ui.sleep(1500);
  await tourShot('13b-new-wallet-history');
  tapNow('tab_me');
  await ui.sleep(2000);
  await tourShot('14-new-me');

  // No internet: the status chip says "Offline".
  setNetwork(false);
  await ui.sleep(3000);
  tapNow('Refresh');
  ({ nodes } = await ui.waitFor((ns) => ui.textOf(ns, 'status_word') === 'Offline', { timeout: 40_000 }).catch(() => ({ nodes: ui.dump() })));
  await tourShot('15-offline');
  setNetwork(true);
  await ui.sleep(4000);

  // Out of support.
  const [meta] = await hub.sql('select min_app, latest_app from hub_meta where id = 1');
  await hub.sql(`update hub_meta set min_app = '9.0.0.0', latest_app = '9.0.0.0' where id = 1`);
  ui.adb(['shell', 'am', 'force-stop', PKG]);
  ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
  await ui.waitFor('out_of_support_screen', { timeout: 45_000 }).catch(() => null);
  await tourShot('16-out-of-support');
  await hub.sql('update hub_meta set min_app = $1, latest_app = $2 where id = 1', [meta.min_app, meta.latest_app]);
  ui.adb(['shell', 'am', 'force-stop', PKG]);
  ui.adb(['shell', 'am', 'start', '-n', `${PKG}/.MainActivity`]);
  await ui.waitFor('tab_market', { timeout: 45_000 }).catch(() => null);

  // A banned account (the hub's words, only "Sign out").
  const [nia] = await hub.sql('select id from profiles where display_name = $1', [NEW_USER]);
  if (nia) {
    await hub.sql(`update profiles set banned_at = now(), ban_reason = 'testing the screen' where id = $1`, [nia.id]);
    // The app may notice by itself first (it refreshes every 15 s).
    if (ui.find(ui.dump(), 'tab_wallet')) tapNow('tab_wallet');
    await ui.waitFor('blocked_screen', { timeout: 45_000 }).catch(() => null);
    await tourShot('17-banned');
    await hub.sql('update profiles set banned_at = null, ban_reason = null where id = $1', [nia.id]);
  }

  layoutChecks();
}

/** The layout checks over every screen seen (and no emojis anywhere). */
function layoutChecks() {
  const counts = Object.entries(tourIssues).map(([k, v]) => `${k} ${v.length}`).join(', ');
  check('every button is at least 48 x 48 dp', tourIssues.targets.length === 0, tourIssues.targets.slice(0, 6).join(' | '));
  check('every button has words or a TalkBack label', tourIssues.labels.length === 0, tourIssues.labels.slice(0, 6).join(' | '));
  check('no text overlaps other text', tourIssues.overlaps.length === 0, tourIssues.overlaps.slice(0, 6).join(' | '));
  check('no text sticks out of the screen', tourIssues.offscreen.length === 0, tourIssues.offscreen.slice(0, 6).join(' | '));
  check('no emoji characters in the app', emojiSeen.length === 0, emojiSeen.slice(0, 3).join(' | '));
  fs.writeFileSync(path.join(OUT, 'tour-issues.json'), JSON.stringify(tourIssues, null, 2));
  console.log(`      layout issues: ${counts}`);
}

/** --audit: the layout checks on a --tour folder's saved screens (no phone needed). */
function auditFolder() {
  const files = fs.readdirSync(OUT).filter((f) => /^\d.*\.json$/.test(f)).sort();
  for (const f of files) {
    const { screen, nodes } = JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
    const name = f.replace(/\.json$/, '');
    auditLayout(name, nodes, screen);
    for (const n of nodes) {
      const text = `${n.text || ''} ${n['content-desc'] || ''}`;
      if (/\p{Extended_Pictographic}/u.test(text)) emojiSeen.push(`${name}: ${text.trim()}`);
    }
  }
  console.log(`      ${files.length} screens checked`);
  layoutChecks();
}

// ------------------------------------------------------------------ hub v9 ad safety, "Check my connection", sign-in awake

/** Watches the loaded test ad to its reward, then closes it. Returns once the app is in front again. */
async function watchTestAd(onReward) {
  ui.adb(['logcat', '-c']);
  await ui.waitFor((ns) => ui.find(ns, 'watch_ad')?.enabled === 'true', { timeout: 90_000 });
  tapNow('watch_ad');
  await waitUntil('the ad opens', () => /AdActivity/.test(topActivity()), 40_000);
  await waitUntil('AdMob grants the reward', () => /reward earned/.test(ui.adb(['logcat', '-d', '-s', 'FastComputeAds:D'])), 150_000, 1500);
  if (onReward) await onReward();
  await waitUntil('the ad closes', async () => {
    if (!/AdActivity/.test(topActivity())) return true;
    await dismissSystemDialogs();
    ui.key('KEYCODE_BACK');
    await ui.sleep(1500);
    return !/AdActivity/.test(topActivity());
  }, 120_000, 300);
  await dismissSystemDialogs();
}

/** Taps the screen's Refresh button (it is a spinner while a refresh runs: then that refresh is enough). */
async function refreshNow() {
  await ui.waitFor('Refresh', { timeout: 20_000 }).catch(() => null);
  try {
    tapNow('Refresh');
  } catch {
    // a refresh is running already
  }
}

/** The Wallet's ad card after a refresh: [want] decides when the card shows the expected state. */
async function walletAfterRefresh(want, timeout = 30_000) {
  await refreshNow();
  return ui.waitFor(want, { timeout }).catch(() => ({ nodes: ui.dump() }));
}

/**
 * Hub v14 ad safety on the Wallet, for a fresh account: each answer the hub can give this app (no limit on how many,
 * "Still here?" after 3 hours, a 6-hour pause, a warning, a reward checked by AdMob, a blocked account), with a real
 * test ad where one is needed.
 */
async function adSafetyChecks(hub) {
  let nodes;
  const ADS_USER = 'Ada Ads';
  ({ nodes } = await openDeveloper(ui.find(ui.dump(), 'app_title') ? 'app_title' : 'screen_title'));
  await devLogin(ADS_USER);
  await agreeToTerms('terms_adult');
  await ui.waitFor('tab_market', { timeout: 30_000 });
  const [row] = await hub.sql('select id from profiles where display_name = $1', [ADS_USER]);
  const uid = row.id;
  const q = (sql) => hub.sql(sql, [uid]);
  const addClaims = (n) => hub.sql(`insert into ad_claims (user_id, created_at) select $1, now() - interval '10 minutes' from generate_series(1, ${n})`, [uid]);
  // One ad every 15 minutes for the last 3 hours and 10 minutes, without a 20-minute break.
  const addStreak = () => hub.sql(`insert into ad_claims (user_id, created_at) select $1, now() - make_interval(mins => m)
    from generate_series(10, 190, 15) m`, [uid]);
  const reset = async () => {
    await q('delete from ad_claims where user_id = $1');
    await q(`update profiles set next_ad_at = null, ad_ban_until = null, ban_until = null, banned_at = null, ban_reason = null, ad_strikes = 0,
      ad_last_strike_at = null, ad_strike_ends_at = null, ad_forgiven_at = null, ad_still_asked_at = null, ad_keep_going_at = null where id = $1`);
  };
  tapNow('tab_wallet');
  ({ nodes } = await ui.waitFor((ns) => /\d/.test(ui.textOf(ns, 'platform_balance') || ''), { timeout: 30_000 }));
  check('ads: a new account may watch an ad ("Watch an ad (+50 credits)")', ui.find(nodes, 'Watch an ad (+50 credits)') && !ui.find(nodes, 'ad_hint'));

  // No limit on how many: 40 ads in the last 3 hours (more than the old limit of 35), and ads are still allowed.
  await addClaims(40);
  ({ nodes } = await walletAfterRefresh((ns) => ui.find(ns, 'watch_ad')?.enabled === 'true'));
  check('ads: no limit on how many (40 ads in 3 hours, the button is on, no limit note)',
    ui.find(nodes, 'watch_ad')?.enabled === 'true' && !ui.find(nodes, 'ad_limit') && !ui.find(nodes, 'ad_hint'), ui.textOf(nodes, 'ad_status'));
  shot('40-ads-no-limit.png');

  // 3 hours of ads without a break: "Still here?" with the hub's words and Keep going instead of the ad button.
  await reset();
  await addStreak();
  ({ nodes } = await walletAfterRefresh((ns) => ui.find(ns, 'ad_keep_going')));
  check('ads: after 3 hours of ads the hub asks "Still here?", with Keep going instead of the ad button',
    /Still here\?/.test(ui.textOf(nodes, 'ad_still_here') || '') && ui.find(nodes, 'ad_keep_going')?.enabled === 'true' && !ui.find(nodes, 'watch_ad')
      && ui.textOf(nodes, 'ad_status') === 'More ads after you tap Keep going.',
    `${ui.textOf(nodes, 'ad_status')} / ${ui.textOf(nodes, 'ad_still_here')}`);
  shot('41-ads-still-here.png');
  tapNow('ad_keep_going');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'watch_ad')?.enabled === 'true' && !ui.find(ns, 'ad_still_here'), { timeout: 30_000 })
    .catch(() => ({ nodes: ui.dump() })));
  const [kept] = await q('select ad_keep_going_at, ad_strikes from profiles where id = $1');
  check('ads: Keep going brings the ad button back (the hub noted it, no strike)',
    ui.find(nodes, 'watch_ad')?.enabled === 'true' && Boolean(kept.ad_keep_going_at) && Number(kept.ad_strikes) === 0,
    `${ui.textOf(nodes, 'ad_status')} / keep going at ${kept.ad_keep_going_at}, strikes ${kept.ad_strikes}`);

  // A warning: an earlier strike long forgiven, then "Still here?" answered faster than a person can (like a bot).
  // (adb can't tap within 0.7 seconds, so the hub's ask time is moved forward instead.)
  await reset();
  await q(`update profiles set ad_strikes = 1, ad_last_strike_at = now() - interval '3 days', ad_strike_ends_at = now() - interval '2 days'
    where id = $1`);
  await addStreak();
  ({ nodes } = await walletAfterRefresh((ns) => ui.find(ns, 'ad_keep_going')));
  await q(`update profiles set ad_still_asked_at = now() + interval '10 minutes' where id = $1`);
  tapNow('ad_keep_going');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'ad_warning'), { timeout: 30_000 }).catch(() => ({ nodes: ui.dump() })));
  check('ads: a bot-like answer gets an orange warning with the hub\'s words, and a countdown',
    /only a warning/.test(ui.textOf(nodes, 'ad_warning') || '') && /^Next ad in \d/.test(ui.textOf(nodes, 'ad_status') || ''),
    `${ui.textOf(nodes, 'ad_status')} / ${ui.textOf(nodes, 'ad_warning')}`);
  shot('43-ads-warning.png');

  // A 6-hour pause (1st strike): a red card and "Ads come back in 5:59:59".
  await reset();
  await q(`update profiles set ad_ban_until = now() + interval '6 hours', ad_strikes = 1, ad_last_strike_at = now(),
    ad_strike_ends_at = now() + interval '6 hours' where id = $1`);
  ({ nodes } = await walletAfterRefresh((ns) => /^Ads come back in 5:\d\d:\d\d$/.test(ui.textOf(ns, 'ad_status') || '')));
  check('ads: a 6-hour pause shows a red card with the hub\'s words and "Ads come back in 5:59:.."',
    /paused for 6 hours/.test(ui.textOf(nodes, 'ad_paused') || '') && /^Ads come back in 5:5\d:\d\d$/.test(ui.textOf(nodes, 'ad_status') || ''),
    `${ui.textOf(nodes, 'ad_status')} / ${ui.textOf(nodes, 'ad_paused')}`);
  check('ads: the button is off during the pause', ui.find(nodes, 'watch_ad')?.enabled === 'false');
  shot('42-ads-paused.png');

  // The timer ends: the app asks the hub again (it never assumes ads are allowed).
  await q(`update profiles set ad_ban_until = now() + interval '20 seconds' where id = $1`);
  ({ nodes } = await walletAfterRefresh((ns) => /^Ads come back in 0:[0-2]\d$/.test(ui.textOf(ns, 'ad_status') || '')));
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'watch_ad')?.enabled === 'true' && !ui.find(ns, 'ad_paused'), { timeout: 60_000 })
    .catch(() => ({ nodes: ui.dump() })));
  check('ads: when the timer ends the app asks the hub again, and the button comes back',
    ui.find(nodes, 'watch_ad')?.enabled === 'true' && !ui.find(nodes, 'ad_paused'), ui.textOf(nodes, 'ad_status'));

  if (!args.includes('--skip-ad')) {
    // AdMob server-side verification: the app does not claim; it says "Checking your reward..." until the hub pays.
    await reset();
    await hub.sql('update hub_meta set ads_ssv = true where id = 1');
    ({ nodes } = await walletAfterRefresh((ns) => ui.find(ns, 'watch_ad')?.enabled === 'true', 90_000));
    const [{ credits_micro: beforeSsv }] = await q('select credits_micro from profiles where id = $1');
    await watchTestAd();
    nodes = ui.dump();
    const checkingText = ui.textOf(nodes, 'ad_status') || '';
    const checkingSeen = checkingText === 'Checking your reward...';
    shot('44-ads-checking.png');
    const [{ v }] = await hub.sql(`select ssv_ad_reward('e2e-ssv-' || floor(random() * 1e9)::text, $1::uuid) ->> 'status' as v`, [uid]);
    ({ nodes } = await ui.waitFor((ns) => num(ui.textOf(ns, 'platform_balance')) === credits(beforeSsv) + 50, { timeout: 30_000 })
      .catch(() => ({ nodes: ui.dump() })));
    const sources = await q('select source from ad_claims where user_id = $1');
    check('ads (AdMob checks rewards): "Checking your reward..." while the hub waits for Google',
      checkingSeen, checkingText || 'no status line');
    check('ads (AdMob checks rewards): the app never claims; Google\'s callback pays +50 and the app shows it',
      v === 'allowed' && num(ui.textOf(nodes, 'platform_balance')) === credits(beforeSsv) + 50 && sources.length === 1 && sources[0].source === 'ssv',
      `ssv ${v}, balance ${ui.textOf(nodes, 'platform_balance')}, claims ${sources.map((s) => s.source).join(',')}`);
    check('ads: the ad asked AdMob to verify the reward for this account', /server-side verification: user id set/.test(ui.adb(['logcat', '-d', '-s', 'FastComputeAds:D'])));
    await hub.sql('update hub_meta set ads_ssv = false where id = 1');
  }

  // Blocked for 90 days: the full-screen notice (the hub's words), and only "Sign out".
  await reset();
  await q(`update profiles set ban_until = now() + interval '90 days', ban_reason = 'using a bot or auto-clicker for ads', ad_strikes = 2 where id = $1`);
  await refreshNow();
  ({ nodes } = await ui.waitFor('blocked_screen', { timeout: 45_000 }).catch(() => ({ nodes: ui.dump() })));
  check('ads: a 90-day block shows the full-screen notice with the hub\'s words and only "Sign out"',
    ui.find(nodes, 'blocked_screen') && /blocked from FastCompute|banned from FastCompute/.test(ui.textOf(nodes, 'blocked_text') || '')
      && ui.find(nodes, 'blocked_sign_out') && !ui.find(nodes, 'blocked_try_again'), ui.textOf(nodes, 'blocked_text'));
  shot('45-ads-blocked.png');
  await reset();
  tapNow('blocked_sign_out');
  await ui.waitFor((ns) => ui.find(ns, 'signin_google') || ui.find(ns, 'tab_market'), { timeout: 30_000 }).catch(() => null);
}

/**
 * Me > "Delete my account" asks one question first. "Keep my account" changes nothing, and "Or use our website" opens
 * the page about it in the browser (app stores ask for this). Help shows the questions bundled from support/help.txt
 * (the newest has the graphics-card question).
 */
async function deleteAccountAndHelpChecks() {
  let nodes;
  tapNow('tab_me');
  await ui.sleep(1500);
  ({ nodes } = await scrollTo('join_discord'));
  check('Me has "Join our Discord" with its tag', ui.textOf(nodes, 'join_discord') === 'Join our Discord | FREE CREDIT GIVEAWAYS', ui.textOf(nodes, 'join_discord'));
  await scrollTo('open_delete_account');
  tapNow('open_delete_account');
  ({ nodes } = await ui.waitFor('delete_account_title', { timeout: 15_000 }));
  await ui.sleep(800);
  nodes = ui.dump();
  shot('39a-me-delete-account.png');
  check('Me > "Delete my account" asks one clear question first',
    ui.textOf(nodes, 'delete_account_title') === 'Delete your account for good?' && ui.find(nodes, /gone for good/) && ui.find(nodes, /free gift twice/)
      && ui.find(nodes, 'confirm_delete_account') && ui.find(nodes, 'keep_account'), texts(nodes, /\w/).join(' | '));
  tapNow('keep_account');
  await ui.waitFor((ns) => !ui.find(ns, 'delete_account_title'), { timeout: 10_000 });
  await scrollTo('open_delete_account');
  tapNow('open_delete_account');
  await ui.waitFor('delete_account_website', { timeout: 15_000 });
  tapNow('delete_account_website');
  // A fresh browser may ask its own first-run questions first: skip them.
  const page = await waitUntil('the delete-account page opens in the browser', async () => {
    const ns = ui.dump();
    const skip = ns.find((n) => n.package !== PKG && /^(Accept & continue|Use without an account|No thanks|Got it)$/.test(n.text || ''));
    if (skip) {
      ui.tapAt(skip.x, skip.y);
      return null;
    }
    return ns.some((n) => n.package !== PKG && /Delete your FastCompute account/.test(`${n.text || ''} ${n['content-desc'] || ''}`)) ? ns : null;
  }, 45_000).catch(() => null);
  await ui.sleep(1500);
  shot('39b-delete-account-page.png', { audit: false });
  check('"Or use our website" opens the "Delete your FastCompute account" page', page, page ? '' : topActivity());
  ui.key('KEYCODE_BACK');
  await ui.waitFor('keep_account', { timeout: 20_000 });
  tapNow('keep_account');
  await ui.waitFor('tab_me', { timeout: 20_000 });
  ({ nodes } = await scrollTo('open_help'));
  tapNow('open_help');
  await ui.waitFor('help_question', { timeout: 15_000 });
  ({ nodes } = await scrollTo(/graphics card I rented/).catch(() => ({ nodes: ui.dump() })));
  shot('39c-help.png');
  check('Help shows the newest questions (the graphics-card question)', ui.find(nodes, /graphics card I rented/), texts(nodes, /\?$/).join(' | '));
  tapNow('help_close');
  await ui.waitFor('tab_me', { timeout: 15_000 });
}

/** Help > "Check my connection": five checks with a dot and simple words, "Check again", and "Email us" when one fails. */
async function connectionCheckChecks() {
  let nodes;
  tapNow('tab_me');
  ({ nodes } = await scrollTo('open_help'));
  tapNow('open_help');
  await ui.waitFor('help_screen', { timeout: 15_000 });
  ({ nodes } = await scrollTo('check_connection'));
  tapNow('check_connection');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'connection_running') || ui.find(ns, 'connection_step_0'), { timeout: 20_000 }).catch(() => ({ nodes: ui.dump() })));
  check('connection check: "Checking..." with a spinner while it runs', ui.find(nodes, 'Checking...') || ui.find(nodes, 'connection_step_0'));
  ({ nodes } = await ui.waitFor('connection_step_0', { timeout: 60_000 }));
  ({ nodes } = await scrollToAll(['connection_step_0', 'check_again']).catch(() => scrollTo('check_again')));
  const steps = [0, 1, 2, 3, 4].map((i) => ui.textOf(nodes, `connection_step_${i}`) || '');
  check('connection check: five steps (Internet, hub address, hub, Google sign-in, sign-in helper), all working here',
    steps.filter(Boolean).length === 5 && /^Internet/.test(steps[0]) && /Sign-in helper on this phone/.test(steps[4]) && ui.textOf(nodes, 'connection_result') === 'Everything works.',
    steps.join(' | '));
  check('connection check: "Check again" and "Copy"; no "Email us" when everything works',
    ui.find(nodes, 'check_again') && ui.find(nodes, 'connection_copy') && !ui.find(nodes, 'connection_email'));
  shot('46-connection-ok.png');
  setNetwork(false);
  await ui.sleep(3000);
  tapNow('check_again');
  ({ nodes } = await ui.waitFor((ns) => ui.find(ns, 'connection_email') || ui.textOf(ns, 'connection_result') === 'Everything works.', { timeout: 90_000 })
    .catch(() => ({ nodes: ui.dump() })));
  ({ nodes } = await scrollTo('connection_step_0', { down: false }).catch(() => ({ nodes: ui.dump() })));
  const offline = ui.textOf(nodes, 'connection_step_0') || '';
  check('connection check without internet: the Internet line says what to do', /^Internet \| This phone is not connected to the internet/.test(offline), offline);
  ({ nodes } = await scrollTo('connection_email').catch(() => ({ nodes: ui.dump() })));
  check('connection check: a failed step offers "Email us" with the summary', ui.find(nodes, 'connection_email'));
  shot('47-connection-offline.png');
  setNetwork(true);
  await ui.sleep(4000);
  tapNow('help_close');
  await ui.waitFor('tab_me', { timeout: 15_000 });
}

/**
 * Back in front after a connection problem (V0.0.1.6): the app tries again by itself, without Refresh. Android 15+
 * blocks the network of apps in the background, so loads that failed there must not stay failed.
 */
async function resumeRetryChecks() {
  tapNow('tab_market');
  await ui.waitFor('sharing_row', { timeout: 30_000 });
  setNetwork(false);
  networkOff = true;
  await ui.sleep(4000);
  await waitUntil('the offline message', async () => {
    const ns = ui.dump();
    if (ui.find(ns, /^Can't reach the FastCompute hub/)) return true;
    if (ui.find(ns, 'Refresh')) ui.tap(ns, 'Refresh');
    return false;
  }, 60_000, 2500);
  ui.adb(['logcat', '-c']);
  ui.key('KEYCODE_HOME');
  await ui.sleep(2000);
  setNetwork(true);
  networkOff = false;
  await ui.sleep(8000); // the internet is back before the app is
  // Like tapping the app's icon: the same screen comes back to the front.
  ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-f', '0x10200000', '-n', `${PKG}/.MainActivity`]);
  const fixed = await waitUntil('the message goes away without Refresh', () => {
    const ns = ui.dump();
    return !ui.find(ns, /^Can't reach the FastCompute hub/) && ui.find(ns, 'sharing_row');
  }, 30_000, 2000).then(() => true, () => false);
  const retried = /back in front after a hub problem: trying again/.test(ui.adb(['logcat', '-d', '-s', 'FastCompute:D']));
  check('back in front after a connection problem: the app tries again by itself (no Refresh)', fixed && retried,
    `message gone: ${fixed}, retry logged: ${retried}`);
  shot('48-back-online-by-itself.png');
}

/**
 * The sign-in freeze fix: while Google sign-in is open in the Custom Tab for 60+ s, Android must not cache or freeze
 * the app (its 127.0.0.1 helper has to answer Google's redirect). Afterwards the sign-in service is gone.
 */
async function signInStaysAwake() {
  let nodes = ui.dump();
  ui.adb(['logcat', '-c']);
  if (ui.find(nodes, 'signin_google')) tapNow('signin_google');
  else {
    tapNow('tab_me');
    ({ nodes } = await scrollTo('add_account'));
    tapNow('add_account');
  }
  await agreeToTerms('terms_adult');
  await waitUntil('Chrome opens', () => /com\.android\.chrome/.test(topActivity()), 30_000);
  await ui.sleep(2500);
  await dismissChromePrompts();
  const helper = signInHelper();
  const pid = ui.adb(['shell', 'pidof', PKG]).trim().split(/\s+/)[0];
  const uid = ui.adb(['shell', 'stat', '-c', '%u', `/proc/${pid}`]).trim();
  const sh = (cmd) => {
    try {
      return ui.adb(['shell', cmd]).trim();
    } catch {
      return '';
    }
  };
  const services = () => ui.adb(['shell', 'dumpsys', 'activity', 'services', PKG]);
  const serviceRunning = /ServiceRecord\{[^}]*SignInService/.test(services());
  const samples = [];
  const started = Date.now();
  while (Date.now() - started < 66_000) {
    await ui.sleep(11_000);
    const freeze = sh(`cat /sys/fs/cgroup/uid_${uid}/pid_${pid}/cgroup.freeze 2>/dev/null; cat /sys/fs/cgroup/apps/uid_${uid}/pid_${pid}/cgroup.freeze 2>/dev/null`)
      .split(/\s+/).filter(Boolean);
    samples.push({
      t: Math.round((Date.now() - started) / 1000),
      adj: Number(sh(`cat /proc/${pid}/oom_score_adj`)),
      freeze: freeze.length ? freeze.join(',') : '?',
      // The helper answers any request on its port (a probe is not a sign-in answer).
      answer: sh(`printf 'GET /probe HTTP/1.0\\r\\n\\r\\n' | timeout 4 nc 127.0.0.1 ${helper.port} | head -1`),
      chrome: /com\.android\.chrome/.test(topActivity()),
    });
  }
  check('sign-in awake: the sign-in service runs while Google is open', serviceRunning);
  check('sign-in awake: Google sign-in stayed open in front for 66 s', samples.every((s) => s.chrome));
  check('sign-in awake: Android keeps the app in use (oom_score_adj <= 250 every 11 s)', samples.every((s) => s.adj <= 250),
    samples.map((s) => `${s.t}s:${s.adj}`).join(' '));
  check('sign-in awake: the app is never frozen (cgroup.freeze = 0)', samples.every((s) => /^0(,0)*$/.test(s.freeze)),
    samples.map((s) => `${s.t}s:${s.freeze}`).join(' '));
  check('sign-in awake: the 127.0.0.1 helper answers every 11 s while Google is open', samples.every((s) => /^HTTP\/1\.[01] /.test(s.answer)),
    samples.map((s) => `${s.t}s:${s.answer.slice(0, 15) || 'no answer'}`).join(' '));
  openInChrome(`http://127.0.0.1:${helper.port}/?state=${helper.state}&code=4%2Fnot-a-real-code`);
  const page = await waitForPage('Something went wrong', 30_000);
  check('sign-in awake: after 66 s the 127.0.0.1 helper still answers Google\'s redirect', page && helper.port, `port ${helper.port}`);
  ui.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'fastcompute://open']);
  await waitUntil('the sign-in service stops', () => !/ServiceRecord\{[^}]*SignInService/.test(services()), 30_000).catch(() => null);
  check('sign-in awake: after sign-in ends, the service has stopped', !/ServiceRecord\{[^}]*SignInService/.test(services()));
  await ui.waitFor((ns) => ui.find(ns, 'signin_error') || ui.find(ns, 'tab_market') || ui.find(ns, 'tab_me'), { timeout: 20_000 }).catch(() => null);
}

/** --ads: sign in, then the ad-safety screens, "Check my connection" and the sign-in freeze fix. */
async function adsRun(hub) {
  ui.adb(['shell', 'pm', 'clear', PKG]);
  ui.adb(['shell', 'am force-stop com.google.android.apps.nexuslauncher; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null']);
  setNetwork(true);
  ui.adb(['shell', 'settings', 'put', 'secure', 'immersive_mode_confirmations', 'confirmed']);
  ui.adb(['logcat', '-c']);
  let { nodes } = await startFreshApp();
  ({ nodes } = await openDeveloper());
  if (ui.textOf(nodes, 'dev_hub_url') !== DEVICE_HUB_URL) {
    tapNow('dev_hub_url');
    await ui.sleep(500);
    ui.clearField(60);
    ui.typeText(DEVICE_HUB_URL);
    await ui.sleep(500);
  }
  tapNow('dev_use_local');
  await ui.waitFor((ns) => /Local test hub/.test(ui.textOf(ns, 'dev_hub_now') || ''));
  ui.key('KEYCODE_BACK');
  await ui.waitFor('signin_google', { timeout: 15_000 });
  await adSafetyChecks(hub);
  ({ nodes } = await openDeveloper(ui.find(ui.dump(), 'app_title') ? 'app_title' : 'screen_title'));
  await devLogin(APP_USER);
  await ui.waitFor('tab_market', { timeout: 40_000 });
  await deleteAccountAndHelpChecks();
  await connectionCheckChecks();
  await resumeRetryChecks();
  if (!args.includes('--skip-google')) await signInStaysAwake();
  check('no emoji characters in the app', emojiSeen.length === 0, emojiSeen.slice(0, 3).join(' | '));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (args.includes('--audit')) {
    auditFolder();
    const failedAudit = results.filter((r) => !r.ok);
    fs.writeFileSync(path.join(OUT, 'audit-results.json'), JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
    console.log(`\n${results.length - failedAudit.length}/${results.length} checks passed`);
    process.exitCode = failedAudit.length ? 1 : 0;
    return;
  }
  const hub = await startSeededHub();
  const hubUrl = hub.hubUrl;
  console.log(`local test hub on ${hubUrl} (the app uses ${DEVICE_HUB_URL})`);
  const api = new HubApi(hubUrl);

  try {
    if (APK) {
      ui.adb(['install', '-r', APK], { timeout: 180_000 });
      check('install APK', true, path.basename(APK));
    }
    if (args.includes('--tour')) await tourRun(hub);
    else if (args.includes('--ads')) await adsRun(hub);
    else if (args.includes('--only-new')) await newPartsRun(hub, api);
    else if (args.includes('--account')) await accountRun(hub);
    else if (args.includes('--names')) await namesRun(hub, api);
    else await fullRun(hub, api, hubUrl);
  } catch (e) {
    check('e2e run completed', false, e.message);
    try {
      shot('99-failure.png', { audit: false });
      fs.writeFileSync(path.join(OUT, '99-failure.txt'), ui.describe(ui.dump()));
    } catch {
      // ignore
    }
  } finally {
    if (networkOff) setNetwork(true);
    await hub.close();
  }

  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e.stack || e);
  process.exit(1);
});
