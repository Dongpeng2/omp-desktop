using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class TerminalJob
{
    const uint Query = 0x0400, Synchronize = 0x100000, SetQuota = 0x0100, Terminate = 1;
    const uint Timeout = 258, KillOnJobClose = 0x2000;
    const string Marker = "--omp-terminal-ready=";
    static readonly IntPtr Input = GetStdHandle(-10), Output = GetStdHandle(-11);

    static void Require(bool ok)
    {
        if (!ok) throw new InvalidOperationException();
    }

    static uint Parent(SafeFileHandle process)
    {
        BasicInfo info;
        Require(NtQueryInformationProcess(process, 0, out info, 48, IntPtr.Zero) == 0);
        return checked((uint)info.ParentId);
    }

    static ulong Created(SafeFileHandle process)
    {
        ulong created, exit, kernel, user;
        Require(GetProcessTimes(process, out created, out exit, out kernel, out user) && created != 0);
        return created;
    }

    static void SameToken(SafeFileHandle left, SafeFileHandle right)
    {
        SafeFileHandle first, second;
        byte equal;
        Require(OpenProcessToken(left, 8, out first));
        using (first)
        {
            Require(OpenProcessToken(right, 8, out second));
            using (second) Require(NtCompareTokens(first, second, out equal) == 0 && equal != 0);
        }
    }

    static string Image(SafeFileHandle process)
    {
        var path = new StringBuilder(32768);
        int size = path.Capacity;
        Require(QueryFullProcessImageNameW(process, 0, path, ref size));
        using (var file = CreateFileW(path.ToString(), 0x80, 1, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            FileInfo info;
            Require(GetFileInformationByHandle(file, out info));
            ulong index = ((ulong)info.High << 32) | info.Low;
            Require(index != 0);
            return info.Volume + ":" + index;
        }
    }

    // 대기 표시와 부모의 READY 확인이 모두 필요하다. 인수는 출력하거나 실행하지 않는다.
    static void CheckMarker(SafeFileHandle utility, string key)
    {
        string expected;
        using (var sha = SHA256.Create())
            expected = Marker + BitConverter.ToString(sha.ComputeHash(Encoding.ASCII.GetBytes(key)))
                .Replace("-", "").ToLowerInvariant();
        const int capacity = 65536 + 16;
        IntPtr buffer = Marshal.AllocHGlobal(capacity);
        try
        {
            int size;
            Require(NtQueryInformationProcess(utility, 60, buffer, capacity, out size) == 0);
            int bytes = (ushort)Marshal.ReadInt16(buffer);
            Require(bytes > 0 && (bytes & 1) == 0 && size >= bytes + 16 && size <= capacity &&
                Marshal.ReadIntPtr(buffer, 8) == IntPtr.Add(buffer, 16));
            string line = Marshal.PtrToStringUni(IntPtr.Add(buffer, 16), bytes / 2);
            Require(line.IndexOf('\0') < 0);
            int count;
            IntPtr argv = CommandLineToArgvW(line, out count);
            Require(argv != IntPtr.Zero);
            try
            {
                bool found = false;
                for (int i = 1; i < count; i++)
                {
                    string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * 8));
                    if (!arg.StartsWith(Marker, StringComparison.Ordinal)) continue;
                    Require(!found && arg == expected);
                    found = true;
                }
                Require(found);
            }
            finally { LocalFree(argv); }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static SafeFileHandle NewJob(string name)
    {
        string sid;
        using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
        var security = new SecurityAttributes { Length = 24 };
        Require(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            "O:" + sid + "D:P(A;;GA;;;SY)(A;;GA;;;" + sid + ")", 1, out security.Descriptor, IntPtr.Zero));
        try
        {
            var job = CreateJobObjectW(ref security, name);
            int error = Marshal.GetLastWin32Error();
            if (job.IsInvalid || error == 183) // ERROR_ALREADY_EXISTS
            {
                job.Dispose();
                throw new InvalidOperationException();
            }
            return job;
        }
        finally { LocalFree(security.Descriptor); }
    }

    static uint Active(SafeFileHandle job)
    {
        Accounting counts;
        Require(QueryInformationJobObject(job, 1, out counts, 48, IntPtr.Zero));
        return counts.Active;
    }

    static void Bind(SafeFileHandle self, SafeFileHandle parent, uint parentId,
                     string name, string key, uint pid)
    {
        Require(pid != parentId && pid != GetCurrentProcessId());
        using (var utility = OpenProcess(Query | Synchronize | SetQuota | Terminate, false, pid))
        {
            Require(Parent(utility) == parentId);
            ulong created = Created(utility);
            Require(created >= Created(parent));
            SameToken(parent, utility);
            string image = Image(utility);
            Require(image == Image(parent));
            CheckMarker(utility, key);
            string proof = "BOUND " + Created(self) + " " + created + " " + Image(self) + " " + image;
            int start;
            string close;
            using (var job = NewJob(name))
            {
                var limits = new Limits { Flags = KillOnJobClose };
                Require(SetInformationJobObject(job, 9, ref limits, 144));
                Require(WaitForSingleObject(parent, 0) == Timeout);
                Require(AssignProcessToJobObject(job, utility));
                bool member;
                Require(IsProcessInJob(utility, job, out member) && member && Active(job) == 1);
                Require(WaitForSingleObject(parent, 0) == Timeout && WaitForSingleObject(utility, 0) == Timeout);
                Reply(proof);
                close = Read(parent, utility);
                Require(close == null || close == "CLOSE");
                Require(TerminateJobObject(job, 1));
                start = Environment.TickCount;
                while (Active(job) != 0)
                {
                    Require(unchecked((uint)(Environment.TickCount - start)) < 3000);
                    Thread.Sleep(10);
                }
            }
            // ActiveProcesses can reach zero before the original utility handle signals.
            uint elapsed;
            if (close != null) // Read already witnessed termination on natural exit.
            {
                elapsed = unchecked((uint)(Environment.TickCount - start));
                Require(elapsed < 3000 && WaitForSingleObject(utility, 3000 - elapsed) == 0);
                Require(unchecked((uint)(Environment.TickCount - start)) < 3000);
            }
            // A query handle can briefly outlive the last member. Never hold ours while waiting.
            while ((elapsed = unchecked((uint)(Environment.TickCount - start))) < 3000)
            {
                using (var remaining = OpenJobObjectW(4, false, name))
                {
                    if (remaining.IsInvalid || Active(remaining) != 0) break;
                }
                Thread.Sleep(Math.Min(10, 3000 - (int)elapsed));
            }
            Reply("EMPTY");
        }
    }

    static bool OwnersGone(string[] parts, int stage = 0)
    {
        int worker = ProcessHold(parts[2], parts[3]);
        if (worker != 0) return stage != 0 && Held(stage + 10 + worker);
        int helper = ProcessHold(parts[4], parts[5]);
        if (helper != 0) return stage != 0 && Held(stage + 20 + helper);
        return true;
    }

    // Numbers are fixed failure categories, never process identifiers or raw errors.
    static bool Held(int category)
    {
        Console.Error.Write(category);
        return false;
    }

    static bool Released(string name, string[] parts)
    {
        bool settle = parts[0] == "SETTLE";
        int start = Environment.TickCount;
        if (settle && (parts[2] == "0" || parts[4] == "0")) return Held(1);
        if (settle && !OwnersGone(parts, 200)) return false;
        for (;;)
        {
            using (var job = OpenJobObjectW(4, false, name)) // JOB_OBJECT_QUERY
            {
                int error = Marshal.GetLastWin32Error();
                if (job.IsInvalid)
                {
                    if (!settle) return error == 2 && OwnersGone(parts); // ERROR_FILE_NOT_FOUND
                    if (error != 2) return Held(3);
                    if (!OwnersGone(parts, 400)) return false;
                    if (unchecked((uint)(Environment.TickCount - start)) >= 3000) return Held(5);
                    return true;
                }
                if (!settle) return false;
                if (Active(job) != 0) return Held(6);
            }
            // The observer must not keep an empty Job alive between queries.
            uint elapsed = unchecked((uint)(Environment.TickCount - start));
            if (elapsed >= 3000) return Held(7);
            Thread.Sleep(Math.Min(250, 3000 - (int)elapsed));
        }
    }

    // Zero means the recorded process is gone or no process was recorded for OBSERVE.
    static int ProcessHold(string id, string time)
    {
        if (id == "0" && time == "0") return 0;
        uint pid = Pid(id);
        ulong stamp = ulong.Parse(time, NumberStyles.None, CultureInfo.InvariantCulture);
        Require(stamp != 0 && stamp.ToString() == time);
        using (var process = OpenProcess(Synchronize | 0x1000, false, pid)) // QUERY_LIMITED_INFORMATION
        {
            int error = Marshal.GetLastWin32Error();
            if (process.IsInvalid)
            {
                if (error == 87) return 0; // ERROR_INVALID_PARAMETER: 없는 PID
                return error == 5 ? 1 : 2;
            }
            uint wait = WaitForSingleObject(process, 0);
            if (wait == 0) return 0;
            ulong created, exit, kernel, user;
            bool known = GetProcessTimes(process, out created, out exit, out kernel, out user) && created != 0;
            if (known && created != stamp) return 0;
            if (wait != Timeout) return 3;
            return known ? 5 : 4;
        }
    }

    static void CheckPipe(IntPtr pipe, uint parentId)
    {
        uint server;
        Require(GetFileType(pipe) == 3 && GetNamedPipeServerProcessId(pipe, out server) && server == parentId);
    }

    // 대기 중에도 부모·utility의 실제 핸들과 EOF를 확인한다.
    static string Read(SafeFileHandle parent, SafeFileHandle utility)
    {
        byte[] bytes = new byte[160];
        int length = 0;
        for (;;)
        {
            Require(WaitForSingleObject(parent, 0) == Timeout);
            if (utility != null && WaitForSingleObject(utility, 0) == 0) return null;
            int pending, read;
            Require(PeekNamedPipe(Input, IntPtr.Zero, 0, IntPtr.Zero, out pending, IntPtr.Zero));
            if (pending == 0)
            {
                Require(WaitForSingleObject(parent, 20) == Timeout);
                continue;
            }
            byte[] part = new byte[Math.Min(pending, bytes.Length - length)];
            Require(ReadFile(Input, part, part.Length, out read, IntPtr.Zero) && read > 0);
            for (int i = 0; i < read; i++)
            {
                if (part[i] == '\n')
                {
                    Require(i == read - 1);
                    return Encoding.ASCII.GetString(bytes, 0, length);
                }
                Require(part[i] >= 32 && part[i] < 127);
                bytes[length++] = part[i];
            }
            Require(length < bytes.Length);
        }
    }

    static void Reply(string line)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(line + "\n");
        int written;
        Require(WriteFile(Output, bytes, bytes.Length, out written, IntPtr.Zero) && written == bytes.Length);
    }

    static uint Pid(string text)
    {
        uint id = uint.Parse(text, NumberStyles.None, CultureInfo.InvariantCulture);
        Require(id != 0 && text == id.ToString());
        return id;
    }

    static int Main(string[] args)
    {
        try
        {
            Require(args.Length == 0 && IntPtr.Size == 8);
            Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
            using (var self = OpenProcess(Query, false, GetCurrentProcessId()))
            {
                uint parentId = Parent(self);
                CheckPipe(Input, parentId);
                CheckPipe(Output, parentId);
                using (var parent = OpenProcess(Query | Synchronize, false, parentId))
                {
                    Require(Created(parent) <= Created(self));
                    SameToken(self, parent);
                    string[] parts = Read(parent, null).Split(' ');
                    Require(parts.Length == 4 || parts.Length == 6);
                    string key = parts[1];
                    Require(key.Length == 64);
                    foreach (char c in key) Require("0123456789abcdef".IndexOf(c) >= 0);
                    string name = "Local\\OMPDesktop-Terminal-" + key;
                    if (parts.Length == 6 && (parts[0] == "OBSERVE" || parts[0] == "SETTLE"))
                    {
                        Reply(Released(name, parts) ? "EMPTY" : "HELD");
                    }
                    else
                    {
                        Require(parts.Length == 4 && parts[0] == "BIND" && Pid(parts[2]) == parentId);
                        Bind(self, parent, parentId, name, key, Pid(parts[3]));
                    }
                }
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }

    // Windows x64: 필요한 필드만 노출하고 API에 전체 구조체 크기를 전달한다.
    [StructLayout(LayoutKind.Explicit, Size = 48)]
    struct BasicInfo { [FieldOffset(40)] public ulong ParentId; }
    [StructLayout(LayoutKind.Explicit, Size = 52)]
    struct FileInfo
    {
        [FieldOffset(28)] public uint Volume;
        [FieldOffset(44)] public uint High;
        [FieldOffset(48)] public uint Low;
    }
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct SecurityAttributes
    {
        [FieldOffset(0)] public uint Length;
        [FieldOffset(8)] public IntPtr Descriptor;
    }
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct Limits { [FieldOffset(16)] public uint Flags; }
    [StructLayout(LayoutKind.Explicit, Size = 48)]
    struct Accounting { [FieldOffset(40)] public uint Active; }

    const string Kernel = "kernel32.dll", Advapi = "advapi32.dll", Nt = "ntdll.dll";
    [DllImport(Kernel)] static extern uint GetCurrentProcessId();
    [DllImport(Kernel, SetLastError = true)] static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint id);
    [DllImport(Kernel)] static extern uint WaitForSingleObject(SafeFileHandle handle, uint timeout);
    [DllImport(Kernel)] static extern bool GetProcessTimes(SafeFileHandle process, out ulong created, out ulong exit, out ulong kernel, out ulong user);
    [DllImport(Nt)] static extern int NtQueryInformationProcess(SafeFileHandle process, int type, out BasicInfo info, int size, IntPtr returned);
    [DllImport(Nt)] static extern int NtQueryInformationProcess(SafeFileHandle process, int type, IntPtr info, int size, out int returned);
    [DllImport(Advapi)] static extern bool OpenProcessToken(SafeFileHandle process, int access, out SafeFileHandle token);
    [DllImport(Nt)] static extern int NtCompareTokens(SafeFileHandle first, SafeFileHandle second, out byte equal);
    [DllImport(Kernel, CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(SafeFileHandle process, int flags, StringBuilder path, ref int size);
    [DllImport(Kernel, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string path, int access, int share, IntPtr security, int mode, int flags, IntPtr template);
    [DllImport(Kernel)] static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int count);
    [DllImport(Kernel)] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport(Advapi, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int version, out IntPtr descriptor, IntPtr size);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateJobObjectW(ref SecurityAttributes security, string name);
    [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle OpenJobObjectW(uint access, bool inherit, string name);
    [DllImport(Kernel)] static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref Limits limits, int size);
    [DllImport(Kernel)] static extern bool QueryInformationJobObject(SafeFileHandle job, int type, out Accounting counts, int size, IntPtr returned);
    [DllImport(Kernel)] static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);
    [DllImport(Kernel)] static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool member);
    [DllImport(Kernel)] static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport(Kernel)] static extern IntPtr GetStdHandle(int id);
    [DllImport(Kernel)] static extern uint GetFileType(IntPtr file);
    [DllImport(Kernel)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport(Kernel)] static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, int length, IntPtr read, out int available, IntPtr remaining);
    [DllImport(Kernel)] static extern bool ReadFile(IntPtr file, byte[] bytes, int length, out int read, IntPtr overlapped);
    [DllImport(Kernel)] static extern bool WriteFile(IntPtr file, byte[] bytes, int length, out int written, IntPtr overlapped);
}
