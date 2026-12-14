#if INDEX_PROBE
using System;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

static partial class Mutation
{
    const int MaxBlob = 1048576;

    static void ProbeLooseObject(string[] request)
    {
        Require(request.Length == 9, "invalid");
        Guid token;
        Require(Guid.TryParseExact(request[1], "D", out token) && request[1] == token.ToString("D"), "invalid");
        string root = Decode(request[2]), oid = request[7];
        string[] chain = request[3].Split(',');
        Require(chain.All(Identity) && Identity(request[4]) && Identity(request[5]) && Identity(request[6]), "invalid");
        Require(Regex.IsMatch(oid, "^(?:[0-9a-f]{40}|[0-9a-f]{64})$"), "invalid");
        int count;
        Require(int.TryParse(request[8], NumberStyles.None, CultureInfo.InvariantCulture, out count) &&
            count <= MaxBlob && count.ToString(CultureInfo.InvariantCulture) == request[8], "invalid");
        Require(root.Length + 80 < 32767 && Path.GetDirectoryName(root) == Environment.GetEnvironmentVariable("TEMP") &&
            Regex.IsMatch(root, @"\\omp-loose-probe-[A-Za-z0-9]{6}\\root-[A-Za-z0-9]{6}\z"), "invalid");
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
        using (HashAlgorithm hash = oid.Length == 40 ? (HashAlgorithm)SHA1.Create() : SHA256.Create())
            Require(BitConverter.ToString(hash.ComputeHash(raw)).Replace("-", "").ToLowerInvariant() == oid, "conflict");
        string rootId = chain[chain.Length - 1];
        using (var location = new Location(root, oid.Substring(2), rootId, rootId, null, chain))
            location.WriteLoose(request, raw);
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

    static void CompareLoose(FileStream file, byte[] raw, uint checksum)
    {
        Require(file.Length >= 8 && file.Length <= MaxBlob + 65536, "unsupported");
        file.Position = 0;
        byte[] data;
        using (var reader = new BinaryReader(file, Encoding.ASCII, true)) data = reader.ReadBytes((int)file.Length);
        Require(data.Length == file.Length && data[0] == 0x78 && (data[1] & 32) == 0 &&
            ((data[0] << 8) + data[1]) % 31 == 0, "conflict");
        for (int i = 0; i < 4; ++i) Require(data[data.Length - 1 - i] == (byte)(checksum >> (8 * i)), "conflict");
        using (var body = new DeflateBody(data))
        using (var stream = new DeflateStream(body, CompressionMode.Decompress))
        {
            int pos = 0;
            try
            {
                while (pos < raw.Length)
                {
                    int n = stream.Read(Buffer, 0, Math.Min(Buffer.Length, raw.Length - pos));
                    Require(n > 0, "conflict");
                    for (int i = 0; i < n; ++i) Require(Buffer[i] == raw[pos++], "conflict");
                }
                Require(stream.ReadByte() == -1 && body.Position == body.Length, "conflict");
            }
            catch (InvalidDataException) { throw new Failure("conflict"); }
        }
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

        string CheckExistingLoose(FileStream file)
        {
            var info = new uint[13];
            string id = Check(file.SafeFileHandle, current + "\\" + Leaf, volume, info, true);
            // The temporary file's full descriptor already matched the fan-out policy.
            Require(permissions.SequenceEqual(Permissions(file)) && (info[0] & 0x2000) == indexing, "unsupported");
            return id;
        }

        public void WriteLoose(string[] request, byte[] raw)
        {
            const uint access = ReadDirectory | 0x20000;
            Require(Descend(".git", access) == request[4] && Descend("objects", access) == request[5] &&
                Descend(request[7].Substring(0, 2), access) == request[6], "conflict");
            var policy = DirectoryPermissions(Directory);
            var expected = ObjectAcl(policy);
            Action guard = () => {
                CheckBoundary();
                for (int i = rootIndex + 1; i < directories.Count; ++i)
                    Require(policy.SequenceEqual(DirectoryPermissions(directories[i])), "denied");
            };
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
