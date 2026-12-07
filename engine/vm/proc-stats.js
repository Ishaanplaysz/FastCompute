'use strict';
// CPU time and memory of Windows processes, without native modules.
// Calls made within a short window share one PowerShell invocation, so polling
// many VMs every 10-60 s costs one ~0.3 s process launch per poll.

const { run } = require('./qemu');

const BATCH_DELAY_MS = 50;
let batch = null;

function powershell(script, timeoutMs = 20_000) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeoutMs });
}

async function flush() {
  const current = batch;
  batch = null;
  const pids = [...current.pids];
  const results = new Map();
  try {
    // Ticks are 100 ns units; integers avoid locale-dependent decimal separators.
    const script = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ` +
      'ForEach-Object { "$($_.Id) $($_.TotalProcessorTime.Ticks) $($_.WorkingSet64)" }';
    const r = await powershell(script);
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
      if (m) results.set(Number(m[1]), { cpuSeconds: Number(m[2]) / 1e7, workingSetBytes: Number(m[3]) });
    }
  } catch { /* report every PID as unavailable */ }
  for (const { pid, resolve } of current.waiters) resolve(results.get(pid) || null);
}

/**
 * Cumulative CPU seconds and current working set of a process.
 * @returns {Promise<{ cpuSeconds: number, workingSetBytes: number } | null>} null if it has exited
 */
function procStats(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    if (!batch) {
      batch = { pids: new Set(), waiters: [] };
      setTimeout(flush, BATCH_DELAY_MS);
    }
    batch.pids.add(pid);
    batch.waiters.push({ pid, resolve });
  });
}

/**
 * Executable path and command line of a process (same-user processes only).
 * @returns {Promise<{ exe: string, commandLine: string } | null>}
 */
async function processInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
    'if ($p) { [Console]::Out.Write((@{ exe = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine } | ConvertTo-Json -Compress)) }';
  try {
    const r = await powershell(script);
    const text = r.stdout.trim();
    if (!text) return null;
    const j = JSON.parse(text);
    return { exe: j.exe || '', commandLine: j.cmd || '' };
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

module.exports = { procStats, processInfo, pidAlive };
