'use strict';
// Live progress INSIDE one step of an image build (engine/vm/base-image.js runBuilder), so the bar moves every second
// with real numbers instead of sitting still for minutes ("installing the desktop" is 153 parts and about 2 minutes).
// It reads the builder VM's console, which shows what apt does:
//   "Get:12 http://... [345 kB]" before any "Need to get"  one package list ("apt-get update"; 52 lists, 39 MB in all)
//   "21 upgraded, 9 newly installed, 0 to remove ..."  how many parts this step installs (or removes)
//   "Need to get 91.1 MB of archives."                  how much it downloads
//   "Get:12 http://... [345 kB]"                        one per download (printed when it STARTS)
//   "Fetched 91.1 MB in 46s (1,961 kB/s)"              all downloaded
//   "Unpacking ..." / "Setting up ..." / "Removing ..." one per part
// and, once a second from the guest's second serial port, how many bytes it has received in all (net()): apt prints
// nothing while one big file comes in, so downloads are measured with that.
// Before the first step the builder VM is still starting: its console lines count (about 1,100 when it is up).

const UNITS = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9 };
const BOOT_LINES = 1100;
// "apt-get update" says nothing about how much it will fetch: Ubuntu 24.04's package lists were 52 files, 39 MB
// (9 Dec 2026), so those count as the whole (the bar stops short of the end until the next step really starts).
const INDEX_FILES = 52;
const INDEX_BYTES = 39e6;

const bytesOf = (n, unit) => Number(String(n).replace(/,/g, '')) * (UNITS[unit] || 1);
const mb = (bytes) => (bytes >= 10e6 ? Math.round(bytes / 1e6) : Math.round(bytes / 1e5) / 10);

class BuildMeter {
  constructor({ bootLines = BOOT_LINES } = {}) {
    this.bootLines = bootLines;
    this.lines = 0; // console lines since the builder VM started
    this.started = false; // the first step began
    this.rx = null; // bytes the guest received in all (null: it does not say)
    this.reset();
  }

  // A new step: count again from nothing.
  reset() {
    this.total = 0;
    this.toRemove = 0;
    this.needBytes = 0;
    this.gotBytes = 0;
    this.rxAtNeed = null;
    this.fetched = false;
    this.idxFiles = 0;
    this.idxBytes = 0;
    this.rxAtStep = this.rx;
    this.unpacked = 0;
    this.setUp = 0;
    this.removed = 0;
    this.best = 0;
  }

  step() {
    this.started = true;
    this.reset();
  }

  // The same step again (the guest tries a download again): count again from nothing, but the bar does not go back.
  again() {
    const best = this.best;
    this.reset();
    this.best = best;
  }

  /** The guest's received bytes so far. Returns true when more came in since the last time. */
  net(bytes) {
    const b = Number(bytes);
    if (!Number.isFinite(b) || b < 0) return false;
    const more = this.rx === null || b > this.rx;
    if (this.rx === null) this.rxAtStep = b;
    this.rx = b;
    return more;
  }

  line(raw) {
    const line = String(raw).trim();
    this.lines += 1;
    let m;
    if ((m = /^(\d+) upgraded, (\d+) newly installed, (\d+) to remove/.exec(line))) {
      this.total += Number(m[1]) + Number(m[2]);
      this.toRemove += Number(m[3]);
    } else if ((m = /^Need to get ([\d.,]+) (B|kB|KB|MB|GB)(?:\/[\d.,]+ (?:B|kB|KB|MB|GB))? of archives/.exec(line))) {
      // Index downloads ("apt-get update") come before this line and are not part of it.
      this.needBytes += bytesOf(m[1], m[2]);
      this.gotBytes = 0;
      this.rxAtNeed = this.rx;
      this.fetched = false;
    } else if (/^Fetched [\d.,]+ (B|kB|KB|MB|GB) in /.test(line)) {
      if (this.needBytes) this.fetched = true;
    } else if ((m = /^(Get|Hit|Ign):\d+ /.exec(line))) {
      const size = /\[([\d.,]+) (B|kB|KB|MB|GB)\]$/.exec(line);
      const bytes = size ? bytesOf(size[1], size[2]) : 0;
      if (this.needBytes) {
        if (m[1] === 'Get') this.gotBytes += bytes;
      } else {
        // a package list ("apt-get update")
        this.idxFiles += 1;
        this.idxBytes += bytes;
      }
    } else if (/^Unpacking /.test(line)) {
      this.unpacked += 1;
    } else if (/^Setting up /.test(line)) {
      this.setUp += 1;
    } else if (/^Removing /.test(line)) {
      this.removed += 1;
    }
  }

  // Bytes received since `from` (null when the guest does not say).
  rxSince(from) {
    return this.rx === null || from === null ? null : Math.max(0, this.rx - from);
  }

  /**
   * How far the current step is: { fraction: 0..1 (never goes back), detail: a few words with the numbers } or null
   * when there is nothing to measure yet.
   */
  read() {
    if (!this.started) {
      const f = Math.min(0.95, this.lines / this.bootLines);
      return { fraction: f, detail: '' };
    }
    let f = null;
    let detail = '';
    if (this.total) {
      // The download: what really came in (else the downloads that started), done at "Fetched" or the first part.
      let got = this.gotBytes;
      let dl = 1;
      if (this.needBytes && !this.fetched && !this.unpacked) {
        const rxGot = this.rxSince(this.rxAtNeed);
        got = rxGot === null ? this.gotBytes : rxGot;
        dl = Math.min(0.99, got / this.needBytes);
      }
      const parts = Math.min(this.total, Math.round((this.unpacked + this.setUp) / 2));
      f = 0.5 * dl + 0.5 * Math.min(1, (this.unpacked + this.setUp) / (2 * this.total));
      detail = dl < 1
        ? `downloading ${mb(Math.min(got, this.needBytes))} of ${mb(this.needBytes)} MB`
        : `installed ${parts} of ${this.total} parts`;
    } else if (this.toRemove) {
      f = Math.min(1, this.removed / this.toRemove);
      detail = `removed ${Math.min(this.removed, this.toRemove)} of ${this.toRemove} parts`;
    } else if (this.idxFiles) {
      const bytes = Math.max(this.idxBytes, this.rxSince(this.rxAtStep) || 0);
      f = Math.min(0.9, Math.max(0.5 * (this.idxFiles / INDEX_FILES) + 0.5 * (this.idxBytes / INDEX_BYTES), 0.9 * (bytes / INDEX_BYTES)));
      detail = `downloaded ${mb(bytes)} MB of package lists`;
    }
    if (f === null) return this.best ? { fraction: this.best, detail: '' } : null;
    this.best = Math.max(this.best, Math.min(0.99, f));
    return { fraction: this.best, detail };
  }
}

module.exports = { BuildMeter, BOOT_LINES };
