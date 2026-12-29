'use strict';
// Builds FastCompute-Setup-V<version>.exe for Windows 10 and 11 (64-bit) with Inno Setup 6.
// The installer holds everything a new PC needs: the app with its own Electron runtime and npm packages, Tor,
// QEMU (x86_64 only), the graphics helper for Ubuntu PCs and the mini-PC base image. It installs per user (no admin
// prompt) into %LOCALAPPDATA%\Programs\FastCompute; sign-in, settings and mini-PC disks stay in %LOCALAPPDATA%\FastCompute.
//
//   node scripts\dev.mjs node scripts\build-installer.js [--out <folder>]
//   node scripts\dev.mjs node scripts\build-installer.js --iss-only    only write FastCompute.iss (quick check)
//   ... --candidate   private local-hub build with its own staging, installer identity and app data
//   ... [--candidate] --gpu-pv <uuid> <probe-sha256> <xfce-sha256> [gnome-sha256]   local FCPV6 desktop
//   ... --version 0.0.1.5 --out <folder>   build as another version (update tests only; package.json is not changed)
//
// Staging happens in %LOCALAPPDATA%\FastCompute\installer (outside OneDrive). The Google sign-in client file named
// in %LOCALAPPDATA%\FastCompute\config.json goes into the build (never into git).
// Updates: setup copies the new program code over the old one and only then removes the old files the new version does
// not have (fc-files.txt), so a setup stopped half way never leaves FastCompute without its code. It keeps
// {app}\images, because existing mini-PC disks point at those base images. The app's updater runs setup with
// /VERYSILENT ... /UPDATE=1, and setup then opens FastCompute again.
// Icons: assets\logos (fastcompute.ico, wizard-*.bmp) when they exist. Code signing: scripts\sign-windows.js when a
// certificate is set up (see RELEASING.md).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID, randomInt } = require('node:crypto');
const childProcess = require('node:child_process');
const signing = require('./sign-windows.js');
const { hotfixableFiles, isBuildJunk } = require('./make-hotfix.js');
const qemuDeps = require('./qemu-deps.js');
const tamperLock = require('./tamper-lock.js');
const guardCheck = require('../app/guard/check.js');
const { UPDATE_PUBLIC_KEY_PEM } = require('../engine/update-key.js');
const { adminScript } = require('../engine/vm/gpu-service.js');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const MODULES = path.join(LOCAL, 'dev', 'node_modules');
const argv = process.argv.slice(2);
const outArg = argv.indexOf('--out');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const identity = buildIdentity(argv);
const { candidate } = identity;
const desktop = guardCheck.gpuPvBuild(identity);
if (candidate && (outArg >= 0 || argv.includes('--version'))) {
  throw new Error('--candidate uses the current version and its own output folder; omit --out and --version');
}
const label = candidate ? `FastCompute Candidate ${candidate.id.slice(0, 8)}` : 'FastCompute';
const uninstallMutex = `FastCompute-Uninstall-${randomUUID()}`;
const WORK = candidate ? path.join(LOCAL, 'release-candidates', `V${pkg.version}-${candidate.id.slice(0, 8)}`) : path.join(LOCAL, 'installer');
const STAGE = path.join(WORK, 'stage');
const APP = path.join(STAGE, 'app');
const RES_APP = path.join(APP, 'resources', 'app');
const OUT = path.resolve(outArg >= 0 && argv[outArg + 1] ? argv[outArg + 1] : path.join(WORK, 'output'));
const ISS_ONLY = argv.includes('--iss-only');
const ISS = path.join(WORK, 'FastCompute.iss');
const LOCK_SRC = path.join(WORK, 'tamper-lock');
const LOGOS = path.join(ROOT, 'assets', 'logos');
const versionArg = argv.indexOf('--version');
if (versionArg >= 0) {
  const v = argv[versionArg + 1];
  if (!/^\d{1,5}(\.\d{1,5}){1,3}$/.test(v || '')) throw new Error('--version needs a version like 0.0.1.5');
  if (outArg < 0) throw new Error('--version also needs --out <folder> (keeps test builds away from the real output)');
  pkg.version = v;
}
const setupName = `FastCompute-${candidate ? 'Candidate' : 'Setup'}-V${pkg.version}`;
const IMAGE = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'engine', 'vm', 'base-image.js'), 'utf8'))[1];
const ISCC = [
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Inno Setup 6', 'ISCC.exe'),
  path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
].find((p) => fs.existsSync(p));

const step = (m) => console.log(`\n== ${m}`);
const mb = (b) => `${Math.round(b / 1048576)} MB`;
const keepSource = (s) => !isBuildJunk(path.basename(s));
// Setup removes old program files only when fc-files.txt lists at least this many new ones (a real build has thousands)
// and names SURE_FILE (every build has it; written the same way as the list: lower case, backslashes).
const MIN_KEEP = 100;
const SURE_FILE = 'resources\\app\\package.json';
const STALE_DIRS = ['resources', 'locales', 'vendor'];

function buildIdentity(args) {
  const options = args[0] === '--iss-only' ? args.slice(1) : args;
  const privateBuild = options.includes('--candidate');
  const withDesktop = options.some(a => a.startsWith('--gpu-pv'));
  if (!privateBuild && !withDesktop) return {};
  const values = options[0] === '--candidate' ? options.slice(1) : options;
  const id = withDesktop ? values[1] : randomUUID();
  if (id?.startsWith('26491d7a-')) throw new Error('FCPV6 candidate 26491d7a is held for cleanup evidence.');
  const build = privateBuild ? { id, port: randomInt(20000, 49000) } : { id };
  if (!withDesktop) return { candidate: build };
  if (![4, 5].includes(values.length) || values[0] !== '--gpu-pv'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
    || id === '7b6c3e5a-2f1d-4b8e-9c3a-fa57c0a0e001') {
    throw new Error('Use [--candidate] --gpu-pv with the UUIDv4 and hashes from the FCPV6 desktop builder.');
  }
  const images = { probeSha256: values[2], rootSha256: values[3] };
  if (values.length === 5) images.gnomeRootSha256 = values[4];
  build.gpuPv = require('./gpu-pv-worker').desktopImages(images);
  // Only a private candidate redirects the profile and replaces the user's hub.
  return privateBuild ? { candidate: build } : { gpuPvRelease: build };
}

function candidateDirectory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()) {
    throw new Error(`Unsafe candidate folder: ${dir}`);
  }
  return true;
}

function checkCandidateIdle() {
  const data = path.join(process.env.LOCALAPPDATA, 'FastCompute-Candidates', candidate.id, 'FastCompute');
  const install = path.join(process.env.LOCALAPPDATA, 'Programs', label);
  if (candidateDirectory(data) && fs.lstatSync(path.join(data, 'gpu-pv-pending'), { throwIfNoEntry: false })) {
    throw new Error(`${label} has a gpu-pv-pending cleanup hold. Preserve the marker and rental evidence.`);
  }
  if (candidateDirectory(install)) {
    const file = path.join(install, 'resources', 'app', 'scripts', 'gpu-pv-candidate.json');
    if (JSON.parse(fs.readFileSync(file, 'utf8')).candidateId !== candidate.id) {
      throw new Error(`${label} belongs to a different installed candidate.`);
    }
  }
  // Windows denies write access to a mapped EXE, including a tray app or
  // helper. Open without creating, writing, truncating or stopping anything.
  for (const dir of [install, APP]) {
    const exe = path.join(dir, 'FastCompute.exe');
    try {
      fs.closeSync(fs.openSync(exe, 'r+'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Quit ${label} before updating. Cannot replace ${exe}: ${err.message}`);
    }
  }
}

function prepareCandidate() {
  fs.mkdirSync(path.dirname(WORK), { recursive: true });
  if (!candidate.gpuPv) {
    fs.mkdirSync(WORK);
    return;
  }
  // The folder name has only eight characters of the UUID. Keep the full
  // owner and hub port outside stage so a failed build can also be retried.
  const owner = path.join(WORK, 'gpu-pv-workspace.json');
  const existing = candidateDirectory(WORK);
  const hasOwner = existing && fs.existsSync(owner);
  if (existing) {
    for (const dir of [STAGE, LOCK_SRC, OUT]) candidateDirectory(dir);
    const old = hasOwner
      ? JSON.parse(fs.readFileSync(owner, 'utf8'))
      : JSON.parse(fs.readFileSync(path.join(LOCK_SRC, 'manifest.json'), 'utf8')).candidate;
    if (old?.id !== candidate.id || !Number.isInteger(old.port) || old.port < 20000 || old.port >= 49000
      || (!hasOwner && !old.gpuPv)) {
      throw new Error(`Not the workspace for GPU-PV candidate ${candidate.id}.`);
    }
    candidate.port = old.port;
  } else {
    fs.mkdirSync(WORK);
  }
  if (!hasOwner) {
    fs.writeFileSync(owner, JSON.stringify({ id: candidate.id, port: candidate.port }), { flag: 'wx' });
  }
}

async function checkDesktopImages({ id, gpuPv }) {
  const { hashFile } = require('../engine/vm/base-image');
  const dir = path.join(process.env.LOCALAPPDATA, 'FastCompute-GpuPv', id);
  for (const digest of Object.values(gpuPv)) {
    const file = path.join(dir, `FastCompute-PV-${digest}.vhdx`);
    const info = fs.lstatSync(file);
    const maxGb = digest === gpuPv.gnomeRootSha256 ? 31 : 17;
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > maxGb * 2 ** 30
      || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase() || await hashFile(file, 'sha256') !== digest) {
      throw new Error(`Expected the matching local FCPV6 template: ${file}`);
    }
  }
}

function stageDesktop(resApp, { id, gpuPv }) {
  const dest = path.join(resApp, 'scripts');
  fs.mkdirSync(dest);
  // The images and the lab's automated viewer never go into an installer.
  for (const name of ['gpu-pv-app.js', 'gpu-pv-worker.js', 'gpu-pv-pair.js', 'gpu-pv-session.js',
    'gpu-pv-test.ps1', 'gpu-pv-smoke.ps1']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(dest, name), fs.constants.COPYFILE_EXCL);
  }
  compileCs('gpu-pv-bridge.cs', path.join(dest, 'gpu-pv-bridge.dll'), ['/target:library']);
  fs.writeFileSync(path.join(dest, 'gpu-pv-candidate.json'), JSON.stringify({ candidateId: id, ...gpuPv }), { flag: 'wx' });
}

/** Compiles a C# file of this folder with the compiler that every Windows has. */
function compileCs(name, out, options) {
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const compiled = childProcess.spawnSync(csc, ['/nologo', '/warnaserror', ...options, `/out:${out}`, path.join(__dirname, name)],
    { windowsHide: true, stdio: 'inherit', timeout: 60000 });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) throw new Error(`${name} could not be compiled (${compiled.status}).`);
}

/** Adds the Windows helper that gives Ubuntu PCs the real graphics card, and checks the files that go with it. */
function stageGpuHelper(resApp) {
  const vm = path.join(resApp, 'engine', 'vm');
  const guest = path.join(vm, 'guest-ubuntu-gpu');
  const missing = ['hcs-pc.js', 'gpu-service.js', 'gpu-image.js', 'guest-ubuntu-gpu'].filter((name) => !fs.existsSync(path.join(vm, name)));
  if (missing.length) throw new Error(`The graphics of Ubuntu PCs need these files in engine\\vm: ${missing.join(', ')}`);
  // These files run inside Linux, which can't read Windows line ends.
  const windowsLines = guardCheck.listFiles(guest, () => false).filter((rel) => !rel.endsWith('.xz') && fs.readFileSync(path.join(guest, rel)).includes('\r\n'));
  if (windowsLines.length) throw new Error(`Files for Linux with Windows line ends: ${windowsLines.join(', ')}`);
  const exe = path.join(resApp, 'bin', 'fc-gpu-vm.exe');
  compileCs('gpu-vm-helper.cs', exe, ['/target:exe', '/platform:x64', '/optimize+',
    '/r:System.Web.Extensions.dll', '/r:System.ServiceProcess.dll', '/r:System.Core.dll']);
  return exe;
}

/** Adds the second lock of rented PCs (engine/vm/jail.js). */
function stageJail(resApp) {
  const exe = path.join(resApp, 'bin', 'fc-jail.exe');
  compileCs('fc-jail.cs', exe, ['/target:winexe', '/platform:x64', '/optimize+']);
  return exe;
}

function buildManifest(appDir, mode) {
  // Setup copies images and downloads even though the tamper lock skips them.
  const files = guardCheck.hashTree(appDir, rel => {
    if (/\.vhdx$/i.test(rel)) throw new Error(`Cannot package a local VHDX: ${rel}`);
    return guardCheck.isSkipped(rel);
  });
  const manifest = { version: pkg.version, built: new Date().toISOString(), key: UPDATE_PUBLIC_KEY_PEM, uninstallMutex, files, ...mode };
  const approved = guardCheck.gpuPvBuild(manifest);
  if (approved) {
    const guard = guardCheck.createGuard({ installDir: appDir, manifest, dataDir: WORK });
    require('./gpu-pv-worker').desktopPackage(path.join(guard.appDir, 'scripts'), {
      candidate: approved, verify: (file, bytes) => guard.verify(file, bytes).ok,
    });
  }
  return manifest;
}

// fc-files.txt: every program file under resources, locales and vendor (lower case, as setup compares them), so setup
// can remove the old files the new version does not have after copying.
function writeFileList(appDir, programDirs = []) {
  const list = [];
  const walk = (rel) => {
    programDirs.push(rel);
    for (const e of fs.readdirSync(path.join(appDir, rel), { withFileTypes: true })) {
      const r = `${rel}\\${e.name}`;
      if (e.isDirectory()) walk(r);
      else list.push(r.toLowerCase());
    }
  };
  for (const d of STALE_DIRS) if (fs.existsSync(path.join(appDir, d))) walk(d);
  if (list.length < MIN_KEEP) throw new Error(`only ${list.length} program files to list in fc-files.txt`);
  if (!list.includes(SURE_FILE)) throw new Error(`fc-files.txt would not list ${SURE_FILE}`);
  fs.writeFileSync(path.join(appDir, 'fc-files.txt'), `${list.sort().join('\r\n')}\r\n`, 'utf8');
  return list.length;
}

function copyDir(src, dest, keep = () => true) {
  fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true, filter: (s) => !/\.vhdx$/i.test(s) && keep(s) });
}

function sizeOf(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? sizeOf(p) : fs.statSync(p).size;
  }
  return n;
}

// npm packages the app needs at run time: package.json "dependencies" and everything they depend on.
function runtimePackages() {
  const seen = new Set();
  const queue = Object.keys(pkg.dependencies || {});
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const file = path.join(MODULES, name, 'package.json');
    if (!fs.existsSync(file)) continue; // an optional package that is not installed on Windows
    seen.add(name);
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    queue.push(...Object.keys({ ...p.dependencies, ...p.optionalDependencies }));
  }
  return [...seen].sort();
}

// Windows file details need a version with exactly 4 numbers: 0.0.1.4 stays, 1.2 becomes 1.2.0.0.
function fileVersion(v) {
  const parts = String(v).split('.').slice(0, 4).map((x) => parseInt(x, 10) || 0);
  while (parts.length < 4) parts.push(0);
  return parts.join('.');
}

// The FastCompute icon and setup pictures, when assets\logos has them (lists hold the normal and high-DPI pictures).
function branding(dir = LOGOS) {
  const found = (name) => (fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null);
  return {
    ico: found('fastcompute.ico'),
    large: ['wizard-large.bmp', 'wizard-large-2x.bmp'].map(found).filter(Boolean),
    small: ['wizard-small.bmp', 'wizard-small-2x.bmp'].map(found).filter(Boolean),
  };
}

// The ISCC /S sign tool ("fcsign") when a code-signing certificate is set up, else null. Inno Setup runs it for Setup
// and the uninstaller: $q is a quote (paths can have spaces) and $f the quoted name of the file to sign.
function signTool() {
  const s = signing.status();
  if (s.error) throw new Error(`code signing is set up but broken: ${s.error}`);
  if (!s.configured) return null;
  if (s.testCertificate) console.log('WARNING: signing with a self-signed TEST certificate, so never release this build');
  return `fcsign=$q${process.execPath}$q $q${path.join(__dirname, 'sign-windows.js')}$q $f`;
}

// The app may have been opened or left a cleanup hold since this setup was built.
function candidateUpdateCheck(candidateRoot) {
  const staged = `{localappdata}\\FastCompute\\release-candidates\\${path.basename(WORK)}\\stage\\app\\FastCompute.exe`;
  return `function CandidateBusy(const Exe: String): Boolean;
var
  Stream: TFileStream;
begin
  Result := False;
  if not FileExists(Exe) then Exit;
  try
    Stream := TFileStream.Create(Exe, $12); // fmOpenReadWrite or fmShareExclusive, no create or truncate
    Stream.Free;
  except
    Result := True;
  end;
end;

function CandidateUpdateProblem: String;
var
  Exe, Pending: String;
  Metadata: AnsiString;
begin
  Result := '';
  Exe := ExpandConstant('{app}\\FastCompute.exe');
  Pending := ExpandConstant('${candidateRoot}\\FastCompute\\gpu-pv-pending');
  if FileExists(Pending) or DirExists(Pending) then
    Result := 'GPU-PV cleanup is pending. Preserve the marker and rental evidence.'
  else if CandidateBusy(Exe) or CandidateBusy(ExpandConstant('${staged}')) then
    Result := 'Quit ${label} before updating.'
  else if FileExists(Exe) then
  begin
    if not LoadStringFromFile(ExpandConstant('{app}\\resources\\app\\scripts\\gpu-pv-candidate.json'), Metadata) or
       (Pos('{"candidateId":"${candidate.id}",', String(Metadata)) <> 1) then
      Result := 'This folder does not belong to this GPU-PV candidate.';
  end;
end;

`;
}

// `helperSum` is the SHA-256 of the graphics helper in this build. Without a build there is none, and zeros match no file.
function innoScript(brand, sign, programDirs = [], helperSum = '0'.repeat(64)) {
  const v = pkg.version;
  const removal = adminScript('<EXE>', helperSum, 'service remove --sid <SID>').replaceAll("'", "''");
  const icon = brand.ico ? '; IconFilename: "{app}\\FastCompute.ico"' : '';
  const destination = `{localappdata}\\Programs\\${label}`;
  const candidateRoot = candidate && `{localappdata}\\FastCompute-Candidates\\${candidate.id}`;
  return `; Generated by scripts/build-installer.js: FastCompute for Windows 10 and 11 (64-bit).
[Setup]
AppId={{${candidate ? candidate.id : '7B6C3E5A-2F1D-4B8E-9C3A-FA57C0A0E001'}}
AppName=${label}
AppVersion=${v}
AppVerName=${label} ${v}
AppPublisher=FastCompute
VersionInfoVersion=${fileVersion(v)}
VersionInfoTextVersion=${v}
VersionInfoProductVersion=${fileVersion(v)}
VersionInfoProductTextVersion=${v}
VersionInfoCompany=FastCompute
VersionInfoDescription=${label} Setup
VersionInfoProductName=${label}
DefaultDirName=${destination}
${candidate ? 'UsePreviousAppDir=no\n' : ''}DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
OutputDir=${OUT}
OutputBaseFilename=${setupName}
Compression=lzma2/fast
SolidCompression=yes
LZMAUseSeparateProcess=yes
LZMANumBlockThreads=8
WizardStyle=modern
UninstallDisplayIcon={app}\\${brand.ico ? 'FastCompute.ico' : 'FastCompute.exe'}
UninstallDisplayName=${label}
; Do not replay an older release's recursive [UninstallDelete] for the images folder.
UninstallLogMode=overwrite
CloseApplications=${candidate ? 'no' : 'yes'}
RestartApplications=no
SetupLogging=yes
${brand.ico ? `SetupIconFile=${brand.ico}\n` : ''}${brand.large.length ? `WizardImageFile=${brand.large.join(',')}\n` : ''}${brand.small.length ? `WizardSmallImageFile=${brand.small.join(',')}\n` : ''}${sign ? 'SignTool=fcsign\nSignedUninstaller=yes\n' : ''}; The Terms and Privacy Notice: setup only goes on after "I accept the agreement" (the app asks again at sign-in).
LicenseFile=${path.join(WORK, 'terms-for-setup.txt')}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
ConfirmUninstall=Uninstall %1 and delete its local data?%n%nThis removes saved sign-ins, keys, settings, Ubuntu downloads, rental disks, backups and files hosted here. Save what you need, stop rentals and quit FastCompute first.%n%nIt does not close your online account or cancel rentals.

${candidate ? '' : `[Tasks]
Name: "desktopicon"; Description: "Put FastCompute on my Desktop"
`}
; An update replaces the uninstall log. Re-register only shipped directories, even if they already exist.
[Dirs]
Name: "{app}"; Flags: uninsalwaysuninstall
${programDirs.map((rel) => `Name: "{app}\\${rel.replaceAll('{', '{{')}"; Flags: uninsalwaysuninstall`).join('\n')}

; Old program code is NOT deleted before copying (a setup stopped half way would leave FastCompute broken, Problem_85):
; the new files are copied over the old ones, then [Code] removes the old files the new version does not have
; (fc-files.txt lists the new ones). Never {app}\\images (mini-PC disks use it).
; Base images are only added, never replaced: existing mini-PC disks are built on the exact bytes already there.
[Files]
Source: "${APP}\\*"; Excludes: "\\images\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "${APP}\\images\\*"; DestDir: "{app}\\images"; Flags: onlyifdoesntexist recursesubdirs createallsubdirs uninsneveruninstall
${brand.ico ? `Source: "${brand.ico}"; DestDir: "{app}"; DestName: "FastCompute.ico"; Flags: ignoreversion\n` : ''}
[Icons]
Name: "{autoprograms}\\${label}"; Filename: "{app}\\FastCompute.exe"${icon}
${candidate ? '' : `Name: "{autodesktop}\\FastCompute"; Filename: "{app}\\FastCompute.exe"${icon}; Tasks: desktopicon

[Run]
Filename: "{app}\\FastCompute.exe"; Description: "Open FastCompute now"; Flags: nowait postinstall skipifsilent
Filename: "{app}\\FastCompute.exe"; Flags: nowait; Check: IsUpdate
`}

[UninstallDelete]
Type: dirifempty; Name: "{app}\\images"
${candidate ? `Type: dirifempty; Name: "${candidateRoot}\\Microsoft\\Windows\\Caches"
Type: dirifempty; Name: "${candidateRoot}\\Microsoft\\Windows"
Type: dirifempty; Name: "${candidateRoot}\\Microsoft"
Type: dirifempty; Name: "${candidateRoot}"
` : ''}

[Code]
${candidate ? '' : `// Windows' own PowerShell checks the helper and runs a copy of it that only administrators can change (engine/vm/gpu-service.js).
function HelperRemoval(const Exe, Sid: String): String;
var
  I: Integer;
  Quotes, Quote, Path: String;
begin
  // PowerShell ends a text at each of these quotes, so they are doubled.
  Quotes := #39#$2018#$2019#$201A#$201B;
  Path := Exe;
  for I := 1 to Length(Quotes) do
  begin
    Quote := Copy(Quotes, I, 1);
    StringChangeEx(Path, Quote, Quote + Quote, True);
  end;
  Result := '${removal}';
  StringChangeEx(Result, '<EXE>', Path, True);
  StringChangeEx(Result, '<SID>', Sid, True);
  Result := '-NoProfile -NonInteractive -Command "' + Result + '"';
end;

// The graphics helper is a Windows service outside the person's own folders, so Windows asks for one Yes to remove it.
// Pressing No never stops the uninstall.
procedure RemoveGpuHelper;
var
  Names: TArrayOfString;
  Sid, Home: String;
  I, Code: Integer;
begin
  if not RegGetSubkeyNames(HKLM, 'SYSTEM\\CurrentControlSet\\Services', Names) then Exit;
  for I := 0 to GetArrayLength(Names) - 1 do
  begin
    if CompareText(Copy(Names[I], 1, 15), 'FastComputeGpu-') <> 0 then Continue;
    Sid := Copy(Names[I], 16, 200);
    // Every person on this PC has a helper of their own: only this person's one goes.
    if not RegQueryStringValue(HKLM, 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\' + Sid, 'ProfileImagePath', Home) then Continue;
    if CompareText(Home, GetEnv('USERPROFILE')) <> 0 then Continue;
    if UninstallSilent then
      Log('The graphics helper stays: a silent uninstall never asks Windows for a Yes')
    else
    begin
      SuppressibleMsgBox('Windows asks about "Windows PowerShell" next: that is FastCompute removing its graphics helper. Press Yes.', mbInformation, MB_OK, IDOK);
      if not ShellExec('runas', ExpandConstant('{sys}\\WindowsPowerShell\\v1.0\\powershell.exe'), HelperRemoval(ExpandConstant('{app}\\resources\\app\\bin\\fc-gpu-vm.exe'), Sid), '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
        SuppressibleMsgBox('The graphics helper is still on this PC, because Windows did not remove it. It does nothing without FastCompute. To remove it, install FastCompute, uninstall it again and press Yes.', mbInformation, MB_OK, IDOK);
    end;
  end;
end;

`}// usUninstall runs after confirmation, never on install, update or rollback.
procedure CurUninstallStepChanged(CurStep: TUninstallStep);
var
  Code: Integer;
  Exe, Command: String;
begin
  if CurStep <> usUninstall then Exit;
  Exe := ExpandConstant('{app}\\FastCompute.exe');
  CreateMutex('${uninstallMutex}');
  if not Exec(Exe, '--fc-uninstall', '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Code := 1;
  Log(Format('FastCompute data cleanup returned %d', [Code]));
  if Code = 2 then
  begin
    SuppressibleMsgBox('FastCompute is still running. Stop sharing, quit FastCompute from the tray, then uninstall again.', mbError, MB_OK, IDOK);
    Abort;
  end;
  if Code <> 0 then
    SuppressibleMsgBox('Some local data could not be verified or removed. Check your FastCompute OS and Shared files locations and the FastCompute data folder after uninstall.', mbInformation, MB_OK, IDOK);
${candidate ? '' : `  RemoveGpuHelper;
  if RegQueryStringValue(HKCU, 'Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'FastCompute', Command) and
     (Pos('"' + Lowercase(Exe) + '" ', Lowercase(Command)) = 1) then
    RegDeleteValue(HKCU, 'Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'FastCompute');
`}end;

${candidate?.gpuPv ? candidateUpdateCheck(candidateRoot) : ''}${candidate ? `// Even a /DIR override must not turn a private setup into an update of the regular app.
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if CompareText(ExpandConstant('{app}'), ExpandConstant('${destination}')) <> 0 then
    Result := 'Install this candidate only in its own folder.';
${candidate.gpuPv ? "  if Result = '' then Result := CandidateUpdateProblem;\n" : ''}end;` : `// /UPDATE=1: the app's updater ran this setup silently after FastCompute closed, so open FastCompute again.
function IsUpdate: Boolean;
begin
  Result := ExpandConstant('{param:UPDATE|0}') = '1';
end;`}

var
  Keep: TStringList;

// Removes the files under {app}\\<Rel> that the new version does not have (and folders left empty).
procedure RemoveStale(const Rel: String);
var
  F: TFindRec;
  Sub, Full: String;
begin
  if FindFirst(ExpandConstant('{app}\\') + Rel + '\\*', F) then
  begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') and ((F.Attributes and $400) = 0) then
        begin
          Sub := Rel + '\\' + F.Name;
          Full := ExpandConstant('{app}\\') + Sub;
          if (F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
          begin
            if CompareText(Sub, 'vendor\\downloads') <> 0 then
            begin
              RemoveStale(Sub);
              RemoveDir(Full);
            end;
          end
          else if Keep.IndexOf(Lowercase(Sub)) < 0 then
            DeleteFile(Full);
        end;
      until not FindNext(F);
    finally
      FindClose(F);
    end;
  end;
end;

// After every new file is in: the old program code that is not part of this version goes.
procedure CurStepChanged(CurStep: TSetupStep);
var
  List: String;
begin
  if CurStep <> ssPostInstall then Exit;
  List := ExpandConstant('{app}\\fc-files.txt');
  if not FileExists(List) then Exit;
  Keep := TStringList.Create;
  try
    Keep.LoadFromFile(List);
    Keep.Sorted := True;
    // A list that is too short, or does not name a file every build has (its format would be wrong), can't be right:
    // then nothing is removed (an old file left over is harmless; removing new ones would break FastCompute).
    if (Keep.Count >= ${MIN_KEEP}) and (Keep.IndexOf('${SURE_FILE}') >= 0) then
    begin
      RemoveStale('resources');
      RemoveStale('locales');
      RemoveStale('vendor');
    end;
  finally
    Keep.Free;
  end;
end;
`;
}

// Writes FastCompute.iss and the Terms file it shows.
function writeIss(brand, sign, programDirs, helperSum) {
  fs.mkdirSync(WORK, { recursive: true });
  // Inno Setup reads a .txt license as UTF-8 only with a byte order mark (the dashes in the Terms need it).
  const terms = fs.readFileSync(path.join(ROOT, 'legal', 'terms.txt'), 'utf8').replace(/^\uFEFF/, '');
  fs.writeFileSync(path.join(WORK, 'terms-for-setup.txt'), `\uFEFF${terms}`, 'utf8');
  fs.writeFileSync(ISS, innoScript(brand, sign, programDirs, helperSum), 'utf8');
}

async function main() {
  if (desktop) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('GPU-PV needs x64 Windows.');
    if (candidate) checkCandidateIdle();
    step('checking local FCPV6 image hashes');
    await checkDesktopImages(desktop);
    if (candidate) checkCandidateIdle(); // hashing several GB can take a while
  }
  if (candidate) {
    prepareCandidate();
    console.log(`${label}: local test hub only, no Google client or signing credentials`);
  }
  const brand = branding();
  if (!brand.ico) console.log(`note: ${path.join(LOGOS, 'fastcompute.ico')} not found, so setup and the shortcuts use the default icons`);
  if (!brand.large.length || !brand.small.length) console.log(`note: wizard pictures missing in ${LOGOS}, so setup uses the default pictures`);
  const sign = candidate ? null : signTool();
  if (!sign && !candidate) console.log('not code-signed: no certificate set up (see RELEASING.md)');
  if (ISS_ONLY) {
    writeIss(brand, sign);
    console.log(`wrote ${ISS} (nothing staged or compiled)`);
    if (sign) console.log(`ISCC sign tool: /S${sign}`);
    return;
  }
  if (!ISCC) throw new Error('Inno Setup 6 is not installed (ISCC.exe not found). Get it from https://jrsoftware.org/isdl.php');
  const electronDist = path.join(MODULES, 'electron', 'dist');
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) throw new Error('Electron is missing: run node scripts\\dev.mjs install');

  step(`staging in ${STAGE}`);
  if (!candidate || desktop) fs.rmSync(STAGE, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(STAGE, { recursive: true });

  step('Electron runtime');
  copyDir(electronDist, APP, (s) => !/default_app\.asar$/i.test(s));
  fs.renameSync(path.join(APP, 'electron.exe'), path.join(APP, 'FastCompute.exe'));

  step('app code');
  // (app/guard is the tamper lock: it goes into resources\app.asar, not into the loose files, see "tamper lock" below)
  const GUARD_SRC = path.join(ROOT, 'app', 'guard');
  const notGuard = (s) => !(path.resolve(s).toLowerCase() + path.sep).startsWith(GUARD_SRC.toLowerCase() + path.sep);
  for (const dir of ['app', 'engine', 'bin', 'hub-local', 'legal', 'support']) copyDir(path.join(ROOT, dir), path.join(RES_APP, dir), (s) => keepSource(s) && notGuard(s));
  if (desktop) {
    step('Ubuntu GPU-PV worker');
    stageDesktop(RES_APP, desktop);
  }
  step('graphics helper for Ubuntu PCs');
  const gpuHelper = stageGpuHelper(RES_APP);
  if (sign) signing.signFile(gpuHelper); // before the tamper lock, which lists the finished file
  const helperSum = createHash('sha256').update(fs.readFileSync(gpuHelper)).digest('hex');
  step('second lock of rented PCs');
  const jail = stageJail(RES_APP);
  if (sign) signing.signFile(jail);
  fs.mkdirSync(path.join(RES_APP, 'supabase'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'supabase', 'setup.sql'), path.join(RES_APP, 'supabase', 'setup.sql'));
  const { devDependencies, scripts, allowScripts, ...runtimePkg } = pkg;
  void devDependencies; void scripts; void allowScripts;
  fs.writeFileSync(path.join(RES_APP, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`);
  // What a hotfix of this version starts from (scripts/make-hotfix.js --changed): every file a hotfix may change.
  fs.mkdirSync(OUT, { recursive: true });
  const shipped = { version: pkg.version, built: new Date().toISOString(), files: hotfixableFiles(RES_APP) };
  fs.writeFileSync(path.join(OUT, `shipped-files-V${pkg.version}.json`), `${JSON.stringify(shipped, null, 2)}\n`);
  console.log(`  ${Object.keys(shipped.files).length} hotfixable files listed in shipped-files-V${pkg.version}.json`);

  step('npm packages');
  const pkgs = runtimePackages();
  for (const name of pkgs) copyDir(path.join(MODULES, name), path.join(RES_APP, 'node_modules', name));
  console.log(`  ${pkgs.length}: ${pkgs.join(', ')}`);

  step('Tor and QEMU (x86_64 only)');
  const vendor = path.join(LOCAL, 'vendor');
  const otherTargets = /[\\/]qemu[\\/]qemu-system-(?!x86_64w?\.exe$)[^\\/]+$/i;
  const uefiFirmware = /[\\/]qemu[\\/]share[\\/]edk2-[^\\/]+$/i; // mini-PCs boot with SeaBIOS, not UEFI
  for (const dir of ['qemu', 'tor']) {
    if (!fs.existsSync(path.join(vendor, dir))) throw new Error(`${path.join(vendor, dir)} is missing`);
  }
  if (!candidate) {
    const addedDlls = qemuDeps.ensureOpenSsl3(path.join(vendor, 'qemu'));
    if (addedDlls.length) console.log(`  added to vendor\\qemu: ${addedDlls.join(', ')}`);
  }
  for (const dir of ['qemu', 'tor']) {
    copyDir(path.join(vendor, dir), path.join(APP, 'vendor', dir), (s) => !otherTargets.test(s) && !uefiFirmware.test(s) && keepSource(s));
  }
  // Every DLL must be in the build: a PC without developer tools has nothing else in PATH (Problem_78).
  for (const dir of [path.join(APP, 'vendor', 'qemu'), path.join(APP, 'vendor', 'tor', 'tor')]) {
    const missing = qemuDeps.missingDlls(dir);
    if (missing.length) throw new Error(`${dir} is missing ${missing.map((m) => `${m.dll} (needed by ${m.neededBy.join(', ')})`).join('; ')}`);
  }
  const qemuStart = qemuDeps.cleanPathCheck(path.join(APP, 'vendor', 'qemu'));
  if (!qemuStart.ok) throw new Error(`QEMU does not start on a PC without developer tools (exit ${qemuStart.code})`);
  console.log('  checked: all DLLs are there and QEMU starts with a clean PATH');

  step(`mini-PC base image ${IMAGE}`);
  fs.mkdirSync(path.join(APP, 'images'), { recursive: true });
  for (const ext of ['.qcow2', '.json']) {
    const src = path.join(LOCAL, 'images', `${IMAGE}${ext}`);
    if (!fs.existsSync(src)) throw new Error(`${src} is missing: share a mini-PC once (that builds it) or run scripts\\build-base-image.js`);
    copyDir(src, path.join(APP, 'images', `${IMAGE}${ext}`));
  }

  if (!candidate) {
    step('Google sign-in client');
    let clientFile = null;
    try {
      clientFile = JSON.parse(fs.readFileSync(path.join(LOCAL, 'config.json'), 'utf8')).googleClientFile;
    } catch {
      // no config.json
    }
    if (clientFile && fs.existsSync(clientFile)) fs.copyFileSync(clientFile, path.join(APP, 'google-client.json'));
    else console.log('  WARNING: no googleClientFile in config.json, so "Continue with Google" will not work in this build');
  }

  // Every file is in place now (only FastCompute.exe, app.asar and fc-files.txt still change, and those are not listed).
  step('tamper lock (resources\\app.asar and FastCompute.exe)');
  const appExe = path.join(APP, 'FastCompute.exe');
  const manifest = buildManifest(APP, identity);
  if (!candidate || desktop) fs.rmSync(LOCK_SRC, { recursive: true, force: true });
  fs.mkdirSync(LOCK_SRC, { recursive: true });
  for (const f of ['guard.js', 'check.js', 'child.js']) fs.copyFileSync(path.join(GUARD_SRC, f), path.join(LOCK_SRC, f));
  const { name, productName, description } = pkg;
  fs.writeFileSync(path.join(LOCK_SRC, 'package.json'), `${JSON.stringify({ name, productName, version: pkg.version, description, main: 'guard.js' }, null, 2)}\n`);
  fs.writeFileSync(path.join(LOCK_SRC, 'manifest.json'), JSON.stringify(manifest));
  const locked = await tamperLock.lockApp({ exe: appExe, srcDir: LOCK_SRC, asarFile: path.join(APP, 'resources', 'app.asar') });
  console.log(`  ${Object.keys(manifest.files).length} files listed; app.asar header ${locked.hash.slice(0, 16)}...; fuses ${locked.fuses.before} -> ${locked.fuses.after}`);
  // The lock checks itself on this build: every listed file, no extra files, and FastCompute.exe starts app.asar.
  const selfTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-self-test-'));
  const resultFile = path.join(selfTestDir, 'result.json');
  const env = { ...process.env, LOCALAPPDATA: selfTestDir };
  for (const k of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[k];
  const t = childProcess.spawnSync(appExe, [`--fc-self-test=${resultFile}`], { env, timeout: 10 * 60_000, windowsHide: true });
  let result = null;
  try {
    result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  } catch {
    // checked below
  }
  fs.rmSync(selfTestDir, { recursive: true, force: true });
  if (t.status !== 0 || !result || !result.ok) {
    throw new Error(`the tamper lock self-test failed (exit ${t.status}): ${result ? guardCheck.describe(result.problems).slice(0, 2000) : 'no result'}`);
  }
  console.log(`  self-test: FastCompute.exe started app.asar and all ${result.files} files are as shipped (${(result.ms / 1000).toFixed(1)} s)`);

  step('code signing');
  if (sign) {
    signing.signFile(path.join(APP, 'FastCompute.exe'));
    console.log('  signed FastCompute.exe (Inno Setup signs Setup and the uninstaller)');
  } else console.log(candidate ? '  private candidate: not code-signed' : '  not code-signed: no certificate set up (see RELEASING.md)');

  step('list of program files (setup removes old ones that are not in it)');
  const programDirs = [];
  console.log(`  ${writeFileList(APP, programDirs)} files in fc-files.txt`);

  step(`compressing ${mb(sizeOf(STAGE))} with Inno Setup (a few minutes)`);
  fs.mkdirSync(OUT, { recursive: true });
  writeIss(brand, sign, programDirs, helperSum);
  const r = childProcess.spawnSync(ISCC, ['/Qp', ...(sign ? [`/S${sign}`] : []), ISS], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`Inno Setup failed (${r.status})`);
  const exe = path.join(OUT, `${setupName}.exe`);
  console.log(`\nDONE: ${exe} (${mb(fs.statSync(exe).size)})`);
  if (desktop) console.log(`${candidate ? 'Candidate' : 'GPU-PV'} ${desktop.id} setup SHA-256: ${await require('../engine/vm/base-image').hashFile(exe, 'sha256')}`);
}

module.exports = { branding, innoScript, writeFileList, MIN_KEEP, buildIdentity, stageDesktop, stageGpuHelper, stageJail, buildManifest };

if (require.main === module) {
  main().catch((e) => {
    console.error(`\nFAILED: ${e.message}`);
    process.exit(1);
  });
}
