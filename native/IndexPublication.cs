#if INDEX_PROBE
using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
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
        bool freshen = request[0] == "O1F";
        bool timed = freshen || request[0] == "I1F";
        bool hold = request[0] == "I1O" || timed;
        Require(request.Length == (timed ? 24 : hold ? 22 : 14), "invalid");
        long objectTime = 0;
        if (timed)
            Require(request[22] == "REUSED" && long.TryParse(request[23], NumberStyles.None,
                CultureInfo.InvariantCulture, out objectTime) && objectTime > 0 &&
                objectTime.ToString(CultureInfo.InvariantCulture) == request[23], "invalid");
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
        int size = 0;
        if (hold)
        {
            Require(Identity(request[14]) && Identity(request[15]) && Identity(request[18]) &&
                Regex.IsMatch(request[19], hash) && Identity(request[20]) && Regex.IsMatch(request[21], hash), "invalid");
            size = BlobRequest(root, request[16], request[17]);
        }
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
            if (freshen)
            {
                using (var fan = new Location(root, request[16].Substring(2), rootId, rootId, null, chain))
                    git.CheckFreshen(request, modified, verify, gate => fan.FreshenLoose(request, size, objectTime, gate));
            }
            else if (!hold) git.ReplaceIndex(request, modified, count, verify, null);
            else
                using (var fan = new Location(root, request[16].Substring(2), rootId, rootId, null, chain))
                    fan.HoldLoose(request, size, objectTime, guard => git.ReplaceIndex(request, modified, count, verify, guard));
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

        // The test driver binds its separately reviewed expiration policy to these exact bytes.
        void CheckCleanupPolicy(FileStream config, string[] request)
        {
            Absent("gc.pid");
            Absent("config.lock");
            Require(config.Length <= 1048576, "unsupported");
            Verify(config, "config", request[20], request[21]);
        }

        // An O1F receipt alone never publishes the index or acquires index.lock.
        public void CheckFreshen(string[] request, long modified, Action verifyWork, Action<Action> freshen)
        {
            Require(Descend(".git", ReadDirectory) == request[4], "conflict");
            using (var old = Pin(Leaf))
            using (var config = Pin("config"))
            {
                Require(old.Length >= 32 && old.Length < 16777216, "unsupported");
                Action guard = () => {
                    IdleRepository();
                    Absent("index.lock");
                    Verify(old, Leaf, request[9], request[10]);
                    CheckTime(old, modified);
                    CheckCleanupPolicy(config, request);
                    verifyWork();
                };
                guard();
                freshen(guard);
            }
        }

        void AddCleanupRaceLink(FileStream file)
        {
            // x64 FILE_LINK_INFORMATION, ReplaceIfExists = FALSE. Use the pinned directory.
            const string peer = "index.lock.peer";
            int length = peer.Length * 2;
            var info = new byte[24 + length];
            BitConverter.GetBytes(Directory.DangerousGetHandle().ToInt64()).CopyTo(info, 8);
            BitConverter.GetBytes(length).CopyTo(info, 16);
            Encoding.Unicode.GetBytes(peer, 0, peer.Length, info, 20);
            IoStatus io;
            CheckStatus(NtSetInformationFile(file.SafeFileHandle, out io, info, info.Length, 11));
            GC.KeepAlive(this);
        }

        void CheckIndexObject(string[] request, Action verifyLoose, bool checkPolicy)
        {
            if (verifyLoose == null) return;
            if (checkPolicy)
                using (var config = Pin("config")) CheckCleanupPolicy(config, request);
            verifyLoose();
        }

        public void ReplaceIndex(string[] request, long modified, long count, Action verifyWork, Action verifyLoose)
        {
            const string next = "index.lock";
            bool receipt = request[0] == "I1F";
            // Only a literal, pinned, direct .git directory. M1/P1 still reject every .git path.
            Require(Descend(".git", ReadDirectory) == request[4], "conflict");
            IdleRepository();
            using (var old = Pin(Leaf))
            {
                Require(old.Length >= 32 && old.Length < 16777216, "unsupported");
                Verify(old, Leaf, request[9], request[10]);
                CheckTime(old, modified);
                CheckIndexObject(request, verifyLoose, true);
                Barrier();
                using (var file = new FileStream(Open(next, ReadFile | 0x102, 0, 2, 0x40), FileAccess.ReadWrite, 1))
                {
                    string fault = Environment.GetEnvironmentVariable("INDEX_PROBE_FAULT");
                    if (fault == "created") Environment.Exit(91);
                    string id = CheckFile(file, next);
                    bool promoted = false;
                    try
                    {
                        Barrier();
                        Send("READY " + id);
                        Require(Line(4) == "DATA", "invalid");
                        CheckBoundary();
                        Verify(file, next, id);
                        if (fault == "receiving")
                        {
                            Receive(file, count / 2);
                            Environment.Exit(91);
                        }
                        Receive(file, count);
                        Require(SetFileTime(file.SafeFileHandle, IntPtr.Zero, IntPtr.Zero, ref modified), "io");
                        file.Flush(true);
                        Verify(file, next, id, request[12]);
                        CheckTime(file, modified);
                        Go("PREPARED");
                        CheckIndexObject(request, verifyLoose, receipt);
                        verifyWork();
                        IdleRepository();
                        Verify(file, next, id, request[12]);
                        CheckTime(file, modified);
                        Verify(old, Leaf, request[9], request[10]);
                        CheckTime(old, modified);
                        using (var config = verifyLoose == null ? null : Pin("config"))
                        {
                            if (config != null) CheckCleanupPolicy(config, request);
                            if (verifyLoose != null) verifyLoose();
                            // The old handle excludes delete access. From here the Git lock is the interlock.
                            old.Dispose();
                            Require(TryRename(file, Leaf, true), "conflict");
                            promoted = true;
                        }
                        if (fault == "renamed") Environment.Exit(91);
                    }
                    finally
                    {
                        if (!promoted)
                        {
                            CheckBoundary();
                            if (fault == "link-before-cleanup") AddCleanupRaceLink(file);
                            Verify(file, next, id);
                            // EOF prevents Remove's input barrier. Never reopen or delete by name.
                            Alive();
                            IoStatus io;
                            CheckStatus(NtSetInformationFile(file.SafeFileHandle, out io, new byte[] { 1 }, 1, 13));
                        }
                    }
                    try
                    {
                        if (receipt && fault == "after-index") Go("INDEXED");
                        Require(fault != "post-rename-error", "io");
                        Verify(file, Leaf, id);
                        CheckTime(file, modified);
                        CheckIndexObject(request, verifyLoose, receipt);
                    }
                    catch (Failure) { if (receipt) throw new Failure("unverified"); throw; }
                    catch (IOException) { if (receipt) throw new Failure("unverified"); throw; }
                    catch (UnauthorizedAccessException) { if (receipt) throw new Failure("unverified"); throw; }
                    catch (System.Security.SecurityException) { if (receipt) throw new Failure("unverified"); throw; }
                    file.Dispose();
                    Send("PUBLISHED " + id);
                }
            }
        }
    }
}
#endif
