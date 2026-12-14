import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { constants, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { installer } from "../installer.mjs"

const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"
const makensis = process.env.MAKENSIS
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 })
const version = "1.0.0-beta.1"

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp-first-"))
  t.after(() => rm(root, { recursive: true }))
  const scope = `OMPDesktop-Test-${randomBytes(16).toString("hex")}`
  const testRoot = join(root, "시험 사용자")
  const output = join(root, "output")
  const sid = execFileSync("C:\\Windows\\System32\\whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    timeout: 5000,
  }).match(/S-1-[0-9-]+/)[0]
  execFileSync(
    "C:\\Windows\\System32\\icacls.exe",
    [root, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(F)`],
    { timeout: 5000 },
  )
  await mkdir(testRoot)
  // Elevated Windows runners otherwise create fixtures owned by BUILTIN\Administrators.
  execFileSync("C:\\Windows\\System32\\icacls.exe", [testRoot, "/setowner", `*${sid}`], {
    timeout: 5000,
  })
  await mkdir(output)
  const file = join(root, `OMP-Desktop-${version}-Installed-x64.exe`)
  await writeFile(join(root, "Sample.cs"), "class Sample { static int Main() { return 0; } }")
  execFileSync(csc, ["/nologo", "/platform:x64", `/out:${file}`, "Sample.cs"], {
    cwd: root,
    timeout: 5000,
  })
  const pe = await readFile(file)
  async function seal(target) {
    const metadata = Buffer.from(
      `\nOMP-LAUNCHER-1 ${scope} ${target} ${version} ${"a".repeat(64)}\n`,
    )
    const length = Buffer.alloc(4)
    length.writeUInt32LE(metadata.length)
    const body = Buffer.concat([pe, metadata, length])
    const signature = sign("sha256", body, {
      key: privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    })
    const payload = Buffer.concat([body, signature])
    await writeFile(file, payload)
    return payload
  }
  const options = {
    file,
    output,
    version,
    scope,
    testRoot,
    makensis,
    inventoryPublicKey: publicKey,
  }
  return { options, root, seal }
}

test("R17-AC3 최초 설치 파일은 다른 대상의 서명과 서명 후 변경된 실행본을 거절한다", async (t) => {
  const { options, seal } = await fixture(t)
  await seal("Portable")
  await assert.rejects(installer(options), /launcher identity/)
  const payload = await seal("Installed")
  await assert.rejects(installer({ ...options, inventoryPublicKey: privateKey }), /public key/)
  const alias = join(options.testRoot, "alias")
  await link(options.file, alias)
  await assert.rejects(installer(options), /unsafe installer file/)
  await rm(alias)
  const junction = join(options.testRoot, "output")
  await symlink(options.output, junction, "junction")
  await assert.rejects(installer({ ...options, output: junction }), /unsafe installer path/)
  payload[512] ^= 1
  await writeFile(options.file, payload)
  await assert.rejects(installer(options), /launcher signature/)
})

test("R17-AC1 최초 배치·제거 시 겹친 경로와 바뀐 파일에 쓰지 않는다", async (t) => {
  const { root, options } = await fixture(t)
  const dir = options.testRoot
  const runner = join(root, "Probe.exe")
  const harness = `
using System;
using System.IO;
using OmpDesktop;
class Probe {
  [STAThread]
  static int Main(string[] args) {
    try {
      using (var files = new Files()) {
        string dir = args[0], path = Path.Combine(dir, "program.exe");
        files.Pin(dir);
        if (args[1] == "reserve") files.Reserve(Path.Combine(dir, "versions"));
        else if (args[1] == "remove") files.Forget(path, args[2]);
        else if (args[1] == "link") {
          using (var link = Shortcut.Create(path, args[2]))
            Console.WriteLine(Convert.ToBase64String(link.ToArray()));
        }
        else if (args[1] == "busy") {
          files.Forget(path, args[2]);
          files.ForRemoval(Path.Combine(dir, "busy"));
        }
        else using (var stream = new MemoryStream(new byte[]{97,98,99})) {
          Console.WriteLine(files.Publish(path, stream, args[1]));
          try { Directory.Move(dir, dir + ".old"); return 3; } catch (IOException) {}
        }
        files.Commit();
        return 0;
      }
    } catch (IOException error) { Console.WriteLine(error); return 2; }
  }
}`
  await writeFile(join(root, "Probe.cs"), harness)
  execFileSync(
    csc,
    [
      "/nologo",
      "/platform:x64",
      "/warnaserror+",
      "/debug",
      `/out:${runner}`,
      join(root, "Probe.cs"),
      join("native", "installer", "Files.cs"),
      join("native", "installer", "Shortcut.cs"),
    ],
    { timeout: 5000, stdio: "inherit" },
  )
  const probe = (path, ...args) =>
    execFileSync(runner, [path, ...args], { timeout: 5000, encoding: "utf8" }).trim()
  const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  const path = join(dir, "program.exe")
  const junction = join(root, "junction")
  await symlink(dir, junction, "junction")
  assert.throws(() => probe(junction, hash), { status: 2 })
  assert.throws(() => probe(dir, "0".repeat(64)), { status: 2 })
  assert.deepEqual(await readdir(dir), [])
  probe(dir, "reserve")
  assert.throws(() => probe(dir, "reserve"), { status: 2 })
  const identity = probe(dir, hash)
  assert.equal(await readFile(path, "utf8"), "abc")
  const id = `${options.scope}.Installed`
  const shortcut = Buffer.from(probe(dir, "link", id), "base64")
  assert.equal(shortcut.readUInt32LE(), 0x4c)
  assert.ok(shortcut.includes(Buffer.from(id, "utf16le")))
  assert.ok(shortcut.includes(Buffer.from("program.exe", "utf16le")))
  const busy = join(dir, "busy")
  await writeFile(busy, "do not delete")
  await chmod(busy, 0o444)
  try {
    assert.throws(() => probe(dir, "busy", identity), { status: 2 })
    assert.equal(await readFile(path, "utf8"), "abc")
    assert.equal(await readFile(busy, "utf8"), "do not delete")
  } finally {
    await chmod(busy, 0o666)
    await rm(busy)
  }
  assert.throws(() => probe(dir, hash), { status: 2 })
  const other = join(root, "other")
  await link(path, other)
  assert.throws(() => probe(dir, "remove", identity), { status: 2 })
  await rm(other)
  await rename(path, other)
  await writeFile(path, "abc")
  assert.throws(() => probe(dir, "remove", identity), { status: 2 })
  assert.equal(await readFile(path, "utf8"), "abc")
  await rm(path)
  await rename(other, path)
  await writeFile(path, "xyz")
  assert.throws(() => probe(dir, "remove", identity), { status: 2 })
  assert.equal(await readFile(path, "utf8"), "xyz")
  await writeFile(path, "abc")
  probe(dir, "remove", identity)
  assert.deepEqual(await readdir(dir), ["versions"])
})

test("R17-AC1 Setup은 시험 범위와 기존 출력 파일을 보존한다", async (t) => {
  const { options } = await fixture(t)
  await assert.rejects(installer({ ...options, scope: "OMPDesktop" }), /installer identity/)
  await assert.rejects(installer({ ...options, testRoot: undefined }), /installer identity/)
  await assert.rejects(installer({ ...options, version: "01.0.0" }), /installer identity/)
  const output = join(options.output, `OMP-Desktop-${version}-Setup-x64.exe`)
  await writeFile(output, "existing")
  await assert.rejects(installer(options), { code: "EEXIST" })
  assert.equal(await readFile(output, "utf8"), "existing")
})

test("R17-AC1 설치 없이 NSIS asInvoker 패키지의 서명된 실행본을 확인한다", {
  skip: !makensis && "MAKENSIS 절대 경로 필요",
}, async (t) => {
  const { options, seal } = await fixture(t)
  const launcher = await seal("Installed")
  const result = await installer(options)
  assert.equal(result, join(options.output, `OMP-Desktop-${version}-Setup-x64.exe`))
  const bytes = await readFile(result)
  assert.equal(bytes.readUInt16LE(), 0x5a4d)
  assert.ok(bytes.includes(Buffer.from("asInvoker")))
  assert.ok(bytes.includes(launcher))
  assert.deepEqual(await readdir(options.testRoot), [])
})
