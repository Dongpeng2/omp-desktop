import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
const source = fileURLToPath(new URL("../../native/package/", import.meta.url))
let build
let exe

function run(file, args, cwd) {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
}

before(() => {
  build = mkdtempSync(join(realpathSync.native(tmpdir()), "omp lease build-"))
  exe = join(build, "OMP-Desktop-1.0.0-Portable-x64.exe")
  writeFileSync(join(build, "Fixture.cs"), harness())
  const sources = ["Custody.cs", "Child.cs", "Lease.cs"].map((name) => join(source, name))
  run(
    compiler,
    ["/nologo", "/optimize+", "/platform:x64", `/out:${exe}`, ...sources, "Fixture.cs"],
    build,
  )
})

after(() => rmSync(build, { recursive: true, force: true, maxRetries: 3 }))

function fixture(mode, inspect) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "omp lease-"))
  try {
    run(exe, [mode], cwd)
    inspect?.(cwd)
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

test("같은 대상의 기동 잠금은 한 실행본만 소유하며 종료 뒤 재사용한다", () => {
  fixture("exclusive")
})

test("권한이 열린 파일·하드링크·별도 스트림·다른 대상은 잠금으로 채택하지 않는다", () => {
  fixture("invalid")
})

test("외부를 가리키는 정션을 잠금 파일로 따라가지 않는다", () => {
  fixture("reserve", (cwd) => {
    const [scope] = readdirSync(cwd)
    const root = join(cwd, scope, "Portable")
    const [name] = readdirSync(root)
    const file = join(root, name)
    unlinkSync(file)
    symlinkSync(build, file, "junction")
    run(exe, ["junction", scope], cwd)
  })
})

test("실제 자식이 표시 중일 때만 검증된 PID를 전달하고 활성화 요청을 보낸다", () => {
  fixture("activate")
})

test("직접 실행한 후속 런처가 같은 독점 핸들을 승계하고 재상속을 막는다", () => {
  fixture("handoff")
})

test("부모·해시·실행 경로·핸들·독점권 중 하나라도 다르면 승계가 거절된다", () => {
  fixture("forgery")
})

test("부모 강제 종료 시 인계 전에는 잠금이 풀리고 인계 후에는 후속 실행본이 유지한다", () => {
  fixture("death")
})

function harness() {
  return String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using OmpDesktop;

class Fixture {
    static readonly string Exe = Assembly.GetExecutingAssembly().Location;
    static readonly string Cwd = Directory.GetCurrentDirectory();
    static string Scope;
    static string Root;

    static void Check(bool ok, string reason) {
        if (!ok) throw new Exception(reason);
    }

    static Child Start(string mode, SafeFileHandle gate = null, string image = null) {
        var env = new Dictionary<string,string> { {"SystemRoot", Environment.GetEnvironmentVariable("SystemRoot")} };
        return new Child(image ?? Exe, new[] {mode, Scope}, Cwd, env, gate);
    }

    static Lease Acquire() { return new Lease(Root, Scope, "Portable"); }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateHardLink(string link, string file, IntPtr security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string file, uint access, int share, IntPtr security,
        int disposition, int flags, IntPtr template);

    static void Reject(Func<Lease> acquire, string reason) {
        try { using (acquire()) {} }
        catch (InvalidDataException) { return; }
        catch (IOException) { return; }
        throw new Exception(reason);
    }

    static void Invalid() {
        Reject(() => new Lease(Root, Scope, "Installed"), "wrong target");
        Reject(() => new Lease(Root, Scope.ToUpperInvariant(), "Portable"), "scope alias");
        using (Acquire()) {}
        string file = Directory.GetFiles(Root)[0];
        string link = Path.Combine(Cwd, "linked");
        Check(CreateHardLink(link, file, IntPtr.Zero), "link creation");
        Reject(Acquire, "hardlink");
        File.Delete(link);
        using (var stream = CreateFile(file + ":extra", 0x40000000, 0, IntPtr.Zero, 1, 0, IntPtr.Zero))
            Check(!stream.IsInvalid, "stream creation");
        Reject(Acquire, "extra stream");
        File.Delete(file);
        File.WriteAllText(file, "keep");
        Reject(Acquire, "other content");
        Check(File.ReadAllText(file) == "keep", "data loss");
        File.WriteAllBytes(file, new byte[0]);
        var acl = File.GetAccessControl(file);
        acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.WorldSid, null),
            FileSystemRights.Read, AccessControlType.Allow));
        File.SetAccessControl(file, acl);
        Reject(Acquire, "world ACL");
    }

    static string Image {
        get { return Path.Combine(Root, "runtime", "1.0.0-" + new string('a', 64), "OMP Desktop.exe"); }
    }

    static void Activate() {
        Directory.CreateDirectory(Path.GetDirectoryName(Image));
        File.Copy(Exe, Image);
        using (var owner = Acquire())
        using (var app = Start("app", null, Image))
        using (var activated = new AutoResetEvent(false)) {
            using (var rival = Start("contend")) Check(rival.Wait(3000) == 0, "pre-display");
            owner.Display(app.Pid, Image, () => activated.Set());
            Check(!activated.WaitOne(100), "early activation");
            using (var rival = Start("notify")) {
                Check(rival.Read(3000) == app.Pid.ToString(), "wrong PID");
                Check(rival.Wait(3000) == 0 && activated.WaitOne(2000), "lost signal");
            }
            owner.Hide();
            using (var rival = Start("contend")) Check(rival.Wait(3000) == 0, "hidden");
            Check(!activated.WaitOne(100), "post-hide activation");
            owner.Display(app.Pid, Image, () => activated.Set());
            using (var rival = Start("contend"))
                Check(rival.Wait(3000) == 0 && activated.WaitOne(2000), "activation after redisplay");
            app.Send("quit");
            Check(app.Wait(3000) == 0, "exit");
            using (var rival = Start("contend")) Check(rival.Wait(3000) == 0, "closed");
            Check(!activated.WaitOne(100), "dead process activation");
        }
    }

    [DllImport("kernel32.dll")]
    static extern bool GetHandleInformation(SafeFileHandle gate, out uint flags);

    static string Digest() {
        using (var hash = new SHA256Cng())
        using (var file = File.OpenRead(Exe))
            return BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
    }

    static void Adopt(string mode) {
        string[] frame = Console.ReadLine().Split(' ');
        long inherited = long.Parse(frame[0]);
        int pid = int.Parse(frame[1]);
        string image = mode == "adopt-path" ? Image : Exe;
        using (var next = new Lease(Root, Scope, "Portable", inherited, pid, image, frame[2])) {
            uint flags;
            Check(next.Gate.DangerousGetHandle().ToInt64() == inherited &&
                GetHandleInformation(next.Gate, out flags) && (flags & 1) == 0, "gate inherited again");
            Console.Write("adopted\n");
            if (mode == "adopt-death") {
                using (var release = EventWaitHandle.OpenExisting(@"Local\" + Scope + "-release"))
                    Check(release.WaitOne(5000), "release timeout");
            } else Check(Console.ReadLine() == "quit", "missing handoff");
        }
    }

    static void Handoff() {
        using (var owner = Acquire())
        using (var next = Start("adopt", owner.Gate)) {
            next.Send(next.InheritedGate + " " + Process.GetCurrentProcess().Id + " " + Digest());
            Check(next.Read(3000) == "adopted", "not adopted");
            next.Handoff();
            owner.Dispose();
            using (var rival = Start("contend")) Check(rival.Wait(3000) == 0, "gap");
            next.Send("quit");
            Check(next.Wait(3000) == 0, "successor exit");
        }
        using (var next = Acquire()) Check(next.Gate != null, "leaked lock");
    }

    static void InvalidHandoff(SafeFileHandle gate, string fault) {
        using (var child = Start("adopt-" + fault, gate)) {
            int pid = fault == "pid" ? child.Pid : Process.GetCurrentProcess().Id;
            string hash = fault == "hash" ? new string('0', 64) : Digest();
            long inherited = fault == "handle" ? -1 : child.InheritedGate;
            if (fault == "released") gate.Dispose();
            child.Send(inherited + " " + pid + " " + hash);
            string reply = child.Read(3000);
            Check(reply == "InvalidDataException" && child.Wait(3000) == 1, "accepted " + fault + ": " + reply);
        }
    }

    static void Forgery() {
        using (var owner = Acquire()) {
            foreach (string fault in new[] {"pid", "path", "hash", "handle", "released"})
                InvalidHandoff(owner.Gate, fault);
        }
        string path = Directory.GetFiles(Root)[0];
        foreach (FileShare share in new[] {FileShare.Read, FileShare.Write, FileShare.Delete})
            using (var file = File.Open(path, FileMode.Open, FileAccess.ReadWrite, share))
                InvalidHandoff(file.SafeFileHandle, share.ToString());
        var root = Custody.PrivateDirectory(Path.Combine(Cwd, Scope), "Installed");
        using (var other = new Lease(root, Scope, "Installed")) InvalidHandoff(other.Gate, "other");
    }

    static void Crash(bool committed) {
        using (var owner = Acquire())
        using (var next = Start("adopt-death", owner.Gate)) {
            next.Send(next.InheritedGate + " " + Process.GetCurrentProcess().Id + " " + Digest());
            Check(next.Read(3000) == "adopted", "not adopted");
            if (committed) next.Handoff();
            Console.Write(next.Pid + "\n");
            Check(Console.ReadLine() == "crash", "expected crash request");
            Process.GetCurrentProcess().Kill();
        }
    }

    static void Death(bool committed) {
        using (var release = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\" + Scope + "-release"))
        using (var launcher = Start(committed ? "after" : "before"))
        using (var successor = Process.GetProcessById(int.Parse(launcher.Read(3000)))) {
            Check(successor.Handle != IntPtr.Zero, "open successor");
            launcher.Send("crash");
            Check(launcher.Wait(3000) != 0, "launcher survived");
            if (committed) {
                using (var rival = Acquire()) Check(rival.Gate == null, "lost gate on parent death");
                release.Set();
            }
            Check(successor.WaitForExit(3000), "job timeout");
            Check(successor.ExitCode == (committed ? 42 : 0), "job exit " + successor.ExitCode);
            using (var again = Acquire()) Check(again.Gate != null, "gate not released");
        }
    }

    static void Run(string mode) {
        if (mode == "reserve") { using (var lease = Acquire()) Check(lease.Gate != null, "missing gate"); }
        else if (mode == "junction") Reject(Acquire, "junction");
        else if (mode == "death") { Death(false); Death(true); }
        else if (mode == "before" || mode == "after") Crash(mode == "after");
        else if (mode == "handoff") Handoff();
        else if (mode == "forgery") Forgery();
        else if (mode.StartsWith("adopt", StringComparison.Ordinal)) Adopt(mode);
        else if (mode == "app") Check(Console.ReadLine() == "quit", "unexpected frame");
        else if (mode == "activate") Activate();
        else if (mode == "notify") {
            using (var rival = new Lease(Root, Scope, "Portable", (pid, image) => {
                Check(image == Image, "wrong image");
                Console.Write(pid + "\n");
                return false; // No foreground grant to a synthetic console.
            })) Check(rival.Gate == null, "second gate");
        } else if (mode == "invalid") Invalid();
        else if (mode == "contend") {
            using (var second = Acquire()) Check(second.Gate == null, "second owner");
        } else if (mode == "exclusive") {
            using (var owner = Acquire()) {
                Check(owner.Gate != null && !owner.Gate.IsInvalid, "no owner");
                using (var rival = Start("contend")) Check(rival.Wait(3000) == 0, "competition");
                var installed = Custody.PrivateDirectory(Path.Combine(Cwd, Scope), "Installed");
                using (var other = new Lease(installed, Scope, "Installed")) Check(other.Gate != null, "wrong target");
            }
            using (var next = Acquire()) Check(next.Gate != null, "stale lock");
        } else throw new Exception("unknown mode");
    }

    static int Main(string[] args) {
        try {
            Scope = args.Length == 2 ? args[1] : "OMPDesktop-Test-" + Guid.NewGuid().ToString("N");
            Root = Custody.PrivateDirectory(Custody.PrivateDirectory(Cwd, Scope), "Portable");
            Run(args[0]);
            // KILL_ON_JOB_CLOSE can report 0. Distinguish an explicit successful release.
            return args[0] == "adopt-death" ? 42 : 0;
        } catch (Exception error) {
            if (args.Length > 1) Console.Write(error.GetType().Name + "\n");
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}`
}
