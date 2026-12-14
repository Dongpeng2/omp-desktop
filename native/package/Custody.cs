using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace OmpDesktop
{
    internal sealed class Custody : IDisposable
    {
        const uint ReadDirectory = 0x1000a0; // SYNCHRONIZE | READ_ATTRIBUTES | TRAVERSE
        const uint ReadControl = 0x20000;
        const uint ReadFile = 0x120089; // FILE_GENERIC_READ includes SYNCHRONIZE
        const uint WriteFile = 0x120116, Delete = 0x10000;
        const uint Open = 1, Create = 2, OpenIf = 3;
        const uint DirectoryOnly = 1, FileOnly = 0x40, DeleteOnClose = 0x1000;
        const uint ReadAttributes = 0x100080; // SYNCHRONIZE | FILE_READ_ATTRIBUTES
        readonly Stack<IDisposable> pins = new Stack<IDisposable>();
        string download;
        FileInfoByHandle downloadInfo;
        static readonly SecurityIdentifier User = CurrentUser();

        static SecurityIdentifier CurrentUser()
        {
            using (var identity = WindowsIdentity.GetCurrent()) return identity.User;
        }

        public void Dispose()
        {
            while (pins.Count > 0) pins.Pop().Dispose();
            download = null;
        }

        static void Require(bool valid)
        {
            if (!valid) throw new InvalidDataException("custody");
        }

        static void Check(bool ok)
        {
            if (!ok) throw new IOException("custody:" + Marshal.GetLastWin32Error());
        }

        static readonly char[] InvalidNameChars = Path.GetInvalidFileNameChars();

        static void Name(string name)
        {
            Require(!String.IsNullOrEmpty(name) && name.Length <= 255 &&
                name.IndexOfAny(InvalidNameChars) < 0 &&
                !name.EndsWith(".", StringComparison.Ordinal) && !name.EndsWith(" ", StringComparison.Ordinal) &&
                !Regex.IsMatch(name, @"\A(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3]) *(?:\.|\z)",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
            // NtCreateFile and the UTF-16 rename buffer must represent exactly the same name.
            for (int i = 0; i < name.Length; ++i)
            {
                if (!Char.IsSurrogate(name[i])) continue;
                Require(Char.IsSurrogatePair(name, i));
                ++i;
            }
        }

        static byte[] Descriptor(bool directory)
        {
            string ace = directory ? "OICI" : "";
            var descriptor = new RawSecurityDescriptor("O:" + User.Value + "D:P(A;" + ace + ";FA;;;" + User.Value + ")");
            byte[] data = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(data, 0);
            return data;
        }

        static void Private(SafeFileHandle handle)
        {
            IntPtr owner, group, dacl, sacl, descriptor;
            Require(GetSecurityInfo(handle, 1, 5, out owner, out group, out dacl, out sacl, out descriptor) == 0);
            try
            {
                Require(dacl != IntPtr.Zero);
                byte[] data = new byte[GetSecurityDescriptorLength(descriptor)];
                Marshal.Copy(descriptor, data, 0, data.Length);
                var security = new RawSecurityDescriptor(data, 0);
                Require(User.Equals(security.Owner));
                bool authorized = false;
                foreach (GenericAce ace in security.DiscretionaryAcl)
                {
                    if (ace.AceType == AceType.AccessDenied) continue;
                    Require(ace.AceType == AceType.AccessAllowed);
                    var allow = (CommonAce)ace;
                    var sid = allow.SecurityIdentifier;
                    Require(User.Equals(sid) || sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                        sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid));
                    if (User.Equals(sid) && (ace.AceFlags & AceFlags.InheritOnly) == 0) authorized = true;
                }
                Require(authorized);
            }
            finally { LocalFree(descriptor); }
        }

        // Each component is relative to an already pinned parent; no path re-resolution on creation.
        static SafeFileHandle Child(SafeFileHandle parent, string name, uint access, FileShare share, uint disposition, uint kind)
        {
            Name(name);
            var text = new UnicodeString { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)(name.Length * 2 + 2) };
            var attributes = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)),
                Root = parent.DangerousGetHandle(), Flags = 0x1040 }; // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
            try
            {
                text.Buffer = Marshal.StringToHGlobalUni(name);
                attributes.Name = Marshal.AllocHGlobal(Marshal.SizeOf(text));
                Marshal.StructureToPtr(text, attributes.Name, false);
                if (disposition != Open)
                {
                    byte[] acl = Descriptor(kind == DirectoryOnly);
                    attributes.Security = Marshal.AllocHGlobal(acl.Length);
                    Marshal.Copy(acl, 0, attributes.Security, acl.Length);
                }
                SafeFileHandle handle;
                IoStatus io;
                int status = NtCreateFile(out handle, access, ref attributes, out io, IntPtr.Zero, 0, share,
                    disposition, kind | 0x200020, IntPtr.Zero, 0); // OPEN_REPARSE_POINT | SYNCHRONOUS_IO_NONALERT
                if (status != 0) throw new IOException("open:" + status.ToString("x8"));
                return handle;
            }
            finally
            {
                GC.KeepAlive(parent);
                Marshal.FreeHGlobal(attributes.Security);
                Marshal.FreeHGlobal(attributes.Name);
                Marshal.FreeHGlobal(text.Buffer);
            }
        }

        static FileInfoByHandle Inspect(SafeFileHandle handle, string path, bool directory)
        {
            FileInfoByHandle info;
            Check(GetFileInformationByHandle(handle, out info));
            Require((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device | FileAttributes.Offline)) == 0 &&
                ((info.Attributes & FileAttributes.Directory) != 0) == directory && (directory || info.Links == 1));
            var actual = new StringBuilder(path.Length + 5);
            uint length = GetFinalPathNameByHandle(handle, actual, actual.Capacity, 0);
            Require(length == path.Length + 4 && actual.ToString() == @"\\?\" + path);
            if (directory)
            {
                uint flags;
                Check(GetFileInformationByHandleEx(handle, 23, out flags, 4)); // FileCaseSensitiveInfo
                Require(flags == 0);
            }
            return info;
        }

        SafeFileHandle Pin(string path, bool checkAcl)
        {
            Require(path != null && path.Length >= 3 && path[0] >= 'A' && path[0] <= 'Z' && path[1] == ':' && path[2] == '\\');
            string current = path.Substring(0, 3);
            uint drive = GetDriveType(current);
            Require(drive == 2 || drive == 3);
            var handle = CreateFile(current, ReadDirectory, FileShare.ReadWrite, IntPtr.Zero, 3, 0x2200000, IntPtr.Zero);
            Check(!handle.IsInvalid);
            pins.Push(handle);
            Inspect(handle, current, true);
            var fileSystem = new StringBuilder(32);
            uint serial, size, features;
            Check(GetVolumeInformationByHandleW(handle, null, 0, out serial, out size, out features, fileSystem, fileSystem.Capacity));
            Require(fileSystem.ToString() == "NTFS");
            if (path.Length == 3) Require(!checkAcl);
            else foreach (string component in path.Substring(3).Split('\\'))
            {
                Name(component);
                current = Path.Combine(current, component);
                handle = Child(handle, component, ReadDirectory | (checkAcl && current == path ? ReadControl : 0),
                    FileShare.ReadWrite, Open, DirectoryOnly);
                pins.Push(handle);
                Inspect(handle, current, true);
            }
            if (checkAcl) Private(handle);
            return handle;
        }

        internal void CheckInitialData(string data)
        {
            // A crash before selected was published may leave an empty reservation. Never adopt it.
            foreach (string slot in Directory.EnumerateFileSystemEntries(data))
            {
                Require(Regex.IsMatch(Leaf(slot), @"\A[0-9a-f]{32}\z"));
                Streams(Pin(slot, true), true);
                using (var entries = Directory.EnumerateFileSystemEntries(slot).GetEnumerator())
                    Require(!entries.MoveNext());
            }
        }

        internal void PinDirectory(string absolute)
        {
            Pin(absolute, false);
        }

        internal static string PrivateDirectory(string parent, string name)
        {
            using (var custody = new Custody())
            using (var directory = Child(custody.Pin(parent, false), name, ReadDirectory | ReadControl, FileShare.ReadWrite, OpenIf, DirectoryOnly))
            {
                string path = Path.Combine(parent, name);
                Inspect(directory, path, true);
                Private(directory);
                return path;
            }
        }

        internal static string Reserve(string parent, string name)
        {
            using (var custody = new Custody())
            using (var directory = Child(custody.Pin(parent, true), name, ReadDirectory | ReadControl, FileShare.ReadWrite, Create, DirectoryOnly))
            {
                string path = Path.Combine(parent, name);
                Inspect(directory, path, true);
                Private(directory);
                return path;
            }
        }

        // A directory without streams reports EOF. A regular file must have exactly its unnamed stream.
        static void Streams(SafeFileHandle handle, bool directory)
        {
            var data = new byte[64];
            if (!GetFileInformationByHandleEx(handle, 7, data, data.Length))
            {
                if (directory && Marshal.GetLastWin32Error() == 38) return;
                throw new IOException("streams");
            }
            Require(!directory && BitConverter.ToUInt32(data, 0) == 0 && BitConverter.ToUInt32(data, 4) == 14 &&
                Encoding.Unicode.GetString(data, 24, 14) == "::$DATA");
        }

        internal void PrepareDownload(string path, out uint volume, out ulong number)
        {
            string directory = Parent(path), name = Leaf(path);
            Require(download == null && Leaf(directory) == "downloads" &&
                Regex.IsMatch(name, @"\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.download\z"));
            var parent = Pin(directory, true);
            Streams(parent, true);
            var handle = Child(parent, name, Delete | ReadAttributes | ReadControl, FileShare.ReadWrite,
                Create, FileOnly | DeleteOnClose);
            pins.Push(handle);
            var info = Inspect(handle, path, false);
            Private(handle);
            Streams(handle, false);
            Require(info.SizeHigh == 0 && info.SizeLow == 0);
            volume = info.Volume;
            number = ((ulong)info.IdHigh << 32) | info.IdLow;
            download = path;
            downloadInfo = info;
        }

        internal string Fingerprint(string path)
        {
            var file = ReadLocked(Pin(Parent(path), true), path);
            var info = Inspect(file.SafeFileHandle, path, false);
            Private(file.SafeFileHandle);
            Streams(file.SafeFileHandle, false);
            return String.Format("{0:x8}:{1:x8}{2:x8}", info.Volume, info.IdHigh, info.IdLow);
        }

        internal bool Matches(string path, string expected)
        {
            var file = ReadLocked(Pin(Parent(path), true), path);
            Private(file.SafeFileHandle);
            Streams(file.SafeFileHandle, false);
            using (var sha = new SHA256Cng())
                return BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant() == expected;
        }

        internal static byte[] ReadPointer(string path)
        {
            using (var custody = new Custody())
            {
                var parent = custody.Pin(Parent(path), true);
                FileStream input;
                try { input = custody.ReadLocked(parent, path); }
                catch (IOException error)
                {
                    if (error.Message == "open:c0000034") return null; // STATUS_OBJECT_NAME_NOT_FOUND
                    throw;
                }
                Private(input.SafeFileHandle);
                Streams(input.SafeFileHandle, false);
                Require(input.Length > 0 && input.Length <= 65536);
                var bytes = new BinaryReader(input).ReadBytes((int)input.Length);
                Require(bytes.Length == input.Length);
                return bytes;
            }
        }

        long Hold(SafeFileHandle parent, string path)
        {
            var input = ReadLocked(parent, path);
            Private(input.SafeFileHandle);
            Streams(input.SafeFileHandle, false);
            return input.Length;
        }

        internal long Source(string slot)
        {
            var directory = Pin(slot, true);
            Streams(directory, true);
            long total = 0;
            foreach (string file in Directory.EnumerateFileSystemEntries(slot))
            {
                string name = Leaf(file);
                if (name == "checkpoint-objects")
                {
                    var objects = Pin(file, true);
                    Streams(objects, true);
                    foreach (string item in Directory.EnumerateFileSystemEntries(file))
                    {
                        Require(Regex.IsMatch(Leaf(item), @"\A[0-9a-f]{64}\z"));
                        total = checked(total + Hold(objects, item));
                    }
                }
                else if (name == "settings.json" || name == "desktop.sqlite" ||
                    name == "desktop.sqlite-shm" || name == "desktop.sqlite-wal")
                    total = checked(total + Hold(directory, file));
            }
            return total;
        }

        static string Parent(string path)
        {
            int index = path.LastIndexOf('\\');
            Require(index >= 2);
            return path.Substring(0, index == 2 ? 3 : index);
        }

        static string Leaf(string path)
        {
            return path.Substring(path.LastIndexOf('\\') + 1);
        }

        FileStream ReadLauncher(string path)
        {
            bool prepared = path == download;
            return ReadLocked(Pin(Parent(path), prepared), path, prepared);
        }

        FileStream ReadLocked(SafeFileHandle parent, string path, bool prepared = false)
        {
            // Only our own delete-on-close pin needs delete sharing; it still denies other deleters.
            var share = prepared ? FileShare.Read | FileShare.Delete : FileShare.Read;
            var handle = Child(parent, Leaf(path), ReadFile, share, Open, FileOnly);
            pins.Push(handle);
            var info = Inspect(handle, path, false);
            if (prepared)
            {
                SameFile(downloadInfo, info);
                Private(handle);
                Streams(parent, true);
                Streams(handle, false);
            }
            var stream = new FileStream(handle, FileAccess.Read);
            pins.Push(stream);
            return stream;
        }

        static void CheckPe(BinaryReader reader, long end)
        {
            Stream file = reader.BaseStream;
            file.Position = 0;
            Require(reader.ReadUInt16() == 0x5a4d);
            file.Position = 60;
            int offset = reader.ReadInt32();
            Require(offset >= 64 && offset <= end - 264);
            file.Position = offset;
            Require(reader.ReadUInt32() == 0x4550 && reader.ReadUInt16() == 0x8664);
            int sections = reader.ReadUInt16();
            file.Position = offset + 20;
            int optional = reader.ReadUInt16();
            Require(sections > 0 && sections <= 96 && optional == 240 &&
                (reader.ReadUInt16() & 0x2002) == 2 && reader.ReadUInt16() == 0x20b);
            int table = offset + 24 + optional;
            Require(table + sections * 40 <= end);
            for (int i = 0; i < sections; ++i)
            {
                file.Position = table + i * 40 + 16;
                long size = reader.ReadUInt32();
                long start = reader.ReadUInt32();
                Require(size == 0 || (start >= table + sections * 40 && start + size <= end));
            }
        }

        static void Identity(string scope, string target, string version)
        {
            Require(scope == "OMPDesktop" || Regex.IsMatch(scope, @"\AOMPDesktop-Test-[0-9a-f]{32}\z"));
            Require(target == "Installed" || target == "Portable");
            const string number = "(0|[1-9][0-9]{0,15})";
            var parts = Regex.Match(version, @"\A" + number + @"\." + number + @"\." + number + @"(?:-beta\." + number + @")?\z");
            Require(parts.Success);
            for (int i = 1; i < parts.Groups.Count; ++i)
                if (parts.Groups[i].Success) Require(Int64.Parse(parts.Groups[i].Value) <= 9007199254740991L);
        }

        static string Verify(FileStream file, string path, byte[] modulus, string scope, string target, string version,
            string expectedSha256, string inventorySha256)
        {
            Identity(scope, target, version);
            Require(modulus != null && modulus.Length == 384 && modulus[0] >= 128);
            Require((expectedSha256 == null) == (inventorySha256 == null));
            long length = file.Length;
            Require(length > 388 && length <= 1L << 30);
            var reader = new BinaryReader(file, Encoding.ASCII, true);
            file.Position = length - 388;
            uint metadataLength = reader.ReadUInt32();
            string prefix = "\nOMP-LAUNCHER-1 " + scope + " " + target + " " + version + " ";
            Require(metadataLength == prefix.Length + 65);
            long imageEnd = length - 388 - metadataLength;
            CheckPe(reader, imageEnd);
            file.Position = imageEnd;
            string metadata = Encoding.ASCII.GetString(reader.ReadBytes((int)metadataLength));
            Require(metadata.Length == metadataLength && metadata.StartsWith(prefix, StringComparison.Ordinal) &&
                metadata[metadata.Length - 1] == '\n');
            string inventory = metadata.Substring(prefix.Length, 64);
            Require(Regex.IsMatch(inventory, @"\A[0-9a-f]{64}\z") && (inventorySha256 == null || inventory == inventorySha256));

            using (var signed = new SHA256Cng())
            using (var full = new SHA256Cng())
            using (var rsa = new RSACng())
            {
                file.Position = 0;
                byte[] buffer = new byte[65536];
                long remaining = length - 384;
                while (remaining > 0)
                {
                    int read = file.Read(buffer, 0, (int)Math.Min(remaining, buffer.Length));
                    Require(read > 0);
                    signed.TransformBlock(buffer, 0, read, null, 0);
                    full.TransformBlock(buffer, 0, read, null, 0);
                    remaining -= read;
                }
                byte[] signature = reader.ReadBytes(384);
                Require(signature.Length == 384);
                signed.TransformFinalBlock(buffer, 0, 0);
                full.TransformFinalBlock(signature, 0, signature.Length);
                rsa.ImportParameters(new RSAParameters { Modulus = modulus, Exponent = new byte[] { 1, 0, 1 } });
                Require(rsa.VerifyHash(signed.Hash, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss));
                string digest = BitConverter.ToString(full.Hash).Replace("-", "").ToLowerInvariant();
                Require(expectedSha256 == null || digest == expectedSha256);
                Inspect(file.SafeFileHandle, path, false);
                return digest;
            }
        }

        internal string LockLauncher(string path, byte[] modulus, string scope, string target, string version,
            string expectedSha256, string inventorySha256)
        {
            var file = ReadLauncher(path);
            return Verify(file, path, modulus, scope, target, version, expectedSha256, inventorySha256);
        }

        static void Rename(SafeFileHandle handle, SafeFileHandle directory, string name, bool replace)
        {
            Name(name);
            // FILE_RENAME_INFORMATION_EX, x64. Relative to the same directory, never a path move.
            var data = new byte[24 + name.Length * 2];
            data[0] = replace ? (byte)3 : (byte)0; // REPLACE_IF_EXISTS | POSIX_SEMANTICS
            BitConverter.GetBytes(directory.DangerousGetHandle().ToInt64()).CopyTo(data, 8);
            BitConverter.GetBytes(name.Length * 2).CopyTo(data, 16);
            Encoding.Unicode.GetBytes(name, 0, name.Length, data, 20);
            IoStatus io;
            int status = NtSetInformationFile(handle, out io, data, data.Length, 65);
            GC.KeepAlive(directory);
            if (status != 0) throw new IOException("rename:" + status.ToString("x8"));
        }

        static void SameFile(FileInfoByHandle first, FileInfoByHandle second)
        {
            Require(first.Volume == second.Volume && first.IdHigh == second.IdHigh && first.IdLow == second.IdLow);
        }

        static void Prepare(SafeFileHandle parent, string directory, string name, bool replace,
            Action<FileStream, string> write, Action<FileStream, FileInfoByHandle> published)
        {
            string temp = Guid.NewGuid().ToString("N") + ".tmp";
            string path = Path.Combine(directory, temp);
            using (var handle = Child(parent, temp, ReadFile | WriteFile | Delete, FileShare.None, Create, FileOnly))
            using (var file = new FileStream(handle, FileAccess.ReadWrite))
            {
                var original = Inspect(handle, path, false);
                Private(handle);
                try
                {
                    write(file, path);
                    SameFile(original, Inspect(handle, path, false));
                    Rename(handle, parent, name, replace);
                }
                catch
                {
                    // Only the still-open, unambiguous temporary object may be discarded.
                    SameFile(original, Inspect(handle, path, false));
                    IoStatus io;
                    NtSetInformationFile(handle, out io, new byte[] { 1 }, 1, 13); // FileDispositionInformation
                    throw;
                }
                if (published != null) published(file, original);
            }
        }

        internal string Publish(string staged, string targetDir, string fileName, byte[] modulus, string scope,
            string target, string version, string expectedSha256, string inventorySha256)
        {
            Require(expectedSha256 != null && inventorySha256 != null &&
                fileName == "OMP-Desktop-" + version + "-" + target + "-x64.exe");
            var source = ReadLauncher(staged);
            Verify(source, staged, modulus, scope, target, version, expectedSha256, inventorySha256);
            var directory = Pin(targetDir, true);
            string result = Path.Combine(targetDir, fileName);
            Prepare(directory, targetDir, fileName, false, (file, path) =>
            {
                source.Position = 0;
                source.CopyTo(file);
                file.Flush(true);
                Verify(file, path, modulus, scope, target, version, expectedSha256, inventorySha256);
            }, (file, original) =>
            {
                // An attributes-only handle prevents ID reuse while switching to read-share-only custody.
                using (var witness = Child(directory, fileName, ReadAttributes, FileShare.ReadWrite | FileShare.Delete, Open, FileOnly))
                {
                    SameFile(original, Inspect(witness, result, false));
                    file.Dispose();
                    var locked = ReadLocked(directory, result);
                    SameFile(original, Inspect(locked.SafeFileHandle, result, false));
                    Private(locked.SafeFileHandle);
                    using (var hash = new SHA256Cng())
                        Require(BitConverter.ToString(hash.ComputeHash(locked)).Replace("-", "").ToLowerInvariant() == expectedSha256);
                }
            });
            return result;
        }

        static void MatchPointer(FileStream file, byte[] expected)
        {
            Require(file.Length == expected.Length);
            file.Position = 0;
            for (int i = 0; i < expected.Length; i++) Require(file.ReadByte() == expected[i]);
        }

        // The caller owns the target startup gate. Request DELETE so an external reader
        // without delete sharing blocks the commit, and keep the old bytes locked until rename.
        internal static void ReplacePointer(string path, byte[] expected, byte[] next)
        {
            Require(next != null && next.Length <= 65536 && (expected == null || expected.Length <= 65536));
            string directory = Parent(path), name = Leaf(path);
            Name(name);
            Require(Path.Combine(directory, name) == path);
            using (var custody = new Custody())
            {
                var parent = custody.Pin(directory, true);
                Prepare(parent, directory, name, expected != null, (file, temp) =>
                {
                    file.Write(next, 0, next.Length);
                    file.Flush(true);
                    MatchPointer(file, next);
                    if (expected == null) return;
                    var prior = Child(parent, name, ReadFile | Delete, FileShare.Read | FileShare.Delete, Open, FileOnly);
                    custody.pins.Push(prior);
                    var original = Inspect(prior, path, false);
                    Private(prior);
                    var reader = new FileStream(prior, FileAccess.Read);
                    custody.pins.Push(reader);
                    MatchPointer(reader, expected);
                    var streams = new byte[64];
                    Check(GetFileInformationByHandleEx(prior, 7, streams, streams.Length)); // FileStreamInfo
                    Require(BitConverter.ToUInt32(streams, 0) == 0); // no alternate streams to discard
                    SameFile(original, Inspect(prior, path, false));
                }, null);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        struct UnicodeString { internal ushort Length, MaximumLength; internal IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)]
        struct ObjectAttributes
        {
            internal int Length;
            internal IntPtr Root, Name;
            internal int Flags;
            internal IntPtr Security, Quality;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct IoStatus { internal IntPtr Status, Information; }
        [StructLayout(LayoutKind.Sequential)]
        struct FileInfoByHandle
        {
            internal FileAttributes Attributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
            internal uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        }

        [DllImport("ntdll.dll")]
        static extern int NtSetInformationFile(SafeFileHandle handle, out IoStatus io, byte[] data, int length, int information);
        [DllImport("ntdll.dll")]
        static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes, out IoStatus io,
            IntPtr allocation, uint flags, FileShare share, uint disposition, uint options, IntPtr ea, uint eaLength);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetDriveType(string root);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, StringBuilder label, int length,
            out uint serial, out uint size, out uint flags, StringBuilder format, int capacity);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder name, int capacity, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfoByHandle info);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, out uint data, int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] byte[] data, int size);
        [DllImport("advapi32.dll")]
        static extern uint GetSecurityInfo(SafeFileHandle handle, int type, int fields, out IntPtr owner, out IntPtr group,
            out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
        [DllImport("advapi32.dll")]
        static extern int GetSecurityDescriptorLength(IntPtr descriptor);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr memory);
    }
}
