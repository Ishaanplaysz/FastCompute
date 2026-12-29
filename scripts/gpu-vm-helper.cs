// FastCompute GPU PC helper.
//
// Starts a Linux PC through Windows' Host Compute System and lends it this PC's graphics card.
// The start order and the settings follow Microsoft WSL (https://github.com/microsoft/WSL, MIT licence).
//
//   probe                              what this Windows can do
//   mkdisk child <parent> <file>       a disk that only stores what differs from its parent
//   mkdisk blank <MiB> <file>          an empty disk that grows
//   mkdisk seed <raw image> <file>     a fixed disk made from a raw image
//   relay --vm <guid> --port <n>       127.0.0.1 port to a port inside the PC, until stdin closes
//   serve --pipe <name> --sid <SID>    answers one user over a pipe; needs administrator rights
//   service install|remove --sid <SID> the same as a Windows service for this user; needs administrator rights
//                                      exit code 0 done, 3010 restart Windows first, 2 only virtualization is on, 1 failed
//   service status --sid <SID>         is it there, does it run, which version
//
// Everything it says is UTF-8 JSON, one object per line. Written for C# 5, which every Windows can compile.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: AssemblyTitle("FastCompute GPU PC helper")]
[assembly: AssemblyVersion(FastCompute.GpuVm.Setup.Version + ".0.0.0")]
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace FastCompute.GpuVm
{
    sealed class Fail : Exception
    {
        public readonly string Code;
        public Fail(string code, string detail) : base(detail) { Code = code; }

        public static Fail From(Exception e)
        {
            var known = e as Fail;
            if (known != null) return known;
            if (e is DllNotFoundException || e is EntryPointNotFoundException) return new Fail("hcs-missing", e.Message);
            return new Fail("failed", e.GetType().Name + ": " + e.Message);
        }
    }

    sealed class Obj : Dictionary<string, object>
    {
        public Obj() : base(StringComparer.Ordinal) { }
    }

    static class Json
    {
        public static Dictionary<string, object> Parse(string text)
        {
            object value;
            try { value = new JavaScriptSerializer { MaxJsonLength = 1 << 20, RecursionLimit = 32 }.DeserializeObject(text); }
            catch (Exception e) { throw new Fail("bad-request", "This is not valid JSON: " + e.Message); }
            var map = value as Dictionary<string, object>;
            if (map == null) throw new Fail("bad-request", "A JSON object is needed.");
            return map;
        }

        // JavaScriptSerializer writes < > & ' as \u00xx, which HCS would have to undo. This keeps them readable.
        public static string Write(object value)
        {
            var b = new StringBuilder();
            Put(b, value);
            return b.ToString();
        }

        static void Put(StringBuilder b, object v)
        {
            var text = v as string;
            var map = v as IDictionary<string, object>;
            var list = v as IEnumerable;
            if (v == null) b.Append("null");
            else if (text != null) Quote(b, text);
            else if (v is bool) b.Append((bool)v ? "true" : "false");
            else if (map != null)
            {
                b.Append('{');
                bool first = true;
                foreach (var pair in map)
                {
                    if (!first) b.Append(',');
                    first = false;
                    Quote(b, pair.Key);
                    b.Append(':');
                    Put(b, pair.Value);
                }
                b.Append('}');
            }
            else if (list != null)
            {
                b.Append('[');
                bool first = true;
                foreach (object item in list)
                {
                    if (!first) b.Append(',');
                    first = false;
                    Put(b, item);
                }
                b.Append(']');
            }
            else if (v is double)
            {
                double d = (double)v;
                b.Append(Double.IsNaN(d) || Double.IsInfinity(d) ? "null" : d.ToString("R", CultureInfo.InvariantCulture));
            }
            else if (v is int || v is long || v is uint || v is ulong || v is decimal)
                b.Append(((IFormattable)v).ToString(null, CultureInfo.InvariantCulture));
            else Quote(b, v.ToString());
        }

        static void Quote(StringBuilder b, string s)
        {
            b.Append('"');
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c == '\n') b.Append("\\n");
                else if (c == '\r') b.Append("\\r");
                else if (c == '\t') b.Append("\\t");
                else if (c < 0x20 || c == 0x7f || c == 0x2028 || c == 0x2029 || Char.IsSurrogate(c)) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            b.Append('"');
        }

        public static string Text(IDictionary<string, object> map, string key)
        {
            object v;
            return map.TryGetValue(key, out v) ? v as string : null;
        }

        public static int Number(IDictionary<string, object> map, string key, int min, int max)
        {
            object v;
            if (!map.TryGetValue(key, out v) || !(v is int) || (int)v < min || (int)v > max)
                throw new Fail("bad-request", key + " must be a whole number from " + min + " to " + max + ".");
            return (int)v;
        }

        public static object At(object node, params object[] path)
        {
            foreach (object step in path)
            {
                var map = node as IDictionary<string, object>;
                var list = node as object[];
                if (step is string && map != null && map.TryGetValue((string)step, out node)) continue;
                if (step is int && list != null && (int)step < list.Length) { node = list[(int)step]; continue; }
                return null;
            }
            return node;
        }
    }

    static class Host
    {
        [DllImport("ntdll.dll", ExactSpelling = true)]
        static extern int RtlGetVersion([In, Out] byte[] info);
        [DllImport("shell32.dll", ExactSpelling = true)]
        static extern int SHGetKnownFolderPath(ref Guid folder, uint flags, IntPtr token, out IntPtr path);
        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        static extern bool GlobalMemoryStatusEx([In, Out] byte[] info);

        public static int Build()
        {
            var info = new byte[276];
            BitConverter.GetBytes(info.Length).CopyTo(info, 0);
            return RtlGetVersion(info) == 0 ? BitConverter.ToInt32(info, 12) : 0;
        }

        // All memory of this computer in MB, rounded up to whole GB: Windows hides a little of it.
        public static int RamMb()
        {
            var info = new byte[64];
            BitConverter.GetBytes(info.Length).CopyTo(info, 0);
            if (!GlobalMemoryStatusEx(info)) throw new Fail("failed", "Windows does not say how much memory this computer has.");
            return (int)((BitConverter.ToInt64(info, 8) + (1L << 30) - 1) >> 30) * 1024;
        }

        public static bool Elevated()
        {
            using (var me = WindowsIdentity.GetCurrent()) return new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator);
        }

        public static string HcsState()
        {
            try { using (var service = new ServiceController("vmcompute")) return service.Status == ServiceControllerStatus.Running ? "running" : "stopped"; }
            catch (InvalidOperationException) { return "missing"; }
        }

        // WSL writes its documents as 2.7 on Windows 11 and 2.3 on Windows 10. Go lower only when Windows says it must be lower.
        public static int SchemaMinor()
        {
            int minor = Build() >= 22000 ? 7 : 3, highest = -1;
            IntPtr answer = IntPtr.Zero;
            try
            {
                int hr = Hcs.HcsGetServiceProperties("{\"PropertyTypes\":[\"Basic\"]}", out answer);
                string text = Hcs.Take(answer);
                var versions = hr >= 0 && text != null ? Json.At(Json.Parse(text), "Properties", 0, "SupportedSchemaVersions") as object[] : null;
                foreach (object version in versions ?? new object[0])
                    if (Equals(Json.At(version, "Major"), 2) && Json.At(version, "Minor") is int) highest = Math.Max(highest, (int)Json.At(version, "Minor"));
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            catch (Fail) { }
            return highest < 0 ? minor : Math.Min(minor, highest);
        }

        public static string LocalAppData(IntPtr token)
        {
            var folder = new Guid("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");
            IntPtr path;
            int hr = SHGetKnownFolderPath(ref folder, 0, token, out path);
            string text = Hcs.Take(path);
            if (hr < 0 || String.IsNullOrEmpty(text)) throw new Fail("failed", "Can't find this user's app folder (0x" + hr.ToString("X8") + ").");
            return text.TrimEnd('\\');
        }
    }

    // Graphics cards that Windows can share with a PC.
    sealed class Gpu
    {
        [StructLayout(LayoutKind.Sequential)]
        struct InterfaceData { public int Size; public Guid Class; public int Flags; public IntPtr Reserved; }
        [StructLayout(LayoutKind.Sequential)]
        struct DeviceData { public int Size; public Guid Class; public int Instance; public IntPtr Reserved; }

        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern IntPtr SetupDiGetClassDevsW(ref Guid kind, string enumerator, IntPtr window, int flags);
        [DllImport("setupapi.dll", ExactSpelling = true, SetLastError = true)]
        static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr device, ref Guid kind, int index, ref InterfaceData data);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern bool SetupDiGetDeviceInterfaceDetailW(IntPtr set, ref InterfaceData data, IntPtr detail, int size, out int needed, ref DeviceData device);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern bool SetupDiGetDeviceRegistryPropertyW(IntPtr set, ref DeviceData device, int property, out int type, [Out] byte[] buffer, int size, out int needed);
        [DllImport("setupapi.dll", ExactSpelling = true)]
        static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
        [DllImport("setupapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern bool SetupGetInfDriverStoreLocationW(string inf, IntPtr platform, string locale, StringBuilder path, int size, out int needed);

        public string Name, Vendor, Device, Driver, DriverDate, Folder, Interface;
        public int LinuxLibs;

        public static string LinuxFolder { get { return Path.Combine(Environment.SystemDirectory, "lxss\\lib"); } }

        public Obj Describe()
        {
            return new Obj {
                { "name", Name }, { "vendor", Vendor }, { "device", Device }, { "driver", Driver }, { "driverDate", DriverDate },
                { "folder", Folder == null ? null : Path.GetFileName(Folder) }, { "linuxLibs", LinuxLibs },
            };
        }

        public static List<object> DescribeAll()
        {
            var list = new List<object>();
            foreach (var gpu in All()) list.Add(gpu.Describe());
            return list;
        }

        public static int CountLibs(string folder)
        {
            int count = 0;
            try
            {
                foreach (string file in Directory.EnumerateFiles(folder, "lib*"))
                    if (Path.GetFileName(file).IndexOf(".so", StringComparison.OrdinalIgnoreCase) > 0) count++;
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return count;
        }

        public static List<Gpu> All()
        {
            var found = new List<Gpu>();
            var kind = new Guid("064092b3-625e-43bf-9eb5-dc845897dd59");
            IntPtr set = SetupDiGetClassDevsW(ref kind, null, IntPtr.Zero, 0x2 | 0x10);
            if (set == new IntPtr(-1)) return found;
            try
            {
                for (int i = 0; ; i++)
                {
                    var data = new InterfaceData { Size = Marshal.SizeOf(typeof(InterfaceData)) };
                    if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref kind, i, ref data)) break;
                    var device = new DeviceData { Size = Marshal.SizeOf(typeof(DeviceData)) };
                    int needed;
                    SetupDiGetDeviceInterfaceDetailW(set, ref data, IntPtr.Zero, 0, out needed, ref device);
                    if (needed <= 0) continue;
                    IntPtr detail = Marshal.AllocHGlobal(needed);
                    try
                    {
                        Marshal.WriteInt32(detail, 8);
                        if (!SetupDiGetDeviceInterfaceDetailW(set, ref data, detail, needed, out needed, ref device)) continue;
                        // AI chips are listed here too; only display adapters are graphics cards.
                        if (device.Class != new Guid("4d36e968-e325-11ce-bfc1-08002be10318")) continue;
                        found.Add(Read(set, ref device, Marshal.PtrToStringUni(IntPtr.Add(detail, 4))));
                    }
                    finally { Marshal.FreeHGlobal(detail); }
                }
            }
            finally { SetupDiDestroyDeviceInfoList(set); }
            return found;
        }

        static Gpu Read(IntPtr set, ref DeviceData device, string path)
        {
            var gpu = new Gpu { Interface = path, Name = "Graphics card" };
            var ids = Regex.Match(Property(set, ref device, 1) ?? "", "VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})", RegexOptions.IgnoreCase);
            if (ids.Success) { gpu.Vendor = ids.Groups[1].Value.ToUpperInvariant(); gpu.Device = ids.Groups[2].Value.ToUpperInvariant(); }
            string inf = null, key = Property(set, ref device, 9);
            if (!String.IsNullOrEmpty(key))
                using (var values = Registry.LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Control\\Class\\" + key))
                    if (values != null)
                    {
                        gpu.Name = values.GetValue("DriverDesc") as string ?? gpu.Name;
                        gpu.Driver = values.GetValue("DriverVersion") as string;
                        gpu.DriverDate = Day(values.GetValue("DriverDateData") as byte[]);
                        inf = values.GetValue("InfPath") as string;
                    }
            var store = new StringBuilder(1024);
            int needed;
            if (inf != null && SetupGetInfDriverStoreLocationW(inf, IntPtr.Zero, null, store, store.Capacity, out needed))
            {
                string folder = Path.GetDirectoryName(store.ToString());
                string home = Path.Combine(Environment.SystemDirectory, "DriverStore\\FileRepository");
                if (String.Equals(Path.GetDirectoryName(folder), home, StringComparison.OrdinalIgnoreCase) && Regex.IsMatch(Path.GetFileName(folder), "^[A-Za-z0-9._-]+$"))
                {
                    gpu.Folder = folder;
                    gpu.LinuxLibs = CountLibs(folder);
                }
            }
            return gpu;
        }

        static string Day(byte[] time)
        {
            if (time == null || time.Length != 8) return null;
            try { return DateTime.FromFileTimeUtc(BitConverter.ToInt64(time, 0)).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture); }
            catch (ArgumentOutOfRangeException) { return null; }
        }

        static string Property(IntPtr set, ref DeviceData device, int property)
        {
            var buffer = new byte[4096];
            int type, needed;
            if (!SetupDiGetDeviceRegistryPropertyW(set, ref device, property, out type, buffer, buffer.Length, out needed)) return null;
            string text = Encoding.Unicode.GetString(buffer, 0, Math.Min(needed, buffer.Length));
            int end = text.IndexOf('\0');
            return end < 0 ? text : text.Substring(0, end);
        }
    }

    static class Files
    {
        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        struct Info { public int Attributes; public long Created, Accessed, Written; public int Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string path, uint access, int share, IntPtr security, int disposition, int flags, IntPtr template);
        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern int GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, int size, int flags);

        public const int ShareRead = 1, ShareReadWrite = 3;

        // Call this as the user. Whoever holds the result knows the path can't be swapped for something else.
        public static SafeFileHandle Open(string path, bool folder, int share)
        {
            var file = CreateFileW("\\\\?\\" + path, folder ? 1u : 0x80000000u, share, IntPtr.Zero, 3, 0x00200000 | (folder ? 0x02000000 : 0), IntPtr.Zero);
            try
            {
                if (file.IsInvalid) throw new Fail("bad-file", "Can't open " + path + " (Windows error " + Marshal.GetLastWin32Error() + ").");
                Info info;
                if (!GetFileInformationByHandle(file, out info)) throw new Fail("bad-file", "Can't check " + path + ".");
                if ((info.Attributes & 0x400) != 0) throw new Fail("bad-file", path + " is a link.");
                if (((info.Attributes & 0x10) != 0) != folder) throw new Fail("bad-file", path + (folder ? " is not a folder." : " is not a file."));
                var real = new StringBuilder(1024);
                int length = GetFinalPathNameByHandleW(file, real, real.Capacity, 0);
                if (length <= 0 || length >= real.Capacity || !String.Equals(real.ToString(), "\\\\?\\" + path, StringComparison.OrdinalIgnoreCase))
                    throw new Fail("bad-file", path + " leads somewhere else.");
                return file;
            }
            catch { file.Dispose(); throw; }
        }

        // Call this as the user, while the result of Open is held.
        public static void MayWrite(string path)
        {
            using (var file = CreateFileW("\\\\?\\" + path, 0x40000000, ShareReadWrite, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero))
                if (file.IsInvalid) throw new Fail("bad-file", "This user may not write to " + path + " (Windows error " + Marshal.GetLastWin32Error() + ").");
        }

        public static string Plain(string path, string what)
        {
            bool good = path != null && path.Length > 3 && path.Length <= 200 && Char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\'
                && path.IndexOf(':', 2) < 0 && path.IndexOfAny(new[] { '/', '*', '?', '"', '<', '>', '|' }) < 0;
            try { good = good && String.Equals(Path.GetFullPath(path), path, StringComparison.OrdinalIgnoreCase); }
            catch (Exception) { good = false; }
            if (!good || path.EndsWith("\\", StringComparison.Ordinal)) throw new Fail("bad-request", what + " must be a full, plain path.");
            return path;
        }

        public static string Sha256(Stream stream)
        {
            using (var hash = new SHA256CryptoServiceProvider()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
        }

        public static bool Is(string path, string sha256)
        {
            if (!File.Exists(path)) return false;
            using (var file = File.OpenRead(path)) return Sha256(file) == sha256;
        }
    }

    static class Disk
    {
        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        struct StorageType { public int Device; public Guid Vendor; }

        [DllImport("virtdisk.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern int CreateVirtualDisk(ref StorageType type, string path, int access, IntPtr security, int flags, int providerFlags, IntPtr parameters, IntPtr overlapped, out SafeFileHandle disk);
        [DllImport("virtdisk.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern int OpenVirtualDisk(ref StorageType type, string path, int access, int flags, IntPtr parameters, out SafeFileHandle disk);
        [DllImport("virtdisk.dll", ExactSpelling = true)]
        static extern int GetVirtualDiskInformation(SafeFileHandle disk, ref int size, IntPtr info, out int used);

        static StorageType Kind(string path)
        {
            return new StorageType { Device = path.EndsWith(".vhd", StringComparison.OrdinalIgnoreCase) ? 2 : 3, Vendor = new Guid("EC984AEC-A0F9-47E9-901F-71415A66345B") };
        }

        // The disk this one builds on, as Windows itself finds it, or null. This also works while a PC uses the disk.
        public static string Parent(string path)
        {
            const int size = 8192, noParent = unchecked((int)0xC03A001B);
            var type = Kind(path);
            SafeFileHandle disk = null;
            IntPtr memory = Marshal.AllocHGlobal(size);
            try
            {
                // OPEN_VIRTUAL_DISK_PARAMETERS version 2: only to ask about the disk, and read-only.
                for (int i = 0; i < size; i += 8) Marshal.WriteInt64(memory, i, 0);
                Marshal.WriteInt32(memory, 0, 2);
                Marshal.WriteInt32(memory, 4, 1);
                Marshal.WriteInt32(memory, 8, 1);
                int error = OpenVirtualDisk(ref type, path, 0, 0, memory, out disk);
                if (error != 0) throw new Fail("bad-file", "Windows can't read the disk " + path + " (0x" + error.ToString("X8") + ").");

                // GET_VIRTUAL_DISK_INFO version 3: whether the parent was found at offset 8, its path at 12.
                for (int i = 0; i < size; i += 8) Marshal.WriteInt64(memory, i, 0);
                Marshal.WriteInt32(memory, 0, 3);
                int length = size, used;
                error = GetVirtualDiskInformation(disk, ref length, memory, out used);
                if (error == noParent) return null;
                if (error != 0 || Marshal.ReadInt32(memory, 8) == 0) throw new Fail("bad-file", "Windows can't find the disk that " + path + " builds on (0x" + error.ToString("X8") + ").");
                return Marshal.PtrToStringUni(new IntPtr(memory.ToInt64() + 12));
            }
            finally
            {
                if (disk != null) disk.Dispose();
                Marshal.FreeHGlobal(memory);
            }
        }

        public static void Make(string path, string parent, long bytes)
        {
            var type = Kind(".vhdx");
            // CREATE_VIRTUAL_DISK_PARAMETERS version 2: the version, then its block at offset 8.
            const int block = 8;
            IntPtr parameters = Marshal.AllocHGlobal(256), text = IntPtr.Zero;
            try
            {
                for (int i = 0; i < 256; i += 8) Marshal.WriteInt64(parameters, i, 0);
                Marshal.WriteInt32(parameters, 0, 2);
                if (parent != null)
                {
                    text = Marshal.StringToHGlobalUni(parent);
                    Marshal.WriteIntPtr(parameters, block + 40, text);
                }
                else
                {
                    Marshal.WriteInt64(parameters, block + 16, bytes);
                    Marshal.WriteInt32(parameters, block + 24, 1 << 20);
                    Marshal.WriteInt32(parameters, block + 28, 512);
                    Marshal.WriteInt32(parameters, block + 32, 4096);
                }
                SafeFileHandle disk;
                int error = CreateVirtualDisk(ref type, path, 0, IntPtr.Zero, 0, 0, parameters, IntPtr.Zero, out disk);
                if (disk != null) disk.Dispose();
                if (error == 80 || error == 183) throw new Fail("already-exists", path + " already exists.");
                if (error != 0) throw new Fail("failed", "Windows can't make " + path + " (error " + error + ").");
            }
            finally
            {
                Marshal.FreeHGlobal(parameters);
                if (text != IntPtr.Zero) Marshal.FreeHGlobal(text);
            }
        }

        public static void Seed(string raw, string path)
        {
            const int mib = 1 << 20;
            var data = new FileInfo(raw);
            if (!data.Exists || data.Length == 0 || data.Length > 64 * mib) throw new Fail("bad-file", "The raw image must be 1 byte to 64 MiB.");
            long size = Math.Max(4, (data.Length + mib - 1) / mib) * mib;
            FileStream target;
            try { target = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None); }
            catch (IOException e) { throw new Fail(File.Exists(path) ? "already-exists" : "failed", e.Message); }
            using (target)
            {
                using (var source = data.OpenRead()) source.CopyTo(target);
                target.SetLength(size);
                target.Position = size;
                var footer = Footer(size);
                target.Write(footer, 0, footer.Length);
            }
        }

        static byte[] Footer(long size)
        {
            var f = new byte[512];
            Encoding.ASCII.GetBytes("conectix").CopyTo(f, 0);
            Big(f, 8, 2, 4);
            Big(f, 12, 0x00010000, 4);
            Big(f, 16, -1, 8);
            Big(f, 24, (long)(DateTime.UtcNow - new DateTime(2000, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds, 4);
            Encoding.ASCII.GetBytes("fcvm").CopyTo(f, 28);
            Big(f, 32, 0x00010000, 4);
            Encoding.ASCII.GetBytes("Wi2k").CopyTo(f, 36);
            Big(f, 40, size, 8);
            Big(f, 48, size, 8);
            long sectors = size / 512, tracks = sectors / 17, heads = Math.Max(4, (tracks + 1023) / 1024), perTrack = 17;
            if (tracks >= heads * 1024 || heads > 16) { perTrack = 31; heads = 16; tracks = sectors / 31; }
            if (tracks >= heads * 1024) { perTrack = 63; heads = 16; tracks = sectors / 63; }
            Big(f, 56, tracks / heads, 2);
            f[58] = (byte)heads;
            f[59] = (byte)perTrack;
            Big(f, 60, 2, 4);
            Guid.NewGuid().ToByteArray().CopyTo(f, 68);
            uint sum = 0;
            foreach (byte b in f) sum += b;
            Big(f, 64, ~sum, 4);
            return f;
        }

        static void Big(byte[] target, int at, long value, int bytes)
        {
            for (int i = 0; i < bytes; i++) target[at + i] = (byte)(value >> (8 * (bytes - 1 - i)));
        }
    }

    static class Hcs
    {
        const string Dll = "computecore.dll";
        public delegate void EventCallback(IntPtr data, IntPtr context);

        [DllImport(Dll, ExactSpelling = true)] static extern IntPtr HcsCreateOperation(IntPtr context, IntPtr callback);
        [DllImport(Dll, ExactSpelling = true)] static extern void HcsCloseOperation(IntPtr operation);
        [DllImport(Dll, ExactSpelling = true)] static extern int HcsWaitForOperationResult(IntPtr operation, uint ms, out IntPtr result);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsCreateComputeSystem(string id, string document, IntPtr operation, IntPtr security, out IntPtr system);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsOpenComputeSystem(string id, uint access, out IntPtr system);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsStartComputeSystem(IntPtr system, IntPtr operation, string options);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsTerminateComputeSystem(IntPtr system, IntPtr operation, string options);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsModifyComputeSystem(IntPtr system, IntPtr operation, string change, IntPtr token);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsGetComputeSystemProperties(IntPtr system, IntPtr operation, string query);
        [DllImport(Dll, ExactSpelling = true)] public static extern int HcsSetComputeSystemCallback(IntPtr system, int options, IntPtr context, EventCallback callback);
        [DllImport(Dll, ExactSpelling = true)] public static extern void HcsCloseComputeSystem(IntPtr system);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsGrantVmAccess(string id, string path);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsRevokeVmAccess(string id, string path);
        [DllImport(Dll, CharSet = CharSet.Unicode, ExactSpelling = true)] public static extern int HcsGetServiceProperties(string query, out IntPtr result);

        public const int AlreadyStopped = unchecked((int)0x80370110);

        public static string Take(IntPtr text)
        {
            if (text == IntPtr.Zero) return null;
            string copy = Marshal.PtrToStringUni(text);
            Marshal.FreeCoTaskMem(text);
            return copy;
        }

        // The answer text also explains failures, so callers get it either way.
        public static int Run(Func<IntPtr, int> begin, uint ms, out string answer)
        {
            answer = null;
            IntPtr operation = HcsCreateOperation(IntPtr.Zero, IntPtr.Zero);
            if (operation == IntPtr.Zero) return unchecked((int)0x8007000E);
            try
            {
                int hr = begin(operation);
                if (hr < 0) return hr;
                IntPtr text;
                hr = HcsWaitForOperationResult(operation, ms, out text);
                answer = Take(text);
                return hr;
            }
            finally { HcsCloseOperation(operation); }
        }

        public static Fail Explain(string code, string step, int hr, string answer)
        {
            uint u = unchecked((uint)hr);
            if (u == 0x80370102 || u == 0x80070424 || u == 0x80070422) code = "hcs-missing";
            else if (u == 0x8037011B || (u == 0x80070005 && code == "create-failed")) code = "hcs-denied";
            else if (code == "create-failed" && (u == 0x8037010F || u == 0x800700B7)) code = "already-exists";
            else if (u == 0x80370118) code = "timeout";
            return new Fail(code, step + " failed with 0x" + u.ToString("X8") + (String.IsNullOrEmpty(answer) ? "." : ": " + answer));
        }
    }

    // A socket into a PC without any network card.
    sealed class HvEndPoint : EndPoint
    {
        readonly Guid vm, service;
        public HvEndPoint(Guid vm, int port)
        {
            this.vm = vm;
            service = new Guid(port.ToString("x8") + "-facb-11e6-bd58-64006a7986d3");
        }

        public override AddressFamily AddressFamily { get { return (AddressFamily)34; } }
        public override EndPoint Create(SocketAddress address) { return this; }
        public override SocketAddress Serialize()
        {
            var address = new SocketAddress(AddressFamily, 36);
            int at = 4;
            foreach (byte b in vm.ToByteArray()) address[at++] = b;
            foreach (byte b in service.ToByteArray()) address[at++] = b;
            return address;
        }

        public static Socket Connect(Guid vm, int port, int timeoutMs)
        {
            var socket = new Socket((AddressFamily)34, SocketType.Stream, (ProtocolType)1);
            try
            {
                socket.SetSocketOption((SocketOptionLevel)1, (SocketOptionName)1, timeoutMs);
                socket.Connect(new HvEndPoint(vm, port));
                return socket;
            }
            catch { socket.Close(); throw; }
        }

        static readonly HashSet<Guid> Special = new HashSet<Guid> {
            Guid.Empty, new Guid("ffffffff-ffff-ffff-ffff-ffffffffffff"), new Guid("90db8b89-0d35-4f79-8ce9-49ea0ac8b7cd"),
            new Guid("e0e16197-dd56-4a10-9195-5ee7a155a838"), new Guid("a42e7cda-d03f-480c-9cc2-a4de20abb878"), new Guid("36bd0c5c-7276-4223-88ba-7d03b654c568"),
        };

        public static Guid ParseVm(string text)
        {
            Guid vm;
            if (text == null || !Guid.TryParseExact(text, "D", out vm) || Special.Contains(vm)) throw new Fail("bad-request", "vm must be the ID of one PC.");
            return vm;
        }
    }

    sealed class Relay : IDisposable
    {
        readonly TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
        readonly Guid vm;
        readonly int port;
        readonly Action<string> note;
        volatile bool closed;
        public readonly int Port;

        public Relay(Guid vm, int port, Action<string> note)
        {
            this.vm = vm;
            this.port = port;
            this.note = note;
            listener.ExclusiveAddressUse = true;
            listener.Start(16);
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            new Thread(Accept) { IsBackground = true }.Start();
        }

        public void Dispose()
        {
            closed = true;
            listener.Stop();
        }

        void Accept()
        {
            while (!closed)
            {
                Socket client;
                try { client = listener.AcceptSocket(); }
                catch (Exception)
                {
                    if (closed) return;
                    Thread.Sleep(50);
                    continue;
                }
                new Thread(delegate() { Carry(client); }) { IsBackground = true }.Start();
            }
        }

        void Carry(Socket client)
        {
            Socket guest = null;
            var said = new HashSet<SocketError>();
            try
            {
                client.NoDelay = true;
                DateTime until = DateTime.UtcNow.AddSeconds(90);
                while (guest == null)
                {
                    try { guest = HvEndPoint.Connect(vm, port, 2000); }
                    catch (SocketException e)
                    {
                        if (said.Add(e.SocketErrorCode)) note("The PC's port " + port + " does not answer yet: " + e.SocketErrorCode);
                        bool left = client.Poll(0, SelectMode.SelectRead) && client.Available == 0;
                        if (closed || left || DateTime.UtcNow > until) return;
                        Thread.Sleep(250);
                    }
                }
                Socket inside = guest;
                var back = new Thread(delegate() { Pump(inside, client); }) { IsBackground = true };
                back.Start();
                Pump(client, inside);
                back.Join();
            }
            catch (Exception e) { note("Relay: " + e.Message); }
            finally
            {
                client.Close();
                if (guest != null) guest.Close();
            }
        }

        static void Pump(Socket from, Socket to)
        {
            var buffer = new byte[131072];
            try
            {
                int count;
                while ((count = from.Receive(buffer)) > 0)
                    for (int sent = 0; sent < count; ) sent += to.Send(buffer, sent, count - sent, SocketFlags.None);
                to.Shutdown(SocketShutdown.Send);
            }
            catch (Exception)
            {
                from.Close();
                to.Close();
            }
        }
    }

    // Test-only changes to how a PC is started. Refused unless the helper itself was started with --lab.
    sealed class Lab
    {
        static readonly HashSet<string> Droppable = new HashSet<string> {
            "Numa", "HighMmioGapInMB", "HighMmioBaseInMB", "AllowOvercommit", "EnableDeferredCommit", "EnableColdDiscardHint", "ComPorts",
            "DebugOptions", "StopOnReset", "UseUtc", "HvSocketConfig", "SupportCompressedVolumes", "AlwaysAllowSparseFiles", "SupportEncryptedFiles",
            "AllowVendorExtension", "DisableGdiAcceleration", "DisablePresentation",
        };

        public int Minor = -1, ShareFlags = 0x21;
        public string Kernel = "vmlinuz", GpuMode = "Mirror";
        public bool GpuInDocument, SharesInDocument;
        public readonly HashSet<string> Drop = new HashSet<string>();

        public static Lab Read(object value)
        {
            var lab = new Lab();
            if (value == null) return lab;
            var map = value as Dictionary<string, object>;
            if (map == null) throw new Fail("bad-request", "lab must be an object.");
            foreach (var pair in map)
            {
                string text = pair.Value as string;
                if (pair.Key == "schema" && text != null && Regex.IsMatch(text, "^2\\.[3-7]$")) lab.Minor = text[2] - '0';
                else if (pair.Key == "kernel" && (text == "vmlinuz" || text == "vmlinux")) lab.Kernel = text;
                else if (pair.Key == "gpuMode" && (text == "Mirror" || text == "List")) lab.GpuMode = text;
                else if (pair.Key == "gpuWhen" && (text == "after" || text == "document")) lab.GpuInDocument = text == "document";
                else if (pair.Key == "sharesWhen" && (text == "after" || text == "document")) lab.SharesInDocument = text == "document";
                else if (pair.Key == "shareFlags" && pair.Value is int && ((int)pair.Value & 1) == 1 && ((int)pair.Value & ~0x7D) == 0) lab.ShareFlags = (int)pair.Value;
                else if (pair.Key == "drop" && pair.Value is object[])
                    foreach (object item in (object[])pair.Value)
                    {
                        if (!(item is string) || !Droppable.Contains((string)item)) throw new Fail("bad-request", "lab.drop has an unknown name.");
                        lab.Drop.Add((string)item);
                    }
                else throw new Fail("bad-request", "lab." + pair.Key + " is not allowed.");
            }
            return lab;
        }

        public object Strip(object node)
        {
            var map = node as Obj;
            var list = node as List<object>;
            if (map != null)
                foreach (string key in new List<string>(map.Keys))
                {
                    if (Drop.Contains(key)) map.Remove(key);
                    else Strip(map[key]);
                }
            if (list != null) foreach (object item in list) Strip(item);
            return node;
        }
    }

    sealed class Share
    {
        public string Name, Folder;
        public Obj Settings(int flags)
        {
            return new Obj { { "Name", Name }, { "AccessName", Name }, { "Path", Folder }, { "Port", 50001 }, { "Flags", flags } };
        }
    }

    // Counts how often the graphics cards stopped answering. Three times in a minute is too often: when that goes on, Windows
    // itself crashes. Six times in ten minutes is too, or a renter could freeze the screen again and again by hanging it slowly.
    sealed class HangCount
    {
        readonly Queue<long> times = new Queue<long>();

        // Is it too often now?
        public bool Add(long nowMs, int weight)
        {
            while (times.Count > 0 && nowMs - times.Peek() > 600000) times.Dequeue();
            for (int i = 0; i < weight; i++) times.Enqueue(nowMs);
            int lately = 0;
            foreach (long time in times) if (nowMs - time <= 60000) lately++;
            return lately >= 3 || times.Count >= 6;
        }
    }

    // What Windows' trace says when a part of a graphics card had to be restarted.
    sealed class EngineReset
    {
        public string Step, Program = "";
        public ulong Card, Context, ProcessId;
        public uint Node, Status;
        public bool LockedOut;

        public static EngineReset Read(string name, byte[] data)
        {
            var reset = new EngineReset { Step = name.Substring("ResetEngine".Length) };
            try
            {
                var input = new BinaryReader(new MemoryStream(data));
                if (reset.Step == "Info") input.ReadUInt16();
                reset.Card = input.ReadUInt64();
                input.ReadBytes(input.ReadUInt16());
                if (reset.Step == "Start")
                {
                    input.ReadBytes(24);
                    reset.Context = input.ReadUInt64();
                    reset.Node = input.ReadUInt32();
                }
                else if (reset.Step == "End")
                {
                    reset.Context = input.ReadUInt64();
                    input.ReadUInt32();
                    reset.Status = input.ReadUInt32();
                }
                else
                {
                    while (input.ReadUInt16() != 0) { }
                    input.ReadUInt32();
                    reset.Context = input.ReadUInt64();
                    input.ReadUInt32();
                    reset.ProcessId = input.ReadUInt64();
                    for (byte c; (c = input.ReadByte()) != 0; ) reset.Program += c >= 0x20 && c < 0x7f ? (char)c : '?';
                    input.ReadUInt32();
                    reset.LockedOut = input.ReadUInt32() != 0;
                }
            }
            catch (EndOfStreamException) { } // A message that is too short still says that the card hung.
            return reset;
        }

        public override string ToString()
        {
            string text = "reset " + Step + ", card 0x" + Card.ToString("X");
            if (Step == "Start") return text + ", engine " + Node;
            if (Step == "End") return text + ", result 0x" + Status.ToString("X8");
            return text + ", program " + Program + " (" + ProcessId + ")" + (LockedOut ? ", locked out" : "");
        }
    }

    // Watches the graphics cards while a PC uses them and tells it when they stopped answering too often. Windows' trace
    // needs administrator rights and knows every restarted part of a card; Windows' counter knows only whole cards.
    sealed class HangWatch
    {
        public static readonly Guid Windows = new Guid("c6998471-62cd-424d-a9a3-fe4c1fa378a4");

        delegate void RecordListener(IntPtr record);
        [StructLayout(LayoutKind.Sequential)]
        struct CardList { public int Count; public IntPtr Cards; }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern int StartTraceW(out ulong session, string name, IntPtr settings);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        static extern int ControlTraceW(ulong session, string name, IntPtr settings, uint what);
        [DllImport("advapi32.dll", ExactSpelling = true)]
        static extern int EnableTraceEx2(ulong session, ref Guid provider, uint what, byte level, ulong any, ulong all, uint timeout, IntPtr more);
        [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
        static extern ulong OpenTraceW(IntPtr source);
        [DllImport("advapi32.dll", ExactSpelling = true)]
        static extern int ProcessTrace(ulong[] sources, uint count, IntPtr from, IntPtr to);
        [DllImport("advapi32.dll", ExactSpelling = true)]
        static extern int CloseTrace(ulong source);
        [DllImport("gdi32.dll", ExactSpelling = true)]
        static extern int D3DKMTEnumAdapters2(ref CardList list);
        [DllImport("gdi32.dll", ExactSpelling = true)]
        static extern int D3DKMTCloseAdapter(ref uint card);
        [DllImport("gdi32.dll", ExactSpelling = true)]
        static extern int D3DKMTQueryStatistics(IntPtr question);

        sealed class Guest : IDisposable
        {
            public HangWatch Watch;
            public Action<string> TooMany, Log;
            public int Told;
            public void Dispose() { Watch.Leave(this); }
        }

        const uint Stop = 1, Flush = 3;
        readonly string name;
        readonly Guid provider;
        readonly RecordListener listener; // Windows calls it, so it must not be cleaned up.
        readonly object door = new object(), counting = new object();
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly HangCount hangs = new HangCount();
        readonly HashSet<ulong> running = new HashSet<ulong>();
        volatile Guest[] guests = new Guest[0];
        ManualResetEvent over;
        Thread looker, reader;
        ulong session;

        public HangWatch(string name, Guid provider)
        {
            this.name = name;
            this.provider = provider;
            listener = OnRecord;
        }

        // The hangs of the last ten minutes still count when the next PC joins, so a new PC is no way around the limit.
        public IDisposable Join(Action<string> tooMany, Action<string> log)
        {
            var guest = new Guest { Watch = this, TooMany = tooMany, Log = log };
            lock (door)
            {
                var all = new List<Guest>(guests);
                all.Add(guest);
                guests = all.ToArray();
                if (all.Count == 1) Open();
            }
            return guest;
        }

        void Leave(Guest guest)
        {
            lock (door)
            {
                var all = new List<Guest>(guests);
                if (!all.Remove(guest)) return;
                guests = all.ToArray();
                if (all.Count == 0) Close();
            }
        }

        void Open()
        {
            var end = over = new ManualResetEvent(false);
            int error = Listen();
            if (error != 0) Say("Windows' trace can't be read (" + error + "), so only hangs of a whole card are seen.");
            looker = new Thread(delegate() { try { Look(end); } catch (Exception e) { Say("card watch: " + e.Message); } }) { IsBackground = true };
            looker.Start();
        }

        void Close()
        {
            over.Set();
            looker.Join(3000);
            if (session != 0) Control(session, Stop);
            session = 0;
            if (reader != null) reader.Join(3000);
            reader = null;
            lock (counting) running.Clear();
        }

        int Listen()
        {
            int error = Begin();
            if (error == 183) // left over from a helper that crashed
            {
                Control(0, Stop);
                error = Begin();
            }
            if (error != 0) { session = 0; return error; }
            Guid id = provider;
            error = EnableTraceEx2(session, ref id, 1, 5, 0x10, 0x400000000010, 0, IntPtr.Zero);
            if (error == 0) error = ReadTrace();
            if (error != 0) { Control(session, Stop); session = 0; }
            return error;
        }

        int Begin()
        {
            IntPtr settings = Settings();
            try { return StartTraceW(out session, name, settings); }
            finally { Marshal.FreeHGlobal(settings); }
        }

        int Control(ulong id, uint what)
        {
            IntPtr settings = Settings();
            try { return ControlTraceW(id, id == 0 ? name : null, settings, what); }
            finally { Marshal.FreeHGlobal(settings); }
        }

        // EVENT_TRACE_PROPERTIES: small buffers, live, passed on every second at the latest.
        IntPtr Settings()
        {
            int size = 120 + (name.Length + 1) * 2;
            IntPtr settings = Zeros(size);
            Marshal.WriteInt32(settings, 0, size);
            Marshal.WriteInt32(settings, 40, 1);
            Marshal.WriteInt32(settings, 44, 0x20000);
            Marshal.WriteInt32(settings, 48, 16);
            Marshal.WriteInt32(settings, 64, 0x100);
            Marshal.WriteInt32(settings, 68, 1);
            Marshal.WriteInt32(settings, 116, 120);
            return settings;
        }

        int ReadTrace()
        {
            IntPtr source = Zeros(448), title = Marshal.StringToHGlobalUni(name); // EVENT_TRACE_LOGFILEW
            Marshal.WriteIntPtr(source, 8, title);
            Marshal.WriteInt32(source, 28, 0x10000100);
            Marshal.WriteIntPtr(source, 424, Marshal.GetFunctionPointerForDelegate(listener));
            ulong trace = OpenTraceW(source);
            if (trace == UInt64.MaxValue)
            {
                int error = Marshal.GetLastWin32Error();
                Marshal.FreeHGlobal(source);
                Marshal.FreeHGlobal(title);
                return error == 0 ? -1 : error;
            }
            reader = new Thread(delegate()
            {
                ProcessTrace(new[] { trace }, 1, IntPtr.Zero, IntPtr.Zero); // It comes back when the session ends.
                CloseTrace(trace);
                Marshal.FreeHGlobal(source);
                Marshal.FreeHGlobal(title);
            }) { IsBackground = true };
            reader.Start();
            return 0;
        }

        void Look(ManualResetEvent end)
        {
            var seen = new Dictionary<long, int>();
            IntPtr question = Marshal.AllocHGlobal(8192);
            try
            {
                Meet(question, seen);
                int cards = seen.Count;
                while (!end.WaitOne(200))
                {
                    if (session != 0) Control(session, Flush);
                    foreach (long card in new List<long>(seen.Keys))
                    {
                        int before = seen[card], now = Hangs(question, card);
                        if (now < 0) { seen.Remove(card); continue; }
                        seen[card] = now;
                        // A whole card is worse than a part of it: twice in a minute is too often.
                        if (now > before) Count(Math.Min(3, 2 * (now - before)), "whole card 0x" + card.ToString("X") + " restarted");
                    }
                    if (seen.Count < cards) Meet(question, seen);
                }
            }
            finally { Marshal.FreeHGlobal(question); }
        }

        static void Meet(IntPtr question, Dictionary<long, int> seen)
        {
            foreach (long card in Cards())
            {
                int now = seen.ContainsKey(card) ? -1 : Hangs(question, card);
                if (now >= 0) seen[card] = now;
            }
        }

        static List<long> Cards()
        {
            var cards = new List<long>();
            var list = new CardList();
            if (D3DKMTEnumAdapters2(ref list) < 0 || list.Count < 1) return cards;
            IntPtr block = list.Cards = Zeros(list.Count * 20);
            try
            {
                if (D3DKMTEnumAdapters2(ref list) < 0) return cards;
                for (int i = 0; i < list.Count; i++)
                {
                    uint handle = (uint)Marshal.ReadInt32(block, i * 20);
                    cards.Add(Marshal.ReadInt64(block, i * 20 + 4));
                    D3DKMTCloseAdapter(ref handle);
                }
                return cards;
            }
            finally { Marshal.FreeHGlobal(block); }
        }

        // How often Windows had to restart this whole card so far; -1 when it can't say.
        static int Hangs(IntPtr question, long card)
        {
            for (int i = 0; i < 8192; i += 8) Marshal.WriteInt64(question, i, 0);
            Marshal.WriteInt64(question, 4, card);
            return D3DKMTQueryStatistics(question) < 0 ? -1 : Marshal.ReadInt32(question, 40);
        }

        // Windows calls this for every message (EVENT_RECORD), so no error may leave it.
        public void OnRecord(IntPtr record)
        {
            try
            {
                if (new Guid(Bytes(IntPtr.Add(record, 24), 16)) != provider) return;
                string about = null;
                IntPtr items = Marshal.ReadIntPtr(record, 88);
                for (int i = 0, count = (ushort)Marshal.ReadInt16(record, 84); i < count; i++)
                {
                    IntPtr item = IntPtr.Add(items, i * 16);
                    if (Marshal.ReadInt16(item, 2) == 11) about = NameOf(Bytes(Marshal.ReadIntPtr(item, 8), (ushort)Marshal.ReadInt16(item, 6)));
                }
                if (about != "ResetEngineStart" && about != "ResetEngineEnd" && about != "ResetEngineInfo") return;
                var reset = EngineReset.Read(about, Bytes(Marshal.ReadIntPtr(record, 96), (ushort)Marshal.ReadInt16(record, 86)));
                string text = reset + ", " + (DateTime.UtcNow.ToFileTimeUtc() - Marshal.ReadInt64(record, 16)) / 10000 + " ms ago";
                // One hang gives up to three messages, and any of them can get lost.
                bool first;
                lock (counting)
                {
                    first = reset.Step == "Start" || !running.Contains(reset.Context);
                    if (reset.Step == "Info") running.Remove(reset.Context);
                    else running.Add(reset.Context);
                }
                if (first) Count(1, text);
                else Say(text);
            }
            catch (Exception) { }
        }

        // The name stands behind the size and the tags (every tag byte but the last has its high bit set).
        static string NameOf(byte[] schema)
        {
            int start = 2;
            while (start < schema.Length && (schema[start] & 0x80) != 0) start++;
            start++;
            int end = start < schema.Length ? Array.IndexOf(schema, (byte)0, start) : -1;
            return end < 0 ? null : Encoding.UTF8.GetString(schema, start, end - start);
        }

        // Ending a PC takes a while and also closes this watch, so that never happens on the watch's own threads.
        void Count(int weight, string what)
        {
            bool tooMany;
            lock (counting) tooMany = hangs.Add(clock.ElapsedMilliseconds, weight);
            foreach (var guest in guests)
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        if (tooMany && Interlocked.Exchange(ref guest.Told, 1) == 0) guest.TooMany("The graphics card stopped answering too often. Last: " + what);
                        guest.Log(what);
                    }
                    catch (Exception) { }
                });
        }

        void Say(string what)
        {
            foreach (var guest in guests)
                ThreadPool.QueueUserWorkItem(delegate { try { guest.Log(what); } catch (Exception) { } });
        }

        static IntPtr Zeros(int size)
        {
            IntPtr block = Marshal.AllocHGlobal(size);
            Marshal.Copy(new byte[size], 0, block, size);
            return block;
        }

        static byte[] Bytes(IntPtr from, int count)
        {
            var bytes = new byte[count];
            if (count > 0) Marshal.Copy(from, bytes, 0, count);
            return bytes;
        }
    }

    // One PC, from its files to its end. Everything it opened is given back in Finish, whichever way it ends.
    sealed class Machine
    {
        static readonly string[] DiskFiles = { "root.vhdx", "data.vhdx", "swap.vhdx", "seed.vhd" };
        static readonly Dictionary<string, string> MicrosoftLibs = new Dictionary<string, string> {
            { "libd3d12.so", "b3d78d409a4dbbe8612551fc0c0d746d3e58d7997ee7eba78ce1064d77cfa8c3" },
            { "libd3d12core.so", "a4104a2022932d8e6c714f103ebd89db1c5bdbf36fe92151c88d3d93d4e3894d" },
            { "libdxcore.so", "83d1671a839bcf71709349e77cd68341515df2e63080765618876996a0f4190c" },
        };
        // The PC gets Microsoft's files from here. Only administrators can change this folder, so nobody can add others.
        static readonly string LibFolder = Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "wsl-lib");

        static readonly Dictionary<long, Machine> Known = new Dictionary<long, Machine>();
        static readonly Hcs.EventCallback Listener = OnEvent;
        static long lastKey;

        public readonly string Id;
        public string RuntimeId;
        readonly Guid vm;
        readonly Connection owner;
        readonly string dir, image;
        readonly int cores, ramMb;
        readonly bool wantsGpu;
        readonly HashSet<string> without = new HashSet<string>();
        readonly Lab lab;
        readonly long key = Interlocked.Increment(ref lastKey);

        readonly List<IDisposable> held = new List<IDisposable>();
        readonly Dictionary<string, FileStream> libs = new Dictionary<string, FileStream>();
        readonly List<string> granted = new List<string>();
        readonly List<Share> shares = new List<Share>();
        readonly List<string> drivers = new List<string>();
        List<Gpu> gpus = new List<Gpu>();
        NamedPipeServerStream serial;
        FileStream serialLog;
        string kernelLine;

        readonly object gate = new object();
        readonly ManualResetEvent ended = new ManualResetEvent(false);
        IntPtr creator, handle;
        int users, finished;
        bool closed, announced;
        volatile bool terminated;
        volatile string hung;
        string crash;
        Obj farewell;
        public string Kind;

        public Machine(Connection owner, Dictionary<string, object> ask, Lab lab)
        {
            this.owner = owner;
            this.lab = lab;
            vm = HvEndPoint.ParseVm(Json.Text(ask, "vm"));
            Id = vm.ToString("D");
            dir = Files.Plain(Json.Text(ask, "dir"), "dir");
            image = Files.Plain(Json.Text(ask, "image"), "image");
            string home = owner.LocalAppData + "\\FastCompute\\";
            if (!dir.StartsWith(home, StringComparison.OrdinalIgnoreCase) || !image.StartsWith(home, StringComparison.OrdinalIgnoreCase))
                throw new Fail("bad-request", "dir and image must be inside " + home);
            cores = Json.Number(ask, "cores", 1, Environment.ProcessorCount);
            ramMb = Json.Number(ask, "ramMb", 512, Host.RamMb() - 2048) & ~1; // Windows itself keeps at least 2 GB
            object gpu;
            if (!ask.TryGetValue("gpu", out gpu) || !(gpu is bool)) throw new Fail("bad-request", "gpu must be true or false.");
            wantsGpu = (bool)gpu;
            // What this PC gets less than others: "serial" (the text of its start) or "vendor" (own commands of the card's maker).
            object less;
            if (!ask.TryGetValue("without", out less)) return;
            if (!(less is object[])) throw new Fail("bad-request", "without must be a list.");
            foreach (object part in (object[])less)
            {
                if (!"serial".Equals(part) && !"vendor".Equals(part)) throw new Fail("bad-request", "without has an unknown name.");
                without.Add((string)part);
            }
        }

        public Obj Start()
        {
            var clock = Stopwatch.StartNew();
            try
            {
                if (wantsGpu) FindGpu();
                owner.AsUser(OpenFiles);
                if (wantsGpu) CopyLibs();
                if (!without.Contains("serial")) OpenSerial();
                if (wantsGpu) held.Add(owner.Watch.Join(Hung, owner.Log));
                Create();
                Check(Do(delegate(IntPtr system, IntPtr op) { return Hcs.HcsStartComputeSystem(system, op, null); }, 120000, "start"), "start-failed", "Starting the PC");
                // Until Windows opened the disks their contents could still be changed. Now they can't.
                owner.AsUser(CheckDisks);
                if (wantsGpu && !lab.GpuInDocument)
                    Modify("VirtualMachine/ComputeTopology/Gpu", "Update", GpuSettings(), "gpu-refused", "Lending the graphics card");
                if (!lab.SharesInDocument)
                    foreach (var share in shares)
                        Modify("VirtualMachine/Devices/Plan9/Shares", "Add", share.Settings(lab.ShareFlags), "share-failed", "Sharing " + share.Name);
                lock (gate) if (closed) throw new Fail("start-failed", "The PC ended while it was starting. " + crash);
            }
            catch (Exception e)
            {
                var fail = Fail.From(e);
                End();
                if (hung != null) fail = new Fail("gpu-hang", hung);
                Finish("ForcedExit", fail.Message);
                throw fail;
            }

            var names = new List<object>();
            foreach (var gpu in gpus) names.Add(gpu.Name);
            var shared = new List<object>();
            foreach (var share in shares) shared.Add(share.Name);
            return new Obj {
                { "vm", Id }, { "runtimeId", RuntimeId }, { "gpu", wantsGpu ? new Obj { { "mode", lab.GpuMode }, { "names", names } } : null },
                { "shares", shared }, { "ms", clock.ElapsedMilliseconds },
            };
        }

        void FindGpu()
        {
            gpus = Gpu.All();
            if (gpus.Count == 0) throw new Fail("no-gpu", "Windows lists no graphics card that a PC can share.");
            foreach (var gpu in gpus)
            {
                string name = gpu.Folder == null ? null : Path.GetFileName(gpu.Folder);
                if (gpu.LinuxLibs == 0 || drivers.Contains(name)) continue;
                shares.Add(new Share { Name = "drv" + drivers.Count, Folder = gpu.Folder });
                drivers.Add(name);
            }
            bool lxss = Gpu.CountLibs(Gpu.LinuxFolder) > 0;
            if (lxss) shares.Add(new Share { Name = "lxss", Folder = Gpu.LinuxFolder });
            if (drivers.Count == 0 && !lxss) throw new Fail("no-gpu", "This graphics driver brings no Linux files. A newer driver may.");
            shares.Add(new Share { Name = "fclib", Folder = LibFolder });
        }

        void OpenFiles()
        {
            held.Add(Files.Open(dir, true, Files.ShareReadWrite));
            held.Add(Files.Open(image, true, Files.ShareReadWrite));

            Dictionary<string, object> about;
            using (var file = new FileStream(Files.Open(image + "\\image.json", false, Files.ShareRead), FileAccess.Read))
            {
                if (file.Length > 65536) throw new Fail("bad-file", "image.json is too big.");
                using (var reader = new StreamReader(file, new UTF8Encoding(false, true)))
                {
                    try { about = Json.Parse(reader.ReadToEnd()); }
                    catch (Fail e) { throw new Fail("bad-file", "image.json: " + e.Message); }
                }
            }
            kernelLine = KernelLine(about);

            HoldFile(image + "\\" + lab.Kernel, Json.At(about, "sha256", lab.Kernel) as string);
            HoldFile(image + "\\initrd.img", (Json.At(about, "sha256", "initrd") ?? Json.At(about, "sha256", "initrd.img")) as string);
            // Held like this, Windows can still use the disks, but nobody can swap one for another file. The image's disk is only read.
            held.Add(Files.Open(image + "\\root.vhdx", false, Files.ShareRead));
            foreach (string name in DiskFiles)
            {
                held.Add(Files.Open(dir + "\\" + name, false, Files.ShareReadWrite));
                if (name != "seed.vhd") Files.MayWrite(dir + "\\" + name);
            }
            CheckDisks();
            if (wantsGpu)
                foreach (var lib in MicrosoftLibs) libs.Add(lib.Key, HoldFile(image + "\\wsl-lib\\" + lib.Key, lib.Value));

            string log = dir + "\\serial.log";
            if (File.Exists(log)) Files.Open(log, false, Files.ShareReadWrite | 4).Dispose();
            serialLog = new FileStream(log, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);

            // The PC runs as its own account, which may read none of the user's files until told so.
            Grant(image + "\\" + lab.Kernel);
            Grant(image + "\\initrd.img");
            Grant(image + "\\root.vhdx");
            foreach (string name in DiskFiles) Grant(dir + "\\" + name);
        }

        void CopyLibs()
        {
            lock (MicrosoftLibs)
            {
                Directory.CreateDirectory(LibFolder);
                held.Add(Files.Open(LibFolder, true, Files.ShareReadWrite));
                foreach (var lib in MicrosoftLibs)
                {
                    string copy = LibFolder + "\\" + lib.Key;
                    if (!Files.Is(copy, lib.Value))
                        using (var file = File.Create(copy))
                        {
                            libs[lib.Key].Position = 0;
                            libs[lib.Key].CopyTo(file);
                        }
                    HoldFile(copy, lib.Value);
                }
            }
        }

        // Only the PC's own system disk builds on another disk: the one of its image.
        void CheckDisks()
        {
            string parent = image + "\\root.vhdx";
            CheckParent(parent, null);
            foreach (string name in DiskFiles) CheckParent(dir + "\\" + name, name == "root.vhdx" ? parent : null);
        }

        static void CheckParent(string path, string expected)
        {
            string found = Disk.Parent(path);
            if (!String.Equals(found, expected, StringComparison.OrdinalIgnoreCase)) throw new Fail("bad-file", path + " builds on " + (found ?? "no other disk") + ".");
        }

        // The kernel and boot file are read by a Windows service, so they stay open here: nobody can swap them meanwhile.
        FileStream HoldFile(string path, string expected)
        {
            if (expected == null || !Regex.IsMatch(expected, "^[0-9a-fA-F]{64}$")) throw new Fail("bad-file", "image.json has no SHA-256 for " + Path.GetFileName(path) + ".");
            var file = new FileStream(Files.Open(path, false, Files.ShareRead), FileAccess.Read, 1 << 20, false);
            held.Add(file);
            if (!String.Equals(Files.Sha256(file), expected, StringComparison.OrdinalIgnoreCase)) throw new Fail("bad-file", Path.GetFileName(path) + " is damaged or was changed.");
            return file;
        }

        void Grant(string path)
        {
            int hr = Hcs.HcsGrantVmAccess(Id, path);
            if (hr < 0) throw new Fail("bad-file", "This user can't give the PC access to " + path + " (0x" + hr.ToString("X8") + ").");
            granted.Add(path);
        }

        string KernelLine(Dictionary<string, object> about)
        {
            string line = Json.Text(about, "cmdline");
            if (line == null || line.Length > 2048 || !Regex.IsMatch(line, "^[\\x20-\\x7E]+$") || line.IndexOf('"') >= 0) throw new Fail("bad-file", "image.json has no usable cmdline.");
            var words = new List<string>();
            string skip = "^(fcgpu|fcdrv|fclxss|fclib)(=|$)" + (without.Contains("serial") ? "|^console=ttyS" : "");
            foreach (string word in line.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
                if (!Regex.IsMatch(word, skip)) words.Add(word);
            if (wantsGpu)
            {
                words.Add("fcgpu=1");
                if (drivers.Count > 0) words.Add("fcdrv=" + String.Join(",", drivers.ToArray()));
                foreach (var share in shares) if (!share.Name.StartsWith("drv", StringComparison.Ordinal)) words.Add((share.Name == "lxss" ? "fclxss" : "fclib") + "=1");
            }
            return String.Join(" ", words.ToArray());
        }

        void OpenSerial()
        {
            var access = new PipeSecurity();
            var rights = PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance | PipeAccessRights.Synchronize;
            access.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            foreach (string sid in new[] { "S-1-5-18", "S-1-5-32-544", "S-1-5-83-0" }) access.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(sid), rights, AccessControlType.Allow));
            using (var me = WindowsIdentity.GetCurrent()) access.AddAccessRule(new PipeAccessRule(me.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            serial = new NamedPipeServerStream("fastcompute-serial-" + Id, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, access);
            var pipe = serial;
            var log = serialLog;
            new Thread(delegate()
            {
                try
                {
                    pipe.WaitForConnection();
                    var buffer = new byte[65536];
                    long left = 32L << 20;
                    int count;
                    while ((count = pipe.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        // The renter decides what is printed here, so it must not fill the disk.
                        int keep = (int)Math.Min(left, count);
                        if (keep <= 0) continue;
                        log.Write(buffer, 0, keep);
                        log.Flush();
                        left -= keep;
                    }
                }
                catch (Exception) { }
                finally { log.Dispose(); }
            }) { IsBackground = true }.Start();
        }

        Obj Document()
        {
            var disks = new Obj();
            for (int lun = 0; lun < DiskFiles.Length; lun++)
                disks.Add(lun.ToString(CultureInfo.InvariantCulture), new Obj {
                    { "Type", "VirtualDisk" }, { "Path", dir + "\\" + DiskFiles[lun] }, { "ReadOnly", DiskFiles[lun] == "seed.vhd" },
                    { "SupportCompressedVolumes", true }, { "AlwaysAllowSparseFiles", true }, { "SupportEncryptedFiles", true },
                });

            var memory = new Obj {
                { "SizeInMB", ramMb }, { "AllowOvercommit", true }, { "EnableDeferredCommit", true }, { "EnableColdDiscardHint", true }, { "HighMmioGapInMB", 16384 },
            };
            // WSL ends this window at 64 GB. A PC with that much RAM would run into it, so Windows picks the place there.
            if (ramMb <= 40960) memory.Add("HighMmioBaseInMB", 49152);
            var topology = new Obj { { "Processor", new Obj { { "Count", cores } } }, { "Memory", memory } };
            if (Host.Build() >= 26100) topology.Add("Numa", new Obj());
            if (wantsGpu && lab.GpuInDocument) topology.Add("Gpu", GpuSettings());

            var plan9 = new Obj();
            if (lab.SharesInDocument && shares.Count > 0)
            {
                var list = new List<object>();
                foreach (var share in shares) list.Add(share.Settings(lab.ShareFlags));
                plan9.Add("Shares", list);
            }

            // The user's programs may call the PC (the SSH relay does). Only Windows and administrators may wait for calls
            // from it, so whoever is inside the PC finds no other program of this computer there.
            string windows = "D:P(A;;FA;;;SY)(A;;FA;;;BA)", user = windows + "(A;;FA;;;" + owner.UserSid + ")";
            var devices = new Obj {
                { "ComPorts", new Obj { { "0", new Obj { { "NamedPipe", "\\\\.\\pipe\\fastcompute-serial-" + Id } } } } },
                { "Plan9", plan9 },
                { "HvSocket", new Obj { { "HvSocketConfig", new Obj { { "DefaultBindSecurityDescriptor", windows }, { "DefaultConnectSecurityDescriptor", user } } } } },
                { "Scsi", new Obj { { "0", new Obj { { "Attachments", disks } } } } },
            };
            if (without.Contains("serial")) devices.Remove("ComPorts");
            var boot = new Obj { { "KernelFilePath", image + "\\" + lab.Kernel }, { "InitRdPath", image + "\\initrd.img" }, { "KernelCmdLine", kernelLine } };
            return new Obj {
                { "Owner", "FastCompute" },
                { "ShouldTerminateOnLastHandleClosed", true },
                { "SchemaVersion", new Obj { { "Major", 2 }, { "Minor", lab.Minor >= 0 ? lab.Minor : Host.SchemaMinor() } } },
                { "VirtualMachine", new Obj {
                    { "StopOnReset", true },
                    { "Chipset", new Obj { { "UseUtc", true }, { "LinuxKernelDirect", boot } } },
                    { "ComputeTopology", topology },
                    { "Devices", devices },
                    { "DebugOptions", new Obj() },
                } },
            };
        }

        Obj GpuSettings()
        {
            var settings = new Obj { { "AssignmentMode", lab.GpuMode }, { "AllowVendorExtension", !without.Contains("vendor") } };
            if (lab.GpuMode == "List")
            {
                var request = new Obj();
                foreach (var gpu in gpus) request[gpu.Interface] = 65535;
                settings.Add("AssignmentRequest", request);
            }
            // Older Windows refuses these two. Linux draws nothing through them.
            if (Host.Build() >= 22545 && (lab.Minor < 0 ? Host.SchemaMinor() : lab.Minor) >= 7)
            {
                settings.Add("DisableGdiAcceleration", true);
                settings.Add("DisablePresentation", true);
            }
            return settings;
        }

        void Create()
        {
            string document = Json.Write(lab.Strip(Document())), answer;
            owner.Log("document " + document);
            IntPtr system = IntPtr.Zero;
            int hr = Hcs.Run(delegate(IntPtr op) { return Hcs.HcsCreateComputeSystem(Id, document, op, IntPtr.Zero, out system); }, 120000, out answer);
            owner.Log("create 0x" + hr.ToString("X8") + " " + answer);
            if (hr < 0)
            {
                if (system != IntPtr.Zero) Hcs.HcsCloseComputeSystem(system);
                throw Hcs.Explain("create-failed", "Making the PC", hr, answer);
            }
            // The first handle is kept for ending the PC, so a stuck request on the second one can't block that.
            lock (gate) creator = system;
            IntPtr second;
            Check(Hcs.HcsOpenComputeSystem(Id, 0x10000000, out second), "create-failed", "Opening the PC");
            lock (gate) handle = second;

            Check(Do(delegate(IntPtr s, IntPtr op) { return Hcs.HcsGetComputeSystemProperties(s, op, null); }, 30000, "properties"), "create-failed", "Reading the PC's properties");
            var facts = Json.Parse(lastAnswer ?? "{}");
            if (Json.Text(facts, "SystemType") != "VirtualMachine") throw new Fail("create-failed", "Windows made something that is not a PC.");
            RuntimeId = HvEndPoint.ParseVm(Json.Text(facts, "RuntimeId")).ToString("D");

            lock (Known) Known[key] = this;
            Check(Hcs.HcsSetComputeSystemCallback(handle, 0, new IntPtr(key), Listener), "create-failed", "Listening to the PC");
            if (terminated) throw new Fail("failed", "The PC was cancelled.");
        }

        string lastAnswer;

        int Do(Func<IntPtr, IntPtr, int> call, uint ms, string step)
        {
            lastAnswer = null;
            lock (gate)
            {
                if (closed || (terminated && step != "stats")) return Hcs.AlreadyStopped;
                users++;
            }
            try
            {
                string answer;
                int hr = Hcs.Run(delegate(IntPtr op) { return call(handle, op); }, ms, out answer);
                lastAnswer = answer;
                owner.Log(step + " 0x" + hr.ToString("X8") + " " + answer);
                return hr;
            }
            finally { lock (gate) { users--; Monitor.PulseAll(gate); } }
        }

        void Check(int hr, string code, string step)
        {
            if (hr < 0) throw Hcs.Explain(code, step, hr, lastAnswer);
        }

        void Modify(string resource, string kind, Obj settings, string code, string step)
        {
            string change = Json.Write(lab.Strip(new Obj { { "ResourcePath", resource }, { "RequestType", kind }, { "Settings", settings } }));
            owner.Log("change " + change);
            IntPtr token = resource.EndsWith("Shares", StringComparison.Ordinal) && (lab.ShareFlags & 0x10) != 0 ? owner.Token : IntPtr.Zero;
            Check(Do(delegate(IntPtr s, IntPtr op) { return Hcs.HcsModifyComputeSystem(s, op, change, token); }, 60000, step), code, step);
        }

        static void OnEvent(IntPtr data, IntPtr context)
        {
            try
            {
                int type = Marshal.ReadInt32(data);
                string text = Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, 8));
                Machine machine;
                lock (Known) if (!Known.TryGetValue(context.ToInt64(), out machine)) return;
                // Closing a PC inside its own callback would wait for itself.
                ThreadPool.QueueUserWorkItem(delegate { try { machine.Heard(type, text); } catch (Exception) { } });
            }
            catch (Exception) { }
        }

        void Heard(int type, string text)
        {
            owner.Log("event " + type + " " + text);
            if (type == 2 || type == 3) crash = "It crashed: " + (text != null && text.Length > 2000 ? text.Substring(0, 2000) : text);
            if (type == 0x02000000) Finish("UnexpectedExit", "Windows' virtualization service stopped.");
            if (type != 1) return;
            string kind = null;
            try { kind = Json.Text(Json.Parse(text), "ExitType"); } catch (Fail) { }
            if (kind != "GracefulExit" && kind != "ForcedExit") kind = "UnexpectedExit";
            Finish(kind, crash ?? "");
        }

        public string Stop(int graceMs)
        {
            DateTime until = DateTime.UtcNow.AddMilliseconds(graceMs);
            while (DateTime.UtcNow < until && !ended.WaitOne(0))
            {
                try
                {
                    using (var socket = HvEndPoint.Connect(new Guid(RuntimeId), 50023, 2000)) socket.Send(new byte[] { 1 });
                    break;
                }
                catch (SocketException e)
                {
                    owner.Log("shutdown port: " + e.SocketErrorCode);
                    ended.WaitOne(500);
                }
            }
            if (!ended.WaitOne(Math.Max(0, (int)(until - DateTime.UtcNow).TotalMilliseconds))) End();
            return Kind;
        }

        public void End()
        {
            terminated = true;
            IntPtr system;
            lock (gate)
            {
                if (closed || creator == IntPtr.Zero) return;
                system = creator;
                users++;
            }
            try
            {
                string answer;
                int hr = Hcs.Run(delegate(IntPtr op) { return Hcs.HcsTerminateComputeSystem(system, op, null); }, 30000, out answer);
                owner.Log("terminate 0x" + hr.ToString("X8") + " " + answer);
            }
            finally { lock (gate) { users--; Monitor.PulseAll(gate); } }
            if (!ended.WaitOne(15000)) Finish("ForcedExit", "Windows sent no end message.");
        }

        // The graphics card stopped answering too often while this PC used it.
        void Hung(string text)
        {
            hung = text;
            End();
        }

        void Finish(string kind, string detail)
        {
            if (Interlocked.Exchange(ref finished, 1) != 0) { ended.WaitOne(60000); return; }
            lock (Known) Known.Remove(key);
            lock (gate)
            {
                closed = true;
                while (users > 0) Monitor.Wait(gate);
            }
            if (handle != IntPtr.Zero) Hcs.HcsCloseComputeSystem(handle);
            if (creator != IntPtr.Zero) Hcs.HcsCloseComputeSystem(creator);
            if (serial != null) serial.Dispose();
            else if (serialLog != null) serialLog.Dispose();
            try
            {
                owner.AsUser(delegate
                {
                    foreach (string path in granted)
                    {
                        int hr = Hcs.HcsRevokeVmAccess(Id, path);
                        if (hr < 0) owner.Log("Access to " + path + " not taken back: 0x" + hr.ToString("X8"));
                    }
                });
            }
            catch (Exception e) { owner.Log("Access not taken back: " + e.Message); }
            foreach (var item in held) item.Dispose();
            Kind = terminated ? "ForcedExit" : kind;
            owner.Forget(this);
            bool tell;
            lock (gate)
            {
                farewell = new Obj { { "event", "exit" }, { "vm", Id }, { "kind", Kind }, { "detail", detail } };
                if (hung != null) { farewell["reason"] = "gpu-hang"; farewell["detail"] = hung; }
                tell = announced;
            }
            ended.Set();
            if (tell) owner.Send(farewell);
        }

        // Called once the answer to "create" is on its way, so a client never hears of an end before the start.
        public void Announce()
        {
            bool tell;
            lock (gate) { announced = true; tell = farewell != null; }
            if (tell) owner.Send(farewell);
        }

        public Obj Stats()
        {
            object seconds = null, gb = null;
            string query = "{\"PropertyTypes\":[\"Statistics\",\"Memory\"]}";
            if (Do(delegate(IntPtr s, IntPtr op) { return Hcs.HcsGetComputeSystemProperties(s, op, query); }, 10000, "stats") >= 0 && lastAnswer != null)
            {
                var facts = Json.Parse(lastAnswer);
                object ticks = Json.At(facts, "Statistics", "Processor", "TotalRuntime100ns"), pages = Json.At(facts, "Memory", "VirtualMachineMemory", "AssignedMemory");
                if (ticks is int || ticks is long || ticks is decimal) seconds = Convert.ToDouble(ticks, CultureInfo.InvariantCulture) / 1e7;
                if (pages is int || pages is long || pages is decimal) gb = Convert.ToDouble(pages, CultureInfo.InvariantCulture) * 4096 / (1L << 30);
            }
            return new Obj { { "cpuSeconds", seconds }, { "ramGb", gb } };
        }
    }

    // One client on the pipe. Its PCs belong to it and end when it leaves.
    sealed class Connection
    {
        readonly NamedPipeServerStream pipe;
        readonly SecurityIdentifier expected;
        readonly bool lab;
        readonly Dictionary<string, Machine> machines = new Dictionary<string, Machine>();
        readonly List<Relay> relays = new List<Relay>();
        readonly object sending = new object();
        readonly byte[] input = new byte[65536];
        int start, end, running;
        bool closing, quit;
        volatile bool dead, logging;
        WindowsIdentity user;

        static readonly long Started = (long)(Process.GetCurrentProcess().StartTime.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        public readonly HangWatch Watch;
        public string LocalAppData, UserSid;
        public IntPtr Token { get { return user.Token; } }

        public Connection(NamedPipeServerStream pipe, SecurityIdentifier expected, bool lab, HangWatch watch)
        {
            this.pipe = pipe;
            this.expected = expected;
            this.lab = lab;
            Watch = watch;
        }

        public bool Run()
        {
            try
            {
                // Windows lets a server act as its client only after the client has sent something.
                // Someone who sends nothing must not keep the others waiting.
                string line;
                using (new Timer(delegate { LetGo(); }, null, 10000, Timeout.Infinite)) line = ReadLine();
                if (line == null) return false;
                pipe.RunAsClient(delegate { user = WindowsIdentity.GetCurrent(TokenAccessLevels.Query | TokenAccessLevels.Duplicate | TokenAccessLevels.Impersonate); });
                if (user == null || user.User != expected) return false;
                UserSid = user.User.Value;
                LocalAppData = Host.LocalAppData(user.Token);
                while (line != null && Handle(line)) line = ReadLine();
            }
            catch (IOException) { }
            catch (InvalidOperationException) { }
            catch (Exception e) { Answer(null, Fail.From(e)); }
            finally
            {
                EndAll();
                // The next client gets this same pipe, so a late message for this one must not still be on its way.
                lock (sending) dead = true;
                if (user != null) user.Dispose();
            }
            return quit;
        }

        void LetGo()
        {
            try { pipe.Disconnect(); }
            catch (InvalidOperationException) { }
            catch (IOException) { }
        }

        public void AsUser(Action work)
        {
            using (user.Impersonate()) work();
        }

        public void Forget(Machine machine)
        {
            lock (machines)
            {
                Machine current;
                if (machines.TryGetValue(machine.Id, out current) && current == machine) machines.Remove(machine.Id);
            }
        }

        void EndAll()
        {
            List<Machine> left;
            lock (machines)
            {
                closing = true;
                left = new List<Machine>(machines.Values);
            }
            foreach (var relay in relays.ToArray()) relay.Dispose();
            foreach (var machine in left) machine.End();
            lock (machines) while (running > 0) Monitor.Wait(machines);
        }

        bool Handle(string line)
        {
            Dictionary<string, object> ask;
            try { ask = Json.Parse(line); }
            catch (Fail e) { Answer(null, e); return true; }
            object id;
            ask.TryGetValue("id", out id);
            if (Json.Text(ask, "op") == "quit")
            {
                quit = true;
                EndAll();
                Answer(id, new Obj());
                // A client that never reads must not keep the helper alive.
                var drain = new Thread(delegate() { try { pipe.WaitForPipeDrain(); } catch (Exception) { } }) { IsBackground = true };
                drain.Start();
                drain.Join(2000);
                return false;
            }
            lock (machines) running++;
            new Thread(delegate()
            {
                Action after = null;
                try { Answer(id, Work(ask, ref after)); }
                catch (Exception e) { Answer(id, Fail.From(e)); }
                try { if (after != null) after(); } catch (Exception) { }
                lock (machines) { running--; Monitor.PulseAll(machines); }
            }) { IsBackground = true }.Start();
            return true;
        }

        Obj Work(Dictionary<string, object> ask, ref Action after)
        {
            switch (Json.Text(ask, "op"))
            {
                case "hello":
                    object wanted;
                    logging = ask.TryGetValue("log", out wanted) && wanted is bool && (bool)wanted;
                    return new Obj {
                        { "version", Int32.Parse(Setup.Version, CultureInfo.InvariantCulture) }, { "build", Host.Build() }, { "schema", "2." + Host.SchemaMinor() }, { "gpus", Gpu.DescribeAll() },
                        { "lxss", Gpu.CountLibs(Gpu.LinuxFolder) }, { "elevated", Host.Elevated() }, { "lab", lab }, { "started", Started },
                    };
                case "create":
                    if (ask.ContainsKey("lab") && !lab) throw new Fail("bad-request", "lab needs a helper started with --lab.");
                    object changes;
                    ask.TryGetValue("lab", out changes);
                    var made = new Machine(this, ask, Lab.Read(changes));
                    lock (machines)
                    {
                        if (closing) throw new Fail("failed", "The helper is closing.");
                        if (machines.ContainsKey(made.Id)) throw new Fail("already-exists", "This PC already runs.");
                        machines.Add(made.Id, made);
                    }
                    var answer = made.Start();
                    after = made.Announce;
                    return answer;
                case "stop":
                    return new Obj { { "kind", Find(ask).Stop(Json.Number(ask, "graceMs", 0, 600000)) } };
                case "kill":
                    var doomed = Find(ask);
                    doomed.End();
                    return new Obj { { "kind", doomed.Kind ?? "ForcedExit" } };
                case "stats":
                    return Find(ask).Stats();
                case "list":
                    var list = new List<object>();
                    lock (machines) foreach (var machine in machines.Values) list.Add(new Obj { { "vm", machine.Id }, { "runtimeId", machine.RuntimeId } });
                    return new Obj { { "vms", list } };
                case "crash":
                    if (!lab) break;
                    Environment.FailFast("Asked to crash by a test.");
                    break;
                case "relay":
                    if (!lab) break;
                    var relay = new Relay(new Guid(Find(ask).RuntimeId), 50022, Log);
                    lock (machines) relays.Add(relay);
                    return new Obj { { "listen", relay.Port } };
            }
            throw new Fail("bad-request", "Unknown op.");
        }

        Machine Find(Dictionary<string, object> ask)
        {
            string id = HvEndPoint.ParseVm(Json.Text(ask, "vm")).ToString("D");
            lock (machines)
            {
                Machine machine;
                if (machines.TryGetValue(id, out machine) && machine.RuntimeId != null) return machine;
            }
            throw new Fail("not-found", "This PC does not run here.");
        }

        void Answer(object id, Obj reply)
        {
            var full = new Obj { { "id", id }, { "ok", true } };
            foreach (var pair in reply) full[pair.Key] = pair.Value;
            Send(full);
        }

        void Answer(object id, Fail e)
        {
            Send(new Obj { { "id", id }, { "ok", false }, { "error", e.Code }, { "detail", e.Message } });
        }

        public void Log(string text)
        {
            if (logging) Send(new Obj { { "event", "log" }, { "text", text } });
        }

        public void Send(Obj message)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(Json.Write(message) + "\n");
            lock (sending)
            {
                if (dead) return;
                try
                {
                    // A client that stops reading must not keep a PC from being cleaned up.
                    if (pipe.WriteAsync(bytes, 0, bytes.Length).Wait(10000)) return;
                    dead = true;
                    pipe.Disconnect();
                }
                catch (Exception) { dead = true; }
            }
        }

        string ReadLine()
        {
            var line = new MemoryStream();
            while (true)
            {
                int stop = Array.IndexOf(input, (byte)'\n', start, end - start);
                line.Write(input, start, (stop < 0 ? end : stop) - start);
                if (line.Length > 65536) throw new Fail("bad-request", "This line is too long.");
                if (stop >= 0)
                {
                    start = stop + 1;
                    return new UTF8Encoding(false, true).GetString(line.ToArray());
                }
                start = 0;
                end = pipe.Read(input, 0, input.Length);
                if (end <= 0) return null;
            }
        }
    }

    // Answers one user over a pipe, one client at a time.
    sealed class Server : IDisposable
    {
        readonly SecurityIdentifier sid;
        readonly bool lab;
        readonly NamedPipeServerStream pipe;
        readonly ManualResetEvent stop = new ManualResetEvent(false);
        readonly HangWatch watch;

        [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
        static extern bool DisconnectNamedPipe(SafePipeHandle pipe);

        public Server(string name, SecurityIdentifier sid, bool lab)
        {
            this.sid = sid;
            this.lab = lab;
            watch = new HangWatch("FastCompute GPU watch " + name, HangWatch.Windows);
            var access = new PipeSecurity();
            access.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            access.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance | PipeAccessRights.Synchronize, AccessControlType.Allow));
            using (var me = WindowsIdentity.GetCurrent()) access.AddAccessRule(new PipeAccessRule(me.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            try { pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, access); }
            catch (Exception e)
            {
                if (e is IOException || e is UnauthorizedAccessException) throw new Fail("already-exists", "This pipe name is taken.");
                throw;
            }
        }

        // A service stays until Windows stops it. A helper started by hand ends with "quit" or after 2 hours without a client.
        public void Run(bool service)
        {
            while (true)
            {
                // The same pipe object serves everyone, so its name is never free for another program.
                IAsyncResult wait;
                try { wait = pipe.BeginWaitForConnection(null, null); }
                catch (IOException)
                {
                    // This client came and left before anyone looked. .NET never saw it and would refuse to let it go.
                    DisconnectNamedPipe(pipe.SafePipeHandle);
                    if (stop.WaitOne(100)) return;
                    continue;
                }
                if (WaitHandle.WaitAny(new[] { wait.AsyncWaitHandle, stop }, service ? Timeout.InfiniteTimeSpan : TimeSpan.FromHours(2)) != 0) return;
                bool quit = false;
                try
                {
                    pipe.EndWaitForConnection(wait);
                    quit = new Connection(pipe, sid, lab, watch).Run();
                }
                catch (IOException) { }
                if (stop.WaitOne(0) || quit && !service) return;
                try { pipe.Disconnect(); } catch (InvalidOperationException) { }
            }
        }

        public void Stop()
        {
            stop.Set();
            // The client loses its connection, which ends its PCs.
            try { pipe.Disconnect(); }
            catch (InvalidOperationException) { }
            catch (IOException) { }
        }

        public void Dispose() { pipe.Dispose(); }
    }

    sealed class GpuService : ServiceBase
    {
        readonly SecurityIdentifier sid;
        Server server;
        Thread thread;

        public GpuService(SecurityIdentifier sid)
        {
            this.sid = sid;
            ServiceName = Setup.ServiceName(sid);
            CanShutdown = true;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            server = new Server(Setup.PipeName(sid), sid, false);
            thread = new Thread(delegate() { server.Run(true); }) { IsBackground = true };
            thread.Start();
        }

        protected override void OnStop()
        {
            RequestAdditionalTime(30000);
            End();
        }

        protected override void OnShutdown() { End(); }

        void End()
        {
            server.Stop();
            if (thread.Join(25000)) server.Dispose();
        }
    }

    // Puts the helper on this PC as a service, one for each Windows user, so that a single Yes lasts.
    static class Setup
    {
        public const string Version = "2";
        const string Prefix = "FastComputeGpu-", Exe = "fc-gpu-vm.exe";
        // Only administrators can write here, so no other program can swap the file that Windows starts with full rights.
        static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "FastCompute GPU");

        public static string ServiceName(SecurityIdentifier sid) { return Prefix + sid.Value; }
        public static string PipeName(SecurityIdentifier sid) { return "FastCompute.Gpu." + sid.Value; }

        public static Obj Status(SecurityIdentifier sid)
        {
            string name = ServiceName(sid), exe = Installed(name);
            bool there = false, running = false;
            try
            {
                using (var service = new ServiceController(name)) running = service.Status == ServiceControllerStatus.Running;
                there = exe != null && File.Exists(exe);
            }
            catch (InvalidOperationException) { }
            return new Obj { { "ok", true }, { "installed", there }, { "running", there && running }, { "version", there ? FileVersionInfo.GetVersionInfo(exe).FileMajorPart : 0 } };
        }

        public static int Install(SecurityIdentifier sid)
        {
            NeedAdmin();
            bool restart = TurnOn("HypervisorPlatform");
            try
            {
                restart |= TurnOn("VirtualMachinePlatform");
                byte[] program = File.ReadAllBytes(Assembly.GetExecutingAssembly().Location);
                string hash;
                using (var sha = SHA256.Create()) hash = BitConverter.ToString(sha.ComputeHash(program)).Replace("-", "").ToLowerInvariant();
                // A folder for each build: a running service of another user never blocks the new file.
                string name = ServiceName(sid), exe = Path.Combine(Root, hash.Substring(0, 16), Exe);
                if (!String.Equals(Installed(name), exe, StringComparison.OrdinalIgnoreCase) || !Equals(Status(sid)["running"], true))
                {
                    Stop(name);
                    Directory.CreateDirectory(Path.GetDirectoryName(exe));
                    if (!Files.Is(exe, hash)) File.WriteAllBytes(exe, program);
                    string line = "\\\"" + exe + "\\\" service run --sid " + sid.Value;
                    string settings = name + " binPath= \"" + line + "\" start= auto obj= LocalSystem DisplayName= \"FastCompute GPU helper (" + sid.Value + ")\"";
                    int code = Run("sc.exe", "create " + settings);
                    if (code == 1073) code = Run("sc.exe", "config " + settings);
                    if (code != 0) throw new Fail("failed", "Windows did not take the service (" + code + ").");
                    Run("sc.exe", "description " + name + " \"Lends this PC's graphics card to the Ubuntu PCs you share in FastCompute.\"");
                    Run("sc.exe", "failure " + name + " reset= 86400 actions= restart/5000/restart/30000/restart/60000");
                    Run("sc.exe", "failureflag " + name + " 1");
                    using (var service = new ServiceController(name))
                    {
                        service.Start();
                        service.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(30));
                    }
                }
                Clean(null);
            }
            catch (Exception e)
            {
                Note("install: " + Fail.From(e).Message);
                return 2;
            }
            Note("install: done" + (restart ? ", Windows must restart" : ""));
            return restart ? 3010 : 0;
        }

        public static int Remove(SecurityIdentifier sid)
        {
            NeedAdmin();
            string name = ServiceName(sid);
            Stop(name);
            int code = Run("sc.exe", "delete " + name);
            if (code != 0 && code != 1060) throw new Fail("failed", "Windows did not remove the service (" + code + ").");
            Clean(name);
            return 0;
        }

        static void NeedAdmin()
        {
            if (!Host.Elevated()) throw new Fail("not-admin", "This needs administrator rights.");
        }

        static bool TurnOn(string feature)
        {
            int code = Run("dism.exe", "/Online /Quiet /NoRestart /Enable-Feature /All /FeatureName:" + feature);
            if (code != 0 && code != 3010) throw new Fail("failed", "Windows could not turn on " + feature + " (0x" + code.ToString("X8") + ").");
            return code == 3010;
        }

        static string Installed(string name)
        {
            using (var key = Registry.LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Services\\" + name))
            {
                var found = Regex.Match(key == null ? "" : key.GetValue("ImagePath") as string ?? "", "^\"([^\"]+)\" service run ");
                return found.Success ? found.Groups[1].Value : null;
            }
        }

        static void Stop(string name)
        {
            try
            {
                using (var service = new ServiceController(name))
                {
                    if (service.Status != ServiceControllerStatus.Stopped && service.Status != ServiceControllerStatus.StopPending) service.Stop();
                    service.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(60));
                }
            }
            catch (InvalidOperationException e)
            {
                var windows = e.InnerException as System.ComponentModel.Win32Exception;
                if (windows == null || windows.NativeErrorCode != 1060) throw;
            }
        }

        // Removes the builds that no service uses any more.
        static void Clean(string removed)
        {
            var used = new List<string>();
            foreach (var service in ServiceController.GetServices())
                using (service)
                    if (service.ServiceName.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase) && !String.Equals(service.ServiceName, removed, StringComparison.OrdinalIgnoreCase))
                        used.Add(Installed(service.ServiceName) ?? "");
            if (!Directory.Exists(Root)) return;
            foreach (string folder in Directory.GetDirectories(Root))
                if (!used.Exists(delegate(string exe) { return exe.StartsWith(folder + "\\", StringComparison.OrdinalIgnoreCase); })) Delete(folder);
            if (used.Count == 0) Delete(Root);
        }

        static void Delete(string folder)
        {
            // Windows says "stopped" a moment before the program has really ended.
            for (int i = 0; i < 25 && Directory.Exists(folder); i++)
            {
                try { Directory.Delete(folder, true); return; }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                Thread.Sleep(200);
            }
        }

        // An elevated program can't answer the app that started it, so the reason of a failure stays here.
        static void Note(string text)
        {
            try
            {
                Directory.CreateDirectory(Root);
                File.WriteAllText(Path.Combine(Root, "last-setup.txt"), DateTime.UtcNow.ToString("u") + " " + text);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        static int Run(string program, string arguments)
        {
            string system = Environment.SystemDirectory;
            using (var process = Process.Start(new ProcessStartInfo(Path.Combine(system, program), arguments) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = system }))
            {
                if (process.WaitForExit(15 * 60000)) return process.ExitCode;
                process.Kill();
                throw new Fail("timeout", program + " did not finish.");
            }
        }
    }

    static class Program
    {
        static int Main(string[] args)
        {
            try
            {
                string command = args.Length > 0 ? args[0] : "";
                if (command == "probe" && args.Length == 1)
                    Say(new Obj {
                        { "ok", true }, { "build", Host.Build() }, { "schema", "2." + Host.SchemaMinor() }, { "hcs", Host.HcsState() }, { "elevated", Host.Elevated() },
                        { "gpus", Gpu.DescribeAll() }, { "lxss", Gpu.CountLibs(Gpu.LinuxFolder) },
                    });
                else if (command == "mkdisk" && args.Length == 4) MakeDisk(args[1], args[2], Files.Plain(args[3], "The new disk"));
                else if (command == "relay") RelayUntilClosed(Options(args, 1));
                else if (command == "serve") Serve(Options(args, 1));
                else if (command == "service" && args.Length > 1) return Service(args[1], User(Options(args, 2)));
                else throw new Fail("bad-request", "Use probe, mkdisk, relay, serve or service.");
                return 0;
            }
            catch (Exception e)
            {
                var fail = Fail.From(e);
                Say(new Obj { { "ok", false }, { "error", fail.Code }, { "detail", fail.Message } });
                return 1;
            }
        }

        static void Say(Obj message)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(Json.Write(message) + "\n");
            using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
        }

        static Dictionary<string, string> Options(string[] args, int first)
        {
            var options = new Dictionary<string, string>();
            for (int i = first; i < args.Length; i++)
            {
                if (args[i] == "--lab") options["lab"] = "";
                else if (args[i].StartsWith("--", StringComparison.Ordinal) && i + 1 < args.Length) options[args[i].Substring(2)] = args[++i];
                else throw new Fail("bad-request", "Unknown option " + args[i] + ".");
            }
            return options;
        }

        static string Need(Dictionary<string, string> options, string name)
        {
            string value;
            if (!options.TryGetValue(name, out value)) throw new Fail("bad-request", "--" + name + " is missing.");
            return value;
        }

        static SecurityIdentifier User(Dictionary<string, string> options)
        {
            SecurityIdentifier sid;
            try { sid = new SecurityIdentifier(Need(options, "sid")); }
            catch (ArgumentException) { throw new Fail("bad-request", "--sid must be a user's SID."); }
            if (!Regex.IsMatch(sid.Value, "^S-1-(5-21|12-1)-")) throw new Fail("bad-request", "--sid must be a user's SID.");
            return sid;
        }

        static int Service(string action, SecurityIdentifier sid)
        {
            if (action == "install") return Setup.Install(sid);
            if (action == "remove") return Setup.Remove(sid);
            if (action == "status") Say(Setup.Status(sid));
            else if (action == "run" && !Environment.UserInteractive) ServiceBase.Run(new GpuService(sid));
            else throw new Fail("bad-request", "Use service install, remove or status.");
            return 0;
        }

        static void MakeDisk(string kind, string from, string to)
        {
            int mib;
            if (kind == "child")
            {
                Files.Open(Files.Plain(from, "The parent disk"), false, Files.ShareReadWrite).Dispose();
                Disk.Make(to, from, 0);
            }
            else if (kind == "blank")
            {
                if (!Int32.TryParse(from, NumberStyles.None, CultureInfo.InvariantCulture, out mib) || mib < 3 || mib > 64 << 20) throw new Fail("bad-request", "The size must be 3 MiB to 64 TiB.");
                Disk.Make(to, null, (long)mib << 20);
            }
            else if (kind == "seed") Disk.Seed(Files.Plain(from, "The raw image"), to);
            else throw new Fail("bad-request", "Use child, blank or seed.");
            Say(new Obj { { "ok", true } });
        }

        static void RelayUntilClosed(Dictionary<string, string> options)
        {
            int port;
            Guid vm = HvEndPoint.ParseVm(Need(options, "vm"));
            if (!Int32.TryParse(Need(options, "port"), NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1) throw new Fail("bad-request", "--port must be a number.");
            using (var relay = new Relay(vm, port, delegate(string text) { Console.Error.WriteLine(text); }))
            {
                Say(new Obj { { "ok", true }, { "listen", relay.Port } });
                using (var input = Console.OpenStandardInput())
                {
                    var buffer = new byte[256];
                    while (input.Read(buffer, 0, buffer.Length) > 0) { }
                }
            }
        }

        static void Serve(Dictionary<string, string> options)
        {
            string name = Need(options, "pipe");
            if (!Regex.IsMatch(name, "^[A-Za-z0-9._-]{8,80}$")) throw new Fail("bad-request", "--pipe must be a plain name.");
            using (var server = new Server(name, User(options), options.ContainsKey("lab")))
            {
                Say(new Obj { { "ok", true }, { "pipe", name } });
                server.Run(false);
            }
        }
    }
}
