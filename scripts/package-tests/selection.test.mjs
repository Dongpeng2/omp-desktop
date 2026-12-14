import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"

const run = promisify(execFile)
const program = `
using System;
using OmpDesktop;
static class Check {
    static int Main(string[] args) {
        if (args.Length > 0) return Selection.Newer(args[0],args[1]) ? 0 : 8;
        const string owner = "OMPDesktop-Test-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var one = new Selection("1.0.0-beta.1", typeof(Check).Assembly.Location, new string('1',64), new string('2',64));
        var two = new Selection("1.0.0", one.Executable, new string('3',64), new string('4',64));
        var bytes = two.Seal(owner,"Portable",one);
        var chosen = Selection.Open(bytes, owner,"Portable");
        if (chosen.Version != "1.0.0" || chosen.Slot != two.Slot || chosen.Previous.Slot != one.Slot || chosen.Hash != two.Hash) return 2;
        if (one.Slot == two.Slot) return 3;
        try { Selection.Open(bytes, owner,"Installed"); return 4; } catch { }
        try { Selection.Open(bytes, "OMPDesktop","Portable"); return 5; } catch { }
        bytes[bytes.Length-1] ^= 1;
        try { Selection.Open(bytes, owner,"Portable"); return 6; } catch { }
        return 0;
    }
}`

test("R17-AC3·4 전환 기록을 현재 사용자·형식에 고정하고 낮거나 같은 버전을 거부한다", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "desktop-selector-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const exe = join(root, "check.exe")
  const source = join(root, "check.cs")
  await writeFile(source, program)
  await run(
    String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
    [
      "/nologo",
      "/platform:x64",
      "/r:System.Security.dll",
      `/out:${exe}`,
      source,
      resolve("native/package/Selection.cs"),
    ],
    { cwd: root, windowsHide: true, timeout: 10000 },
  )
  const check = (...args) => run(exe, args, { cwd: root, windowsHide: true, timeout: 5000 })
  await check()
  await check("1.0.0", "1.0.0-beta.20")
  await check("1.0.1-beta.1", "1.0.0")
  await check("1.0.1-beta.10", "1.0.1-beta.9")
  for (const target of ["1.0.0-beta.1", "1.0.0", "0.9.0", "1.0.1-nightly", "1.0.01", "1.0.1/old"])
    await assert.rejects(check(target, "1.0.0"), { code: 8 })
})
