using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace OmpDesktop
{
    internal sealed class Image : IDisposable
    {
        internal const int MaxCount = 4096, MaxList = 2 << 20, MaxTotal = 1 << 30;
        internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        static readonly char[] InvalidChars = Path.GetInvalidFileNameChars();

        internal static void Check(bool ok)
        {
            if (!ok) throw new InvalidDataException("Invalid package image");
        }

        internal static string Hex(byte[] hash)
        {
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        }

        internal static string Header(string scope, string target, string version, string channel, int count, long total)
        {
            Check(Regex.IsMatch(scope, @"\AOMPDesktop(?:-Test-[a-f0-9]{32})?\z") &&
                (target == "Portable" || target == "Installed") &&
                Regex.IsMatch(version, @"\A(?:0|[1-9][0-9]{0,15})(?:\.(?:0|[1-9][0-9]{0,15})){2}(?:-beta\.(?:0|[1-9][0-9]{0,15}))?\z") &&
                channel == (version.Contains("-beta.") ? "beta" : "stable"));
            foreach (var part in version.Replace("-beta.", ".").Split('.'))
                Check(long.Parse(part, CultureInfo.InvariantCulture) <= 9007199254740991L);
            return string.Format(CultureInfo.InvariantCulture, "OMP1 {0} {1} {2} {3} win32-x64 {4} {5}\n",
                scope, target, version, channel, count, total);
        }

        internal static void CheckName(string name)
        {
            Check(name.Length <= 255 && name.IsNormalized());
            foreach (string part in name.Split('/'))
            {
                Check(part.Length > 0 && part[part.Length - 1] != '.' && part[part.Length - 1] != ' ' &&
                    part[0] != ' ' && part.IndexOfAny(InvalidChars) < 0 && !part.Contains("~"));
                foreach (char c in part) Check(!char.IsControl(c));
                string stem = part.Split('.')[0].TrimEnd(' ').ToUpperInvariant();
                Check(!Regex.IsMatch(stem, @"\A(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3])\z"));
            }
        }

        internal static void CheckNames(List<string> names)
        {
            Check(names.Contains("OMP Desktop.exe") && names.Contains("resources/app.asar"));
            var seen = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string last = null;
            foreach (var name in names)
            {
                Check(string.CompareOrdinal(last, name) < 0);
                last = name;
                for (int i = name.IndexOf('/'); i >= 0; i = name.IndexOf('/', i + 1))
                {
                    string dir = name.Substring(0, i), previous;
                    if (seen.TryGetValue(dir, out previous)) Check(previous == dir);
                    else seen.Add(dir, dir);
                }
                seen.Add(name, null);
            }
        }

        sealed class Row
        {
            internal string Name, Hash;
            internal int Size;
            internal ZipArchiveEntry Entry;
        }

        readonly List<Row> rows = new List<Row>();
        readonly byte[] buffer = new byte[131072];
        readonly ZipArchive archive;
        readonly string slot;
        internal string InventoryHash { get; private set; }
        internal string ExecutableHash { get { return rows.Find(row => row.Name == "OMP Desktop.exe").Hash; } }
        internal long Total { get; private set; }

        internal Image(Stream zip, byte[] list, byte[] signature, byte[] modulus,
            string scope, string target, string version, string channel)
        {
            Check(list.Length <= MaxList && signature.Length == 384 && modulus.Length == 384 &&
                modulus[0] >= 128 && (modulus[383] & 1) != 0 && zip.CanSeek && zip.Length <= MaxTotal);
            using (var sha = new SHA256Cng())
            using (var rsa = new RSACng())
            {
                byte[] hash = sha.ComputeHash(list);
                rsa.ImportParameters(new RSAParameters { Modulus = modulus, Exponent = new byte[] { 1, 0, 1 } });
                Check(rsa.VerifyHash(hash, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss));
                InventoryHash = Hex(hash);
            }
            var names = new List<string>();
            var text = Utf8.GetString(list);
            int start = text.IndexOf('\n') + 1;
            Check(start > 0 && text[text.Length - 1] == '\n');
            for (int i = start; i < text.Length;)
            {
                int end = text.IndexOf('\n', i);
                Check(rows.Count < MaxCount && end - i <= 1100);
                var parts = text.Substring(i, end - i).Split(' ');
                Check(parts.Length == 3 && Regex.IsMatch(parts[0], @"\A[a-f0-9]{64}\z"));
                int size = int.Parse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture);
                Check(size.ToString(CultureInfo.InvariantCulture) == parts[1] && size <= MaxTotal - Total);
                Total += size;
                byte[] bytes = Convert.FromBase64String(parts[2]);
                Check(Convert.ToBase64String(bytes) == parts[2]);
                string name = Utf8.GetString(bytes);
                CheckName(name);
                names.Add(name);
                rows.Add(new Row { Name = name, Hash = parts[0], Size = size });
                i = end + 1;
            }
            Check(text.Substring(0, start) == Header(scope, target, version, channel, rows.Count, Total));
            CheckNames(names);
            CheckHeaders(zip);
            slot = version + "-" + InventoryHash;
            using (var user = WindowsIdentity.GetCurrent()) owner = user.User;
            initialAcl = Descriptor("FA");
            sealedAcl = Descriptor("0x" + SealedAccess.ToString("x", CultureInfo.InvariantCulture));
            archive = new ZipArchive(zip, ZipArchiveMode.Read, true, Utf8);
            try
            {
                Check(archive.Entries.Count == rows.Count);
                for (int i = 0; i < rows.Count; i++)
                {
                    var row = rows[i];
                    row.Entry = archive.Entries[i];
                    Check(row.Entry.FullName == row.Name && row.Entry.Length == row.Size);
                }
            }
            catch { archive.Dispose(); throw; }
        }

        // 빌더가 만드는 단일 디스크 ZIP만 허용한다. ZipArchive는 로컬 이름, 속성,
        // 여분 필드, 중첩된 항목을 검사하지 않으므로 양쪽 헤더를 함께 대조한다.
        void CheckHeaders(Stream zip)
        {
            using (var reader = new BinaryReader(zip, Utf8, true))
            {
                long end = zip.Length - 22;
                Check(end > 0);
                zip.Position = end;
                Check(reader.ReadUInt32() == 0x06054b50 && reader.ReadUInt32() == 0 &&
                    reader.ReadUInt16() == rows.Count && reader.ReadUInt16() == rows.Count);
                long length = reader.ReadUInt32(), central = reader.ReadUInt32(), local = 0;
                Check(central + length == end && reader.ReadUInt16() == 0);
                zip.Position = central;
                foreach (var row in rows)
                {
                    Check(reader.ReadUInt32() == 0x02014b50 && reader.ReadUInt16() == 20);
                    Check(reader.ReadUInt16() == 20 && reader.ReadUInt16() == 0x800);
                    int method = row.Size == 0 ? 0 : 8;
                    Check(reader.ReadUInt16() == method);
                    uint timestamp = reader.ReadUInt32(), crc = reader.ReadUInt32(), compressed = reader.ReadUInt32();
                    int size = Utf8.GetByteCount(row.Name);
                    Check(reader.ReadUInt32() == row.Size && reader.ReadUInt16() == size &&
                        reader.ReadUInt32() == 0 && reader.ReadUInt32() == 0 && reader.ReadUInt32() == 0 &&
                        reader.ReadUInt32() == local && Utf8.GetString(reader.ReadBytes(size)) == row.Name);
                    long next = zip.Position;
                    zip.Position = local;
                    Check(reader.ReadUInt32() == 0x04034b50 && reader.ReadUInt16() == 20 &&
                        reader.ReadUInt16() == 0x800 && reader.ReadUInt16() == method &&
                        reader.ReadUInt32() == timestamp && reader.ReadUInt32() == crc &&
                        reader.ReadUInt32() == compressed && reader.ReadUInt32() == row.Size &&
                        reader.ReadUInt16() == size && reader.ReadUInt16() == 0 &&
                        Utf8.GetString(reader.ReadBytes(size)) == row.Name);
                    local = zip.Position + compressed;
                    Check(local <= central);
                    zip.Position = next;
                }
                Check(local == central && zip.Position == end);
                zip.Position = 0;
            }
        }

        void Transfer(Row row, Stream source, FileStream destination, SHA256Cng sha)
        {
            int remaining = row.Size;
            while (remaining > 0)
            {
                int n = source.Read(buffer, 0, Math.Min(remaining, buffer.Length));
                Check(n > 0);
                if (destination == null) sha.TransformBlock(buffer, 0, n, null, 0);
                else destination.Write(buffer, 0, n);
                remaining -= n;
            }
            Check(source.ReadByte() == -1);
            if (destination != null) destination.Flush(true);
            else
            {
                sha.TransformFinalBlock(buffer, 0, 0);
                Check(Hex(sha.Hash) == row.Hash);
                sha.Initialize();
            }
        }

        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        struct FileInfo
        {
            internal FileAttributes Attributes;
            internal long Created, Accessed, Modified;
            internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct UnicodeString
        {
            internal ushort Length, Capacity;
            internal IntPtr Text;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ObjectAttributes
        {
            internal int Size;
            internal IntPtr Root, Name;
            internal uint Flags;
            internal IntPtr Security, Qos;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IoStatus { internal IntPtr Status, Information; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern SafeFileHandle CreateFile(string name, uint access, FileShare share,
            IntPtr security, FileMode mode, uint flags, IntPtr template);
        [DllImport("ntdll.dll")]
        static extern int NtCreateFile(out SafeFileHandle file, uint access, ref ObjectAttributes attributes,
            out IoStatus status, IntPtr allocation, uint attrs, FileShare share, uint disposition,
            uint options, IntPtr ea, uint eaSize);
        [DllImport("kernel32.dll")]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, int length, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, byte[] data, int size);
        [DllImport("advapi32.dll")]
        static extern bool SetKernelObjectSecurity(SafeFileHandle file, uint flags, byte[] security);
        [DllImport("advapi32.dll")]
        static extern bool GetKernelObjectSecurity(SafeFileHandle file, uint flags, byte[] security, int size, out int needed);

        const uint Read = 0x80000000, Write = 0x40000000, ChangeAcl = 0x40000;
        const int SealedAccess = 0x1300a9, PrivateAccess = 0x1f01ff;
        readonly SecurityIdentifier owner;
        readonly byte[] initialAcl, sealedAcl;

        byte[] Descriptor(string rights)
        {
            var sd = new RawSecurityDescriptor("O:" + owner + "D:P(A;;" + rights + ";;;" + owner + ")");
            var bytes = new byte[sd.BinaryLength];
            sd.GetBinaryForm(bytes, 0);
            return bytes;
        }

        int AccessMask(SafeFileHandle handle, AceFlags flags = AceFlags.None)
        {
            int needed;
            byte[] bytes = new byte[512];
            Check(GetKernelObjectSecurity(handle, 5, bytes, bytes.Length, out needed));
            var sd = new RawSecurityDescriptor(bytes, 0);
            Check(sd.Owner == owner && (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0 &&
                sd.DiscretionaryAcl != null && sd.DiscretionaryAcl.Count == 1);
            var ace = sd.DiscretionaryAcl[0] as CommonAce;
            Check(ace != null && ace.AceType == AceType.AccessAllowed && ace.AceFlags == flags &&
                ace.SecurityIdentifier == owner);
            return ace.AccessMask;
        }

        static FileInfo Inspect(SafeFileHandle handle, string path, bool directory, bool ancestor)
        {
            FileInfo info;
            Check(GetFileInformationByHandle(handle, out info));
            var actual = new StringBuilder(512);
            Check(GetFinalPathNameByHandle(handle, actual, actual.Capacity, 0) == path.Length + 4 &&
                actual.ToString() == @"\\?\" + path);
            Check((info.Attributes & FileAttributes.ReparsePoint) == 0 &&
                ((info.Attributes & FileAttributes.Directory) != 0) == directory);
            if (directory)
            {
                byte[] flags = new byte[4];
                Check(GetFileInformationByHandleEx(handle, 23, flags, flags.Length) && BitConverter.ToUInt32(flags, 0) == 0);
            }
            if (!ancestor)
            {
                Check((info.Attributes & ~(FileAttributes.Normal | FileAttributes.Archive |
                    FileAttributes.Directory | FileAttributes.NotContentIndexed)) == 0);
                byte[] streams = new byte[64];
                bool found = GetFileInformationByHandleEx(handle, 7, streams, streams.Length);
                if (directory) Check(!found && Marshal.GetLastWin32Error() == 38);
                else Check(found && info.Links == 1 && BitConverter.ToInt32(streams, 0) == 0 &&
                    BitConverter.ToInt32(streams, 4) == 14 && Encoding.Unicode.GetString(streams, 24, 14) == "::$DATA");
            }
            return info;
        }

        static bool Same(FileInfo first, FileInfo second)
        {
            return first.Volume == second.Volume && first.IndexHigh == second.IndexHigh && first.IndexLow == second.IndexLow;
        }

        internal static SafeFileHandle OpenExisting(string path, bool directory, bool ancestor)
        {
            var handle = CreateFile(path, ancestor ? 0x80 : Read,
                directory ? FileShare.ReadWrite : FileShare.Read, IntPtr.Zero, FileMode.Open,
                0x02200000, IntPtr.Zero); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
            try
            {
                Inspect(handle, path, directory, ancestor);
                return handle;
            }
            catch { handle.Dispose(); throw; }
        }

        internal static void PinAncestors(string path, List<SafeFileHandle> pins)
        {
            Check(Regex.IsMatch(path, @"\A[A-Z]:\\.") && Path.GetFullPath(path) == path);
            var drive = new DriveInfo(path.Substring(0, 3));
            Check(drive.DriveType == DriveType.Fixed && drive.DriveFormat == "NTFS");
            string current = path.Substring(0, 3);
            pins.Add(OpenExisting(current, true, true));
            foreach (var name in path.Substring(3).Split('\\'))
            {
                CheckName(name);
                current = Path.Combine(current, name);
                pins.Add(OpenExisting(current, true, true));
            }
        }

        // 고정된 부모에서 한 성분만 열고 생성 시 FILE_CREATE로 기존 객체를 거부한다.
        enum Mode { ReadOnly, Create, Resume }

        SafeFileHandle OpenChild(SafeFileHandle parent, string name, bool directory, Mode mode, bool optional = false)
        {
            bool create = mode == Mode.Create;
            var text = GCHandle.Alloc(name, GCHandleType.Pinned);
            ushort length = checked((ushort)(name.Length * 2));
            var unicode = GCHandle.Alloc(new UnicodeString {
                Length = length, Capacity = length, Text = text.AddrOfPinnedObject()
            }, GCHandleType.Pinned);
            var security = GCHandle.Alloc(initialAcl, GCHandleType.Pinned);
            try
            {
                var attr = new ObjectAttributes {
                    Size = Marshal.SizeOf(typeof(ObjectAttributes)), Root = parent.DangerousGetHandle(),
                    Name = unicode.AddrOfPinnedObject(), Flags = 0x1040, // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
                    Security = create ? security.AddrOfPinnedObject() : IntPtr.Zero
                };
                uint access = Read | 0x100000;
                if (mode != Mode.ReadOnly) access |= ChangeAcl | (directory ? 0 : Write);
                SafeFileHandle handle;
                IoStatus status;
                int result = NtCreateFile(out handle, access, ref attr, out status, IntPtr.Zero, 0,
                    mode != Mode.ReadOnly && !directory ? FileShare.None : FileShare.Read,
                    create ? 2u : 1u, 0x200020u | (directory ? 1u : 64u), IntPtr.Zero, 0);
                if (optional && result == unchecked((int)0xc0000034)) return null; // STATUS_OBJECT_NAME_NOT_FOUND
                Check(result == 0 && status.Information.ToInt64() == (create ? 2 : 1));
                return handle;
            }
            finally
            {
                GC.KeepAlive(parent);
                security.Free();
                unicode.Free();
                text.Free();
            }
        }

        sealed class Pin : IDisposable
        {
            internal string Path;
            internal Pin Parent;
            internal SafeFileHandle Handle;
            internal FileStream Stream;
            internal FileInfo Identity;
            internal Row File;

            public void Dispose()
            {
                if (Stream != null) Stream.Dispose();
                if (Handle != null) Handle.Dispose();
            }
        }

        readonly List<SafeFileHandle> ancestors = new List<SafeFileHandle>();
        readonly List<Pin> entries = new List<Pin>();
        readonly Pin journal = new Pin();
        bool disposed;

        void Plan(Pin parent)
        {
            string root = Path.Combine(parent.Path, slot);
            journal.Path = root + ".journal";
            journal.Parent = parent;
            Check(journal.Path.Length < 260);
            var dirs = new Dictionary<string, Pin>(StringComparer.Ordinal);
            var top = new Pin { Path = root, Parent = parent };
            entries.Add(top);
            dirs.Add("", top);
            foreach (var row in rows)
            {
                var dir = top;
                for (int i = row.Name.IndexOf('/'); i >= 0; i = row.Name.IndexOf('/', i + 1))
                {
                    string prefix = row.Name.Substring(0, i);
                    Pin child;
                    if (!dirs.TryGetValue(prefix, out child))
                    {
                        child = new Pin { Parent = dir, Path = Path.Combine(root, prefix.Replace('/', '\\')) };
                        Check(child.Path.Length < 248 && dirs.Count < MaxCount);
                        entries.Add(child);
                        dirs.Add(prefix, child);
                    }
                    dir = child;
                }
                string path = Path.Combine(dir.Path, Path.GetFileName(row.Name));
                Check(dir.Path.Length < 248 && path.Length < 260);
                entries.Add(new Pin { Parent = dir, Path = path, File = row });
            }
        }

        void PinEntry(Pin pin, Mode mode)
        {
            var parent = pin.Parent.Handle;
            string name = Path.GetFileName(pin.Path);
            bool directory = pin.File == null;
            if (mode == Mode.Create && !directory)
            {
                using (var handle = OpenChild(parent, name, false, Mode.Create))
                using (var stream = new FileStream(handle, FileAccess.Write))
                {
                    pin.Identity = Inspect(handle, pin.Path, false, false);
                    using (var source = pin.File.Entry.Open()) Transfer(pin.File, source, stream, null);
                    Check(Same(pin.Identity, Inspect(handle, pin.Path, false, false)));
                    Check(SetKernelObjectSecurity(handle, 4, sealedAcl));
                }
            }
            pin.Handle = OpenChild(parent, name, directory, directory ? mode : Mode.ReadOnly);
            var actual = Inspect(pin.Handle, pin.Path, directory, false);
            if (mode == Mode.Create && !directory) Check(Same(pin.Identity, actual));
            pin.Identity = actual;
        }

        void CheckContent(Pin pin, SHA256Cng sha)
        {
            if (pin.File == null) return;
            Check(pin.Identity.SizeHigh == 0 && pin.Identity.SizeLow == pin.File.Size &&
                AccessMask(pin.Handle) == SealedAccess);
            pin.Stream = new FileStream(pin.Handle, FileAccess.Read, 1);
            Transfer(pin.File, pin.Stream, null, sha);
        }

        // 일지에 남은 접두사만 있어도 그 범위 밖의 파일·디렉터리는 하나도 허용하지 않는다.
        void VerifySet(int count, bool published)
        {
            var expected = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < count; i++)
            {
                var pin = entries[i];
                bool directory = pin.File == null;
                Check(Same(pin.Identity, Inspect(pin.Handle, pin.Path, directory, false)));
                int mask = AccessMask(pin.Handle);
                if (!directory || published) Check(mask == SealedAccess);
                else Check(mask == PrivateAccess || (count == entries.Count && mask == SealedAccess));
                if (i != 0) Check(expected.Add(pin.Path));
            }
            for (int i = 0; i < count; i++)
                if (entries[i].File == null)
                    foreach (var path in Directory.EnumerateFileSystemEntries(entries[i].Path))
                        Check(expected.Remove(path));
            Check(expected.Count == 0);
        }

        static string Id(FileInfo info)
        {
            return info.Volume.ToString("x8") + info.IndexHigh.ToString("x8") + info.IndexLow.ToString("x8");
        }

        string Record(Pin pin)
        {
            string path = pin.Path.Substring(journal.Parent.Path.Length + 1).Replace('\\', '/');
            return (pin.File == null ? "D " : "F ") + Id(pin.Identity) + " " +
                Convert.ToBase64String(Utf8.GetBytes(path)) + "\n";
        }

        static void Consume(string actual, ref int offset, string expected)
        {
            Check(actual.Length - offset >= expected.Length &&
                string.CompareOrdinal(actual, offset, expected, 0, expected.Length) == 0);
            offset += expected.Length;
        }

        static string Contents(FileStream stream)
        {
            Check(stream.Length <= 8 << 20);
            byte[] bytes = new byte[(int)stream.Length];
            for (int i = 0; i < bytes.Length;)
            {
                int n = stream.Read(bytes, i, bytes.Length - i);
                Check(n > 0);
                i += n;
            }
            return Utf8.GetString(bytes);
        }

        void Append(string record)
        {
            byte[] bytes = Utf8.GetBytes(record);
            journal.Stream.Write(bytes, 0, bytes.Length);
            journal.Stream.Flush(true);
        }

        void OpenJournal(Mode mode)
        {
            var old = journal.Identity;
            journal.Handle = OpenChild(journal.Parent.Handle, Path.GetFileName(journal.Path), false, mode);
            journal.Identity = Inspect(journal.Handle, journal.Path, false, false);
            if (mode != Mode.Create) Check(Same(old, journal.Identity));
            Check(AccessMask(journal.Handle) == (mode == Mode.ReadOnly ? SealedAccess : PrivateAccess));
            journal.Stream = new FileStream(journal.Handle, mode == Mode.ReadOnly ? FileAccess.Read : FileAccess.ReadWrite);
        }

        internal string Extract(string parent)
        {
            Check(!disposed && ancestors.Count == 0);
            PinAncestors(parent, ancestors);
            var runtime = OpenExisting(parent, true, false);
            ancestors.Add(runtime);
            Check(AccessMask(runtime, AceFlags.ContainerInherit | AceFlags.ObjectInherit) == PrivateAccess);
            Plan(new Pin { Path = parent, Handle = runtime, Identity = Inspect(runtime, parent, true, false) });
            using (var sha = new SHA256Cng()) return VerifyCache(parent, runtime, sha);
        }

        string VerifyCache(string parent, SafeFileHandle runtime, SHA256Cng sha)
        {
            bool published = false, fresh;
            using (var existing = OpenChild(runtime, slot + ".journal", false, Mode.ReadOnly, true))
            {
                fresh = existing == null;
                if (fresh)
                {
                    using (var root = OpenChild(runtime, slot, true, Mode.ReadOnly, true)) Check(root == null);
                }
                else
                {
                    journal.Identity = Inspect(existing, journal.Path, false, false);
                    int mask = AccessMask(existing);
                    Check(mask == PrivateAccess || mask == SealedAccess);
                    published = mask == SealedAccess;
                }
            }
            OpenJournal(fresh ? Mode.Create : published ? Mode.ReadOnly : Mode.Resume);
            string header = "OMP-CACHE1 " + slot + " " + Id(journal.Parent.Identity) + " " + Id(journal.Identity) + "\n";
            const string ready = "READY\n";
            string text = Contents(journal.Stream);
            int offset = 0, count = 0;
            bool complete = text.EndsWith(ready, StringComparison.Ordinal);
            if (fresh) Append(header);
            else
            {
                Consume(text, ref offset, header);
                while (offset < text.Length - (complete ? ready.Length : 0))
                {
                    Check(count < entries.Count);
                    var pin = entries[count++];
                    PinEntry(pin, published ? Mode.ReadOnly : Mode.Resume);
                    Consume(text, ref offset, Record(pin));
                    CheckContent(pin, sha);
                }
                if (complete) Consume(text, ref offset, ready);
                Check(offset == text.Length && (!complete || count == entries.Count) && (!published || complete));
                if (count == 0)
                    using (var root = OpenChild(runtime, slot, true, Mode.ReadOnly, true)) Check(root == null);
                VerifySet(count, published || complete);
            }
            if (!published)
            {
                // 완전한 접두사와 잠긴 원문을 확인한 뒤에만 미작성 항목을 배타 생성한다.
                for (; count < entries.Count; count++)
                {
                    var pin = entries[count];
                    PinEntry(pin, Mode.Create);
                    CheckContent(pin, sha);
                    Append(Record(pin));
                }
                if (!complete)
                {
                    VerifySet(count, false);
                    foreach (var pin in entries)
                        if (pin.File == null) Check(SetKernelObjectSecurity(pin.Handle, 4, sealedAcl));
                    VerifySet(count, true);
                    Append(ready);
                }
                Check(SetKernelObjectSecurity(journal.Handle, 4, sealedAcl));
                journal.Dispose();
                OpenJournal(Mode.ReadOnly);
                text = Contents(journal.Stream);
                offset = 0;
                Consume(text, ref offset, header);
                foreach (var pin in entries) Consume(text, ref offset, Record(pin));
                Consume(text, ref offset, ready);
                Check(offset == text.Length);
            }
            Check(Same(journal.Parent.Identity, Inspect(runtime, parent, true, false)) &&
                AccessMask(runtime, AceFlags.ContainerInherit | AceFlags.ObjectInherit) == PrivateAccess);
            return entries[0].Path;
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            for (int i = entries.Count - 1; i >= 0; i--) entries[i].Dispose();
            journal.Dispose();
            for (int i = ancestors.Count - 1; i >= 0; i--) ancestors[i].Dispose();
            archive.Dispose();
        }
    }
}
