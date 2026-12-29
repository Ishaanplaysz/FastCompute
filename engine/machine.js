'use strict';
// What this computer has: CPU, RAM, GPU, free disk, and whether fast mini-PCs (WHPX) are possible.
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { powershell } = require('./winutil');

// Asks QEMU itself whether the Windows hypervisor works (the Windows feature flag alone is misleading).
// With `waitMs`: null if there is no answer by then. The check goes on, so ask again without it for the answer.
async function probeAccel(waitMs = 0) {
  let timer;
  try {
    const { resolveAccel } = require('./vm/qemu');
    const late = waitMs ? [new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); })] : [];
    return await Promise.race([resolveAccel('auto'), ...late]);
  } catch {
    return 'tcg';
  } finally {
    clearTimeout(timer);
  }
}

// Which Windows this is, from what reg.exe prints for HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion: EditionID
// (Professional, Core = Home, Enterprise, Education, ...) and CurrentBuildNumber (22000 and up = Windows 11; there
// ProductName still says "Windows 10", so it is not used). Letters and digits only; null when unknown.
function parseWindowsVersion(text) {
  const value = (name) => (new RegExp(`^[ \\t]*${name}[ \\t]+REG_SZ[ \\t]+(\\S+)[ \\t]*\\r?$`, 'm').exec(String(text || '')) || [])[1] || null;
  const edition = value('EditionID');
  const build = value('CurrentBuildNumber');
  return {
    windowsEdition: /^[A-Za-z0-9]{1,40}$/.test(edition || '') ? edition : null,
    windowsBuild: /^[0-9]{1,6}$/.test(build || '') ? build : null,
  };
}

// Windows 11 Pro and the editions above it (Pro for Workstations, Pro Education, Enterprise, IoT Enterprise, Education).
// While the hub has a gpu_pro_fee, their graphics cards pay a lower fee. Home is "Core"; Windows 10 is below 22000.
// The same test as the hub's _win11_pro (supabase/setup.sql), so the app never promises a bonus the hub does not give.
function isWin11Pro({ windowsEdition, windowsBuild } = {}) {
  const edition = String(windowsEdition || '');
  return /^[A-Za-z]{1,40}$/.test(edition) && /^(professional|enterprise|iotenterprise|education)/i.test(edition)
    && /^[0-9]{1,6}$/.test(String(windowsBuild || '')) && Number(windowsBuild) >= 22000;
}

// Reads EditionID and CurrentBuildNumber, one value per reg.exe call (about 0.1 s each; listing the whole key once took
// 35 s on this PC). {} when it is not Windows or they can't be read; never throws.
function windowsVersion() {
  if (process.platform !== 'win32') return Promise.resolve({});
  const read = (name) => new Promise((resolve) => {
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', name, '/reg:64'],
      { windowsHide: true, timeout: 10000 }, (err, out) => resolve(err ? '' : String(out)));
  });
  return Promise.all([read('EditionID'), read('CurrentBuildNumber')])
    .then((outs) => parseWindowsVersion(outs.join('\n')), () => ({}));
}

function diskFreeGb(dir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  return Math.floor((bavail * bsize) / 2 ** 30);
}

async function detectMachine({ dataDir }) {
  const windows = windowsVersion(); // read while the slower checks below run
  const cpus = os.cpus();
  const info = {
    cpuModel: (cpus[0]?.model || 'CPU').replace(/\s+/g, ' ').trim(),
    cores: cpus.length,
    ramGb: Math.round(os.totalmem() / 2 ** 30),
    ramType: null,
    gpuName: null,
    gpuSupported: false,
    accel: 'tcg',
    diskFreeGb: 0,
    windowsEdition: null, // e.g. 'Professional' (see windowsVersion)
    windowsBuild: null,   // e.g. '26100'
    win11Pro: false,      // Windows 11 Pro or above (see isWin11Pro)
  };
  try {
    info.diskFreeGb = diskFreeGb(dataDir);
  } catch {
    // unknown
  }
  try {
    const out = await powershell(
      "$g = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Basic|Remote|Virtual|Meta|Parsec' } | Select-Object -First 1 -ExpandProperty Name;" +
      "$ram = @(Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty SMBIOSMemoryType);" +
      "Write-Output (@{ gpu = $g; ram = $ram } | ConvertTo-Json -Compress)",
    );
    const parsed = JSON.parse(out);
    info.gpuName = parsed.gpu || null;
    info.gpuSupported = !!parsed.gpu; // confirmed later by the WebGPU worker
    // SMBIOS type 26 is DDR4, 30 is LPDDR4. Never publish module identifiers.
    if (parsed.ram?.includes(26)) info.ramType = 'DDR4';
    else if (parsed.ram?.includes(30)) info.ramType = 'LPDDR4';
    else if (parsed.ram?.includes(34)) info.ramType = 'DDR5';
  } catch {
    // keep defaults
  }
  info.accel = await probeAccel(30_000); // null = still being checked (engine.js waits for the answer)
  Object.assign(info, await windows);
  info.win11Pro = isWin11Pro(info);
  return info;
}

// Windows' own ID of this installation (MachineGuid), or null.
function machineGuid() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(null);
      return;
    }
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'],
      { windowsHide: true, timeout: 10000 }, (err, out) => {
        const m = !err && /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{20,})/.exec(String(out));
        resolve(m ? m[1].toLowerCase() : null);
      });
  });
}

// Hub v14: a scrambled code of this computer (the free 200 credits come once per PC): SHA-256 of a FastCompute salt and
// Windows' MachineGuid, so the hub never sees the real ID. Without one: a random ID kept in `root`. `extra` makes it a
// different code (the local test hub: one per FastCompute profile, so tests and demos on one PC act like several PCs).
async function pcCode({ root, extra = '' } = {}) {
  let id = await machineGuid();
  if (!id) {
    const file = path.join(root || os.tmpdir(), 'pc-id');
    try {
      id = fs.readFileSync(file, 'utf8').trim();
    } catch {
      id = null;
    }
    if (!/^[0-9a-f]{32}$/.test(id || '')) {
      id = crypto.randomBytes(16).toString('hex');
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, id);
      } catch {
        // use it for this run
      }
    }
  }
  return crypto.createHash('sha256').update(`fastcompute-pc-v1:${id}${extra ? `:${extra}` : ''}`).digest('hex');
}

module.exports = { detectMachine, probeAccel, diskFreeGb, pcCode, parseWindowsVersion, isWin11Pro, windowsVersion };
