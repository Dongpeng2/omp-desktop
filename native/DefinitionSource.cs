using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] byte[] data, int length);

    struct Listed
    {
        public int Scope;
        public string Name;
        public ulong Id;
        public long Size, ChangeTime;
        public uint Attributes, EaSize;
    }

    sealed partial class Location
    {
        public void ListDocuments(List<Listed> files, int scope, ref long total)
        {
            // FILE_ID_BOTH_DIR_INFO: restart, then continue on this same directory handle.
            var page = new byte[65536];
            var unicode = new UnicodeEncoding(false, false, true);
            int kind = 11;
            while (GetFileInformationByHandleEx(Directory, kind, page, page.Length))
            {
                kind = 10;
                for (int at = 0; ; )
                {
                    Require(at <= page.Length - 104, "io");
                    int next = BitConverter.ToInt32(page, at);
                    int length = BitConverter.ToInt32(page, at + 60);
                    Require(length > 0 && length <= 510 && length <= page.Length - at - 104, "io");
                    var item = new Listed {
                        Scope = scope, Name = unicode.GetString(page, at + 104, length),
                        ChangeTime = BitConverter.ToInt64(page, at + 32),
                        Size = BitConverter.ToInt64(page, at + 40),
                        Attributes = BitConverter.ToUInt32(page, at + 56),
                        EaSize = BitConverter.ToUInt32(page, at + 64),
                        Id = BitConverter.ToUInt64(page, at + 96)
                    };
                    if (item.Name == "." || item.Name == "..")
                        Require((item.Attributes & 0x10) != 0, "unsupported");
                    else
                    {
                        Validate(item.Name);
                        Require((item.Attributes & 0x410) == 0 && item.EaSize == 0 &&
                            item.Name.EndsWith(".md", StringComparison.Ordinal), "unsupported");
                        Require(item.Size >= 0 && item.Size <= 1048576 && files.Count < 256, "unsupported");
                        total += item.Size;
                        Require(total <= 4194304, "unsupported");
                        files.Add(item);
                    }
                    if (next == 0) break;
                    Require(next >= 104 + length && next <= page.Length - at, "io");
                    at += next;
                }
            }
            Require(Marshal.GetLastWin32Error() == 18, "io"); // ERROR_NO_MORE_FILES
        }

        public FileStream OpenDocument(string name)
        {
            return new FileStream(Open(name, 0x100089, 1, 1, 0x40), FileAccess.Read);
        }

        public string VerifyDocument(Listed item, FileStream stream)
        {
            var info = new uint[13];
            string id = Check(stream.SafeFileHandle, current + "\\" + item.Name, volume, info);
            Require(item.Id == (((ulong)info[11] << 32) | info[12]) &&
                info[8] == 0 && item.Size == info[9], "conflict");
            return id;
        }
    }

    static List<Listed> Inventory(Location[] roots)
    {
        var files = new List<Listed>();
        long total = 0;
        for (int i = 0; i < roots.Length; i++) roots[i].ListDocuments(files, i, ref total);
        return files.OrderBy(f => f.Scope).ThenBy(f => f.Name, StringComparer.Ordinal).ToList();
    }

    static string Digest(byte[] bytes)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    static string CompareDocuments(Location[] roots)
    {
        var files = Inventory(roots);
        var opened = new List<FileStream>();
        var rows = new StringBuilder();
        try
        {
            foreach (var item in files)
            {
                var root = roots[item.Scope];
                var file = root.OpenDocument(item.Name);
                opened.Add(file);
                string id = root.VerifyDocument(item, file);
                var bytes = new byte[item.Size];
                for (int pos = 0; pos < bytes.Length; )
                {
                    int count = file.Read(bytes, pos, bytes.Length - pos);
                    Require(count > 0, "conflict");
                    pos += count;
                }
                Require(file.ReadByte() == -1, "conflict");
                rows.AppendFormat(CultureInfo.InvariantCulture, "{0}\t{1}\t{2}\t{3}\t{4}\n",
                    item.Scope, item.Name, id, item.Size, Digest(bytes));
            }
            Go("READ");
            var after = Inventory(roots);
            for (int i = 0; i < files.Count; i++)
                roots[files[i].Scope].VerifyDocument(files[i], opened[i]);
            foreach (var root in roots) root.CheckBoundary();
            Require(files.SequenceEqual(after), "conflict");
            return Digest(Encoding.UTF8.GetBytes(rows.ToString()));
        }
        finally { foreach (var file in opened) file.Dispose(); }
    }

    static void ProbeDefinitions(string[] request)
    {
        bool pair = request.Length == 5;
        Require((request.Length == 3 || pair) && Identity(request[2]) &&
            (!pair || Identity(request[4])), "invalid");
        Require(!pair || request[2] != request[4], "conflict");
        Barrier();
        string digest;
        // Location pins the parent directory. D1 never opens the constructor's leaf.
        using (var first = new Location(Decode(request[1]), "unused.md", request[2], request[2], null))
        using (var second = pair ?
            new Location(Decode(request[3]), "unused.md", request[4], request[4], null) : null)
            digest = CompareDocuments(second == null ? new [] { first } : new [] { first, second });
        Barrier();
        Send("OK " + digest);
    }
}
