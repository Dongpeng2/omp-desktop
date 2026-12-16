import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { after, before, test } from "node:test"
import headers from "node-api-headers"
import { failurePhases } from "../../tests/fixtures/failure-phases.ts"

import { buildOwner } from "../build-owner.mjs"
import { compile, compiler } from "./native.mjs"

const build = mkdtempSync(join(realpathSync.native(tmpdir()), "omp owner-"))
const host = join(build, "테스트 Desktop.exe")
const addon = join(build, "owner.node")
const parent = join(build, "테스트 Launcher.exe")

before(async () => {
  const time = failurePhases("build")
  try {
    assert.equal(await buildOwner(build), addon)
    time.next("copy")
    copyFileSync(process.execPath, host)
  } catch (error) {
    time.report()
    throw error
  }
})

after(() => rmSync(build, { recursive: true, force: true, maxRetries: 3 }))

function fixture(t) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "omp owner run-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  return cwd
}

function run(t, file, args, { observeOwner = false, ...options } = {}) {
  const cwd = fixture(t)
  const started = performance.now()
  const result = spawnSync(file, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 8000,
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: cwd,
      TMP: cwd,
      LOCALAPPDATA: cwd,
      USERPROFILE: cwd,
    },
    ...options,
  })
  if (observeOwner && (result.error || result.status !== 0)) {
    const last = result.stdout?.match(/^(?:enter|child|ping|exit|pong)=\d{1,10}(?=\r?$)/gm)?.at(-1)
    const elapsed = Math.round(performance.now() - started)
    console.error(
      `[phase] owner-x86 ${last ?? "unobserved"} total=${elapsed}ms status=${result.status}`,
    )
  }
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test("R07-AC3 · 합성 설치 경로의 알려진 바로가기와 버전별 실행 파일만 검증한다", (t) => {
  const root = fixture(t)
  const local = join(root, "Local")
  const roaming = join(root, "Roaming")
  const programs = join(roaming, "Microsoft", "Windows", "Start Menu", "Programs")
  const link = join(programs, "OMP Desktop.lnk")
  const redirected = join(root, "Redirected")
  const version = "1.0.0-beta.1"
  function launcherFile(number) {
    const path = join(
      local,
      "Programs",
      "OMPDesktop",
      "versions",
      number,
      `OMP-Desktop-${number}-Installed-x64.exe`,
    )
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "inert", { flag: "wx" })
    return path
  }
  mkdirSync(programs, { recursive: true })
  const target = launcherFile(version)
  writeFileSync(
    join(build, "Link.cs"),
    `using System;
using OmpDesktop;
class Link {
    [STAThread] static void Main(string[] args) {
        using (var bytes = Shortcut.Create(args[0], "OMPDesktop.Installed"))
        using (var link = System.IO.File.OpenWrite(args[1])) bytes.CopyTo(link);
    }
}`,
  )
  copyFileSync(
    new URL("../../native/installer/Shortcut.cs", import.meta.url),
    join(build, "Shortcut.cs"),
  )
  compile(build, compiler, [
    "/nologo",
    "/noconfig",
    "/define:FIXTURE",
    "/platform:x64",
    "Link.cs",
    "Shortcut.cs",
  ])
  run(t, join(build, "Link.exe"), [target, link])
  const original = readFileSync(link)

  // Compile the real callbacks in a separate module, with no startup or real folder lookup.
  copyFileSync(new URL("../../native/startup/owner.c", import.meta.url), join(build, "owner.c"))
  writeFileSync(
    join(build, "reader.c"),
    `
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <shlobj.h>
#include <node_api.h>

static HRESULT folder(REFKNOWNFOLDERID id, DWORD flags, HANDLE user, PWSTR *out) {
    if (!user || flags != (KF_FLAG_DONT_VERIFY | KF_FLAG_NO_ALIAS)) return E_FAIL;
    PCWSTR programs = GetFileAttributesW(L${JSON.stringify(redirected)}) == INVALID_FILE_ATTRIBUTES ?
        L${JSON.stringify(programs)} : L${JSON.stringify(redirected)};
    PCWSTR path = IsEqualGUID(id, &FOLDERID_Programs) ? programs :
        IsEqualGUID(id, &FOLDERID_RoamingAppData) ? L${JSON.stringify(roaming)} : NULL;
    if (!path) return E_FAIL;
    *out = CoTaskMemAlloc((wcslen(path) + 1) * sizeof(WCHAR));
    if (!*out) return E_OUTOFMEMORY;
    wcscpy(*out, path);
    return S_OK;
}
#define SHGetKnownFolderPath folder
#pragma push_macro("NAPI_MODULE_INIT")
#undef NAPI_MODULE_INIT
#define NAPI_MODULE_INIT() napi_value unused_init(napi_env env, napi_value exports)
#include "owner.c"
#pragma pop_macro("NAPI_MODULE_INIT")
NAPI_MODULE_INIT() {
    return notification_methods(env, exports, L${JSON.stringify(local)}) ? exports : NULL;
}`,
  )
  compile(build, "gcc.exe", [
    "-m64",
    "-std=gnu17",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-O2",
    "-shared",
    "-I",
    headers.include_dir,
    "reader.c",
    "-o",
    "reader.node",
    "-lntdll",
    "-ladvapi32",
    "-lshell32",
    "-lole32",
    "-luuid",
  ])
  function inspect(number = version) {
    return JSON.parse(
      run(t, host, [
        "-e",
        `
      const { shortcut, installedLauncher } = require(process.argv[1])
      const bytes = shortcut()
      const assert = require("node:assert/strict")
      assert.equal(shortcut("other.lnk"), undefined)
      for (const invalid of [undefined, 1, {}, ${JSON.stringify(version)} + String.fromCharCode(0) + "x"]) {
        assert.equal(installedLauncher(invalid), false)
      }
      assert.equal(installedLauncher(process.argv[2], true), false)
      process.stdout.write(JSON.stringify({
        link: Buffer.isBuffer(bytes) ? bytes.toString("base64") : bytes === undefined ? null : false,
        target: installedLauncher(process.argv[2]),
      }))
    `,
        join(build, "reader.node"),
        number,
      ]),
    )
  }
  const encoded = original.toString("base64")
  assert.deepEqual(inspect(), { link: encoded, target: true })
  launcherFile("1.2.3")
  assert.equal(inspect("1.2.3").target, true)
  for (const invalid of ["1.0", "1.2.3-rc.1", "1.2.3-beta.x", `${"1".repeat(93)}.2.3`]) {
    launcherFile(invalid)
    assert.equal(inspect(invalid).target, false)
  }
  const alternate = join(root, "alternate")
  for (const file of [link, target]) {
    linkSync(file, alternate)
    assert.deepEqual(inspect(), { link: file === link ? null : encoded, target: file !== target })
    rmSync(alternate)
  }
  mkdirSync(redirected)
  copyFileSync(link, join(redirected, basename(link)))
  assert.equal(inspect().link, null)
  rmSync(redirected, { recursive: true })

  renameSync(link, join(programs, "OMP DESKTOP.LNK"))
  assert.equal(inspect().link, null)
  renameSync(join(programs, "OMP DESKTOP.LNK"), link)
  writeFileSync(link, Buffer.alloc(65_537))
  assert.equal(inspect().link, null)
  writeFileSync(link, Buffer.alloc(65_536, 1))
  assert.equal(inspect().link, Buffer.alloc(65_536, 1).toString("base64"))
  writeFileSync(link, original)
  for (const dir of [roaming, local]) {
    renameSync(dir, alternate)
    symlinkSync(alternate, dir, "junction")
    assert.deepEqual(inspect(), { link: dir === roaming ? null : encoded, target: dir !== local })
    rmSync(dir)
    renameSync(alternate, dir)
  }
  rmSync(link)
  rmSync(target)
  assert.deepEqual(inspect(), { link: null, target: false })
})

test("이름이 다른 호스트에서 실제 부모·실행 경로와 환경 변수에 의존하지 않는 로컬 폴더만 반환한다", (t) => {
  const script = `
    const owner = require(process.argv[1])
    const fs = require('node:fs')
    const input = Buffer.alloc(4)
    if (fs.readSync(0, input) !== 4 || input.toString() !== 'PING') process.exit(10)
    fs.writeSync(1, JSON.stringify(owner))
  `
  const info = JSON.parse(run(t, host, ["-e", script, addon], { input: "PING" }))
  assert.deepEqual(Object.keys(info).sort(), ["local", "own", "path", "pid"])
  assert.equal(info.pid, process.pid)
  assert.ok(info.own === host)
  assert.ok(info.path === process.execPath)
  assert.ok(info.local === process.env.LOCALAPPDATA)
})

test("직접 소유한 최상위 창 하나에만 복원 표시를 등록하고 같은 핸들로 해제한다", (t) => {
  writeFileSync(join(build, "windows.c"), windows)
  compile(build, "gcc.exe", [
    "-shared",
    "-m64",
    "-I",
    headers.include_dir,
    "-o",
    "windows.node",
    "windows.c",
  ])
  const script = `
    const assert = require('node:assert/strict')
    const { spawnSync } = require('node:child_process')
    const { mainWindow } = require(process.argv[1])
    function snapshot() {
      delete require.cache[process.argv[2]]
      return require(process.argv[2])
    }
    const handles = snapshot()
    const main = handles.subarray(0, 8)
    const other = handles.subarray(8, 16)
    for (const invalid of [null, {}, 1, new Uint8Array(main), Buffer.alloc(8),
        main.subarray(0, 7), handles, handles.subarray(16, 24), handles.subarray(24, 32)]) {
      assert.equal(mainWindow(invalid, true), false)
    }
    assert.equal(mainWindow(main), false)
    assert.equal(mainWindow(main, 1), false)
    const foreign = spawnSync(process.execPath, ['-e',
      "const {mainWindow} = require(process.argv[1]); process.exit(mainWindow(Buffer.from(process.argv[2], 'hex'), true) === false ? 0 : 1)",
      process.argv[1], main.toString('hex')], { input: 'PING', windowsHide: true, timeout: 3000 })
    assert.equal(foreign.status, 0)
    assert.equal(snapshot().readBigUInt64LE(32), 0n)
    assert.equal(mainWindow(main, true), true)
    assert.equal(mainWindow(other, false), false)
    assert.equal(mainWindow(other, true), false)
    const marked = snapshot()
    assert.equal(marked.readBigUInt64LE(32), BigInt(process.pid))
    assert.equal(marked.readBigUInt64LE(40), BigInt(process.pid))
    assert.equal(mainWindow(main, false), true)
    assert.equal(snapshot().readBigUInt64LE(32), 0n)
    assert.equal(mainWindow(main, false), false)
  `
  run(t, host, ["-e", script, addon, join(build, "windows.node")], { input: "PING" })
})

const windows = `
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <node_api.h>

NAPI_MODULE_INIT() {
    static HWND main, other, owned, child;
    const WCHAR *key = L"OMPDesktop.MainWindow";
    if (!main) {
        main = CreateWindowW(L"STATIC", L"", WS_POPUP, 0,0,1,1, NULL, NULL, NULL, NULL);
        other = CreateWindowW(L"STATIC", L"", WS_POPUP, 0,0,1,1, NULL, NULL, NULL, NULL);
        owned = CreateWindowW(L"STATIC", L"", WS_POPUP, 0,0,1,1, main, NULL, NULL, NULL);
        child = CreateWindowW(L"STATIC", L"", WS_CHILD, 0,0,1,1, main, NULL, NULL, NULL);
        if (!main || !other || !owned || !child ||
                !SetPropW(other, key, (HANDLE)(ULONG_PTR)GetCurrentProcessId())) ExitProcess(60);
    }
    HANDLE state[] = { main, other, owned, child, GetPropW(main, key), GetPropW(other, key) };
    __typeof__(&napi_create_buffer_copy) copy = (void *)GetProcAddress(
        GetModuleHandleW(NULL), "napi_create_buffer_copy");
    if (!copy || copy(env, sizeof(state), state, NULL, &exports) != napi_ok) ExitProcess(61);
    return exports;
}`

test("컴파일러 코드 페이지 밖의 출력 경로에도 완성된 모듈만 게시한다", async (t) => {
  const dir = mkdtempSync(join(fixture(t), "설치 시험-Ꭰ-"))
  const file = await buildOwner(dir)
  assert.deepEqual(readdirSync(dir), ["owner.node"])
  assert.deepEqual(readFileSync(file), readFileSync(addon))
})
test("기존 모듈을 덮어쓰거나 빌드 중간 파일을 남기지 않는다", async (t) => {
  const dir = fixture(t)
  const target = join(dir, "owner.node")
  writeFileSync(target, "existing")
  await assert.rejects(buildOwner(dir))
  assert.deepEqual(readdirSync(dir), ["owner.node"])
  assert.equal(readFileSync(target, "utf8"), "existing")
})

const rejected = `
  try { require(process.argv[1]); process.exitCode = 11 }
  catch (error) { if (error.code !== 'ERR_STARTUP_OWNER') throw error }
`

test("표준 입력 또는 출력이 파이프가 아니면 시작하지 않는다", (t) => {
  for (const stdio of [
    ["ignore", "pipe", "pipe"],
    ["pipe", "ignore", "pipe"],
  ]) {
    run(t, host, ["-e", rejected, addon], { stdio })
  }
})

test("직접 부모가 아닌 상위 프로세스의 파이프를 전달해도 시작하지 않는다", (t) => {
  const relay = `
    const result = require('node:child_process').spawnSync(process.execPath,
      ['-e', ${JSON.stringify(rejected)}, process.argv[1]],
      { stdio: ['inherit', 'inherit', 'pipe'], timeout: 3000, windowsHide: true })
    process.exit(result.status ?? 12)
  `
  run(t, host, ["-e", relay, addon], { input: "PING" })
})

test("하드 링크로 중복된 호스트를 거부한다", (t) => {
  const alias = join(fixture(t), "alternate.exe")
  linkSync(host, alias)
  run(t, alias, ["-e", rejected, addon], { input: "PING" })
})

test("정션을 통한 호스트 실행 경로를 거부한다", (t) => {
  const alias = join(fixture(t), "indirect")
  symlinkSync(build, alias, "junction")
  run(t, join(alias, basename(host)), ["-e", rejected, addon], { input: "PING" })
})

test("정션을 통해 실행된 직접 부모도 거부한다", (t) => {
  const alias = join(fixture(t), "indirect")
  symlinkSync(build, alias, "junction")
  const relay = `
    const result = require('node:child_process').spawnSync(process.argv[1],
      ['-e', ${JSON.stringify(rejected)}, process.argv[2]],
      { input: 'PING', timeout: 3000, windowsHide: true })
    process.exit(result.status ?? 12)
  `
  run(t, join(alias, basename(host)), ["-e", relay, host, addon])
})

test("x86 부모가 제공한 익명 파이프는 거부한다", (t) => {
  const cwd = fixture(t)
  const exe = join(cwd, "Launcher.exe")
  const script = join(cwd, "reject.cjs")
  writeFileSync(join(cwd, "Launcher.cs"), launcher)
  writeFileSync(
    script,
    `
    process.argv[1] = ${JSON.stringify(addon)}
    ${rejected}
    process.stdout.write(process.ppid + ':PONG')
  `,
  )
  compile(build, compiler, ["/nologo", "/platform:x86", `/out:${exe}`, join(cwd, "Launcher.cs")])
  const output = run(t, exe, [host, script], { observeOwner: true })
  assert.match(output, /^enter=\d+\r?\nchild=\d+\r?\nping=\d+\r?\nexit=\d+\r?\npong=\d+\r?\n$/)
})

test("익명 통신은 계속 작동하되 핸들 상속을 끊고 손자의 갱신 메시지는 전달하지 않는다", (t) => {
  writeFileSync(join(build, "Launcher.cs"), launcher)
  writeFileSync(join(build, "flags.c"), flags)
  writeFileSync(join(build, "startup.cjs"), startup)
  compile(build, compiler, ["/nologo", "/platform:x64", `/out:${parent}`, "Launcher.cs"])
  compile(build, "gcc.exe", ["-shared", "-m64", "-o", "flags.node", "flags.c"])
  run(t, parent, [host, join(build, "startup.cjs")])
})

const launcher = String.raw`
using System;
using System.Diagnostics;

class Launcher {
    static void Mark(string phase) {
        if (IntPtr.Size == 4) Console.WriteLine(phase + "=" + clock.ElapsedMilliseconds);
    }
    static readonly Stopwatch clock = Stopwatch.StartNew();

    static int Main(string[] args) {
        Mark("enter");
        var start = new ProcessStartInfo(args[0], "\"" + args[1] + "\"") {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        using (var child = Process.Start(start)) {
            Mark("child");
            child.StandardInput.Write("PING");
            child.StandardInput.Flush();
            Mark("ping");
            if (!child.WaitForExit(5000)) { child.Kill(); child.WaitForExit(); return 20; }
            Mark("exit");
            if (child.ExitCode != 0) {
                Console.Error.Write(child.StandardError.ReadToEnd());
                return child.ExitCode;
            }
            if (child.StandardOutput.ReadToEnd() != Process.GetCurrentProcess().Id + ":PONG") return 21;
            Mark("pong");
            return 0;
        }
    }
}`

const flags = `
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
__declspec(dllexport) void *napi_register_module_v1(void *env, void *exports) {
    // Node can clear these itself before loading the first module. Exercise
    // the inherited state explicitly on the real redirected OS handles.
    static int initialized;
    for (int fd = 0; fd <= 2; ++fd) {
        HANDLE h = GetStdHandle(STD_INPUT_HANDLE - fd);
        DWORD flags;
        if (!initialized) {
            if (!SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) ExitProcess(30 + fd);
        } else if (!GetHandleInformation(h, &flags) || flags & HANDLE_FLAG_INHERIT) {
            ExitProcess(40 + fd);
        }
    }
    initialized = 1;
    return exports;
}`

const startup = `
  require('./flags.node')
  delete require.cache[require.resolve('./flags.node')]
  const owner = require('./owner.node')
  require('./flags.node')
  const fs = require('node:fs')
  const { spawnSync } = require('node:child_process')
  const input = Buffer.alloc(4)
  if (fs.readSync(0, input) !== 4 || input.toString() !== 'PING') process.exit(50)
  const forgery = spawnSync(process.execPath, ['-e', 'process.stdout.write("UPDATE")'],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true, encoding: 'utf8' })
  if (forgery.status !== 0 || forgery.stdout !== 'UPDATE') process.exit(51)
  fs.writeSync(1, owner.pid + ':PONG')
`
