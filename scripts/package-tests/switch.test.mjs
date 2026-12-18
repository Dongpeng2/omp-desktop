import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { seal } from "../package.mjs"
import { packageImage } from "../package-image.mjs"
import { compiler } from "./native.mjs"

const run = promisify(execFile)
const source = `using System;
using System.IO;
using OmpDesktop;
class Switch {
  [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
  static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string name,uint access,uint share,IntPtr sa,uint mode,uint flags,IntPtr template);
  [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
  static extern bool DeleteFile(string name);
  static int Main(string[] args) {
    var root = Custody.PrivateDirectory(args[0], "data");
    var slot = Custody.Reserve(root,"slot");
    try { Custody.Reserve(root,"slot"); return 1; } catch (IOException) { }
    string pointer = Path.Combine(root,"selected");
    if (Custody.ReadPointer(pointer) != null) return 2;
    Custody.ReplacePointer(pointer,null,new byte[]{4, 0});
    if (Custody.ReadPointer(pointer)[0] != 4) return 3;
    string db = Path.Combine(slot,"desktop.sqlite");
    var objects = Custody.PrivateDirectory(slot,"checkpoint-objects");
    var item = Path.Combine(objects,new string('a',64));
    File.WriteAllText(db,"db");
    File.WriteAllText(item,"item");
    var acl = new System.Security.AccessControl.FileSecurity();
    using(var user = System.Security.Principal.WindowsIdentity.GetCurrent())
    foreach (var path in new[]{db,item}) {
      acl.SetOwner(user.User);
      File.SetAccessControl(path,acl);
    }
    using(var guard = new Custody()) {
        if (guard.Source(slot) != 6 || File.ReadAllText(item) != "item") return 4;
        foreach(var name in new[]{db,item}) {
          try { File.WriteAllText(name,"other"); return 5; } catch(IOException) { }
          try { File.Delete(name); return 6; } catch(IOException) { }
        }
    }
    foreach(var name in new[]{db,item,slot,objects,pointer}) {
      using(var f = CreateFile(name+":extra",0x40000000,7,IntPtr.Zero,1,0x02000000,IntPtr.Zero))
        if(f.IsInvalid) return 10;
      try {
        if(name == pointer) Custody.ReadPointer(name); else using(var guard = new Custody()) guard.Source(slot);
        return 7;
      } catch(InvalidDataException) { } catch(IOException) { }
      if (!DeleteFile(name+":extra")) return 8;
    }
    return 0;
  }
}`

test("R17-AC3 후보 자료가 준비될 때까지 원본을 잠그고 다른 스트림과 미확인 사본을 보존한다", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "omp-slot-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const exe = join(dir, "switch.exe")
  const program = join(dir, "Switch.cs")
  await writeFile(program, source)
  const options = { cwd: dir, windowsHide: true, timeout: 10000 }
  await run(
    compiler,
    [
      "/nologo",
      "/platform:x64",
      "/r:System.Security.dll",
      `/out:${exe}`,
      program,
      resolve("native/package/Custody.cs"),
    ],
    options,
  )
  const result = await run(exe, [dir], options)
  assert.equal(result.stderr, "")
})

async function launcher(directory, version, options, preparation) {
  const work = join(options.testRoot, version)
  await mkdir(work)
  const identity = { version, ...options }
  const { inventorySha256 } = await packageImage(directory, work, identity, options.inventoryKey)
  const modulus = createPublicKey(options.inventoryKey).export({ format: "jwk" }).n
  await writeFile(
    join(work, "Build.cs"),
    `namespace OmpDesktop {
       internal static class Build {
         internal const string Scope = "${options.scope}", Target = "Portable", Channel = "stable",
           Version = "${version}", TestRoot = ${JSON.stringify(options.testRoot)};
         internal static readonly byte[] Modulus = System.Convert.FromBase64String("${Buffer.from(modulus, "base64url").toString("base64")}");
       }
     }`,
  )
  await run(
    compiler,
    [
      "/nologo",
      "/platform:x64",
      "/codepage:65001",
      "/r:System.Security.dll",
      "/r:System.IO.Compression.dll",
      "/resource:image.zip,image.zip",
      "/resource:image.list,image.list",
      "/resource:image.sig,image.sig",
      "/out:launcher.exe",
      "Build.cs",
      resolve("native/package/*.cs"),
    ],
    { ...preparation, cwd: work },
  )
  return seal(join(work, "launcher.exe"), inventorySha256, identity)
}

test("R17-AC3 전송 순서를 강제하고 후보 취소 후 같은 세대에서 다시 승인할 수 있다", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp-transfer-"))
  // A failed assertion or timed-out launcher must leave the evidence intact.
  let verified = false
  t.after(async () => {
    if (verified) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const directory = join(root, "client")
  await mkdir(join(directory, "resources"), { recursive: true })
  await writeFile(join(directory, "resources/app.asar"), "transfer test")
  const preparation = {
    cwd: root,
    env: { SystemRoot: "C:\\Windows", TEMP: root, TMP: root },
    windowsHide: true,
    timeout: 10_000,
  }
  await run(
    compiler,
    [
      "/nologo",
      "/platform:x64",
      `/out:${join(directory, "OMP Desktop.exe")}`,
      resolve("scripts/package-tests/TransferClient.cs"),
    ],
    preparation,
  )
  const options = {
    scope: `OMPDesktop-Test-${randomBytes(16).toString("hex")}`,
    target: "Portable",
    channel: "stable",
    testRoot: root,
    output: root,
    privateKey: generateKeyPairSync("ed25519").privateKey,
    inventoryKey: generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey,
  }
  const current = await launcher(directory, "1.0.0", options, preparation)
  const next = await launcher(directory, "1.0.1", options, preparation)
  const execution = { ...preparation, timeout: 10_000 }
  await writeFile(join(root, "hashes"), `${next.sha256} ${next.inventorySha256}`)
  const slot = join(root, options.scope, options.target)
  async function exercise(scenario, expected, fatal = false) {
    await writeFile(join(root, "scenario"), scenario)
    await writeFile(join(root, "trace"), "")
    try {
      const result = run(current.path, [], execution)
      if (fatal) await assert.rejects(result, { code: 1 })
      else await result
    } finally {
      if ((await readdir(root)).includes("failure"))
        assert.fail(await readFile(join(root, "failure"), "utf8"))
    }
    assert.equal(await readFile(join(root, "trace"), "utf8"), expected)
    assert.deepEqual(await readdir(join(slot, "downloads")), [])
  }

  // Simulate loss after an exclusive first-slot reservation and before the selector is made durable.
  await exercise("first", "first")
  const data = join(slot, "data")
  const original = (await readdir(data))[0]
  assert.match(original, /^[a-f0-9]{32}$/)
  await rm(join(slot, "selected"))
  const marker = join(data, original, "keep")
  await writeFile(marker, "do not adopt")
  await exercise("first", "", true)
  assert.equal(await readFile(marker, "utf8"), "do not adopt")
  await rm(marker)
  await exercise("first", "first")
  assert.deepEqual(await readdir(join(data, original)), [])
  const initial = await readdir(data)
  assert.equal(initial.length, 2)

  await exercise("cancel", "restaged")
  assert.equal((await readdir(data)).filter((id) => id !== original).length, 1)
  assert.deepEqual(
    await readFile(join(slot, "versions/1.0.1/OMP-Desktop-1.0.1-Portable-x64.exe")),
    await readFile(next.path),
  )
  const pointer = await readFile(join(slot, "selected"))
  await exercise("disconnect", "pending", true)
  await exercise("fatal", "staged", true)
  assert.deepEqual(await readFile(join(slot, "selected")), pointer)
  await exercise("restart", "staged check recovered")
  assert.deepEqual(await readFile(join(slot, "selected")), pointer)

  await t.test("R17-AC3 예비 기동이 두 번 실패해도 원본 복귀·후보 보존", async () => {
    const active = initial.find((id) => id !== original)
    const probes = join(slot, "probes")
    const prior = await readdir(probes)
    assert.equal(prior.length, 1)
    const log = join(root, "partial-boots")
    await writeFile(log, "", { flag: "wx" })

    async function identity(path, directory) {
      const stat = await lstat(path, { bigint: true })
      assert.ok(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
      return `${stat.dev}:${stat.ino}`
    }

    async function snapshot(id, hasSettings) {
      assert.match(id, /^[a-f0-9]{32}$/)
      const dir = join(data, id)
      const folder = await identity(dir, true)
      assert.deepEqual(await readdir(dir), hasSettings ? ["settings.json"] : [])
      if (!hasSettings) return { folder }
      const settings = join(dir, "settings.json")
      const file = await identity(settings, false)
      return { folder, file, bytes: await readFile(settings) }
    }

    // The interrupted reservation, active slot and earlier empty probe are distinct.
    const saved = new Map()
    for (const id of [original, active, prior[0]]) saved.set(id, await snapshot(id, false))
    assert.equal(saved.size, 3)
    assert.deepEqual((await readdir(data)).sort(), [...saved.keys()].sort())
    await exercise("seed", "seed")
    const baseline = await snapshot(active, true)
    assert.equal(baseline.folder, saved.get(active).folder)
    assert.deepEqual(baseline.bytes, Buffer.from('{"original":true}'))
    saved.set(active, baseline)
    assert.ok(pointer.equals(await readFile(join(slot, "selected"))))

    // BOOT identifies the running slot, not the sealed Previous chain.
    let expected = ""
    for (let attempt = 0; attempt < 2; attempt++) {
      await exercise("partial-probe", "staged check recovered")
      assert.ok(pointer.equals(await readFile(join(slot, "selected"))))
      const entries = await readdir(data)
      const fresh = entries.filter((id) => !saved.has(id))
      assert.equal(fresh.length, 1)
      const [candidate] = fresh
      const failed = await snapshot(candidate, true)
      assert.deepEqual(failed.bytes, Buffer.from('{"partial":true}'))
      for (const [id, before] of saved) {
        assert.deepEqual(await snapshot(id, "file" in before), before)
        assert.notEqual(failed.folder, before.folder)
        assert.notEqual(failed.file, before.file)
      }
      saved.set(candidate, failed)
      prior.push(candidate)
      assert.deepEqual((await readdir(probes)).sort(), prior.sort())
      expected += `live ${active} - ${current.sha256}\ncheck ${candidate} ${active} ${next.sha256}\nrecovered ${active} - ${current.sha256}\n`
      assert.equal(await readFile(log, "utf8"), expected)
    }
    verified = true
  })
})
