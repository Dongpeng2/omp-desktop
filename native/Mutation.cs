using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Status tokens only, except D1's digest and K1's bounded, private parent-pipe reply.
static partial class Mutation
{
    sealed class Failure : Exception
    {
        internal Failure(string code) : base(code) { }
    }

    static void Require(bool ok, string code)
    {
        if (!ok) throw new Failure(code);
    }

    [DllImport("ntdll.dll")]
    static extern uint NtQueryInformationProcess(IntPtr process, int kind, [Out] IntPtr[] info, int size, IntPtr length);
    [DllImport("kernel32.dll")]
    static extern SafeFileHandle OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(SafeFileHandle handle, uint ms);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int channel);
    [DllImport("kernel32.dll")]
    static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, int length, IntPtr read, out int available, IntPtr left);
    [DllImport("kernel32.dll")]
    static extern uint GetFileType(IntPtr handle);

    static SafeFileHandle parent;
    static long Created(IntPtr process)
    {
        long created, exit, kernel, user;
        Require(GetProcessTimes(process, out created, out exit, out kernel, out user), "denied");
        return created;
    }

    static void Alive()
    {
        Require(WaitForSingleObject(parent, 0) == 258, "denied"); // WAIT_TIMEOUT
    }

    static void BindParent()
    {
        var self = new IntPtr(-1);
        var info = new IntPtr[6]; // x64 PROCESS_BASIC_INFORMATION
        Require(NtQueryInformationProcess(self, 0, info, 48, IntPtr.Zero) == 0, "denied");
        parent = OpenProcess(0x101000, false, info[5].ToInt32()); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        Require(!parent.IsInvalid && Created(parent.DangerousGetHandle()) < Created(self), "denied");
        Alive();
        // EOF may never arrive if another process inherited a pipe. Also bound the whole operation.
        new Thread(() => {
            WaitForSingleObject(parent, 60000);
            Environment.Exit(1);
        }) { IsBackground = true }.Start();
    }

    static readonly Stream Input = Console.OpenStandardInput();
    static readonly Stream Output = Console.OpenStandardOutput();
    static readonly byte[] Buffer = new byte[65536];
    static int offset, end;

    static string Line(int limit)
    {
        var line = new StringBuilder();
        for (;;)
        {
            if (offset == end)
            {
                end = Input.Read(Buffer, 0, Buffer.Length);
                offset = 0;
                Require(end > 0, "io");
            }
            byte c = Buffer[offset++];
            if (c == 10) return line.ToString();
            Require(c >= 32 && c <= 126 && line.Length < limit, "invalid");
            line.Append((char)c);
        }
    }

    static void Send(string status)
    {
        var bytes = Encoding.ASCII.GetBytes(status + "\n");
        Output.Write(bytes, 0, bytes.Length);
        Output.Flush();
    }

    static void Barrier()
    {
        Alive();
        int available;
        Require(PeekNamedPipe(GetStdHandle(-10), IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero), "io");
        Require(offset == end && available == 0, "invalid");
    }

    static void Go(string status)
    {
        Barrier();
        Send(status);
        Require(Line(2) == "GO", "invalid");
        Barrier();
    }

    static string Decode(string text)
    {
        byte[] bytes = Convert.FromBase64String(text);
        Require(Convert.ToBase64String(bytes) == text, "invalid");
        string value = new UTF8Encoding(false, true).GetString(bytes);
        Require(value.Length > 0 && value[0] != '\ufeff', "invalid");
        return value;
    }

    static void VerifyBytes(FileStream file, string expected)
    {
        file.Position = 0;
        using (var hash = SHA256.Create())
            Require(BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant() == expected, "conflict");
    }

    static void Receive(FileStream file, long count)
    {
        var info = new uint[13];
        var handle = file.SafeFileHandle;
        while (count > 0)
        {
            if (offset == end)
            {
                end = Input.Read(Buffer, 0, (int)Math.Min(count, Buffer.Length));
                offset = 0;
                Require(end > 0, "io");
            }
            int n = (int)Math.Min(count, end - offset);
            // Even an exclusive NTFS handle permits new hard links during a blocking pipe read.
            Require(GetFileInformationByHandle(handle, info) && info[10] == 1, "unsupported");
            Alive();
            file.Write(Buffer, offset, n);
            offset += n;
            count -= n;
        }
        file.Flush(true);
    }

    static bool Identity(string id)
    {
        uint dev;
        ulong ino;
        string[] pair = id.Split(':');
        return pair.Length == 2 && uint.TryParse(pair[0], NumberStyles.None, CultureInfo.InvariantCulture, out dev) &&
            ulong.TryParse(pair[1], NumberStyles.None, CultureInfo.InvariantCulture, out ino) && ino > 0 &&
            id == dev.ToString(CultureInfo.InvariantCulture) + ":" + ino.ToString(CultureInfo.InvariantCulture);
    }

    // No general-purpose plaintext input. The parent receives one key only over private pipes.
    static string DraftKey(string[] request)
    {
        bool create = request.Length == 2 && request[1] == "NEW";
        Require(create || (request.Length == 3 && request[1] == "OPEN" && request[2].Length <= 1368), "invalid");
        Require(GetFileType(GetStdHandle(-11)) == 3, "denied"); // FILE_TYPE_PIPE
        Barrier();
        byte[] entropy = Encoding.ASCII.GetBytes("OMP.Desktop.EditorDraftKey.1");
        byte[] fresh = null, raw = null;
        try
        {
            byte[] wrapped;
            if (create)
            {
                fresh = new byte[32];
                using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(fresh);
                wrapped = ProtectedData.Protect(fresh, entropy, DataProtectionScope.CurrentUser);
            }
            else
            {
                wrapped = Convert.FromBase64String(request[2]);
                Require(Convert.ToBase64String(wrapped) == request[2], "invalid");
            }
            Require(wrapped.Length > 0 && wrapped.Length <= 1024, "invalid");
            raw = ProtectedData.Unprotect(wrapped, entropy, DataProtectionScope.CurrentUser);
            Require(raw.Length == 32 && (!create || raw.SequenceEqual(fresh)), "denied");
            Barrier();
            return "KEY " + Convert.ToBase64String(wrapped) + " " + Convert.ToBase64String(raw);
        }
        catch (CryptographicException) { throw new Failure("denied"); }
        finally
        {
            if (raw != null) Array.Clear(raw, 0, raw.Length);
            if (fresh != null) Array.Clear(fresh, 0, fresh.Length);
        }
    }

    static void Run(string[] request)
    {
        if (request[0] == "D1")
        {
            ProbeDefinitions(request);
            return;
        }
#if INDEX_PROBE
        if (request[0] == "O1")
        {
            ProbeLooseObject(request);
            return;
        }
        if (request[0] == "I1" || request[0] == "I1O" || request[0] == "O1F" || request[0] == "I1F")
        {
            PublishIndex(request);
            return;
        }
#endif
        if (request[0] == "P1")
        {
            for (;;)
            {
                PublishObject(request);
                Barrier();
                Send("OK");
                string line = Line(180000);
                if (line == "QUIT") { Barrier(); return; }
                request = line.Split(' ');
            }
        }
        Guid intent;
        long count;
        Require(request.Length == 11 && request[0] == "M1", "invalid");
        Require(Guid.TryParseExact(request[2], "D", out intent) && request[2] == intent.ToString("D"), "invalid");
        string root = Decode(request[3]), relative = Decode(request[4]);
        Require(long.TryParse(request[10], NumberStyles.None, CultureInfo.InvariantCulture, out count) &&
                count.ToString(CultureInfo.InvariantCulture) == request[10], "invalid");
        string oldId = request[7], oldHash = request[8], newHash = request[9];
        bool existing = oldId != "-", publish = newHash != "-";
        bool clean = request[1] == "clean", reattach = request[1] == "reattach";
        Require(request[1] == "write" || ((clean || reattach) && !publish), "invalid");
        Require(Identity(request[5]) && Identity(request[6]), "invalid");
        Require(publish ? Regex.IsMatch(newHash, "^[a-f0-9]{64}$") : existing && count == 0, "invalid");
        Require(existing ? Identity(oldId) && Regex.IsMatch(oldHash, "^[a-f0-9]{64}$") : oldHash == "-", "invalid");
        string prefix = ".omp-desktop-" + request[2];
        string stage = prefix + ".stage", held = prefix + ".held";
        Barrier();
        using (var location = new Location(root, relative, request[5], request[6], clean ? prefix : null))
        using (var old = existing ? location.Existing(reattach ? held : location.Leaf) : null)
        {
            string target = location.Leaf, source = reattach ? held : target;
            location.Verify(old, source, oldId, oldHash);
            if (reattach) location.Absent(target);
            else if (!clean) location.Absent(held);
            using (var next = publish ? location.Create(stage) : null)
            {
                string id = publish ? location.CheckFile(next, stage) : "-";
                Barrier();
                Send("READY " + id);
                Require(Line(4) == "DATA", "invalid");
                location.CheckBoundary();
                if (publish)
                {
                    location.Verify(next, stage, id);
                    Receive(next, count);
                    location.Verify(next, stage, id, newHash);
                }
                Go("PREPARED");
                if (clean || reattach) VerifyBytes(old, oldHash);
                location.CheckBoundary();
                if (clean || reattach)
                {
                    location.Verify(old, source, oldId);
                    if (clean) Remove(old);
                    else
                    {
                        location.Rename(old, target);
#if FAULT_AFTER_RENAME
                        Go("RENAMED");
#endif
                        // NTFS still allows a new link while we hash the renamed handle.
                        VerifyBytes(old, oldHash);
                        location.CheckBoundary();
                        location.Verify(old, target, oldId);
                    }
                    return;
                }

                location.Verify(next, stage, id);
                if (existing)
                {
                    location.Verify(old, target, oldId);
                    location.Rename(old, held);
                }
                location.Verify(old, held, oldId);
                location.Absent(target);
                Go("DETACHED");
                location.CheckBoundary();

                location.Verify(old, held, oldId);
                if (publish)
                {
                    location.Verify(next, stage, id);
                    location.Rename(next, target);
                }
                location.Verify(next, target, id);
                Go("PUBLISHED " + id);
                location.CheckBoundary();
                if (publish) VerifyBytes(next, newHash);
                if (existing) VerifyBytes(old, oldHash);
                location.Verify(next, target, id);
                if (existing)
                {
                    location.Verify(old, held, oldId);
                    Remove(old);
                }
            }
        }
    }

    static int Main(string[] args)
    {
        string error;
        try
        {
            BindParent();
            Require(args.Length == 0, "invalid");
            string[] request = Line(180000).Split(' ');
            if (request[0] == "K1") Send(DraftKey(request));
            else { Run(request); Send("DONE"); }
            return 0;
        }
        catch (Failure e) { error = e.Message; }
        catch (FormatException) { error = "invalid"; }
        catch (DecoderFallbackException) { error = "invalid"; }
        catch (UnauthorizedAccessException) { error = "denied"; }
        catch (IOException) { error = "io"; }
        catch (System.Security.SecurityException) { error = "denied"; }
        try { Send("ERROR " + error); } catch (IOException) { }
        return 1;
    }
}
