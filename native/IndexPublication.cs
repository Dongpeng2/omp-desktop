using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    [DllImport("kernel32.dll")]
    static extern bool SetFileTime(SafeFileHandle file, IntPtr creation, IntPtr access, ref long modified);

    static void CheckTime(FileStream file, long expected)
    {
        var info = new uint[13];
        Require(GetFileInformationByHandle(file.SafeFileHandle, info), "io");
        Require((((long)info[6] << 32) | info[5]) == expected, "conflict");
    }

    static void PublishIndex(string[] request)
    {
        Guid intent;
        long modified, count;
        Require(request.Length == 14, "invalid");
        Require(Guid.TryParseExact(request[1], "D", out intent) && request[1] == intent.ToString("D"), "invalid");
        string root = Decode(request[2]), relative = Decode(request[5]);
        string[] chain = request[3].Split(',');
        string rootId = chain[chain.Length - 1];
        bool existing = request[7] != "-";
        Require(chain.All(Identity) && Identity(request[4]) && Identity(request[6]) && Identity(request[9]), "invalid");
        const string hash = "^[a-f0-9]{64}$";
        Require(existing ? Identity(request[7]) && Regex.IsMatch(request[8], hash) : request[8] == "-", "invalid");
        Require(Regex.IsMatch(request[10], hash) && Regex.IsMatch(request[12], hash) && request[10] != request[12], "invalid");
        Require(long.TryParse(request[11], NumberStyles.None, CultureInfo.InvariantCulture, out modified) &&
            modified > 0 && modified.ToString(CultureInfo.InvariantCulture) == request[11], "invalid");
        Require(long.TryParse(request[13], NumberStyles.None, CultureInfo.InvariantCulture, out count) &&
            count >= 32 && count < 16777216 && count.ToString(CultureInfo.InvariantCulture) == request[13], "invalid");
        Require(root.Length + 17 < 32767, "invalid");
        Barrier();
        using (var work = new Location(root, relative, rootId, request[6], null, chain))
        using (var source = existing ? work.Pin(work.Leaf) : null)
        using (var git = new Location(root, "index", rootId, rootId, null, chain))
        {
            if (existing) Require(source.Length <= 1048576, "unsupported");
            Action verify = () => {
                work.CheckBoundary();
                work.Verify(source, work.Leaf, request[7], request[8]);
            };
            verify();
            git.ReplaceIndex(request, modified, count, verify);
        }
    }

    sealed partial class Location
    {
        public FileStream Pin(string name)
        {
            return new FileStream(Open(name, ReadFile & ~0x10000u, 1, 1, 0x40), FileAccess.Read);
        }

        static readonly string[] RepositoryOperations = {
            "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-apply",
            "rebase-merge", "sequencer", "BISECT_START", "BISECT_LOG", "commondir", "reftable"
        };

        void IdleRepository()
        {
            CheckBoundary();
            foreach (var name in RepositoryOperations) Absent(name);
        }

        public void ReplaceIndex(string[] request, long modified, long count, Action verifyWork)
        {
            const string next = "index.lock";
            // Only a literal, pinned, direct .git directory. M1/P1 still reject every .git path.
            Require(Descend(".git", ReadDirectory) == request[4], "conflict");
            IdleRepository();
            using (var old = Pin(Leaf))
            {
                Require(old.Length >= 32 && old.Length < 16777216, "unsupported");
                Verify(old, Leaf, request[9], request[10]);
                CheckTime(old, modified);
                Barrier();
                using (var file = new FileStream(Open(next, ReadFile | 0x102, 0, 2, 0x40), FileAccess.ReadWrite, 1))
                {
                    string id = CheckFile(file, next);
                    Barrier();
                    Send("READY " + id);
                    Require(Line(4) == "DATA", "invalid");
                    CheckBoundary();
                    Verify(file, next, id);
                    Receive(file, count);
                    Require(SetFileTime(file.SafeFileHandle, IntPtr.Zero, IntPtr.Zero, ref modified), "io");
                    file.Flush(true);
                    Verify(file, next, id, request[12]);
                    CheckTime(file, modified);
                    Go("PREPARED");
                    verifyWork();
                    IdleRepository();
                    Verify(file, next, id, request[12]);
                    CheckTime(file, modified);
                    Verify(old, Leaf, request[9], request[10]);
                    CheckTime(old, modified);
                    // The old handle excludes delete access. From here the Git lock is the interlock.
                    old.Dispose();
                    Require(TryRename(file, Leaf, true), "conflict");
                    Verify(file, Leaf, id);
                    CheckTime(file, modified);
                    file.Dispose();
                    Send("PUBLISHED " + id);
                }
            }
        }
    }
}
