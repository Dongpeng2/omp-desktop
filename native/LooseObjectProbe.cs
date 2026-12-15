#if INDEX_PROBE
using System;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

static partial class Mutation
{
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeFileHandle ReOpenFile(SafeFileHandle file, uint access, uint share, uint flags);

    const int MaxBlob = 1048576;

    static void ProbeLooseObject(string[] request)
    {
        Require(request.Length == 9, "invalid");
        Guid token;
        Require(Guid.TryParseExact(request[1], "D", out token) && request[1] == token.ToString("D"), "invalid");
        string root = Decode(request[2]), oid = request[7];
        string[] chain = request[3].Split(',');
        Require(chain.All(Identity) && Identity(request[4]) && Identity(request[5]) && Identity(request[6]), "invalid");
        int count = BlobRequest(root, oid, request[8]);
        Barrier();
        Send("READY");
        string header = "blob " + request[8] + "\0";
        var raw = new byte[header.Length + count];
        int pos = Encoding.ASCII.GetBytes(header, 0, header.Length, raw, 0);
        while (pos < raw.Length)
        {
            int n = Input.Read(raw, pos, raw.Length - pos);
            Require(n > 0, "io");
            pos += n;
        }
        Barrier();
        CheckBlobHash(raw, oid);
        string rootId = chain[chain.Length - 1];
        using (var location = new Location(root, oid.Substring(2), rootId, rootId, null, chain))
            location.WriteLoose(request, raw);
    }

    static int BlobRequest(string root, string oid, string size)
    {
        Require(Regex.IsMatch(oid, "^(?:[0-9a-f]{40}|[0-9a-f]{64})$"), "invalid");
        int count;
        Require(int.TryParse(size, NumberStyles.None, CultureInfo.InvariantCulture, out count) &&
            count <= MaxBlob && count.ToString(CultureInfo.InvariantCulture) == size, "invalid");
        Require(root.Length + 80 < 32767 && Path.GetDirectoryName(root) == Environment.GetEnvironmentVariable("TEMP") &&
            Regex.IsMatch(root, @"\\omp-loose-probe-[A-Za-z0-9]{6}\\root-[A-Za-z0-9]{6}\z"), "invalid");
        return count;
    }

    static void CheckBlobHash(byte[] raw, string oid)
    {
        using (HashAlgorithm hash = oid.Length == 40 ? (HashAlgorithm)SHA1.Create() : SHA256.Create())
            Require(BitConverter.ToString(hash.ComputeHash(raw)).Replace("-", "").ToLowerInvariant() == oid, "conflict");
    }

    static uint Adler32(byte[] bytes)
    {
        uint a = 1, b = 0;
        foreach (byte value in bytes)
        {
            a = (a + value) % 65521;
            b = (b + a) % 65521;
        }
        return (b << 16) | a;
    }

    // DeflateStream reads ahead and treats EOF as success. Reserve the last compressed
    // byte for a separate read and reject a request past it or an unconsumed suffix.
    sealed class DeflateBody : MemoryStream
    {
        public DeflateBody(byte[] data) : base(data, 2, data.Length - 6, false) { }
        public override int Read(byte[] buffer, int start, int count)
        {
            long left = Length - Position;
            Require(left > 0, "conflict");
            return base.Read(buffer, start, (int)Math.Min(count, Math.Max(1, left - 1)));
        }
    }

    static void CheckAdler(byte[] data, uint checksum)
    {
        for (int i = 0; i < 4; ++i) Require(data[data.Length - 1 - i] == (byte)(checksum >> (8 * i)), "conflict");
    }

    static void CompareLoose(FileStream file, byte[] raw, uint? checksum, string digest = null)
    {
        Require(file.Length >= 8 && file.Length <= MaxBlob + 65536, "unsupported");
        file.Position = 0;
        byte[] data;
        using (var reader = new BinaryReader(file, Encoding.ASCII, true)) data = reader.ReadBytes((int)file.Length);
        Require(data.Length == file.Length && data[0] == 0x78 && (data[1] & 32) == 0 &&
            ((data[0] << 8) + data[1]) % 31 == 0, "conflict");
        if (checksum.HasValue) CheckAdler(data, checksum.Value);
        else
            using (var hash = SHA256.Create())
                Require(BitConverter.ToString(hash.ComputeHash(data)).Replace("-", "").ToLowerInvariant() == digest, "conflict");
        using (var body = new DeflateBody(data))
        using (var stream = new DeflateStream(body, CompressionMode.Decompress))
        {
            int pos = 0;
            try
            {
                while (pos < raw.Length)
                {
                    // O1 compares the supplied bytes; I1O reconstructs the bounded blob for hashing.
                    int n = checksum.HasValue ? stream.Read(Buffer, 0, Math.Min(Buffer.Length, raw.Length - pos))
                                              : stream.Read(raw, pos, raw.Length - pos);
                    Require(n > 0, "conflict");
                    if (checksum.HasValue)
                        for (int i = 0; i < n; ++i) Require(Buffer[i] == raw[pos + i], "conflict");
                    pos += n;
                }
                Require(stream.ReadByte() == -1 && body.Position == body.Length, "conflict");
            }
            catch (InvalidDataException) { throw new Failure("conflict"); }
        }
        if (!checksum.HasValue) CheckAdler(data, Adler32(raw));
    }

    sealed partial class Location
    {
        bool LinkLoose(FileStream file, string name)
        {
            // x64 FILE_LINK_INFORMATION: ReplaceIfExists remains FALSE.
            int length = name.Length * 2;
            var info = new byte[24 + length];
            BitConverter.GetBytes(Directory.DangerousGetHandle().ToInt64()).CopyTo(info, 8);
            BitConverter.GetBytes(length).CopyTo(info, 16);
            Encoding.Unicode.GetBytes(name, 0, name.Length, info, 20);
            IoStatus io;
            Barrier();
            uint result = NtSetInformationFile(file.SafeFileHandle, out io, info, info.Length, 11);
            GC.KeepAlive(this);
            if (result == 0xc0000035) return false;
            CheckStatus(result);
            return true;
        }

        // Check() normally rejects nlink != 1. Only between link and disposition
        // may this exact file have two names, both relative to the pinned fan-out.
        void CheckPair(FileStream file, string temp)
        {
            var source = new ulong[3];
            var other = new ulong[3];
            var info = new uint[13];
            Require(GetFileInformationByHandleEx(file.SafeFileHandle, 18, source, 24), "io");
            foreach (string name in new[] { temp, Leaf })
                using (var named = Open(name, 0x100080, 7, 1, 0x40))
                    Require(GetFileInformationByHandleEx(named, 18, other, 24) && source.SequenceEqual(other), "conflict");
            PlainData(file.SafeFileHandle);
            Require(permissions.SequenceEqual(Permissions(file)), "denied");
            Require(GetFileInformationByHandle(file.SafeFileHandle, info) && info[10] == 2 &&
                (info[0] & ~0xa0u) == indexing, "unsupported");
        }

        string CheckExistingLoose(FileStream file, bool recent = false)
        {
            var info = new uint[13];
            string id = Check(file.SafeFileHandle, current + "\\" + Leaf, volume, info, true);
            if (recent)
            {
                // A handle cannot stop a prune already retrying unlink. The isolated job uses a two-week grace.
                long modified = ((long)info[6] << 32) | info[5];
                long now = DateTime.UtcNow.ToFileTimeUtc();
                Require(modified <= now && modified > now - 2 * TimeSpan.TicksPerDay, "unsupported");
            }
            // Compare with O1's temporary file or I1O's validated initial descriptor.
            Require(permissions.SequenceEqual(Permissions(file)) && (info[0] & 0x2000) == indexing, "unsupported");
            return id;
        }

        byte[] EnterFan(string git, string objects, string fan, string oid)
        {
            const uint access = ReadDirectory | 0x20000;
            Require(Descend(".git", access) == git && Descend("objects", access) == objects &&
                Descend(oid.Substring(0, 2), access) == fan, "conflict");
            return DirectoryPermissions(Directory);
        }

        void CheckFan(byte[] policy)
        {
            CheckBoundary();
            for (int i = rootIndex + 1; i < directories.Count; ++i)
                Require(policy.SequenceEqual(DirectoryPermissions(directories[i])), "denied");
        }

        void LoosePolicy(FileStream file, byte[] policy)
        {
            var info = new uint[13];
            Require(GetFileInformationByHandle(Directory, info), "io");
            indexing = info[0] & 0x2000;
            permissions = Permissions(file);
            Require(ObjectAcl(policy).SequenceEqual(InheritedAcl(permissions).Cast<GenericAce>()) &&
                new RawSecurityDescriptor(policy, 0).Group == new RawSecurityDescriptor(permissions, 0).Group, "denied");
        }

        static void LooseBytes(FileStream file, string[] request, int size)
        {
            string header = "blob " + request[17] + "\0";
            byte[] raw = new byte[header.Length + size];
            CompareLoose(file, raw, null, request[19]);
            Require(Encoding.ASCII.GetString(raw, 0, header.Length) == header, "conflict");
            CheckBlobHash(raw, request[16]);
        }

        void FreshName(SafeFileHandle handle)
        {
            // FILE_STANDARD_INFORMATION: even a valid handle can have lost its name.
            var info = new byte[24];
            IoStatus io;
            Require(NtQueryInformationFile(handle, out io, info, info.Length, 5) == 0 &&
                info[20] == 0 && BitConverter.ToUInt32(info, 16) == 1, "conflict");
            var id = new ulong[3];
            var actual = new ulong[3];
            using (var named = Open(Leaf, 0x100080, 7, 1, 0x40))
                Require(GetFileInformationByHandleEx(handle, 18, id, 24) &&
                    GetFileInformationByHandleEx(named, 18, actual, 24) && id.SequenceEqual(actual), "conflict");
        }

        const uint FreshShare = 5; // READ | DELETE: never postpone a prune until after publishing.

        FileStream OpenFresh()
        {
            return new FileStream(Open(Leaf, ReadFile & ~0x10000u, FreshShare, 1, 0x40), FileAccess.Read);
        }

        Action<long> FreshGuard(FileStream file, byte[] policy, string[] request, int size)
        {
            var handle = file.SafeFileHandle;
            var info = new uint[13];
            Require(GetFileInformationByHandle(handle, info), "io");
            uint attributes = info[0];
            // MinGit clears READONLY when it has already selected an old file for cleanup.
            Require((attributes & 1) != 0, "conflict");
            return expected => {
                CheckFan(policy);
                FreshName(handle);
                Require(CheckExistingLoose(file, request[0] == "I1F") == request[18], "conflict");
                LooseBytes(file, request, size);
                CheckTime(file, expected);
                Require(GetFileInformationByHandle(handle, info) && info[0] == attributes, "conflict");
                FreshName(handle);
            };
        }

        public void FreshenLoose(string[] request, int size, long previous, Action gate)
        {
            var policy = EnterFan(request[4], request[14], request[15], request[16]);
            CheckFan(policy);
            using (var file = OpenFresh())
            {
                LoosePolicy(file, policy);
                var handle = file.SafeFileHandle;
                var check = FreshGuard(file, policy, request, size);
                gate();
                check(previous);
                Require(previous <= DateTime.UtcNow.ToFileTimeUtc() - 2 * TimeSpan.TicksPerDay, "unsupported");
                Go("PREPARED");
                using (var timestamp = ReOpenFile(handle, 0x180, FreshShare, 0x200000))
                {
                    Require(!timestamp.IsInvalid, "conflict");
                    gate();
                    check(previous);
                    long now = DateTime.UtcNow.ToFileTimeUtc();
                    Require(now > previous, "conflict");
                    Barrier();
                    FreshName(timestamp);
                    Require(SetFileTime(timestamp, IntPtr.Zero, IntPtr.Zero, ref now), "denied");
                    try
                    {
                        string fault = Environment.GetEnvironmentVariable("INDEX_PROBE_FAULT");
                        if (fault == "freshened") Environment.Exit(91);
                        if (fault == "after-time") Go("TIMESTAMPED");
                        FreshName(timestamp);
                        gate();
                        check(now);
                        Require(now <= DateTime.UtcNow.ToFileTimeUtc(), "conflict");
                    }
                    catch (Failure) { throw new Failure("unverified"); }
                    Send("FRESHENED " + now.ToString(CultureInfo.InvariantCulture));
                }
            }
        }

        public void HoldLoose(string[] request, int size, long receipt, Action<Action> publish)
        {
            var policy = EnterFan(request[4], request[14], request[15], request[16]);
            CheckFan(policy);
            using (var file = receipt == 0 ? Pin(Leaf) : OpenFresh())
            {
                LoosePolicy(file, policy);
                if (receipt != 0)
                {
                    var check = FreshGuard(file, policy, request, size);
                    publish(() => check(receipt));
                    return;
                }
                Action guard = () => {
                    CheckFan(policy);
                    Require(CheckExistingLoose(file, true) == request[18], "conflict");
                };
                guard();
                LooseBytes(file, request, size);
                publish(guard);
            }
        }

        public void WriteLoose(string[] request, byte[] raw)
        {
            var policy = EnterFan(request[4], request[5], request[6], request[7]);
            var expected = ObjectAcl(policy);
            Action guard = () => CheckFan(policy);
            guard();
            string temp = ".omp-" + request[1] + ".tmp";
            string path = current + "\\" + temp;
            uint checksum = Adler32(raw);
            string id;
            bool linked = false;
            string fault = Environment.GetEnvironmentVariable("INDEX_PROBE_FAULT");
            using (var file = Create(temp))
            {
                if (fault == "created") Environment.Exit(91);
                id = CheckFile(file, temp);
                Require(CheckObject(file, path, 0, expected) == id, "conflict");
                try
                {
                    file.WriteByte(0x78);
                    file.WriteByte(0x9c);
                    using (var deflate = new DeflateStream(file, CompressionMode.Compress, true))
                        deflate.Write(raw, 0, raw.Length);
                    for (int shift = 24; shift >= 0; shift -= 8) file.WriteByte((byte)(checksum >> shift));
                    file.Flush(true);
                    CompareLoose(file, raw, checksum);
                    guard();
                    if (fault == "before-link") Require(LinkLoose(file, temp + ".peer"), "conflict");
                    Verify(file, temp, id);
                    linked = LinkLoose(file, Leaf);
                    if (linked && fault == "linked") Environment.Exit(91);
                    if (linked && fault == "after-link") Require(LinkLoose(file, temp + ".peer"), "conflict");
                }
                finally
                {
                    guard();
                    if (linked) CheckPair(file, temp);
                    else Verify(file, temp, id);
                    Remove(file);
                }
            }
            using (var published = Pin(Leaf))
            {
                string actual = linked
                    ? CheckObject(published, current + "\\" + Leaf, published.Length, expected)
                    : CheckExistingLoose(published);
                Require(linked ? actual == id : actual != id, "conflict");
                CompareLoose(published, raw, checksum);
                guard();
                if (linked) Verify(published, Leaf, actual);
                else Require(CheckExistingLoose(published) == actual, "conflict");
                Send((linked ? "CREATED " : "REUSED ") + actual);
            }
        }
    }
}
#endif
