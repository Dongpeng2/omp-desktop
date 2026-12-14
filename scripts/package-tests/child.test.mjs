import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"

const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
const source = fileURLToPath(new URL("../../native/package/Child.cs", import.meta.url))
let build
let exe

function run(file, args, cwd) {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 9000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
}

before(() => {
  build = mkdtempSync(join(realpathSync.native(tmpdir()), "omp child build-"))
  exe = join(build, "Fixture app.exe")
  writeFileSync(join(build, "Fixture.cs"), harness())
  run(
    compiler,
    ["/nologo", "/optimize+", "/platform:x64", `/out:${exe}`, source, "Fixture.cs"],
    build,
  )
})

after(() => rmSync(build, { recursive: true, force: true, maxRetries: 3 }))

function fixture(mode) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "omp child-"))
  try {
    run(exe, [mode], cwd)
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

test("지정한 인수·작업 폴더·환경·표준 스트림만 전달하고 실제 종료 코드를 받는다", () => {
  fixture("direct")
})

test("256 KiB까지 왕복하고 제어문자·잘린 줄·상한 초과는 수락하지 않는다", () => {
  fixture("frames")
})

test("무응답·빈 줄이 이어져도 전체 기한을 지키고 닫으면 실행 트리를 정리한다", () => {
  fixture("timeouts")
})

test("무기한 대기 중에도 응답과 연결 종료를 구분하고 -1보다 작은 기한은 거절한다", () => {
  fixture("idle")
})

test("유효하지 않은 잠금 핸들을 현재 프로세스 핸들로 복제하지 않는다", () => {
  fixture("invalid-gate")
})

test("승인된 후속 런처만 같은 독점 핸들을 유지하고 다른 상속 가능 핸들은 받지 않는다", () => {
  fixture("handoff")
})

test("창이 없는 자식의 활성화 요청은 실행을 방해하지 않으며 자식 종료 후에도 자손을 관리한다", () => {
  fixture("tree")
})

test("격리 데스크톱에서 자식의 최소화된 주 창만 복원하고 숨긴 창은 표시하지 않는다", () => {
  fixture("activate")
})

test("트레이에서 숨긴 자식의 주 창만 열고 도우미·확인창·잘못된 표시가 있는 창은 그대로 둔다", () => {
  fixture("tray")
  fixture("tray-minimized")
})

test("주 창 표시가 없는 숨긴 검사 창은 활성화 요청으로 열리지 않는다", () => {
  fixture("check")
})

test("인계 전 런처가 강제 종료되면 자손까지 종료되고 독점 잠금이 풀린다", () => {
  fixture("crash")
})

function harness() {
  return String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using OmpDesktop;

class Fixture {
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr self, int code);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport("user32.dll")]
    static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(int exStyle, string type, string title, int style, int x, int y, int w, int h,
        IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool SetProp(IntPtr window, string name, IntPtr value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

    // Both fixture processes exit on this private desktop. Never switch the input desktop.
    static void Isolate(string name) {
        var desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0xc3, IntPtr.Zero);
        Check(desktop != IntPtr.Zero && SetThreadDesktop(desktop), "private desktop");
    }

    static IntPtr Window(bool visible, bool minimized = true, IntPtr owner = default(IntPtr)) {
        int style = 0xcf0000 | (visible ? 0x10000000 : 0) | (minimized ? 0x20000000 : 0);
        var window = CreateWindowEx(0, "STATIC", "Fixture", style,
            0, 0, 200, 100, owner, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (visible) ShowWindow(window, 7); // SW_SHOWMINNOACTIVE
        Check(window != IntPtr.Zero && IsIconic(window) == minimized && IsWindowVisible(window) == visible,
            "initial window state");
        return window;
    }

    static void Mark(IntPtr window, int pid) {
        Check(SetProp(window, "OMPDesktop.MainWindow", new IntPtr(pid)), "mark window");
    }

    static readonly string Exe = Assembly.GetExecutingAssembly().Location;
    static readonly string[] Cases = { "", "one two", "a\"b", "a \\", "a\\\\\"b", "\uD55C\uAE00", "&|%x%" };

    static void Check(bool ok, string reason) {
        if (!ok) throw new Exception(reason);
    }

    static void Reject<T>(Action action) where T : Exception {
        try { action(); }
        catch (T) { return; }
        throw new Exception("expected " + typeof(T).Name);
    }

    static Child Start(string mode, SafeFileHandle gate = null) {
        string cwd = Directory.CreateDirectory("neutral").FullName;
        var env = new Dictionary<string, string> {
            {"SystemRoot", Environment.GetEnvironmentVariable("SystemRoot")},
            {"FIXTURE", "a=\uD55C b"}
        };
        var args = new List<string> { mode };
        if (mode == "echo") args.AddRange(Cases);
        return new Child(Exe, args.ToArray(), cwd, env, gate);
    }

    static int Main(string[] a) {
        try {
            return Run(a);
        } catch (Win32Exception e) {
            Console.Error.WriteLine("Win32: " + e.NativeErrorCode);
        } catch (Exception e) {
            Console.Error.WriteLine(e.GetType().Name + ": " + e.Message);
        }
        return 99;
    }

    static int Run(string[] a) {
        switch (a[0]) {
        case "direct":
            Environment.SetEnvironmentVariable("NOT_FOR_CHILD", "private");
            using (var c = Start("echo")) {
                Check(c.InheritedGate == 0, "unexpected gate");
                c.Send("  handshake  ");
                Check(c.Read(3000) == c.Pid + ":  handshake  ", "wrong response");
                Check(c.Read(3000) == "second", "lost buffered frame");
                Check(c.Wait(3000) == 259, "wrong exit code");
            }
            return 0;
        case "activate":
        case "tray":
        case "tray-minimized":
        case "check":
            string desktop = Guid.NewGuid().ToString("N");
            Isolate(desktop);
            using (var c = Start("windows")) {
                c.Send(desktop);
                c.Send(a[0]);
                var main = new IntPtr(long.Parse(c.Read(3000)));
                var unrelated = Window(true);
                Mark(unrelated, c.Pid);
                c.Activate();
                if (a[0] != "check")
                    Check(SpinWait.SpinUntil(() => IsWindowVisible(main) && !IsIconic(main), 1500), "main not restored");
                Check(IsIconic(unrelated), "foreign window restored");
                // Drain the private UI thread before checking that no decoy was shown.
                Check(PostMessage(main, 0x12, IntPtr.Zero, IntPtr.Zero), "WM_QUIT");
                Check(c.Wait(3000) == 0, "wrong window");
            }
            return 0;
        case "windows": {
            Isolate(Console.ReadLine());
            string scenario = Console.ReadLine();
            int pid = Process.GetCurrentProcess().Id;
            var main = Window(scenario == "activate", scenario == "activate" || scenario == "tray-minimized");
            bool tray = scenario.StartsWith("tray");
            if (tray) Mark(main, pid);
            var helper = Window(tray);
            var hidden = Window(false);
            var stale = Window(false);
            Mark(stale, pid + 1);
            var owned = Window(false, true, hidden);
            Mark(owned, pid);
            Console.Write(main.ToInt64() + "\n");
            System.Windows.Forms.Application.Run();
            Check(!IsWindowVisible(hidden) && !IsWindowVisible(owned) && !IsWindowVisible(stale), "decoy shown");
            Check(IsWindowVisible(helper) == tray && IsIconic(helper), "helper restored");
            Check(IsWindowVisible(main) == (scenario != "check"), "wrong main visibility");
            return 0;
        }
        case "tree":
            using (var c = Start("branch"))
            using (var leaf = Process.GetProcessById(int.Parse(c.Read(3000)))) {
                Check(leaf.Handle != IntPtr.Zero, "leaf");
                c.Activate();
                c.Send("exit");
                Check(c.Wait(3000) == 31 && !leaf.HasExited, "job released on primary exit");
                c.Dispose();
                Check(leaf.WaitForExit(1000), "orphan");
            }
            return 0;
        case "branch":
            using (var leaf = Process.Start(new ProcessStartInfo(Exe, "leaf") {
                UseShellExecute = false, CreateNoWindow = true
            })) {
                Console.Write(leaf.Id + "\n");
                return Console.ReadLine() == "exit" ? 31 : 32;
            }
        case "leaf": Thread.Sleep(5000); return 0;
        case "crash":
            using (var owner = Process.Start(new ProcessStartInfo(Exe, "owner") {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true
            })) {
                var ids = owner.StandardOutput.ReadLine().Split(' ');
                using (var branch = Process.GetProcessById(int.Parse(ids[0])))
                using (var leaf = Process.GetProcessById(int.Parse(ids[1]))) {
                    Check(branch.Handle != IntPtr.Zero && leaf.Handle != IntPtr.Zero, "tree");
                    owner.StandardInput.WriteLine("terminate");
                    Check(owner.WaitForExit(2000) && owner.ExitCode == 42, "owner");
                    Check(branch.WaitForExit(2000) && leaf.WaitForExit(2000), "escaped job");
                    File.Open("gate", FileMode.Open, FileAccess.ReadWrite, FileShare.None).Dispose();
                }
            }
            return 0;
        case "owner":
            using (var gate = File.Open("gate", FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            using (var c = Start("branch", gate.SafeFileHandle)) {
                Console.WriteLine(c.Pid + " " + c.Read(3000));
                if (Console.ReadLine() == "terminate") TerminateProcess(new IntPtr(-1), 42);
                return 4;
            }
        case "invalid-gate":
            using (var invalid = new SafeFileHandle(new IntPtr(-1), false))
                Reject<ArgumentException>(() => Start("stall", invalid).Dispose());
            return 0;
        case "handoff":
            using (var c = Start("stall")) {
                Check(c.Read(3000) == "ready", "no gate");
                Reject<InvalidOperationException>(() => c.Handoff());
            }
            foreach (string decision in new[] { "approved", "rejected" }) {
                string name = "omp-child-" + Guid.NewGuid().ToString("N");
                using (var release = new EventWaitHandle(false, EventResetMode.ManualReset, name))
                using (var unrelated = File.Open("unrelated", FileMode.Create, FileAccess.ReadWrite, FileShare.Inheritable))
                using (var gate = File.Open("gate", FileMode.Create, FileAccess.ReadWrite, FileShare.None))
                using (var c = Start("successor", gate.SafeFileHandle))
                using (var p = Process.GetProcessById(c.Pid)) {
                    Reject<InvalidOperationException>(() => c.Handoff());
                    gate.WriteByte(65);
                    gate.Flush();
                    gate.Position = 0;
                    c.Send(c.InheritedGate + " " + name + " " + decision);
                    Check(c.Read(3000) == decision, "wrong gate or decision");
                    gate.Position = 1;
                    Check(gate.ReadByte() == 66, "not same file object");
                    unrelated.Dispose();
                    File.Open("unrelated", FileMode.Open, FileAccess.ReadWrite, FileShare.None).Dispose();
                    Check(p.Handle != IntPtr.Zero && !p.HasExited, "premature exit");
                    if (decision == "approved") c.Handoff();
                    gate.Dispose();
                    c.Dispose();
                    if (decision == "approved") {
                        Reject<IOException>(() => File.Open("gate", FileMode.Open, FileAccess.ReadWrite, FileShare.None).Dispose());
                        release.Set();
                    }
                    Check(p.WaitForExit(1500), "successor leak");
                    Check(p.ExitCode == (decision == "approved" ? 17 : 1), "unexpected successor lifetime");
                    File.Open("gate", FileMode.Open, FileAccess.ReadWrite, FileShare.None).Dispose();
                }
            }
            return 0;
        case "successor":
            var parts = Console.ReadLine().Split(' ');
            using (var held = new SafeFileHandle(new IntPtr(long.Parse(parts[0])), true))
            using (var gate = new FileStream(held, FileAccess.ReadWrite))
            using (var release = EventWaitHandle.OpenExisting(parts[1])) {
                if (gate.ReadByte() != 65) return 2;
                gate.WriteByte(66);
                gate.Flush();
                Console.Write(parts[2] + "\n");
                return release.WaitOne(4000) ? 17 : 3;
            }
        case "idle":
            using (var c = Start("echo")) {
                Reject<ArgumentOutOfRangeException>(() => c.Read(-2));
                Reject<ArgumentOutOfRangeException>(() => c.Read(int.MinValue));
                c.Send("resume");
                Check(c.Read(Timeout.Infinite) == c.Pid + ":resume", "lost response after idle");
                Check(c.Read(3000) == "second", "lost buffered frame");
                Reject<EndOfStreamException>(() => c.Read(Timeout.Infinite));
            }
            return 0;
        case "timeouts":
            foreach (var mode in new[] { "stall", "blanks" }) {
                using (var c = Start(mode))
                using (var p = Process.GetProcessById(c.Pid)) {
                    Check(c.Read(3000) == "ready" && !p.HasExited, "missing ready");
                    var clock = Stopwatch.StartNew();
                    if (mode == "stall") Reject<TimeoutException>(() => c.Wait(50));
                    else Reject<TimeoutException>(() => c.Read(50));
                    Check(clock.ElapsedMilliseconds >= 35 && clock.ElapsedMilliseconds < 1000, "deadline");
                    c.Dispose();
                    Check(p.WaitForExit(1000), "timeout left process running");
                }
            }
            return 0;
        case "stall": Console.Write("ready\n"); Thread.Sleep(3000); return 0;
        case "blanks":
            Console.Write("ready\n");
            var duration = Stopwatch.StartNew();
            while (duration.ElapsedMilliseconds < 1500) {
                Console.Write("\r\n");
                Thread.Sleep(5);
            }
            return 0;
        case "frames":
            string max = new string('a', 262144);
            using (var c = Start("reflect")) {
                foreach (string bad in new[] { "a\nb", "a\rb", "\u007f", "\u00ff", "x\0", max + "!" })
                    Reject<ArgumentException>(() => c.Send(bad));
                c.Send(max);
                Check(c.Read(3000) == max, "boundary size");
            }
            foreach (string mode in new[] { "control", "high", "oversize" })
                using (var c = Start(mode)) Reject<InvalidDataException>(() => c.Read(3000));
            using (var c = Start("truncated")) Reject<EndOfStreamException>(() => c.Read(3000));
            return 0;
        case "reflect": Console.Write(Console.ReadLine() + "\n"); return 0;
        case "control": Console.Write("a\rb\n"); return 0;
        case "high": Console.OpenStandardOutput().Write(new byte[] { 255, 10 }, 0, 2); return 0;
        case "oversize": Console.Write(new string('x', 262145) + "\n"); return 0;
        case "truncated": Console.Write("missing terminator"); return 0;
        case "echo":
            if (a.Length != Cases.Length + 1) return 1;
            for (int i = 0; i < Cases.Length; ++i) if (Cases[i] != a[i+1]) return 2;
            if (Environment.GetEnvironmentVariable("NOT_FOR_CHILD") != null ||
                Environment.GetEnvironmentVariable("FIXTURE") != "a=\uD55C b" ||
                Path.GetFileName(Environment.CurrentDirectory) != "neutral") return 3;
            Console.Error.Write("stderr");
            Console.Write("\r\n" + Process.GetCurrentProcess().Id + ":" + Console.ReadLine() + "\nsecond\n");
            return 259;
        default: throw new Exception("bad mode");
        }
    }
}
`
}
