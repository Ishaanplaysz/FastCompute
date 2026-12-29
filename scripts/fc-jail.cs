// fc-jail.exe: the second lock around a rented PC's program (QEMU). The first one is low integrity (engine/vm/lowrights.js):
// it stops writing outside the mini-PC's folder, but not reading. engine/vm/jail.js uses this program;
// scripts/build-installer.js builds it into resources\app\bin.
//
//   fc-jail.exe run --sid <own SID> [--sid <SID>] --dir <folder> [--write <file>] [--read <file>] [--shared <file>]
//               [--memory <MB>] [--m1 <hex>] [--m2 <hex>] -- <program> <arguments>
//   fc-jail.exe grant write|read|tree|tree-again=<SID>=<path> ...
//
// run starts the program with a restricted token: Windows checks every file twice, for this user and for the short list
// in the token (everyone, the PC's users, this sign-in, and the SIDs given here). The user's own files, keys and app
// data name only the user, so the program can't open them. It can open what --write and --read name (they get a rule for
// the first SID) and --shared (a rule for the last one, for reading a file that several mini-PCs use).
// It also gets: low integrity, no privileges, a job with one process and a memory limit,
// no child processes, no way to the clipboard or to other windows, a desktop of its own, no environment of this user
// and Windows' own protections (--m1, --m2: the two PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY words).
// Standard output has one line, FCJAIL {"pid":123}; what the program prints comes out on standard error. The program ends
// when this one ends or when standard input closes. The exit code is the program's, or 97 when the lock could not be
// set up (then the program did not start).
// SIDs are S-1-9-...: nobody else uses that number, and a restricted token can't hold an app package's (S-1-15-2-...).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

static class FcJail
{
    const int FAILED = 97;
    const int READ = 0x120089;       // read one file
    const int WRITE = 0x12019F;      // read and write one file, but not delete it or change its rights
    const string LOW = "S-1-16-4096";
    const uint GENERIC_ALL = 0x10000000;
    static readonly IntPtr BAD = new IntPtr(-1);

#pragma warning disable 0169, 0649 // Windows fills or ignores the fields nobody sets here
    [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOB_LIMITS
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
        public ulong io1, io2, io3, io4, io5, io6; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcess, PeakJob;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct FILE_INFO
    {
        public uint Attributes; public long Created, Accessed, Written; public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
#pragma warning restore 0169, 0649

    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr t, uint flags, uint nDisable, SID_AND_ATTRIBUTES[] disable, uint nPrivileges, IntPtr privileges, uint nRestrict, SID_AND_ATTRIBUTES[] restrict, out IntPtr made);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr t, int what, IntPtr info, int length);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr t, int what, IntPtr info, int length, out int needed);
    [DllImport("advapi32.dll")] static extern bool IsTokenRestricted(IntPtr t);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetKernelObjectSecurity(IntPtr h, int what, byte[] sd, int length, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr h, int what, byte[] sd);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr sa, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int what, IntPtr info, int length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool yes);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint how, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr h, out FILE_INFO info);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern uint SetErrorMode(uint mode);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateDesktopExW(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr sa, uint heapKb, IntPtr zero);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetUserObjectSecurity(IntPtr h, ref uint what, IntPtr sd);

    static int Main(string[] args)
    {
        try
        {
            if (args.Length > 1 && args[0] == "run") return Run(args);
            if (args.Length > 1 && args[0] == "grant")
            {
                for (int i = 1; i < args.Length; i++)
                {
                    string[] p = args[i].Split(new char[] { '=' }, 3); // the path may have a '=' of its own
                    if (p.Length != 3) throw new Exception("can't read " + args[i]);
                    Grant(p[0], JailSid(p[1]), p[2]);
                }
                return 0;
            }
            throw new Exception("run or grant?");
        }
        catch (Exception e)
        {
            Say(Console.OpenStandardError(), "fc-jail: " + e.Message);
            return FAILED;
        }
    }

    static void Say(Stream to, string line)
    {
        byte[] b = new UTF8Encoding(false).GetBytes(line + "\n");
        to.Write(b, 0, b.Length);
        to.Flush();
    }

    static Exception Win(string what)
    {
        int e = Marshal.GetLastWin32Error();
        return new Exception(what + ": " + new Win32Exception(e).Message + " (" + e + ")");
    }

    static SecurityIdentifier JailSid(string s)
    {
        if (!s.StartsWith("S-1-9-", StringComparison.Ordinal)) throw new Exception(s + " is not a lock's SID");
        return new SecurityIdentifier(s);
    }

    static IntPtr Copy(byte[] b)
    {
        IntPtr p = Marshal.AllocHGlobal(b.Length);
        Marshal.Copy(b, 0, p, b.Length);
        return p;
    }

    static IntPtr Copy(object s, out int size)
    {
        size = Marshal.SizeOf(s);
        IntPtr p = Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(s, p, false);
        return p;
    }

    static SID_AND_ATTRIBUTES Entry(SecurityIdentifier sid, uint attributes)
    {
        byte[] b = new byte[sid.BinaryLength];
        sid.GetBinaryForm(b, 0);
        SID_AND_ATTRIBUTES e = new SID_AND_ATTRIBUTES();
        e.Sid = Copy(b);
        e.Attributes = attributes;
        return e;
    }

    // ---------------------------------------------------------------- run

    static int Run(string[] args)
    {
        List<SecurityIdentifier> sids = new List<SecurityIdentifier>();
        List<string> write = new List<string>(), read = new List<string>(), shared = new List<string>();
        string dir = null;
        ulong m1 = 0, m2 = 0, memoryMb = 0;
        int i = 1;
        for (; i + 1 < args.Length && args[i] != "--"; i += 2)
        {
            string v = args[i + 1];
            switch (args[i])
            {
                case "--sid": sids.Add(JailSid(v)); break;
                case "--dir": dir = v; break;
                case "--write": write.Add(v); break;
                case "--read": read.Add(v); break;
                case "--shared": shared.Add(v); break;
                case "--memory": memoryMb = ulong.Parse(v); break;
                case "--m1": m1 = Convert.ToUInt64(v, 16); break;
                case "--m2": m2 = Convert.ToUInt64(v, 16); break;
                default: throw new Exception("unknown option " + args[i]);
            }
        }
        if (sids.Count == 0 || dir == null || i + 1 >= args.Length) throw new Exception("run needs --sid, --dir and a program");
        string program = args[++i];
        StringBuilder cmd = new StringBuilder(Quote(program));
        for (i++; i < args.Length; i++) cmd.Append(' ').Append(Quote(args[i]));

        foreach (string f in write) Grant("write", sids[0], f);
        foreach (string f in read) Grant("read", sids[0], f);
        foreach (string f in shared) Grant("read", sids[sids.Count - 1], f);

        SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
        IntPtr token = RestrictedToken(sids, user);
        IntPtr job = Job(memoryMb);

        // Only these two handles go to the program: no input, and all it prints to this program's standard error.
        IntPtr none = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        IntPtr err = GetStdHandle(-12);
        if (none == BAD || err == BAD || err == IntPtr.Zero) throw new Exception("no standard error to print to");
        IntPtr handles = Marshal.AllocHGlobal(2 * IntPtr.Size);
        Marshal.WriteIntPtr(handles, 0, none);
        Marshal.WriteIntPtr(handles, IntPtr.Size, err);
        foreach (IntPtr h in new IntPtr[] { none, err }) if (!SetHandleInformation(h, 1, 1)) throw Win("handles");

        List<IntPtr[]> attributes = new List<IntPtr[]>();
        attributes.Add(new IntPtr[] { new IntPtr(0x20002), handles, new IntPtr(2 * IntPtr.Size) }); // the only handles it inherits
        IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
        Marshal.WriteIntPtr(jobs, job);
        attributes.Add(new IntPtr[] { new IntPtr(0x2000D), jobs, new IntPtr(IntPtr.Size) });
        IntPtr noChildren = Marshal.AllocHGlobal(4);
        Marshal.WriteInt32(noChildren, 1);
        attributes.Add(new IntPtr[] { new IntPtr(0x2000E), noChildren, new IntPtr(4) });
        if (m1 != 0 || m2 != 0)
        {
            IntPtr words = Marshal.AllocHGlobal(16);
            Marshal.WriteInt64(words, 0, unchecked((long)m1));
            Marshal.WriteInt64(words, 8, unchecked((long)m2));
            attributes.Add(new IntPtr[] { new IntPtr(0x20007), words, new IntPtr(16) });
        }

        STARTUPINFOEX si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        si.StartupInfo.dwFlags = 0x100;
        si.StartupInfo.hStdInput = none;
        si.StartupInfo.hStdOutput = err;
        si.StartupInfo.hStdError = err;
        si.StartupInfo.lpDesktop = OwnDesktop(user, sids[0]);
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, attributes.Count, 0, ref size);
        si.lpAttributeList = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(si.lpAttributeList, attributes.Count, 0, ref size)) throw Win("attributes");
        foreach (IntPtr[] a in attributes)
            if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, a[0], a[1], a[2], IntPtr.Zero, IntPtr.Zero)) throw Win("attribute 0x" + a[0].ToInt64().ToString("x"));

        // A crash ends the program at once: no error window, no Windows error report that waits for it.
        SetErrorMode(0x8003);
        // Not CREATE_NO_WINDOW: Windows would start a conhost.exe for it, and it may not have children.
        const uint FLAGS = 0x80000 /* EXTENDED_STARTUPINFO_PRESENT */ | 0x400 /* CREATE_UNICODE_ENVIRONMENT */ | 0x8 /* DETACHED_PROCESS */;
        PROCESS_INFORMATION pi;
        if (!CreateProcessAsUserW(token, program, cmd, IntPtr.Zero, IntPtr.Zero, true, FLAGS, SmallEnvironment(dir), dir, ref si, out pi)) throw Win("could not start " + program);
        bool inside;
        if (!IsProcessInJob(pi.hProcess, job, out inside) || !inside)
        {
            TerminateProcess(pi.hProcess, FAILED);
            throw new Exception("the program was not inside its lock");
        }
        Say(Console.OpenStandardOutput(), "FCJAIL {\"pid\":" + pi.pid + "}");

        Thread watch = new Thread(delegate()
        {
            byte[] b = new byte[64];
            Stream input = Console.OpenStandardInput();
            try { while (input.Read(b, 0, b.Length) > 0) { } } catch (IOException) { }
            TerminateJobObject(job, 1);
        });
        watch.IsBackground = true;
        watch.Start();

        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint code;
        if (!GetExitCodeProcess(pi.hProcess, out code)) throw Win("exit code");
        return unchecked((int)code);
    }

    // One argument the way Windows programs read it back.
    static string Quote(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;
        StringBuilder s = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in a)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') s.Append('\\', slashes * 2 + 1); else s.Append('\\', slashes);
            s.Append(c);
            slashes = 0;
        }
        return s.Append('\\', slashes * 2).Append('"').ToString();
    }

    static IntPtr RestrictedToken(List<SecurityIdentifier> sids, SecurityIdentifier user)
    {
        IntPtr self, token;
        if (!OpenProcessToken(BAD, 0x0002 | 0x0008 | 0x0001 | 0x0080, out self)) throw Win("own token");
        List<SID_AND_ATTRIBUTES> allowed = new List<SID_AND_ATTRIBUTES>();
        allowed.Add(Entry(new SecurityIdentifier("S-1-1-0"), 0));      // everyone: Windows' own files
        allowed.Add(Entry(new SecurityIdentifier("S-1-5-32-545"), 0)); // the PC's users: the same
        allowed.Add(Entry(new SecurityIdentifier("S-1-5-11"), 0));     // signed-in users: Windows' virtual machines are for them
        SecurityIdentifier logon = LogonSid(self);
        if (logon != null) allowed.Add(Entry(logon, 0));               // this sign-in: its windows
        foreach (SecurityIdentifier s in sids) allowed.Add(Entry(s, 0));
        // 1: no privileges either, except walking through folders to a file it may open
        if (!CreateRestrictedToken(self, 1, 0, null, 0, IntPtr.Zero, (uint)allowed.Count, allowed.ToArray(), out token)) throw Win("restricted token");

        // Who may use what the program makes without saying so itself: this user, Windows, and this program.
        RawAcl acl = new RawAcl(2, 3);
        SecurityIdentifier[] mayUse = new SecurityIdentifier[] { user, new SecurityIdentifier("S-1-5-18"), sids[0] };
        for (int i = 0; i < mayUse.Length; i++) acl.InsertAce(i, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, unchecked((int)GENERIC_ALL), mayUse[i], false, null));
        byte[] b = new byte[acl.BinaryLength];
        acl.GetBinaryForm(b, 0);
        IntPtr holder = Marshal.AllocHGlobal(IntPtr.Size);
        Marshal.WriteIntPtr(holder, Copy(b));
        if (!SetTokenInformation(token, 6, holder, IntPtr.Size)) throw Win("default rights");

        int size;
        IntPtr level = Copy(Entry(new SecurityIdentifier(LOW), 0x20), out size);
        if (!SetTokenInformation(token, 25, level, size + 12)) throw Win("low integrity");

        // Read back before anything starts with it.
        int needed;
        IntPtr got = Marshal.AllocHGlobal(256);
        if (!GetTokenInformation(token, 25, got, 256, out needed)) throw Win("integrity level");
        if (!IsTokenRestricted(token) || new SecurityIdentifier(Marshal.ReadIntPtr(got)).Value != LOW) throw new Exception("Windows did not restrict the token");
        return token;
    }

    // The SID of this sign-in: windows and desktops name it.
    static SecurityIdentifier LogonSid(IntPtr token)
    {
        int needed;
        GetTokenInformation(token, 2, IntPtr.Zero, 0, out needed);
        IntPtr p = Marshal.AllocHGlobal(needed);
        if (!GetTokenInformation(token, 2, p, needed, out needed)) throw Win("groups");
        int one = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
        for (int i = 0, n = Marshal.ReadInt32(p); i < n; i++)
        {
            SID_AND_ATTRIBUTES e = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(new IntPtr(p.ToInt64() + IntPtr.Size + i * one), typeof(SID_AND_ATTRIBUTES));
            if ((e.Attributes & 0xC0000000) == 0xC0000000) return new SecurityIdentifier(e.Sid);
        }
        return null;
    }

    static IntPtr Job(ulong memoryMb)
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Win("job");
        JOB_LIMITS x = new JOB_LIMITS();
        x.LimitFlags = 0x2000 /* ends with this program */ | 0x400 /* no error window */ | 0x8 /* one process */;
        x.ActiveProcessLimit = 1;
        if (memoryMb > 0)
        {
            x.LimitFlags |= 0x200;
            x.JobMemoryLimit = new UIntPtr(memoryMb * 1024 * 1024);
        }
        int size;
        IntPtr p = Copy(x, out size);
        if (!SetInformationJobObject(job, 9, p, size)) throw Win("job limits");
        IntPtr ui = Marshal.AllocHGlobal(4);
        Marshal.WriteInt32(ui, 0xFF); // no clipboard, no other windows, no screen settings, no switching off the PC
        if (!SetInformationJobObject(job, 4, ui, 4)) throw Win("job window limits");
        return job;
    }

    // A desktop nobody sees, so the program shares none with this user's windows. It goes when both programs end.
    static string OwnDesktop(SecurityIdentifier user, SecurityIdentifier own)
    {
        string name = "fcjail" + System.Diagnostics.Process.GetCurrentProcess().Id;
        byte[] rights = Binary("D:(A;;GA;;;" + user.Value + ")(A;;GA;;;SY)(A;;GA;;;" + own.Value + ")");
        IntPtr sa = Marshal.AllocHGlobal(24);
        Marshal.WriteInt64(sa, 0, 24);
        Marshal.WriteIntPtr(sa, 8, Copy(rights));
        Marshal.WriteInt64(sa, 16, 0);
        IntPtr desktop = CreateDesktopExW(name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, sa, 1024, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw Win("own desktop");
        // The label comes afterwards: Windows refuses a new desktop that has one (error 1314).
        uint label = 0x10;
        if (!SetUserObjectSecurity(desktop, ref label, Copy(Binary("S:(ML;;NW;;;LW)")))) throw Win("own desktop's label");
        return name;
    }

    static byte[] Binary(string sddl)
    {
        RawSecurityDescriptor sd = new RawSecurityDescriptor(sddl);
        byte[] b = new byte[sd.BinaryLength];
        sd.GetBinaryForm(b, 0);
        return b;
    }

    // Nothing of this user: no name, no folders, no keys that programs put in their environment.
    static IntPtr SmallEnvironment(string dir)
    {
        string w = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        return Marshal.StringToHGlobalUni("PATH=" + w + "\\System32\0SystemRoot=" + w + "\0TEMP=" + dir + "\0TMP=" + dir + "\0windir=" + w + "\0\0");
    }

    // ---------------------------------------------------------------- grant

    static void Grant(string what, SecurityIdentifier who, string path)
    {
        if (what == "tree" || what == "tree-again") Tree(who, path, what == "tree-again");
        else if (what == "read" || what == "write") OneFile(who, path, what == "read" ? READ : WRITE);
        else throw new Exception("can't grant " + what);
    }

    // A rule for one file, on the file itself. A link, or a file that has a second name somewhere else, is refused: the
    // rule would open that other file.
    static void OneFile(SecurityIdentifier who, string path, int mask)
    {
        IntPtr h = CreateFileW(path, 0x60080 /* read its details and rights, change its rights */, 7, IntPtr.Zero, 3, 0x02200000 /* open a link itself */, IntPtr.Zero);
        if (h == BAD) throw Win(path);
        try
        {
            FILE_INFO info;
            if (!GetFileInformationByHandle(h, out info)) throw Win(path);
            if ((info.Attributes & 0x410) != 0 || info.Links != 1) throw new Exception(path + " is not a plain file");
            int needed;
            GetKernelObjectSecurity(h, 4, null, 0, out needed);
            byte[] b = new byte[Math.Max(needed, 1)];
            if (!GetKernelObjectSecurity(h, 4, b, b.Length, out needed)) throw Win(path + ", rights");
            RawSecurityDescriptor sd = new RawSecurityDescriptor(b, 0);
            RawAcl acl = sd.DiscretionaryAcl;
            if (acl == null) return; // a drive without rights (exFAT): open for everyone anyway
            int at = 0;
            bool there = false;
            for (int i = acl.Count - 1; i >= 0; i--)
            {
                CommonAce ace = acl[i] as CommonAce;
                if (ace == null || (ace.AceFlags & AceFlags.Inherited) != 0 || ace.SecurityIdentifier != who) continue;
                if (ace.AceQualifier == AceQualifier.AccessAllowed && ace.AccessMask == mask && !there) there = true;
                else acl.RemoveAce(i);
            }
            if (!there)
            {
                // Windows' order: rules of its own that refuse, those that allow, then what it has from its folder.
                while (at < acl.Count && (acl[at].AceFlags & AceFlags.Inherited) == 0 && acl[at].AceType == AceType.AccessDenied) at++;
                acl.InsertAce(at, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, mask, who, false, null));
            }
            sd.DiscretionaryAcl = acl;
            if ((sd.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0) sd.SetFlags(sd.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired);
            b = new byte[sd.BinaryLength];
            sd.GetBinaryForm(b, 0);
            if (!SetKernelObjectSecurity(h, 4, b)) throw Win(path + ", new rights");
        }
        finally
        {
            CloseHandle(h);
        }
    }

    // A program's folder with all that is in it: read and run. path: the program itself. Thousands of files take a few
    // seconds, so it is done once; files that are added later get the rule from the folder.
    static void Tree(SecurityIdentifier who, string path, bool again)
    {
        DirectoryInfo dir = new FileInfo(path).Directory;
        const FileSystemRights RUN = FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
        if (!again && Has(dir.GetAccessControl(AccessControlSections.Access), who, RUN) && Has(new FileInfo(path).GetAccessControl(AccessControlSections.Access), who, RUN)) return;
        DirectorySecurity s = dir.GetAccessControl(AccessControlSections.Access);
        s.SetAccessRule(new FileSystemAccessRule(who, RUN, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        dir.SetAccessControl(s);
    }

    static bool Has(FileSystemSecurity s, SecurityIdentifier who, FileSystemRights rights)
    {
        foreach (FileSystemAccessRule r in s.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            if (r.IdentityReference == who && r.AccessControlType == AccessControlType.Allow && (r.FileSystemRights & rights) == rights) return true;
        return false;
    }
}
