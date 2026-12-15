using System;
using System.Text;
using System.Text.RegularExpressions;

// Test-only, .NET Framework on Windows x64 (little endian).
internal sealed class SharedConfigMutexName
{
    internal readonly string ListingName;
    internal readonly string GlobalName;

    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex UnsupportedPart = new Regex(
        @"[\p{Cc}<>:""/|?*~%]|[. ]\z|\A(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|(?:COM|LPT)[0-9\u00b9\u00b2\u00b3]) *(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // Only ordinary drive paths under a folder, already in their final spelling.
    // Never expand aliases, resolve a relative path, fold case or normalize Unicode.
    static bool SupportedPath(string path)
    {
        if (path == null || path.Length >= 260 || !path.EndsWith(@"\config.yml", StringComparison.Ordinal))
            return false;
        string[] parts = path.Split('\\');
        if (parts.Length < 3 || parts[0].Length != 2 || path[0] < 'A' || path[0] > 'Z' || path[1] != ':')
            return false;
        for (int i = 1; i < parts.Length - 1; i++)
            if (parts[i].Length == 0 || UnsupportedPart.IsMatch(parts[i])) return false;
        return true;
    }

    // OMP 19.6.0/19.6.1: packages/utils/src/file-lock.ts and
    // crates/natives/src/file_lock/{mod,windows}.rs. The caller, not this
    // calculation, must verify the exact resolved spelling and file identity.
    internal SharedConfigMutexName(string path, bool canonicalVerified, bool configYamlAbsent,
        bool linkFree, bool quarantineExcluded)
    {
        if (!canonicalVerified || !configYamlAbsent || !linkFree || !quarantineExcluded || !SupportedPath(path))
            throw new ArgumentException("Unverified config target");

        byte[] bytes = Utf8.GetBytes(path + ".lock");
        ListingName = "omp-file-lock-" + Xxh64(bytes, 0x4f4d502d4c4f434b).ToString("x16")
            + Xxh64(bytes, 0x50492d46494c454c).ToString("x16");
        GlobalName = @"Global\" + ListingName;
    }

    // XXH64, independently implemented from Yann Collet's xxHash algorithm.
    const ulong P1 = 11400714785074694791UL;
    const ulong P2 = 14029467366897019727UL;
    const ulong P3 = 1609587929392839161UL;
    const ulong P4 = 9650029242287828579UL;
    const ulong P5 = 2870177450012600261UL;

    static ulong Rotate(ulong value, int bits)
    {
        return (value << bits) | (value >> (64 - bits));
    }

    static ulong Round(ulong lane, ulong word)
    {
        return unchecked(Rotate(lane + word * P2, 31) * P1);
    }

    static ulong Merge(ulong hash, ulong lane)
    {
        return unchecked((hash ^ Round(0, lane)) * P1 + P4);
    }

    internal static ulong Xxh64(byte[] bytes, ulong seed)
    {
        unchecked
        {
            int i = 0;
            ulong hash;
            if (bytes.Length < 32)
                hash = seed + P5;
            else
            {
                ulong a = seed + P1 + P2, b = seed + P2, c = seed, d = seed - P1;
                for (; i <= bytes.Length - 32; i += 32)
                {
                    a = Round(a, BitConverter.ToUInt64(bytes, i));
                    b = Round(b, BitConverter.ToUInt64(bytes, i + 8));
                    c = Round(c, BitConverter.ToUInt64(bytes, i + 16));
                    d = Round(d, BitConverter.ToUInt64(bytes, i + 24));
                }
                hash = Rotate(a, 1) + Rotate(b, 7) + Rotate(c, 12) + Rotate(d, 18);
                hash = Merge(Merge(Merge(Merge(hash, a), b), c), d);
            }
            hash += (ulong)bytes.Length;
            for (; i <= bytes.Length - 8; i += 8)
                hash = Rotate(hash ^ Round(0, BitConverter.ToUInt64(bytes, i)), 27) * P1 + P4;
            if (i <= bytes.Length - 4)
            {
                hash = Rotate(hash ^ BitConverter.ToUInt32(bytes, i) * P1, 23) * P2 + P3;
                i += 4;
            }
            for (; i < bytes.Length; i++)
                hash = Rotate(hash ^ bytes[i] * P5, 11) * P1;
            hash = (hash ^ (hash >> 33)) * P2;
            hash = (hash ^ (hash >> 29)) * P3;
            return hash ^ (hash >> 32);
        }
    }
}
