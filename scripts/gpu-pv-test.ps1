# Private build: seal this file beside gpu-pv-smoke.ps1, gpu-pv-bridge.dll and
# gpu-pv-candidate.json ({candidateId,probeSha256,rootSha256,gnomeRootSha256?}). No path from app IPC.
# powershell.exe -NoLogo -NoProfile -NonInteractive -File <this file> -CandidateId <uuid> -ProbeSha256 <sha> -RootSha256 <sha> -InputSha256 <sealed package digest> -AppDesktop
# Fixed CHECK, CONFIRM, DISKS, KEY and BOOT steps precede FCPV6\n. The launcher consumes
# the engine's length headers and renewals; the elevated worker sees only the key and TLS.
# Dual builds append desktop, cores, RAM, storage and the local rental ID to the
# cleanup receipt. The rental ID is for Windows only, not part of the guest selection.
[CmdletBinding(PositionalBinding=$false)]
param(
    [guid]$RunId,
    [ValidatePattern('\A[a-f0-9]{64}\z')][string]$ProbeSha256,
    [ValidatePattern('\A[a-f0-9]{64}\z')][string]$RootSha256,
    [switch]$GameRender,
    [switch]$RenterView,
    [switch]$AppDesktop,
    [ValidatePattern('(?-i)\A(gnome|xfce|server)\z')][string]$Desktop,
    [ValidateRange(2,64)][int]$Cores,
    [ValidateRange(4,256)][int]$RamGb,
    [ValidateRange(4,64)][int]$StorageGb,
    [ValidatePattern('(?-i)\A[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z')][string]$RentalId,
    [ValidatePattern('(?-i)\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z')][string]$CandidateId,
    [ValidatePattern('(?-i)\A[a-f0-9]{64}\z')][string]$InputSha256,
    [ValidateRange(1,2147483647)][int]$ViewerParent
)
$ErrorActionPreference = 'Stop'
$launcher = !$PSBoundParameters.ContainsKey('RunId')
$screen = $RenterView -or $AppDesktop
$approvedRoot = $RootSha256
if ($Desktop -or $Cores -or $RamGb -or $StorageGb -or $RentalId) {
    if (!$AppDesktop -or !$Desktop -or !$Cores -or !$RamGb -or !$StorageGb -or !$RentalId) {
        throw 'Choose the private desktop, CPU, memory, storage and rental ID together.'
    }
    $approvedRoot += ":${Desktop}:${Cores}:${RamGb}:$StorageGb"
}
$cleanupRoot = if ($Desktop) { "${approvedRoot}:$RentalId" } else { $approvedRoot }
if ($AppDesktop) {
    if (!$CandidateId -or [guid]$CandidateId -eq [guid]::Empty -or $GameRender -or $RenterView -or
        $ProbeSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or $RootSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
        !$InputSha256) {
        throw 'Expected one private desktop candidate and two lowercase SHA-256 hashes, without lab options.'
    }
    # Use the Windows modules, not a user-installed module, in the two fresh processes.
    $env:PSModulePath = "$PSHOME\Modules"
} elseif ($CandidateId -or $InputSha256) { throw 'Only -AppDesktop accepts a candidate.' }
if ($GameRender -and !$RootSha256) { throw '-GameRender needs both the probe and root hashes.' }
if ($RenterView -and ($GameRender -or !$RootSha256)) { throw '-RenterView needs both hashes and cannot use guest-scripted input.' }
if ([bool]$ViewerParent -ne [bool]($screen -and !$launcher)) {
    throw 'Unexpected GPU-PV viewer parent.'
}
if ($RootSha256 -and (!$ProbeSha256 -or $RootSha256 -eq $ProbeSha256)) {
    throw 'Use -RootSha256 only with a distinct -ProbeSha256 for the Ubuntu workload.'
}
$lab = Join-Path $PSScriptRoot 'gpu-pv-smoke.ps1'
if ($launcher) { $RunId = [guid]::NewGuid() }
if ($screen -and (![Environment]::Is64BitProcess -or $RunId -eq [guid]::Empty)) { throw 'Expected a 64-bit viewer trial.' }
if (!$screen) { $report = Join-Path ([IO.Path]::GetTempPath()) "FastCompute-PV-$RunId.log" }
if ($RenterView) { Add-Type -Path (Join-Path $PSScriptRoot 'gpu-pv-bridge.cs') }

function Lock-DesktopInputs($Handles) {
    # The app checks these against its sealed manifest before starting the launcher.
    # Hold read-only handles across UAC; re-hash in the worker before loading any DLL.
    $dll = Join-Path $PSScriptRoot 'gpu-pv-bridge.dll'
    $metadata = Join-Path $PSScriptRoot 'gpu-pv-candidate.json'
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hashes = foreach ($path in $PSCommandPath, $lab, $dll, $metadata) {
            $item = Get-Item -LiteralPath $path
            if ($item.PSIsContainer -or $item.LinkType -or $item.FullName -ne $path -or
                ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected GPU-PV package file.' }
            for ($dir = $item.Directory; $dir; $dir = $dir.Parent) {
                if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked GPU-PV package directory.' }
            }
            $file = [IO.File]::Open($path, 'Open', 'Read', 'Read')
            $Handles.Add($file)
            if ($file.Length -gt 1MB -or !$file.Length) { throw 'Unexpected GPU-PV package file size.' }
            [BitConverter]::ToString($sha.ComputeHash($file))
        }
        $bytes = [Text.Encoding]::ASCII.GetBytes(($hashes -join ''))
        $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
    if ($digest -cne $InputSha256) { throw 'GPU-PV package changed during approval.' }
    $json = [IO.File]::ReadAllText($metadata)
    $entry = '"(?:candidateId|probeSha256|rootSha256|gnomeRootSha256)"\s*:\s*"[a-f0-9-]{36,64}"'
    $extra = if ($Desktop) { 3 } else { 2 }
    if ($json -cnotmatch ("\A\s*\{\s*$entry(?:\s*,\s*$entry){$extra}\s*\}\s*\z")) { throw 'Invalid desktop candidate metadata.' }
    $approved = ConvertFrom-Json -InputObject $json
    $selected = if ($Desktop -ceq 'gnome') { $approved.gnomeRootSha256 } else { $approved.rootSha256 }
    if (@($approved.PSObject.Properties).Count -ne ($extra + 1) -or $approved.candidateId -cne $CandidateId -or
        $approved.probeSha256 -cne $ProbeSha256 -or $selected -cne $RootSha256 -or
        $approved.rootSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or $approved.rootSha256 -ceq $ProbeSha256 -or
        ($Desktop -and ($approved.gnomeRootSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
            $approved.gnomeRootSha256 -in $ProbeSha256,$approved.rootSha256))) {
        throw 'This build does not approve the requested desktop images.'
    }
    Add-Type -LiteralPath $dll
    $digest
}

function Get-DesktopErrorSuffix([string]$ErrorId) {
    # A plain throw can put the entire message in FullyQualifiedErrorId.
    $value = ($ErrorId -creplace '[^A-Za-z0-9.,_-]+', '-').Trim('-')
    if ($value) { return ':' + $value.Substring(0, [Math]::Min(120, $value.Length)) }
    ''
}

function Get-DesktopFailureReport([string]$Message, [string]$Stage, [string]$ErrorId) {
    $guest = 'no-arc|probe-failed|mount-failed|guest-failed|arc-failed|display-failed|glx-failed|xfce-failed|gnome-failed|terminal-failed|link-failed|' +
        'guest-exit-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])|guest-signal-(?:[1-9]|[1-5][0-9]|6[0-4])|' +
        'runtime-setup-failed|machine-id-failed|storage-check-failed|storage-format-failed|storage-mount-failed|' +
        'device-access-failed|workspace-failed|config-failed|devpts-failed|broker-failed|isolation-failed|vsock-failed|auth-failed|' +
        'gnome-setup-failed|pipewire-failed|gnome-shell-failed|gnome-capture-failed|gnome-app-failed|gnome-viewer-failed|gnome-input-failed'
    $windows = 'host-check-failed|gpu-check-failed|image-check-failed|space-check-failed|' +
        'probe-prepare-failed|root-prepare-failed|storage-create-failed|viewer-prepare-failed|' +
        'vm-setup-failed|gpu-attach-failed|viewer-service-failed|vm-start-failed|vm-check-failed|host-link-failed|connect-timeout|' +
        'report-missing|report-invalid|key-clear-failed|disconnect-failed|cleanup-failed'
    if ($Stage -cmatch "\A(?:$guest)\z") { return "FCPV6-FAILED:$Stage" }
    if ($Stage -cnotmatch "\A(?:$windows)\z") {
        if ($Message -cmatch "\AGPU-PV desktop failed: ($guest)\.\z") { return "FCPV6-FAILED:$($Matches[1])" }
        $Stage = if ($Message -ceq 'GPU-PV guest socket did not become ready.') { 'connect-timeout' } else { 'report-invalid' }
    }
    "FCPV6-FAILED:$Stage$(Get-DesktopErrorSuffix $ErrorId)"
}

function Write-DesktopFailureReport($Log, [string]$Message, [hashtable]$Diagnostic, [string]$ExpectedReceipt) {
    $Log.WriteLine((Get-DesktopFailureReport $Message $Diagnostic.Stage $Diagnostic.FailureErrorId))
    if ($Diagnostic.Health) { $Log.WriteLine([string]$Diagnostic.Health) }
    if ($Diagnostic.HeldStep) {
        $Log.WriteLine("FCPV6-HELD:$($Diagnostic.HeldStep)$(Get-DesktopErrorSuffix $Diagnostic.HeldErrorId)")
    }
    elseif ($Diagnostic.Stage -and $Diagnostic.Receipt -ceq $ExpectedReceipt) { $Log.WriteLine($ExpectedReceipt) }
    else { $Log.WriteLine('FCPV6-HELD:verify-failed') }
}

function Invoke-PvTest {
if ($launcher) {
    if (![IO.File]::Exists($lab)) { throw 'Missing gpu-pv-smoke.ps1 next to the launcher.' }
    $arguments = '-NoLogo -NoProfile -File "{0}" -RunId {1}' -f $PSCommandPath, $RunId
    if ($ProbeSha256) {
        $arguments += " -ProbeSha256 $ProbeSha256"
        if ($RootSha256) {
            $arguments += " -RootSha256 $RootSha256"
            if ($screen) {
                if (![Console]::IsInputRedirected -or ![Console]::IsOutputRedirected) { throw 'Use the Node GPU-PV viewer launcher.' }
                $arguments += " -ViewerParent $PID"
                if ($AppDesktop) {
                    $arguments += " -AppDesktop -CandidateId $CandidateId -InputSha256 $inputDigest"
                    if ($Desktop) { $arguments += " -Desktop $Desktop -Cores $Cores -RamGb $RamGb -StorageGb $StorageGb -RentalId $RentalId" }
                } else { $arguments += ' -RenterView' }
            } else {
                Write-Host 'Windows will ask for permission. The second prompt is for an offline Arc GPU-PV compute and graphics test using two disposable disk copies.'
            }
            if ($GameRender) {
                $arguments += ' -GameRender'
                Write-Host 'Includes scripted Circuit Run and a planet render. Saves a 640x400 picture of the guest test in local Temp.'
            }
        } else {
            Write-Host 'Windows will ask for permission. Confirm the temporary offline Linux test in the second prompt.'
        }
    }
    $broker = $null
    $process = $null
    try {
        if ($screen) {
            $broker = [FastCompute.PvLab.Launcher]::new($RunId)
            $process = Start-Process -FilePath "$PSHOME\powershell.exe" -WorkingDirectory $PSHOME `
                -Verb RunAs -WindowStyle Normal -ArgumentList $arguments -PassThru
            if ($AppDesktop) { $code = $broker.RelayDesktop($process, $ProbeSha256, $cleanupRoot) }
            else { $code = $broker.Relay($process) }
            exit $code
        }
        $process = Start-Process -FilePath "$PSHOME\powershell.exe" -WorkingDirectory $PSHOME `
            -Verb RunAs -ArgumentList $arguments -PassThru -Wait
    } catch {
        # Once a child exists only its own final report can attest to cancellation.
        if ($process) { throw }
        $reason = $_.Exception.GetBaseException()
        # Windows PowerShell may keep only the localized Win32 message in an InvalidOperationException.
        $code = if ($reason -is [ComponentModel.Win32Exception]) { $reason.NativeErrorCode } else { $reason.HResult }
        if ($code -notin 1223,0x800704C7 -and !($reason -is [InvalidOperationException] -and
            $reason.Message.Contains([ComponentModel.Win32Exception]::new(1223).Message))) { throw }
        [Console]::Error.WriteLine('Windows permission cancelled. No test ran.')
        exit 1223
    } finally { if ($broker) { $broker.Dispose() } }
    if (![IO.File]::Exists($report)) {
        throw "No test report received (PowerShell exit $($process.ExitCode)). Assignment and cleanup are unverified."
    }
    try { [IO.File]::ReadAllText($report) } finally { [IO.File]::Delete($report) }
    if ($null -eq $process.ExitCode) { throw 'Windows did not return a test exit code.' }
    exit $process.ExitCode
}

# The viewer uses a second process-bound pipe for the receipt, never guest bytes or a file in Temp.
$viewer = $null
if ($screen) {
    if ($Desktop) { $viewer = [FastCompute.PvLab.Guest]::new($RunId, $ViewerParent, $true, $approvedRoot) }
    elseif ($AppDesktop) { $viewer = [FastCompute.PvLab.Guest]::new($RunId, $ViewerParent, $true) }
    else { $viewer = [FastCompute.PvLab.Guest]::new($RunId, $ViewerParent) }
    $log = [IO.StreamWriter]::new($viewer.Report)
    $log.AutoFlush = $true
} else {
    $file = [IO.File]::Open($report, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $log = [IO.StreamWriter]::new($file)
}
$diagnostic = @{}
$expectedReceipt = "FCPV6-CLEAN:${ProbeSha256}:$cleanupRoot"
try {
    if ($ProbeSha256) {
        # The candidate redirects its LOCALAPPDATA environment variable, not the Windows known folder.
        $folder = if ($AppDesktop) { "FastCompute-GpuPv\$CandidateId" } else { 'Temp' }
        $image = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "$folder\FastCompute-PV-$ProbeSha256.vhdx"
        $options = @{ Boot = $true; ChannelProbe = $true; UbuntuVhdx = $image; ImageSha256 = $ProbeSha256 }
        if ($RootSha256) { $options.RootSha256 = $RootSha256 }
        if ($GameRender) { $options.GameRender = $true }
        if ($AppDesktop) {
            $options.CandidateId = $CandidateId
            $options.Diagnostic = $diagnostic
        }
        if ($Desktop) { $options += @{ Desktop = $Desktop; Cores = $Cores; RamGb = $RamGb; StorageGb = $StorageGb; RentalId = $RentalId } }
        if ($viewer) {
            $options.Viewer = $viewer
            # Keep nested commands from prompting separately from the one VM approval.
            $ConfirmPreference = 'High'
        }
    } else {
        $options = @{ TestAssignment = $true }
    }
    if ($AppDesktop) {
        $result = @(& $lab @options)
        if ($result.Count -ne 1 -or $result[0] -cne $expectedReceipt) {
            throw 'The desktop did not confirm shutdown and cleanup.'
        }
        $log.WriteLine([string]$result[0])
    } else {
        & $lab @options 3>&1 6>&1 |
            Out-String -Stream | ForEach-Object {
                Write-Host $_
                $log.WriteLine($_)
            }
    }
} catch {
    if ($_.Exception -is [OperationCanceledException] -and $_.Exception.Message -ceq 'Test cancelled. No VM was created.') {
        $log.WriteLine('Test cancelled. No VM was created.')
        exit 1223
    }
    if ($AppDesktop) {
        Write-DesktopFailureReport $log $_.Exception.GetBaseException().Message $diagnostic $expectedReceipt
        exit 1
    }
    $log.WriteLine("Test failed: $($_.Exception.Message)")
    throw
} finally {
    try { $log.Dispose() } finally { if ($viewer) { $viewer.Dispose() } }
}
}

$handles = [Collections.Generic.List[IDisposable]]::new()
try {
    if ($AppDesktop) {
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -eq $launcher) {
            throw 'Start the private desktop as a normal user, then approve its Windows elevation request.'
        }
        $inputDigest = Lock-DesktopInputs $handles
    }
    Invoke-PvTest
} finally { foreach ($handle in $handles) { $handle.Dispose() } }
