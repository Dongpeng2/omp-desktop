using System;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace OmpDesktop {
    internal sealed class Lease : IDisposable {
        const string Kernel = "kernel32.dll";
        const int OpenAlways = 4, OpenReparsePoint = 0x200000, SharingViolation = 32;
        const uint ReadWrite = 0xc0000000;
        static readonly SecurityIdentifier User = CurrentUser();

        static SecurityIdentifier CurrentUser() {
            using (var identity = WindowsIdentity.GetCurrent()) return identity.User;
        }

        [StructLayout(LayoutKind.Explicit, Size = 52)]
        struct FileInfo {
            [FieldOffset(0)] internal FileAttributes Attributes;
            [FieldOffset(32)] internal long Size;
            [FieldOffset(40)] internal uint Links;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct Security {
            internal int Length;
            internal IntPtr Descriptor;
            internal int Inherit;
        }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, int revision,
            out IntPtr descriptor, IntPtr size);
        [DllImport(Kernel)]
        static extern IntPtr LocalFree(IntPtr memory);
        [DllImport(Kernel)]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
        [DllImport(Kernel)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, [Out] byte[] info, int size);
        [DllImport(Kernel, CharSet = CharSet.Unicode)]
        static extern int GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder name, int capacity, int flags);

        [DllImport(Kernel, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, ref Security security,
            int disposition, int flags, IntPtr template);

        const int QueryProcess = 0x400, Synchronize = 0x100000, WaitTimeout = 258;
        [DllImport(Kernel)]
        static extern SafeFileHandle OpenProcess(int access, bool inherit, int pid);
        [DllImport(Kernel)]
        static extern int GetCurrentProcessId();
        [DllImport(Kernel)]
        static extern bool ProcessIdToSessionId(int pid, out int session);
        [DllImport(Kernel)]
        static extern int WaitForSingleObject(SafeFileHandle process, int milliseconds);
        [DllImport(Kernel, CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageName(SafeFileHandle process, int flags, StringBuilder path, ref int size);
        [DllImport("advapi32.dll")]
        static extern bool OpenProcessToken(SafeFileHandle process, int access, out SafeFileHandle token);
        [DllImport("ntdll.dll")]
        static extern int NtQueryInformationProcess(SafeFileHandle process, int kind, [Out] byte[] data,
            int size, out int length);
        [DllImport("user32.dll")]
        static extern bool AllowSetForegroundWindow(int pid);

        [DllImport(Kernel)]
        static extern bool GetHandleInformation(SafeFileHandle handle, out int flags);
        [DllImport(Kernel)]
        static extern bool SetHandleInformation(SafeFileHandle handle, int mask, int flags);
        [DllImport(Kernel)]
        static extern bool GetProcessTimes(SafeFileHandle process, out long creation, out long exit,
            out long kernelTime, out long userTime);
        [DllImport(Kernel)]
        static extern bool GetProcessHandleCount(SafeFileHandle process, out int count);
        [DllImport(Kernel)]
        static extern bool DuplicateHandle(SafeFileHandle source, IntPtr handle, SafeFileHandle target,
            out SafeFileHandle copy, int access, bool inherit, int options);
        [DllImport("kernelbase.dll")]
        static extern bool CompareObjectHandles(SafeFileHandle first, SafeFileHandle second);
        [DllImport("ntdll.dll")]
        static extern int NtQueryInformationFile(SafeFileHandle file, [Out] long[] status, out int access, int size, int kind);

        static readonly SafeFileHandle Self = new SafeFileHandle(new IntPtr(-1), false);
        readonly object sync = new object();
        string name, runtime, path;
        SafeFileHandle active, parent;
        EventWaitHandle signal;
        RegisteredWaitHandle wait;
        MemoryMappedFile record;
        MemoryMappedViewAccessor view;

        internal SafeFileHandle Gate { get; private set; }

        static void Require(bool ok) {
            if (!ok) throw new InvalidDataException("lease");
        }

        void Initialize(string root, string scope, string target) {
            Require(scope == "OMPDesktop" || Regex.IsMatch(scope, @"\AOMPDesktop-Test-[a-f0-9]{32}\z"));
            Require((target == "Installed" || target == "Portable") && root.Length > 3 &&
                root[0] >= 'A' && root[0] <= 'Z' && root[1] == ':' && root[2] == '\\' && root.IndexOf(':', 2) < 0 &&
                root.EndsWith("\\" + scope + "\\" + target, StringComparison.Ordinal) && Path.GetFullPath(root) == root);
            path = Path.Combine(root, "startup.lock");
            runtime = Path.Combine(root, "runtime");
            using (var hash = new SHA256Cng())
                name = @"Local\" + scope + "-" + target + "-" +
                    BitConverter.ToString(hash.ComputeHash(Encoding.ASCII.GetBytes(User.Value))).Replace("-", "");
        }

        static void InspectFile(SafeFileHandle file, string path, bool empty) {
            FileInfo info;
            Require(GetFileInformationByHandle(file, out info));
            Require((info.Attributes & (FileAttributes.Directory | FileAttributes.Device | FileAttributes.ReparsePoint |
                FileAttributes.Offline)) == 0 && info.Links == 1 && (!empty || info.Size == 0));
            var name = new StringBuilder(path.Length + 5);
            Require(GetFinalPathNameByHandle(file, name, name.Capacity, 0) == path.Length + 4 &&
                name.ToString() == @"\\?\" + path);
            if (!empty) return;
            // FILE_STREAM_INFO: only the unnamed NTFS data stream.
            var stream = new byte[40];
            Require(GetFileInformationByHandleEx(file, 7, stream, stream.Length) &&
                BitConverter.ToInt32(stream, 0) == 0 && BitConverter.ToInt32(stream, 4) == 14 &&
                Encoding.Unicode.GetString(stream, 24, 14) == "::$DATA");
        }

        static void Private(ObjectSecurity security) {
            var descriptor = new RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0);
            var acl = descriptor.DiscretionaryAcl;
            Require(User.Equals(descriptor.Owner) && acl != null && acl.Count == 1 &&
                acl[0].AceType == AceType.AccessAllowed && User.Equals(((CommonAce)acl[0]).SecurityIdentifier));
        }

        static void InspectGate(SafeFileHandle gate, string path) {
            InspectFile(gate, path, true);
            using (var stream = new FileStream(new SafeFileHandle(gate.DangerousGetHandle(), false), FileAccess.ReadWrite))
                Private(stream.GetAccessControl());
            GC.KeepAlive(gate);
        }

        static bool Alive(SafeFileHandle process) {
            return WaitForSingleObject(process, 0) == WaitTimeout;
        }

        static long Parent(SafeFileHandle process) {
            int length;
            var basic = new byte[48]; // PROCESS_BASIC_INFORMATION, x64
            Require(NtQueryInformationProcess(process, 0, basic, basic.Length, out length) == 0 && length == basic.Length);
            return BitConverter.ToInt64(basic, 40);
        }

        static string Image(SafeFileHandle process, int pid) {
            int current, other;
            Require(pid > 0 && !process.IsInvalid && Alive(process) &&
                ProcessIdToSessionId(GetCurrentProcessId(), out current) &&
                ProcessIdToSessionId(pid, out other) && other == current);
            SafeFileHandle token;
            Require(OpenProcessToken(process, 8, out token)); // TOKEN_QUERY
            using (token)
            using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
                Require(User.Equals(identity.User));
            int size = 32768;
            var image = new StringBuilder(size);
            Require(QueryFullProcessImageName(process, 0, image, ref size));
            return image.ToString();
        }

        void CheckRuntime(string image) {
            string directory = Path.GetDirectoryName(image);
            Require(Path.GetFileName(image) == "OMP Desktop.exe" && Path.GetDirectoryName(directory) == runtime &&
                Regex.IsMatch(Path.GetFileName(directory), @"\A[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?-[a-f0-9]{64}\z"));
        }

        // Missing, preempted or untrusted activation objects never authorize a new instance.
        static bool TryActivation(Action action) {
            try { action(); return true; }
            catch (WaitHandleCannotBeOpenedException) { return false; }
            catch (InvalidDataException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            catch (IOException) { return false; }
            catch (System.Security.SecurityException) { return false; }
            catch (CryptographicException) { return false; }
        }

        void Foreground(Func<int, string, bool> verified) {
            using (var map = MemoryMappedFile.OpenExisting(name + ".pid",
                MemoryMappedFileRights.Read | MemoryMappedFileRights.ReadPermissions)) {
                Private(map.GetAccessControl());
                using (var reader = map.CreateViewAccessor(0, 4, MemoryMappedFileAccess.Read)) {
                    int pid = reader.ReadInt32(0);
                    if (pid <= 0) return;
                    using (var process = OpenProcess(QueryProcess | Synchronize, false, pid)) {
                        string image = Image(process, pid);
                        CheckRuntime(image);
                        if (verified(pid, image) && reader.ReadInt32(0) == pid && Alive(process))
                            AllowSetForegroundWindow(pid);
                    }
                }
            }
        }

        void Notify(Func<int, string, bool> verified) {
            TryActivation(() => {
                using (var request = EventWaitHandle.OpenExisting(name,
                    EventWaitHandleRights.Modify | EventWaitHandleRights.ReadPermissions)) {
                    Private(request.GetAccessControl());
                    if (verified != null) TryActivation(() => Foreground(verified));
                    request.Set();
                }
            });
        }

        internal Lease(string root, string scope, string target, Func<int, string, bool> verified = null) {
            Initialize(root, scope, target);
            var security = new Security { Length = Marshal.SizeOf(typeof(Security)) };
            Require(ConvertStringSecurityDescriptorToSecurityDescriptor(
                "O:" + User.Value + "D:P(A;;FA;;;" + User.Value + ")", 1, out security.Descriptor, IntPtr.Zero));
            try {
                var gate = CreateFile(path, ReadWrite, FileShare.None, ref security, OpenAlways, OpenReparsePoint, IntPtr.Zero);
                if (gate.IsInvalid) {
                    int error = Marshal.GetLastWin32Error();
                    gate.Dispose();
                    if (error != SharingViolation) throw new IOException("gate:" + error);
                    Notify(verified);
                    return;
                }
                try {
                    InspectGate(gate, path);
                    Gate = gate;
                } catch {
                    gate.Dispose();
                    throw;
                }
            } finally { LocalFree(security.Descriptor); }
        }

        static long Created(SafeFileHandle process) {
            long creation, exit, kernel, user;
            Require(GetProcessTimes(process, out creation, out exit, out kernel, out user));
            return creation;
        }

        static void VerifyLauncher(string image, string target, string digest) {
            Require(Regex.IsMatch(Path.GetFileName(image),
                @"\AOMP-Desktop-[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?-" + target + @"-x64\.exe\z"));
            using (var pins = new Custody()) {
                pins.PinDirectory(Path.GetDirectoryName(image));
                using (var file = new FileStream(image, FileMode.Open, FileAccess.Read, FileShare.Read, 65536))
                using (var hash = new SHA256Cng()) {
                    InspectFile(file.SafeFileHandle, image, false);
                    Require(file.Length <= 1L << 30 &&
                        BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant() == digest);
                }
            }
        }

        // Child closes the parent-side temporary duplicate after CreateProcess. Compare
        // against the live parent's original handle, not a name, file ID or handle number.
        static bool HeldBy(SafeFileHandle process, SafeFileHandle gate) {
            const int readWrite = 0x12019f; // FILE_GENERIC_READ | FILE_GENERIC_WRITE
            int access;
            Require(NtQueryInformationFile(gate, new long[2], out access, 4, 8) == 0 && access == readWrite);
            int count, length;
            Require(GetProcessHandleCount(process, out count) && count > 0 && count <= 65536);
            var handles = new byte[16 + (count + 256) * 40]; // PROCESS_HANDLE_SNAPSHOT_INFORMATION, x64
            Require(NtQueryInformationProcess(process, 51, handles, handles.Length, out length) == 0);
            long total = BitConverter.ToInt64(handles, 0);
            Require(total > 0 && total <= (length - 16) / 40);
            for (int i = 0; i < total; i++) {
                int offset = 16 + 40 * i;
                if (BitConverter.ToInt32(handles, offset + 24) != access) continue;
                IntPtr handle = new IntPtr(BitConverter.ToInt64(handles, offset));
                SafeFileHandle copy;
                if (!DuplicateHandle(process, handle, Self, out copy, 0, false, 2)) continue;
                using (copy) if (CompareObjectHandles(copy, gate)) return true;
            }
            return false;
        }

        void RequireDenied(uint access) {
            var security = new Security { Length = Marshal.SizeOf(typeof(Security)) };
            using (var probe = CreateFile(path, access, FileShare.ReadWrite | FileShare.Delete, ref security,
                3, OpenReparsePoint, IntPtr.Zero)) // OPEN_EXISTING
                Require(probe.IsInvalid && Marshal.GetLastWin32Error() == SharingViolation);
        }

        internal Lease(string root, string scope, string target, long inherited, int parentPid,
            string parentImage, string expectedSha256) {
            Initialize(root, scope, target);
            Require(inherited > 0 && inherited <= Int32.MaxValue && (inherited & 3) == 0 &&
                parentPid > 0 && Parent(Self) == parentPid);
            var handle = new SafeFileHandle(new IntPtr(inherited), false);
            int flags;
            Require(GetHandleInformation(handle, out flags) && flags == 1 && SetHandleInformation(handle, 1, 0));
            parent = OpenProcess(QueryProcess | Synchronize | 0x40, false, parentPid); // PROCESS_DUP_HANDLE
            try {
                Require(Image(parent, parentPid) == parentImage && Created(parent) <= Created(Self));
                VerifyLauncher(parentImage, target, expectedSha256);
                InspectGate(handle, path);
                // A duplicate of a shared handle is not a lease. Test each share bit separately.
                RequireDenied(1);       // FILE_READ_DATA
                RequireDenied(2);       // FILE_WRITE_DATA
                RequireDenied(0x10000); // DELETE
                Require(HeldBy(parent, handle) && Alive(parent));
                Gate = new SafeFileHandle(handle.DangerousGetHandle(), true);
            } catch {
                parent.Dispose();
                throw;
            }
        }

        internal void Display(int pid, string image, Action activate) {
            lock (sync) {
                Require(Gate != null && !Gate.IsClosed && active == null && activate != null);
                CheckRuntime(image);
                active = OpenProcess(QueryProcess | Synchronize, false, pid);
                try {
                    Require(Image(active, pid) == image && Parent(active) == GetCurrentProcessId() &&
                        Created(active) >= Created(Self));
                    if (!TryActivation(() => Publish(pid, activate))) Hide();
                } catch {
                    Hide();
                    throw;
                }
            }
        }

        void Publish(int pid, Action activate) {
            string acl = "O:" + User.Value + "D:P(A;;GA;;;" + User.Value + ")";
            var mapSecurity = new MemoryMappedFileSecurity();
            var eventSecurity = new EventWaitHandleSecurity();
            mapSecurity.SetSecurityDescriptorSddlForm(acl);
            eventSecurity.SetSecurityDescriptorSddlForm(acl);
            record = MemoryMappedFile.CreateNew(name + ".pid", 4, MemoryMappedFileAccess.ReadWrite,
                MemoryMappedFileOptions.None, mapSecurity, HandleInheritability.None);
            view = record.CreateViewAccessor();
            view.Write(0, pid);
            bool created;
            var current = signal = new EventWaitHandle(false, EventResetMode.AutoReset, name, out created, eventSecurity);
            Require(created);
            wait = ThreadPool.RegisterWaitForSingleObject(current, (state, timedOut) => {
                lock (sync) {
                    if (signal == current && Alive(active)) activate();
                }
            }, null, Timeout.Infinite, false);
        }

        internal void Hide() {
            lock (sync) {
                if (wait != null) { wait.Unregister(null); wait = null; }
                if (signal != null) { signal.Dispose(); signal = null; }
                if (view != null) { view.Write(0, 0); view.Dispose(); view = null; }
                if (record != null) { record.Dispose(); record = null; }
                if (active != null) { active.Dispose(); active = null; }
            }
        }

        public void Dispose() {
            lock (sync) {
                Hide();
                if (Gate != null) Gate.Dispose();
                if (parent != null) parent.Dispose();
            }
        }
    }
}
