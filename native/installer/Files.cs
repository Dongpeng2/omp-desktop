using Microsoft.Win32.SafeHandles;
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace OmpDesktop
{
    // All paths are fixed by the build or by Windows known folders, never by /D or the registry.
    internal sealed class Files : IDisposable
    {
        const uint OpenReparse = 0x00200000, BackupSemantics = 0x02000000, Delete = 0x10000;
        static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
        readonly Dictionary<string, SafeFileHandle> directories = new Dictionary<string, SafeFileHandle>();
        readonly List<FileStream> streams = new List<FileStream>();
        readonly List<SafeFileHandle> created = new List<SafeFileHandle>();
        readonly List<SafeFileHandle> removal = new List<SafeFileHandle>();

        [StructLayout(LayoutKind.Sequential)]
        struct Information
        {
            internal FileAttributes Attributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
            internal uint Volume, High, Low, Links, IndexHigh, IndexLow;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [StructLayout(LayoutKind.Sequential)]
        struct SecurityAttributes
        {
            internal int Size;
            internal IntPtr Descriptor;
            internal int InheritHandle;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateDirectory(string path, ref SecurityAttributes security);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
        [DllImport("kernel32.dll")]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Information info);
        [DllImport("kernel32.dll")]
        static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref int value, int size);

        static string Check(SafeFileHandle handle, string path, bool directory)
        {
            Information info;
            var actual = new StringBuilder(512);
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) ||
                (info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) !=
                    (directory ? FileAttributes.Directory : 0) || (!directory && info.Links != 1) ||
                GetFinalPathNameByHandle(handle, actual, 512, 0) != path.Length + 4 ||
                actual.ToString() != @"\\?\" + path) throw new IOException();
            return info.Volume.ToString("x8") + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8");
        }

        static void Private(string path)
        {
            var acl = Directory.GetAccessControl(path);
            if (!User.Equals(acl.GetOwner(typeof(SecurityIdentifier))) ||
                new RawSecurityDescriptor(acl.GetSecurityDescriptorBinaryForm(), 0).DiscretionaryAcl == null)
                throw new IOException();
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                var principal = (SecurityIdentifier)rule.IdentityReference;
                if (rule.AccessControlType == AccessControlType.Allow && !principal.Equals(User) &&
                    !principal.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                    !principal.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) throw new IOException();
            }
        }

        void Hold(string path, bool owned)
        {
            if (directories.ContainsKey(path)) return;
            var handle = CreateFile(path, 0x80 | (owned ? Delete : 0), FileShare.ReadWrite, IntPtr.Zero,
                3, OpenReparse | BackupSemantics, IntPtr.Zero);
            directories.Add(path, handle);
            Check(handle, path, true);
        }

        internal void Pin(string path)
        {
            string root = Path.GetPathRoot(path);
            if (root.Length != 3 || root[1] != ':' || path != Path.GetFullPath(path) || path.Length >= 248 ||
                path.IndexOf(':', 2) >= 0 || path == root) throw new IOException();
            var drive = new DriveInfo(root);
            if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS") throw new IOException();
            Hold(root, false);
            string current = root;
            foreach (var part in path.Substring(3).Split('\\'))
            {
                if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ")) throw new IOException();
                current = Path.Combine(current, part);
                Hold(current, false);
            }
            Private(path);
        }

        // The parent has already been checked. Do not accept an existing product folder, even if empty.
        internal string Reserve(string path, bool shared = false)
        {
            if (!directories.ContainsKey(Path.GetDirectoryName(path))) throw new IOException();
            // An elevated token may default to the Administrators group. Bind the owner on creation,
            // retaining inherited access rules. Never repair or take ownership of an existing path.
            var owner = new RawSecurityDescriptor("O:" + User.Value);
            var descriptor = new byte[owner.BinaryLength];
            owner.GetBinaryForm(descriptor, 0);
            var bytes = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try
            {
                var security = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)),
                    Descriptor = bytes.AddrOfPinnedObject() };
                bool made = CreateDirectory(path, ref security);
                if (!made && (!shared || Marshal.GetLastWin32Error() != 183)) throw new IOException();
            }
            finally { bytes.Free(); }
            Hold(path, !shared);
            Private(path);
            if (!shared) created.Add(directories[path]);
            return Check(directories[path], path, true);
        }

        internal void Owned(string path, string id)
        {
            if (!directories.ContainsKey(Path.GetDirectoryName(path))) throw new IOException();
            Hold(path, true);
            Private(path);
            if (Check(directories[path], path, true) != id) throw new IOException();
        }

        static string Digest(Stream source)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(source)).Replace("-", "").ToLowerInvariant();
        }

        internal string Publish(string path, Stream source, string expected = null)
        {
            if (!directories.ContainsKey(Path.GetDirectoryName(path))) throw new IOException();
            var acl = new FileSecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new FileSystemAccessRule(User, FileSystemRights.FullControl, AccessControlType.Allow));
            var file = new FileStream(path, FileMode.CreateNew,
                FileSystemRights.Read | FileSystemRights.Write | FileSystemRights.Delete,
                FileShare.Read, 65536, FileOptions.None, acl);
            streams.Add(file);
            var handle = file.SafeFileHandle;
            string id = Check(handle, path, false);
            created.Add(handle);
            source.CopyTo(file);
            file.Flush(true);
            file.Position = 0;
            string hash = Digest(file);
            if ((expected != null && expected != hash) || id != Check(handle, path, false)) throw new IOException();
            return id + ":" + hash;
        }

        internal FileStream Read(string path, bool deleting = false)
        {
            if (!directories.ContainsKey(Path.GetDirectoryName(path))) throw new IOException();
            var handle = CreateFile(path, 0x80000000 | (deleting ? Delete : 0), FileShare.Read, IntPtr.Zero,
                3, OpenReparse, IntPtr.Zero);
            if (handle.IsInvalid) throw new IOException();
            var stream = new FileStream(handle, FileAccess.Read);
            streams.Add(stream);
            Check(handle, path, false);
            if (stream.Length == 0 || stream.Length > 1L << 30) throw new IOException();
            return stream;
        }

        internal FileStream ForRemoval(string path)
        {
            var file = Read(path, true);
            removal.Add(file.SafeFileHandle);
            return file;
        }

        internal void Forget(string path, string identity)
        {
            var file = ForRemoval(path);
            string hash = Digest(file);
            if (Check(file.SafeFileHandle, path, false) + ":" + hash != identity) throw new IOException();
        }

        static bool Unlink(SafeFileHandle handle, int delete = 1)
        {
            return SetFileInformationByHandle(handle, 4, ref delete, sizeof(int));
        }

        internal void Commit(Action unregister = null)
        {
            // NTFS does not unlink until close. Undo pending dispositions on any refusal.
            int marked = 0;
            bool committed = false;
            try
            {
                for (; marked < removal.Count; marked++)
                    if (!Unlink(removal[marked])) throw new IOException();
                if (unregister != null) unregister();
                created.Clear();
                committed = true;
            }
            finally
            {
                if (!committed)
                    while (marked > 0) Unlink(removal[--marked], 0);
            }
        }

        // Only empty folders with a matched file ID can be removed. A newer slot or a foreign file stays.
        internal void RemoveEmpty(params string[] paths)
        {
            foreach (var file in streams) file.Dispose();
            foreach (var path in paths)
            {
                var handle = directories[path];
                if (!Unlink(handle)) break;
                handle.Dispose();
            }
        }

        public void Dispose()
        {
            for (int i = created.Count - 1; i >= 0; i--)
            {
                Unlink(created[i]);
                created[i].Dispose();
            }
            foreach (var file in streams) file.Dispose();
            foreach (var handle in directories.Values) handle.Dispose();
        }
    }
}
