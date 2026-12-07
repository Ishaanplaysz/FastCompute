'use strict';
// Help, "Report a problem" and "Report" (a rental): pure helpers. The engine itself sends things to the hub.
const fs = require('node:fs');
const path = require('node:path');

const SUPPORT_EMAIL = 'Support.FastCompute@gmail.com';
const REPORT_REASONS = Object.freeze(['illegal', 'deepfake', 'mining', 'rude', 'other']);
const MAX_TEXT = 4000;
const TOO_LONG = 'That is too long. Please keep it under 4000 letters.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAIL_BYTES = 512 * 1024; // only the end of a big log file is read

// ---- Help (support/help.txt) ----

const helpCache = new Map();

// Line 1 is the title, then "Version N", then "Q: ..." / "A: ..." blocks. An answer goes on over the next lines
// until a blank line or the next "Q:".
function parseHelp(raw) {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const title = (lines[0] || '').trim();
  const faq = [];
  let version = null;
  let cur = null;
  let part = null;
  const finish = () => {
    if (cur && cur.q) faq.push({ q: cur.q, a: cur.a.join('\n').trim() });
    cur = null;
    part = null;
  };
  for (const rawLine of lines.slice(1)) {
    const line = rawLine.trim();
    let m;
    if (version === null && !cur && !faq.length && (m = /^version\s+(\S+)$/i.exec(line))) {
      version = /^\d+$/.test(m[1]) ? Number(m[1]) : m[1];
    } else if ((m = /^Q:\s*(.*)$/.exec(line))) {
      finish();
      cur = { q: m[1].trim(), a: [] };
      part = 'q';
    } else if (cur && (m = /^A:\s*(.*)$/.exec(line))) {
      cur.a.push(m[1].trim());
      part = 'a';
    } else if (!line) {
      if (part === 'a') part = null;
    } else if (cur && part === 'a') {
      cur.a.push(line);
    } else if (cur && part === 'q') {
      cur.q = `${cur.q} ${line}`.trim();
    }
  }
  finish();
  return { title, version, faq };
}

function loadHelp(rootDir = path.join(__dirname, '..')) {
  const file = path.resolve(rootDir, 'support', 'help.txt');
  let help = helpCache.get(file);
  if (!help) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      const err = new Error(e.code === 'ENOENT'
        ? `The help file is missing: ${file}`
        : `Could not read the help file ${file}: ${e.message}`);
      err.code = e.code;
      throw err;
    }
    help = parseHelp(raw);
    helpCache.set(file, help);
  }
  return { title: help.title, version: help.version, faq: help.faq.map((x) => ({ ...x })) };
}

// ---- Checks for what the user types ----

const clean = (text) => (typeof text === 'string' ? text.trim() : '');

function checkProblem({ text, includeLogs } = {}) {
  const t = clean(text);
  if (t.length < 3) throw new Error('Please write a few words about what went wrong.');
  if (t.length > MAX_TEXT) throw new Error(TOO_LONG);
  return { text: t, includeLogs: !!includeLogs };
}

function checkReport({ rentalId, reason, text } = {}) {
  const id = clean(rentalId).toLowerCase();
  if (!UUID.test(id)) throw new Error('Pick the rental to report.');
  const r = clean(reason).toLowerCase();
  if (!REPORT_REASONS.includes(r)) throw new Error('Pick what happened.');
  const t = clean(text);
  if (t.length > MAX_TEXT) throw new Error(TOO_LONG);
  return { rentalId: id, reason: r, text: t };
}

// ---- Logs for "Report a problem": the end of each log, with private things taken out ----

const SECRET_KEY = String.raw`[\w-]*?(?:access_token|refresh_token|token|password|passwd|secret|api[_-]?key)`;
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const H6 = '[0-9a-f]{1,4}';

function secretValue(m, q, key, sep, dq, sq, bare) {
  if (bare !== undefined && /^(null|true|false|undefined)$/i.test(bare)) return m;
  const value = dq !== undefined ? '"[hidden]"' : sq !== undefined ? "'[hidden]'" : '[hidden]';
  return `${q}${key}${q}${sep}${value}`;
}

// Hex hashes and random-looking base64/base64url (upper and lower case letters and digits). UUIDs, long words and
// kebab-case names stay readable.
function longRun(m) {
  const core = m.replace(/=+$/, '');
  if (/^[0-9a-f]+$/i.test(core)) return '[hidden]';
  if (/[A-Z]/.test(core) && /[a-z]/.test(core) && /\d/.test(core)) return '[hidden]';
  return m;
}

// The order matters: tokens and onion names go before the long-run rule, IPv4 before IPv6.
const RULES = [
  // Windows profile folders, also with / and with JSON-escaped \\.
  [/\b([a-z]:(?:\\+|\/+)users(?:\\+|\/+))[^\\/\r\n"'<>|:*?]+(?=[\\/"'\r\n]|$)/gi, '$1[user]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  [/\b(Bearer)\s+[^\s"',;]+/gi, '$1 [token]'],
  [new RegExp(String.raw`(["']?)\b(${SECRET_KEY})\1(\s*[:=]\s*)(?:"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)'|([^\s"'&,;{}[\]]+))`, 'gi'), secretValue],
  [/[\w.%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi, '[email]'],
  [/\b(?:[a-z0-9-]+\.)*[a-z2-7]{16,56}\.onion\b/gi, '[onion]'],
  [/[A-Za-z0-9+/_-]{32,}={0,2}/g, longRun],
  // IPv4 except 127.0.0.1 and 0.x.x.x (0.0.0.0, and versions like 0.0.1.4 that look like an address).
  [new RegExp(String.raw`(?<![\w.])${OCTET}(?:\.${OCTET}){3}(?!\w|\.\d)`, 'g'),
    (m) => (m === '127.0.0.1' || m.startsWith('0.') ? m : '[ip]')],
  // IPv6: 8 groups, or a "::" short form (times like 12:34:56 have neither). ::1 stays.
  [new RegExp(String.raw`(?<![\w:.])(?:(?:${H6}:){7}${H6}|(?:${H6}:){1,7}:(?:${H6}(?::${H6}){0,6})?|::(?:${H6}:){0,6}${H6})(?![\w:])`, 'gi'),
    (m) => (m === '::1' ? m : '[ip]')],
];

function redact(text) {
  let out = String(text);
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, bytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, st.size - len + got);
      if (!n) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString('utf8');
    if (st.size > len) {
      const nl = text.indexOf('\n'); // drop the cut-off first line
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// Keeps the last maxBytes bytes (UTF-8), starting on a whole character and, if possible, a whole line.
function keepEnd(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  let out = buf.subarray(start).toString('utf8');
  if (buf[start - 1] !== 0x0a) {
    const nl = out.indexOf('\n');
    if (nl >= 0 && nl < out.length - 1) out = out.slice(nl + 1);
  }
  return out;
}

const positive = (n, fallback) => (Number.isInteger(n) && n > 0 ? n : fallback);

function collectLogs(files, { maxBytes = 100000, maxLines = 300 } = {}) {
  const lineCap = positive(maxLines, 300);
  const byteCap = positive(maxBytes, 100000);
  const list = (Array.isArray(files) ? files : [files]).filter((f) => typeof f === 'string' && f);
  const blocks = [];
  for (const file of list) {
    let text;
    try {
      text = readTail(file, TAIL_BYTES);
    } catch {
      continue; // missing or locked: skip it
    }
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    if (lines[lines.length - 1] === '') lines.pop();
    blocks.push(`== ${path.basename(file)}\n${redact(lines.slice(-lineCap).join('\n'))}`);
  }
  return keepEnd(blocks.join('\n\n'), byteCap);
}

// ---- E-mail ----

function appVersion() {
  try {
    return require('../package.json').version;
  } catch {
    return '';
  }
}

function mailtoUrl({ ticket, version } = {}) {
  const v = version === undefined || version === null || version === '' ? appVersion() : version;
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(`FastCompute help${ticket ? ` ${ticket}` : ''} (V${v})`)}`;
}

module.exports = {
  SUPPORT_EMAIL,
  REPORT_REASONS,
  loadHelp,
  checkProblem,
  checkReport,
  collectLogs,
  redact,
  mailtoUrl,
};
