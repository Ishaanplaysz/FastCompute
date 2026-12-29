'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MICRO = 1_000_000;
// "Keep my data safe": what a copy on a backup PC costs on top of the PC's own price. It must match the hub (_backup_extra).
const BACKUP_EXTRA = 0.15;

const toCredits = (micro) => Math.round(Number(micro || 0) / MICRO * 100) / 100;
const toMicro = (credits) => Math.round(Number(credits || 0) * MICRO);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newId = (bytes = 8) => crypto.randomBytes(bytes).toString('hex');

// One line of plain text (no control or direction characters), for the log and the screen.
const oneLine = (s, max = 300) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ')
  .replace(/ {2,}/g, ' ').trim().slice(0, max);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Write to a temp file then rename, so a crash never leaves half a file.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

// Runs fn every `ms`, never overlapping itself.
function every(ms, fn) {
  let stopped = false;
  let timer = null;
  const tick = async () => {
    if (stopped) return;
    try {
      await fn();
    } catch {
      // the task reports its own errors
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  timer = setTimeout(tick, 0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

module.exports = { MICRO, BACKUP_EXTRA, toCredits, toMicro, sleep, newId, oneLine, readJson, writeJson, debounce, clamp, every };
