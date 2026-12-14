using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;

namespace OmpDesktop
{
    // This process, not Electron, owns the instance lease and the active pointer.
    internal sealed class Program
    {
        const int Startup = 120000;
        static readonly string Test = Build.TestRoot;
        static readonly string Self = Assembly.GetExecutingAssembly().Location;
        readonly string root, pointer;
        readonly Custody held;
        readonly Image image;
        readonly Selection self;
        string runtime, data, versions, downloads, profile, executable;
        Lease lease;
        byte[] active;

        static void Require(bool ok)
        {
            if (!ok) throw new InvalidDataException("startup");
        }

        static string Folder(Environment.SpecialFolder folder)
        {
            string path = Environment.GetFolderPath(folder, Environment.SpecialFolderOption.DoNotVerify);
            Require(Path.IsPathRooted(path));
            return path;
        }

        static Stream Resource(string name)
        {
            var value = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            Require(value != null);
            return value;
        }

        static byte[] Bytes(string name, int limit)
        {
            using (var stream = Resource(name))
            {
                Require(stream.Length > 0 && stream.Length <= limit);
                return new BinaryReader(stream).ReadBytes((int)stream.Length);
            }
        }

        static string Filename(string version)
        {
            return "OMP-Desktop-" + version + "-" + Build.Target + "-x64.exe";
        }

        Program(Custody pins, Image payload)
        {
            held = pins;
            image = payload;
            string local = Test ?? Folder(Environment.SpecialFolder.LocalApplicationData);
            Require((Test == null) == (Build.Scope == "OMPDesktop"));
            Require(Path.GetFileName(Self) == Filename(Build.Version));
            string hash = pins.LockLauncher(Self, Build.Modulus, Build.Scope, Build.Target, Build.Version, null, null);
            self = new Selection(Build.Version, Self, hash, image.InventoryHash);
            root = Custody.PrivateDirectory(Custody.PrivateDirectory(local, Build.Scope), Build.Target);
            pins.PinDirectory(root);
            pointer = Path.Combine(root, "selected");
        }

        void Prepare()
        {
            runtime = Custody.PrivateDirectory(root, "runtime");
            data = Custody.PrivateDirectory(root, "data");
            versions = Custody.PrivateDirectory(root, "versions");
            downloads = Custody.PrivateDirectory(root, "downloads");
            profile = Custody.PrivateDirectory(root, "profile");
            foreach (string path in new [] {runtime, data, versions, downloads, profile}) held.PinDirectory(path);
            active = Custody.ReadPointer(pointer);
        }

        Dictionary<string,string> EnvironmentBlock()
        {
            string system = Folder(Environment.SpecialFolder.Windows);
            string home = Test == null ? Folder(Environment.SpecialFolder.UserProfile) : Custody.PrivateDirectory(root,"home");
            string temp = Custody.PrivateDirectory(root, "temp");
            return new Dictionary<string,string> {
                {"SystemRoot", system}, {"WINDIR",system}, {"SystemDrive",Path.GetPathRoot(system).TrimEnd('\\')},
                {"PATH", Path.Combine(system,"System32") + ";" + system},
                {"TEMP",temp}, {"TMP",temp}, {"USERPROFILE",home}, {"HOME",home},
                {"LOCALAPPDATA",Test ?? Folder(Environment.SpecialFolder.LocalApplicationData)},
                {"APPDATA", Test == null ? Folder(Environment.SpecialFolder.ApplicationData) : Custody.PrivateDirectory(home,"roaming")}
            };
        }

        static int Pid { get { using (var current = Process.GetCurrentProcess()) return current.Id; } }
        static string Token() { return Guid.NewGuid().ToString("N"); }
        static bool Id(string token) { return Regex.IsMatch(token, @"\A[0-9a-f]{32}\z"); }
        static string Encode(string value) { return Convert.ToBase64String(Selection.Utf8.GetBytes(value)); }
        static string Decode(string value) { return Selection.Utf8.GetString(Convert.FromBase64String(value)); }

        static string Receive()
        {
            var input = Console.OpenStandardInput();
            var line = new StringBuilder();
            for (;;)
            {
                int next = input.ReadByte();
                if (next == '\n') return line.ToString();
                Require(next >= 32 && next <= 126 && line.Length < 256 * 1024);
                line.Append((char)next);
            }
        }

        static void Reply(string value)
        {
            var bytes = Encoding.ASCII.GetBytes(value + "\n");
            var output = Console.OpenStandardOutput();
            output.Write(bytes, 0, bytes.Length);
            output.Flush();
        }

        bool VerifiedWindow(int pid, string path)
        {
            // Do not consult the pointer as a second instance. Only recognize this exact signed image.
            string candidate = Path.Combine(root, "runtime", Build.Version + "-" + image.InventoryHash, "OMP Desktop.exe");
            if (candidate != path) return false;
            using (var pins = new Custody()) return pins.Matches(path, image.ExecutableHash);
        }

        int Start()
        {
            using (lease = new Lease(root, Build.Scope, Build.Target, VerifiedWindow))
            {
                if (lease.Gate == null) return 0;
                Prepare();
                Selection selected;
                if (active == null)
                {
                    Require(Directory.GetFileSystemEntries(data).Length == 0 && Directory.GetFileSystemEntries(versions).Length == 0);
                    if (Build.Target == "Installed")
                        Require(Self == Path.Combine(Test ?? Folder(Environment.SpecialFolder.LocalApplicationData),
                            "Programs", Build.Scope, "versions", Build.Version, Filename(Build.Version)));
                    selected = self;
                    Custody.Reserve(data, selected.Slot);
                    active = selected.Seal(Build.Scope,Build.Target,null);
                    Custody.ReplacePointer(pointer,null,active);
                }
                else
                {
                    selected = Selection.Open(active,Build.Scope,Build.Target);
                    if (Selection.Newer(selected.Version,Build.Version))
                    {
                        Transfer(selected, active, false);
                        return 0;
                    }
                    Require(selected.Hash == self.Hash && selected.Version == self.Version && selected.Inventory == self.Inventory);
                }
                Execute(selected, false);
                return 0;
            }
        }

        void Transfer(Selection selected, byte[] next, bool preflight)
        {
            string path = Path.Combine(versions,selected.Version,Filename(selected.Version));
            Require(selected.Executable == path);
            using (var pins = new Custody())
            {
                pins.LockLauncher(path, Build.Modulus, Build.Scope,Build.Target,selected.Version,selected.Hash,selected.Inventory);
                using (var child = new Child(path,new [] {"--handoff"},root,EnvironmentBlock(),lease.Gate))
                {
                    string token = Token();
                    child.Send(String.Join(" ", "TRANSFER", token, child.InheritedGate, Pid, Encode(Self), self.Version,
                        self.Hash, self.Inventory, preflight ? "check" : "live", Convert.ToBase64String(next)));
                    Require(child.Read(Startup * 3) == "PREPARED " + token);
                    if (preflight)
                    {
                        Custody.ReplacePointer(pointer, active, next);
                        active = next;
                    }
                    child.Send("COMMIT " + token);
                    Require(child.Read(30000) == "ADOPTED " + token);
                    child.Handoff();
                    child.Send("RELEASED " + token);
                }
            }
        }

        int Adopt()
        {
            string[] boot = Receive().Split(' ');
            Require(boot.Length == 10 && boot[0] == "TRANSFER" && Id(boot[1]) && (boot[8] == "live" || boot[8] == "check"));
            string token = boot[1];
            string parent = Decode(boot[4]);
            using (var predecessor = new Custody())
            {
                predecessor.LockLauncher(parent, Build.Modulus,Build.Scope,Build.Target,boot[5],boot[6],boot[7]);
                lease = new Lease(root,Build.Scope,Build.Target,Int64.Parse(boot[2],CultureInfo.InvariantCulture),
                    Int32.Parse(boot[3],CultureInfo.InvariantCulture),parent,boot[6]);
            }
            using (lease)
            {
                Prepare();
                byte[] next = Convert.FromBase64String(boot[9]);
                var selected = Selection.Open(next,Build.Scope,Build.Target);
                Require(selected.Hash == self.Hash && selected.Inventory == self.Inventory && selected.Version == Build.Version &&
                    Self == selected.Executable && Self == Path.Combine(versions,Build.Version,Filename(Build.Version)));
                if (boot[8] == "check")
                {
                    var previous = Selection.Open(active,Build.Scope,Build.Target);
                    Require(previous.Version == boot[5] && previous.Hash == boot[6] && previous.Inventory == boot[7] &&
                        selected.Previous != null && selected.Previous.Slot == previous.Slot && selected.Previous.Hash == previous.Hash &&
                        Selection.Newer(Build.Version,previous.Version));
                    Probe(selected,previous);
                }
                else Require(Convert.ToBase64String(active) == boot[9]);
                Reply("PREPARED " + token);
                Require(Receive() == "COMMIT " + token);
                active = Custody.ReadPointer(pointer);
                Require(Convert.ToBase64String(active) == boot[9]);
                Reply("ADOPTED " + token);
                Require(Receive() == "RELEASED " + token);
                Execute(selected, false);
                return 0;
            }
        }

        void RequireSpace(long additional)
        {
            var drive = new DriveInfo(Path.GetPathRoot(root));
            Require(drive.AvailableFreeSpace >= checked(additional + (64L << 20)));
        }

        void Probe(Selection candidate, Selection prior)
        {
            using (var source = new Custody())
            {
                long size = source.Source(Path.Combine(data,prior.Slot));
                RequireSpace(checked(size * 3 + image.Total));
                string slot = Custody.Reserve(data,candidate.Slot);
                var scratch = Custody.Reserve(Custody.PrivateDirectory(root,"probes"),candidate.Slot);
                Run(candidate,scratch,"check",prior.Slot);
                source.Source(slot);
            }
        }

        Selection Stage(Custody pins, string[] message)
        {
            Require(Selection.Newer(message[2],Build.Version));
            string staged = Path.Combine(downloads,message[5]);
            string version = message[2], name = Filename(version);
            pins.LockLauncher(staged,Build.Modulus,Build.Scope,Build.Target,version,message[3],message[4]);
            RequireSpace(new FileInfo(staged).Length);
            string folder = Custody.PrivateDirectory(versions,version);
            string target = Path.Combine(folder,name);
            string receipt = Path.Combine(folder,"published");
            var prior = Custody.ReadPointer(receipt);
            if (prior != null)
            {
                pins.LockLauncher(target,Build.Modulus,Build.Scope,Build.Target,version,message[3],message[4]);
                Require(Selection.Utf8.GetString(prior) == pins.Fingerprint(target));
            }
            else
            {
                pins.Publish(staged,folder,name,Build.Modulus,Build.Scope,Build.Target,version,message[3],message[4]);
                Custody.ReplacePointer(receipt,null,Selection.Utf8.GetBytes(pins.Fingerprint(target)));
            }
            return new Selection(version,target,message[3],message[4]);
        }

        Selection Run(Selection selected, string userData, string mode, string source)
        {
            held.PinDirectory(Path.Combine(data, selected.Slot));
            if (executable == null) executable = Path.Combine(image.Extract(runtime), "OMP Desktop.exe");
            using (var child = new Child(executable, new[] {"--user-data-dir=" + userData}, root, EnvironmentBlock(), null))
            {
                string token = Token();
                child.Send(String.Join(" ","BOOT",token,Pid,mode,Build.Target,self.Inventory,self.Hash,selected.Slot,source));
                Require(child.Read(Startup) == "READY " + token);
                Selection candidate = null;
                Custody pending = null;
                // APPLY consumes the handle, but DROP still needs the exact name after either outcome.
                string transfer = null;
                if (mode != "check") lease.Display(child.Pid,executable,child.Activate);
                try
                {
                    for (;;)
                    {
                        string line = child.Read(mode == "check" ? 30000 : System.Threading.Timeout.Infinite);
                        if (line == "CLOSE " + token) { candidate = null; break; }
                        if (line == "RESTART " + token && candidate != null) break;
                        var message = line.Split(new [] {' '}, 7);
                        string command = message[0];
                        Require(command == "PREPARE" || command == "APPLY" || command == "DROP");
                        string reply = "REJECTED " + token;
                        bool allowed = mode != "check" && message.Length >= 2 && message[1] == token;
                        if (allowed && command == "PREPARE" && message.Length == 3 && transfer == null &&
                            Regex.IsMatch(message[2],@"\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.download\z"))
                        {
                            pending = new Custody();
                            try
                            {
                                uint volume;
                                ulong number;
                                pending.PrepareDownload(Path.Combine(downloads,message[2]),out volume,out number);
                                transfer = message[2];
                                reply = String.Format(CultureInfo.InvariantCulture,"PREPARED {0} {1} {2}",token,volume,number);
                            }
                            catch (Exception error)
                            {
                                if (!Recoverable(error)) throw;
                                pending.Dispose();
                                pending = null;
                            }
                        }
                        else if (allowed && command == "APPLY" && message.Length == 6 && pending != null && message[5] == transfer)
                        {
                            lease.Hide();
                            try { candidate = Stage(pending,message); }
                            catch (Exception error)
                            {
                                if (!Recoverable(error)) throw;
                            }
                            finally { pending.Dispose(); pending = null; }
                            if (candidate == null) lease.Display(child.Pid,executable,child.Activate);
                            else reply = "STAGED " + token;
                        }
                        else if (allowed && command == "DROP" && message.Length == 3 && message[2] == transfer)
                        {
                            if (pending != null) { pending.Dispose(); pending = null; }
                            if (candidate != null) lease.Display(child.Pid,executable,child.Activate);
                            candidate = null;
                            transfer = null;
                            reply = "DROPPED " + token;
                        }
                        child.Send(reply);
                    }
                }
                finally
                {
                    if (pending != null) pending.Dispose();
                    lease.Hide();
                }
                Require(child.Wait(30000) == 0);
                return candidate;
            }
        }

        static bool Recoverable(Exception error)
        {
            return error is IOException || error is UnauthorizedAccessException || error is InvalidDataException ||
                error is System.Security.Cryptography.CryptographicException || error is System.ComponentModel.Win32Exception ||
                error is TimeoutException || error is ArgumentException || error is InvalidOperationException;
        }

        void Execute(Selection selected, bool recovered)
        {
            for (;;)
            {
                var next = Run(selected, profile, recovered ? "recovered" : "live", "-");
                if (next == null) return;
                var before = active;
                try
                {
                    Transfer(next, next.Seal(Build.Scope,Build.Target,selected), true);
                    return;
                }
                catch (Exception error)
                {
                    if (!Recoverable(error) || Convert.ToBase64String(Custody.ReadPointer(pointer)) != Convert.ToBase64String(before)) throw;
                    recovered = true;
                }
            }
        }

        [STAThread]
        static int Main(string[] args)
        {
            try
            {
                using (var pins = new Custody())
                using (var stream = Resource("image.zip"))
                using (var payload = new Image(stream,Bytes("image.list",2 << 20),Bytes("image.sig",384),Build.Modulus,
                    Build.Scope,Build.Target,Build.Version,Build.Channel))
                {
                    var owner = new Program(pins,payload);
                    if (args.Length == 0) return owner.Start();
                    if (args.Length == 1 && args[0] == "--handoff") return owner.Adopt();
                    return 2;
                }
            }
            catch (Exception error)
            {
                if (Test != null) Console.Error.WriteLine(error.GetType().Name + ": " + error.StackTrace);
                return 1;
            }
        }
    }
}
