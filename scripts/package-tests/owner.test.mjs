import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { after, before, test } from "node:test"
import headers from "node-api-headers"
import { buildOwner } from "../build-owner.mjs"

const build = mkdtempSync(join(realpathSync.native(tmpdir()), "omp owner-"))
const host = join(build, "테스트 Desktop.exe")
const addon = join(build, "owner.node")
const parent = join(build, "테스트 Launcher.exe")
const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`

function compile(file, args) {
  const result = spawnSync(file, args, {
    cwd: build,
    encoding: "utf8",
    windowsHide: true,
    timeout: 8000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
}

before(async () => {
  assert.equal(await buildOwner(build), addon)
  copyFileSync(process.execPath, host)
})

after(() => rmSync(build, { recursive: true, force: true, maxRetries: 3 }))

function fixture(t) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "omp owner run-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  return cwd
}

function run(t, file, args, options = {}) {
  const cwd = fixture(t)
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
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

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
  compile("gcc.exe", [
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
  compile(compiler, ["/nologo", "/platform:x86", `/out:${exe}`, join(cwd, "Launcher.cs")])
  run(t, exe, [host, script])
})

test("익명 통신은 계속 작동하되 핸들 상속을 끊고 손자의 갱신 메시지는 전달하지 않는다", (t) => {
  writeFileSync(join(build, "Launcher.cs"), launcher)
  writeFileSync(join(build, "flags.c"), flags)
  writeFileSync(join(build, "startup.cjs"), startup)
  compile(compiler, ["/nologo", "/platform:x64", `/out:${parent}`, "Launcher.cs"])
  compile("gcc.exe", ["-shared", "-m64", "-o", "flags.node", "flags.c"])
  run(t, parent, [host, join(build, "startup.cjs")])
})

const launcher = String.raw`
using System;
using System.Diagnostics;

class Launcher {
    static int Main(string[] args) {
        var start = new ProcessStartInfo(args[0], "\"" + args[1] + "\"") {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        using (var child = Process.Start(start)) {
            child.StandardInput.Write("PING");
            child.StandardInput.Flush();
            if (!child.WaitForExit(5000)) { child.Kill(); return 20; }
            if (child.ExitCode != 0) {
                Console.Error.Write(child.StandardError.ReadToEnd());
                return child.ExitCode;
            }
            return child.StandardOutput.ReadToEnd() == Process.GetCurrentProcess().Id + ":PONG" ? 0 : 21;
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
