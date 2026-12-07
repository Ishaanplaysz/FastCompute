'use strict';
// "Open-source licenses": the parts FastCompute ships (Electron with Chromium and Node.js, QEMU with SeaBIOS, Tor,
// the Alpine and Ubuntu mini-PC systems) and the npm packages the app needs at run time.
// Works in dev (packages in NODE_PATH) and in the installed app (next to FastCompute.exe). Missing files never throw.
const fs = require('node:fs');
const path = require('node:path');
const { defaultRoot } = require('./profile');

const SUPPORT_EMAIL = 'Support.FastCompute@gmail.com';
const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;
const NPM_TEXT_CAP = 64 * 1024;
const PART_TEXT_CAP = 512 * 1024;
const cache = new Map();

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};
const listDir = (dir) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

// Reads a text file (at most cap bytes, cut at a line end). '' when it is missing.
function readText(file, cap = PART_TEXT_CAP) {
  if (!file) return '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, cap));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    let text = buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
    if (size > cap) {
      const nl = text.lastIndexOf('\n');
      if (nl > 0) text = text.slice(0, nl);
      text += '\n...';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

function defaultNodeModulesDirs(appRoot) {
  const out = [];
  const seen = new Set();
  for (const d of [path.join(appRoot, 'node_modules'), ...String(process.env.NODE_PATH || '').split(path.delimiter)]) {
    if (!d) continue;
    const dir = path.resolve(d);
    if (seen.has(dir.toLowerCase()) || !isDir(dir)) continue;
    seen.add(dir.toLowerCase());
    out.push(dir);
  }
  return out;
}

function defaultElectronDir(nodeModulesDirs) {
  const exeDir = path.dirname(process.execPath);
  if (isFile(path.join(exeDir, 'LICENSE')) && isFile(path.join(exeDir, 'LICENSES.chromium.html'))) return exeDir;
  for (const d of nodeModulesDirs) {
    const dist = path.join(d, 'electron', 'dist');
    if (isDir(dist)) return dist;
  }
  return '';
}

// QEMU release candidates carry x.y.9N in VERSION; their source is qemu-<next>-rcN.tar.xz (x.0, x.1, x.2 releases).
function qemuSource(version) {
  const m = /^(\d+)\.(\d+)\.(9\d)$/.exec(version);
  if (!m) return version ? `https://download.qemu.org/qemu-${version}.tar.xz` : 'https://download.qemu.org/';
  const [major, minor] = [Number(m[1]), Number(m[2])];
  const next = minor >= 2 ? `${major + 1}.0.0` : `${major}.${minor + 1}.0`;
  return `https://download.qemu.org/qemu-${next}-rc${Number(m[3]) - 90}.tar.xz`;
}

function seabiosVersion(shareDir) {
  for (const name of ['bios-256k.bin', 'bios.bin']) {
    const file = path.join(shareDir, name);
    if (!isFile(file)) continue;
    try {
      // The banner is "SeaBIOS (version %s)"; the version itself is a separate string such as rel-1.17.0-0-g....
      const m = /\brel-(\d+\.\d+(?:\.\d+)?)[\w.-]*/.exec(fs.readFileSync(file).toString('latin1'));
      if (m) return m[1];
    } catch {
      // unreadable: no version
    }
  }
  return '';
}

function fastComputeParts(vendorDir, electronDir, nodeModulesDirs) {
  let electronVersion = process.versions.electron || '';
  if (!electronVersion) {
    for (const d of nodeModulesDirs) {
      const p = readJson(path.join(d, 'electron', 'package.json'));
      if (p && p.version) {
        electronVersion = p.version;
        break;
      }
    }
  }
  if (!electronVersion && electronDir) electronVersion = readText(path.join(electronDir, 'version'), 64).trim();
  const chromiumList = electronDir ? path.join(electronDir, 'LICENSES.chromium.html') : '';
  const chromiumNote = 'The full list is in LICENSES.chromium.html in the FastCompute folder';

  const qemuDir = path.join(vendorDir, 'qemu');
  const qemuVersion = readText(path.join(qemuDir, 'VERSION'), 256).trim();
  const qemuText = [readText(path.join(qemuDir, 'COPYING')), readText(path.join(qemuDir, 'COPYING.LIB'))]
    .filter(Boolean).join('\n\n');

  // Tor's license is docs\tor.txt in the Tor Expert Bundle; the other docs are the licenses of the parts in it.
  const torDocs = path.join(vendorDir, 'tor', 'docs');
  const docFiles = listDir(torDocs).filter((n) => isFile(path.join(torDocs, n)));
  const main = docFiles.find((n) => /licen[cs]e/i.test(n)) || docFiles.find((n) => /^tor\.txt$/i.test(n));
  const others = docFiles.filter((n) => n !== main && /\.(txt|md)$/i.test(n));
  const torText = [
    main ? readText(path.join(torDocs, main)) : '',
    ...others.map((n) => {
      const t = readText(path.join(torDocs, n));
      return t ? `== ${n}\n\n${t}` : '';
    }),
  ].filter(Boolean).join('\n\n');

  return [
    {
      name: 'Electron',
      version: electronVersion,
      license: 'MIT',
      url: 'https://www.electronjs.org',
      note: '',
      text: electronDir ? readText(path.join(electronDir, 'LICENSE')) : '',
    },
    {
      name: 'Chromium',
      version: process.versions.chrome || '',
      license: 'BSD-3-Clause and others',
      url: 'https://www.chromium.org',
      note: isFile(chromiumList) ? `${chromiumNote} (${chromiumList})` : chromiumNote,
      text: 'Chromium is made by The Chromium Authors and comes with Electron. Most of it is under a BSD-style '
        + 'license, and it includes many other open-source parts with their own licenses. '
        + `${chromiumNote}.`,
    },
    {
      name: 'Node.js',
      version: process.versions.node || '',
      license: 'MIT',
      url: 'https://nodejs.org',
      note: 'Part of Electron',
      text: '',
    },
    {
      name: 'QEMU',
      version: qemuVersion,
      license: 'GPL-2.0-only (parts LGPL-2.1)',
      url: 'https://www.qemu.org',
      note: `Source code: ${qemuSource(qemuVersion)} . You can also ask us for the source code (for 3 years): ${SUPPORT_EMAIL}`,
      text: qemuText,
    },
    {
      name: 'SeaBIOS',
      version: seabiosVersion(path.join(qemuDir, 'share')),
      license: 'LGPL-3.0',
      url: 'https://www.seabios.org',
      note: 'Firmware that comes with QEMU (vendor\\qemu\\share)',
      text: '',
    },
    {
      name: 'Tor',
      version: '',
      license: 'BSD-3-Clause',
      url: 'https://www.torproject.org',
      note: others.length ? `Also has the licenses of the parts that come with Tor: ${others.map((n) => n.replace(/\.(txt|md)$/i, '')).join(', ')}` : '',
      text: torText,
    },
    {
      name: 'Alpine Linux',
      version: '',
      license: 'Various open-source licenses',
      url: 'https://alpinelinux.org',
      note: 'The mini-PC base image is built from Alpine Linux. Its packages have their own open-source licenses '
        + '(mostly GPL, MIT and BSD). Source: https://gitlab.alpinelinux.org',
      text: '',
    },
    {
      name: 'Ubuntu',
      version: '',
      license: 'Various open-source licenses',
      url: 'https://ubuntu.com',
      note: 'The Ubuntu desktop for mini-PCs is downloaded from Canonical on the host PC. Its packages have their own '
        + 'licenses. Source: https://launchpad.net/ubuntu',
      text: '',
    },
  ];
}

function licenseOf(p, text) {
  if (typeof p.license === 'string' && p.license.trim()) return p.license.trim();
  if (p.license && typeof p.license === 'object' && p.license.type) return String(p.license.type);
  if (Array.isArray(p.licenses)) {
    const all = p.licenses.map((l) => (typeof l === 'string' ? l : l && l.type)).filter(Boolean);
    if (all.length) return all.join(' OR ');
  }
  if (/Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
  if (/Permission to use, copy, modify, and\/?or distribute/i.test(text)) return 'ISC';
  if (/Apache License,?\s+Version 2\.0/i.test(text)) return 'Apache-2.0';
  return text ? 'See the license text' : 'Unknown';
}

function cleanUrl(p) {
  const repo = typeof p.repository === 'string' ? p.repository : p.repository && p.repository.url;
  let u = String(p.homepage || repo || '').trim();
  if (!u) return '';
  u = u.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/^ssh:\/\/git@/, 'https://')
    .replace(/^git@([^:/]+):/, 'https://$1/');
  const short = /^(github|gitlab|bitbucket):(.+)$/.exec(u);
  if (short) u = `https://${short[1]}.${short[1] === 'bitbucket' ? 'org' : 'com'}/${short[2]}`;
  else if (/^[\w.-]+\/[\w.-]+$/.test(u)) u = `https://github.com/${u}`;
  u = u.replace(/\.git(?=$|#)/, '').replace(/#readme$/i, '');
  return /^https?:\/\//i.test(u) ? u : '';
}

// The runtime tree of package.json "dependencies" (with optionalDependencies), like build-installer's runtimePackages().
function npmPackages(appRoot, nodeModulesDirs) {
  const root = readJson(path.join(appRoot, 'package.json'));
  if (!root) return [];
  const out = [];
  const seen = new Set();
  const queue = Object.keys(root.dependencies || {}).map((name) => ({ name, from: appRoot }));
  while (queue.length) {
    const { name, from } = queue.shift();
    const dir = [path.join(from, 'node_modules', name), ...nodeModulesDirs.map((d) => path.join(d, name))]
      .find((d) => isFile(path.join(d, 'package.json')));
    if (!dir) continue; // an optional package that is not installed on Windows
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const p = readJson(path.join(dir, 'package.json'));
    if (!p) continue;
    const file = listDir(dir).find((n) => LICENSE_FILE.test(n) && isFile(path.join(dir, n)));
    const text = file ? readText(path.join(dir, file), NPM_TEXT_CAP) : '';
    out.push({
      name: p.name || name,
      version: p.version || '',
      license: licenseOf(p, text),
      url: cleanUrl(p),
      note: '',
      text,
    });
    for (const dep of Object.keys({ ...p.dependencies, ...p.optionalDependencies })) queue.push({ name: dep, from: dir });
  }
  const key = (x) => x.name.replace(/^@/, '').toLowerCase();
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

function listLicenses({ appRoot = path.join(__dirname, '..'), nodeModulesDirs, vendorDir, electronDir } = {}) {
  const root = path.resolve(appRoot);
  const modules = (nodeModulesDirs || defaultNodeModulesDirs(root)).map((d) => path.resolve(d));
  const vendor = path.resolve(vendorDir || process.env.FASTCOMPUTE_VENDOR || path.join(defaultRoot(), 'vendor'));
  const electron = electronDir === undefined ? defaultElectronDir(modules) : electronDir;
  const cacheKey = JSON.stringify([root, modules, vendor, electron]);
  let list = cache.get(cacheKey);
  if (!list) {
    list = [...fastComputeParts(vendor, electron, modules), ...npmPackages(root, modules)];
    cache.set(cacheKey, list);
  }
  return list.map((x) => ({ ...x }));
}

module.exports = { listLicenses };
