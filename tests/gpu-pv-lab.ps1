# Synthetic Windows responses only. Even -Boot uses an in-memory disk and VM.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\scripts\gpu-pv-smoke.ps1') -Raw -Encoding UTF8
# A late module import can replace a mock (e.g. Write-Host imports Get-FileHash).
$PSModuleAutoLoadingPreference = 'None'
$lab = $null
function Write-Host($Message) {
    if ($lab) { $lab.Lines.Add($Message) }
    if ($lab -and $Message -like '*: VMBus=*') { $lab.Report = $Message }
    if ($lab -and $Message -like 'FCPV5-CLEAN:*') { $lab.Events.Add('clean') }
}
function Write-Warning($Message) { if ($Message -notmatch 'No encoder limit') { throw $Message } }
$instance = 'PCI\VEN_8086&DEV_7D55&SUBSYS_12345678\3&1234&0&1'
$gpu = @{ Name = '\\?\PCI#VEN_8086&DEV_7D55&SUBSYS_12345678#3&1234&0&1#{064092b3-625e-43bf-9eb5-dc845897dd59}\GPUPARAV'
          PartitionCount = [uint16]32; ValidPartitionCounts = @([uint16]32) }
foreach ($resource in 'Compute', 'VRAM', 'Encode', 'Decode') {
    $total = if ($resource -eq 'VRAM') { [uint64]'18446744073709551614' } else { [uint64]101 }
    $gpu["Total$resource"] = $gpu["Available$resource"] = $gpu["MaxPartition$resource"] = $total
    $gpu["MinPartition$resource"] = [uint64]1
}
function Get-CimInstance($ClassName, $Namespace, $Filter) {
    if ($ClassName -eq 'Win32_ComputerSystem' -and $lab.Choice) {
        return @{ NumberOfLogicalProcessors = 8; TotalPhysicalMemory = 16GB }
    }
    if ($ClassName -eq 'Win32_OperatingSystem' -and $lab.Choice) {
        $free = if ($lab.Case -eq 'lateCapacity' -and $lab.Confirmed) { 3GB } else { 12GB }
        return @{ FreePhysicalMemory = $free / 1KB }
    }
    if ($ClassName -eq 'Win32_VideoController') {
        if ($lab -and $lab.Case -eq 'displaylost' -and $lab.Ticked) { return }
        $display = @{ Status = 'OK'; ConfigManagerErrorCode = 0; PNPDeviceID = $instance
                      CurrentHorizontalResolution = 1920; CurrentVerticalResolution = 1080 }
        if ($lab -and $lab.Case -eq 'inactive' -and $lab.Ticked) { $display.CurrentVerticalResolution = $null }
        return $display
    }
    if ($ClassName -ne 'Msvm_ComputerSystem' -or $Namespace -ne 'root\virtualization\v2' -or $lab.Vm) {
        throw 'Expected a cleanup check of only the test VM'
    }
    $expected = if ($lab.Removed) { "Name = '$($lab.Removed)'" } else { '' }
    if ($lab.Desktop) {
        if ($Filter -cnotmatch "ElementName = '(FastCompute-PV-[0-9a-f]{32})'\z" -or
            ($lab.Choice -and $Matches[1] -cne $lab.FolderName) -or
            ($lab.Work -and $Matches[1] -cne [IO.Path]::GetFileName($lab.Work))) { throw 'Missing exact rental name check' }
        $lab.CheckedName = $Matches[1]
        if ($expected) { $expected += ' OR ' }
        $expected += "ElementName = '$($lab.CheckedName)'"
    }
    if (!$expected -or $Filter -cne $expected) { throw 'Wrong VM absence check' }
    $lab.CheckedRemoval = $true
    if ($lab.Case -in 'lingering','partialVM') { @{ Name = $lab.Removed } }
}
function Get-Service($Name) {
    if ($Name -eq 'vmcompute' -and $lab.Choice) {
        if ($lab.Case -eq 'computeStopped') { return @{ Status = 'Stopped' } }
    } elseif ($Name -ne 'vmms') { throw 'Unexpected service check' }
    @{ Status = 'Running' }
}
function Get-VMHostPartitionableGpu {
    if ($lab -and $lab.Case -eq 'partitionDenied') { throw 'Synthetic partition query denial' }
    if ($lab -and $lab.Case -eq 'noPartition') { return }
    [pscustomobject]$gpu
}

function Expect-Rejection($Attempt, $Reason) {
    try { $null = & $Attempt } catch {
        if ($_.Exception.Message -notmatch $Reason) { throw }
        if ($lab) { $lab.Failure = $_.Exception.Message }
        return
    }
    throw "Expected rejection: $Reason"
}

# Keep the real VHDX offsets without allocating hundreds of MiB per simulated boot.
class LabProbeStream {
    [long]$Length = 2MB
    [long]$Position
    [long]$Offset = 1MB
    [byte[]]$Payload
    [byte[]]$Pixels
    [bool]$Ambiguous
    [bool]$KeyLeft
    [int] Read([byte[]]$buffer, [int]$start, [int]$count) {
        if ($this.Position + $count -gt $this.Length) { throw 'Read past simulated VHDX' }
        [Array]::Clear($buffer, $start, $count)
        if ($this.Position -eq $this.Offset -or ($this.Ambiguous -and !$this.Position)) {
            [Array]::Copy($this.Payload, 0, $buffer, $start, $this.Payload.Length)
        } elseif ($count -eq 512 -and $this.Position -eq $this.Offset + 512) {
            if ($this.KeyLeft) { $buffer[511] = 1 }
        } elseif ($count -ne 512) {
            if (!$this.Pixels -or $this.Position -ne $this.Offset + 512 -or $count -ne 1024000) {
                throw 'Unexpected image read'
            }
            [Array]::Copy($this.Pixels, 0, $buffer, $start, $count)
        }
        $this.Position += $count
        return $count
    }
    [void] Dispose() {}
}

# Static .NET calls do not go through PowerShell command mocks. Redirect only their
# types in the boot fixture; keep the script's path checks, ShouldProcess and finally.
class LabDisk {
    static [hashtable]$State
    [string]$DriveType = 'Fixed'
    [string]$DriveFormat = 'NTFS'
    [long]$AvailableFreeSpace = 16GB
    LabDisk([string]$root) {
        if ($root -ne 'Q:\') { throw 'Wrong drive' }
        if ([LabDisk]::State.Choice) { $this.AvailableFreeSpace = 96GB }
        if ([LabDisk]::State.Case -eq 'storageSpace') { $this.AvailableFreeSpace = 60GB }
        if ([LabDisk]::State.Case -eq 'network') { $this.DriveType = 'Network' }
        if ([LabDisk]::State.Case -eq 'space') { $this.AvailableFreeSpace = 14GB }
    }
    static [string] GetFolderPath([string]$folder) {
        if ($folder -ne 'LocalApplicationData') { throw 'Expected local app data' }
        return 'Q:\fixture'
    }
    static [bool] ConfirmDesktop([string]$target, [string]$action) {
        $lab = [LabDisk]::State
        $mode = if ($lab.Choice -eq 'server') { 'Server' } else { 'Desktop' }
        if ($lab.Confirmed -or $lab.Events.Count -or !$target.Contains($lab.CandidateId) -or
            ($lab.Steps -join ' ') -cne 'CHECK CONFIRM' -or
            $action -cnotmatch "networkless.*until Stop in FastCompute or loss of the private connection.*Secure Boot.*HKLM.*Ubuntu $mode.*input.*remove.*both disk copies" -or
            ($mode -eq 'Server' -and (!$action.Contains('terminal input and output') -or $action -match 'screen|mouse')) -or
            $action -match 'GNOME|XFCE|scripted|picture|Circuit Run|Orbit') { throw 'Wrong desktop confirmation' }
        if ($lab.Choice -and (!$action.Contains("$mode, 4 cores, 8 GB RAM, 48 GB temporary storage") -or
            !$target.Contains($lab.RootHash) -or !$target.Contains($lab.FolderName) -or
            !$action.Contains('erase the new storage disk'))) { throw 'Missing selected resources' }
        $lab.Confirmed = $true
        return $lab.Case -ne 'declined'
    }
    static [IO.FileAttributes] GetAttributes([string]$path) {
        $lab = [LabDisk]::State
        if (!$lab.Files.ContainsKey($path)) { throw [IO.DirectoryNotFoundException]::new('Missing work directory') }
        if ($lab.Case -eq 'linkedConfig' -or ($lab.Case -eq 'folderRelinked' -and $lab.Retries)) {
            if ($path -eq $lab.Config) { return [IO.FileAttributes]::ReparsePoint }
            if ($path.StartsWith("$($lab.Config)\")) { throw 'Inspected a child of a linked configuration directory' }
        }
        return [IO.FileAttributes]::Directory
    }
    static [string[]] GetFileSystemEntries([string]$directory, [string]$name) {
        $lab = [LabDisk]::State
        if ($directory -cne [IO.Path]::GetDirectoryName($lab.Source) -or $name -cne $lab.CheckedName -or
            $lab.Files.ContainsKey("$directory\$name")) { throw 'Unexpected final cleanup check' }
        $lab.CheckedFolder = $true
        if ($lab.Case -eq 'existingFolder') { return @("$directory\$name") }
        return @()
    }
    static [void] Copy([string]$source, [string]$dest, [bool]$overwrite) {
        $lab = [LabDisk]::State
        if ($overwrite) { throw 'Unsafe overwrite' }
        if ($source -eq $lab.Source -and $dest -eq $lab.Copy) { $lab.Events.Add('copy') }
        elseif ($lab.Workload -and $source -eq $lab.RootSource -and $dest -eq $lab.RootCopy) {
            $lab.Events.Add('copyRoot')
            if ($lab.Case -eq 'copyFailed') { throw 'Synthetic root copy failure' }
        } else { throw 'Unsafe copy' }
        $lab.Files.Add($dest, $lab.Files[$source])
    }
    static [LabProbeStream] OpenRead([string]$path) {
        $lab = [LabDisk]::State
        if ($path -ne $lab.Copy -or !$lab.Files.ContainsKey($path) -or ($lab.Vm -and $lab.Live.State -ne 'Off')) {
            throw 'Read outside the offline disposable image'
        }
        $stream = [LabProbeStream]::new()
        if ($lab.Workload) {
            $stream.Length = 354MB
            $stream.Offset = 352MB
        }
        if ($lab.Case -eq 'oversize') { $stream.Length = 527MB }
        $nonce = 'a' * 32
        $message = "FCPV1:${nonce}:armed"
        if ($lab.Workload) { $message = "FCPV3:${nonce}:armed" }
        if (($lab.GameRender -and $lab.Case -ne 'v3Only') -or $lab.Case -eq 'noGameConsent') { $message = "FCPV4:${nonce}:armed" }
        if (($lab.Viewer -and $lab.Case -notin 'v3Only','noGameConsent') -or $lab.Case -eq 'noViewerConsent') {
            $message = "FCPV5:${nonce}:armed"
        }
        if (($lab.Desktop -and $lab.Case -ne 'oldMarker') -or $lab.Case -eq 'desktopMarker') {
            $message = "FCPV6:${nonce}:armed"
        }
        if ($lab.Case -like 'azure*' -or $lab.Case -eq 'legacyRoot') { $message = "FCPV2:${nonce}:armed" }
        if ($lab.Ticked) {
            $lab.Events.Add('receipt')
            if ($lab.Case -eq 'stale') { $nonce = 'b' * 32 }
            if ($lab.Case -ne 'unwritten') { $message = "FCPV1:${nonce}:7.0.0-30-generic:1:1:0:1:0:0" }
            if ($lab.Case -eq 'malformed') { $message += ':1' }
            if ($lab.Case -like 'azure*') {
                $message = "FCPV2:${nonce}:6.6.165.1-1.azl3:1:1:1:1:0:1:1:1:id-00008086-00007d55-000000a1"
                switch ($lab.Case) {
                    'azureActive' { $message = $message.Replace('000000a1', '000020a1') + ':active' }
                    'azureContextError' { $message += ':context-error-22' }
                    'azureReset' { $message += ':state-2' }
                    'azureForgedActive' { $message = $message.Replace('7d55', '7d54') + ':active' }
                    'azureMissingChannelActive' { $message = $message.Replace('azl3:1:1:1', 'azl3:1:0:1') + ':active' }
                    'azureBadState' { $message += ':state-1' }
                    'azureDoubleStatus' { $message += ':no-device:active' }
                    'azureWrongId' { $message = $message.Replace('7d55', '7d54') }
                    'azureSoftware' { $message = $message.Replace('00a1', '00a5') }
                    'azureNoPv' { $message = $message.Replace('00a1', '0021') }
                    'azureNoChannel' { $message = $message.Replace('azl3:1:1:1', 'azl3:1:0:1') }
                    'azureNoNode' { $message = $message.Replace('0:1:1:1:id', '0:0:1:1:id') }
                    'azureNoSecureBoot' { $message = $message.Replace('0:1:1:1:id', '0:1:0:1:id') }
                    'azureAbsent' { $message = "FCPV2:${nonce}:6.6.165.1-1.azl3:1:1:1:1:0:0:1:0:open-2" }
                    'azureBadResult' { $message += ':extra' }
                    'azureWrongVersion' { $message = "FCPV1:${nonce}:7.0.0-30-generic:1:1:1:1:0:1" }
                }
            }
            if ($lab.Workload) { $message = $lab.Receipt }
            $stream.KeyLeft = $lab.Case -eq 'keyLeft'
            if ($lab.GameRender -or $lab.Viewer) {
                $stream.Pixels = $lab.Pixels
                if ($lab.Case -eq 'shortImage') { $stream.Length = $stream.Offset + 512 + 1023999 }
            }
        } else {
            $lab.Events.Add('marker')
        }
        $stream.Ambiguous = $lab.Case -eq 'ambiguous'
        if ($lab.Case -ne 'unarmed') { $stream.Payload = [Text.Encoding]::ASCII.GetBytes($message) }
        else { $stream.Payload = [byte[]]::new(0) }
        return $stream
    }
    static [IO.MemoryStream] Open([string]$path, [string]$mode, [string]$access, [string]$share) {
        $lab = [LabDisk]::State
        if ($lab.Desktop -and $mode -eq 'Open') {
            if (!$lab.CheckedRemoval -or $lab.Vm -or !$lab.Files.ContainsKey($path) -or
                $path -notin $lab.Copy,$lab.RootCopy,$lab.StoragePath -or $access -ne 'ReadWrite' -or $share -ne 'None') {
                throw 'Unexpected disk lock check'
            }
            if ($path -eq $lab.RootCopy -and ($lab.Case -eq 'diskLocked' -or ($lab.Case -eq 'diskBusy' -and !$lab.Retries))) {
                throw [IO.IOException]::new('Synthetic disk lock')
            }
            return [IO.MemoryStream]::new()
        }
        if ((!$lab.GameRender -and !$lab.Viewer) -or !$lab.CheckedRemoval -or $lab.Files.Count -ne 2 -or $lab.Picture -or
            $path -cne "$($lab.Work).bmp" -or $mode -ne 'CreateNew' -or $access -ne 'Write' -or $share -ne 'None') {
            throw 'Unsafe test picture write'
        }
        $lab.Events.Add('picture')
        $lab.Picture = [IO.MemoryStream]::new()
        return $lab.Picture
    }
    static [bool] Exists([string]$path) { return [LabDisk]::State.Files.ContainsKey($path) }
    static [void] Delete([string]$path) {
        $lab = [LabDisk]::State
        if ($path -in $lab.Source,$lab.RootSource -or !$lab.Files.ContainsKey($path) -or ($lab.Files.Keys -like "$path\*")) {
            throw [IO.IOException]::new("Unexpected file or nonempty directory removal: $path")
        }
        if ($lab.Case -in 'folderLate','folderLocked','folderRelinked' -and $path -eq $lab.VmFolder) {
            throw [IO.IOException]::new('Synthetic VM folder lock')
        }
        $lab.Files.Remove($path)
        if ($path -eq $lab.Copy) { $lab.Events.Add('delete') }
        if ($path -eq $lab.RootCopy) { $lab.Events.Add('deleteRoot') }
        if ($path -eq $lab.StoragePath) { $lab.Events.Add('deleteStorage') }
    }
}
class LabViewer {
    [bool]$Desktop
    [bool]$Linked
    [bool]$ApprovalCancelled
    [string]$Selection
    [bool] ConfirmDesktop([string]$target, [string]$action) {
        return [LabDisk]::ConfirmDesktop($target, $action)
    }
    [void] DesktopStep([string]$step) {
        $lab = [LabDisk]::State
        $this.CheckStarting()
        if ($step -cne @('CHECK','CONFIRM','DISKS','BOOT')[$lab.Steps.Count] -or
            $lab.Confirmed -ne ($step -in 'DISKS','BOOT') -or $lab.Events.Contains('start') -ne ($step -eq 'BOOT')) {
            throw "Out of order desktop step: $step"
        }
        $lab.Steps.Add($step)
    }
    [void] CheckStarting() {
        $lab = [LabDisk]::State
        if (!$this.Desktop) { throw 'Unexpected desktop check' }
        if ($lab.Case -eq 'lateUac') {
            $this.ApprovalCancelled = $true
            throw 'Desktop disconnected during startup'
        }
        if (($lab.Case -eq 'abortPrompt' -and $lab.Confirmed) -or
            ($lab.Case -eq 'abortPrepared' -and $lab.Events.Contains('prepare')) -or
            ($lab.Case -eq 'abortRegistered' -and $lab.Events.Contains('register'))) {
            throw 'Desktop disconnected during startup'
        }
    }
    [void] CheckComputeService() {
        $lab = [LabDisk]::State
        if (!$lab.Choice -or $lab.Steps[-1] -notin 'CHECK','DISKS') { throw 'Unexpected compute service check' }
        if ($lab.Case -eq 'computeDenied' -or ($lab.Case -eq 'computeLost' -and $lab.Confirmed)) {
            throw 'Synthetic compute service query denial'
        }
    }
    [void] CopyDesktopDisk([string]$source, [string]$copy, [long]$size, [string]$hash) {
        $lab = [LabDisk]::State
        if (!$this.Desktop -or !$lab.Confirmed -or $lab.Steps[-1] -cne 'DISKS' -or $size -notin 259MB,6GB) { throw 'Unexpected desktop image copy' }
        [LabDisk]::Copy($source, $copy, $false)
        $root = $source -eq $lab.RootSource
        if ($root) { $lab.Events.Add('hashRoot') } else { $lab.Events.Add('hash') }
        if (($root -and ($hash -cne $lab.RootHash -or $lab.Case -eq 'rootMismatch')) -or
            (!$root -and ($hash -cne ('a' * 64) -or $lab.Case -eq 'probeMismatch'))) {
            [LabDisk]::Delete($copy)
            throw 'Desktop image hash mismatch'
        }
    }
    [void] Prepare([string]$copy, [long]$offset, [string]$nonce, [string]$hash) {
        $lab = [LabDisk]::State
        if ($copy -cne $lab.Copy -or $offset -ne 352MB -or $nonce -cne ('a' * 32) -or $hash -cne ('a' * 64)) {
            throw 'Expected the disposable probe, v5 marker and boot image hash'
        }
        $lab.Events.Add('prepare')
        if ($lab.Case -eq 'prepareFailed') { throw 'Synthetic viewer preparation failure' }
    }
    [void] Register() {
        $lab = [LabDisk]::State
        if (!$lab.Vm -or $lab.Nic -or $lab.Live.State -ne 'Off') { throw 'Expected a configured, offline VM' }
        $lab.Events.Add('register')
        if ($lab.Case -eq 'registerFailed') { throw 'Synthetic viewer registration failure' }
    }
    [void] Poll([guid]$vmId) {
        $lab = [LabDisk]::State
        if (!$lab.Vm -or $vmId -ne $lab.Vm.Id -or $lab.Live.State -ne 'Running' -or $lab.Nic) {
            throw 'Expected the pinned running networkless VM ID'
        }
        $lab.Events.Add('poll')
        if ($lab.Case -in 'pollFailed','pollPoweroff','pollAtDeadline' -or $lab.Case -like 'cleanup*') {
            throw 'Synthetic viewer poll failure'
        }
        if ($this.Desktop -and $lab.Steps[-1] -cne 'BOOT') { throw 'No boot progress before the guest poll' }
        $this.Linked = $lab.Case -notin 'waiting','offBeforeLink','offAtDeadline'
    }
    [void] VerifyCut() {
        $lab = [LabDisk]::State
        $lab.Events.Add('cut')
        if (!$this.Linked) { throw 'No completed GPU-PV viewer link.' }
        if ($lab.Case -eq 'cutFailed') { throw 'Synthetic viewer lease still open' }
    }
    [string] ReadHealth() {
        $lab = [LabDisk]::State
        if (!$this.Desktop -or !$lab.Vm -or $lab.Live.State -ne 'Off' -or !$lab.Files.ContainsKey($lab.Copy) -or $lab.HealthRead) {
            $lab.BadHealthRead = $true
            throw 'Health was not read once from the offline copy'
        }
        $lab.HealthRead = $true
        if ($lab.Case -eq 'healthReadError') { throw 'Synthetic health read failure' }
        if ($lab.Case -in 'withHealth','removeDenied') { return 'FCPV6-HEALTH:19:76:138:1:lost:changed' }
        return $null
    }
    [void] Stop() {
        $lab = [LabDisk]::State
        $lab.Events.Add('viewerStop')
        if ($lab.Case -eq 'viewerStopFailed') { throw 'Synthetic viewer cleanup failure' }
    }
}
function Join-Path($Path, $ChildPath) { [IO.Path]::Combine($Path, $ChildPath) }
function Get-Item($LiteralPath) {
    if (!$lab.Files.ContainsKey($LiteralPath) -or !$lab.Files[$LiteralPath]) { throw 'Wrong image' }
    $dir = @{ FullName = [IO.Path]::GetDirectoryName($LiteralPath); Attributes = [IO.FileAttributes]::Directory; Parent = $null }
    $file = @{ Name = [IO.Path]::GetFileName($LiteralPath); FullName = $LiteralPath; Length = 259MB; LinkType = $null
               Directory = $dir; DirectoryName = $dir.FullName; PSIsContainer = $false; Attributes = [IO.FileAttributes]::Normal }
    if ($LiteralPath -eq $lab.RootSource) {
        $file.Length = 6GB
        switch ($lab.Case) {
            'rootLink' { $file.Attributes = [IO.FileAttributes]::ReparsePoint }
            'rootHardLink' { $file.LinkType = 'HardLink' }
            'lateLink' { if ($lab['Work']) { $file.LinkType = 'SymbolicLink' } }
            'lateSize' { if ($lab['Work']) { $file.Length += 1MB } }
            'junction' { $dir.Attributes = [IO.FileAttributes]::ReparsePoint }
            'cloud' { $dir.Parent = @{ FullName = 'Q:\OneDrive - Fixture'; Attributes = [IO.FileAttributes]::Directory } }
        }
    }
    if ($LiteralPath -eq $lab.Source -and $lab.Case -eq 'bootLink') { $file.LinkType = 'HardLink' }
    $file
}
function New-Item($ItemType, $Path) {
    if ($ItemType -ne 'Directory' -or [IO.Path]::GetDirectoryName($Path) -cne [IO.Path]::GetDirectoryName($lab.Source) -or
        [IO.Path]::GetFileName($Path) -cnotmatch '\AFastCompute-PV-[0-9a-f]{32}\z') { throw 'Wrong work directory' }
    if ($lab.Choice -and [IO.Path]::GetFileName($Path) -cne $lab.FolderName) { throw 'Wrong rental folder' }
    if ($lab.Case -eq 'existingFolder') { throw 'Synthetic work folder already exists' }
    $lab.Files.Add($Path, $null)
    $lab.Work = $Path
    $lab.Copy = "$Path\ubuntu.vhdx"
    $lab.RootCopy = "$Path\root.vhdx"
    $lab.StoragePath = "$Path\storage.vhdx"
}
function Get-FileHash($LiteralPath, $Algorithm) {
    if ($LiteralPath -eq $lab.RootCopy -and $Algorithm -eq 'SHA256' -and $lab.Files[$LiteralPath] -eq 'root fixture') {
        $lab.Events.Add('hashRoot')
        if ($lab.Case -eq 'rootMismatch') { return @{ Hash = 'c' * 64 } }
        return @{ Hash = 'b' * 64 }
    }
    if ($LiteralPath -ne $lab.Copy -or $Algorithm -ne 'SHA256' -or $lab.Files[$LiteralPath] -ne 'not a VHDX') {
        throw 'Must hash the disposable copy'
    }
    $lab.Events.Add('hash')
    @{ Hash = 'a' * 64 }
}
function New-VHD($Path, [switch]$Dynamic, $SizeBytes, $BlockSizeBytes, $LogicalSectorSizeBytes) {
    if (!$lab.Choice -or !$lab.Confirmed -or $lab.Vm -or $lab.Steps[-1] -cne 'DISKS' -or
        $Path -cne $lab.StoragePath -or !$Dynamic -or $SizeBytes -ne 48GB -or $BlockSizeBytes -ne 1MB -or
        $LogicalSectorSizeBytes -ne 512) { throw 'Unexpected storage creation' }
    $lab.Events.Add('storageDisk')
    if ($lab.Case -eq 'storageDenied') { throw 'Synthetic storage denial' }
    $lab.Files.Add($Path, 'blank')
    $lab.Storage = @{ Path = $Path; DiskIdentifier = [guid]::NewGuid().ToString(); Size = $SizeBytes
                      BlockSize = $BlockSizeBytes; LogicalSectorSize = $LogicalSectorSizeBytes
                      VhdFormat = 'VHDX'; VhdType = 'Dynamic'; ParentPath = $null; Attached = $false }
    $lab.Storage.Clone()
}
function Get-VHD($Path) {
    if ($Path -eq $lab.StoragePath) {
        if ($lab.Files[$Path] -ne 'blank') { throw 'Wrong storage file' }
        $disk = $lab.Storage.Clone()
        if ($lab.Case -eq 'storageWrongSize') { $disk.Size -= 1GB }
        if ($lab.Case -eq 'storageReplaced' -and $lab.CheckedRemoval) { $disk.DiskIdentifier = [guid]::NewGuid().ToString() }
        if ($lab.Case -eq 'storageResized' -and $lab.Ticked) { $disk.Size += 1GB }
        $disk.Attached = $null -ne $lab.Vm
        return $disk
    }
    if ($Path -eq $lab.RootCopy) {
        $lab.Events.Add('vhdRoot')
        $disk = @{ VhdFormat = 'VHDX'; VhdType = 'Dynamic'; ParentPath = $null; Attached = $false
                   Size = [uint64]15989714944; BlockSize = [uint32]1MB; LogicalSectorSize = 512 }
        if ($lab.Choice -eq 'gnome' -and $lab.Case -ne 'xfceRoot') { $disk.Size = [uint64]32209108992 }
        switch ($lab.Case) {
            'rootMounted' { $disk.Attached = $true }
            'rootParent' { $disk.ParentPath = 'Q:\other.vhdx' }
            'rootFormat' { $disk.VhdFormat = 'VHD' }
            'rootType' { $disk.VhdType = 'Fixed' }
            'rootSize' { $disk.Size -= 512 }
            'rootBlock' { $disk.BlockSize = 0 }
            'rootSector' { $disk.LogicalSectorSize = 4096 }
        }
        return $disk
    }
    if ($Path -ne $lab.Copy) { throw 'Wrong VHD under inspection' }
    $lab.Events.Add('vhd')
    $type = if ($lab.Probe -and $lab.Case -ne 'dynamic') { 'Fixed' } else { 'Dynamic' }
    $disk = @{ VhdFormat = 'VHDX'; VhdType = $type; ParentPath = $null; Attached = $lab.Case -eq 'mounted'
               Size = 131MB; BlockSize = [uint32]0; LogicalSectorSize = 512 }
    if ($lab.Workload -and $lab.Case -notin 'legacyRoot','smallBoot') { $disk.Size = 259MB }
    switch ($lab.Case) {
        'payloadSize' { $disk.BlockSize = 1MB }
        'badBlock' { $disk.BlockSize = 2MB }
        'unknownBlock' { $disk.BlockSize = $null }
        'badSize' { $disk.Size = 132MB }
        'badSector' { $disk.LogicalSectorSize = 4096 }
    }
    $disk
}
function New-VM($Name, $Path, $Generation, $MemoryStartupBytes, $VHDPath, [switch]$NoVHD) {
    if (!$lab) { throw 'Inspection must not create a VM' }
    if ($Name -notmatch '\AFastCompute-PV-[0-9a-f]{32}\z' -or $Generation -ne 2) { throw 'Expected a new Gen 2 VM' }
    if ($lab.Diskless) {
        if (!$NoVHD -or $Path -or $VHDPath -or $MemoryStartupBytes -ne 1GB) { throw 'Expected no disk or input path' }
    } elseif ($NoVHD -or $Path -ne $lab.Work -or $Name -ne [IO.Path]::GetFileName($Path) -or $VHDPath -ne $lab.Copy -or $MemoryStartupBytes -ne $lab.Memory) {
        throw 'Expected a Gen 2 VM using only the disposable copy'
    }
    $lab.Events.Add('new')
    if ($lab.Case -eq 'partialVM') {
        throw [System.Management.Automation.ErrorRecord]::new([IO.IOException]::new('Synthetic New-VM denial'),
            'SyntheticCreate,Microsoft.HyperV.PowerShell.Commands.NewVM', 'ResourceBusy', $Name)
    }
    if ($lab.Case -eq 'denied') { throw 'Synthetic New-VM denial' }
    if (!$NoVHD) {
        $lab.Config = if ($lab.Case -in 'directConfig','unexpectedFile') { $Path } else { "$Path\$Name" }
        if ($lab.Config -ne $Path) { $lab.Files.Add($lab.Config, $null) }
        foreach ($dir in 'Virtual Machines', 'Snapshots') { $lab.Files.Add("$($lab.Config)\$dir", $null) }
        if ($lab.Case -eq 'unexpectedFile') { $lab.Files.Add("$Path\Snapshots\unrelated", 'keep') }
    }
    $lab.Vm = [pscustomobject]@{ Id = [guid]::NewGuid(); Name = $Name; State = 'Off'; Generation = $Generation
        ConfigurationLocation = "$($lab.Config)\"
        MemoryStartup = $MemoryStartupBytes; DynamicMemoryEnabled = $false; ProcessorCount = 2
        AutomaticCheckpointsEnabled = $false; CheckpointType = 'Disabled'; AutomaticStartAction = 'Nothing'; AutomaticStopAction = 'TurnOff' }
    if ($lab.Choice) {
        $childId = if ($lab.Case -eq 'foreignVmFolder') { [guid]::NewGuid() } else { $lab.Vm.Id }
        $lab.VmFolder = "$($lab.Config)\Virtual Machines\$childId"
        $lab.Files.Add($lab.VmFolder, $null)
    }
    # The original handle is for mutations; Get-VM returns a fresh view of current state.
    $lab.Live = $lab.Vm.PSObject.Copy()
    $lab.Vm
}
function Assert-Owned($VM, [switch]$Read) {
    if ($Read -and $lab.Live -and [object]::ReferenceEquals($VM, $lab.Live)) { return }
    if (!$lab.Vm -or ![object]::ReferenceEquals($VM, $lab.Vm)) { throw 'Expected only the VM returned by New-VM' }
}
function Get-VMNetworkAdapter($VM) {
    Assert-Owned $VM -Read
    if ($lab.Nic) { $lab.Nic }
}
function Get-VMDvdDrive($VM) {
    Assert-Owned $VM -Read
    if ($lab.Case -eq 'extraDVD') { @{Path = 'Q:\fixture.iso'} }
}
function Get-VMHardDiskDrive($VM) {
    Assert-Owned $VM -Read
    if (!$lab.Diskless) {
        $boot = @{ VMId = $VM.Id; Path = $lab.Copy; ControllerType = 'SCSI'; ControllerNumber = 0; ControllerLocation = 0 }
        if ($lab.RootDrive) {
            $root = $lab.RootDrive.Clone()
            switch ($lab.Case) {
                'bootSlot' { $boot.ControllerLocation = 2 }
                'rootSlot' { $root.ControllerLocation = 0 }
                'rootController' { $root.ControllerNumber = 1 }
                'rootOriginal' { $root.Path = $lab.RootSource }
                'rootForeign' { $root.VMId = [guid]::NewGuid() }
                'thirdDisk' { @{ Path = 'Q:\other.vhdx' } }
                'lateSwap' { if ($lab.Ticked) { $root.Path = $lab.Copy } }
            }
            $root
        }
        if ($lab.StorageDrive -and $lab.Case -ne 'storageMissing') {
            $storage = $lab.StorageDrive.Clone()
            if ($lab.Case -eq 'storageForeign') { $storage.VMId = [guid]::NewGuid() }
            if ($lab.Case -eq 'storageSwap' -and $lab.Ticked) { $storage.Path = $lab.RootCopy }
            $storage
        }
        $boot
    }
    if ($lab.Case -eq 'disk') { 'unexpected disk' }
}
function Add-VMHardDiskDrive($VM, $ControllerType, $ControllerNumber, $ControllerLocation, $Path) {
    Assert-Owned $VM
    if ($ControllerLocation -eq 2) {
        if (!$lab.Choice -or !$lab.RootDrive -or $lab.StorageDrive -or $ControllerType -ne 'SCSI' -or
            $ControllerNumber -ne 0 -or $Path -cne $lab.StoragePath -or $lab.Files[$Path] -ne 'blank') {
            throw 'Unexpected storage attachment'
        }
        $lab.Events.Add('storage')
        $lab.StorageDrive = @{ VMId = $VM.Id; Path = $Path; ControllerType = $ControllerType
                               ControllerNumber = $ControllerNumber; ControllerLocation = $ControllerLocation }
        return
    }
    if (!$lab.Workload -or $lab.RootDrive -or $ControllerType -ne 'SCSI' -or $ControllerNumber -ne 0 -or
        $ControllerLocation -ne 1 -or $Path -ne $lab.RootCopy -or $lab.Files[$Path] -ne 'root fixture') {
        throw 'Unexpected root disk attachment'
    }
    $lab.Events.Add('root')
    $lab.RootDrive = @{ VMId = $VM.Id; Path = $Path; ControllerType = $ControllerType
                        ControllerNumber = $ControllerNumber; ControllerLocation = $ControllerLocation }
}
function Remove-VMNetworkAdapter {
    param([Parameter(ValueFromPipeline)]$Adapter, [switch]$Confirm = $true)
    process {
        if ($Adapter -ne $lab.Nic -or $Confirm) { throw 'Wrong network adapter removal' }
        $lab.Events.Add('disconnect')
        if ($lab.Case -ne 'connected') { $lab.Nic = $null }
    }
}
function Set-VM($VM, $ProcessorCount, [switch]$StaticMemory, $AutomaticCheckpointsEnabled, $CheckpointType, $AutomaticStartAction, $AutomaticStopAction) {
    Assert-Owned $VM
    if ($ProcessorCount -ne $lab.Cpus -or !$StaticMemory -or $AutomaticCheckpointsEnabled -ne $false -or $CheckpointType -ne 'Disabled' -or
        $AutomaticStartAction -ne 'Nothing' -or $AutomaticStopAction -ne 'TurnOff') { throw 'Unsafe lab VM settings' }
    $lab.Live.ProcessorCount = $ProcessorCount
    $lab.Events.Add('configure')
}
function Set-VMFirmware($VM, $EnableSecureBoot, $SecureBootTemplate) {
    Assert-Owned $VM
    if ($EnableSecureBoot -ne 'On' -or $SecureBootTemplate -ne 'MicrosoftUEFICertificateAuthority') { throw 'Expected Ubuntu Secure Boot' }
    $lab.Firmware = @{ SecureBoot = $EnableSecureBoot; SecureBootTemplate = $SecureBootTemplate }
    $lab.Events.Add('firmware')
}
function Get-VMFirmware($VM) {
    Assert-Owned $VM -Read
    if ($lab.Case -eq 'firmwareOff') { $lab.Firmware.SecureBoot = 'Off' }
    $lab.Firmware
}
function Add-VMGpuPartitionAdapter($VM, $InstancePath,
    $MinPartitionCompute, $OptimalPartitionCompute, $MaxPartitionCompute,
    $MinPartitionVRAM, $OptimalPartitionVRAM, $MaxPartitionVRAM,
    $MinPartitionEncode, $OptimalPartitionEncode, $MaxPartitionEncode,
    $MinPartitionDecode, $OptimalPartitionDecode, $MaxPartitionDecode) {
    Assert-Owned $VM
    $lab.Events.Add('attach')
    $lab.Adapter = @{} + $PSBoundParameters
    $lab.Adapter.VMId = $VM.Id
    if ($lab.Case -eq 'foreign') { $lab.Adapter.VMId = [guid]::NewGuid() }
    $lab.Adapter.PartitionId = [uint64]0
    if (!$lab.Budgeted) {
        if ($lab.Adapter.Keys -match '^(Min|Optimal|Max)Partition') { throw 'Shared mode must omit every resource setting' }
        $lab.Adapter.CurrentPartitionCompute = [uint64]0
        $lab.Adapter.CurrentPartitionVRAM = $gpu.TotalVRAM
        $lab.Adapter.CurrentPartitionDecode = $gpu.TotalDecode
        return
    }
    foreach ($kind in 'Compute', 'VRAM', 'Encode', 'Decode') {
        if ($kind -eq 'Encode' -and $gpu.TotalEncode -eq [uint64]::MaxValue) {
            if ($lab.Adapter.Keys -match 'Encode$') { throw 'An unquantified encoder must not be scaled' }
            continue
        }
        if (!$lab.Adapter["MaxPartition$kind"]) { throw "Missing $kind request" }
        $lab.Adapter["CurrentPartition$kind"] = $lab.Adapter["MaxPartition$kind"]
    }
}
function Get-VMGpuPartitionAdapter($VM) {
    Assert-Owned $VM -Read
    if (!$lab.Events.Contains('viewerStop')) { $lab.Events.Add('check') }
    elseif ($lab.Case -eq 'gpuQueryFailed' -or ($lab.Case -eq 'gpuQueryBusy' -and !$lab.Retries)) {
        throw [System.Management.Automation.ErrorRecord]::new([IO.IOException]::new('GPU query failed'),
            'SyntheticGpuQuery,Microsoft.HyperV.PowerShell.Commands.GetVMGpuPartitionAdapter', 'ResourceBusy', $VM)
    } elseif ($lab.Case -eq 'gpuChanged') { $lab.Adapter.VMId = [guid]::NewGuid() }
    if (!$lab.Adapter) { return }
    [pscustomobject]$lab.Adapter
}
function Remove-VMGpuPartitionAdapter($VMGpuPartitionAdapter, [switch]$Confirm = $true) {
    Assert-Owned $VMGpuPartitionAdapter.VM
    if ($lab.Live.State -ne 'Off' -or $Confirm -or $VMGpuPartitionAdapter.VMId -ne $lab.Vm.Id -or
        $VMGpuPartitionAdapter.InstancePath -cne $gpu.Name -or !$lab.HealthRead) { throw 'Unsafe GPU removal' }
    $lab.Events.Add('detach')
    if ($lab.Case -eq 'gpuReplaced') { $lab.Adapter.InstancePath = 'other GPU' }
    elseif ($lab.Case -ne 'gpuStuck') { $lab.Adapter = $null }
}
function Start-VM($VM) {
    Assert-Owned $VM
    if ($lab.Nic) { throw 'Started a connected VM' }
    if ($lab.Workload -and !$lab.RootDrive) { throw 'Workload started without its root' }
    if ($lab.Choice -and !$lab.StorageDrive) { throw 'Started without storage' }
    $lab.Events.Add('start')
    $lab.Live.State = 'Running'
}
function Get-VM($Id) {
    if (!$lab.Vm -or $Id -ne $lab.Vm.Id) { throw 'Unexpected VM lookup' }
    if ($lab.HealthRead -and $lab.Case -eq 'vmChangedAfterStop') { $lab.Live.Id = [guid]::NewGuid() }
    if ($lab.Events.Contains('receipt') -and ($lab.Case -eq 'vmQueryFailed' -or
        (!$lab.Retries -and ($lab.Case -eq 'vmQueryBusy' -or ($lab.Case -eq 'vmQueryAfterStop' -and $lab.HealthRead))))) {
        throw [System.Management.Automation.ErrorRecord]::new([IO.IOException]::new('VM query failed'),
            'SyntheticVmQuery,Microsoft.HyperV.PowerShell.Commands.GetVM', 'ResourceBusy', $Id)
    }
    if ($lab.Case -like 'cleanup*' -and $lab.WaitedOnce) {
        if (!$lab.FinalSample) { $lab.FinalSample = $true; return $lab.Live }
        if ($lab.Case -eq 'cleanupMissing') { return }
        if ($lab.Case -eq 'cleanupDuplicate') { $lab.Live }
        if ($lab.Case -eq 'cleanupForeign') { $lab.Live.Id = [guid]::NewGuid() }
    }
    $lab.Live
}
function Start-Sleep($Seconds, $Milliseconds) {
    if ($Milliseconds -eq 250 -and (!$lab.Live -or $lab.Live.State -ne 'Stopping')) {
        if (++$lab.Retries -gt 4) { throw 'Unbounded cleanup retry' }
        if ($lab.Case -eq 'folderLate' -and $lab.Retries -eq 4) { $lab.Files.Remove($lab.VmFolder) }
        return
    }
    if ($lab.Live.State -eq 'Stopping') {
        if ($Milliseconds -ne 250 -or ++$lab.StopWaits -gt 40) { throw 'Unexpected shutdown polling interval or limit' }
        if ($lab.Case -eq 'stuckStopping' -or $lab.StopWaits -eq 1) { return }
        if ($lab.Case -eq 'stoppingNic') { $lab.Nic = 'unexpected NIC' }
        $lab.Live.State = 'Off'
        return
    }
    if ($lab.Case -eq 'pollFailed' -or $lab.Case -like 'cleanup*') {
        if ($lab['WaitedOnce']) { throw 'Kept waiting on a failed poll' }
        $lab.WaitedOnce = $true
        return
    }
    if ($lab.Ticked) { throw 'Missed simulated shutdown or assignment loss' }
    if ($lab.Case -in 'longDesktop','waiting' -and !$lab.Clock.Elapsed.TotalMinutes) {
        $lab.Clock.Elapsed = [timespan]::FromMinutes(6)
        return
    }
    if ($lab.Case -eq 'twoPolls' -and !$lab['WaitedOnce']) { $lab.WaitedOnce = $true; return }
    if ($lab.Case -in 'pollAtDeadline','offAtDeadline') { $lab.Clock.Elapsed = [timespan]::FromMinutes(6) }
    $lab.Ticked = $true
    if ($lab.Case -eq 'lateNic') { $lab.Nic = 'unexpected NIC' }
    if ($lab.Case -eq 'lateCPU') { $lab.Live.ProcessorCount = 3 }
    if ($lab.Case -eq 'lateRam') { $lab.Live.MemoryStartup -= 1GB }
    if ($lab.Case -eq 'lateFolder') { $lab.Live.ConfigurationLocation = "$($lab.Work)-other" }
    if ($lab.Case -eq 'changedLayout') { $lab.Live.ConfigurationLocation = $lab.Work }
    if ($lab.Case -eq 'lost') { $lab.Adapter.PartitionId = [uint64]65535 }
    elseif ($lab.Case -eq 'idle') { $lab.Adapter.CurrentPartitionCompute = [uint64]0 }
    elseif ($lab.Case -in 'stopping','stoppingNic','stuckStopping','pollPoweroff','pollAtDeadline') { $lab.Live.State = 'Stopping' }
    elseif ($lab.Diskless -and $lab.Case -in 'assigned','lingering','displaylost','inactive') { return }
    else { $lab.Live.State = 'Off' }
}
function Stop-VM($VM, [switch]$TurnOff, [switch]$Force, [switch]$Confirm = $true) {
    Assert-Owned $VM
    if ($lab.Live.State -ne 'Running' -or !$TurnOff -or !$Force -or $Confirm) { throw 'Wrong forced shutdown' }
    $lab.Events.Add('stop')
    if ($lab.Case -eq 'cleanupNoEffect') { return }
    if ($lab.Case -in 'cleanupRace','cleanupOff','cleanupBusy') {
        if ($lab.Case -eq 'cleanupRace') { $lab.Live.State = 'Stopping' }
        if ($lab.Case -eq 'cleanupOff') { $lab.Live.State = 'Off' }
        throw [System.Management.Automation.ErrorRecord]::new([InvalidOperationException]::new('Synthetic stop conflict'),
            'InvalidState,Microsoft.HyperV.PowerShell.Commands.StopVM', [System.Management.Automation.ErrorCategory]::InvalidOperation, $VM)
    }
    $lab.Live.State = 'Off'
    if ($lab.Case -eq 'cleanupDenied') { throw 'Synthetic stop denial' }
}
function Remove-VM($VM, [switch]$Force, [switch]$Confirm = $true) {
    Assert-Owned $VM
    if ($lab.Live.State -ne 'Off' -or !$Force -or $Confirm -or ($lab.Desktop -and $lab.Adapter)) { throw 'Wrong VM removal' }
    $lab.Events.Add('remove')
    if ($lab.Case -eq 'vmBusy' -and !$lab.Retries) { throw [IO.IOException]::new('Synthetic VM lock') }
    if ($lab.Case -eq 'removeDenied') { throw 'Synthetic removal denial' }
    $lab.Removed = $VM.Id
    $lab.Vm = $lab.Live = $null
}
function Test-Boot($Case, $Sequence, $Reason, [switch]$Diskless, [switch]$Budgeted, [switch]$AllowEncode,
                   [switch]$Channels, [switch]$Workload, $Receipt, [switch]$GameRender, [byte[]]$Pixels, [switch]$Viewer, [switch]$Desktop,
                   [switch]$RetainVm, [string]$Choice, [string]$FailureStage, [string]$HeldStep) {
    if ($Choice) { $Desktop = $true }
    if ($Desktop) { $Viewer = $Workload = $true }
    if ($Workload -and $Case -ne 'manualRoot') { $Channels = $true }
    $lab = @{ Case = $Case; Source = "Q:\fixture\Temp\FastCompute-PV-$('a' * 64).vhdx"
              RootSource = "Q:\fixture\Temp\FastCompute-PV-$('b' * 64).vhdx"; RootDrive = $null; Files = @{}; Vm = $null; Nic = 'test NIC'
              Diskless = $Diskless; Probe = $Channels; Workload = $Workload; Receipt = $Receipt; Budgeted = $Budgeted
              GameRender = $GameRender; Viewer = $Viewer; Pixels = $Pixels; Picture = $null; Desktop = $Desktop
              Confirmed = $false; CheckedFolder = $false; CheckedRemoval = $false; StopWaits = 0; Choice = $Choice; StorageDrive = $null
              Work = $null; Removed = $null; Adapter = $null; Retries = 0; HealthRead = $false; BadHealthRead = $false
              WaitedOnce = $false; FinalSample = $false
              Memory = 4GB; Cpus = 2; RootHash = 'b' * 64; StoragePath = $null; Config = $null
              Steps = [Collections.Generic.List[string]]::new(); Clock = @{ Elapsed = [timespan]::Zero }
              Ticked = $false; Events = [Collections.Generic.List[string]]::new(); Lines = [Collections.Generic.List[string]]::new() }
    if ($Desktop) {
        if ($Choice) {
            $lab.Memory = 8GB
            $lab.Cpus = 4
            if ($Choice -eq 'gnome') {
                $lab.RootHash = 'c' * 64
                $lab.RootSource = $lab.RootSource.Replace(('b' * 64), $lab.RootHash)
            }
        }
        $lab.CandidateId = 'fedcba98-1234-4234-8234-0123456789ab'
        $lab.Source = $lab.Source.Replace('Temp', "FastCompute-GpuPv\$($lab.CandidateId)")
        $lab.RootSource = $lab.RootSource.Replace('Temp', "FastCompute-GpuPv\$($lab.CandidateId)")
    }
    if ($Case -eq 'notLocalTemp') { $lab.Source = 'Q:\other\source.vhdx' }
    $lab.Files.Add($lab.Source, 'not a VHDX')
    if ($Workload) { $lab.Files.Add($lab.RootSource, 'root fixture') }
    [LabDisk]::State = $lab
    $options = @{ Confirm = $false; WhatIf = $Case -eq 'whatif' }
    if ($Diskless) { $options.TestAssignment = $true }
    else { $options += @{ Boot = $true; UbuntuVhdx = $lab.Source; ImageSha256 = 'a' * 64 } }
    if ($Channels) { $options.ChannelProbe = $true }
    if ($GameRender) { $options.GameRender = $true }
    if ($Viewer) { $options.Viewer = [LabViewer]::new() }
    $run = $probe
    if ($Desktop) {
        $options.Viewer.Desktop = $true
        $options.CandidateId = $lab.CandidateId
        $options.Diagnostic = @{}
        $approved = $lab.RootHash
        if ($Choice) {
            $rentalId = [guid]::NewGuid().ToString()
            $lab.FolderName = 'FastCompute-PV-' + $rentalId.Replace('-', '')
            $options += @{ Desktop = $Choice; Cores = 4; RamGb = 8; StorageGb = 48; RentalId = $rentalId }
            $approved += ":${Choice}:4:8:48"
            $options.Viewer.Selection = $approved
            $approved += ":$rentalId"
            if ($Case -eq 'noStorage') { $options.Remove('StorageGb') }
            if ($Case -eq 'noRental') { $options.Remove('RentalId') }
            if ($Case -eq 'wrongSelection') { $options.RamGb = 6 }
        }
        if ($Case -ne 'noConsent') { $options.Remove('Confirm') }
        $ConfirmPreference = 'High'
    }
    if ($Workload -and $Case -ne 'withoutRoot') { $options.RootSha256 = $lab.RootHash }
    if ($Case -eq 'sameHash') { $options.RootSha256 = $options.ImageSha256 }
    if ($Budgeted) { $options.Percent = 50 }
    if ($AllowEncode) { $options.AllowDriverManagedEncode = $true }
    if ($Case -eq 'mismatch') { $options.ImageSha256 = 'b' * 64 }
    if ($Reason) { Expect-Rejection { & $run @options } $Reason }
    else { $results = @(& $run @options) }
    $actual = $lab.Events -join ' '
    if ($actual -ne $Sequence) { throw "Boot $Case expected '$Sequence', got '$actual'" }
    if ($Desktop) {
        $diagnostic = $options.Diagnostic
        if ($FailureStage -and $diagnostic.Stage -cne $FailureStage) {
            throw "Boot $Case expected diagnostic '$FailureStage', got '$($diagnostic.Stage)'"
        }
        if (($Case -eq 'denied' -and $diagnostic.FailureErrorId -cne 'Synthetic New-VM denial') -or
            ($Case -eq 'partialVM' -and ($diagnostic.FailureErrorId -cne 'SyntheticCreate,Microsoft.HyperV.PowerShell.Commands.NewVM' -or
                $diagnostic.HeldErrorId -cne "The test VM $($lab.FolderName) is still registered."))) {
            throw "Boot $Case lost the original Windows failure ID or replaced it during cleanup"
        }
        if ([string]$diagnostic.HeldStep -cne $HeldStep -or $lab.Retries -gt 4) {
            throw "Boot $Case expected held step '$HeldStep', got '$($diagnostic.HeldStep)' after $($lab.Retries) retries"
        }
        if ([bool]$diagnostic.HeldErrorId -ne [bool]$HeldStep -or
            ($HeldStep -and !$lab.Lines.Contains("Cleanup held: $HeldStep [$($diagnostic.HeldErrorId)]"))) {
            throw "Boot $Case did not record the held cleanup error locally"
        }
        if (($Case -eq 'cleanupBusy' -and $diagnostic.HeldErrorId -cne 'InvalidState,Microsoft.HyperV.PowerShell.Commands.StopVM') -or
            ($Case -eq 'vmQueryFailed' -and $diagnostic.HeldErrorId -cne 'SyntheticVmQuery,Microsoft.HyperV.PowerShell.Commands.GetVM') -or
            ($Case -eq 'gpuQueryFailed' -and $diagnostic.HeldErrorId -cne 'SyntheticGpuQuery,Microsoft.HyperV.PowerShell.Commands.GetVMGpuPartitionAdapter')) {
            throw "Boot $Case replaced the cleanup error ID: $($diagnostic.HeldErrorId)"
        }
        if ($Case -in 'vmChangedAfterStop','gpuChanged','gpuReplaced','cleanupForeign','cleanupMissing','cleanupDuplicate' -and $lab.Retries) {
            throw "Boot $Case retried a changed VM or GPU"
        }
        if ($HeldStep -or !$diagnostic.Stage -and $Reason) {
            if ($diagnostic.Receipt) { throw "Boot $Case issued an unverified receipt" }
        } elseif (!$lab.CheckedRemoval -or !$lab.CheckedFolder -or $diagnostic.Receipt -cne "FCPV6-CLEAN:$('a' * 64):$approved") {
            throw "Boot $Case did not verify the exact cleanup for $approved"
        }
        if ($lab.BadHealthRead -or ($lab.Removed -and !$lab.HealthRead) -or ($HeldStep -eq 'stop-failed' -and $lab.HealthRead)) {
            throw "Boot $Case read health before shutdown or did not read it before disk removal"
        }
        if ($Case -in 'withHealth','removeDenied') {
            if ($diagnostic.Health -cne 'FCPV6-HEALTH:19:76:138:1:lost:changed') { throw 'Lost the guest health record' }
        } elseif ($diagnostic.Health) { throw "Boot $Case invented health data" }
        if ($Case -in 'diskBusy','vmBusy','vmQueryBusy','vmQueryAfterStop','gpuQueryBusy','folderRelinked' -and $lab.Retries -ne 1) {
            throw "Boot $Case failed to retry a transient lock"
        }
        if ($Case -in 'vmQueryFailed','gpuQueryFailed','folderLate','folderLocked' -and $lab.Retries -ne 4) {
            throw "Boot $Case did not bound cleanup retries"
        }
        if ($Case -in 'partitionDenied','noPartition','computeStopped','computeDenied' -and ($lab.Steps -join ' ') -cne 'CHECK') {
            throw 'Requested VM confirmation before verifying the Arc partition and compute service'
        }
        if ($lab.Picture -or ($lab.Lines -match 'picture|scripted|Circuit Run|Orbit|Graphics verified|FCPV[56]-CLEAN')) {
            throw 'The desktop must not produce a picture or claim the independent app proof.'
        }
        if (!$Reason -and (!$lab.Confirmed -or !$lab.CheckedFolder -or $results.Count -ne 1 -or
            $results[0] -cne "FCPV6-CLEAN:$('a' * 64):$approved" -or
            $lab.Report -notlike '*Secure Boot=1,*Intel Arc 8086:7d55.*active.*desktop disconnect.*')) {
            throw "Unverified desktop result: $results"
        }
    } elseif ($Workload) {
        $output = ($lab.Lines -join "`n") + "`n" + $lab.Failure
        $passed = !$Reason -and $Case -ne 'whatif'
        # A failed Stop happens after guest verification, but must withhold the picture and clean receipt.
        $verified = $passed -or ($Viewer -and $Case -eq 'viewerStopFailed')
        if ($output -match 'Device checks only|No GPU compute' -or
            ($verified -ne ($output -cmatch 'Graphics verified: motion-3\.')) -or
            (($verified -or $Case -eq 'partial') -ne ($output -cmatch 'Arc D3D12 compute verified \(d3d12-arc:65536:'))) {
            throw "Misreported Arc workload for ${Case}: $output"
        }
        if ($verified -and $lab.Report -notlike 'Azure Linux 6.6.165.1-1.azl3:*Secure Boot=1,*Intel Arc 8086:7d55.*state is active.*') {
            throw "Missing prerequisite evidence: $($lab.Report)"
        }
        if (($passed -and $GameRender) -ne ($output -cmatch 'Scripted guest VNC: Circuit Run won .*Orbit rendered at 320x200')) {
            throw "Misreported game or render for ${Case}: $output"
        }
        if (($verified -and $Viewer) -ne ($output -cmatch 'Guest observed a click, 19 moves, 3 charges, Enter, Orbit at 320x200 and viewer disconnect\.') -or
            ($passed -and $Viewer) -ne ($output -cmatch 'Cleanup verified: the temporary Hyper-V service ID was removed\.') -or
            ($passed -and $Viewer -and $lab.Lines[-1] -cne "FCPV5-CLEAN:$(Pixel-Digest $Pixels)")) {
            throw "Misreported live viewer or cleanup for ${Case}: $output"
        }
        if ($passed -and ($GameRender -or $Viewer)) {
            $bmp = $lab.Picture.ToArray()
            if ($bmp.Length -ne 1024054 -or [BitConverter]::ToUInt16($bmp, 0) -ne 0x4d42 -or
                [BitConverter]::ToInt32($bmp, 2) -ne $bmp.Length -or [BitConverter]::ToInt32($bmp, 10) -ne 54 -or
                [BitConverter]::ToInt32($bmp, 18) -ne 640 -or [BitConverter]::ToInt32($bmp, 22) -ne -400 -or
                [BitConverter]::ToUInt16($bmp, 28) -ne 32 -or
                [Convert]::ToBase64String($bmp, 54, 1024000) -cne [Convert]::ToBase64String($Pixels)) {
                throw 'Wrong BMP header, orientation or guest pixels'
            }
        }
    } elseif ($Channels -and $Case -in 'shutdown','payloadSize' -and !$Reason) {
        if ($lab.Report -ne 'Ubuntu 7.0.0-30-generic: VMBus=1, GPU global channel=1, GPU adapter channel=0, PCI render=1, PCI compute=0, /dev/dxg=0.') {
            throw "Misreported guest devices: $($lab.Report)"
        }
    } elseif ($Case -like 'azure*' -and !$Reason) {
        if ($lab.Report -notlike 'Azure Linux 6.6.165.1-1.azl3:*Secure Boot=1,*') { throw "Missing Azure Linux report: $($lab.Report)" }
        $identified = $Case -in 'azureArc','azureActive','azureContextError','azureReset'
        if ($identified -ne ($lab.Report -like '*DXG identified the paravirtualized Intel Arc 8086:7d55.*')) {
            throw "Incorrect Arc identification: $($lab.Report)"
        }
        if (($Case -eq 'azureActive') -ne ($lab.Report -like '*Created a virtual context; device execution state is active.')) {
            throw "Incorrect device state: $($lab.Report)"
        }
        if ($Case -eq 'azureContextError' -and $lab.Report -notlike '*Active context not confirmed: context-error-22.') {
            throw "Lost context failure: $($lab.Report)"
        }
        if ($Case -eq 'azureAbsent' -and $lab.Report -notlike '*/dev/dxg=0.*dxgkrnl=0, DXG=open-2.*') {
            throw 'Lost the negative DXG result'
        }
    } elseif ($lab.Report) { throw 'Unexpected guest device report' }
    if ($lab.Removed -and !$lab.CheckedRemoval) { throw "Boot $Case skipped the cleanup check" }
    if ($RetainVm) {
        if (!$Reason -or !$lab.Vm -or $lab.Removed -or !$lab.Files[$lab.Copy] -or !$lab.Files[$lab.RootCopy] -or
            ($Choice -and !$lab.Files[$lab.StoragePath])) {
            throw "Boot $Case removed resources without a confirmed shutdown"
        }
        return
    }
    if ($Case -in 'storageReplaced','diskLocked','partialVM') {
        if (!$lab.CheckedRemoval -or !$lab.Files.ContainsKey($lab.StoragePath) -or !$lab.Files.ContainsKey($lab.Copy) -or
            !$lab.Files.ContainsKey($lab.RootCopy) -or !$lab.Files.ContainsKey($lab.Work)) { throw 'Removed an unverified disk set' }
        return
    }
    if ($Case -in 'linkedConfig','unexpectedFile','folderLocked','folderRelinked','foreignVmFolder') {
        if (!$lab.CheckedRemoval -or $lab.CheckedFolder -or !$lab.Files.ContainsKey($lab.Work) -or
            ($Case -in 'folderLocked','folderRelinked','foreignVmFolder' -and !$lab.Files.ContainsKey($lab.VmFolder)) -or
            ($Case -eq 'linkedConfig' -and (!$lab.Files.ContainsKey("$($lab.Config)\Virtual Machines") -or
                !$lab.Files.ContainsKey("$($lab.Config)\Snapshots"))) -or
            ($Case -eq 'unexpectedFile' -and $lab.Files["$($lab.Work)\Snapshots\unrelated"] -ne 'keep')) {
            throw "Boot $Case removed an unexpected directory or file"
        }
        return
    }
    if ($lab.Vm -or $lab.Files.Count -ne (1 + [int]$Workload.IsPresent) -or $lab.Files[$lab.Source] -ne 'not a VHDX' -or
        ($Workload -and $lab.Files[$lab.RootSource] -ne 'root fixture')) {
        throw "Boot $Case leaked a VM or files, or changed the input"
    }
}

$source = $source.Replace('$vmClock = [Diagnostics.Stopwatch]::StartNew()', '$vmClock = $lab.Clock')
$source = $source.Replace('[FastCompute.PvLab.Guest]', '[LabViewer]')
$probe = [scriptblock]::Create(($source -replace '\[(?:IO\.(DriveInfo|File|Directory)|Environment)\]', '[LabDisk]'))
$unmocked = $probe.Ast.Find({
    param($node)
    if ($node -is [System.Management.Automation.Language.CommandAst]) {
        $cmd = $node.GetCommandName()
        if ($cmd -in 'Set-StrictMode','Out-Null','Where-Object','Get-ArcDisplayPath','Get-ArcPartition','Get-Budget','Assert-Assignment',
                     'Get-LabVM','Get-CleanupGpu','Assert-CleanupFolders','Remove-LabResources','Watch-Assignment','Read-ChannelProbe','Get-LabImage','Get-VerifiedDisk','Copy-LabDisk','Assert-WorkloadConfiguration',
                     'Assert-LabPicture','Save-LabPicture','Get-StorageDisk','Assert-DesktopHost') { return $false }
        if (!$cmd) { return $true }
        $mock = Get-Command -Name $cmd -ErrorAction SilentlyContinue
        return $mock.CommandType -ne 'Function' -or $mock.ScriptBlock.File -ne $PSCommandPath
    }
    $node -is [System.Management.Automation.Language.TypeExpressionAst] -and
        $node.TypeName.FullName -notin 'LabDisk','LabViewer','IO.Path','IO.FileAttributes','IO.IOException','IO.InvalidDataException','uint16','uint64','decimal','Diagnostics.Stopwatch','guid','WildcardPattern','OperationCanceledException','Text.Encoding','byte[]','Convert','BitConverter','Security.Cryptography.SHA256','IO.BinaryWriter'
}, $true)
if ($unmocked) { throw "Review unmocked lab operation: $($unmocked.Extent.Text)" }

# Keep a full VM teardown test per bad receipt version. Exercise the additional
# field permutations against the same guarded parser without rebooting the mock.
$reader = $probe.Ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Read-ChannelProbe'
}, $true)
. ([scriptblock]::Create($reader.Extent.Text))
function Test-BadReceipt([string]$Version, $Receipt, $Reason = 'valid matching probe report') {
    $RootSha256 = 'b' * 64
    $lab = @{ Case = 'invalid'; Copy = 'probe'; Files = @{ probe = 'disk' }; Workload = $true
              Ticked = $true; Receipt = $Receipt; Events = [Collections.Generic.List[string]]::new() }
    [LabDisk]::State = $lab
    $expected = @{ Nonce = 'a' * 32; Version = $Version; Offset = 352MB }
    Expect-Rejection { Read-ChannelProbe $lab.Copy $expected } $Reason
    if (($lab.Events -join ' ') -ne 'receipt') { throw 'Expected exactly one offline receipt read.' }
}

foreach ($bad in '49', '91', '100', '50.1', "90`n") {
    try { & $probe -Percent $bad } catch [System.Management.Automation.ParameterBindingException] { continue }
    throw "Accepted invalid percentage: $bad"
}
$half = & $probe -Percent 50
if ($half.MaxPartitionCompute -ne 50 -or $half.OptimalPartitionVRAM -ne [uint64]'9223372036854775807') {
    throw 'Requested more than half the driver scale'
}
$configured = 'copy hash vhd new disconnect configure firmware attach check'
$started = "$configured start check"
Test-Boot 'shutdown' "$started remove delete"
Test-Boot 'lost' "$started check stop remove delete" 'assigned GPU partition'
Test-Boot 'whatif' ''
Test-Boot 'mismatch' 'copy hash delete' 'image hash mismatch'
Test-Boot 'mounted' 'copy hash vhd delete' 'standalone, unmounted'
Test-Boot 'denied' 'copy hash vhd new delete' 'Synthetic New-VM denial'
Test-Boot 'disk' 'copy hash vhd new remove delete' 'only the disposable disk'
Test-Boot 'connected' 'copy hash vhd new disconnect remove delete' 'no network adapters'
Test-Boot 'foreign' "$configured remove delete" 'requested GPU'

$enumerated = 'copy hash vhd marker new disconnect configure firmware attach check start check receipt remove delete'
Test-Boot 'shutdown' $enumerated -Channels
Test-Boot 'payloadSize' $enumerated -Channels
Test-Boot 'whatif' '' -Channels
Test-Boot 'shutdown' '' 'driver defaults only' -Channels -Budgeted
foreach ($bad in 'dynamic','badBlock','unknownBlock','badSize','badSector') {
    Test-Boot $bad 'copy hash vhd delete' 'fixed Linux probe' -Channels
}
Test-Boot 'unarmed' 'copy hash vhd marker delete' 'Missing probe marker' -Channels
Test-Boot 'ambiguous' 'copy hash vhd marker delete' 'Ambiguous probe marker' -Channels
foreach ($bad in 'stale','malformed','unwritten') {
    Test-Boot $bad $enumerated 'valid matching probe report' -Channels
}
foreach ($caseName in 'azureArc','azureActive','azureContextError','azureReset','azureWrongId','azureSoftware','azureNoPv','azureAbsent','azureNoChannel') {
    Test-Boot $caseName $enumerated -Channels
}
foreach ($bad in 'azureNoSecureBoot','azureBadResult','azureWrongVersion','azureBadState','azureDoubleStatus') {
    Test-Boot $bad $enumerated 'valid matching probe report' -Channels
}
foreach ($bad in 'azureNoNode','azureForgedActive','azureMissingChannelActive') {
    Test-Boot $bad $enumerated 'Inconsistent DXG' -Channels
}

$arc = "FCPV3:$('a' * 32):6.6.165.1-1.azl3:1:1:1:1:0:1:1:1:id-00008086-00007d55-000020a1:active"
$computed = "${arc}:d3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5"
$motion = "${computed}:motion-3"
$pair = 'copy hash vhd marker copyRoot hashRoot vhdRoot'
$twoDisks = "$pair new root disconnect configure firmware"
$running = "$twoDisks attach check start check"
$finished = "$running check receipt remove delete deleteRoot"
Test-Boot 'whatif' '' -Workload
Test-Boot 'shutdown' $finished -Workload -Receipt $motion
Test-Boot 'payloadSize' $finished -Workload -Receipt $motion
Test-Boot 'shutdown' '' 'driver defaults only' -Workload -Budgeted
Test-Boot 'manualRoot' '' 'only with -Boot -ChannelProbe' -Workload
Test-Boot 'sameHash' '' 'distinct -RootSha256' -Workload
Test-Boot 'notLocalTemp' '' 'hash-named files' -Workload
Test-Boot 'network' '' 'fixed NTFS' -Workload
Test-Boot 'space' '' 'space for all disposable' -Workload
foreach ($caseName in 'rootLink','bootLink','rootHardLink','cloud','junction') {
    Test-Boot $caseName '' 'unlinked local|outside OneDrive' -Workload
}
Test-Boot 'withoutRoot' 'copy hash vhd marker delete' 'Unexpected probe image length' -Workload
Test-Boot 'legacyRoot' 'copy hash vhd marker delete' 'v3 or v4 workload probe or v5 viewer requires' -Workload
Test-Boot 'oversize' 'copy hash vhd marker delete' 'Unexpected probe image length' -Workload
Test-Boot 'smallBoot' 'copy hash vhd marker delete' 'probe size' -Workload
Test-Boot 'lateLink' 'copy hash vhd marker delete' 'unlinked local' -Workload
Test-Boot 'lateSize' 'copy hash vhd marker delete' 'root image size' -Workload
Test-Boot 'copyFailed' 'copy hash vhd marker copyRoot delete' 'Synthetic root copy failure' -Workload
Test-Boot 'rootMismatch' 'copy hash vhd marker copyRoot hashRoot delete deleteRoot' 'image hash mismatch' -Workload
foreach ($caseName in 'rootMounted','rootParent','rootFormat','rootType','rootSize','rootBlock','rootSector') {
    Test-Boot $caseName "$pair delete deleteRoot" 'standalone, unmounted|dynamic Ubuntu root' -Workload
}
Test-Boot 'denied' "$pair new delete deleteRoot" 'Synthetic New-VM denial' -Workload
foreach ($caseName in 'bootSlot','rootSlot','rootController','rootOriginal','rootForeign','thirdDisk','firmwareOff') {
    Test-Boot $caseName "$twoDisks remove delete deleteRoot" 'SCSI 0:|exactly 2|Secure Boot configuration' -Workload
}
Test-Boot 'lateSwap' "$running remove delete deleteRoot" 'SCSI 0:1' -Workload
Test-Boot 'lateNic' "$running remove delete deleteRoot" 'no network adapters' -Workload
Test-Boot 'displaylost' "$running check remove delete deleteRoot" 'active Intel Arc' -Workload
Test-Boot 'lost' "$running check stop remove delete deleteRoot" 'assigned GPU partition' -Workload

foreach ($stage in 'no-arc','mount-failed','guest-failed','runtime-failed','display-failed','context-failed','renderer-failed','compute-failed') {
    Test-Boot 'failed' $finished "workload failed: $stage\." -Workload -Receipt "${arc}:$stage"
}
Test-BadReceipt 3 "${arc}:guest-exit-255" 'workload failed: guest-exit-255\.'
Test-BadReceipt 3 "${arc}:guest-signal-64" 'workload failed: guest-signal-64\.'
Test-Boot 'failed' $finished 'workload failed: no-arc\.' -Workload -Receipt ($arc.Replace(':active', ':state-2:no-arc'))
foreach ($stage in 'render-failed','display-failed') {
    Test-Boot 'partial' $finished "Graphics failed: $stage\." -Workload -Receipt "${computed}:$stage"
}
$invalid = @{
    'FCPV3' = 'FCPV2'; ('a' * 32) = ('b' * 32); '6.6.165.1' = '6.6.165.2'
    ':1:1:1:1:0:1:1:1:' = ':0:1:1:1:0:1:1:1:',':1:0:1:1:0:1:1:1:',':1:1:0:1:0:1:1:1:',':1:1:1:0:0:1:1:1:',
                         ':1:1:1:1:0:0:1:1:',':1:1:1:1:0:1:0:1:',':1:1:1:1:0:1:1:0:'
    '8086' = '1414'; '7d55' = '7d54'; '20a1' = '20a5','2021','28a1'
    ':active' = '',':context-error-22',':state-2',':no-context',':active:active'
    'd3d12-arc' = 'llvmpipe','D3D12-ARC'; '65536' = '65535','065536'; '77ea52ae' = '77ea52af'
    'motion-3' = 'motion-2','motion-3:extra',"motion-3`n","motion-3`0x",'compute-failed'
}
foreach ($field in $invalid.Keys) {
    foreach ($replacement in $invalid[$field]) {
        Test-BadReceipt 3 ($motion.Replace($field, $replacement)) 'valid matching probe report|Inconsistent DXG'
    }
}
foreach ($bad in $arc,$computed,"${arc}:render-failed","${arc}:display-failed:motion-3") {
    Test-Boot 'invalid' $finished 'valid matching probe report' -Workload -Receipt $bad
}

function Pixel-Digest([byte[]]$Pixels) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($hash.ComputeHash($Pixels)).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
$background = [byte[]](55,31,17,255)
$sheet = [byte[]]($background * (640 * 400))
foreach ($point in @(
    @(32,179,23,242,227), @(27,15,43,64,92), @(160,179,255,173,31),
    @(480,179,23,242,227), @(347,15,255,173,31), @(373,15,255,173,31), @(399,15,43,64,92),
    @(288,251,99,255,148), @(79,215,255,173,31), @(290,215,99,255,148),
    @(480,244,255,233,215), @(529,259,49,32,50), @(340,345,163,73,62)
)) {
    $x,$y,$r,$g,$b = $point
    [Array]::Copy([byte[]]($b,$g,$r,255), 0, $sheet, (640 * $y + $x) * 4, 4)
}
$v4 = $motion.Replace('FCPV3', 'FCPV4')
$game = "${v4}:circuit-21-3:orbit-320x200:"
$complete = $game + (Pixel-Digest $sheet)
Test-Boot 'whatif' '' -Workload -GameRender
Test-Boot 'withoutRoot' '' 'needs both' -Workload -GameRender
Test-Boot 'noGameConsent' 'copy hash vhd marker delete' 'must be selected together' -Workload
Test-Boot 'v3Only' 'copy hash vhd marker delete' 'must be selected together' -Workload -GameRender
Test-Boot 'shutdown' "$finished picture" -Workload -GameRender -Receipt $complete -Pixels $sheet
Test-Boot 'shortImage' $finished 'Incomplete guest picture' -Workload -GameRender -Receipt $complete -Pixels $sheet
foreach ($stage in 'game-failed','scene-failed','evidence-failed') {
    Test-Boot 'partial' $finished "Guest trial failed: $stage\." -Workload -GameRender -Receipt "${v4}:$stage"
}
Test-Boot 'invalid' $finished 'valid matching probe report' -Workload -GameRender -Receipt $motion
foreach ($bad in $v4,$game,$complete.Replace('21-3', '21-2'),$complete.Replace('320x200','319x200'),
                 $complete.Replace(('a' * 32), ('b' * 32)),$complete.Replace('d3d12-arc','llvmpipe'),"${complete}:extra") {
    Test-BadReceipt 4 $bad
}
$changed = $sheet.Clone()
$changed[0] = 1
Test-Boot 'corrupt' $finished 'picture hash mismatch' -Workload -GameRender -Receipt $complete -Pixels $changed
foreach ($offset in (4 * (640 * 345 + 340)),(4 * (640 * 179 + 480))) {
    $changed = $sheet.Clone()
    [Array]::Copy($background, 0, $changed, $offset, 4)
    Test-Boot 'missingContent' $finished 'picture is missing' -Workload -GameRender -Receipt ($game + (Pixel-Digest $changed)) -Pixels $changed
}
foreach ($caseName in 'unsetPadding','blankRow') {
    $changed = $sheet.Clone()
    if ($caseName -eq 'unsetPadding') { $changed[-1] = 0 }
    else { [Array]::Copy([byte[]]((0,0,0,255) * 320), 0, $changed, $changed.Length - 1280, 1280) }
    Test-Boot $caseName $finished 'Incomplete guest picture' -Workload -GameRender -Receipt ($game + (Pixel-Digest $changed)) -Pixels $changed
}

$v5 = $motion.Replace('FCPV3', 'FCPV5')
$viewerGame = "${v5}:pointer-32-142:circuit-19-3:orbit-320x200:"
$viewerReceipt = $viewerGame + (Pixel-Digest $sheet)
$viewerConfigured = "$pair prepare new root disconnect configure firmware attach check"
$viewerRunning = "$viewerConfigured register start check poll"
$viewerEnd = 'viewerStop remove delete deleteRoot'
$viewerRead = "$viewerRunning check receipt"
$viewerRejected = "$viewerRead $viewerEnd"
$viewerVerified = "$viewerRead cut $viewerEnd"
Test-Boot 'whatif' '' -Workload -Viewer
Test-Boot 'withoutRoot' '' 'viewer needs both hashes' -Workload -Viewer
Test-Boot 'mixedInput' '' 'cannot use guest-scripted input' -Workload -Viewer -GameRender
Test-Boot 'noViewerConsent' 'copy hash vhd marker delete' 'v5 image and the live renter viewer' -Workload
Test-Boot 'noViewerConsent' 'copy hash vhd marker delete' 'v5 image and the live renter viewer' -Workload -GameRender
foreach ($caseName in 'v3Only','noGameConsent') {
    Test-Boot $caseName 'copy hash vhd marker viewerStop delete' 'v5 image and the live renter viewer' -Workload -Viewer
}
Test-Boot 'rootMismatch' 'copy hash vhd marker copyRoot hashRoot viewerStop delete deleteRoot' 'image hash mismatch' -Workload -Viewer
Test-Boot 'prepareFailed' "$pair prepare viewerStop delete deleteRoot" 'Synthetic viewer preparation failure' -Workload -Viewer
Test-Boot 'denied' "$pair prepare new viewerStop delete deleteRoot" 'Synthetic New-VM denial' -Workload -Viewer
Test-Boot 'registerFailed' "$viewerConfigured register $viewerEnd" 'Synthetic viewer registration failure' -Workload -Viewer
Test-Boot 'pollFailed' "$viewerRunning viewerStop stop remove delete deleteRoot" 'Synthetic viewer poll failure' -Workload -Viewer
Test-Boot 'lost' "$viewerRunning check viewerStop stop remove delete deleteRoot" 'assigned GPU partition' -Workload -Viewer
Test-Boot 'lateNic' "$viewerRunning $viewerEnd" 'no network adapters' -Workload -Viewer
Test-Boot 'cutFailed' $viewerVerified 'Synthetic viewer lease still open' -Workload -Viewer -Receipt $viewerReceipt -Pixels $sheet
Test-Boot 'viewerStopFailed' $viewerVerified 'Synthetic viewer cleanup failure' -Workload -Viewer -Receipt $viewerReceipt -Pixels $sheet
Test-Boot 'twoPolls' "$viewerRunning check poll check receipt cut $viewerEnd picture clean" -Workload -Viewer -Receipt $viewerReceipt -Pixels $sheet
foreach ($click in '24-134','40-150') {
    Test-Boot 'shutdown' "$viewerVerified picture clean" -Workload -Viewer -Receipt ($viewerReceipt.Replace('32-142', $click)) -Pixels $sheet
}
foreach ($stage in 'viewer-failed','game-failed','scene-failed','evidence-failed') {
    Test-Boot 'partial' $viewerRejected "Guest trial failed: $stage\." -Workload -Viewer -Receipt "${v5}:$stage"
}
foreach ($bad in $viewerReceipt,$viewerReceipt.Replace('FCPV5','FCPV4')) {
    Test-Boot 'invalid' $finished 'valid matching probe report' -Workload -GameRender -Receipt $bad
}
Test-Boot 'invalid' $viewerRejected 'valid matching probe report' -Workload -Viewer -Receipt $complete
foreach ($bad in $complete.Replace('FCPV4','FCPV5'),$viewerReceipt.Replace('FCPV5','FCPV4'),
                 $viewerReceipt.Replace('pointer-32-142:',''),$viewerReceipt.Replace('19-3','21-3'),$viewerReceipt.Replace('19-3','19-2'),
                 $viewerReceipt.Replace('320x200','319x200'),$viewerReceipt.Replace(('a' * 32), ('b' * 32)),"${viewerReceipt}:extra") {
    Test-BadReceipt 5 $bad
}
foreach ($click in '23-142','41-142','32-133','32-151','032-142') {
    Test-BadReceipt 5 ($viewerReceipt.Replace('32-142', $click))
}
Test-Boot 'shortImage' $viewerRejected 'Incomplete guest picture' -Workload -Viewer -Receipt $viewerReceipt -Pixels $sheet
$changed = $sheet.Clone()
[Array]::Copy($background, 0, $changed, (4 * (640 * 179 + 480)), 4)
Test-Boot 'corrupt' $viewerRejected 'picture hash mismatch' -Workload -Viewer -Receipt $viewerReceipt -Pixels $changed
Test-Boot 'missingContent' $viewerRejected 'picture is missing' -Workload -Viewer -Receipt ($viewerGame + (Pixel-Digest $changed)) -Pixels $changed

$v6 = $arc.Replace('FCPV3','FCPV6')
$desktopReceipt = "${v6}:desktop-closed"
$noGpuEnd = 'viewerStop remove delete deleteRoot'
$viewerEnd = 'viewerStop detach remove delete deleteRoot'
$viewerRejected = "$viewerRead $viewerEnd"
$viewerVerified = "$viewerRead cut $viewerEnd"
$dualPrepared = "$pair storageDisk prepare"
$dualVm = "$dualPrepared new root storage disconnect configure firmware"
$dualRunning = "$dualVm attach check register start check poll"
$dualEnd = "$viewerEnd deleteStorage"
$dualSuccess = "$dualRunning check receipt cut"
$gnomeReceipt = "${desktopReceipt}:$('c' * 64):gnome:4:8:48"
$xfceReceipt = "${desktopReceipt}:$('b' * 64):xfce:4:8:48"
$serverReceipt = "${desktopReceipt}:$('b' * 64):server:4:8:48"
Test-Boot 'shutdown' "$dualSuccess $dualEnd" -Choice gnome -Receipt $gnomeReceipt
Test-Boot 'shutdown' "$dualSuccess $dualEnd" -Choice xfce -Receipt $xfceReceipt
Test-Boot 'shutdown' "$dualSuccess $dualEnd" -Choice server -Receipt $serverReceipt
Test-Boot 'invalid' "$dualRunning check receipt $dualEnd" 'valid matching probe report' -Choice server -Receipt $xfceReceipt -FailureStage report-invalid
Test-Boot 'directConfig' "$dualSuccess $dualEnd" -Choice gnome -Receipt $gnomeReceipt
Test-Boot 'folderLate' "$dualSuccess $dualEnd" -Choice server -Receipt $serverReceipt
Test-Boot 'folderLocked' "$dualSuccess $dualEnd" 'Synthetic VM folder lock' -Choice gnome -Receipt $gnomeReceipt -HeldStep folder-remove-failed
Test-Boot 'folderRelinked' "$dualSuccess $dualEnd" 'Unexpected link' -Choice server -Receipt $serverReceipt -HeldStep folder-remove-failed
Test-Boot 'foreignVmFolder' "$dualSuccess $dualEnd" 'nonempty directory' -Choice server -Receipt $serverReceipt -HeldStep folder-remove-failed
Test-Boot 'linkedConfig' "$dualSuccess viewerStop detach remove" 'Unexpected link' -Choice gnome -Receipt $gnomeReceipt -HeldStep folder-remove-failed
Test-Boot 'unexpectedFile' "$dualSuccess $dualEnd" 'nonempty directory' -Choice xfce -Receipt $xfceReceipt -HeldStep folder-remove-failed
Test-Boot 'wrongSelection' '' 'does not match the approved worker' -Choice gnome
Test-Boot 'noStorage' '' 'together' -Choice xfce
Test-Boot 'noRental' '' 'together' -Choice gnome
Test-Boot 'partitionDenied' '' 'Synthetic partition query denial' -Choice gnome
Test-Boot 'noPartition' '' 'did not list exactly one partitionable GPU' -Choice xfce
Test-Boot 'computeStopped' '' 'compute service is not running' -Choice gnome
Test-Boot 'computeDenied' '' 'Synthetic compute service query denial' -Choice xfce -FailureStage host-check-failed
Test-Boot 'existingFolder' '' 'Synthetic work folder already exists' -Choice server -FailureStage probe-prepare-failed -HeldStep verify-failed
Test-Boot 'partialVM' "$dualPrepared new viewerStop" 'Synthetic New-VM denial' -Choice gnome -FailureStage vm-setup-failed -HeldStep verify-failed
Test-Boot 'denied' "$dualPrepared new viewerStop delete deleteRoot deleteStorage" 'Synthetic New-VM denial' -Choice server -FailureStage vm-setup-failed
Test-Boot 'computeLost' "$pair viewerStop delete deleteRoot" 'Synthetic compute service query denial' -Choice gnome
Test-Boot 'storageSpace' '' 'space for all disposable' -Choice gnome
Test-Boot 'declined' '' 'Test cancelled' -Choice gnome
Test-Boot 'lateUac' '' 'Test cancelled' -Choice server
Test-Boot 'rootMismatch' 'copy hash vhd marker copyRoot hashRoot deleteRoot viewerStop delete' 'image hash mismatch' -Choice gnome
Test-Boot 'xfceRoot' "$pair viewerStop delete deleteRoot" 'dynamic Ubuntu root' -Choice gnome
Test-Boot 'lateCapacity' "$pair viewerStop delete deleteRoot" 'cores or memory' -Choice xfce
Test-Boot 'storageDenied' "$pair storageDisk viewerStop delete deleteRoot" 'Synthetic storage denial' -Choice gnome
Test-Boot 'storageWrongSize' "$pair storageDisk viewerStop delete deleteRoot deleteStorage" 'storage size' -Choice xfce
Test-Boot 'abortPrepared' "$dualPrepared viewerStop delete deleteRoot deleteStorage" 'disconnected during startup' -Choice gnome
Test-Boot 'storageMissing' "$dualVm $noGpuEnd deleteStorage" 'exactly 3' -Choice gnome
Test-Boot 'storageForeign' "$dualVm $noGpuEnd deleteStorage" 'SCSI 0:2' -Choice gnome
Test-Boot 'storageSwap' "$dualRunning $dualEnd" 'SCSI 0:2' -Choice xfce
Test-Boot 'storageResized' "$dualRunning $dualEnd" 'storage size changed' -Choice gnome
Test-Boot 'lateFolder' "$dualRunning $dualEnd" 'outside the private rental folder' -Choice gnome
Test-Boot 'changedLayout' "$dualRunning $dualEnd" 'configuration changed' -Choice xfce
Test-Boot 'storageReplaced' "$dualSuccess viewerStop detach remove" 'Could not remove disposable' -Choice gnome -Receipt $gnomeReceipt -HeldStep disk-remove-failed
Test-Boot 'cleanupForeign' $dualRunning 'Synthetic viewer poll failure' -Choice gnome -FailureStage host-link-failed -HeldStep stop-failed -RetainVm
foreach ($caseName in 'lateCPU','lateRam') {
    Test-Boot $caseName "$dualRunning $dualEnd" 'desktop VM configuration' -Choice gnome
}
foreach ($bad in $desktopReceipt,$xfceReceipt,$gnomeReceipt.Replace(':8:48',':6:48')) {
    Test-Boot 'invalid' "$dualRunning check receipt $dualEnd" 'valid matching probe report' -Choice gnome -Receipt $bad
}
Test-Boot 'failed' "$dualRunning check receipt $dualEnd" 'GPU-PV desktop failed: gnome-failed' -Choice gnome -Receipt "${v6}:gnome-failed"
# The socket can close before the guest finishes syncing the report and starts to power off.
foreach ($caseName in 'pollPoweroff','pollAtDeadline') {
    Test-Boot $caseName "$dualRunning check receipt $dualEnd" 'GPU-PV desktop failed: guest-failed' -Choice gnome -Receipt "${v6}:guest-failed" -FailureStage guest-failed
    Test-Boot $caseName "$dualRunning check receipt $dualEnd" 'Synthetic viewer poll failure' -Choice gnome -Receipt $gnomeReceipt -FailureStage host-link-failed
}
Test-Boot 'pollPoweroff' "$dualRunning check receipt $dualEnd" 'valid matching probe report' -Choice gnome -Receipt $xfceReceipt -FailureStage report-invalid
Test-Boot 'offAtDeadline' "$dualRunning check receipt $dualEnd" 'GPU-PV desktop failed: guest-failed' -Choice xfce -Receipt "${v6}:guest-failed" -FailureStage guest-failed
Test-Boot 'offAtDeadline' "$dualRunning check receipt $dualEnd" 'Lab time expired' -Choice xfce -Receipt $xfceReceipt -FailureStage connect-timeout
$guestError = @{ Choice = 'server'; Reason = 'GPU-PV desktop failed: guest-exit-137\.'; Receipt = "${v6}:guest-exit-137"; FailureStage = 'guest-exit-137' }
foreach ($caseName in 'withHealth','healthReadError','diskBusy','vmQueryBusy','vmQueryAfterStop','gpuQueryBusy') {
    Test-Boot $caseName "$dualRunning check receipt $dualEnd" @guestError
}
Test-Boot 'vmQueryFailed' "$dualRunning check receipt" @guestError -HeldStep stop-failed -RetainVm
Test-Boot 'vmChangedAfterStop' "$dualRunning check receipt viewerStop" @guestError -HeldStep gpu-remove-failed -RetainVm
Test-Boot 'gpuQueryFailed' "$dualRunning check receipt viewerStop" @guestError -HeldStep gpu-remove-failed -RetainVm
Test-Boot 'gpuChanged' "$dualRunning check receipt viewerStop" @guestError -HeldStep gpu-remove-failed -RetainVm
Test-Boot 'gpuReplaced' "$dualRunning check receipt viewerStop detach" @guestError -HeldStep gpu-remove-failed -RetainVm
Test-Boot 'vmBusy' "$dualRunning check receipt viewerStop detach remove remove delete deleteRoot deleteStorage" @guestError
Test-Boot 'gpuStuck' "$dualRunning check receipt viewerStop detach detach detach detach detach" @guestError -HeldStep gpu-remove-failed -RetainVm
Test-Boot 'removeDenied' "$dualRunning check receipt viewerStop detach remove remove remove remove remove" @guestError -HeldStep vm-remove-failed -RetainVm
Test-Boot 'viewerStopFailed' "$dualRunning check receipt viewerStop" @guestError -HeldStep service-remove-failed -RetainVm
Test-Boot 'diskLocked' "$dualRunning check receipt viewerStop detach remove" @guestError -HeldStep disk-remove-failed
Test-Boot 'unexpectedFile' "$dualRunning check receipt $dualEnd" @guestError -HeldStep folder-remove-failed
Test-Boot 'failed' "$dualRunning check receipt $dualEnd" 'GPU-PV desktop failed: guest-signal-64\.' -Choice server -Receipt "${v6}:guest-signal-64" -FailureStage guest-signal-64
foreach ($stage in 'guest-exit-1','guest-exit-99','guest-exit-100','guest-exit-249','guest-exit-250','guest-exit-255',
                   'guest-signal-1','guest-signal-10','guest-signal-59','guest-signal-60','guest-signal-64') {
    Test-BadReceipt 6 "${v6}:$stage" "\AGPU-PV desktop failed: $stage\.\z"
}
foreach ($stage in 'guest-exit-0','guest-exit-01','guest-exit-256','guest-exit-999','guest-signal-0','guest-signal-01','guest-signal-65','guest-signal-100') {
    Test-BadReceipt 6 "${v6}:$stage"
}
Test-Boot 'shutdown' $viewerVerified -Desktop -Receipt $desktopReceipt
Test-Boot 'longDesktop' "$viewerRunning check poll check receipt cut $viewerEnd" -Desktop -Receipt $desktopReceipt
Test-Boot 'waiting' "$viewerRunning stop $viewerEnd" 'Lab time expired' -Desktop
Test-Boot 'offBeforeLink' $viewerRejected 'GPU-PV desktop failed: arc-failed' -Desktop -Receipt "${v6}:arc-failed"
Test-Boot 'offBeforeLink' $viewerVerified 'No completed GPU-PV viewer link' -Desktop -Receipt $desktopReceipt
Test-Boot 'longDesktop' "$viewerRunning viewerStop stop remove delete deleteRoot" 'Lab time expired' -Workload -Viewer
Test-Boot 'stopping' $viewerVerified -Desktop -Receipt $desktopReceipt
Test-Boot 'stopping' $viewerRejected 'GPU-PV desktop failed: terminal-failed' -Desktop -Receipt "${v6}:terminal-failed"
Test-Boot 'stoppingNic' "$viewerRunning $viewerEnd" 'no network adapters' -Desktop -Receipt $desktopReceipt
Test-Boot 'stuckStopping' $viewerRunning 'did not finish shutting down' -Desktop -RetainVm -HeldStep stop-failed
foreach ($caseName in 'cleanupRace','cleanupOff') {
    Test-Boot $caseName "$viewerRunning stop $viewerEnd" 'Synthetic viewer poll failure' -Desktop
}
foreach ($caseName in 'cleanupMissing','cleanupDuplicate','cleanupForeign') {
    Test-Boot $caseName $viewerRunning 'Synthetic viewer poll failure' -Desktop -RetainVm -HeldStep stop-failed
}
foreach ($caseName in 'cleanupNoEffect','cleanupBusy') {
    Test-Boot $caseName "$viewerRunning stop stop stop stop stop" 'Synthetic viewer poll failure' -Desktop -RetainVm -HeldStep stop-failed
}
Test-Boot 'cleanupDenied' "$viewerRunning stop" 'Synthetic viewer poll failure' -Desktop -RetainVm -HeldStep stop-failed
Test-Boot 'declined' '' 'Test cancelled' -Desktop
Test-Boot 'noConsent' '' 'confirmed private desktop worker' -Desktop
Test-Boot 'notLocalTemp' '' 'Wrong desktop candidate path' -Desktop
Test-Boot 'rootLink' '' 'unlinked local' -Desktop
Test-Boot 'oldMarker' 'copy hash vhd marker viewerStop delete' 'matching v6 image' -Desktop
Test-Boot 'desktopMarker' 'copy hash vhd marker viewerStop delete' 'matching v6 image' -Workload -Viewer
Test-Boot 'probeMismatch' 'copy hash delete viewerStop' 'image hash mismatch' -Desktop
Test-Boot 'rootMismatch' 'copy hash vhd marker copyRoot hashRoot deleteRoot viewerStop delete' 'image hash mismatch' -Desktop
Test-Boot 'abortPrompt' '' 'disconnected during startup' -Desktop
Test-Boot 'abortPrepared' "$pair prepare viewerStop delete deleteRoot" 'disconnected during startup' -Desktop
Test-Boot 'abortRegistered' "$viewerConfigured register $viewerEnd" 'disconnected during startup' -Desktop
Test-Boot 'pollFailed' "$viewerRunning stop $viewerEnd" 'Synthetic viewer poll failure' -Desktop
Test-Boot 'extraDVD' "$pair prepare new root disconnect configure firmware $noGpuEnd" 'desktop VM configuration' -Desktop
Test-Boot 'firmwareOff' "$pair prepare new root disconnect configure firmware $noGpuEnd" 'Secure Boot configuration' -Desktop
Test-Boot 'lateCPU' "$viewerRunning $viewerEnd" 'desktop VM configuration' -Desktop
Test-Boot 'lateNic' "$viewerRunning $viewerEnd" 'no network adapters' -Desktop
Test-Boot 'lateSwap' "$viewerRunning $viewerEnd" 'SCSI 0:1' -Desktop
Test-Boot 'lost' "$viewerRunning check stop $viewerEnd" 'assigned GPU partition' -Desktop
Test-Boot 'keyLeft' $viewerRejected 'key sector was not cleared' -Desktop -Receipt $desktopReceipt
Test-Boot 'cutFailed' $viewerVerified 'Synthetic viewer lease still open' -Desktop -Receipt $desktopReceipt
Test-Boot 'viewerStopFailed' "$viewerRead cut viewerStop" 'Synthetic viewer cleanup failure' -Desktop -Receipt $desktopReceipt -FailureStage cleanup-failed -HeldStep service-remove-failed -RetainVm
Test-Boot 'invalid' $viewerRejected 'valid matching probe report' -Desktop -Receipt $viewerReceipt
foreach ($stage in 'mount-failed','guest-failed','arc-failed','display-failed','glx-failed','xfce-failed','terminal-failed','link-failed') {
    Test-Boot 'failed' $viewerRejected "\AGPU-PV desktop failed: $stage\.\z" -Desktop -Receipt "${v6}:$stage"
    Test-Boot 'keyLeft' $viewerRejected 'key sector was not cleared' -Desktop -Receipt "${v6}:$stage"
    Test-BadReceipt 6 ($v6.Replace(':active', ":state-2:$stage")) 'No active paravirtualized'
    Test-BadReceipt 6 ($v6.Replace('FCPV6','FCPV5') + ":$stage")
    Test-BadReceipt 6 ($v6.Replace(('a' * 32), ('b' * 32)) + ":$stage")
    Test-BadReceipt 6 "${v6}:${stage}:extra"
}
$noArc = $v6.Replace(':active', ':state-2:no-arc')
Test-Boot 'failed' $viewerRejected '\AGPU-PV desktop failed: no-arc\.\z' -Desktop -Receipt $noArc -FailureStage no-arc
$probeFailed = $v6.Replace('id-00008086-00007d55-000020a1:active', 'probe-failed:no-arc')
Test-Boot 'offBeforeLink' "$dualRunning check receipt $dualEnd" '\AGPU-PV desktop failed: probe-failed\.\z' -Choice xfce -Receipt $probeFailed -FailureStage probe-failed
Test-Boot 'offBeforeLink' $viewerRejected 'desktop failed: probe-failed' -Desktop -Receipt ($probeFailed.Replace(':1:probe-failed', ':0:probe-failed')) -FailureStage probe-failed
Test-Boot 'keyLeft' $viewerRejected 'key sector was not cleared' -Desktop -Receipt $probeFailed -FailureStage key-clear-failed
Test-Boot 'failed' $viewerRejected 'desktop failed: no-arc' -Desktop -Receipt ($probeFailed.Replace('probe-failed','open-2')) -FailureStage no-arc
foreach ($bad in "${v6}:probe-failed", "${probeFailed}:extra", $probeFailed.Replace(('a' * 32), ('b' * 32)),
    $probeFailed.Replace(':no-arc', ':guest-failed'), $probeFailed.Replace(':no-arc', ':desktop-closed')) {
    Test-BadReceipt 6 $bad 'valid matching probe report|No active paravirtualized'
}
Test-BadReceipt 6 "${v6}:no-arc" 'Inconsistent DXG'
foreach ($bad in "${v6}:guest-failed:extra", "${v6}:guest-failed`n", "${v6}:GUEST-FAILED", "${v6}:runtime-failed",
    "${v6}:not-a-status", $noArc.Replace('FCPV6','FCPV5'), $noArc.Replace(('a' * 32), ('b' * 32)),
    ($v6.Replace('7d55','7d54') + ':mount-failed'), "${desktopReceipt}:extra",
    $desktopReceipt.Replace(('a' * 32), ('b' * 32)), $desktopReceipt.Replace('azl3','azl4'), $desktopReceipt.Replace('20a1','20a5'),
    $desktopReceipt.Replace('active','state-2'), $desktopReceipt.Replace(':1:1:id',':0:1:id')) {
    Test-BadReceipt 6 $bad 'valid matching probe report|Inconsistent DXG|No active paravirtualized'
}

$disklessStart = 'new disconnect configure attach check start check'
Test-Boot 'whatif' '' -Diskless
Test-Boot 'disk' 'new remove' 'diskless' -Diskless
Test-Boot 'lost' "$disklessStart check stop remove" 'assigned GPU partition' -Diskless
Test-Boot 'shutdown' "$disklessStart check remove" 'assigned GPU partition' -Diskless
Test-Boot 'displaylost' "$disklessStart check stop remove" 'active Intel Arc' -Diskless
Test-Boot 'inactive' "$disklessStart check stop remove" 'active Intel Arc' -Diskless
Test-Boot 'idle' "$disklessStart check stop remove" 'Compute allocation' -Diskless -Budgeted
Test-Boot 'assigned' "$disklessStart check stop remove" -Diskless
Test-Boot 'lingering' "$disklessStart check stop remove" 'still registered' -Diskless

# Match the 8086:7d55 report including the non-numeric encoder capacity. Use actual UInt64s, never JSON doubles.
$normal = $gpu.Clone()
foreach ($resource in 'Compute', 'VRAM', 'Encode', 'Decode') {
    $n = if ($resource -eq 'Encode') { [uint64]::MaxValue } else { [uint64]1000000000 }
    $gpu["MinPartition$resource"] = [uint64]0
    foreach ($prefix in 'Total', 'Available', 'OptimalPartition', 'MaxPartition') { $gpu["$prefix$resource"] = $n }
}
foreach ($pct in 50, 73, 90) {
    $plan = & $probe -Percent $pct
    if ($plan.PSObject.Properties.Name -match 'Encode$') { throw 'Unexpected encoder budget' }
    foreach ($kind in 'Compute', 'VRAM', 'Decode') {
        if ($plan."MinPartition$kind" -ne 0 -or $plan."MaxPartition$kind" -ne $pct * 10000000 -or
            $plan."OptimalPartition$kind" -ne $plan."MaxPartition$kind") { throw "Wrong Arc $kind budget" }
    }
}
Test-Boot 'assigned' "$disklessStart check stop remove" -Diskless
Test-Boot 'shutdown' "$started remove delete"
Test-Boot 'assigned' '' 'explicit -Percent' -Diskless -AllowEncode
Test-Boot 'assigned' '' 'AllowDriverManagedEncode' -Diskless -Budgeted
Test-Boot 'shutdown' '' 'AllowDriverManagedEncode' -Budgeted
Test-Boot 'assigned' "$disklessStart check stop remove" -Diskless -Budgeted -AllowEncode
Test-Boot 'shutdown' "$started remove delete" -Budgeted -AllowEncode
$gpu.OptimalPartitionEncode = '18446744073709551615'
Expect-Rejection { & $probe -Percent 50 } 'Unknown Encode'
$gpu = $normal
$gpu.PartitionCount = [uint16]16
Expect-Rejection { & $probe } 'partition count'
$gpu.PartitionCount = [uint16]32

function Get-VMGpuPartitionAdapter { [pscustomobject]$reply }
$null = . $probe -Percent 90
if ($budget.MaxPartitionCompute -ne 90 -or $budget.MaxPartitionVRAM -ne [uint64]'16602069666338596452') {
    throw 'Did not round down independently on the two driver scales'
}
$testVm = @{ Id = 'lab'; Name = 'Test'; State = 'Running' }
$reply = $budget.Clone()
$reply.VMId = $testVm.Id
$reply.InstancePath = $gpu.Name
$reply.PartitionId = [uint64]0
foreach ($resource in 'Compute', 'VRAM', 'Encode', 'Decode') {
    $reply["CurrentPartition$resource"] = $budget["MaxPartition$resource"]
}
$check = { Assert-Assignment $testVm $gpu $budget -Running }
if ((& $check) -ne 0) { throw 'Partition zero is a valid assignment.' }
function Get-VM($Id) {
    if ($Id -ne $testVm.Id) { throw 'Wrong VM' }
    $sample.Count++
    if ($sample.Count -eq 2) { & $sample.Change }
    if ($sample.Count -gt 2) { throw 'Missed the change' }
    $testVm
}
function Get-VMNetworkAdapter { if ($sample['Network']) { 'nic' } }
function Start-Sleep {}
$watch = { Watch-Assignment $testVm.Id $testVm.Name $gpu $budget }
$sample = @{ Count = 0; Change = { $reply.PartitionId = [uint64]1 } }
Expect-Rejection $watch 'partition changed'
$sample = @{ Count = 0; Change = { $sample.Network = $true } }
Expect-Rejection $watch 'no network adapters'
$sample = @{ Count = 0; Change = { $reply.CurrentPartitionCompute = [uint64]91 } }
Expect-Rejection $watch 'Compute allocation'
$reply.CurrentPartitionCompute = [uint64]90
$sample = @{ Count = 0; Change = { $testVm.State = 'Off' } }
& $watch
$testVm.State = 'Running'
$reply.CurrentPartitionCompute = [uint64]91
Expect-Rejection $check 'Compute allocation'
$reply.CurrentPartitionCompute = [uint64]0
Expect-Rejection $check 'Compute allocation'
$reply.CurrentPartitionCompute = '90'
Expect-Rejection $check 'Compute allocation'
$reply.CurrentPartitionCompute = [uint64]90
$reply.PartitionId = '0'
Expect-Rejection $check 'assigned GPU partition'
$reply.PartitionId = $null
Expect-Rejection $check 'assigned GPU partition'
$reply.PartitionId = [uint64]32
if ((& $check) -ne 32) { throw 'Do not treat a partition ID as a zero-based index.' }
$reply.PartitionId = [uint64]65535
Expect-Rejection $check 'assigned GPU partition'
$reply.MaxPartitionVRAM = [uint64]1
Expect-Rejection $check 'changed MaxPartitionVRAM'
$reply.InstancePath += '1'
Expect-Rejection $check 'requested GPU'

$gpu.AvailableCompute = [uint64]49
Expect-Rejection { & $probe -Percent 50 } 'Compute budget'
$gpu.AvailableCompute = $gpu.TotalCompute
$gpu.TotalEncode = [uint64]::MaxValue
Expect-Rejection { & $probe -Percent 50 } 'Unknown Encode'
$instance += '1'
Expect-Rejection { & $probe } 'partitionable GPU'
'Mocked GPU-PV boot, cleanup, budget and assignment checks passed. No real VM was used.'
