# Private Arc lab and candidate desktop worker. Read-only unless -TestAssignment or -Boot is selected.
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High', DefaultParameterSetName='Inspect')]
param(
    [ValidatePattern('\A([5-8][0-9]|90)\z')][string]$Percent,
    [Parameter(ParameterSetName='Assignment', Mandatory)][switch]$TestAssignment,
    [Parameter(ParameterSetName='Assignment')][Parameter(ParameterSetName='Boot')][switch]$AllowDriverManagedEncode,
    [Parameter(ParameterSetName='Boot', Mandatory)][switch]$Boot,
    [Parameter(ParameterSetName='Boot')][switch]$ChannelProbe,
    [Parameter(ParameterSetName='Boot', Mandatory)][string]$UbuntuVhdx,
    [Parameter(ParameterSetName='Boot', Mandatory)][ValidatePattern('\A[a-f0-9]{64}\z')][string]$ImageSha256,
    [Parameter(ParameterSetName='Boot')][ValidatePattern('\A[a-f0-9]{64}\z')][string]$RootSha256,
    [Parameter(ParameterSetName='Boot')][switch]$GameRender,
    [Parameter(ParameterSetName='Boot')][ValidatePattern('(?-i)\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z')][string]$CandidateId,
    [Parameter(ParameterSetName='Boot')][ValidatePattern('(?-i)\A(gnome|xfce|server)\z')][string]$Desktop,
    [Parameter(ParameterSetName='Boot')][ValidateRange(2,64)][int]$Cores,
    [Parameter(ParameterSetName='Boot')][ValidateRange(4,256)][int]$RamGb,
    [Parameter(ParameterSetName='Boot')][ValidateRange(4,64)][int]$StorageGb,
    [Parameter(ParameterSetName='Boot')][ValidatePattern('(?-i)\A[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z')][string]$RentalId,
    [Parameter(ParameterSetName='Boot')][ValidateNotNull()][object]$Viewer,
    [Parameter(ParameterSetName='Boot')][ValidateNotNull()][hashtable]$Diagnostic = @{}
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-ArcDisplayPath {
    $cards = @(Get-CimInstance Win32_VideoController -OperationTimeoutSec 5 | Where-Object {
        $_.Status -eq 'OK' -and $_.ConfigManagerErrorCode -eq 0 -and
        $_.CurrentHorizontalResolution -gt 0 -and $_.CurrentVerticalResolution -gt 0 -and
        $_.PNPDeviceID -match '^PCI\\VEN_8086&DEV_7D55&[^\\]+\\[^\\]+$'
    })
    if ($cards.Count -ne 1) { throw 'Expected exactly one active Intel Arc 8086:7d55 display.' }
    '\\?\' + $cards[0].PNPDeviceID.Replace('\', '#') + '#{064092b3-625e-43bf-9eb5-dc845897dd59}\GPUPARAV'
}

function Get-ArcPartition {
    $device = Get-ArcDisplayPath
    if ((Get-Service vmms).Status -ne 'Running') { throw 'The Hyper-V VM management service is not running.' }
    $matchesFound = @(Get-VMHostPartitionableGpu -ErrorAction Stop | Where-Object { $_.Name -eq $device })
    if ($matchesFound.Count -ne 1) { throw 'Hyper-V did not list exactly one partitionable GPU for this display.' }
    $gpu = $matchesFound[0]
    if ($gpu.PartitionCount -isnot [uint16] -or !$gpu.PartitionCount -or $gpu.ValidPartitionCounts -notcontains $gpu.PartitionCount) {
        throw 'Invalid GPU partition count.'
    }
    $gpu
}

function Get-Budget($Card) {
    $budget = @{}
    # Omit every optional resource parameter unless the caller requested a budget diagnostic.
    if (!$Percent) { return $budget }
    foreach ($kind in 'Compute', 'VRAM', 'Encode', 'Decode') {
        $total = $Card."Total$kind"
        $available = $Card."Available$kind"
        $low = $Card."MinPartition$kind"
        $high = $Card."MaxPartition$kind"
        foreach ($n in $total, $available, $low, $high) {
            if ($n -isnot [uint64]) { throw "Unknown $kind resource scale." }
        }
        # The Arc can report all ones for every non-minimum encoder field. That is not a usable denominator.
        if ($kind -eq 'Encode' -and !$low -and $total -eq [uint64]::MaxValue -and $available -eq $total -and
            $high -eq $total -and $Card.OptimalPartitionEncode -is [uint64] -and $Card.OptimalPartitionEncode -eq $total) {
            continue
        }
        if (@($total, $available, $low, $high) -contains [uint64]::MaxValue) {
            throw "Unknown $kind resource scale."
        }
        # These UInt64 scales belong to the driver. Never round a request up or assume a fixed denominator.
        $amount = [uint64][decimal]::Floor([decimal]$total * [int]$Percent / 100)
        if (!$amount -or $amount -lt $low -or $amount -gt $high -or $amount -gt $available -or
            $available -gt $total -or $high -gt $total) {
            throw "The requested $kind budget does not fit this GPU's reported range or available resources."
        }
        $budget["MinPartition$kind"] = $low
        $budget["OptimalPartition$kind"] = $amount
        $budget["MaxPartition$kind"] = $amount
    }
    $budget
}

function Assert-Assignment($Vm, $Card, $Budget, [switch]$Running, [switch]$Report) {
    $adapters = @(Get-VMGpuPartitionAdapter -VM $Vm)
    if ($adapters.Count -ne 1 -or $adapters[0].VMId -ne $Vm.Id -or $adapters[0].InstancePath -ne $Card.Name) {
        throw 'Hyper-V did not select the requested GPU.'
    }
    $adapter = $adapters[0]
    foreach ($field in $Budget.Keys) {
        if ($adapter.$field -isnot [uint64] -or $adapter.$field -ne $Budget[$field]) {
            throw "Hyper-V changed $field. Requested $($Budget[$field]), reported '$($adapter.$field)'."
        }
    }
    if ($Running) {
        # Msvm_GpuPartition uses a UInt16 identifier, not a documented zero-based index.
        # The PowerShell module widens it to nullable UInt64. Treat all ones as inconclusive.
        if ($Vm.State -ne 'Running' -or $adapter.PartitionId -isnot [uint64] -or $adapter.PartitionId -ge [uint16]::MaxValue) {
            throw 'No running VM with a verifiable assigned GPU partition.'
        }
        if ((Get-ArcDisplayPath) -ne $Card.Name) { throw 'The active Windows display changed.' }
        if ($Report) {
            Write-Host "Arc sample: VM=$($Vm.State), partition='$($adapter.PartitionId)', Windows display OK."
            if ($Budget.Count) {
                Write-Host "Reported compute='$($adapter.CurrentPartitionCompute)', VRAM='$($adapter.CurrentPartitionVRAM)', decode='$($adapter.CurrentPartitionDecode)'."
            }
        }
        foreach ($kind in 'Compute', 'VRAM', 'Encode', 'Decode') {
            if (!$Budget.ContainsKey("MaxPartition$kind")) { continue }
            $current = $adapter."CurrentPartition$kind"
            if ($current -isnot [uint64] -or !$current -or $current -lt $Budget["MinPartition$kind"] -or $current -gt $Budget["MaxPartition$kind"]) {
                throw "Missing, zero or out-of-range $kind allocation. Reported: '$current'."
            }
        }
        return $adapter.PartitionId
    }
}

function Assert-LabPicture([byte[]]$Pixels) {
    # Both fixed shaders paint a nonblack background. A matching digest alone
    # cannot tell us if the guest left a strip blank between the samples.
    if ($Pixels.Length -ne 640 * 400 * 4) { throw 'Incomplete guest picture.' }
    for ($i = 0; $i -lt $Pixels.Length; $i += 4) {
        if ($Pixels[$i + 3] -ne 255 -or (!$Pixels[$i] -and !$Pixels[$i + 1] -and !$Pixels[$i + 2])) {
            throw 'Incomplete guest picture: blank pixel or missing opaque padding.'
        }
    }

    # Check the returned pictures independently of the guest-supplied hash. The same
    # player changes position, two then three score lights come on, and Orbit has depth.
    foreach ($sample in @(
        @(32,179,'player'), @(27,15,'off'), @(160,179,'gold'),
        @(480,179,'player'), @(347,15,'gold'), @(373,15,'gold'), @(399,15,'off'),
        @(288,251,'win'), @(79,215,'gold'), @(290,215,'win'),
        @(480,244,'sun'), @(529,259,'shadow'), @(340,345,'sea')
    )) {
        $x, $y, $part = $sample
        $i = 4 * (640 * $y + $x)
        $b, $g, $r = $Pixels[$i], $Pixels[$i + 1], $Pixels[$i + 2]
        $ok = switch ($part) {
            'player' { $r -lt 65 -and $g -gt 210 -and $b -gt 180 }
            'off'    { $r -lt 70 -and $g -lt 90 -and $b -gt 65 }
            'gold'   { $r -gt 230 -and $g -gt 145 -and $b -lt 65 }
            'win'    { $r -gt 65 -and $r -lt 140 -and $g -gt 215 -and $b -gt 115 }
            'sun'    { $r -gt 195 -and $r -gt $g -and $g -gt $b }
            'shadow' { $r -lt 100 -and $g -lt 100 -and $b -lt 100 -and $b -gt 20 }
            'sea'    { $r -gt 105 -and $r -lt 220 -and $r -gt $g -and $b -gt 30 }
        }
        if (!$ok) { throw "Guest picture is missing the expected $part at ($x,$y)." }
    }
}

function Read-ChannelProbe($Path, $Expected, $Diagnostic = @{}) {
    # The builder puts the receipt at the start of a 1 MiB payload block in a fixed VHDX.
    # Only v4 and v5 can return fixed-size pixels from the rest of that block after shutdown.
    $stream = [IO.File]::OpenRead($Path)
    try {
        # qemu-img can append populated blocks after the reserved fixed payload.
        # Bound the physical scan separately from the exact virtual size checked by Get-VHD.
        $limit = if ($RootSha256) { 2 * 259MB + 8MB } else { 300MB }
        if ($stream.Length -gt $limit) { throw 'Unexpected probe image length.' }
        $buffer = [byte[]]::new(512)
        $marker = $null
        $start = if ($Expected) { $Expected.Offset } else { 0 }
        for ($offset = $start; $offset -lt $stream.Length; $offset += 1MB) {
            $stream.Position = $offset
            if ($stream.Read($buffer, 0, 512) -ne 512) { throw 'Incomplete probe sector.' }
            $text = [Text.Encoding]::ASCII.GetString($buffer).TrimEnd([char]0)
            if ($Expected) {
                $linux = 'Ubuntu'
                $pattern = '\AFCPV1:([0-9a-f]{32}):(7\.0\.0-30-generic)'
                $devices = ':([01]):([01]):([01]):([01]):([01]):([01])'
                $suffix = ''
                if ($Expected.Version -in '2','3','4','5','6') {
                    $linux = 'Azure Linux'
                    $pattern = '\AFCPV' + $Expected.Version + ':([0-9a-f]{32}):(6\.6\.165\.1-1\.azl3)'
                    # SecureBoot=1, module load result, then a bounded DXG result. No arbitrary guest logs.
                    $failure = 'probe-failed|(?:open|ioctl)-[1-9][0-9]{0,3}|count-(?:[0-9]|[1-5][0-9]|6[0-4])'
                    $context = 'active|no-device|no-context|state-[02-7]|(?:caps|device|context|state)-error-[1-9][0-9]{0,3}'
                    $suffix = ':1:([01]):(' + $failure + '|id-([0-9a-f]{8})-([0-9a-f]{8})-([0-9a-f]{8})(?::(' + $context + '))?)'
                    $guestFailure = 'guest-failed|guest-exit-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])|guest-signal-(?:[1-9]|[1-5][0-9]|6[0-4])'
                    if ($Expected.Version -eq '6') {
                        # The app independently verifies the renderer, input and desktop over the authenticated link.
                        if ($text -cmatch "\AFCPV6:$($Expected.Nonce):armed\z") {
                            $Diagnostic.Stage = 'report-missing'
                            throw 'Ubuntu stopped without writing a desktop report.'
                        }
                        $stages = "no-arc|mount-failed|$guestFailure|arc-failed|display-failed|glx-failed|xfce-failed|gnome-failed|terminal-failed|link-failed|" +
                            'runtime-setup-failed|machine-id-failed|storage-check-failed|storage-format-failed|storage-mount-failed|' +
                            'device-access-failed|workspace-failed|config-failed|devpts-failed|broker-failed|isolation-failed|vsock-failed|auth-failed|' +
                            'gnome-setup-failed|pipewire-failed|gnome-shell-failed|gnome-capture-failed|gnome-app-failed|gnome-viewer-failed|gnome-input-failed'
                        $closed = 'desktop-closed'
                        if ($Expected['Selection']) { $closed += ':' + $Expected.Selection }
                        $suffix += ':(?:' + $closed + '|(?<failure>' + $stages + '))'
                    } elseif ($Expected.Version -in '3','4','5') {
                        $compute = 'd3d12-arc:65536:77ea52ae316ad062f0cd9f298f4b2d7a1ec5988045ed1a1fb4358bb7e494a9a5'
                        $stages = "no-arc|mount-failed|$guestFailure|runtime-failed|display-failed|context-failed|renderer-failed|compute-failed"
                        $motion = 'motion-3'
                        if ($Expected.Version -eq '4') {
                            $motion += ':(?:(?<trialFailure>game-failed|scene-failed|evidence-failed)|circuit-21-3:orbit-320x200:(?<picture>[a-f0-9]{64}))'
                        } elseif ($Expected.Version -eq '5') {
                            $pointer = 'pointer-(?:2[4-9]|3[0-9]|40)-(?:13[4-9]|14[0-9]|150)'
                            $motion += ':(?:(?<trialFailure>viewer-failed|game-failed|scene-failed|evidence-failed)|' +
                                $pointer + ':circuit-19-3:orbit-320x200:(?<picture>[a-f0-9]{64}))'
                        }
                        $suffix += ':(?:' + $compute + ':(?<graphics>' + $motion + '|render-failed|display-failed)|(?<failure>' + $stages + '))'
                    }
                }
                if ($text -cnotmatch ($pattern + $devices + $suffix + '\z') -or
                    $Matches[1] -cne $Expected.Nonce) {
                    throw 'Linux did not return a valid matching probe report. Guest GPU status is unknown.'
                }
                $summary = "$linux $($Matches[2]): VMBus=$($Matches[3]), GPU global channel=$($Matches[4]), GPU adapter channel=$($Matches[5]), PCI render=$($Matches[6]), PCI compute=$($Matches[7]), /dev/dxg=$($Matches[8])."
                if ($Expected.Version -in '2','3','4','5','6') {
                    $summary += " Secure Boot=1, dxgkrnl=$($Matches[9]), DXG=$($Matches[10].Split(':')[0])."
                    $active = $false
                    if ($Matches[10].StartsWith('id-')) {
                        if ($Matches[8] -ne '1' -or $Matches[9] -ne '1') { throw 'Inconsistent DXG device report.' }
                        # KMTQAITYPE_ADAPTERTYPE: paravirtualized render device, not software or compute-only.
                        $flags = [Convert]::ToUInt32($Matches[13], 16)
                        if ($Matches[3] -eq '1' -and $Matches[4] -eq '1' -and $Matches[5] -eq '1' -and
                            $Matches[6] -eq '1' -and $Matches[11] -ceq '00008086' -and $Matches[12] -ceq '00007d55' -and
                            ($flags -band 0x885) -eq 0x81) {
                            $summary += ' DXG identified the paravirtualized Intel Arc 8086:7d55.'
                            if ($Matches[14] -ceq 'active') {
                                $active = $true
                                $summary += ' Created a virtual context; device execution state is active.'
                            } elseif ($Matches[14]) {
                                $summary += " Active context not confirmed: $($Matches[14])."
                            }
                        } elseif ($Matches[14]) {
                            throw 'Inconsistent DXG context report.'
                        } else {
                            $summary += ' Arc identity not confirmed.'
                        }
                    } else {
                        $summary += ' Arc identity not confirmed.'
                    }
                    if ($Expected.Version -eq '6') {
                        $noArc = $Matches['failure'] -ceq 'no-arc'
                        if (!$active -and !$noArc) { throw 'No active paravirtualized Arc desktop context.' }
                        if ($active -and $noArc) { throw 'Inconsistent DXG desktop report.' }
                        if ($stream.Read($buffer, 0, 512) -ne 512 -or ($buffer -ne 0).Length) {
                            $Diagnostic.Stage = 'key-clear-failed'
                            throw 'The desktop key sector was not cleared.'
                        }
                        if ($Matches['failure']) {
                            # PID 1 pairs a failed DXG helper with no-arc, not a new final status.
                            $Diagnostic.Stage = if ($noArc -and $Matches[10] -ceq 'probe-failed') { 'probe-failed' } else { $Matches['failure'] }
                            throw "GPU-PV desktop failed: $($Diagnostic.Stage)."
                        }
                        $summary += ' Guest confirmed desktop disconnect.'
                    } elseif ($Expected.Version -in '3','4','5') {
                        if (!$active -and $Matches['failure'] -cne 'no-arc') {
                            throw 'Inconsistent DXG workload report: no active paravirtualized Arc context.'
                        }
                        if ($Matches['failure']) { throw "$summary GPU-PV workload failed: $($Matches['failure'])." }
                        $summary += " Arc D3D12 compute verified ($compute)."
                        if ($Matches['graphics'] -in 'render-failed','display-failed') {
                            throw "$summary Graphics failed: $($Matches['graphics'])."
                        }
                        if ($Expected.Version -in '4','5') {
                            if ($Matches['trialFailure']) { throw "$summary Guest trial failed: $($Matches['trialFailure'])." }
                            $pixels = [byte[]]::new(640 * 400 * 4)
                            if ($stream.Length -lt $offset + 512 + $pixels.Length -or
                                $stream.Read($pixels, 0, $pixels.Length) -ne $pixels.Length) {
                                throw 'Incomplete guest picture.'
                            }
                            $sha = [Security.Cryptography.SHA256]::Create()
                            try { $digest = [BitConverter]::ToString($sha.ComputeHash($pixels)).Replace('-', '').ToLowerInvariant() }
                            finally { $sha.Dispose() }
                            if ($digest -cne $Matches['picture']) { throw 'Guest picture hash mismatch.' }
                            Assert-LabPicture $pixels
                            $Expected.Pixels = $pixels
                            if ($Expected.Version -eq '4') {
                                $summary += " Scripted guest VNC: Circuit Run won (21 keys, 3 charges); Orbit rendered at 320x200. Pixel SHA256=$digest."
                            } else {
                                $Expected.Digest = $digest
                                $summary += " Guest observed a click, 19 moves, 3 charges, Enter, Orbit at 320x200 and viewer disconnect."
                            }
                        }
                        $summary += ' Graphics verified: motion-3.'
                    }
                }
                return $summary
            }
            if ($text -cnotmatch '\AFCPV([123456]):([0-9a-f]{32}):armed\z') { continue }
            if ($marker) { throw 'Ambiguous probe marker.' }
            $marker = @{ Offset = $offset; Version = $Matches[1]; Nonce = $Matches[2] }
        }
        if (!$marker) { throw 'Missing probe marker.' }
        return $marker
    } finally { $stream.Dispose() }
}

function Save-LabPicture($Path, [byte[]]$Pixels) {
    # The VM cannot supply a file name, image header, dimensions, or encoded data.
    if ($Pixels.Length -ne 640 * 400 * 4) { throw 'Wrong guest picture size.' }
    $file = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try {
        $bmp = [IO.BinaryWriter]::new($file)
        $bmp.Write([byte[]](66,77))
        foreach ($field in (54 + $Pixels.Length),0,54,40,640,-400) { $bmp.Write([int]$field) }
        $bmp.Write([uint16]1)
        $bmp.Write([uint16]32)
        $bmp.Write([byte[]]::new(24))
        $bmp.Write($Pixels)
        $bmp.Flush()
    } finally { $file.Dispose() }
}

function Get-LabImage([string]$Path) {
    if ($Path -notmatch '\A[A-Z]:\\[^:/]+\.vhdx\z' -or [WildcardPattern]::ContainsWildcardCharacters($Path) -or
        [IO.Path]::GetFullPath($Path) -ne $Path) {
        throw 'Use a trusted standalone Linux VHDX on a local drive.'
    }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'Use a fixed NTFS drive.' }
    $image = Get-Item -LiteralPath $Path
    if ($image.PSIsContainer -or $image.FullName -ne $Path -or $image.LinkType -or
        $image.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Offline)) {
        throw 'Expected an unlinked local Linux VHDX file.'
    }
    for ($dir = $image.Directory; $dir; $dir = $dir.Parent) {
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint -or
            $dir.FullName -in $env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer -or
            $dir.FullName -match '\\OneDrive(?: - [^\\]+)?\z') {
            throw 'Keep the lab image outside OneDrive and linked folders.'
        }
    }
    $image
}

function Copy-LabDisk($Source, $Path, $Sha256) {
    if ($CandidateId) {
        # Read back the copy in cancellable chunks, before Hyper-V parses anything.
        $Viewer.CopyDesktopDisk($Source.FullName, $Path, $Source.Length, $Sha256)
    } else { [IO.File]::Copy($Source.FullName, $Path, $false) }
}

function Get-VerifiedDisk($Path, $Sha256) {
    $null = Get-LabImage $Path
    if (!$CandidateId -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Sha256) { throw "Linux image hash mismatch: $Path" }
    $disk = Get-VHD -Path $Path
    if (@($disk).Count -ne 1 -or $disk.VhdFormat -ne 'VHDX' -or $disk.VhdType -notin 'Fixed','Dynamic' -or
        $disk.ParentPath -or $disk.Attached -ne $false) {
        throw 'Expected a standalone, unmounted Linux VHDX.'
    }
    $disk
}

function Assert-DesktopHost {
    if ((Get-Service vmcompute).Status -ne 'Running') { throw 'The Windows VM compute service is not running.' }
    $Viewer.CheckComputeService()
    $hostPc = Get-CimInstance Win32_ComputerSystem -Property NumberOfLogicalProcessors,TotalPhysicalMemory -OperationTimeoutSec 5
    $os = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory -OperationTimeoutSec 5
    if ($Cores -ge $hostPc.NumberOfLogicalProcessors -or $hostPc.TotalPhysicalMemory -lt $memoryBytes + 4GB -or
        $os.FreePhysicalMemory * 1KB -lt $memoryBytes) {
        throw 'The selected cores or memory no longer fit on this PC.'
    }
}

function Get-StorageDisk($Path, [switch]$Offline) {
    $null = Get-LabImage $Path
    $disk = Get-VHD -Path $Path
    if (@($disk).Count -ne 1 -or $disk.Path -ne $Path -or $disk.DiskIdentifier -ne $storageId -or
        $disk.VhdFormat -ne 'VHDX' -or $disk.VhdType -ne 'Dynamic' -or $disk.ParentPath -or
        ($Offline -and $disk.Attached -ne $false)) {
        throw 'Could not verify the disposable storage disk.'
    }
    $disk
}

function Assert-WorkloadConfiguration($Vm, $Disks) {
    if ($Desktop -and $Vm.ConfigurationLocation.TrimEnd('\') -ne $configFolder) {
        throw 'The VM configuration changed or is outside the private rental folder.'
    }
    if ($CandidateId -and ($Vm.Name -cne $name -or $Vm.Generation -ne 2 -or $Vm.ProcessorCount -ne $cpuCount -or
        $Vm.MemoryStartup -ne $memoryBytes -or $Vm.DynamicMemoryEnabled -ne $false -or $Vm.AutomaticCheckpointsEnabled -ne $false -or
        $Vm.CheckpointType -ne 'Disabled' -or $Vm.AutomaticStartAction -ne 'Nothing' -or $Vm.AutomaticStopAction -ne 'TurnOff' -or
        @(Get-VMDvdDrive -VM $Vm | Where-Object { $_.Path }).Count)) {
        throw 'Unexpected private desktop VM configuration.'
    }
    $attached = @(Get-VMHardDiskDrive -VM $Vm)
    $count = if ($Desktop) { 3 } else { 2 }
    if ($attached.Count -ne $count -or $Disks.Count -ne $count) { throw "Expected exactly $count disposable disks." }
    for ($slot = 0; $slot -lt $count; $slot++) {
        $drive = @($attached | Where-Object { $_.ControllerLocation -eq $slot })
        if ($drive.Count -ne 1 -or $drive[0].VMId -ne $Vm.Id -or $drive[0].ControllerType -ne 'SCSI' -or
            $drive[0].ControllerNumber -ne 0 -or $drive[0].Path -ne $Disks[$slot]) {
            throw "Expected the disposable disk at SCSI 0:$slot."
        }
    }
    if ($Desktop -and (Get-StorageDisk $Disks[2]).Size -ne $storageBytes) {
        throw 'The disposable storage size changed.'
    }
    $firmware = Get-VMFirmware -VM $Vm
    if (@($firmware).Count -ne 1 -or $firmware.SecureBoot -ne 'On' -or $firmware.SecureBootTemplate -ne 'MicrosoftUEFICertificateAuthority') {
        throw 'The Linux Secure Boot configuration changed.'
    }
}

function Get-LabVM($VmId, $VmName, [switch]$Cleanup) {
    # The guest can be partway through poweroff when the next sample or cleanup runs.
    $retries = 0
    for ($poll = 0; $poll -le 20; $poll++) {
        if ($poll) { Start-Sleep -Milliseconds 250 }
        while ($true) {
            try { $found = @(Get-VM -Id $VmId); break }
            catch {
                if (!$Cleanup -or !$CandidateId -or $retries -ge 4) { throw }
                $retries++
                Start-Sleep -Milliseconds 250
            }
        }
        if ($found.Count -ne 1 -or $found[0].Id -ne $VmId -or $found[0].Name -cne $VmName) {
            throw [IO.InvalidDataException]::new('The assigned GPU-PV VM changed.')
        }
        if ($found[0].State -eq 'Stopping') { continue }
        if ($poll -and $found[0].State -ne 'Off') { break }
        return $found[0]
    }
    throw [IO.InvalidDataException]::new('The test VM did not finish shutting down.')
}

function Get-CleanupGpu($Vm, $Card) {
    $adapters = @(Get-VMGpuPartitionAdapter -VM $Vm)
    if (!$adapters.Count) { return }
    if ($adapters.Count -ne 1 -or $adapters[0].VMId -ne $Vm.Id -or $adapters[0].InstancePath -ne $Card.Name) {
        throw [IO.InvalidDataException]::new('The temporary GPU assignment changed.')
    }
    $adapters[0]
}

function Assert-CleanupFolders([string[]]$Folders) {
    if (!$CandidateId) { return }
    # Parents first: a link must stop cleanup before any child is inspected.
    foreach ($folder in $Folders) {
        try { $attributes = [IO.File]::GetAttributes($folder) }
        catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in private desktop work directory.' }
        if (!($attributes -band [IO.FileAttributes]::Directory)) { throw 'Expected a private desktop work directory.' }
    }
}

function Remove-LabResources {
    # Leave the failing step set until the last absence check succeeds.
    $linkError = $null
    if ($Viewer -and !$CandidateId) {
        try { $Viewer.Stop() } catch { $linkError = $_ }
    }
    if ($vm) {
        $Diagnostic.HeldStep = 'stop-failed'
        $vmId = [guid]$vm.Id
        $stopError = $null
        $live = Get-LabVM $vmId $name -Cleanup
        for ($attempt = 0; $live.State -eq 'Running'; $attempt++) {
            try {
                Stop-VM -VM $vm -TurnOff -Force -Confirm:$false
                $stopError = $null
            } catch {
                # Poweroff can win the race with Stop-VM. Only a fresh Off sample proves it.
                if ($_.FullyQualifiedErrorId -cne 'InvalidState,Microsoft.HyperV.PowerShell.Commands.StopVM' -and
                    (!$CandidateId -or $_.CategoryInfo.Category -ne 'ResourceBusy')) { throw }
                $stopError = $_
            }
            $live = Get-LabVM $vmId $name -Cleanup
            if (!$CandidateId -or $live.State -ne 'Running' -or $attempt -ge 4) { break }
            Start-Sleep -Milliseconds 250
            $live = Get-LabVM $vmId $name -Cleanup
        }
        if ($live.State -ne 'Off') {
            if ($stopError) { throw $stopError }
            throw "The test VM $name is not confirmed off."
        }
        if ($CandidateId) {
            # Optional evidence from the offline copy must not change the cause or the cleanup result.
            try {
                $null = Get-LabImage $copy
                $Diagnostic.Health = $Viewer.ReadHealth()
            } catch { $Diagnostic.Health = $null }
        }
    }
    if ($CandidateId -and $work) {
        $Diagnostic.HeldStep = 'service-remove-failed'
        $Viewer.Stop()
    }
    if ($vm) {
        # Never find a VM to mutate by name. Recheck its identity and power state on every retry.
        for ($attempt = 0; ; $attempt++) {
            try {
                if ($CandidateId) {
                    $Diagnostic.HeldStep = 'gpu-remove-failed'
                    $live = Get-LabVM $vmId $name
                    if ($live.State -ne 'Off') { throw [IO.InvalidDataException]::new("The test VM $name is not confirmed off.") }
                    $adapter = Get-CleanupGpu $live $card
                    if ($adapter) {
                        Remove-VMGpuPartitionAdapter -VMGpuPartitionAdapter $adapter -Confirm:$false
                        if (Get-CleanupGpu $live $card) { throw 'The temporary GPU is still attached.' }
                    }
                }
                $Diagnostic.HeldStep = 'vm-remove-failed'
                Remove-VM -VM $vm -Force -Confirm:$false
                break
            } catch [IO.InvalidDataException] {
                # A different assignment is not a busy query.
                throw
            } catch {
                if (!$CandidateId -or $attempt -ge 4) { throw }
                Start-Sleep -Milliseconds 250
            }
        }
    }

    $Diagnostic.HeldStep = 'verify-failed'
    if ($vm -or $CandidateId) {
        # New-VM can fail without returning a handle. In that case only check for a
        # registration; do not adopt it or delete disks out from under it.
        $filter = if ($vm) { "Name = '$vmId'" } else { "ElementName = '$name'" }
        if ($vm -and $CandidateId) { $filter += " OR ElementName = '$name'" }
        for ($attempt = 0; ; $attempt++) {
            if (!(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_ComputerSystem -Filter $filter -OperationTimeoutSec 5)) { break }
            if (!$CandidateId -or !$vm -or $attempt -ge 4) { throw "The test VM $name is still registered." }
            Start-Sleep -Milliseconds 250
        }
        if ($vm) { Write-Host 'Cleanup verified: the temporary VM is no longer registered.' }
    }
    if ($work) {
        $Diagnostic.HeldStep = 'folder-remove-failed'
        $folders = @($work)
        if ($configFolder) {
            if ($configFolder -ne $work) { $folders += $configFolder }
            $machines = Join-Path $configFolder 'Virtual Machines'
            $folders += $machines, (Join-Path $configFolder 'Snapshots')
            if ($CandidateId -and $vm -and $vmId -ne [guid]::Empty) {
                $folders += Join-Path $machines $vmId.ToString('D')
            }
        }
        Assert-CleanupFolders $folders
        $Diagnostic.HeldStep = 'disk-remove-failed'
        $remaining = $copies
        for ($attempt = 0; $remaining.Count; $attempt++) {
            try {
                if ($CandidateId) {
                    # Check the whole set before deleting any disk. Hyper-V can retain a
                    # handle briefly after the registration has disappeared.
                    foreach ($path in $remaining) {
                        if ($path -eq $storagePath) { $null = Get-StorageDisk $path -Offline }
                        else { $null = Get-LabImage $path }
                        [IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose()
                    }
                }
                foreach ($path in $remaining) {
                    [IO.File]::Delete($path)
                    if ([IO.File]::Exists($path)) { throw "Disk is still present: $path" }
                    $remaining = @($remaining -ne $path)
                }
            } catch {
                if (!$CandidateId -or $attempt -ge 4) {
                    $Diagnostic.HeldErrorId = $_.FullyQualifiedErrorId
                    throw "Could not remove disposable disk: $path. $($_.Exception.Message)"
                }
                Start-Sleep -Milliseconds 250
            }
        }
        $Diagnostic.HeldStep = 'folder-remove-failed'
        for ($attempt = 0; ; $attempt++) {
            try {
                # Remove-VM can release its directory late. Recheck links before each leaf-first pass.
                Assert-CleanupFolders $folders
                for ($i = $folders.Count - 1; $i -ge 0; $i--) {
                    if ([IO.Directory]::Exists($folders[$i])) { [IO.Directory]::Delete($folders[$i]) }
                }
                if ([IO.Directory]::Exists($work)) { throw [IO.IOException]::new("Could not remove work folder: $work") }
                break
            } catch [IO.IOException], [UnauthorizedAccessException] {
                if (!$CandidateId -or $attempt -ge 4) { throw }
                Start-Sleep -Milliseconds 250
            }
        }
        $Diagnostic.HeldStep = 'verify-failed'
        if ($copies.Count -eq 3) { Write-Host 'Cleanup verified: all three disposable disks and the work folder were removed.' }
        elseif ($copies.Count -eq 2) { Write-Host 'Cleanup verified: both disposable disks and the work folder were removed.' }
        else { Write-Host 'Cleanup verified: the disposable disk and work folder were removed.' }
    }
    if ($linkError) { throw $linkError }
    if ($CandidateId) {
        if ([IO.Directory]::GetFileSystemEntries($templateDir, $name).Length) { throw "Rental folder $name is still present." }
        $Diagnostic.Receipt = "FCPV6-CLEAN:${ImageSha256}:$approvedRoot"
        if ($Desktop) { $Diagnostic.Receipt += ":$RentalId" }
    }
    $Diagnostic.HeldStep = $null
}

function Watch-Assignment($VmId, $VmName, $Card, $Budget, [switch]$Diskless, [switch]$Automatic, [string[]]$WorkloadDisks, $Link,
                          $Clock = [Diagnostics.Stopwatch]::StartNew()) {
    $partition = $null
    $pollError = $null
    while ($true) {
        $live = Get-LabVM $VmId $VmName
        if ($pollError -and $live.State -eq 'Running') {
            # The guest can close the socket before syncing its report. Allow one normal
            # sample interval for poweroff, without polling the failed link again.
            Start-Sleep -Seconds 2
            $live = Get-LabVM $VmId $VmName
        }
        if ($pollError -and $live.State -ne 'Off') { throw $pollError }
        # Only a connected private desktop has a renewable lease. Keep checking its assignment until poweroff.
        $expired = $clock.Elapsed.TotalMinutes -ge $bootMinutes -and !($CandidateId -and $Link.Desktop -and $Link.Linked)
        if ($expired -and !($CandidateId -and $live.State -eq 'Off' -and $null -ne $partition)) { break }
        if (@(Get-VMNetworkAdapter -VM $live).Count) { throw 'The lab VM must have no network adapters.' }
        if ($Diskless -and @(Get-VMHardDiskDrive -VM $live).Count) { throw 'Expected a diskless VM.' }
        if ($WorkloadDisks) { Assert-WorkloadConfiguration $live $WorkloadDisks }
        if (!$Diskless -and $live.State -eq 'Off' -and $null -ne $partition) {
            if ($WorkloadDisks) {
                Assert-Assignment $live $Card $Budget
                $now = Get-ArcPartition
                if ($now.Name -ne $Card.Name -or $now.PartitionCount -ne $Card.PartitionCount) {
                    throw 'The selected GPU or partition count changed.'
                }
            }
            if ($pollError -or $expired) {
                # The verified offline copy can explain a failed poll or timeout, never reverse it.
                $linkStage = $Diagnostic.Stage
                $Diagnostic.Stage = 'report-invalid'
                $null = Read-ChannelProbe $WorkloadDisks[0] $marker $Diagnostic
                $Diagnostic.Stage = $linkStage
                if ($pollError) { throw $pollError }
                break
            }
            return
        }
        $id = Assert-Assignment $live $Card $Budget -Running -Report:($Diskless -or $null -eq $partition)
        if ($null -eq $partition) {
            $partition = $id
            if ($CandidateId) { Write-Host 'Starting Ubuntu. Keep this window open. Use Stop in FastCompute to turn off the PC.' }
            elseif ($WorkloadDisks) { Write-Host 'Waiting for the offline Arc GPU-PV compute and graphics test to power off.' }
            elseif ($Automatic) { Write-Host 'Waiting for the offline Linux device probe to power off.' }
            elseif (!$Diskless) { Write-Host "Host assignment only. Use the console of $($live.Name) to run the Ubuntu GPU check, then shut down." }
        } elseif ($id -ne $partition) {
            throw 'The running GPU partition changed.'
        } elseif ($Diskless) {
            return
        }
        if ($Link) {
            try { $Link.Poll($VmId) }
            catch {
                if (!$CandidateId) { throw }
                $pollError = $_
                $Diagnostic.Stage = if ($_.Exception.GetBaseException().Message -ceq 'GPU-PV guest socket did not become ready.') {
                    'connect-timeout'
                } else { 'host-link-failed' }
                continue
            }
        }
        Start-Sleep -Seconds 2
    }
    if ($CandidateId -and !$Link.Linked) { $Diagnostic.Stage = 'connect-timeout' }
    throw 'Lab time expired. Discarding the temporary VM.'
}

if ($GameRender -and !$RootSha256) { throw '-GameRender needs both the probe and root hashes.' }
if ($Viewer -and ($GameRender -or !$RootSha256)) { throw 'The live viewer needs both hashes and cannot use guest-scripted input.' }
if ($RootSha256 -and (!$Boot -or !$ChannelProbe -or $RootSha256 -eq $ImageSha256)) {
    throw 'Use a distinct -RootSha256 only with -Boot -ChannelProbe for the Ubuntu workload.'
}
if ($ChannelProbe -and $Percent) { throw 'The Linux channel probe uses driver defaults only.' }
if ($AllowDriverManagedEncode -and !$Percent) { throw 'Use -AllowDriverManagedEncode only with an explicit -Percent diagnostic.' }
$cpuCount = 2
$memoryBytes = 4GB
$bootMinutes = 5
$reserve = 8GB
$approvedRoot = $RootSha256
if ($Desktop -or $Cores -or $RamGb -or $StorageGb -or $RentalId) {
    if (!$CandidateId -or !$Desktop -or !$Cores -or !$RamGb -or !$StorageGb -or !$RentalId) {
        throw 'Choose the private desktop, CPU, memory, storage and rental ID together.'
    }
    $approvedRoot += ":${Desktop}:${Cores}:${RamGb}:$StorageGb"
    $cpuCount = $Cores
    $memoryBytes = $RamGb * 1GB
    $storageBytes = $StorageGb * 1GB
    $reserve += $storageBytes + $memoryBytes
    $bootMinutes = 6
}
if ($CandidateId) {
    if ([guid]$CandidateId -eq [guid]::Empty -or $Viewer -isnot [FastCompute.PvLab.Guest] -or !$Viewer.Desktop -or !$RootSha256 -or
        $ImageSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or $RootSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
        $PSBoundParameters.ContainsKey('Confirm') -or $ConfirmPreference -ne 'High') {
        throw 'Use the confirmed private desktop worker with its approved candidate.'
    }
    if (($Desktop -and $Viewer.Selection -cne $approvedRoot) -or (!$Desktop -and $Viewer.Selection)) {
        throw 'The desktop selection does not match the approved worker.'
    }
    $templateDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "FastCompute-GpuPv\$CandidateId"
    if ($UbuntuVhdx -cne (Join-Path $templateDir "FastCompute-PV-$ImageSha256.vhdx")) { throw 'Wrong desktop candidate path.' }
    $Diagnostic.Clear()
}

$workId = if ($Desktop) { [guid]$RentalId } else { [guid]::NewGuid() }
$name = 'FastCompute-PV-' + $workId.ToString('N')
$work = $null
$vm = $null
$configFolder = $null
$startError = $null
$copies = @()
$workloadDisks = $null
$storagePath = $null
try {
    if ($CandidateId) {
        $Diagnostic.Stage = 'host-check-failed'
        $Viewer.DesktopStep('CHECK')
        Write-Host 'FastCompute is checking the graphics card and disks. Keep this window open.'
        if ($Desktop) { Assert-DesktopHost }
        $Diagnostic.Stage = 'gpu-check-failed'
    }
    $card = Get-ArcPartition
    $budget = Get-Budget $card
    if ($Percent) {
        $request = "request $Percent% of the reported Arc resource scales"
        Write-Host "Intel Arc: $($card.PartitionCount) partitions. Proposed maxima at $Percent% of the scales below, not a GPU utilization limit."
        if (!$budget.ContainsKey('MaxPartitionEncode')) {
            Write-Warning 'No usable video encode scale. No encoder limit will be requested or verified.'
            if (($Boot -or $TestAssignment) -and !$AllowDriverManagedEncode) {
                throw 'To leave video encoding to the driver in this private lab only, explicitly select -AllowDriverManagedEncode.'
            }
        }
        [pscustomobject]$budget
    } else {
        $request = 'share the Arc using driver defaults with no fixed split'
        Write-Host "Intel Arc: $($card.PartitionCount) partitions. Windows and the driver manage sharing. No fixed split requested."
    }
    if (!$Boot -and !$TestAssignment) { return }

    if ($TestAssignment) {
        $action = "Create a diskless, networkless 1 GB VM, $request, check twice, then turn off and remove the VM"
        if (!$PSCmdlet.ShouldProcess($name, $action)) {
            if ($WhatIfPreference) { return }
            throw [OperationCanceledException]::new('Test cancelled. No VM was created.')
        }
    } else {
        if ($CandidateId) { $Diagnostic.Stage = 'image-check-failed' }
        $image = Get-LabImage $UbuntuVhdx
        $target = $image.Name
        $required = $image.Length + $reserve
        if ($RootSha256) {
            if (!$CandidateId) {
                $templateDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp'
                if ($image.FullName -ne (Join-Path $templateDir "FastCompute-PV-$ImageSha256.vhdx")) {
                    throw 'The probe and root must be the two hash-named files in the local Temp folder.'
                }
            }
            $rootImage = Get-LabImage (Join-Path $templateDir "FastCompute-PV-$RootSha256.vhdx")
            $required += $rootImage.Length
            $target += " and $($rootImage.Name)"
        }
        if ($CandidateId) { $Diagnostic.Stage = 'space-check-failed' }
        $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($image.FullName))
        if ($drive.AvailableFreeSpace -lt $required) {
            throw 'The lab needs space for all disposable disks, requested VM resources and 8 GB free.'
        }
        $duration = if ($CandidateId) { 'until Stop in FastCompute or loss of the private connection' } else { 'for up to 5 minutes' }
        $mode = if ($Desktop -ceq 'server') { 'Server' } else { 'Desktop' }
        $size = if ($Desktop) { "$mode, $Cores cores, $RamGb GB RAM, $StorageGb GB temporary storage" } else { '4 GB' }
        $action = "Start a networkless, disposable Hyper-V VM ($size) and $request $duration"
        if ($RootSha256) {
            $action += '; use Secure Boot and run Ubuntu OpenGL on Arc GPU-PV via D3D12 (65,536 compute results)'
            if ($GameRender) {
                $action += '; play Circuit Run with scripted guest keys, render Orbit and keep a 640x400 test picture in local Temp'
            }
            if ($CandidateId) {
                $target = "FastCompute candidate $CandidateId, $target"
                $action += "; temporarily register one Hyper-V socket service ID in HKLM for this private Ubuntu $mode"
                $access = if ($Desktop -ceq 'server') { 'terminal input and output' } else { 'screen and keyboard/mouse input' }
                $action += "; allow local $access until disconnect, then remove the service ID"
            } elseif ($Viewer) {
                $action += '; temporarily register one Hyper-V socket service ID in HKLM for a free local renter screen and input test'
                $action += '; play Circuit Run, render Orbit, keep one 640x400 test picture in local Temp and remove the service ID'
            }
            $action += '; remove the VM and both disk copies'
            if ($Desktop) {
                $target += ", rental folder $name"
                $action += ' and erase the new storage disk'
            }
        } elseif ($ChannelProbe) {
            $action += '; check Linux GPU devices and an Arc context with Secure Boot on, then remove the VM and copy'
        }
        if ($CandidateId) {
            $Diagnostic.Stage = 'host-check-failed'
            $Viewer.DesktopStep('CONFIRM')
        }
        if ($CandidateId -and !$WhatIfPreference) {
            $approved = $Viewer.ConfirmDesktop($target, $action)
        } else {
            if ($Viewer) { Write-Host 'Review the VM and temporary service below. Type Y then press Enter to run, or N then Enter to cancel.' }
            $approved = $PSCmdlet.ShouldProcess($target, $action)
        }
        if (!$approved) {
            if ($CandidateId) { $Diagnostic.Stage = $null }
            if ($WhatIfPreference) { return }
            throw [OperationCanceledException]::new('Test cancelled. No VM was created.')
        }
        if ($CandidateId) {
            $Diagnostic.Stage = 'probe-prepare-failed'
            $Viewer.DesktopStep('DISKS')
            Write-Host 'Approved. Leave this window open. Switch back to FastCompute to see progress and use Ubuntu.'
        } elseif ($Viewer) { Write-Host 'Approved. Preparing the VM. Keep this window open until cleanup finishes.' }
        # A path can change while the confirmation prompt is open.
        if ((Get-LabImage $UbuntuVhdx).Length -ne $image.Length -or $drive.AvailableFreeSpace -lt $required) {
            throw 'The image size or available space changed during confirmation.'
        }
        $destination = Join-Path $image.DirectoryName $name
        New-Item -ItemType Directory -Path $destination | Out-Null
        $work = $destination
        $copy = Join-Path $work 'ubuntu.vhdx'
    }

    Write-Host "Temporary VM: $name"
    if ($Boot) {
        Copy-LabDisk $image $copy $ImageSha256
        $copies += $copy
        $disk = Get-VerifiedDisk $copy $ImageSha256
        if ($ChannelProbe) {
            # Windows reports zero allocation block size for a fixed disk, even with 1 MiB VHDX payload blocks.
            if ($disk.VhdType -ne 'Fixed' -or $disk.Size -notin 131MB,259MB -or $null -eq $disk.BlockSize -or
                $disk.BlockSize -notin 0,1MB -or $disk.LogicalSectorSize -ne 512) {
                throw "Expected the fixed Linux probe image. Got $($disk.VhdType), size=$($disk.Size), block=$($disk.BlockSize), sector=$($disk.LogicalSectorSize)."
            }
            $marker = Read-ChannelProbe $copy
            if (($marker.Version -eq '6') -ne [bool]$CandidateId) {
                throw 'Only the private desktop worker can use the matching v6 image.'
            }
            if (($marker.Version -eq '5') -ne [bool]($Viewer -and !$CandidateId)) {
                throw 'The v5 image and the live renter viewer must be selected together.'
            }
            if (($marker.Version -in '3','4','5','6') -ne [bool]$RootSha256) {
                throw 'Only the v3 or v4 workload probe or v5 viewer requires a second disk selected by -RootSha256.'
            }
            if (($marker.Version -eq '4') -ne [bool]$GameRender) {
                throw 'The v4 game image and -GameRender must be selected together.'
            }
            $expectedSize = if ($RootSha256) { 259MB } else { 131MB }
            if ($disk.Size -ne $expectedSize) { throw 'Wrong fixed Linux probe size for this marker version.' }
            if ($RootSha256) {
                if ($CandidateId) { $Diagnostic.Stage = 'root-prepare-failed' }
                $rootCopy = Join-Path $work 'root.vhdx'
                if ((Get-LabImage $rootImage.FullName).Length -ne $rootImage.Length -or $drive.AvailableFreeSpace -lt $rootImage.Length + $reserve) {
                    throw 'The root image size or available space changed during confirmation.'
                }
                Copy-LabDisk $rootImage $rootCopy $RootSha256
                $copies += $rootCopy
                $rootDisk = Get-VerifiedDisk $rootCopy $RootSha256
                $rootBytes = if ($Desktop -ceq 'gnome') { 32209108992 } else { 15989714944 }
                if ($rootDisk.VhdType -ne 'Dynamic' -or $rootDisk.Size -ne $rootBytes -or
                    $rootDisk.BlockSize -ne 1MB -or $rootDisk.LogicalSectorSize -ne 512) {
                    throw "Expected the selected dynamic Ubuntu root VHDX ($rootBytes bytes, 512-byte sectors, 1 MiB blocks)."
                }
                if ($Desktop) {
                    $Diagnostic.Stage = 'host-check-failed'
                    $Viewer.CheckStarting()
                    Assert-DesktopHost
                    $Diagnostic.Stage = 'storage-create-failed'
                    $storagePath = Join-Path $work 'storage.vhdx'
                    if ($drive.AvailableFreeSpace -lt $reserve -or [IO.File]::Exists($storagePath) -or [IO.Directory]::Exists($storagePath)) {
                        throw 'Expected space for a new disposable storage disk.'
                    }
                    $created = New-VHD -Path $storagePath -Dynamic -SizeBytes $storageBytes -BlockSizeBytes 1MB -LogicalSectorSizeBytes 512
                    if (@($created).Count -ne 1 -or $created.Path -ne $storagePath -or !$created.DiskIdentifier -or
                        [guid]$created.DiskIdentifier -eq [guid]::Empty) { throw 'Could not identify the new storage disk.' }
                    $storageId = $created.DiskIdentifier
                    $copies += $storagePath
                    $storage = Get-StorageDisk $storagePath -Offline
                    if ($storage.Size -ne $storageBytes -or $storage.BlockSize -ne 1MB -or $storage.LogicalSectorSize -ne 512) {
                        throw 'Unexpected disposable storage size or sector format.'
                    }
                    $marker.Selection = $approvedRoot
                }
                $workloadDisks = $copies
                if ($CandidateId) { $Diagnostic.Stage = 'viewer-prepare-failed' }
                if ($Viewer) { $Viewer.Prepare($copy, $marker.Offset, $marker.Nonce, $ImageSha256) }
            }
        }
    }
    if ($CandidateId) { $Diagnostic.Stage = 'vm-setup-failed' }
    $now = Get-ArcPartition
    if ($now.Name -ne $card.Name -or $now.PartitionCount -ne $card.PartitionCount) { throw 'The selected GPU or partition count changed.' }
    $fresh = Get-Budget $now
    if ($fresh.Count -ne $budget.Count) { throw 'The GPU resource scale changed. Check it again.' }
    foreach ($field in $budget.Keys) {
        if ($fresh[$field] -ne $budget[$field]) { throw 'The GPU resource scale changed. Check it again.' }
    }
    if ($CandidateId) { $Viewer.CheckStarting() }
    if ($TestAssignment) {
        $vm = New-VM -Name $name -Generation 2 -MemoryStartupBytes 1GB -NoVHD
        if (@(Get-VMHardDiskDrive -VM $vm).Count) { throw 'Expected a diskless VM.' }
    } else {
        $vm = New-VM -Name $name -Path $work -Generation 2 -MemoryStartupBytes $memoryBytes -VHDPath $copy
        # Hyper-V can store the configuration directly under -Path or in a VM-named child.
        $nested = Join-Path $work $name
        if (!$Desktop) { $configFolder = $nested }
        elseif ($vm.ConfigurationLocation.TrimEnd('\') -eq $work) { $configFolder = $work }
        elseif ($vm.ConfigurationLocation.TrimEnd('\') -eq $nested) { $configFolder = $nested }
        else { throw 'The VM configuration is outside the private rental folder.' }
        $attached = @(Get-VMHardDiskDrive -VM $vm)
        if ($attached.Count -ne 1 -or $attached[0].Path -ne $copy) { throw 'Expected only the disposable disk.' }
        if ($workloadDisks) {
            Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 1 -Path $rootCopy
            if ($Desktop) {
                Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 2 -Path $storagePath
            }
        }
    }
    Get-VMNetworkAdapter -VM $vm | Remove-VMNetworkAdapter -Confirm:$false
    if (@(Get-VMNetworkAdapter -VM $vm).Count) { throw 'The lab VM must have no network adapters.' }
    Set-VM -VM $vm -ProcessorCount $cpuCount -StaticMemory -AutomaticCheckpointsEnabled $false -CheckpointType Disabled `
        -AutomaticStartAction Nothing -AutomaticStopAction TurnOff -GuestControlledCacheTypes $true `
        -LowMemoryMappedIoSpace 1GB -HighMemoryMappedIoSpace 32GB
    if ($Boot) { Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate MicrosoftUEFICertificateAuthority }
    if ($CandidateId) {
        $configured = Get-VM -Id $vm.Id
        if (@($configured).Count -ne 1 -or $configured.Id -ne $vm.Id -or $configured.State -ne 'Off' -or
            @(Get-VMNetworkAdapter -VM $configured).Count) { throw 'Expected the assigned offline networkless desktop.' }
        Assert-WorkloadConfiguration $configured $workloadDisks
        $Viewer.CheckStarting()
    } elseif ($workloadDisks) { Assert-WorkloadConfiguration $vm $workloadDisks }
    if ($CandidateId) { $Diagnostic.Stage = 'gpu-attach-failed' }
    Add-VMGpuPartitionAdapter -VM $vm -InstancePath $card.Name @budget
    Assert-Assignment $vm $card $budget
    if ($CandidateId) { $Diagnostic.Stage = 'viewer-service-failed' }
    if ($Viewer) { $Viewer.Register() }
    if ($CandidateId) {
        $Viewer.CheckStarting()
        $Diagnostic.Stage = 'vm-start-failed'
    }
    $vmClock = [Diagnostics.Stopwatch]::StartNew()
    Start-VM -VM $vm
    if ($CandidateId) {
        $Diagnostic.Stage = 'vm-check-failed'
        $Viewer.DesktopStep('BOOT')
    }
    Watch-Assignment $vm.Id $name $card $budget -Diskless:$TestAssignment -Automatic:$ChannelProbe `
        -WorkloadDisks $workloadDisks -Link $Viewer -Clock $vmClock
    if ($ChannelProbe) {
        if ($CandidateId) { $Diagnostic.Stage = 'report-invalid' }
        $summary = Read-ChannelProbe $copy $marker $Diagnostic
        if ($CandidateId) { $Diagnostic.Stage = 'disconnect-failed' }
        if ($Viewer) { $Viewer.VerifyCut() }
        Write-Host $summary
        if (!$workloadDisks) { Write-Host 'Device checks only (1 = detected, 0 = not detected). No GPU compute or graphics workload ran.' }
    }
    if ($CandidateId) { $Diagnostic.Stage = 'cleanup-failed' }
} catch {
    if (!$CandidateId) { throw }
    # Approval can finally arrive from UAC after Stop has already closed the app pipe.
    if (!$work -and $Diagnostic.Stage -ceq 'host-check-failed' -and $Viewer.ApprovalCancelled) {
        $Diagnostic.Stage = $null
        throw [OperationCanceledException]::new('Test cancelled. No VM was created.')
    }
    $startError = $_
    $Diagnostic.FailureErrorId = $startError.FullyQualifiedErrorId
} finally {
    if ($vm -or $work -or ($CandidateId -and $Diagnostic.Stage)) {
        try { Remove-LabResources }
        catch {
            # If startup already failed, keep that error and report the held step separately.
            if ($CandidateId) {
                if (!$Diagnostic['HeldErrorId']) { $Diagnostic.HeldErrorId = $_.FullyQualifiedErrorId }
                Write-Host "Cleanup held: $($Diagnostic.HeldStep) [$($Diagnostic.HeldErrorId)]"
            }
            if (!$startError) { throw }
        }
    }
}
if ($startError) { throw $startError }
if ($GameRender -or ($Viewer -and !$CandidateId)) {
    $picture = Join-Path $image.DirectoryName "$name.bmp"
    Save-LabPicture $picture $marker.Pixels
    Write-Host "Guest test picture: $picture"
}
if ($Viewer) {
    Write-Host 'Cleanup verified: the temporary Hyper-V service ID was removed.'
    if ($CandidateId) {
        $Diagnostic.Stage = $null
        $Diagnostic.Receipt
    }
    else { Write-Host "FCPV5-CLEAN:$($marker.Digest)" }
}
if ($TestAssignment) { Write-Host 'PASS: stable host assignment and active Windows display checked twice. No Ubuntu workload or utilization limit tested.' }
