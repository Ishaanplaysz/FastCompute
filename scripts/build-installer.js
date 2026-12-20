'use strict';
// Builds FastCompute-Setup-V<version>.exe for Windows 10 and 11 (64-bit) with Inno Setup 6.
// The installer holds everything a new PC needs: the app with its own Electron runtime and npm packages, Tor,
// QEMU (x86_64 only) and the mini-PC base image. It installs per user (no admin prompt) into
// %LOCALAPPDATA%\Programs\FastCompute; sign-in, settings and mini-PC disks stay in %LOCALAPPDATA%\FastCompute.
//
//   node scripts\dev.mjs node scripts\build-installer.js [--out <folder>]
//   node scripts\dev.mjs node scripts\build-installer.js --iss-only    only write FastCompute.iss (quick check)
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
const { spawnSync } = require('node:child_process');
const signing = require('./sign-windows.js');
const qemuDeps = require('./qemu-deps.js');
const tamperLock = require('./tamper-lock.js');
const guardCheck = require('../app/guard/check.js');
const { UPDATE_PUBLIC_KEY_PEM } = require('../engine/update-key.js');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const MODULES = path.join(LOCAL, 'dev', 'node_modules');
const WORK = path.join(LOCAL, 'installer');
const STAGE = path.join(WORK, 'stage');
const APP = path.join(STAGE, 'app');
const RES_APP = path.join(APP, 'resources', 'app');
const argv = process.argv.slice(2);
const outArg = argv.indexOf('--out');
const OUT = path.resolve(outArg >= 0 && argv[outArg + 1] ? argv[outArg + 1] : path.join(WORK, 'output'));
const ISS_ONLY = argv.includes('--iss-only');
const ISS = path.join(WORK, 'FastCompute.iss');
const LOGOS = path.join(ROOT, 'assets', 'logos');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const versionArg = argv.indexOf('--version');
if (versionArg >= 0) {
  const v = argv[versionArg + 1];
  if (!/^\d{1,5}(\.\d{1,5}){1,3}$/.test(v || '')) throw new Error('--version needs a version like 0.0.1.5');
  if (outArg < 0) throw new Error('--version also needs --out <folder> (keeps test builds away from the real output)');
  pkg.version = v;
}
const IMAGE = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'engine', 'vm', 'base-image.js'), 'utf8'))[1];
const ISCC = [
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Inno Setup 6', 'ISCC.exe'),
  path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 6', 'ISCC.exe'),
].find((p) => fs.existsSync(p));

const step = (m) => console.log(`\n== ${m}`);
const mb = (b) => `${Math.round(b / 1048576)} MB`;
const JUNK = /([\\/](\.git|node_modules|__pycache__)|\.log)$/i;
// Setup removes old program files only when fc-files.txt lists at least this many new ones (a real build has thousands)
// and names SURE_FILE (every build has it; written the same way as the list: lower case, backslashes).
const MIN_KEEP = 100;
const SURE_FILE = 'resources\\app\\package.json';
const STALE_DIRS = ['resources', 'locales', 'vendor'];

// fc-files.txt: every program file under resources, locales and vendor (lower case, as setup compares them), so setup
// can remove the old files the new version does not have after copying.
function writeFileList(appDir) {
  const list = [];
  const walk = (rel) => {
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
  fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true, filter: (s) => keep(s) });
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

function innoScript(brand, sign) {
  const v = pkg.version;
  const icon = brand.ico ? '; IconFilename: "{app}\\FastCompute.ico"' : '';
  return `; Generated by scripts/build-installer.js: FastCompute for Windows 10 and 11 (64-bit).
[Setup]
AppId={{7B6C3E5A-2F1D-4B8E-9C3A-FA57C0A0E001}
AppName=FastCompute
AppVersion=${v}
AppVerName=FastCompute ${v}
AppPublisher=FastCompute
VersionInfoVersion=${fileVersion(v)}
VersionInfoTextVersion=${v}
VersionInfoProductVersion=${fileVersion(v)}
VersionInfoProductTextVersion=${v}
VersionInfoCompany=FastCompute
VersionInfoDescription=FastCompute Setup
VersionInfoProductName=FastCompute
DefaultDirName={localappdata}\\Programs\\FastCompute
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
OutputDir=${OUT}
OutputBaseFilename=FastCompute-Setup-V${v}
Compression=lzma2/fast
SolidCompression=yes
LZMAUseSeparateProcess=yes
LZMANumBlockThreads=1
WizardStyle=modern
UninstallDisplayIcon={app}\\${brand.ico ? 'FastCompute.ico' : 'FastCompute.exe'}
UninstallDisplayName=FastCompute
CloseApplications=yes
RestartApplications=no
SetupLogging=yes
${brand.ico ? `SetupIconFile=${brand.ico}\n` : ''}${brand.large.length ? `WizardImageFile=${brand.large.join(',')}\n` : ''}${brand.small.length ? `WizardSmallImageFile=${brand.small.join(',')}\n` : ''}${sign ? 'SignTool=fcsign\nSignedUninstaller=yes\n' : ''}; The Terms and Privacy Notice: setup only goes on after "I accept the agreement" (the app asks again at sign-in).
LicenseFile=${path.join(WORK, 'terms-for-setup.txt')}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Put FastCompute on my Desktop"

; Old program code is NOT deleted before copying (a setup stopped half way would leave FastCompute broken, Problem_85):
; the new files are copied over the old ones, then [Code] removes the old files the new version does not have
; (fc-files.txt lists the new ones). Never {app}\\images (mini-PC disks use it).
; Base images are only added, never replaced: existing mini-PC disks are built on the exact bytes already there.
[Files]
Source: "${APP}\\*"; Excludes: "\\images\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "${APP}\\images\\*"; DestDir: "{app}\\images"; Flags: onlyifdoesntexist recursesubdirs createallsubdirs
${brand.ico ? `Source: "${brand.ico}"; DestDir: "{app}"; DestName: "FastCompute.ico"; Flags: ignoreversion\n` : ''}
[Icons]
Name: "{autoprograms}\\FastCompute"; Filename: "{app}\\FastCompute.exe"${icon}
Name: "{autodesktop}\\FastCompute"; Filename: "{app}\\FastCompute.exe"${icon}; Tasks: desktopicon

[Run]
Filename: "{app}\\FastCompute.exe"; Description: "Open FastCompute now"; Flags: nowait postinstall skipifsilent
Filename: "{app}\\FastCompute.exe"; Flags: nowait; Check: IsUpdate

[UninstallDelete]
Type: filesandordirs; Name: "{app}\\images"

[Code]
// /UPDATE=1: the app's updater ran this setup silently after FastCompute closed, so open FastCompute again.
function IsUpdate: Boolean;
begin
  Result := ExpandConstant('{param:UPDATE|0}') = '1';
end;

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
        if (F.Name <> '.') and (F.Name <> '..') then
        begin
          Sub := Rel + '\\' + F.Name;
          Full := ExpandConstant('{app}\\') + Sub;
          if (F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
          begin
            RemoveStale(Sub);
            RemoveDir(Full);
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
function writeIss(brand, sign) {
  fs.mkdirSync(WORK, { recursive: true });
  // Inno Setup reads a .txt license as UTF-8 only with a byte order mark (the dashes in the Terms need it).
  const terms = fs.readFileSync(path.join(ROOT, 'legal', 'terms.txt'), 'utf8').replace(/^\uFEFF/, '');
  fs.writeFileSync(path.join(WORK, 'terms-for-setup.txt'), `\uFEFF${terms}`, 'utf8');
  fs.writeFileSync(ISS, innoScript(brand, sign), 'utf8');
}

async function main() {
  const brand = branding();
  if (!brand.ico) console.log(`note: ${path.join(LOGOS, 'fastcompute.ico')} not found, so setup and the shortcuts use the default icons`);
  if (!brand.large.length || !brand.small.length) console.log(`note: wizard pictures missing in ${LOGOS}, so setup uses the default pictures`);
  const sign = signTool();
  if (!sign) console.log('not code-signed: no certificate set up (see RELEASING.md)');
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
  fs.rmSync(STAGE, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(STAGE, { recursive: true });

  step('Electron runtime');
  copyDir(electronDist, APP, (s) => !/default_app\.asar$/i.test(s));
  fs.renameSync(path.join(APP, 'electron.exe'), path.join(APP, 'FastCompute.exe'));

  step('app code');
  // (app/guard is the tamper lock: it goes into resources\app.asar, not into the loose files, see "tamper lock" below)
  const GUARD_SRC = path.join(ROOT, 'app', 'guard');
  const notGuard = (s) => !(path.resolve(s).toLowerCase() + path.sep).startsWith(GUARD_SRC.toLowerCase() + path.sep);
  for (const dir of ['app', 'engine', 'bin', 'hub-local', 'legal', 'support']) copyDir(path.join(ROOT, dir), path.join(RES_APP, dir), (s) => !JUNK.test(s) && notGuard(s));
  fs.mkdirSync(path.join(RES_APP, 'supabase'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'supabase', 'setup.sql'), path.join(RES_APP, 'supabase', 'setup.sql'));
  const { devDependencies, scripts, allowScripts, ...runtimePkg } = pkg;
  void devDependencies; void scripts; void allowScripts;
  fs.writeFileSync(path.join(RES_APP, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`);
  // What a hotfix of this version starts from (scripts/make-hotfix.js --changed): every file a hotfix may change.
  fs.mkdirSync(OUT, { recursive: true });
  const shipped = { version: pkg.version, built: new Date().toISOString(), files: require('./make-hotfix.js').hotfixableFiles(RES_APP) };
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
  const addedDlls = qemuDeps.ensureOpenSsl3(path.join(vendor, 'qemu'));
  if (addedDlls.length) console.log(`  added to vendor\\qemu: ${addedDlls.join(', ')}`);
  for (const dir of ['qemu', 'tor']) {
    copyDir(path.join(vendor, dir), path.join(APP, 'vendor', dir), (s) => !otherTargets.test(s) && !uefiFirmware.test(s) && !JUNK.test(s));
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

  step('Google sign-in client');
  let clientFile = null;
  try {
    clientFile = JSON.parse(fs.readFileSync(path.join(LOCAL, 'config.json'), 'utf8')).googleClientFile;
  } catch {
    // no config.json
  }
  if (clientFile && fs.existsSync(clientFile)) fs.copyFileSync(clientFile, path.join(APP, 'google-client.json'));
  else console.log('  WARNING: no googleClientFile in config.json, so "Continue with Google" will not work in this build');

  // Every file is in place now (only FastCompute.exe, app.asar and fc-files.txt still change, and those are not listed).
  step('tamper lock (resources\\app.asar and FastCompute.exe)');
  const appExe = path.join(APP, 'FastCompute.exe');
  const manifest = { version: pkg.version, built: new Date().toISOString(), key: UPDATE_PUBLIC_KEY_PEM, files: guardCheck.hashTree(APP) };
  const lockSrc = path.join(WORK, 'tamper-lock');
  fs.rmSync(lockSrc, { recursive: true, force: true });
  fs.mkdirSync(lockSrc, { recursive: true });
  for (const f of ['guard.js', 'check.js', 'child.js']) fs.copyFileSync(path.join(GUARD_SRC, f), path.join(lockSrc, f));
  const { name, productName, description } = pkg;
  fs.writeFileSync(path.join(lockSrc, 'package.json'), `${JSON.stringify({ name, productName, version: pkg.version, description, main: 'guard.js' }, null, 2)}\n`);
  fs.writeFileSync(path.join(lockSrc, 'manifest.json'), JSON.stringify(manifest));
  const locked = await tamperLock.lockApp({ exe: appExe, srcDir: lockSrc, asarFile: path.join(APP, 'resources', 'app.asar') });
  console.log(`  ${Object.keys(manifest.files).length} files listed; app.asar header ${locked.hash.slice(0, 16)}...; fuses ${locked.fuses.before} -> ${locked.fuses.after}`);
  // The lock checks itself on this build: every listed file, no extra files, and FastCompute.exe starts app.asar.
  const selfTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-self-test-'));
  const resultFile = path.join(selfTestDir, 'result.json');
  const env = { ...process.env, LOCALAPPDATA: selfTestDir };
  for (const k of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[k];
  const t = spawnSync(appExe, [`--fc-self-test=${resultFile}`], { env, timeout: 10 * 60_000, windowsHide: true });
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
  } else console.log('  not code-signed: no certificate set up (see RELEASING.md)');

  step('list of program files (setup removes old ones that are not in it)');
  console.log(`  ${writeFileList(APP)} files in fc-files.txt`);

  step(`compressing ${mb(sizeOf(STAGE))} with Inno Setup (a few minutes)`);
  fs.mkdirSync(OUT, { recursive: true });
  writeIss(brand, sign);
  const r = spawnSync(ISCC, ['/Qp', ...(sign ? [`/S${sign}`] : []), ISS], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`Inno Setup failed (${r.status})`);
  const exe = path.join(OUT, `FastCompute-Setup-V${pkg.version}.exe`);
  console.log(`\nDONE: ${exe} (${mb(fs.statSync(exe).size)})`);
}

module.exports = { branding, innoScript, writeFileList, MIN_KEEP };

if (require.main === module) {
  main().catch((e) => {
    console.error(`\nFAILED: ${e.message}`);
    process.exit(1);
  });
}
