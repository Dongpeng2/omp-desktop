using System;
using System.Diagnostics;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

// Signed console payload for the launcher's real BOOT pipe, with no Electron profile.
class TransferClient
{
    const string Name = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.download";
    const string Other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.download";
    static readonly string Root = Environment.GetEnvironmentVariable("LOCALAPPDATA");
    static readonly string FileName = Path.Combine("downloads", Name);
    static string token, apply;

    static void Check(bool ok, string step)
    {
        if (!ok) throw new InvalidDataException(step);
    }

    static void Request(string command, string answer)
    {
        Console.WriteLine(command);
        string reply = Console.ReadLine();
        if (answer == "PREPARED")
            Check(reply != null && Regex.IsMatch(reply, @"\APREPARED " + token + @" [0-9]+ [0-9]+\z") &&
                new FileInfo(FileName).Length == 0, "prepare");
        else Check(reply == answer + " " + token, command.Split(' ')[0] + " expected " + answer);
    }

    static void Activation(bool visible)
    {
        var scope = Directory.GetParent(Environment.CurrentDirectory).Name;
        using (var user = WindowsIdentity.GetCurrent())
        using (var hash = SHA256.Create())
        {
            var sid = BitConverter.ToString(hash.ComputeHash(Encoding.ASCII.GetBytes(user.User.Value))).Replace("-", "");
            string name = @"Local\" + scope + "-Portable-" + sid + ".pid";
            try
            {
                using (var map = MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read))
                using (var view = map.CreateViewAccessor(0, 4, MemoryMappedFileAccess.Read))
                    Check(visible && view.ReadInt32(0) == Process.GetCurrentProcess().Id, "unexpected activation");
            }
            catch (FileNotFoundException) { Check(!visible, "missing activation"); }
        }
    }

    static void Stage()
    {
        Request("PREPARE " + token + " " + Name, "PREPARED");
        using (var source = File.OpenRead(Path.Combine(Root, "OMP-Desktop-1.0.1-Portable-x64.exe")))
        using (var destination = File.Open(FileName, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete))
            source.CopyTo(destination);
        Request(apply + Name, "STAGED");
        Check(!File.Exists(FileName), "staged download retained");
        Activation(false);
    }

    static int Main()
    {
        Console.Out.NewLine = "\n";
        try
        {
            var boot = Console.ReadLine().Split(' ');
            token = boot[1];
            string prepare = "PREPARE " + token + " ";
            string drop = "DROP " + token + " ";
            apply = "APPLY " + token + " 1.0.1 " + File.ReadAllText(Path.Combine(Root, "hashes")) + " ";
            Console.WriteLine("READY " + token);
            string trace = Path.Combine(Root, "trace");
            if (boot[3] == "check")
            {
                Request(prepare + Name, "REJECTED");
                Request(apply + Name, "REJECTED");
                Request(drop + Name, "REJECTED");
                File.AppendAllText(trace, " check");
                Console.WriteLine("CLOSE " + token);
                return 1; // A failed probe must not commit the pointer.
            }
            if (boot[3] == "recovered")
            {
                Request(prepare + Name, "PREPARED");
                Request(drop + Name, "DROPPED");
                Activation(true);
                File.AppendAllText(trace, " recovered");
                Console.WriteLine("CLOSE " + token);
                return 0;
            }
            string scenario = File.ReadAllText(Path.Combine(Root, "scenario"));
            if (scenario == "first")
            {
                // Wait for the owner to expose the verified process before completing the session.
                Request(prepare + Name, "PREPARED");
                Request(drop + Name, "DROPPED");
                File.WriteAllText(trace,"first");
                Console.WriteLine("CLOSE " + token);
                return 0;
            }
            if (scenario == "disconnect")
            {
                Request(prepare + Name, "PREPARED");
                File.WriteAllText(trace, "pending");
                return 0;
            }
            if (scenario == "restart" || scenario == "fatal")
            {
                Stage();
                File.WriteAllText(trace, "staged");
                Console.WriteLine("RESTART " + token);
                return scenario == "fatal" ? 1 : 0;
            }
            Request(prepare + Name, "PREPARED");
            Request(prepare + Name, "REJECTED");
            Request(prepare + Other, "REJECTED");
            Request(apply + Other, "REJECTED");
            Request(drop + Other, "REJECTED");
            Request("DROP invalid " + Name, "REJECTED");
            Check(File.Exists(FileName), "wrong request dropped transfer");
            Request(drop + Name, "DROPPED");
            Check(!File.Exists(FileName), "dropped download retained");
            Request(drop + Name, "REJECTED");
            Request(apply + Name, "REJECTED");
            Request("PREPARE invalid " + Name, "REJECTED");
            Request(prepare + @"..\" + Name, "REJECTED");
            Request(prepare + @"\\remote\share\" + Name, "REJECTED");
            Request(prepare + "https://example.invalid/" + Name, "REJECTED");
            Request(prepare + Name, "PREPARED");
            Request(apply + Name, "REJECTED");
            Check(!File.Exists(FileName), "rejected download retained");
            Activation(true);
            Request(apply + Name, "REJECTED");
            Request(prepare + Name, "REJECTED");
            Request(drop + Name, "DROPPED");
            Stage();
            Request(prepare + Name, "REJECTED");
            Request(apply + Name, "REJECTED");
            Request(drop + Other, "REJECTED");
            Activation(false);
            Request(drop + Name, "DROPPED");
            Activation(true);
            Request(apply + Name, "REJECTED");
            Stage();
            File.WriteAllText(trace, "restaged");
            Console.WriteLine("CLOSE " + token);
            return 0;
        }
        catch (Exception error)
        {
            File.WriteAllText(Path.Combine(Root, "failure"), error.ToString());
            return 1;
        }
    }
}
