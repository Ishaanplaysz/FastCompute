'use strict';
// Live numbers for the "Add to My Computer" graphs.
// A part's mini-PC streams one small sample every 3 seconds over ONE long-running SSH exec (no new round trip per
// sample, which matters over Tor). Samples only flow while the page is open; the last 60 points are kept per part.

const SAMPLE_SECONDS = 3;
const POINTS = 60;
const MARK = '@@fc-sample@@';
const SAMPLE_SCRIPT = `while :; do head -n1 /proc/stat; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo; `
  + `echo '${MARK}'; sleep ${SAMPLE_SECONDS}; done`;

const KB_PER_GB = 1024 * 1024; // /proc/meminfo is in KiB; shown as GB like Windows Task Manager

// One block of the sample script's output -> { cpu: { idle, total }, memTotalGb, memUsedGb }
function parseSample(text) {
  const out = {};
  const cpu = /^cpu +([\d ]+)/m.exec(String(text || ''));
  if (cpu) {
    const v = cpu[1].trim().split(/\s+/).map(Number);
    if (v.length >= 4 && v.every(Number.isFinite)) {
      out.cpu = { idle: v[3] + (v[4] || 0), total: v.slice(0, 8).reduce((a, b) => a + b, 0) };
    }
  }
  const kb = (name) => {
    const m = new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(String(text || ''));
    return m ? Number(m[1]) : null;
  };
  const total = kb('MemTotal');
  let avail = kb('MemAvailable');
  if (avail === null) {
    const free = kb('MemFree');
    if (free !== null) avail = free + (kb('Buffers') || 0) + (kb('Cached') || 0);
  }
  if (total) {
    out.memTotalGb = total / KB_PER_GB;
    out.memUsedGb = Math.max(0, total - Math.min(total, avail ?? total)) / KB_PER_GB;
  }
  return out;
}

// CPU use between two /proc/stat readings, 0..100 (all of the part's cores together).
function cpuPercent(prev, cur) {
  if (!prev || !cur) return null;
  const total = cur.total - prev.total;
  const idle = cur.idle - prev.idle;
  if (!(total > 0)) return null;
  return Math.max(0, Math.min(100, (1 - idle / total) * 100));
}

// The last N values (oldest first), like a Task Manager graph.
class Series {
  constructor(max = POINTS) {
    this.max = max;
    this.points = [];
  }

  push(v) {
    this.points.push(Math.round(Number(v) * 10000) / 10000);
    if (this.points.length > this.max) this.points.splice(0, this.points.length - this.max);
  }

  last() {
    return this.points.length ? this.points[this.points.length - 1] : null;
  }
}

// Starts the sample stream on an ssh2 Client. onSample({ cpuPct|null, memUsedGb, memTotalGb, at }) per sample;
// onClose({ samples, stopped, error }) once. Returns { stop() }.
function streamSamples(conn, { onSample, onClose }) {
  let ch = null;
  let stopped = false;
  let closed = false;
  let buf = '';
  let prevCpu = null;
  let samples = 0;
  const close = (info) => {
    if (closed) return;
    closed = true;
    onClose({ samples, stopped, ...info });
  };
  const data = (d) => {
    buf += d.toString('utf8');
    if (buf.length > 65536) buf = buf.slice(-8192);
    for (let i = buf.indexOf(MARK); i >= 0; i = buf.indexOf(MARK)) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + MARK.length);
      const s = parseSample(block);
      if (!s.cpu && !s.memTotalGb) continue;
      samples += 1;
      const cpuPct = cpuPercent(prevCpu, s.cpu);
      if (s.cpu) prevCpu = s.cpu;
      onSample({ cpuPct, memUsedGb: s.memUsedGb ?? null, memTotalGb: s.memTotalGb ?? null, at: Date.now() });
    }
  };
  try {
    conn.exec(SAMPLE_SCRIPT, (err, channel) => {
      if (err) {
        close({ error: err });
        return;
      }
      if (stopped) {
        try {
          channel.close();
        } catch {
          // already closed
        }
        close({});
        return;
      }
      ch = channel;
      ch.on('data', data);
      ch.stderr.on('data', () => {});
      ch.on('close', () => {
        ch = null;
        close({});
      });
    });
  } catch (e) {
    setImmediate(() => close({ error: e }));
  }
  return {
    stop() {
      stopped = true;
      if (ch) {
        try {
          ch.close();
        } catch {
          // already closed
        }
      }
    },
  };
}

module.exports = { SAMPLE_SECONDS, POINTS, SAMPLE_SCRIPT, MARK, parseSample, cpuPercent, Series, streamSamples };
