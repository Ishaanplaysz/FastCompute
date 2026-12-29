# Synthetic Windows responses only. Even -Enable uses a fake system directory and Start-Process.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\app\main\gpu-pv-setup.ps1') -Raw -Encoding UTF8
Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference = 'None'
class SetupWindows {
    static [bool]$Is64BitOperatingSystem
    static [bool]$Is64BitProcess
    static [string]$SystemDirectory = 'Q:\Setup Fixture\System32'
}
$setup = [scriptblock]::Create($source.Replace('[Environment]', '[SetupWindows]'))
$featureNames = 'Microsoft-Hyper-V-Hypervisor', 'Microsoft-Hyper-V-Services', 'Microsoft-Hyper-V-Management-PowerShell'

function Get-ItemPropertyValue($LiteralPath, $Name) {
    if ($LiteralPath -ne 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -or $Name -ne 'EditionID') { throw 'Wrong edition query' }
    $fixture.Edition
}
function Get-CimInstance($ClassName, $Property, $Filter, $OperationTimeoutSec) {
    switch ($ClassName) {
        'Win32_OperatingSystem' {
            [pscustomobject]@{ ProductType = $fixture.Product; BuildNumber = $fixture.Build
                DataExecutionPrevention_Available = $fixture.DEP } | Select-Object -Property $Property
        }
        'Win32_ComputerSystem' {
            [pscustomobject]@{ HypervisorPresent = $fixture.Hypervisor; TotalPhysicalMemory = $fixture.RAM } | Select-Object -Property $Property
        }
        'Win32_Processor' {
            if ($fixture.Hypervisor) { throw 'Processor flags are masked' }
            if ($fixture.NoCPU) { return }
            # The second socket can lack a required capability.
            [pscustomobject]@{ VirtualizationFirmwareEnabled = $true; VMMonitorModeExtensions = $true
                SecondLevelAddressTranslationExtensions = $true } | Select-Object -Property $Property
            [pscustomobject]@{ VirtualizationFirmwareEnabled = $fixture.Firmware; VMMonitorModeExtensions = $fixture.VMX
                SecondLevelAddressTranslationExtensions = $fixture.SLAT } | Select-Object -Property $Property
        }
        'Win32_OptionalFeature' {
            if ($fixture.QueryFailure) { throw 'Synthetic feature query failure' }
            if ($Filter -ne "Name LIKE 'Microsoft-Hyper-V-%'") { throw 'Wrong feature query' }
            foreach ($i in 0..2) {
                if ($null -ne $fixture.States[$i]) {
                    [pscustomobject]@{ Name = $featureNames[$i]; InstallState = [uint32]$fixture.States[$i] }
                }
            }
            if ($fixture.Duplicate) { [pscustomobject]@{ Name = $featureNames[0]; InstallState = 2 } }
            [pscustomobject]@{ Name = 'Microsoft-Hyper-V-Management-Clients'; InstallState = 2 }
        }
        default { throw "Unexpected CIM class: $ClassName" }
    }
}
function Test-Path($LiteralPath, $PathType) {
    switch ($LiteralPath) {
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending' { $fixture.CBS }
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired' { $fixture.Update }
        'Q:\Setup Fixture\System32\dism.exe' { $fixture.Dism -and $PathType -eq 'Leaf' }
        default { throw "Unexpected path: $LiteralPath" }
    }
}
function Get-Service($Name, $ErrorAction) {
    if ($Name -ne 'vmms') { throw 'Wrong service' }
    if ($fixture.Service) { @{ Status = $fixture.Service } }
}
function Start-Process($FilePath, $WorkingDirectory, $ArgumentList, $Verb, $WindowStyle, [switch]$Wait, [switch]$PassThru) {
    $fixture.Starts++
    $fixture.Call = @{} + $PSBoundParameters
    if ($fixture.LaunchError) { throw $fixture.LaunchError }
    @{ ExitCode = $fixture.ExitCode }
}

function Test-Setup($Status, $Changes = @{}, [switch]$Enable, [string[]]$Requested = @(), $Code = $null) {
    $fixture = @{
        OS64 = $true; Native = $true; Product = 1; Build = '19041'; Edition = 'Professional'
        RAM = [uint64]4GB; Hypervisor = $false; DEP = $true; Firmware = $true; VMX = $true; SLAT = $true
        CBS = $false; Update = $false; States = 2,2,2; Service = 'Running'; Dism = $true; Starts = 0; ExitCode = 0
    }
    foreach ($key in $Changes.Keys) { $fixture[$key] = $Changes[$key] }
    [SetupWindows]::Is64BitOperatingSystem = $fixture.OS64
    [SetupWindows]::Is64BitProcess = $fixture.Native
    $json = if ($Enable) { & $setup -Enable } else { & $setup }
    if ($json -isnot [string] -or $json -cnotmatch '\A\[\{\S+\}\]\z') { throw "Expected one compact JSON array: $json" }
    $reply = ConvertFrom-Json -InputObject $json
    if (@($reply).Count -ne 1 -or $reply.status -cne $Status -or $reply.code -ne $Code -or
        ($Status -eq 'failed' -and $reply.code -isnot [int] -and $reply.code -isnot [long])) {
        throw "Expected $Status $Code, got $json (line $($MyInvocation.ScriptLineNumber))"
    }
    if (!$Requested.Count) {
        if ($fixture.Starts) { throw "Unexpected elevation for $Status" }
        return
    }
    $call = $fixture.Call
    $options = @('/Online', '/Quiet', '/NoRestart', '/Enable-Feature', '/All', '/LimitAccess')
    foreach ($name in $Requested) { $options += "/FeatureName:$name" }
    if ($fixture.Starts -ne 1 -or $call.FilePath -ne 'Q:\Setup Fixture\System32\dism.exe' -or
        $call.WorkingDirectory -ne [SetupWindows]::SystemDirectory -or $call.Verb -ne 'RunAs' -or
        !$call.Wait -or !$call.PassThru -or $call.WindowStyle -ne 'Hidden' -or
        ($call.ArgumentList -join ' ') -cne ($options -join ' ')) { throw 'Expected one fixed system DISM request for only disabled features' }
}

Test-Setup 'needed'
foreach ($edition in 'ProfessionalWorkstationN', 'ProfessionalEducation', 'Enterprise', 'EnterpriseSN', 'Education') {
    Test-Setup 'needed' @{ Edition = $edition; Build = '22631'; Hypervisor = $true }
}
Test-Setup 'windows' @{ OS64 = $false } -Enable
Test-Setup 'windows' @{ Build = '19040' } -Enable
Test-Setup 'windows' @{ Product = 3 } -Enable
Test-Setup 'windows' @{ Edition = 'Core' } -Enable
Test-Setup 'windows' @{ Edition = 'ProfessionalOther' } -Enable
Test-Setup 'unavailable' @{ Native = $false } -Enable
Test-Setup 'hardware' @{ RAM = 3GB } -Enable
Test-Setup 'hardware' @{ DEP = $false } -Enable
Test-Setup 'unavailable' @{ DEP = $null } -Enable
Test-Setup 'unavailable' @{ SLAT = $null } -Enable
Test-Setup 'unavailable' @{ Edition = $null } -Enable
Test-Setup 'hardware' @{ VMX = $false } -Enable
Test-Setup 'hardware' @{ SLAT = $false } -Enable
Test-Setup 'firmware' @{ Firmware = $false } -Enable
Test-Setup 'unavailable' @{ Firmware = $null } -Enable
Test-Setup 'unavailable' @{ NoCPU = $true } -Enable
Test-Setup 'unavailable' @{ Hypervisor = $null } -Enable
Test-Setup 'restart' @{ CBS = $true } -Enable
Test-Setup 'restart' @{ Update = $true } -Enable
Test-Setup 'unavailable' @{ QueryFailure = $true } -Enable
Test-Setup 'unavailable' @{ Duplicate = $true } -Enable
Test-Setup 'unavailable' @{ States = 2,2,$null } -Enable
Test-Setup 'unavailable' @{ States = 2,3,1 } -Enable
Test-Setup 'unavailable' @{ States = 4,2,2 } -Enable
Test-Setup 'unavailable' @{ Dism = $false } -Enable
Test-Setup 'service' @{ States = 1,1,1 } -Enable
Test-Setup 'service' @{ States = 1,1,1; Hypervisor = $true; Service = 'Stopped' } -Enable
Test-Setup 'service' @{ States = 1,1,1; Hypervisor = $true; Service = $null } -Enable
Test-Setup 'installed' @{ States = 1,1,1; Hypervisor = $true }
Test-Setup 'installed' @{ States = 1,1,1; Hypervisor = $true } -Enable
Test-Setup 'installed' -Enable -Requested $featureNames
Test-Setup 'installed' @{ States = 1,2,1; Hypervisor = $true } -Enable -Requested $featureNames[1]
Test-Setup 'restart' @{ ExitCode = 3010 } -Enable -Requested $featureNames
Test-Setup 'restart' @{ ExitCode = 1641 } -Enable -Requested $featureNames
Test-Setup 'failed' @{ ExitCode = 0x800F080C } -Enable -Requested $featureNames -Code 0x800F080C
Test-Setup 'failed' @{ ExitCode = $null } -Enable -Requested $featureNames -Code -1
Test-Setup 'failed' @{ LaunchError = [ComponentModel.Win32Exception]::new(5) } -Enable -Requested $featureNames -Code 5
$denied = [InvalidOperationException]::new("Synthetic: $([ComponentModel.Win32Exception]::new(5).Message).")
Test-Setup 'failed' @{ LaunchError = $denied } -Enable -Requested $featureNames -Code $denied.HResult
$cancel = [ComponentModel.Win32Exception]::new(1223)
Test-Setup 'cancelled' @{ LaunchError = [InvalidOperationException]::new('Synthetic', $cancel) } -Enable -Requested $featureNames
Test-Setup 'cancelled' @{ LaunchError = [InvalidOperationException]::new("Synthetic: $($cancel.Message).") } -Enable -Requested $featureNames
Test-Setup 'cancelled' @{ LaunchError = [Runtime.InteropServices.COMException]::new('Synthetic', 0x800704C7) } -Enable -Requested $featureNames
Test-Setup 'cancelled' @{ ExitCode = 1223 } -Enable -Requested $featureNames
'Mocked GPU-PV setup checks passed. No Windows features were changed.'
