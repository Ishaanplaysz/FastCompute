'use strict';
// Small adb + uiautomator helpers for testing the FastCompute Android app on an emulator or phone.
// The app marks its controls with Compose test tags exposed as resource ids (e.g. "watch_ad").
//
//   node scripts/android-ui.js dump                   list what is on screen (id, text, position)
//   node scripts/android-ui.js tap <id|text>          tap a control by test tag or visible text
//   node scripts/android-ui.js longpress <id|text>
//   node scripts/android-ui.js type <text>            type into the focused field
//   node scripts/android-ui.js shot <file.png>        save a screenshot
//
// Environment: ANDROID_SERIAL (default emulator-5560), ADB (default %LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ADB = process.env.ADB || path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe');
const SERIAL = process.env.ANDROID_SERIAL || 'emulator-5560';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, { binary = false, timeout = 60_000 } = {}) {
  return execFileSync(ADB, ['-s', SERIAL, ...args], {
    encoding: binary ? undefined : 'utf8',
    maxBuffer: 64 << 20,
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#10;/g, '\n').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');

function parse(xml) {
  const nodes = [];
  for (const m of xml.matchAll(/<node\s([^>]*?)\/?>/g)) {
    const a = {};
    // Newer Android writes a value that contains " in single quotes (text='What does "Keep my files" do?').
    for (const kv of m[1].matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)) a[kv[1]] = decode(kv[2] ?? kv[3]);
    const b = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds || '');
    if (b) {
      const [x1, y1, x2, y2] = b.slice(1).map(Number);
      Object.assign(a, { x1, y1, x2, y2, x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
    }
    a.id = (a['resource-id'] || '').replace(/^.*:id\//, '');
    nodes.push(a);
  }
  return nodes;
}

/** Everything on screen now (retries: uiautomator fails while the screen is still changing). */
function dump() {
  let last;
  for (let i = 0; i < 6; i += 1) {
    try {
      // A slow emulator can leave another app's "isn't responding" dialog with the focus, even when it is not
      // drawn: it then takes every tap. Stop that app (never the app under test) and close the dialog.
      const focus = adb(['shell', 'dumpsys window | grep -m1 mCurrentFocus']);
      const hung = /Application Not Responding: ([\w.]+)/.exec(focus);
      if (hung && hung[1] !== 'com.fastcompute.app') {
        adb(['shell', `am force-stop ${hung[1]}; am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null`]);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      // Remove the old file first so a failed dump can never return a stale screen.
      adb(['shell', 'rm', '-f', '/sdcard/fc_ui.xml']);
      const said = adb(['shell', 'uiautomator', 'dump', '/sdcard/fc_ui.xml'], { timeout: 30_000 });
      if (/dumped to/i.test(said)) {
        const xml = adb(['exec-out', 'cat', '/sdcard/fc_ui.xml']);
        if (xml.includes('<hierarchy')) {
          const nodes = parse(xml);
          // A slow emulator may show "<some system app> isn't responding" over everything: tap Wait and look again.
          const wait = nodes.find((n) => n.id === 'aerr_wait');
          if (wait && i < 5) {
            tapAt(wait.x, wait.y);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
            continue;
          }
          return nodes;
        }
      }
      last = new Error(`uiautomator: ${said.trim() || 'no output'}`);
    } catch (e) {
      last = e;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  throw last;
}

function matches(node, what) {
  if (what instanceof RegExp) return what.test(node.text || '') || what.test(node['content-desc'] || '');
  return node.id === what || node.text === what || node['content-desc'] === what;
}

function find(nodes, what) {
  return nodes.find((n) => matches(n, what));
}

function findAll(nodes, what) {
  return nodes.filter((n) => matches(n, what));
}

/** Text of a tagged node, or of the texts inside it (Compose puts Text nodes as children). */
function textOf(nodes, what) {
  const n = find(nodes, what);
  if (!n) return null;
  if (n.text) return n.text;
  const inside = nodes.filter((c) => c !== n && c.text && c.x1 >= n.x1 && c.x2 <= n.x2 && c.y1 >= n.y1 && c.y2 <= n.y2);
  return inside.map((c) => c.text).join(' | ');
}

async function waitFor(what, { timeout = 20_000, interval = 700 } = {}) {
  const deadline = Date.now() + timeout;
  let nodes = [];
  while (Date.now() < deadline) {
    try {
      nodes = dump();
      const pred = typeof what === 'function' ? what : (ns) => find(ns, what);
      const hit = pred(nodes);
      if (hit) return { nodes, hit };
    } catch {
      // try again
    }
    await sleep(interval);
  }
  const seen = nodes.map((n) => n.id || n.text).filter(Boolean).slice(0, 40).join(', ');
  throw new Error(`timed out waiting for ${what}; on screen: ${seen}`);
}

function tapAt(x, y) {
  adb(['shell', 'input', 'tap', String(x), String(y)]);
}

function tap(nodes, what) {
  const n = find(nodes, what);
  if (!n) throw new Error(`not on screen: ${what}`);
  tapAt(n.x, n.y);
  return n;
}

function longPress(nodes, what, ms = 1500) {
  const n = find(nodes, what);
  if (!n) throw new Error(`not on screen: ${what}`);
  adb(['shell', 'input', 'swipe', String(n.x), String(n.y), String(n.x), String(n.y), String(ms)]);
  return n;
}

function typeText(text) {
  // adb "input text" needs %s for spaces and escapes for shell characters.
  const escaped = text.replace(/[\\'"`$&|;<>()]/g, (c) => `\\${c}`).replace(/ /g, '%s');
  adb(['shell', 'input', 'text', escaped]);
}

function clearField(chars = 40) {
  adb(['shell', 'input', 'keyevent', 'KEYCODE_MOVE_END']);
  const dels = Array(chars).fill('KEYCODE_DEL');
  adb(['shell', 'input', 'keyevent', ...dels]);
}

function key(code) {
  adb(['shell', 'input', 'keyevent', String(code)]);
}

function swipeUp(fromY = 1700, toY = 700) {
  adb(['shell', 'input', 'swipe', '540', String(fromY), '540', String(toY), '400']);
}

function screenshot(file) {
  const png = adb(['exec-out', 'screencap', '-p'], { binary: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png);
  return file;
}

function describe(nodes) {
  return nodes
    .filter((n) => n.id || n.text || n['content-desc'])
    .map((n) => `${n.id ? `[${n.id}] ` : ''}${n.text ? JSON.stringify(n.text) : ''}${n['content-desc'] ? ` (${n['content-desc']})` : ''} @${n.x},${n.y}${n.enabled === 'false' ? ' disabled' : ''}`)
    .join('\n');
}

/**
 * Reads a screenshot (8-bit RGB/RGBA, non-interlaced PNG, as "screencap -p" writes) for pixel checks of things
 * uiautomator cannot read, like the number badge Material draws on a tab. Returns { width, height, rgb(x, y) }.
 */
function readPng(file) {
  const zlib = require('node:zlib');
  const buf = fs.readFileSync(file);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('only 8-bit, non-interlaced PNGs');
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error(`PNG color type ${colorType} not supported`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? out[row + i - bpp] : 0;
      const b = y > 0 ? out[row - stride + i] : 0;
      const c = i >= bpp && y > 0 ? out[row - stride + i - bpp] : 0;
      let v = raw[src + i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[row + i] = v & 0xff;
    }
  }
  return { width, height, rgb: (x, y) => [out[y * stride + x * bpp], out[y * stride + x * bpp + 1], out[y * stride + x * bpp + 2]] };
}

/** How many pixels inside node bounds { x1, y1, x2, y2 } are close to the color [r, g, b]. */
function countColor(file, box, [r, g, b], tolerance = 28) {
  const png = readPng(file);
  let n = 0;
  for (let y = Math.max(0, box.y1); y < Math.min(png.height, box.y2); y += 1) {
    for (let x = Math.max(0, box.x1); x < Math.min(png.width, box.x2); x += 1) {
      const [pr, pg, pb] = png.rgb(x, y);
      if (Math.abs(pr - r) <= tolerance && Math.abs(pg - g) <= tolerance && Math.abs(pb - b) <= tolerance) n += 1;
    }
  }
  return n;
}

module.exports = {
  ADB, SERIAL, adb, dump, parse, find, findAll, textOf, waitFor, tap, tapAt, longPress, typeText, clearField, key, swipeUp, screenshot, describe, sleep,
  readPng, countColor,
};

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = rest.join(' ');
  try {
    if (cmd === 'dump') console.log(describe(dump()));
    else if (cmd === 'tap') console.log(JSON.stringify(tap(dump(), arg).bounds));
    else if (cmd === 'longpress') console.log(JSON.stringify(longPress(dump(), arg).bounds));
    else if (cmd === 'type') typeText(arg);
    else if (cmd === 'shot') console.log(screenshot(arg));
    else {
      console.error('usage: node scripts/android-ui.js dump | tap <id|text> | longpress <id|text> | type <text> | shot <file.png>');
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
