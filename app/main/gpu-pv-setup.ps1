# FastCompute runs this check without elevation. Only Windows DISM can request elevation.
param([switch]$Enable)
$ErrorActionPreference = 'Stop'

function Get-SetupResult {
    if (![Environment]::Is64BitOperatingSystem) { return @{ status = 'windows' } }
    # Don't read the redirected registry or run a WOW64 copy of DISM.
    if (![Environment]::Is64BitProcess) { return @{ status = 'unavailable' } }
    $os = Get-CimInstance Win32_OperatingSystem -Property ProductType,BuildNumber,DataExecutionPrevention_Available -OperationTimeoutSec 5
    $edition = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name EditionID
    if (!$os.ProductType -or !$os.BuildNumber -or !$edition -or $os.DataExecutionPrevention_Available -isnot [bool]) {
        return @{ status = 'unavailable' }
    }
    if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 19041 -or
        $edition -notmatch '\A(Professional(Education|Workstation)?|EnterpriseS?|Education)N?\z') {
        return @{ status = 'windows' }
    }

    $pc = Get-CimInstance Win32_ComputerSystem -Property HypervisorPresent,TotalPhysicalMemory -OperationTimeoutSec 5
    if ($pc.HypervisorPresent -isnot [bool] -or $null -eq $pc.TotalPhysicalMemory) { return @{ status = 'unavailable' } }
    if ($pc.TotalPhysicalMemory -lt 4GB -or !$os.DataExecutionPrevention_Available) { return @{ status = 'hardware' } }
    # A running hypervisor can mask all three processor flags, even on a working host.
    if (!$pc.HypervisorPresent) {
        $cpus = @(Get-CimInstance Win32_Processor -Property VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions -OperationTimeoutSec 5)
        if (!$cpus.Count) { return @{ status = 'unavailable' } }
        foreach ($cpu in $cpus) {
            if ($cpu.VirtualizationFirmwareEnabled -isnot [bool]) { return @{ status = 'unavailable' } }
            if (!$cpu.VirtualizationFirmwareEnabled) { return @{ status = 'firmware' } }
            if ($cpu.VMMonitorModeExtensions -isnot [bool] -or $cpu.SecondLevelAddressTranslationExtensions -isnot [bool]) {
                return @{ status = 'unavailable' }
            }
            if (!$cpu.VMMonitorModeExtensions -or !$cpu.SecondLevelAddressTranslationExtensions) { return @{ status = 'hardware' } }
        }
    }

    $version = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion'
    if ((Test-Path -LiteralPath "$version\Component Based Servicing\RebootPending") -or
        (Test-Path -LiteralPath "$version\WindowsUpdate\Auto Update\RebootRequired")) {
        return @{ status = 'restart' }
    }
    $features = @(Get-CimInstance Win32_OptionalFeature -Filter "Name LIKE 'Microsoft-Hyper-V-%'" -OperationTimeoutSec 10)
    $missing = @()
    foreach ($name in 'Microsoft-Hyper-V-Hypervisor', 'Microsoft-Hyper-V-Services', 'Microsoft-Hyper-V-Management-PowerShell') {
        $item = @($features | Where-Object Name -eq $name)
        # Win32_OptionalFeature: only 2 means disabled. Absent/unknown is not permission to install.
        if ($item.Count -ne 1 -or $item[0].InstallState -notin 1,2) { return @{ status = 'unavailable' } }
        if ($item[0].InstallState -eq 2) { $missing += "/FeatureName:$name" }
    }
    if (!$missing.Count) {
        if (!$pc.HypervisorPresent -or (Get-Service vmms -ErrorAction SilentlyContinue).Status -ne 'Running') {
            return @{ status = 'service' }
        }
        return @{ status = 'installed' }
    }
    $system = [Environment]::SystemDirectory
    $dism = "$system\dism.exe"
    if (!(Test-Path -LiteralPath $dism -PathType Leaf)) { return @{ status = 'unavailable' } }
    if (!$Enable) { return @{ status = 'needed' } }

    $options = @('/Online', '/Quiet', '/NoRestart', '/Enable-Feature', '/All', '/LimitAccess') + $missing
    try {
        $process = Start-Process -FilePath $dism -WorkingDirectory $system -ArgumentList $options -Verb RunAs -WindowStyle Hidden -Wait -PassThru
        $code = $process.ExitCode
    } catch {
        $cause = $_.Exception.GetBaseException()
        $code = if ($cause -is [ComponentModel.Win32Exception]) { $cause.NativeErrorCode } else { $cause.HResult }
        # Start-Process can discard the Win32Exception but keep its localized message.
        if ($code -in 1223,0x800704C7 -or ($cause -is [InvalidOperationException] -and
            $cause.Message.Contains([ComponentModel.Win32Exception]::new(1223).Message))) {
            return @{ status = 'cancelled' }
        }
        return @{ status = 'failed'; code = $code }
    }
    if ($code -isnot [int]) { return @{ status = 'failed'; code = -1 } }
    switch ($code) {
        0    { return @{ status = 'installed' } }
        { $_ -in 3010,1641 } { return @{ status = 'restart' } }
        { $_ -in 1223,0x800704C7 } { return @{ status = 'cancelled' } }
        default { return @{ status = 'failed'; code = $code } }
    }
}

try { $result = Get-SetupResult } catch { $result = @{ status = 'unavailable' } }
ConvertTo-Json -InputObject @($result) -Compress
