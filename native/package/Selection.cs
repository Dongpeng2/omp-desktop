using System;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace OmpDesktop
{
    // One atomic pointer selects both the executable and its matching migrated data.
    internal sealed class Selection
    {
        internal readonly string Version, Executable, Hash, Inventory, Slot;
        internal Selection Previous { get; private set; }
        internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);

        internal Selection(string version, string executable, string hash, string inventory)
            : this(version, executable, hash, inventory, Guid.NewGuid().ToString("N")) { }

        Selection(string version, string executable, string hash, string inventory, string slot)
        {
            if (Parts(version) == null || !Regex.IsMatch(slot, @"\A[0-9a-f]{32}\z") ||
                !Regex.IsMatch(hash, @"\A[0-9a-f]{64}\z") || !Regex.IsMatch(inventory, @"\A[0-9a-f]{64}\z") ||
                !Regex.IsMatch(executable, @"\A[A-Z]:\\[^:]+\z") || Path.GetFullPath(executable) != executable ||
                !executable.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            Version = version;
            Executable = executable;
            Hash = hash;
            Inventory = inventory;
            Slot = slot;
        }

        static long[] Parts(string version)
        {
            const string number = "(0|[1-9][0-9]{0,15})";
            var match = Regex.Match(version, @"\A" + number + @"\." + number + @"\." + number + @"(?:-beta\." + number + @")?\z");
            if (!match.Success) return null;
            var result = new long[4];
            for (int i = 0; i < result.Length; i++)
            {
                var part = match.Groups[i + 1];
                if (!part.Success) result[i] = Int64.MaxValue; // stable follows every beta
                else
                {
                    result[i] = Int64.Parse(part.Value, CultureInfo.InvariantCulture);
                    if (result[i] > 9007199254740991L) return null;
                }
            }
            return result;
        }

        internal static bool Newer(string version, string current)
        {
            var a = Parts(version);
            var b = Parts(current);
            if (a == null || b == null) return false;
            for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return a[i] > b[i];
            return false;
        }

        static byte[] Purpose(string scope, string target)
        {
            return Utf8.GetBytes("OMP.Desktop.Pointer.1\0" + scope + "\0" + target);
        }

        void Persist(BinaryWriter writer)
        {
            writer.Write(Version);
            writer.Write(Executable);
            writer.Write(Hash);
            writer.Write(Inventory);
            writer.Write(Slot);
        }

        internal byte[] Seal(string scope, string target, Selection prior)
        {
            using (var buffer = new MemoryStream())
            using (var writer = new BinaryWriter(buffer, Utf8))
            {
                Persist(writer);
                writer.Write(prior != null);
                if (prior != null) prior.Persist(writer);
                return ProtectedData.Protect(buffer.ToArray(), Purpose(scope, target), DataProtectionScope.CurrentUser);
            }
        }

        static Selection Read(BinaryReader reader)
        {
            return new Selection(reader.ReadString(), reader.ReadString(), reader.ReadString(), reader.ReadString(), reader.ReadString());
        }

        internal static Selection Open(byte[] bytes, string scope, string target)
        {
            if (bytes.Length == 0 || bytes.Length > 65536) throw new InvalidDataException();
            var data = ProtectedData.Unprotect(bytes, Purpose(scope, target), DataProtectionScope.CurrentUser);
            using (var reader = new BinaryReader(new MemoryStream(data, false), Utf8))
            {
                var result = Read(reader);
                if (reader.ReadBoolean())
                {
                    result.Previous = Read(reader);
                    if (!Newer(result.Version, result.Previous.Version) || result.Slot == result.Previous.Slot)
                        throw new InvalidDataException();
                }
                if (reader.BaseStream.Position != data.Length) throw new InvalidDataException();
                return result;
            }
        }
    }
}
