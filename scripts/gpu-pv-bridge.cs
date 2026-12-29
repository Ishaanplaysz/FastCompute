// Windows PowerShell 5.1, private builds and lab. The elevated process never runs Node
// or Electron. Its only data endpoint is the VM returned by this run's New-VM.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace FastCompute.PvLab
{
    internal static class LocalPipe
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);

        internal static NamedPipeServerStream Listen(string name)
        {
            var acl = new PipeSecurity();
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                PipeAccessRights.FullControl, AccessControlType.Deny));
            acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
                PipeAccessRights.FullControl, AccessControlType.Allow));
            return new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 32768, 32768, acl);
        }

        internal static NamedPipeClientStream Join(string name, int expectedPid)
        {
            var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
                TokenImpersonationLevel.Anonymous);
            try
            {
                pipe.Connect(5000);
                int pid;
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid != expectedPid)
                    throw new IOException("Unexpected GPU-PV launcher.");
                return pipe;
            }
            catch { pipe.Dispose(); throw; }
        }
    }

    public sealed class Launcher : IDisposable
    {
        private readonly NamedPipeServerStream data, report;
        private const string ErrorSuffix = @"(?::[A-Za-z0-9.,_-]{1,120})?";
        private static readonly Regex GuestFailures = new Regex(@"\AFCPV6-FAILED:(?:" + String.Join("|", new[] {
            "no-arc", "probe-failed", "mount-failed", "guest-failed", "arc-failed", "display-failed", "xfce-failed",
            "guest-exit-(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])", "guest-signal-(?:[1-9]|[1-5][0-9]|6[0-4])",
            "glx-failed", "terminal-failed", "link-failed", "gnome-failed",
            "runtime-setup-failed", "machine-id-failed", "storage-check-failed", "storage-format-failed",
            "storage-mount-failed", "device-access-failed", "workspace-failed", "config-failed",
            "devpts-failed", "broker-failed", "isolation-failed", "vsock-failed", "auth-failed",
            "gnome-setup-failed", "pipewire-failed", "gnome-shell-failed", "gnome-capture-failed",
            "gnome-app-failed", "gnome-viewer-failed", "gnome-input-failed"
        }) + @")\z");
        private static readonly Regex WindowsFailures = new Regex(@"\AFCPV6-FAILED:(?:" + String.Join("|", new[] {
            "host-check-failed", "gpu-check-failed", "image-check-failed", "space-check-failed",
            "probe-prepare-failed", "root-prepare-failed", "storage-create-failed", "viewer-prepare-failed",
            "vm-setup-failed", "gpu-attach-failed", "viewer-service-failed", "vm-start-failed",
            "vm-check-failed", "host-link-failed", "connect-timeout", "report-missing", "report-invalid", "key-clear-failed",
            "disconnect-failed", "cleanup-failed"
        }) + ")" + ErrorSuffix + @"\z");
        private static readonly Regex Held = new Regex(@"\AFCPV6-HELD:(?:stop|gpu-remove|vm-remove|service-remove|disk-remove|folder-remove|verify)-failed" +
            ErrorSuffix + @"\z");
        private static readonly Regex Health = new Regex(@"\AFCPV6-HEALTH:[1-9][0-9]{0,5}:(?:x|0|[1-9][0-9]?|100):" +
            @"(x|0|[1-9][0-9]{0,5}):(?:x|0|[1-9][0-9]{0,5}):(?:ok|lost|x):(?:ok|changed|io|x)\z");

        internal static bool IsHealth(string line)
        {
            var match = Health.Match(line);
            return match.Success && (match.Groups[1].Value == "x" || Int32.Parse(match.Groups[1].Value) <= 262144);
        }

        private static bool IsFailure(string report, string receipt)
        {
            var lines = report.Split(new[] { "\r\n" }, StringSplitOptions.None);
            if ((lines.Length != 3 && lines.Length != 4) || lines[lines.Length - 1] != "" ||
                (!GuestFailures.IsMatch(lines[0]) && !WindowsFailures.IsMatch(lines[0])) ||
                (lines.Length == 4 && !IsHealth(lines[1]))) return false;
            string cleanup = lines[lines.Length - 2];
            return cleanup == receipt || Held.IsMatch(cleanup);
        }

        public Launcher(Guid run)
        {
            if (new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
                throw new InvalidOperationException("Launch the viewer from a non-administrator terminal.");
            data = LocalPipe.Listen("FastCompute-PV-data-" + run);
            try { report = LocalPipe.Listen("FastCompute-PV-report-" + run); }
            catch { data.Dispose(); throw; }
        }

        private void Join(Process child)
        {
            var joined = Task.WhenAll(data.WaitForConnectionAsync(), report.WaitForConnectionAsync());
            if (!joined.Wait(15000)) throw new IOException("The approved lab did not connect.");
            foreach (var pipe in new[] { data, report })
            {
                int pid;
                if (!LocalPipe.GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid) || pid != child.Id)
                    throw new IOException("Unexpected GPU-PV worker.");
            }
        }

        public int Relay(Process child)
        {
            Join(child);
            // Keep the final report separate from guest bytes, even after a rental cut.
            var result = new StreamReader(report).ReadToEndAsync();
            var input = Console.OpenStandardInput().CopyToAsync(data, 16384);
            var output = data.CopyToAsync(Console.OpenStandardOutput(), 16384);
            var first = Task.WhenAny(input, output).GetAwaiter().GetResult();
            data.Dispose();
            if (!child.WaitForExit(90000)) throw new IOException("No GPU-PV shutdown confirmation. Check the lab window.");
            if (!result.Wait(5000)) throw new IOException("No GPU-PV cleanup report.");
            Console.Error.Write(result.Result);
            if (child.ExitCode == 0)
            {
                first.GetAwaiter().GetResult();
                if (first != input) throw new IOException("Guest disconnected before the renter.");
            }
            return child.ExitCode;
        }

        // The key is still exactly 32 bytes. After it the engine frames its writes:
        // a zero length renews the lease and is never forwarded to the VM.
        // False means Stop before the first key byte, not a cut of a running rental.
        private async Task<bool> DesktopInput(Stream source, CancellationTokenSource expiry)
        {
            var header = new byte[4];
            var bytes = new byte[16384];
            int remaining = 32;
            bool readingKey = true;
            try
            {
                while (true)
                {
                    while (remaining > 0)
                    {
                        int count = await source.ReadAsync(bytes, 0, Math.Min(bytes.Length, remaining)).ConfigureAwait(false);
                        if (count == 0 && readingKey && remaining == 32) return false;
                        if (count == 0) throw new EndOfStreamException("Incomplete desktop input.");
                        await data.WriteAsync(bytes, 0, count).ConfigureAwait(false);
                        Array.Clear(bytes, 0, count);
                        remaining -= count;
                    }
                    readingKey = false;
                    for (int offset = 0; offset < header.Length; )
                    {
                        int count = await source.ReadAsync(header, offset, header.Length - offset).ConfigureAwait(false);
                        if (count == 0 && offset == 0) return true;
                        if (count == 0) throw new EndOfStreamException("Incomplete desktop frame.");
                        offset += count;
                    }
                    remaining = BitConverter.ToInt32(header, 0);
                    if (remaining < 0 || remaining > (4 << 20)) throw new IOException("Invalid desktop frame size.");
                    if (remaining == 0) expiry.CancelAfter(15000);
                }
            }
            finally { Array.Clear(bytes, 0, bytes.Length); }
        }

        public int RelayDesktop(Process child, string probeHash, string approvedRoot)
        {
            Join(child);
            var result = new StreamReader(report).ReadToEndAsync();
            bool cut, stoppedBeforeKey;
            bool selected = approvedRoot.Contains(":");
            using (var expiry = new CancellationTokenSource(selected ? 480000 : 300000))
            {
                var input = DesktopInput(Console.OpenStandardInput(), expiry);
                var output = data.CopyToAsync(Console.OpenStandardOutput(), 16384);
                var expired = Task.Delay(Timeout.Infinite, expiry.Token);
                var first = Task.WhenAny(input, output, result, expired).GetAwaiter().GetResult();
                if (first == output && output.IsFaulted && !input.IsCompleted)
                    Task.WhenAny(input, result, Task.Delay(1500)).GetAwaiter().GetResult();
                bool ended = input.Status == TaskStatus.RanToCompletion && !expiry.IsCancellationRequested;
                stoppedBeforeKey = selected && ended && !input.Result;
                cut = ended && input.Result && !result.IsCompleted;
            }
            if (!result.IsCompleted)
            {
                // This direction of the report pipe stays usable even with a stalled screen.
                try { report.WriteByte(cut ? (byte)1 : (byte)0); }
                catch (IOException) { cut = false; }
            }
            // Let the worker observe the cancellation byte before a failed progress write.
            if (!cut && !stoppedBeforeKey) data.Dispose();
            if (!child.WaitForExit(45000) || !result.Wait(5000))
                throw new IOException("Desktop shutdown is unverified. Check the approval window.");
            string receipt = "FCPV6-CLEAN:" + probeHash + ":" + approvedRoot;
            if (child.ExitCode != 0)
            {
                // Relay the entire checked record or none of it, never guest logs or a partial receipt.
                if (child.ExitCode == 1 && IsFailure(result.Result, receipt))
                    Console.Error.Write(result.Result);
                else
                    Console.Error.WriteLine(child.ExitCode == 1223 && result.Result == "Test cancelled. No VM was created.\r\n"
                        ? "Test cancelled. No VM was created." : "Desktop failed. Shutdown and cleanup are unverified.");
                return child.ExitCode;
            }
            if ((!cut && !stoppedBeforeKey) || result.Result != receipt + "\r\n")
                throw new IOException("Missing matching desktop shutdown and cleanup confirmation.");
            Console.Error.WriteLine(receipt);
            return 0;
        }

        public void Dispose() { data.Dispose(); report.Dispose(); }
    }

    public sealed class VmEndpoint : EndPoint
    {
        private readonly Guid vm, service;
        public override AddressFamily AddressFamily { get { return (AddressFamily)34; } } // AF_HYPERV

        public VmEndpoint(Guid vm, int port)
        {
            if (port < 65536 || vm == Guid.Empty || vm == new Guid("ffffffff-ffff-ffff-ffff-ffffffffffff") ||
                vm == new Guid("90db8b89-0d35-4f79-8ce9-49ea0ac8b7cd") || vm == new Guid("e0e16197-dd56-4a10-9195-5ee7a155a838") ||
                vm == new Guid("a42e7cda-d03f-480c-9cc2-a4de20abb878") || vm == new Guid("36bd0c5c-7276-4223-88ba-7d03b654c568"))
                throw new ArgumentException("Expected an assigned Hyper-V VM and a private guest port.");
            this.vm = vm;
            service = ServiceId(port);
        }

        internal static Guid ServiceId(int port) { return new Guid(port.ToString("x8") + "-facb-11e6-bd58-64006a7986d3"); }

        public override SocketAddress Serialize()
        {
            // SOCKADDR_HV: family, reserved zero, VM GUID, service GUID (little-endian GUID layout).
            var address = new SocketAddress(AddressFamily, 36);
            int pos = 4;
            foreach (byte b in vm.ToByteArray()) address[pos++] = b;
            foreach (byte b in service.ToByteArray()) address[pos++] = b;
            return address;
        }
    }

    public sealed class Guest : IDisposable
    {
        private const string Services = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization\GuestCommunicationServices";
        private readonly NamedPipeClientStream data;
        public Stream Report { get; private set; }
        public bool Desktop { get; private set; }
        public string Selection { get; private set; }
        public bool Linked { get { return relay != null; } }
        public bool ApprovalCancelled
        {
            get { return Desktop && cut.Status == TaskStatus.RanToCompletion && cut.Result == 1 && signal[0] == 0; }
        }
        private readonly byte[] signal = new byte[1];
        private readonly Task<int> cut;
        private readonly Stopwatch startup = Stopwatch.StartNew();
        private readonly string label;
        private bool stopAttempted;
        private int port;
        private string registered;
        private string healthCopy, healthChallenge;
        private long healthOffset;
        private Guid assigned;
        private Socket socket;
        private Task relay;
        private readonly Stopwatch clock = new Stopwatch();
        private readonly Stopwatch disconnected = new Stopwatch();

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int RegCreateKeyEx(SafeRegistryHandle parent, string name, int reserved,
            string keyClass, int options, int access, IntPtr security, out SafeRegistryHandle key, out int disposition);

        [DllImport("computecore.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern int HcsGetServiceProperties(string query, out IntPtr result);

        public Guest(Guid run, int parent) : this(run, parent, false) {}

        public Guest(Guid run, int parent, bool desktop) : this(run, parent, desktop, null) {}

        public Guest(Guid run, int parent, bool desktop, string selection)
        {
            if (selection != null && (!desktop || !Regex.IsMatch(selection,
                @"\A[a-f0-9]{64}:(gnome|xfce|server):[1-9][0-9]?:[1-9][0-9]{0,2}:[1-9][0-9]?\z")))
                throw new InvalidOperationException("Invalid private desktop selection.");
            Selection = selection;
            data = LocalPipe.Join("FastCompute-PV-data-" + run, parent);
            try
            {
                Report = LocalPipe.Join("FastCompute-PV-report-" + run, parent);
                Desktop = desktop;
                if (Desktop) cut = Report.ReadAsync(signal, 0, 1);
            }
            catch { data.Dispose(); if (Report != null) Report.Dispose(); throw; }
            label = "FastCompute temporary GPU-PV viewer " + run;
        }

        public void CheckStarting()
        {
            if (Desktop && (cut.IsCompleted || (!clock.IsRunning && startup.Elapsed.TotalMinutes >= (Selection == null ? 5 : 8))))
                throw new IOException("GPU-PV desktop disconnected or timed out during startup.");
        }

        public void CheckComputeService()
        {
            CheckStarting();
            IntPtr result = IntPtr.Zero;
            try
            {
                int hr = HcsGetServiceProperties("{\"PropertyTypes\":[\"Basic\"]}", out result);
                if (hr != 0 || result == IntPtr.Zero || Marshal.ReadInt16(result) == 0)
                    throw new IOException("Windows could not verify access to the VM compute service.");
            }
            finally { Marshal.FreeCoTaskMem(result); }
        }

        public void DesktopStep(string step)
        {
            if (!Desktop || Linked || (step != "CHECK" && step != "CONFIRM" && step != "DISKS" && step != "BOOT"))
                throw new InvalidOperationException("Unexpected GPU-PV desktop startup step.");
            CheckStarting();
            var message = Encoding.ASCII.GetBytes("FCPV6-" + step + "\n");
            data.Write(message, 0, message.Length);
        }

        public bool ConfirmDesktop(string target, string action)
        {
            if (!Desktop || port != 0 || Console.IsInputRedirected || Console.IsOutputRedirected)
                throw new InvalidOperationException("Expected an interactive Windows approval window.");
            if (ApprovalCancelled) return false;
            Console.WriteLine(action);
            Console.WriteLine("Target: " + target);
            Console.Write("Type Y and press Enter to start, or N and Enter to cancel [N]: ");
            return ReadApproval(Console.In);
        }

        private bool ReadApproval(TextReader input)
        {
            // ShouldProcess blocks the elevated thread even after Stop. Only this
            // thread can authorize creation; the background reader never can.
            if (cut.IsCompleted) return false;
            var reply = Task.Run(() => input.ReadLine());
            if (Task.WaitAny(cut, reply) == 0) return false;
            string answer = reply.GetAwaiter().GetResult();
            return !cut.IsCompleted && (String.Equals(answer, "Y", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(answer, "Yes", StringComparison.OrdinalIgnoreCase));
        }

        public void CopyDesktopDisk(string source, string copy, long size, string expectedHash)
        {
            bool gnomeRoot = Selection != null && Selection.StartsWith(expectedHash + ":gnome:", StringComparison.Ordinal);
            if (!Desktop || port != 0 || size <= 0 || size > ((gnomeRoot ? 31L : 17L) << 30))
                throw new IOException("Unexpected GPU-PV desktop disk.");
            CheckStarting();
            using (var original = File.Open(source, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (original.Length != size) throw new IOException("The template changed during confirmation.");
                var buffer = new byte[1048576];
                var target = File.Open(copy, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
                try
                {
                    using (target)
                    using (var sha = SHA256.Create())
                    {
                        int count;
                        while ((count = original.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            CheckStarting();
                            target.Write(buffer, 0, count);
                        }
                        target.Flush(true);
                        target.Position = 0;
                        while ((count = target.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            CheckStarting();
                            sha.TransformBlock(buffer, 0, count, buffer, 0);
                        }
                        sha.TransformFinalBlock(buffer, 0, 0);
                        var hash = BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
                        if (target.Length != size || hash != expectedHash)
                            throw new IOException("Linux image hash mismatch.");
                    }
                }
                catch
                {
                    // Only remove a file successfully opened by this call using CreateNew.
                    File.Delete(copy);
                    throw;
                }
            }
        }

        public void Register()
        {
            CheckStarting();
            if (port == 0 || registered != null) throw new InvalidOperationException("Expected one prepared GPU-PV viewer.");
            using (var parent = Registry.LocalMachine.OpenSubKey(Services, true))
            {
                if (parent == null) throw new InvalidOperationException("Missing Hyper-V service registry.");
                string name = VmEndpoint.ServiceId(port).ToString();
                SafeRegistryHandle handle;
                int disposition;
                // REG_OPTION_VOLATILE, KEY_READ | KEY_WRITE. Never adopt an existing service ID.
                int error = RegCreateKeyEx(parent.Handle, name, 0, null, 1, 0x2001f, IntPtr.Zero, out handle, out disposition);
                if (error != 0) throw new Win32Exception(error);
                using (handle)
                {
                    if (disposition != 1) throw new InvalidOperationException("GPU-PV service ID already exists.");
                    registered = name;
                    using (var key = RegistryKey.FromHandle(handle, RegistryView.Registry64))
                    {
                        key.SetValue("ElementName", label, RegistryValueKind.String);
                        if (!label.Equals(key.GetValue("ElementName"))) throw new IOException("GPU-PV registration failed.");
                    }
                }
            }
        }

        private void Unregister()
        {
            if (registered == null) return;
            using (var parent = Registry.LocalMachine.OpenSubKey(Services, true))
            {
                using (var key = parent.OpenSubKey(registered))
                {
                    if (key == null || key.SubKeyCount != 0 || key.ValueCount > 1 ||
                        (key.ValueCount == 1 && !label.Equals(key.GetValue("ElementName"))))
                        throw new IOException("GPU-PV service changed; check ID " + registered);
                }
                parent.DeleteSubKey(registered);
                using (var check = parent.OpenSubKey(registered))
                    if (check != null) throw new IOException("GPU-PV service still registered: " + registered);
            }
            registered = null;
        }

        public void Prepare(string copy, long offset, string nonce, string imageHash)
        {
            CheckStarting();
            if (port != 0 || offset <= 0 || offset % 1048576 != 0) throw new InvalidOperationException("Invalid probe offset.");
            var config = new byte[36];
            try
            {
                int selectedPort;
                using (var rng = RandomNumberGenerator.Create())
                {
                    var bytes = new byte[4];
                    do { rng.GetBytes(bytes); selectedPort = BitConverter.ToInt32(bytes, 0); } while (selectedPort < 65536);
                    if (Desktop)
                    {
                        var random = new byte[16];
                        do
                        {
                            rng.GetBytes(random);
                            healthChallenge = BitConverter.ToString(random).Replace("-", "").ToLowerInvariant();
                        } while (healthChallenge == nonce);
                    }
                }
                BitConverter.GetBytes(selectedPort).CopyTo(config, 0);
                // Ask for the key only after the operator confirmed the VM and both disk copies passed inspection.
                string protocol = Desktop ? "FCPV6" : "FCPV5";
                var request = Encoding.ASCII.GetBytes(protocol + "-KEY\n");
                data.Write(request, 0, request.Length);
                var keyClock = Stopwatch.StartNew();
                for (int i = 4; i < config.Length; )
                {
                    var read = data.ReadAsync(config, i, config.Length - i);
                    var tasks = Desktop ? new Task[] { read, cut } : new Task[] { read };
                    int remaining = Math.Max(0, 5000 - (int)keyClock.ElapsedMilliseconds);
                    if (Task.WaitAny(tasks, remaining) != 0 || read.Result == 0) throw new IOException("Missing one-use viewer key.");
                    i += read.Result;
                }
                CheckStarting();
                if (Array.FindIndex(config, 4, b => b != 0) < 0) throw new IOException("Invalid one-use viewer key.");
                using (var disk = File.Open(copy, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                using (var sha = SHA256.Create())
                {
                    string hash = BitConverter.ToString(sha.ComputeHash(disk)).Replace("-", "");
                    if (!hash.Equals(imageHash, StringComparison.OrdinalIgnoreCase) || disk.Length - offset < 1048576)
                        throw new IOException("Disposable GPU-PV image changed.");
                    disk.Position = offset;
                    var sectors = new byte[1024];
                    if (disk.Read(sectors, 0, sectors.Length) != sectors.Length ||
                        Encoding.ASCII.GetString(sectors, 0, 512).TrimEnd('\0') != protocol + ":" + nonce + ":armed" ||
                        Array.FindIndex(sectors, 512, b => b != 0) >= 0)
                        throw new IOException("Expected an unused " + protocol + " probe and blank key sector.");
                    CheckStarting();
                    disk.Position = offset + 512;
                    disk.Write(config, 0, config.Length);
                    // Only the public selection follows the 36-byte private record.
                    // PID 1 checks it against the disks and clears the whole sector.
                    if (Selection != null)
                    {
                        var description = Encoding.ASCII.GetBytes(Selection);
                        disk.Write(description, 0, description.Length);
                    }
                    if (Desktop)
                    {
                        var sector = new byte[512];
                        Encoding.ASCII.GetBytes("FCPV6-HEALTH:" + healthChallenge + ":armed").CopyTo(sector, 0);
                        healthOffset = offset + 1024;
                        disk.Position = healthOffset;
                        disk.Write(sector, 0, sector.Length);
                        healthCopy = copy;
                    }
                    disk.Flush(true);
                }
                port = selectedPort;
            }
            finally { Array.Clear(config, 0, config.Length); }
        }

        public string ReadHealth()
        {
            if (healthCopy == null) return null;
            var sector = new byte[512];
            using (var disk = File.OpenRead(healthCopy))
            {
                disk.Position = healthOffset;
                if (disk.Read(sector, 0, sector.Length) != sector.Length) return null;
            }
            string record = Encoding.ASCII.GetString(sector).TrimEnd('\0');
            string prefix = "FCPV6-HEALTH:" + healthChallenge + ":";
            if (!record.StartsWith(prefix, StringComparison.Ordinal)) return null;
            string line = "FCPV6-HEALTH:" + record.Substring(prefix.Length);
            return Launcher.IsHealth(line) ? line : null;
        }

        private static bool WaitingForGuest(SocketError error, bool desktop)
        {
            // An interrupted connect alone says nothing about the VM's state.
            // Resample the same VM before retrying, without resetting the deadline.
            return error == SocketError.ConnectionRefused || error == SocketError.TimedOut ||
                (desktop && error == SocketError.Interrupted);
        }

        public void Poll(Guid id)
        {
            if (registered == null || (assigned != Guid.Empty && id != assigned))
                throw new InvalidOperationException("GPU-PV guest changed.");
            if (relay != null)
            {
                if (Desktop && relay.IsCompleted) relay.GetAwaiter().GetResult();
                if (Desktop && cut.IsCompleted) disconnected.Start();
                if (disconnected.Elapsed.TotalSeconds > 25) throw new IOException("GPU-PV guest did not shut down after disconnect.");
                return;
            }
            if (!clock.IsRunning) clock.Start();
            CheckStarting();
            var endpoint = new VmEndpoint(id, port);
            assigned = id;
            // Dual guests also read every byte of the blank disk before formatting it.
            long remaining = (Selection == null ? 100000 : 300000) - clock.ElapsedMilliseconds;
            if (remaining <= 0) throw new IOException("GPU-PV guest socket did not become ready.");
            var candidate = new Socket(endpoint.AddressFamily, SocketType.Stream, (ProtocolType)1);
            try
            {
                candidate.SetSocketOption((SocketOptionLevel)1, (SocketOptionName)1, (int)Math.Min(1500, remaining)); // HVSOCKET_CONNECT_TIMEOUT
                try { candidate.Connect(endpoint); }
                catch (SocketException ex)
                {
                    if (!WaitingForGuest(ex.SocketErrorCode, Desktop)) throw;
                    CheckStarting();
                    return;
                }
                CheckStarting();
                socket = candidate;
                relay = Forward();
            }
            finally { if (socket != candidate) candidate.Dispose(); }
        }

        private async Task Forward()
        {
            try
            {
                using (var guest = new NetworkStream(socket, true))
                {
                    var ready = Encoding.ASCII.GetBytes(Desktop ? "FCPV6\n" : "FCPV5\n");
                    await data.WriteAsync(ready, 0, ready.Length).ConfigureAwait(false);
                    var input = data.CopyToAsync(guest, 16384);
                    var output = guest.CopyToAsync(data, 16384);
                    if (Desktop)
                    {
                        var ended = await Task.WhenAny(cut, input, output).ConfigureAwait(false);
                        if (ended != cut || await cut.ConfigureAwait(false) != 1 || signal[0] != 1)
                            throw new IOException("Desktop connection lost without a rental disconnect.");
                        return;
                    }
                    var first = await Task.WhenAny(input, output).ConfigureAwait(false);
                    await first.ConfigureAwait(false);
                    if (first != input) throw new IOException("Guest closed the connection before rental end.");
                }
            }
            finally { disconnected.Start(); data.Dispose(); }
        }

        public void VerifyCut()
        {
            if (relay == null || !relay.Wait(3000)) throw new IOException("No completed GPU-PV viewer link.");
        }

        public void Stop()
        {
            stopAttempted = true;
            try
            {
                try { data.Dispose(); }
                finally { if (socket != null) socket.Dispose(); }
            }
            finally { Unregister(); }
        }

        public void Dispose() { try { if (!stopAttempted) Stop(); } finally { Report.Dispose(); } }
    }
}
