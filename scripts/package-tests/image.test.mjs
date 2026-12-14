import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { constants, createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto"
import {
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
import { createInterface } from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { packageImage } from "../package-image.mjs"

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 })
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const identity = () => ({
  scope: `OMPDesktop-Test-${randomUUID().replaceAll("-", "")}`,
  target: "Portable",
  version: "1.0.0-beta.1",
  channel: "beta",
})

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp-image-"))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 2 }))
  const source = join(root, "실행 파일")
  const output = join(root, "output")
  await mkdir(join(source, "resources"), { recursive: true })
  await mkdir(output)
  await writeFile(join(source, "resources", "app.asar"), "app")
  await writeFile(join(source, "OMP Desktop.exe"), "exe")
  await writeFile(join(source, "설명.txt"), "한글")
  return { root, source, output, id: identity() }
}

test("모든 파일을 경로순으로 나열하고 정확한 인벤토리 바이트에 서명한다", async (t) => {
  const { source, output, id } = await fixture(t)
  const result = await packageImage(source, output, id, privateKey)
  assert.deepEqual((await readdir(output)).sort(), ["image.list", "image.sig", "image.zip"])
  const list = await readFile(join(output, "image.list"))
  const signature = await readFile(join(output, "image.sig"))
  assert.deepEqual(result, { inventorySha256: sha256(list), total: 12, count: 3 })
  assert.equal(
    list.toString(),
    `OMP1 ${id.scope} Portable 1.0.0-beta.1 beta win32-x64 3 12\n` +
      `${sha256("exe")} 3 T01QIERlc2t0b3AuZXhl\n` +
      `${sha256("app")} 3 cmVzb3VyY2VzL2FwcC5hc2Fy\n` +
      `${sha256("한글")} 6 ${Buffer.from("설명.txt").toString("base64")}\n`,
  )
  assert.equal(signature.length, 384)
  const options = { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }
  assert.ok(verify("sha256", list, options, signature))
})

const run = promisify(execFile)
const harness = `
using OmpDesktop;
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
class TestImage
{
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern bool CreateHardLink(string link, string target, IntPtr security);

    static void Private(string path, bool inherit)
    {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var user = WindowsIdentity.GetCurrent())
        {
            if (inherit) acl.SetOwner(user.User);
            acl.AddAccessRule(new FileSystemAccessRule(user.User, FileSystemRights.FullControl,
                inherit ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None,
                PropagationFlags.None, AccessControlType.Allow));
        }
        Directory.SetAccessControl(path, acl);
    }

    static void WritableFile(string path)
    {
        var acl = new FileSecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var user = WindowsIdentity.GetCurrent())
            acl.AddAccessRule(new FileSystemAccessRule(user.User,
                FileSystemRights.FullControl, AccessControlType.Allow));
        File.SetAccessControl(path, acl);
    }

    static void RestoreFile(string path, FileSecurity acl)
    {
        acl.SetSecurityDescriptorBinaryForm(acl.GetSecurityDescriptorBinaryForm(), AccessControlSections.Access);
        File.SetAccessControl(path, acl);
    }

    static int Main(string[] args)
    {
        if (args.Length == 0)
        {
            Console.Write(File.ReadAllText("resources/app.asar"));
            return 0;
        }
        try
        {
            if (args[0] == "init") { Private("runtime", true); return 0; }
            if (args[0] == "prefix")
            {
                string root = args[1], log = root + ".journal";
                Private(root, false);
                Private(Path.Combine(root, "resources"), false);
                File.Move(Directory.GetFiles(root, "*.txt")[0], "previous.txt");
                WritableFile(log);
                var lines = File.ReadAllLines(log);
                File.WriteAllText(log, string.Join("\\n", lines, 0, lines.Length - 2) + "\\n");
                return 0;
            }
            if (args[0] == "tamper" || args[0] == "link")
            {
                string path = Path.Combine(args[1], "resources/app.asar");
                var rights = File.GetAccessControl(path);
                WritableFile(path);
                if (args[0] == "tamper") File.WriteAllText(path, "bad");
                else if (!CreateHardLink(args[2], path, IntPtr.Zero)) return 4;
                RestoreFile(path, rights);
                return 0;
            }
            if (args[0] == "replace" || args[0] == "extra")
            {
                string root = args[1];
                var acl = Directory.GetAccessControl(root);
                Private(root, false);
                if (args[0] == "replace")
                {
                    string exe = Path.Combine(root, "OMP Desktop.exe");
                    File.Move(exe, "previous.exe");
                    File.Copy("previous.exe", exe);
                    RestoreFile(exe, File.GetAccessControl("previous.exe"));
                }
                else File.WriteAllText(Path.Combine(root, "unlisted.txt"), "keep");
                acl.SetSecurityDescriptorBinaryForm(acl.GetSecurityDescriptorBinaryForm(), AccessControlSections.Access);
                Directory.SetAccessControl(root, acl);
                return 0;
            }
            using (var zip = File.OpenRead("output/image.zip"))
            using (var image = new Image(zip, File.ReadAllBytes("output/image.list"),
                File.ReadAllBytes("output/image.sig"), Convert.FromBase64String(args[0]),
                args[1], args[2], args[3], args[4]))
            {
                Console.WriteLine(image.InventoryHash + " " + image.Total);
                if (args.Length == 5) return 0;
                string root = image.Extract(Path.GetFullPath("runtime"));
                Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(root)));
                if (args[5] == "pin") return 0;
                if (args[5] == "hold") { Console.ReadLine(); return 0; }
                var start = new ProcessStartInfo(Path.Combine(root, "OMP Desktop.exe"));
                start.WorkingDirectory = root;
                start.UseShellExecute = false;
                start.RedirectStandardOutput = true;
                using (var child = Process.Start(start))
                {
                    if (!child.WaitForExit(5000)) { child.Kill(); return 2; }
                    Console.WriteLine(child.StandardOutput.ReadToEnd());
                    if (child.ExitCode != 0) return 3;
                }
                Console.ReadLine();
            }
            return 0;
        }
        catch (Exception e) { Console.Error.Write(e.GetType().Name); return 1; }
    }
}`

async function executable(t) {
  const { source, output, root, id } = await fixture(t)
  const exe = join(source, "OMP Desktop.exe")
  const runtime = join(root, "runtime")
  await mkdir(runtime)
  await writeFile(join(root, "test.cs"), harness)
  const options = {
    cwd: root,
    windowsHide: true,
    env: { SystemRoot: "C:\\Windows", TEMP: root, TMP: root },
    timeout: 15000,
  }
  await run(
    String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
    [
      "/nologo",
      "/optimize+",
      "/platform:x64",
      "/r:System.IO.Compression.dll",
      `/out:${exe}`,
      fileURLToPath(new URL("../../native/package/Image.cs", import.meta.url)),
      "test.cs",
    ],
    options,
  )
  await run(exe, ["init"], options)
  const result = await packageImage(source, output, id, privateKey)
  const { n } = publicKey.export({ format: "jwk" })
  const modulus = Buffer.from(n, "base64url").toString("base64")
  const args = [modulus, id.scope, id.target, id.version, id.channel]
  return { exe, runtime, output, options, args, result }
}

test("CNG는 서명된 대상과 실제 압축 항목이 다르면 거절한다", async (t) => {
  const { exe, output, options, args, result } = await executable(t)
  const expected = `${result.inventorySha256} ${result.total}`
  const check = async (params = args) => (await run(exe, params, options)).stdout.trim()
  assert.equal(await check(), expected)
  for (const [i, wrong] of Object.entries([
    Buffer.alloc(384).toString("base64"),
    identity().scope,
    "Installed",
    "1.0.1-beta.1",
    "stable",
  ])) {
    await assert.rejects(check(args.with(Number(i), wrong)), { code: 1, stdout: "" })
  }
  const listPath = join(output, "image.list")
  const sigPath = join(output, "image.sig")
  const zipPath = join(output, "image.zip")
  const list = await readFile(listPath, "utf8")
  const signature = await readFile(sigPath)
  const zip = await readFile(zipPath)
  await writeFile(sigPath, signature.subarray(1))
  await assert.rejects(check(), { code: 1, stdout: "" })
  const wrongSignature = Buffer.from(signature)
  wrongSignature[0] ^= 128
  await writeFile(sigPath, wrongSignature)
  await assert.rejects(check(), { code: 1, stdout: "" })
  await writeFile(sigPath, signature)
  const central = zip.indexOf(Buffer.from("504b0102", "hex"))
  for (const i of [30, central + 38, central + 46]) {
    const corrupt = Buffer.from(zip)
    corrupt[i] ^= 1
    await writeFile(zipPath, corrupt)
    await assert.rejects(check(), { code: 1, stdout: "" })
  }
  await writeFile(zipPath, zip)
  const encoded = (name) => Buffer.from(name).toString("base64")
  const signedList = async (text) => {
    await writeFile(listPath, text)
    await writeFile(
      sigPath,
      sign("sha256", Buffer.from(text), {
        key: privateKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 32,
      }),
    )
  }
  for (const bad of ["x/../z.txt", "x/file:ads", "x/aux.test", "x/na~1.txt"]) {
    const changed = Buffer.from(zip)
    const original = Buffer.from("설명.txt")
    assert.equal(Buffer.byteLength(bad), original.length)
    Buffer.from(bad).copy(changed, zip.indexOf(original))
    Buffer.from(bad).copy(changed, zip.lastIndexOf(original))
    await writeFile(zipPath, changed)
    await signedList(list.replace(encoded("설명.txt"), encoded(bad)))
    await assert.rejects(check(), { code: 1, stdout: "" })
  }
  await writeFile(zipPath, zip)
  const changes = [
    list.replace(" 3 ", " 03 "),
    list.replace("win32-x64", "win32-arm64"),
    list.replace(/ [0-9]+\n/, " 1073741825\n"),
    list.replace(/\n./, "\nG"),
    list.replace(encoded("설명.txt"), "/w=="),
    ...[
      "../file",
      "/tmp",
      "C:file",
      "f:a",
      "a\\b",
      "CON",
      "com¹.txt",
      "NUL .txt",
      "a.",
      "a ",
      "A~1",
      "resourCes/demo",
      "omp desktop.exe",
      "resources/app.asar",
      "other.txt",
    ].map((name) => list.replace(encoded("설명.txt"), encoded(name))),
  ]
  for (const text of changes) {
    await signedList(text)
    await assert.rejects(check(), { code: 1, stdout: "" })
  }
})

const imageRoot = (stdout) => Buffer.from(stdout.split("\n")[1], "base64").toString()

test("검증 캐시를 잠그고 종료해도 같은 파일을 다시 열며 압축 해제를 반복하지 않는다", async (t) => {
  const { exe, runtime, args, options, result } = await executable(t)
  const keep = join(runtime, "기존 파일")
  await writeFile(keep, "keep")
  let image
  const process = run(exe, [...args, "extract"], options)
  const lines = createInterface({ input: process.child.stdout })[Symbol.asyncIterator]()
  try {
    const first = await lines.next()
    if (first.done) await process
    assert.equal(first.value, `${result.inventorySha256} ${result.total}`)
    const dir = await lines.next()
    if (dir.done) await process
    image = Buffer.from(dir.value, "base64").toString()
    assert.equal((await lines.next()).value, "app")
    assert.equal(await readFile(join(image, "설명.txt"), "utf8"), "한글")
    const resources = join(image, "resources")
    for (const path of [runtime, image, resources, join(resources, "app.asar")]) {
      await assert.rejects(rename(path, `${path}-moved`), { code: /EACCES|EPERM|EBUSY/ })
    }
    for (const path of ["extra.dll", "resources/x.dll", "resources/app.asar", "OMP Desktop.exe"]) {
      await assert.rejects(writeFile(join(image, path), "bad"), { code: /EACCES|EPERM|EBUSY/ })
    }
  } finally {
    process.child.stdin.end("\n")
    await process
  }
  assert.equal(await readFile(keep, "utf8"), "keep")
  const zipPath = join(options.cwd, "output/image.zip")
  const zip = await readFile(zipPath)
  // 캐시가 있으면 압축 본문을 다시 해제하지 않고 원문을 직접 재검증한다.
  zip[30 + zip.readUInt16LE(26)] = 7
  await writeFile(zipPath, zip)
  const reopened = await run(exe, [...args, "pin"], options)
  assert.equal(imageRoot(reopened.stdout), image)
  assert.equal(await readFile(join(image, "resources/app.asar"), "utf8"), "app")
  for (const path of [image, `${image}.journal`]) {
    const missing = `${path}-saved`
    await rename(path, missing)
    const before = await readdir(runtime)
    await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
    assert.deepEqual(await readdir(runtime), before)
    await rename(missing, path)
  }
  assert.equal(imageRoot((await run(exe, [...args, "pin"], options)).stdout), image)
  await run(exe, ["replace", image], options)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.deepEqual(await readFile(join(image, "OMP Desktop.exe")), await readFile(exe))
})

test("강제 종료 후 검증된 접두사만 이어 쓰고 같은 ID·길이의 원문 변조도 거부한다", async (t) => {
  const { exe, args, options } = await executable(t)
  const held = run(exe, [...args, "hold"], options)
  const lines = createInterface({ input: held.child.stdout })[Symbol.asyncIterator]()
  let image
  try {
    const first = await lines.next()
    if (first.done) await held
    const dir = await lines.next()
    if (dir.done) await held
    image = Buffer.from(dir.value, "base64").toString()
    assert.equal(imageRoot((await run(exe, [...args, "pin"], options)).stdout), image)
  } finally {
    held.child.kill()
    await assert.rejects(held, { signal: "SIGTERM" })
  }
  const pin = () => run(exe, [...args, "pin"], options)
  assert.equal(imageRoot((await pin()).stdout), image)
  await run(exe, ["prefix", image], options)
  assert.equal(imageRoot((await pin()).stdout), image)
  assert.equal(await readFile(join(image, "설명.txt"), "utf8"), "한글")
  await run(exe, ["tamper", image], options)
  await assert.rejects(pin(), { code: 1 })
  assert.equal(await readFile(join(image, "resources/app.asar"), "utf8"), "bad")
})

test("재분석 경로와 캐시 안의 목록 밖 파일을 보존하고 기동을 거절한다", async (t) => {
  const { exe, runtime, args, options } = await executable(t)
  const elsewhere = `${runtime}-other`
  await rename(runtime, elsewhere)
  await symlink(elsewhere, runtime, "junction")
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.deepEqual(await readdir(elsewhere), [])
  await rm(runtime)
  await mkdir(runtime)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.deepEqual(await readdir(runtime), [])
  await rm(runtime, { recursive: true })
  await rename(elsewhere, runtime)
  const image = imageRoot((await run(exe, [...args, "pin"], options)).stdout)
  await assert.rejects(link(join(image, "resources/app.asar"), elsewhere), { code: /EACCES|EPERM/ })
  await run(exe, ["link", image, elsewhere], options)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.equal(await readFile(elsewhere, "utf8"), "app")
  await rm(elsewhere)
  assert.equal(imageRoot((await run(exe, [...args, "pin"], options)).stdout), image)
  await run(exe, ["extra", image], options)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.equal(await readFile(join(image, "unlisted.txt"), "utf8"), "keep")
  assert.equal(await readFile(join(image, "resources/app.asar"), "utf8"), "app")
})

test("최초 해제 중 잘린 파일은 보존하고 다음 기동에서 새 슬롯을 만들지 않는다", async (t) => {
  const { exe, args, options, runtime, output } = await executable(t)
  const zipPath = join(output, "image.zip")
  const zip = await readFile(zipPath)
  const broken = Buffer.from(zip)
  broken[30 + zip.readUInt16LE(26)] = 7
  await writeFile(zipPath, broken)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  const remains = await readdir(runtime)
  assert.ok(remains.some((name) => name.endsWith(".journal")))
  await writeFile(zipPath, zip)
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
  assert.deepEqual(await readdir(runtime), remains)
})

test("압축 원문이 서명된 SHA-256과 다르면 캐시를 게시하지 않는다", async (t) => {
  const { exe, args, options, output } = await executable(t)
  const listPath = join(output, "image.list")
  const list = (await readFile(listPath, "utf8")).replace(/\n./, (first) =>
    first === "\n0" ? "\n1" : "\n0",
  )
  await writeFile(listPath, list)
  await writeFile(
    join(output, "image.sig"),
    sign("sha256", Buffer.from(list), {
      key: privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }),
  )
  await assert.rejects(run(exe, [...args, "pin"], options), { code: 1 })
})

test("빌드 트리의 하드링크·추가 스트림·정션을 정상 파일로 서명하지 않는다", async (t) => {
  const { source, root, output, id } = await fixture(t)
  const file = join(source, "설명.txt")
  const bad = join(source, "extra")
  await link(file, bad)
  await assert.rejects(packageImage(source, output, id, privateKey))
  await rm(bad)
  const other = join(root, "other")
  await mkdir(other)
  await symlink(other, bad, "junction")
  const next = join(root, "next")
  await mkdir(next)
  await assert.rejects(packageImage(source, next, id, privateKey))
  await rm(bad)
  const last = join(root, "last")
  await mkdir(last)
  await writeFile(`${file}:data`, "unlisted")
  await assert.rejects(packageImage(source, last, id, privateKey))
})
