'use strict';
// What this computer has: CPU, RAM, GPU, free disk, and whether fast mini-PCs (WHPX) are possible.
const fs = require('node:fs');
const os = require('node:os');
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

module.exports = { detectMachine };
