'use strict';
// "Add to My Computer" building blocks that need no network: the kinds of parts, what they cost per hour,
// which hosts to recommend, the work-package tools and the commands they run inside a part's mini-PC.
const fs = require('node:fs');
const path = require('node:path');

const MICRO = 1_000_000;
const GB = 1e9;

// amounts: dropdown choices (RAM and storage in GB, CPU in cores, one GPU)
const KINDS = {
  ram: { label: 'RAM', title: 'Memory', hubKind: 'minipc', unit: 'GB', amounts: [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128], start: 8 },
  cpu: { label: 'CPU', title: 'CPU', hubKind: 'minipc', unit: 'cores', amounts: [1, 2, 4, 6, 8, 12, 16, 24, 32], start: 4 },
  gpu: { label: 'GPU', title: 'GPU', hubKind: 'gpu', unit: '', amounts: [1], start: 1 },
  storage: { label: 'Storage', title: 'Storage', hubKind: 'storage', unit: 'GB', amounts: [5, 10, 20, 50, 100, 200, 500, 1000], start: 10 },
};
const KIND_IDS = Object.keys(KINDS);

// What a package can do and which parts can do it. input: what the person picks before sending.
const TOOLS = [
  { id: 'program', label: 'Run a program', sub: 'Runs a Python script or any command.', parts: ['ram', 'cpu'], input: 'files-or-folder', icon: 'code' },
  { id: 'video', label: 'Convert a video', sub: 'Makes small MP4 videos (ffmpeg).', parts: ['cpu'], input: 'files', icon: 'play' },
  { id: 'zip', label: 'Compress files', sub: 'Packs your files into one zip file.', parts: ['cpu', 'ram'], input: 'files-or-folder', icon: 'box' },
  { id: 'gpu-render', label: 'GPU render', sub: 'Draws a picture on the GPU.', parts: ['gpu'], input: 'none', icon: 'gpu' },
  { id: 'gpu-speed', label: 'GPU speed test', sub: 'Measures how fast the GPU is.', parts: ['gpu'], input: 'none', icon: 'activity' },
  { id: 'store', label: 'Store files', sub: 'Locked and kept on 2 hosts.', parts: ['storage'], input: 'files', icon: 'storage' },
];
const toolById = (id) => TOOLS.find((t) => t.id === id) || null;

const MAX_PACKAGE_BYTES = 2 * 1024 ** 3; // Turbo's upload limit
const MAX_FILES = 3000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.idea', '.vs']);
const VIDEO_EXT = /\.(mp4|mov|mkv|avi|webm|wmv|flv|m4v|mpg|mpeg|3gp|ts)$/i;

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const toCredits4 = (micro) => Math.round((num(micro) / MICRO) * 10000) / 10000;
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

function userError(message) {
  const e = new Error(message);
  e.user = true;
  return e;
}

// ---------------------------------------------------------------- specs and prices

function checkAmount(kind, amount) {
  const k = KINDS[kind];
  if (!k) throw userError('Pick RAM, CPU, GPU or storage.');
  const a = Math.round(num(kind === 'gpu' ? 1 : amount, NaN));
  if (!k.amounts.includes(a)) throw userError(`Pick one of the ${k.label} amounts in the list.`);
  return a;
}

// What to ask list_offers for (hub snake_case). CPU parts take whatever RAM the host can add, so ask for 1 GB.
function needFor(kind, amount) {
  if (kind === 'ram') return { cores: 1, ram_gb: amount, disk_gb: 1 };
  if (kind === 'cpu') return { cores: amount, ram_gb: 1, disk_gb: 1 };
  if (kind === 'storage') return { gb: amount };
  return null;
}

// The rental spec for one host. RAM part: the memory + 1 free core + the smallest disk.
// CPU part: N cores + 2 GB of RAM per core (as much as the host has free, at least 1) + the smallest disk.
function specFor(kind, amount, available = {}) {
  if (kind === 'ram') return { cores: 1, ram_gb: amount, disk_gb: 1 };
  if (kind === 'cpu') {
    const free = Math.floor(num(available.ram_gb, 2 * amount));
    return { cores: amount, ram_gb: Math.max(1, Math.min(2 * amount, free)), disk_gb: 1 };
  }
  if (kind === 'storage') return { gb: amount };
  return {};
}

function uiSpec(s = {}) {
  const out = {};
  if (s.cores != null) out.cores = num(s.cores);
  if (s.ram_gb != null) out.ramGb = num(s.ram_gb);
  if (s.disk_gb != null) out.diskGb = num(s.disk_gb);
  if (s.gb != null) out.gb = num(s.gb);
  return out;
}

// Most a part can cost per hour (micro, if it used everything it reserved). A RAM part's one core is free.
function perHourMicro(kind, spec = {}, prices = {}) {
  const p = (k) => num(prices && prices[k]);
  if (kind === 'ram' || kind === 'cpu') {
    const cores = Math.max(0, num(spec.cores) - (kind === 'ram' ? 1 : 0));
    return cores * p('cpu_core_h') + num(spec.ram_gb) * p('ram_gb_h') + (num(spec.disk_gb) * p('disk_gb_day')) / 24;
  }
  if (kind === 'storage') return (num(spec.gb) * p('gb_day')) / 24;
  if (kind === 'gpu') return p('gpu_min') * 60;
  return 0;
}

// One choice in the "Add a part" dialog: one host (or two hosts for storage copies). perHour: most it costs, in credits.
// cashHours: every host takes Cash hours (never storage); they pay for time, hoursPerHour per hour (1 per host).
function optionFrom(kind, amount, offers) {
  const specs = offers.map((o) => specFor(kind, amount, o.available || {}));
  const perHour = toCredits4(offers.reduce((a, o, i) => a + perHourMicro(kind, specs[i], o.prices), 0));
  const first = offers[0];
  return {
    optionId: offers.map((o) => o.offer_id).join('+'),
    offerIds: offers.map((o) => o.offer_id),
    hosts: offers.map((o) => `Host #${o.host}`),
    trust: Math.min(...offers.map((o) => num(o.trust))),
    fast: offers.every((o) => !!o.fast),
    reliability: Math.min(...offers.map((o) => num(o.reliability, 1))),
    cpuModel: kind === 'ram' || kind === 'cpu' ? first.cpu_model || null : null,
    gpuName: kind === 'gpu' ? first.gpu_name || null : null,
    available: uiSpec(first.available || {}),
    spec: uiSpec(specs[0]),
    copies: offers.length,
    perHour,
    cashHours: kind !== 'storage' && offers.every((o) => !!o.accept_cash_hours),
    hoursPerHour: offers.length,
  };
}

// Recommended = most trusted hosts first, then cheapest. Storage keeps every file on 2 hosts, so its choices are pairs.
// Offers without prices are Cash-only offers that hubs from before v4 can still list: they can't be rented.
function buildChoices(kind, amount, rows, max = 3) {
  const offers = (Array.isArray(rows) ? rows : []).filter((o) => o && o.offer_id && o.online !== false && o.prices);
  const priceOf = (o) => optionFrom(kind, amount, [o]).perHour;
  const byTrust = offers.slice().sort((a, b) => num(b.trust) - num(a.trust) || priceOf(a) - priceOf(b) || String(a.host).localeCompare(String(b.host)));
  const byPrice = offers.slice().sort((a, b) => priceOf(a) - priceOf(b) || num(b.trust) - num(a.trust) || String(a.host).localeCompare(String(b.host)));
  if (!offers.length) return { recommended: [], cheapest: null, cheapestId: null };
  if (kind === 'storage') {
    const pair = (list) => optionFrom(kind, amount, list.slice(0, 2));
    const recommended = [pair(byTrust)];
    const cheap = pair(byPrice);
    return { recommended, cheapest: cheap.optionId === recommended[0].optionId ? null : cheap, cheapestId: cheap.optionId };
  }
  const recommended = byTrust.slice(0, max).map((o) => optionFrom(kind, amount, [o]));
  const cheap = optionFrom(kind, amount, [byPrice[0]]);
  return { recommended, cheapest: recommended.some((o) => o.optionId === cheap.optionId) ? null : cheap, cheapestId: cheap.optionId };
}

// ---------------------------------------------------------------- packages

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
}

// A name that is safe as a Windows folder name.
function safeName(s, max = 60) {
  const clean = String(s || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, max)
    .trim();
  return clean || 'package';
}

// "<date> <name>", plus " (2)" etc. when that folder already exists.
function resultFolder(root, name, date = new Date()) {
  const base = `${stamp(date)} ${safeName(name.replace(/\.[A-Za-z0-9]{1,5}$/, ''))}`;
  let dir = path.join(root, base);
  for (let i = 2; fs.existsSync(dir); i += 1) dir = path.join(root, `${base} (${i})`);
  return dir;
}

// Files in a folder (for packages that send a whole folder), skipping tool folders like .git.
// dirs: every sub-folder (so empty folders travel too).
function walkFolder(dir, limit = MAX_FILES) {
  const files = [];
  const dirs = [];
  let bytes = 0;
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        dirs.push(r);
        walk(full, r);
      } else if (ent.isFile()) {
        if (files.length >= limit) throw userError(`That folder has too many files (more than ${limit}).`);
        files.push(full);
        bytes += fs.statSync(full).size;
      }
    }
  };
  walk(dir, '');
  return { files, dirs, bytes };
}

// The program a "Run a program" package starts by default: main.py / run.py / app.py / train.py, else the first .py.
function suggestCommand(relPaths) {
  const rel = relPaths.map((p) => String(p).split(path.sep).join('/'));
  const top = rel.filter((p) => !p.includes('/'));
  const py = (list) => list.filter((p) => /\.py$/i.test(p));
  const pick = ['main.py', 'run.py', 'app.py', 'train.py'].map((n) => top.find((p) => p.toLowerCase() === n)).find(Boolean)
    || py(top)[0] || py(rel)[0];
  if (pick) return `python3 ${shq(pick)}`;
  const sh = top.find((p) => /\.sh$/i.test(p));
  return sh ? `bash ${shq(sh)}` : '';
}

// The shell command a package runs inside the part's mini-PC (in a folder holding a copy of the files).
function commandFor(tool, { command = '', zipName = 'files.zip' } = {}) {
  if (tool === 'program') return String(command).trim();
  if (tool === 'video') {
    return 'rc=0; for f in *; do [ -f "$f" ] || continue; ffmpeg -nostdin -hide_banner -loglevel error -y -i "$f" '
      + '-c:v libx264 -preset veryfast -crf 23 -c:a aac "${f%.*}-small.mp4" && echo "made ${f%.*}-small.mp4" || rc=1; done; exit $rc';
  }
  if (tool === 'zip') {
    const zip = zipName.toLowerCase().endsWith('.zip') ? zipName : `${zipName}.zip`;
    const tgz = zip.replace(/\.zip$/i, '.tar.gz');
    return `if command -v zip >/dev/null 2>&1; then zip -qr ../out.zip . && mv ../out.zip ./${shq(zip)} && echo ${shq(`made ${zip}`)}; `
      + `else tar czf ../out.tar.gz . && mv ../out.tar.gz ./${shq(tgz)} && echo ${shq(`made ${tgz}`)}; fi`;
  }
  throw new Error(`no command for ${tool}`);
}

// Programs a package needs inside the mini-PC. Each entry is a list of alternatives (any one is enough).
// Every package needs bash, python3 (the small runner that travels in the package), tar and sha256sum.
function requiredPrograms(tool) {
  const need = [['bash'], ['python3'], ['tar'], ['sha256sum']];
  if (tool === 'video') need.push(['ffmpeg']);
  else if (tool === 'zip') need.push(['zip', 'tar']);
  return need;
}

// One cheap command that lists which of these programs the mini-PC has.
const CHECK_PROGRAMS = ['bash', 'python3', 'ffmpeg', 'zip', 'tar', 'sha256sum'];
const CHECK_COMMAND = `for c in ${CHECK_PROGRAMS.join(' ')}; do command -v "$c" >/dev/null 2>&1 && echo "have:$c"; done; echo "checked"`;

function parseCheck(out) {
  const text = String(out || '');
  if (!/(^|\n)checked\s*$/.test(text.trim())) return null; // not a real shell (e.g. a test stub)
  const have = new Set();
  for (const m of text.matchAll(/have:([a-z0-9]+)/g)) have.add(m[1]);
  return have;
}

const NO_PACKAGES = "This host's mini-PC can't open packages yet. Try another part.";
const MISSING_TEXT = {
  bash: NO_PACKAGES,
  python3: NO_PACKAGES,
  tar: NO_PACKAGES,
  sha256sum: NO_PACKAGES,
  ffmpeg: "This host's mini-PC can't do video yet. Try another part.",
  zip: "This host's mini-PC can't make zip files yet. Try another part.",
};

// null when everything is there, else a friendly sentence about the first missing program.
function missingProgram(need, have) {
  if (!have) return null;
  for (const alts of need) if (!alts.some((p) => have.has(p))) return MISSING_TEXT[alts[0]] || `This host's mini-PC is missing ${alts[0]}.`;
  return null;
}

// A part's mini-PC copies the package into a work folder, so it needs about twice the package size free.
function maxPackageBytes(spec = {}) {
  const disk = num(spec.diskGb, 1);
  return Math.min(MAX_PACKAGE_BYTES, Math.floor(disk * GB * 0.4));
}

module.exports = {
  KINDS, KIND_IDS, TOOLS, toolById, MAX_PACKAGE_BYTES, MAX_FILES, VIDEO_EXT, CHECK_COMMAND,
  userError, checkAmount, needFor, specFor, uiSpec, perHourMicro, optionFrom, buildChoices,
  stamp, safeName, resultFolder, walkFolder, suggestCommand, commandFor, requiredPrograms, parseCheck, missingProgram,
  maxPackageBytes, shq, toCredits4,
};
