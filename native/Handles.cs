using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeName { public ushort Length, Maximum; public IntPtr Text; }
    [StructLayout(LayoutKind.Sequential)]
    struct Attributes { public int Size; public IntPtr Parent, Name; public int Flags; public IntPtr Security, Quality; }
    [StructLayout(LayoutKind.Sequential)]
    struct IoStatus { public IntPtr Status, Information; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint QueryDosDevice(string drive, StringBuilder target, int size);
    [DllImport("ntdll.dll")]
    static extern uint NtCreateFile(out SafeFileHandle handle, uint access, ref Attributes attributes, out IoStatus io,
        IntPtr allocation, uint flags, uint share, uint mode, uint options, IntPtr ea, int length);
    [DllImport("ntdll.dll")]
    static extern uint NtSetInformationFile(SafeFileHandle handle, out IoStatus io, byte[] info, int length, int kind);

    static void CheckStatus(uint result)
    {
        switch (result)
        {
            case 0: return;
            case 0xc0000034: // name not found
            case 0xc0000035: // name collision
            case 0xc0000043: // sharing violation
            case 0xc0000056: // delete pending
                throw new Failure("conflict");
            case 0xc0000022: throw new Failure("denied");
            case 0xc00000ba: // directory
            case 0xc0000103: // not a directory
            case 0xc000050b: // reparse point encountered
                throw new Failure("unsupported");
            default: throw new Failure("io");
        }
    }

    static void Remove(FileStream source)
    {
        IoStatus io;
        Barrier();
        CheckStatus(NtSetInformationFile(source.SafeFileHandle, out io, new byte[] { 1 }, 1, 13)); // FileDispositionInformation
    }

    // No string-based operation below the volume root. Keep every ancestor open without DELETE sharing.
    sealed partial class Location : IDisposable
    {
        readonly List<SafeFileHandle> directories = new List<SafeFileHandle>();
        SafeFileHandle Directory { get { return directories[directories.Count - 1]; } }
        string current;
        readonly ulong volume;
        readonly int rootIndex;
        byte[] permissions;
        uint indexing;
        public readonly string Leaf;
        const uint ReadDirectory = 0x1000a1; // synchronize, attributes, traverse, list
        const uint ReadFile = 0x130089; // synchronize, read control, delete, attributes, EA, data

        public Location(string root, string relative, string rootId, string parentId, string cleanPrefix, string[] chainIds = null)
        {
            Require(Regex.IsMatch(root, @"^[A-Z]:\\.") && root.Length + relative.Length < 32767, "invalid");
            string[] chain = root.Substring(3).Split('\\');
            Require(chainIds == null || chainIds.Length == chain.Length, "invalid");
            string[] parts = relative.Split('/');
            Leaf = parts[parts.Length - 1];
            foreach (string part in chain) Validate(part);
            for (int i = 0; i < parts.Length - 1; ++i) Validate(parts[i]);
            if (cleanPrefix == null) Validate(Leaf);
            else Require(Leaf == cleanPrefix + ".stage" || Leaf == cleanPrefix + ".held", "denied");
            current = @"\\?\" + root.Substring(0, 3);
            try
            {
                // Reject mapped drives and SUBST without traversing a remote path. Open the device
                // itself so changing the drive mapping after this lookup cannot redirect the operation.
                var device = new StringBuilder(1024);
                Require(QueryDosDevice(root.Substring(0, 2), device, device.Capacity) != 0 &&
                    Regex.IsMatch(device.ToString(), @"^\\Device\\HarddiskVolume[0-9]+$"), "unsupported");
                directories.Add(Open(device + "\\", ReadDirectory, 3, 1, 1));
                volume = LocalVolume(Directory);
                Check(Directory, current, volume);
                current = current.TrimEnd('\\');
                for (int i = 0; i < chain.Length; ++i)
                {
                    string id = Descend(chain[i], ReadDirectory);
                    Require(chainIds == null || id == chainIds[i], "conflict");
                }
                Require(Check(Directory, current, volume) == rootId, "conflict");
                rootIndex = directories.Count - 1;
                for (int i = 0; i < parts.Length - 1; ++i)
                    Descend(parts[i], chainIds == null ? ReadDirectory : ReadDirectory | 0x20000); // READ_CONTROL
                Require(Check(Directory, current, volume) == parentId, "conflict");
                CheckBoundary();
            }
            catch { Dispose(); throw; }
        }

        static void Validate(string value)
        {
            Require(value.Length > 0 && value.Length <= 255 && !Regex.IsMatch(value, @"[\p{Cc}<>:""|?*\\/]|[. ]$"), "invalid");
            Require(!Regex.IsMatch(value, @"^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)|^\.git$|^\.omp-desktop-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(stage|held)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant), "denied");
        }

        string Descend(string name, uint access)
        {
            directories.Add(Open(name, access, 3, 1, 1));
            current += "\\" + name;
            return Check(Directory, current, volume);
        }

        public void CheckBoundary()
        {
            // Handles pin the chain, not its reparse/case flags or nested repository markers.
            for (int i = 0; i < directories.Count; ++i)
            {
                CheckDirectory(directories[i]);
                if (i > rootIndex)
                    using (var marker = Open(".git", 0x100080, 7, 1, 0, directories[i]))
                        Require(marker == null, "conflict");
            }
        }

        SafeFileHandle Open(string name, uint access, uint share, uint disposition, uint kind, SafeFileHandle directory = null,
            bool waitForPublisher = false)
        {
            var unicode = new UnicodeName {
                Length = (ushort)(2 * name.Length), Maximum = (ushort)(2 * name.Length + 2),
                Text = Marshal.StringToHGlobalUni(name)
            };
            var attributes = new Attributes {
                Size = Marshal.SizeOf(typeof(Attributes)),
                Parent = directories.Count == 0 ? IntPtr.Zero : (directory ?? Directory).DangerousGetHandle(),
                Name = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeName))),
                Flags = 0x1040 // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
            };
            try
            {
                Marshal.StructureToPtr(unicode, attributes.Name, false);
                SafeFileHandle handle;
                IoStatus io;
                for (int attempt = 0; ; ++attempt)
                {
                    Alive();
                    uint result = NtCreateFile(out handle, access, ref attributes, out io, IntPtr.Zero, disposition == 2 ? indexing : 0, share,
                        disposition, 0x200020 | kind, IntPtr.Zero, 0); // open reparse point itself, synchronous
                    if (kind == 0 && result == 0xc0000034) return null;
                    // A winning P1 publisher holds the renamed file exclusively until its final GO.
                    if (waitForPublisher && result == 0xc0000043 && attempt < 100)
                    {
                        Barrier();
                        System.Threading.Thread.Sleep(10);
                        continue;
                    }
                    CheckStatus(result);
                    return handle;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(attributes.Name);
                Marshal.FreeHGlobal(unicode.Text);
                GC.KeepAlive(this);
            }
        }

        public void Absent(string name)
        {
            using (var found = Open(name, 0x100080, 7, 1, 0)) Require(found == null, "conflict");
        }

        public FileStream Existing(string name)
        {
            return new FileStream(Open(name, ReadFile, 0, 1, 0x40), FileAccess.Read);
        }

        public FileStream Create(string name)
        {
            CheckBoundary();
            Barrier();
            return new FileStream(Open(name, ReadFile | 2, 0, 2, 0x40), FileAccess.ReadWrite, 1);
        }

        public string CheckFile(FileStream file, string name)
        {
            var info = new uint[13];
            string id = Check(file.SafeFileHandle, current + "\\" + name, volume, info);
            var acl = Permissions(file);
            uint notIndexed = info[0] & 0x2000;
            if (permissions == null)
            {
                permissions = acl;
                indexing = notIndexed;
            }
            else Require(permissions.SequenceEqual(acl) && indexing == notIndexed, "unsupported");
            return id;
        }

        public void Verify(FileStream file, string name, string expected, string hash = null)
        {
            if (file == null) { Absent(name); return; }
            Require(CheckFile(file, name) == expected, "conflict");
            if (hash != null) VerifyBytes(file, hash);
        }

        public void Rename(FileStream source, string name)
        {
            Require(TryRename(source, name), "conflict");
        }

        bool TryRename(FileStream source, string name, bool replaceIndex = false)
        {
            // x64 FILE_RENAME_INFORMATION. Replacement is exclusive to I1's index promotion.
            int length = name.Length * 2;
            var info = new byte[24 + length];
            if (replaceIndex)
            {
                Require(name == "index" && Leaf == "index", "invalid");
                info[0] = 1;
            }
            BitConverter.GetBytes(Directory.DangerousGetHandle().ToInt64()).CopyTo(info, 8);
            BitConverter.GetBytes(length).CopyTo(info, 16);
            Encoding.Unicode.GetBytes(name, 0, name.Length, info, 20);
            IoStatus io;
            Barrier();
            uint result = NtSetInformationFile(source.SafeFileHandle, out io, info, info.Length, 10);
            GC.KeepAlive(this);
            if (result == 0xc0000035) return false;
            CheckStatus(result);
            return true;
        }

        public void Dispose()
        {
            for (int i = directories.Count - 1; i >= 0; --i) directories[i].Dispose();
        }
    }
}
