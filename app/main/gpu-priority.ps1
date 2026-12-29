param([int]$GpuProcess, [long]$CreatedUs, [int]$MainProcess)

$p = Get-CimInstance Win32_Process -Filter "ProcessId=$GpuProcess" -Property ParentProcessId,CommandLine -OperationTimeoutSec 3
if ($p.ParentProcessId -ne $MainProcess -or $p.CommandLine -notmatch '(?:^|\s)--type=gpu-process(?:\s|$)') {
    throw 'Not the FastCompute GPU child.'
}
# Filter at the provider. Sampling every GPU engine with Get-Counter can take seconds.
$engines = @(Get-CimInstance -ClassName Win32_PerfRawData_GPUPerformanceCounters_GPUEngine `
    -Filter "Name LIKE 'pid[_]${GpuProcess}[_]%'" -Property Name,RunningTime -OperationTimeoutSec 3)
if (-not @($engines | Where-Object { $_.RunningTime -gt 0 }).Count) { throw 'No active GPU engine.' }
$ids = @($engines | ForEach-Object {
    if ($_.Name -notmatch "^pid_${GpuProcess}_luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})_phys_\d+_eng_") { throw 'Unknown GPU engine.' }
    "$($Matches[1]),$($Matches[2])"
} | Sort-Object -Unique)
if ($ids.Count -ne 1) { throw 'Multiple active GPU adapters.' }
$high, $low = $ids[0].Split(',')
$report = ConvertTo-Json -InputObject @{
    high = [Convert]::ToInt32($high, 16); low = [Convert]::ToUInt32($low, 16); cards = @([FcGpuAdapters]::List())
} -Depth 3 -Compress

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class FcGpuPriority {
    [DllImport("kernel32.dll")] static extern SafeProcessHandle OpenProcess(uint rights, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(SafeProcessHandle h, out long created, out long exit, out long kernel, out long user);
    [DllImport("gdi32.dll")] static extern int D3DKMTGetProcessSchedulingPriorityClass(SafeProcessHandle h, out int value);
    [DllImport("gdi32.dll")] static extern int D3DKMTSetProcessSchedulingPriorityClass(SafeProcessHandle h, int value);
    const int Normal = 2, AboveNormal = 3;

    static bool Is(SafeProcessHandle h, int expected) {
        int actual;
        return D3DKMTGetProcessSchedulingPriorityClass(h, out actual) == 0 && actual == expected;
    }

    public static void Serve(int pid, long expectedUs, string report) {
        using (var h = OpenProcess(0x1200, false, pid)) { // query limited information + set information
            long created, exit, kernel, user;
            if (h.IsInvalid || !GetProcessTimes(h, out created, out exit, out kernel, out user) ||
                Math.Abs((created - 116444736000000000L) / 10 - expectedUs) > 1)
                throw new Exception("GPU process identity changed.");
            Console.WriteLine(report);
            while (Console.ReadLine() == "run") {
                if (!Is(h, Normal) || D3DKMTSetProcessSchedulingPriorityClass(h, AboveNormal) != 0)
                    throw new Exception("Windows GPU priority unavailable.");
                try {
                    if (!Is(h, AboveNormal)) throw new Exception("GPU priority not applied.");
                    Console.WriteLine("above");
                    // Independently bound the boost even if Electron hangs past its 60 s job deadline.
                    var done = Task.Run(() => Console.ReadLine());
                    if (!done.Wait(65000) || done.Result != "done") return;
                } finally {
                    if (D3DKMTSetProcessSchedulingPriorityClass(h, Normal) != 0 || !Is(h, Normal))
                        throw new Exception("Could not restore GPU priority.");
                }
                Console.WriteLine("normal");
            }
        }
    }
}
'@
[FcGpuPriority]::Serve($GpuProcess, $CreatedUs, $report)
