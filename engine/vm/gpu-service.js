'use strict';
// Puts our small Windows helper (scripts/gpu-vm-helper.cs) in place as a Windows service, so Ubuntu PCs can use this
// PC's graphics card. The person says Yes to Windows once; after that FastCompute talks to the service without asking.

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { oneLine, sleep } = require('../util');

const HELPER_VERSION = 2; // the same number as in hcs-pc.js and gpu-vm-helper.cs
const HELPER_REL = 'resources/app/bin/fc-gpu-vm.exe';
const MIN_BUILD = 19044; // Windows 10 21H2: the first Windows that shares its graphics card with Linux
const SID_RE = /^S-1-(?:5-21|12-1)(?:-\d{1,10})+$/;
const ASK_MS = 15000;
const SETUP_MS = 45 * 60000; // turning on a Windows part can take many minutes on a slow PC
const RESTART = 3010;
const ONLY_VIRTUALIZATION = 2;
const SAID_NO = 1223;
const CHANGED = 1392;
const NOTHING = { installed: false, running: false, version: 0, current: false };
const CHANGED_TEXT = 'A file of FastCompute was changed. Install FastCompute again, then try again.';
const BIOS_OFF = "Virtualization is switched off in this PC's BIOS. An app can't switch it on. Turn it on there, then try again.";

const system32 = (...parts) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts);
const POWERSHELL = system32('WindowsPowerShell', 'v1.0', 'powershell.exe');

/** Runs a program without a window. It never throws: `code` is null when the program couldn't run or took too long. */
function runProgram(file, args, timeout) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout, maxBuffer: 1 << 20 }, (e, out, err) => {
        const code = !e ? 0 : typeof e.code === 'number' ? e.code : null;
        // (e.message would be the whole command line)
        const why = String(err || '').trim() || (code !== null ? '' : e.killed ? 'It took too long.' : `Windows could not start it (${e.code}).`);
        resolve({ code, out: String(out || ''), why });
      });
    } catch (e) {
      resolve({ code: null, out: '', why: e.message });
    }
  });
}

// PowerShell also ends a text at the curly quotes, so those are doubled too.
const psText = (s) => `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;

/**
 * What runs with administrator rights after the Yes: Windows' own PowerShell reads the helper once, checks it, and starts a copy
 * from a folder that only administrators can change. So nothing that someone swaps or puts beside the helper ever runs.
 * It is one line without double quotes, and calls only .NET: PowerShell can load its commands from a folder of the user.
 */
function adminScript(exe, sha256, args) {
  return `$PSModuleAutoLoadingPreference = 'None'; $ErrorActionPreference = 'Stop'; $code = 1; $bytes = [IO.File]::ReadAllBytes(${psText(exe)}); `
    + `if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '') -ne '${sha256}') { exit ${CHANGED} }; `
    + "$dir = [Environment]::GetFolderPath('ProgramFiles') + '\\FastCompute GPU setup'; $copy = $dir + '\\fc-gpu-vm.exe'; "
    + 'if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir, $true) }; [void][IO.Directory]::CreateDirectory($dir); '
    + `try { [IO.File]::WriteAllBytes($copy, $bytes); $start = [Diagnostics.ProcessStartInfo]::new($copy, ${psText(args)}); `
    + '$start.UseShellExecute = $false; $start.CreateNoWindow = $true; $p = [Diagnostics.Process]::Start($start); $p.WaitForExit(); $code = $p.ExitCode } '
    + 'finally { for ($i = 0; $i -lt 25 -and [IO.Directory]::Exists($dir); $i++) { try { [IO.Directory]::Delete($dir, $true) } catch { [Threading.Thread]::Sleep(200) } } }; '
    + 'exit $code';
}

/** Asks Windows for the one Yes and passes on how it ended. */
function askScript(admin) {
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $p = Start-Process -FilePath ${psText(POWERSHELL)} -ArgumentList ${psText(`-NoProfile -NonInteractive -Command "${admin}"`)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden
  if ($p.ExitCode -isnot [int]) { throw 'Windows gave no result.' }
  exit $p.ExitCode
} catch {
  $cause = $_.Exception.GetBaseException()
  $code = if ($cause -is [ComponentModel.Win32Exception]) { $cause.NativeErrorCode } else { $cause.HResult }
  # Start-Process can lose the error number of a "No", but it keeps Windows' own text for it.
  if ($code -in ${SAID_NO}, 0x800704C7 -or $cause.Message.Contains((New-Object ComponentModel.Win32Exception ${SAID_NO}).Message)) { exit ${SAID_NO} }
  [Console]::Error.WriteLine($cause.Message)
  exit 1
}
`;
}

// While Windows' own virtualization runs, the processor can say "off" although it is on. So both must say no.
const BIOS_SCRIPT = "$ErrorActionPreference = 'Stop'; "
  + '$pc = Get-CimInstance Win32_ComputerSystem -Property HypervisorPresent -OperationTimeoutSec 5; '
  + '$cpu = @(Get-CimInstance Win32_Processor -Property VirtualizationFirmwareEnabled -OperationTimeoutSec 5); '
  + '$on = @($cpu | Where-Object { $_.VirtualizationFirmwareEnabled -ne $false }); '
  + "if ($pc.HypervisorPresent -eq $false -and $cpu.Count -gt 0 -and $on.Count -eq 0) { 'off' }";

// ---- may strangers use the card? (strangerSafety) ----

const DAY_MS = 86_400_000;
const SAFE_BUILD = 22621; // Windows 11 22H2. Before it, the helper can't keep a PC out of the part of the card that draws on this screen.
const FIX_DAYS = 45; // Windows gets its security fixes every month
const DRIVER_DAYS = 366;
const KEEP_MS = 10 * 60_000; // for a yes
const RETRY_MS = 60_000; // for anything else
const SEARCH_MS = 15 * 60_000; // Windows Update needed over 5 minutes for one search on the test PC, so
const SEARCH_KEEP_MS = 3 * 3_600_000; // its last "nothing is waiting" counts this long. Then a new search starts, and
const SEARCH_END_MS = 6 * 3_600_000; // the old answer counts until that one is done, or until here

const THEN = 'first, then you can lend your graphics card to everyone.';
const CORE = 'in Windows Security under Device security > Core isolation, then restart Windows.';
const TODO = {
  restart: `Restart Windows ${THEN}`,
  updates: `Update Windows ${THEN}`,
  memory: `Turn on Memory integrity ${CORE}`,
  blocklist: `Turn on the Microsoft Vulnerable Driver Blocklist and Memory integrity ${CORE}`,
  unknown: "FastCompute couldn't check if this is safe, so restart Windows and try again.",
};
const SEARCH_SLOW = "Windows Update hasn't answered yet, so try again in a few minutes.";
const SEARCH_FAILED = `Open Windows Update and search for updates ${THEN}`;

// What Windows says about its own protection. A fact that can't be read is missing. `fixes` is the day Microsoft made the
// newest fixes that run here. Both scripts change nothing, need no Yes, and have no double quotes (see adminScript).
const FACTS_SCRIPT = "$ErrorActionPreference = 'Stop'; $f = @{}; $windows = 'HKLM:\\SOFTWARE\\Microsoft\\Windows'; "
  + 'try { $f.running = [int[]](Get-CimInstance Win32_DeviceGuard -Namespace root/Microsoft/Windows/DeviceGuard '
  + '-Property SecurityServicesRunning -OperationTimeoutSec 10).SecurityServicesRunning } catch {}; '
  + "try { $ci = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\CI\\Config'; "
  + '$f.blocklist = if (Test-Path $ci) { (Get-ItemProperty $ci).VulnerableDriverBlocklistEnable } } catch {}; '
  + 'try { $must = (New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired; if ($must -is [bool]) { '
  + "$f.restart = $must -or (Test-Path ($windows + '\\CurrentVersion\\Component Based Servicing\\RebootPending')) } } catch {}; "
  + "try { $nt = Get-ItemProperty ($windows + ' NT\\CurrentVersion'); $f.build = [int]$nt.CurrentBuildNumber; "
  + "foreach ($file in [IO.Directory]::GetFiles($env:SystemRoot + '\\servicing\\Packages', '*~~*.' + $nt.UBR + '.*.mum')) { "
  + "if ([IO.File]::ReadAllText($file) -match 'creationTimeStamp=.(\\d{4}-\\d\\d-\\d\\d)' -and $Matches[1] -gt $f.fixes) { "
  + '$f.fixes = $Matches[1] } } } catch {}; '
  + 'ConvertTo-Json $f -Compress';

// How many updates wait. New virus lists, whole new versions of Windows and optional updates don't count.
const UPDATES_SCRIPT = "$ErrorActionPreference = 'Stop'; $session = New-Object -ComObject Microsoft.Update.Session; "
  + "$session.ClientApplicationID = 'FastCompute'; "
  + "$found = $session.CreateUpdateSearcher().Search('IsInstalled=0 and Type=''Software'''); if ($found.ResultCode -ne 2) { exit 1 }; "
  + "$other = 'e0789628-ce08-4437-be74-2495b842f43b', '3689bdc8-b205-4af4-8d4a-a63924c5e9d5'; $count = 0; "
  + 'foreach ($one in $found.Updates) { $kinds = @($one.Categories | Where-Object { $other -contains $_.CategoryID }); '
  + 'if (-not $one.BrowseOnly -and $kinds.Count -eq 0) { $count++ } }; $count';

const safety = (problem, text = TODO[problem]) => ({ ok: !problem, problem, text: text || null });

/** Null when it is no day, or one that is still to come (then a clock is wrong). */
function daysSince(day) {
  const days = (Date.now() - Date.parse(/^\d{4}-\d\d-\d\d$/.test(day) ? day : '')) / DAY_MS;
  return days > -2 ? days : null;
}

/** What is wrong, as far as anyone can say without Windows Update. Null when nothing is. */
function firstProblem({ running, blocklist, restart, build, fixes }, gpus) {
  const fixed = daysSince(fixes);
  if (restart === true) return safety('restart');
  if ((build > 0 && build < SAFE_BUILD) || fixed > FIX_DAYS) return safety('updates');
  // 2 is Memory integrity. While it runs, Windows also uses its block list, whatever that one's own switch says (Microsoft's
  // "recommended driver block rules").
  const walls = Array.isArray(running);
  if (walls && !running.includes(2)) return safety(blocklist === 0 ? 'blocklist' : 'memory');
  const old = gpus.find((g) => daysSince(g.driverDate) > DRIVER_DAYS); // (Windows lends every card it lists)
  if (old) return safety('driver', `Update the driver of ${oneLine(old.name, 80)} ${THEN}`);
  const known = walls && (blocklist === null || Number.isInteger(blocklist)) && restart === false && build > 0 && fixed !== null
    && gpus.length > 0 && gpus.every((g) => daysSince(g.driverDate) !== null);
  return known ? null : safety('unknown');
}

const pipeName = (sid) => `FastCompute.Gpu.${sid}`;

/** True when Windows and a graphics card on this PC can give Ubuntu PCs real graphics. */
function usable({ ok, build, gpus, lxss } = {}) {
  return ok === true && build >= MIN_BUILD && Array.isArray(gpus) && gpus.some((g) => g && g.name && (g.linuxLibs > 0 || lxss > 0));
}

function create({
  run = runProgram,
  home = path.dirname(process.execPath),
  readyMs = 20000,
  checkMs = 35000, // (the renter's app waits 60 s for an answer)
  notes = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'FastCompute GPU', 'last-setup.txt'),
} = {}) {
  const asar = path.join(home, 'resources', 'app.asar');
  const installed = () => fs.existsSync(asar);
  const busy = new Map();
  const powershell = (script, timeout) => run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout);
  let sid;
  let lastSafety = null; // { at, said }
  let lastSearch = null; // { at, count: how many updates wait, or null when Windows Update didn't say }
  let searching = null;

  function userSid() {
    sid ??= run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], ASK_MS).then(({ out, why }) => {
      const found = /"([^"]*)"\s*$/.exec(out)?.[1] || '';
      if (!SID_RE.test(found)) throw new Error(`Windows didn't tell FastCompute who you are. ${oneLine(why || out, 200)}`.trim());
      return found;
    }).catch((e) => { sid = undefined; throw e; });
    return sid;
  }

  function helperExe() {
    const exe = installed()
      ? path.join(home, ...HELPER_REL.split('/'))
      : path.join(process.env.LOCALAPPDATA || '', 'FastCompute', 'test', 'gpu-helper', 'fc-gpu-vm.exe');
    return fs.existsSync(exe) ? exe : null;
  }

  async function ask(...args) {
    const exe = helperExe();
    if (!exe) return { ok: false, error: 'helper-file', detail: 'fc-gpu-vm.exe is missing.' };
    const { code, out, why } = await run(exe, args, ASK_MS);
    try {
      const answer = JSON.parse(out);
      if (answer.ok === false || (answer.ok === true && code === 0)) return answer;
    } catch { /* not an answer of our helper */ }
    return { ok: false, error: 'helper-answer', detail: oneLine(why || out || `It stopped with code ${code}.`, 300) };
  }

  const probe = async () => ({ gpus: [], ...await ask('probe') });

  async function askStatus() {
    const answer = await ask('service', 'status', '--sid', await userSid());
    if (!answer.ok) return null;
    const there = answer.installed === true;
    const version = Number(answer.version) || 0;
    return { installed: there, running: there && answer.running === true, version, current: there && version === HELPER_VERSION };
  }

  const status = async () => (await askStatus().catch(() => null)) || { ...NOTHING };

  /** True only when it is sure that virtualization is switched off in this PC's BIOS. It changes nothing and needs no Yes. */
  async function virtualizationOff() {
    const { code, out } = await powershell(BIOS_SCRIPT, ASK_MS);
    return code === 0 && out.trim() === 'off';
  }

  /** How many updates wait, or null when Windows Update doesn't say. Undefined: it needs longer. The next call gets its answer then. */
  async function waitingUpdates() {
    const age = lastSearch ? Math.abs(Date.now() - lastSearch.at) : Infinity;
    const clean = lastSearch?.count === 0;
    if (age > (clean ? SEARCH_KEEP_MS : RETRY_MS)) {
      searching ??= powershell(UPDATES_SCRIPT, SEARCH_MS).then(({ code, out }) => {
        lastSearch = { at: Date.now(), count: code === 0 && /^\d+$/.test(out.trim()) ? Number(out) : null };
        searching = null;
      });
      if (clean && age < SEARCH_END_MS) return 0;
      await Promise.race([searching, sleep(checkMs)]);
      if (searching) return undefined;
    }
    return lastSearch.count;
  }

  async function checkSafety() {
    const [{ out }, { gpus }] = await Promise.all([powershell(FACTS_SCRIPT, ASK_MS), probe()]);
    const problem = firstProblem(JSON.parse(out), gpus);
    if (problem) return problem;
    const count = await waitingUpdates();
    if (count === 0) return safety(null);
    return count > 0 ? safety('updates') : safety('unknown', count === undefined ? SEARCH_SLOW : SEARCH_FAILED);
  }

  /**
   * Is this PC safe enough to lend its graphics card to strangers? Windows and the card's driver must be up to date, and
   * Windows' own walls must stand. What can't be read counts as a no. It never throws, changes nothing and needs no Yes.
   * @returns {Promise<{ ok: boolean, problem: null|'updates'|'restart'|'memory'|'blocklist'|'driver'|'unknown', text: string|null }>}
   *   text: what the host can do about it
   */
  async function strangerSafety() {
    const { at, said } = lastSafety || {};
    if (said && Math.abs(Date.now() - at) < (said.ok ? KEEP_MS : RETRY_MS)) return said;
    return once('safety', async () => {
      lastSafety = { said: await checkSafety().catch(() => safety('unknown')), at: Date.now() };
      return lastSafety.said;
    });
  }

  /** The hash that the app's own tamper lock lists for the helper, or null while developing (there is no lock then). */
  function shippedHash() {
    if (!installed()) return null;
    const { files } = JSON.parse(fs.readFileSync(path.join(asar, 'manifest.json'), 'utf8'));
    const key = Object.keys(files).find((k) => k.toLowerCase() === HELPER_REL.toLowerCase());
    const sum = key && files[key][1];
    if (!/^[0-9a-f]{64}$/i.test(sum || '')) throw new Error('The helper is not in the list of files.');
    return sum;
  }

  const failed = (detail, more) => ({ ok: false, reason: 'failed', detail, ...more });

  function lastNote() {
    try { return oneLine(fs.readFileSync(notes, 'utf8').replace(/^.*?\binstall: /s, ''), 200); } catch { return ''; }
  }

  async function elevated(action) {
    let exe, sum, who;
    try {
      who = await userSid();
      exe = helperExe();
      if (!exe) return failed('A file of FastCompute is missing. Install FastCompute again, then try again.');
      const listed = shippedHash();
      sum = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
      if (listed && listed.toLowerCase() !== sum) return failed(CHANGED_TEXT);
    } catch (e) { return failed(e.message); }
    const script = askScript(adminScript(exe, sum, `service ${action} --sid ${who}`));
    const { code, why } = await run(POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], SETUP_MS);
    if (code === 0) return { ok: true, restart: false };
    if (code === RESTART) return { ok: true, restart: true };
    if (code === SAID_NO) return { ok: false, reason: 'cancelled', detail: 'You pressed No, so nothing was changed.' };
    if (code === CHANGED) return failed(CHANGED_TEXT);
    // Windows' virtualization is on now; only the graphics part is missing.
    if (action === 'install' && code === ONLY_VIRTUALIZATION) return failed(lastNote() || 'Windows could not set it up.', { virtualization: true });
    return failed(oneLine(why, 200) || 'Windows could not finish this. Restart your PC and try again.');
  }

  /** Two clicks at once share one question from Windows. */
  function once(action, work) {
    if (!busy.has(action)) busy.set(action, work().finally(() => busy.delete(action)));
    return busy.get(action);
  }

  const install = () => once('install', async () => {
    const done = await elevated('install');
    if (!done.ok || done.restart) return done;
    for (const end = Date.now() + readyMs; ;) {
      const now = await status();
      if (now.running && now.current) return done;
      if (Date.now() >= end) return failed('The graphics helper did not start. Restart your PC and try again.', { virtualization: true });
      await sleep(300);
    }
  });

  const remove = () => once('remove', async () => {
    const now = await askStatus().catch(() => null);
    return now && !now.installed ? { ok: true, restart: false } : elevated('remove');
  });

  return { userSid, pipeName, helperExe, probe, status, virtualizationOff, strangerSafety, install, remove };
}

module.exports = { HELPER_VERSION, BIOS_OFF, usable, adminScript, create, ...create() };
