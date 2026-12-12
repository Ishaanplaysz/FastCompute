'use strict';
// What this computer has: CPU, RAM, GPU, free disk, and whether fast mini-PCs (WHPX) are possible.
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { powershell } = require('./winutil');

// Asks QEMU itself whether the Windows hypervisor works (the Windows feature flag alone is misleading).
async function probeAccel() {
  try {
    const { resolveAccel } = require('./vm/qemu');
    return (await resolveAccel('auto')) === 'whpx' ? 'whpx' : 'tcg';
  } catch {
    return 'tcg';
  }
}

async function detectMachine({ dataDir }) {
  const cpus = os.cpus();
  const info = {
    cpuModel: (cpus[0]?.model || 'CPU').replace(/\s+/g, ' ').trim(),
    cores: cpus.length,
    ramGb: Math.round(os.totalmem() / 2 ** 30),
    gpuName: null,
    gpuSupported: false,
    accel: 'tcg',
    diskFreeGb: 0,
  };
  try {
    const s = fs.statfsSync(dataDir);
    info.diskFreeGb = Math.floor((s.bavail * s.bsize) / 2 ** 30);
  } catch {
    // unknown
  }
  try {
    const out = await powershell(
      "$g = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Basic|Remote|Virtual|Meta|Parsec' } | Select-Object -First 1 -ExpandProperty Name;" +
      "Write-Output (@{ gpu = $g } | ConvertTo-Json -Compress)",
    );
    const parsed = JSON.parse(out);
    info.gpuName = parsed.gpu || null;
    info.gpuSupported = !!parsed.gpu; // confirmed later by the WebGPU worker
  } catch {
    // keep defaults
  }
  info.accel = await probeAccel();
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

module.exports = { detectMachine, pcCode };
