using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace OmpDesktop {
    internal sealed class Child : IDisposable {
        const string Kernel = "kernel32.dll";
        const int FrameLimit = 256 * 1024;
        const int StartSuspended = 4, UnicodeEnvironment = 0x400, ExtendedStartup = 0x80000,
            NoWindow = 0x8000000, UseStdHandles = 0x100;
        const int HandleList = 0x20002, JobList = 0x2000d, ExtendedLimitInformation = 9,
            KillOnClose = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfoEx {
            internal int Size;
            internal IntPtr Reserved, Desktop, Title;
            internal int X, Y, Width, Height, Columns, Rows, Fill, Flags;
            internal short Show, ReservedSize;
            internal IntPtr ReservedData, Input, Output, Error, Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo {
            internal IntPtr Process, Thread;
            internal int ProcessId, ThreadId;
        }

        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (Windows x64).
        [StructLayout(LayoutKind.Explicit, Size = 144)]
        struct JobLimits {
            [FieldOffset(16)] internal int Flags;
        }

        [StructLayout(LayoutKind.Explicit, Size = 48)]
        struct JobAccounting {
            [FieldOffset(40)] internal int ActiveProcesses;
        }

        [DllImport(Kernel, SetLastError = true)]
        static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out JobAccounting accounting,
            int size, IntPtr returned);
        [DllImport(Kernel, SetLastError = true)]
        static extern SafeFileHandle CreateJobObjectW(IntPtr security, IntPtr name);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref JobLimits limits, int size);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool TerminateJobObject(SafeFileHandle job, int code);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
        [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string file, uint access, int share, IntPtr security,
            int mode, int flags, IntPtr template);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool DuplicateHandle(IntPtr source, SafeFileHandle handle, IntPtr target,
            out SafeFileHandle copy, int access, bool inherit, int options);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value,
            IntPtr size, IntPtr previous, IntPtr returned);
        [DllImport(Kernel)]
        static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcess(string exe, StringBuilder command, IntPtr security, IntPtr threadSecurity,
            bool inherit, int flags, string environment, string cwd, ref StartupInfoEx startup, out ProcessInfo info);
        [DllImport(Kernel, SetLastError = true)]
        static extern int ResumeThread(IntPtr thread);
        [DllImport(Kernel)]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport(Kernel, SetLastError = true)]
        static extern int WaitForSingleObject(SafeFileHandle handle, int milliseconds);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool GetExitCodeProcess(SafeFileHandle process, out int code);
        [DllImport(Kernel, SetLastError = true)]
        static extern bool WriteFile(SafeFileHandle handle, byte[] data, int size, out int written, IntPtr overlapped);

        delegate bool WindowCallback(IntPtr window, IntPtr data);
        [DllImport("user32.dll")]
        static extern bool EnumWindows(WindowCallback callback, IntPtr data);
        [DllImport("user32.dll")]
        static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
        [DllImport("user32.dll")]
        static extern IntPtr GetWindow(IntPtr window, int command);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr GetProp(IntPtr window, string name);
        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool ShowWindowAsync(IntPtr window, int command);
        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr window);

        SafeFileHandle job, process, input;
        FileStream output;
        SafeFileHandle parentRead;
        bool sent, replied;
        internal long InheritedGate { get; private set; }
        internal int Pid { get; private set; }

        static void Require(bool success) {
            if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        static SafeFileHandle Copy(SafeFileHandle handle) {
            // Negative pseudo-handles, including INVALID_HANDLE_VALUE, can duplicate
            // a process or thread instead of the intended file.
            if (handle.IsInvalid || handle.IsClosed || handle.DangerousGetHandle().ToInt64() < 0)
                throw new ArgumentException();
            SafeFileHandle copy;
            var self = new IntPtr(-1);
            Require(DuplicateHandle(self, handle, self, out copy, 0, true, 2)); // DUPLICATE_SAME_ACCESS
            return copy;
        }

        static StringBuilder Command(string exe, string[] args) {
            var command = new StringBuilder().Append('"').Append(exe).Append('"');
            foreach (string arg in args) {
                command.Append(" \"");
                int slashes = 0;
                foreach (char c in arg) {
                    if (c == '\0') throw new ArgumentException();
                    if (c == '\\') { ++slashes; continue; }
                    command.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
                    slashes = 0;
                }
                command.Append('\\', 2 * slashes).Append('"');
            }
            return command;
        }

        static string Block(IDictionary<string, string> environment) {
            var block = new StringBuilder();
            foreach (var item in new SortedDictionary<string, string>(environment, StringComparer.OrdinalIgnoreCase)) {
                if (String.IsNullOrEmpty(item.Key) || item.Key.Contains("=") || item.Key.Contains("\0") ||
                    item.Value == null || item.Value.Contains("\0")) throw new ArgumentException();
                block.Append(item.Key).Append('=').Append(item.Value).Append('\0');
            }
            return block.Append('\0').ToString();
        }

        internal Child(string exe, string[] args, string cwd, IDictionary<string, string> environment, SafeFileHandle gate) {
            if (Path.GetFullPath(exe) != exe || Path.GetFullPath(cwd) != cwd) throw new ArgumentException();
            try {
                job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
                Require(!job.IsInvalid);
                var limits = new JobLimits { Flags = KillOnClose };
                Require(SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)));

                SafeFileHandle read, write;
                Require(CreatePipe(out read, out input, IntPtr.Zero, 0));
                using (read) {
                    Require(CreatePipe(out parentRead, out write, IntPtr.Zero, 0));
                    using (write)
                    using (var nul = CreateFile("NUL", 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
                    using (var stdin = Copy(read))
                    using (var stdout = Copy(write))
                    using (var stderr = Copy(nul))
                    using (var inherited = gate == null ? null : Copy(gate)) {
                        output = new FileStream(parentRead, FileAccess.Read);
                        var startup = new StartupInfoEx {
                            Size = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = UseStdHandles,
                            Input = stdin.DangerousGetHandle(), Output = stdout.DangerousGetHandle(),
                            Error = stderr.DangerousGetHandle()
                        };
                        if (inherited != null) InheritedGate = inherited.DangerousGetHandle().ToInt64();
                        Launch(exe, Command(exe, args), cwd, Block(environment), ref startup);
                    }
                }
            } catch {
                Dispose();
                throw;
            }
        }

        void Launch(string exe, StringBuilder command, string cwd, string environment, ref StartupInfoEx startup) {
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            Require(size != IntPtr.Zero);
            // Keep both attribute values alive through CreateProcess. Job assignment is atomic
            // with creation: even a launcher crash before ResumeThread leaves no orphan.
            IntPtr storage = Marshal.AllocHGlobal(checked(size.ToInt32() + 5 * IntPtr.Size));
            try {
                Require(InitializeProcThreadAttributeList(storage, 2, 0, ref size));
                startup.Attributes = storage;
                IntPtr values = storage + size.ToInt32();
                Marshal.WriteIntPtr(values, startup.Input);
                Marshal.WriteIntPtr(values, 8, startup.Output);
                Marshal.WriteIntPtr(values, 16, startup.Error);
                Marshal.WriteIntPtr(values, 24, new IntPtr(InheritedGate));
                Marshal.WriteIntPtr(values, 32, job.DangerousGetHandle());
                Require(UpdateProcThreadAttribute(storage, 0, new IntPtr(HandleList), values,
                    new IntPtr(InheritedGate == 0 ? 24 : 32), IntPtr.Zero, IntPtr.Zero));
                Require(UpdateProcThreadAttribute(storage, 0, new IntPtr(JobList), values + 32,
                    new IntPtr(8), IntPtr.Zero, IntPtr.Zero));
                ProcessInfo info;
                Require(CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, true,
                    StartSuspended | NoWindow | UnicodeEnvironment | ExtendedStartup, environment, cwd,
                    ref startup, out info));
                try {
                    process = new SafeFileHandle(info.Process, true);
                    Pid = info.ProcessId;
                    Require(ResumeThread(info.Thread) == 1);
                } finally { CloseHandle(info.Thread); }
            } finally {
                if (startup.Attributes != IntPtr.Zero) DeleteProcThreadAttributeList(storage);
                Marshal.FreeHGlobal(storage);
            }
        }

        internal void Send(string line) {
            if (line == null || line.Length > FrameLimit) throw new ArgumentException();
            var bytes = new byte[line.Length + 1];
            for (int i = 0; i < line.Length; ++i) {
                if (line[i] < ' ' || line[i] > '~') throw new ArgumentException();
                bytes[i] = (byte)line[i];
            }
            bytes[line.Length] = (byte)'\n';
            replied = false;
            Complete(Task.Run(() => {
                int count;
                Require(WriteFile(input, bytes, bytes.Length, out count, IntPtr.Zero));
                if (count != bytes.Length) throw new IOException();
            }), 15000);
            sent = true;
        }

        internal string Read(int milliseconds) {
            if (milliseconds < Timeout.Infinite) throw new ArgumentOutOfRangeException();
            replied = false;
            string frame;
            if (milliseconds == Timeout.Infinite) {
                frame = ReadFrame();
            } else {
                var read = Task.Run((Func<string>)ReadFrame);
                Complete(read, milliseconds);
                frame = read.Result;
            }
            replied = sent;
            return frame;
        }

        // Anonymous pipes are synchronous. On timeout, terminate the owning tree to
        // unblock the worker, never reuse a stream after losing a frame boundary.
        void Complete(Task operation, int milliseconds) {
            try {
                if (operation.Wait(milliseconds)) return;
            } catch (AggregateException) {
                operation.GetAwaiter().GetResult();
            }
            Dispose();
            throw new TimeoutException();
        }

        string ReadFrame() {
            var line = new StringBuilder();
            while (true) {
                int b = output.ReadByte();
                if (b < 0) throw new EndOfStreamException();
                if (b == '\r' && line.Length == 0 && output.ReadByte() == '\n') continue;
                if (b == '\n') return line.ToString();
                if (b < ' ' || b > '~' || line.Length == FrameLimit) throw new InvalidDataException();
                line.Append((char)b);
            }
        }

        internal int Wait(int milliseconds) {
            if (milliseconds < 0) throw new ArgumentOutOfRangeException();
            int result = WaitForSingleObject(process, milliseconds);
            if (result == 258) throw new TimeoutException();
            Require(result == 0);
            int code;
            Require(GetExitCodeProcess(process, out code));
            return code;
        }

        const string MainWindow = "OMPDesktop.MainWindow";

        bool OwnsWindow(IntPtr window) {
            int pid;
            return GetWindowThreadProcessId(window, out pid) != 0 && pid == Pid &&
                GetWindow(window, 4) == IntPtr.Zero; // GW_OWNER
        }

        bool CanActivate(IntPtr window, IntPtr marker) {
            return !process.IsClosed && WaitForSingleObject(process, 0) == 258 && OwnsWindow(window) &&
                GetProp(window, MainWindow) == marker && (marker != IntPtr.Zero || IsWindowVisible(window));
        }

        internal void Activate() {
            if (process.IsClosed || WaitForSingleObject(process, 0) != 258) return;
            IntPtr target = IntPtr.Zero, marker = IntPtr.Zero;
            EnumWindows((window, data) => {
                if (!OwnsWindow(window)) return true;
                var value = GetProp(window, MainWindow);
                if (value == new IntPtr(Pid)) {
                    target = window;
                    marker = value;
                    return false;
                }
                // Older versions have no marker. Never reveal an unmarked hidden window.
                if (target == IntPtr.Zero && value == IntPtr.Zero && IsWindowVisible(window)) target = window;
                return true;
            }, IntPtr.Zero);
            if (target == IntPtr.Zero) return;
            int show = IsIconic(target) ? 9 : marker != IntPtr.Zero && !IsWindowVisible(target) ? 5 : 0;
            if (show != 0 && CanActivate(target, marker))
                ShowWindowAsync(target, show); // SW_RESTORE or SW_SHOW without blocking the lease
            if (CanActivate(target, marker)) SetForegroundWindow(target);
        }

        // The caller validates the successor's gate/commit acknowledgement before calling.
        // Never disarm the job for an ordinary app, a one-way exchange or a dead launcher.
        internal void Handoff() {
            if (InheritedGate == 0 || !replied || job.IsClosed || WaitForSingleObject(process, 0) != 258)
                throw new InvalidOperationException();
            var limits = new JobLimits();
            Require(SetInformationJobObject(job, ExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)));
            job.Dispose();
        }

        public void Dispose() {
            try {
                if (job == null || job.IsInvalid || job.IsClosed) return;
                Require(TerminateJobObject(job, 1));
                var clock = Stopwatch.StartNew();
                JobAccounting accounting;
                while (true) {
                    Require(QueryInformationJobObject(job, 1, out accounting,
                        Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero));
                    if (accounting.ActiveProcesses == 0) return;
                    if (clock.ElapsedMilliseconds >= 5000) throw new TimeoutException();
                    Thread.Sleep(1);
                }
            } finally {
                if (job != null) job.Dispose();
                if (input != null) input.Dispose();
                if (output != null) output.Dispose();
                else if (parentRead != null) parentRead.Dispose();
                if (process != null) process.Dispose();
            }
        }
    }
}
