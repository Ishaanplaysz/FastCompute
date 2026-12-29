'use strict';
// Only the opaque key survives a reboot. Resolve it to a fresh Windows LUID before
// starting a helper, then check the helper's GPU process: Chromium can ignore a stale pin.
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const KMT_RENDER = 1;
const KMT_EXCLUDED = 0x04 | 0x40 | 0x80 | 0x800 | 0x1000; // software, indirect, paravirtualized, compute-only, prototype

async function query(script, timeout = 14_000) {
  const command = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
${script}`;
  const text = await new Promise((resolve, reject) => {
    childProcess.execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const why = err.killed ? 'timed out' : String(stderr || err.code).trim().slice(0, 300);
          reject(new Error(`Windows GPU query failed: ${why}`, { cause: err }));
        } else resolve(stdout);
      });
  });
  const rows = JSON.parse(text.trim());
  if (!Array.isArray(rows)) throw new Error('Invalid Windows GPU query result.');
  return rows;
}

const uint = (n, max = 0xffffffff) => Number.isInteger(n) && n >= 0 && n <= max;

function luid(high, low) {
  if (!Number.isInteger(high) || high < -0x80000000 || high > 0x7fffffff || !uint(low) || (!high && !low)) {
    throw new Error('Invalid Windows GPU adapter LUID.');
  }
  return `${high},${low}`;
}

async function listAdapters() {
  return physicalAdapters(await query(`${ENUMERATE}\nConvertTo-Json -InputObject @([FcGpuAdapters]::List()) -Compress`));
}

function physicalAdapters(rows) {
  const cards = [];
  for (const d of rows) {
    // DXGI flags exclude remote and software devices. KMT must independently
    // confirm hardware rendering and supply a usable PCI bus/device/function.
    if (!d || d.flags !== 0 || !uint(d.type) || !(d.type & KMT_RENDER) || (d.type & KMT_EXCLUDED)) continue;
    if (!uint(d.bus, 255) || !uint(d.device, 31) || !uint(d.fn, 7)) continue;
    const { vendorId, deviceId, subSysId } = d;
    if (!uint(vendorId, 0xfffe) || !vendorId || vendorId === 0x1414) continue; // Microsoft virtual/basic adapters
    if (!uint(deviceId, 0xfffe) || !deviceId || !uint(subSysId)) continue;
    if (typeof d.name !== 'string' || !d.name.trim()) continue;
    const pci = `${d.bus}:${d.device}.${d.fn}`;
    const hardware = `fastcompute-gpu-v1:${pci}:${vendorId}:${deviceId}:${subSysId}`;
    const key = 'a' + crypto.createHash('sha256').update(hardware).digest('hex').slice(0, 16);
    cards.push({ pci, key, name: d.name.trim(), luid: luid(d.luidHigh, d.luidLow), vendorId, deviceId });
  }
  // Reject BOTH sides of a collision, even when the other row is beyond the eight-card limit.
  const unique = cards.filter((a) => !cards.some((b) => a !== b && (a.pci === b.pci || a.luid === b.luid || a.key === b.key)));
  return unique.slice(0, 8).map(({ pci, ...card }) => card);
}

// A GPUPARAV interface can also belong to a non-display device. Match the whole
// Windows instance, not just the model, and never send its path out of main.
const GPU_PV_CLASS = '{064092b3-625e-43bf-9eb5-dc845897dd59}';
async function checkGpuPv() {
  const [report] = await query(String.raw`
$displays = @(Get-CimInstance Win32_VideoController -Property Name,PNPDeviceID,Status,ConfigManagerErrorCode,CurrentHorizontalResolution,CurrentVerticalResolution -OperationTimeoutSec 5 |
    Where-Object { $_.Status -eq 'OK' -and $_.ConfigManagerErrorCode -eq 0 } |
    ForEach-Object { @{ name = $_.Name; instance = $_.PNPDeviceID
        active = ($_.CurrentHorizontalResolution -gt 0 -and $_.CurrentVerticalResolution -gt 0) } })
$interfaces = @(& "$env:SystemRoot\System32\pnputil.exe" /enum-interfaces /enabled /class '${GPU_PV_CLASS}')
if ($LASTEXITCODE -ne 0) { throw 'Cannot read GPU partition interfaces.' }
$service = Get-Service vmcompute -ErrorAction SilentlyContinue
$hcs = 'unavailable'
if ($service.Status -eq 'Running') {
    # A running service need not allow this user to read it. Never start a service or create a VM here.
    try {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class FcHostCompute {
    [DllImport("computecore.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern int HcsGetServiceProperties(string query, out IntPtr result);
}
'@
        $doc = [IntPtr]::Zero
        try {
            $hr = [FcHostCompute]::HcsGetServiceProperties('{"PropertyTypes":["Basic"]}', [ref]$doc)
            $hcs = if ($hr -eq 0 -and $doc -ne [IntPtr]::Zero) { 'checked' }
                elseif ($hr -in 0x8037011B, 0x80070005) { 'denied' }
                else { 'failed' }
        } finally {
            [Runtime.InteropServices.Marshal]::FreeCoTaskMem($doc)
        }
    } catch {
        $hcs = 'failed'
    }
}
$status = 'unavailable'
$partitions = @()
if (Get-Command Get-VMHostPartitionableGpu -ErrorAction SilentlyContinue) {
    try {
        $partitions = @(Get-VMHostPartitionableGpu -ErrorAction Stop | Select-Object -ExpandProperty Name)
        $status = 'checked'
    } catch {
        $status = if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception -is [UnauthorizedAccessException] -or
            $_.Exception.Message -match 'permission|access is denied|0x80070005') { 'denied' } else { 'failed' }
    }
}
ConvertTo-Json -InputObject @(@{
    displays = $displays; interfaces = $interfaces; partitions = $partitions; status = $status
    hcsRunning = ($service.Status -eq 'Running'); hcsQuery = $hcs
}) -Depth 4 -Compress`, 35_000); // it needs 10 to 13 s even on a calm PC
  const states = ['checked', 'denied', 'failed', 'unavailable'];
  if (!Array.isArray(report?.displays) || !Array.isArray(report.interfaces) || !Array.isArray(report.partitions)
    || !report.interfaces.every((s) => typeof s === 'string') || !report.partitions.every((s) => typeof s === 'string')
    || !states.includes(report.status) || !states.includes(report.hcsQuery) || typeof report.hcsRunning !== 'boolean'
    || report.hcsRunning !== (report.hcsQuery !== 'unavailable')) {
    throw new Error('Invalid Windows GPU partition report.');
  }
  // Match Get-ArcDisplayPath before filtering interfaces: a second active display
  // with the pinned device ID is ambiguous even if only one interface is enabled.
  const activeArc = report.displays.filter(d => d?.active === true && /^PCI\\VEN_8086&DEV_7D55&[^\\]+\\[^\\]+$/i.test(d.instance));
  const cards = [];
  for (const display of report.displays) {
    if (typeof display?.name !== 'string' || !display.name.trim() || !/^PCI\\VEN_[\da-f]{4}&DEV_[\da-f]{4}&[^\\]+\\[^\\]+$/i.test(display.instance)) continue;
    const device = `\\\\?\\${display.instance.replaceAll('\\', '#')}#${GPU_PV_CLASS}\\GPUPARAV`.toLowerCase();
    if (!report.interfaces.some((line) => line.trimEnd().toLowerCase().endsWith(device))) continue;
    const listed = report.status === 'checked' ? report.partitions.some((p) => p.toLowerCase() === device) : null;
    cards.push({ name: display.name.trim(), listed, privateArc: activeArc.length === 1 && activeArc[0] === display });
  }
  // None of these host checks proves that a guest has a GPU or an enforceable usage limit.
  return { cards, partitionQuery: report.status, hcsRunning: report.hcsRunning, hcsQuery: report.hcsQuery };
}

const SETUP_STATES = ['needed', 'installed', 'windows', 'hardware', 'firmware', 'restart', 'service', 'unavailable'];

function checkedScript(name) {
  const file = path.join(__dirname, name);
  const bytes = fs.readFileSync(file);
  const guard = globalThis.__fcGuard;
  if (guard && !guard.verify(file, bytes)) throw new Error(`Cannot verify ${name}.`);
  return `& {\n${bytes.toString('utf8')}\n}`;
}

async function gpuPvSetup(enable = false) {
  if (typeof enable !== 'boolean') throw new Error('Invalid GPU-PV setup request.');
  // Run the exact checked bytes, not a path that PowerShell would open again. Only DISM can elevate.
  const rows = await query(`${checkedScript('gpu-pv-setup.ps1')}${enable ? ' -Enable' : ''}`, enable ? 8 * 60_000 : 35_000);
  const status = rows[0]?.status;
  if (rows.length !== 1 || !(SETUP_STATES.includes(status) || (enable && ['cancelled', 'failed'].includes(status)))) {
    throw new Error('Invalid Windows GPU-PV setup result.');
  }
  if (status === 'failed' && !Number.isInteger(rows[0].code)) throw new Error('Invalid Windows setup exit code.');
  return status === 'failed' ? { status, code: rows[0].code } : { status };
}

async function activeLuid(pid) {
  if (!uint(pid) || !pid) throw new Error('Invalid GPU process ID.');
  const names = await query(`
$names = @(Get-CimInstance -ClassName Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory -Property Name -OperationTimeoutSec 8 -Filter "Name LIKE 'pid[_]${pid}[_]%'" | Select-Object -ExpandProperty Name)
ConvertTo-Json -InputObject $names -Compress`);
  const prefix = `pid_${pid}_`;
  const adapters = new Set();
  for (const name of names) {
    if (typeof name !== 'string') throw new Error('Invalid GPU process memory counter.');
    if (!name.toLowerCase().startsWith(prefix)) continue;
    const match = /^luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})_phys_\d+$/i.exec(name.slice(prefix.length));
    if (!match) throw new Error('Invalid GPU process memory counter.');
    // A Windows LUID is a signed LONG high part and an unsigned DWORD low part.
    adapters.add(luid(parseInt(match[1], 16) | 0, parseInt(match[2], 16)));
  }
  if (!adapters.size) throw new Error('No Windows GPU memory counter for the GPU process.');
  if (adapters.size !== 1) throw new Error('The GPU process is using more than one Windows adapter.');
  return adapters.values().next().value;
}

function gpuChild(app) {
  const rows = app.getAppMetrics().filter((m) => m.type === 'GPU');
  if (rows.length !== 1 || !uint(rows[0].pid, 0x7fffffff) || !rows[0].pid || rows[0].pid === process.pid
    || !Number.isFinite(rows[0].creationTime) || rows[0].creationTime <= 0
    || !Number.isSafeInteger(Math.round(rows[0].creationTime * 1000))) {
    throw new Error('Cannot identify one GPU child.');
  }
  const { pid, creationTime } = rows[0];
  return { pid, creationTime };
}

// One pipe per serial WebGPU worker. The helper holds the same Windows handle
// through restoration. Neither a PID nor a priority can come from a job.
function priorityPipe(owner, log) {
  const script = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
${ENUMERATE}
${checkedScript('gpu-priority.ps1')} ${owner.pid} ${Math.round(owner.creationTime * 1000)} ${process.pid}`;
  const child = childProcess.spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  let pending, closed = false, reason = '';

  function close(error) {
    if (closed) return;
    closed = true;
    if (error && !pending) log(`GPU priority: ${error.message}`);
    pending?.reject(error || new Error('GPU worker closed.'));
    child.stdin.end(); // EOF also restores priority if the worker went away mid-job.
  }

  child.on('error', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stderr.on('error', close);
  child.stderr.on('data', (s) => { if (!reason) reason = s.toString().split(/\r?\n/)[0].slice(0, 160); });
  child.once('close', () => close(new Error(reason || 'Windows priority helper stopped.')));
  const lines = createInterface({ input: child.stdout });
  lines.on('error', close);
  lines.on('line', (line) => pending?.resolve(line));

  function exchange(command, timeout) {
    if (closed) return Promise.reject(new Error('Windows priority helper stopped.'));
    pending = Promise.withResolvers();
    const timer = setTimeout(() => {
      close(new Error('Windows did not answer in time.'));
      if (!command) child.kill(); // Only during discovery, before it can have changed priority.
    }, timeout);
    if (command) child.stdin.write(`${command}\n`);
    return pending.promise.finally(() => {
      clearTimeout(timer);
      pending = null;
    });
  }

  return { exchange, close };
}

function createGpuPriority(app, log, pinned) {
  let owner, pipe;
  let closed = false, active = false, reported = false;
  const same = (gpu) => gpu.pid === owner?.pid && gpu.creationTime === owner.creationTime;

  function release(error) {
    if (error && !closed) log(`GPU priority: ${error.message}`);
    pipe?.close();
    pipe = null;
    active = false;
  }

  async function begin() {
    if (closed) return;
    try {
      const current = gpuChild(app);
      if (!same(current)) {
        release();
        owner = current;
        pipe = priorityPipe(owner, log);
        const report = JSON.parse(await pipe.exchange(null, 5000));
        const actual = luid(report.high, report.low);
        if (!Array.isArray(report.cards) || !physicalAdapters(report.cards).some((c) => c.luid === actual)
          || (pinned && app.commandLine.getSwitchValue('use-adapter-luid') !== actual)) {
          throw new Error('GPU process did not match the hardware adapter.');
        }
        if (!same(gpuChild(app))) throw new Error('GPU process changed.');
      }
      // If Windows declined the request, stay at normal priority for this process.
      if (!pipe) return;
      if (await pipe.exchange('run', 1000) !== 'above') throw new Error('Above Normal was not confirmed.');
      active = true;
    } catch (e) { release(e); }
  }

  async function end() {
    if (!active || closed) return;
    active = false;
    try {
      if (await pipe.exchange('done', 1000) !== 'normal') throw new Error('Normal was not confirmed.');
      if (!reported) log('GPU priority: Above Normal during the job, restored to Normal.');
      reported = true;
    } catch (e) { release(e); }
  }

  return { begin, end, close() { closed = true; release(); } };
}

// Keep the fixed native probe in the checked main module. It enumerates DXGI
// metadata only; no graphics device, window or rendering workload is created.
const ENUMERATE = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class FcGpuAdapters {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Desc {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId, DeviceId, SubSysId, Revision;
    public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
    public uint LuidLow;
    public int LuidHigh;
    public uint Flags;
  }

  // Unused methods keep their COM vtable slots.
  [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAdapter1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumOutputs(); void GetDesc(); void CheckInterfaceSupport();
    void GetDesc1(out Desc desc);
  }

  [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFactory1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    void EnumAdapters(); void MakeWindowAssociation(); void GetWindowAssociation();
    void CreateSwapChain(); void CreateSoftwareAdapter();
    [PreserveSig] int EnumAdapters1(uint index, [MarshalAs(UnmanagedType.Interface)] out IAdapter1 adapter);
    [PreserveSig] int IsCurrent();
  }

  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid id, [MarshalAs(UnmanagedType.Interface)] out IFactory1 factory);

  [StructLayout(LayoutKind.Sequential)] struct Open { public uint Low; public int High; public uint Handle; }
  [StructLayout(LayoutKind.Sequential)] struct Query { public uint Handle, Type; public IntPtr Data; public uint Size; }
  [DllImport("gdi32.dll")] static extern int D3DKMTOpenAdapterFromLuid(ref Open arg);
  [DllImport("gdi32.dll")] static extern int D3DKMTQueryAdapterInfo(ref Query arg);
  [DllImport("gdi32.dll")] static extern int D3DKMTCloseAdapter(ref uint handle);
  const uint KMTQAITYPE_ADAPTERADDRESS = 6, KMTQAITYPE_ADAPTERTYPE = 15;

  static void Describe(Desc d, List<object> rows) {
    var open = new Open { Low = d.LuidLow, High = d.LuidHigh };
    if (D3DKMTOpenAdapterFromLuid(ref open) != 0) return;
    var q = new Query { Handle = open.Handle, Type = KMTQAITYPE_ADAPTERTYPE, Size = 4 };
    try {
      q.Data = Marshal.AllocHGlobal(12);
      if (D3DKMTQueryAdapterInfo(ref q) != 0) return;
      uint type = (uint)Marshal.ReadInt32(q.Data);
      q.Type = KMTQAITYPE_ADAPTERADDRESS;
      q.Size = 12;
      if (D3DKMTQueryAdapterInfo(ref q) != 0) return;
      rows.Add(new {
        name = d.Description, vendorId = d.VendorId, deviceId = d.DeviceId, subSysId = d.SubSysId,
        luidHigh = d.LuidHigh, luidLow = d.LuidLow, flags = d.Flags, type,
        bus = Marshal.ReadInt32(q.Data), device = Marshal.ReadInt32(q.Data, 4), fn = Marshal.ReadInt32(q.Data, 8)
      });
    } finally {
      Marshal.FreeHGlobal(q.Data);
      D3DKMTCloseAdapter(ref open.Handle);
    }
  }

  public static List<object> List() {
    var rows = new List<object>();
    Guid id = typeof(IFactory1).GUID;
    IFactory1 factory;
    Marshal.ThrowExceptionForHR(CreateDXGIFactory1(ref id, out factory));
    try {
      for (uint i = 0; ; i++) {
        if (i == 256) throw new InvalidOperationException("Unexpected number of DXGI adapters.");
        IAdapter1 adapter;
        int hr = factory.EnumAdapters1(i, out adapter);
        if (hr == unchecked((int)0x887A0002)) break; // DXGI_ERROR_NOT_FOUND
        Marshal.ThrowExceptionForHR(hr);
        try {
          Desc d;
          adapter.GetDesc1(out d);
          Describe(d, rows);
        } finally { Marshal.ReleaseComObject(adapter); }
      }
      if (factory.IsCurrent() == 0) throw new InvalidOperationException("The GPU list changed during discovery.");
      return rows;
    } finally { Marshal.ReleaseComObject(factory); }
  }
}
'@`;

module.exports = { listAdapters, activeLuid, checkGpuPv, gpuPvSetup, createGpuPriority };
