import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import {
  constants,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const csc = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
const source = fileURLToPath(new URL("../../native/package/Custody.cs", import.meta.url))
const harness = String.raw`
using System;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using OmpDesktop;

class Probe {
    static void Check(bool ok, string message) {
        if (!ok) throw new Exception(message);
    }
    static void Refuse(Action action, string message) {
        try { action(); }
        catch (IOException) { return; }
        catch (UnauthorizedAccessException) { return; }
        catch (InvalidDataException) { return; }
        throw new Exception(message);
    }
    static void Directories(string root) {
        string parent = Custody.PrivateDirectory(root, "개인 자료");
        string slot = Custody.PrivateDirectory(parent, "slot");
        string keep = Path.Combine(slot, "keep");
        File.WriteAllText(keep, "old");
        Check(Custody.PrivateDirectory(parent, "slot") == slot && File.ReadAllText(keep) == "old", "reuse");
        Check(Directory.GetAccessControl(slot).AreAccessRulesProtected, "protected ACL");
        foreach (string name in new [] { "SLOT", ".", "..", "\\else", "x\\y", "x/y", "CON.txt", "COM1", "x:stream", "a.", "b " })
            Refuse(() => Custody.PrivateDirectory(parent, name), name);
        using (var custody = new Custody()) {
            custody.PinDirectory(slot);
            Refuse(() => Directory.Move(parent, parent + "2"), "ancestor moved");
            Refuse(() => Directory.Move(slot, slot + "2"), "directory moved");
        }
        Directory.Move(slot, slot + "2");
        string unsafeDir = Custody.PrivateDirectory(parent, "unsafe");
        var acl = Directory.GetAccessControl(unsafeDir);
        acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.WorldSid, null),
            FileSystemRights.Write, AccessControlType.Allow));
        Directory.SetAccessControl(unsafeDir, acl);
        Refuse(() => Custody.PrivateDirectory(parent, "unsafe"), "public ACL");
        Console.WriteLine("directories");
    }
    const string Version = "1.0.0-beta.1", Target = "Portable";
    static string scope, digest, inventory, source;
    static byte[] modulus;

    static void Launcher(string root) {
        using (var custody = new Custody()) {
            string running = System.Reflection.Assembly.GetExecutingAssembly().Location;
            Check(custody.LockLauncher(running, modulus, scope, Target, Version, null, null) == digest, "bootstrap hash");
            Check(custody.LockLauncher(source, modulus, scope, Target, Version, digest, inventory) == digest, "approved hash");
            Refuse(() => File.Delete(source), "delete");
            Refuse(() => File.WriteAllText(source, "x"), "write");
            Refuse(() => Directory.Move(Path.GetDirectoryName(source), source + "2"), "source moved");
            Refuse(() => custody.LockLauncher(source, modulus, scope, Target, Version, null, inventory), "half approval");
            Refuse(() => custody.LockLauncher(source, modulus, scope, Target, Version, digest, null), "missing inventory");
            Refuse(() => custody.LockLauncher(source, modulus, scope, Target, Version, inventory, digest), "wrong digests");
            Refuse(() => custody.LockLauncher(source, modulus, "OMPDesktop", Target, Version, null, null), "scope");
            Refuse(() => custody.LockLauncher(source, modulus, scope, "Installed", Version, null, null), "target");
            Refuse(() => custody.LockLauncher(source, modulus, scope, Target, "1.0.0", null, null), "version");
            foreach (string name in new [] { "changed", "damaged", "salt", "not-pe", "bounds", "link", "other-link", "alias\\stage.exe", "source\\STAGE.exe", "source\\stage.exe:ads", "source\\..\\source\\stage.exe" })
                Refuse(() => custody.LockLauncher(Path.Combine(root, name), modulus, scope, Target, Version, null, null), name);
            Refuse(() => custody.LockLauncher(Path.Combine(root, "invalid"), modulus, scope, Target, "1.0.0-beta.01", null, null), "invalid beta");
        }
        using (File.Open(source, FileMode.Open, FileAccess.Write, FileShare.ReadWrite))
        using (var custody = new Custody())
            Refuse(() => custody.LockLauncher(source, modulus, scope, Target, Version, digest, inventory), "active writer");
        Console.WriteLine("launcher");
    }

    static void Download(string root) {
        string downloads = Custody.PrivateDirectory(root, "downloads");
        string name = "81dc96b6-03cf-40de-8718-22cff2391e68.download";
        string path = Path.Combine(downloads, name);
        string prior = Path.Combine(downloads, Guid.NewGuid() + ".download");
        File.WriteAllText(prior, "keep");
        uint volume;
        ulong number;
        using (var pins = new Custody()) {
            foreach (string invalid in new [] { name.ToUpperInvariant(), name.Replace("-4", "-5"),
                name.Replace("-8", "-c"), name + ":data", name + "\n", "..\\" + name })
                Refuse(() => pins.PrepareDownload(downloads + "\\" + invalid, out volume, out number), invalid);
            var nested = Custody.PrivateDirectory(downloads, "nested");
            Refuse(() => pins.PrepareDownload(Path.Combine(nested, name), out volume, out number), "nested");
            Refuse(() => pins.PrepareDownload(Path.Combine(root, "source", "downloads", name), out volume, out number), "junction");
            Refuse(() => pins.PrepareDownload(prior, out volume, out number), "existing");
            pins.PrepareDownload(path, out volume, out number);
            Check(File.GetAccessControl(path).AreAccessRulesProtected, "private download");
            Refuse(() => Directory.Move(downloads, downloads + "2"), "downloads moved");
            Refuse(() => File.Move(path, path + "2"), "download moved");
            Refuse(() => File.Delete(path), "download deleted");
            Refuse(() => pins.PrepareDownload(Path.Combine(downloads, Guid.NewGuid() + ".download"),
                out volume, out number), "second download");
            using (var other = new Custody())
                Refuse(() => other.PrepareDownload(path, out volume, out number), "collision");
            using (var file = File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete)) {
                Check(file.Length == 0, "not empty");
                file.WriteByte(1);
            }
        }
        Check(Directory.GetFiles(downloads).Single() == prior && File.ReadAllText(prior) == "keep", "rollback");

        string target = Custody.PrivateDirectory(root, "version");
        string exe = "OMP-Desktop-" + Version + "-Portable-x64.exe";
        byte[] signed = File.ReadAllBytes(source);
        using (var pins = new Custody()) {
            pins.PrepareDownload(path, out volume, out number);
            using (var file = File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete)) {
                file.Write(signed, 0, signed.Length);
                file.Flush(true);
                Refuse(() => pins.LockLauncher(path, modulus, scope, Target, Version, digest, inventory), "active download writer");
                Refuse(() => pins.Publish(path, target, exe, modulus, scope, Target, Version, digest, inventory), "publish with writer");
            }
            using (var other = new Custody())
                Refuse(() => other.LockLauncher(path, modulus, scope, Target, Version, digest, inventory), "foreign lock");
            Check(pins.LockLauncher(path, modulus, scope, Target, Version, digest, inventory) == digest, "staged hash");
            Refuse(() => File.Open(path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete).Dispose(), "late writer");
            string published = pins.Publish(path, target, exe, modulus, scope, Target, Version, digest, inventory);
            Refuse(() => File.Delete(published), "published file unlocked");
        }
        Check(!File.Exists(path) && File.ReadAllBytes(Path.Combine(target, exe)).SequenceEqual(signed), "published copy");
        Check(CreateHardLink(path, prior, IntPtr.Zero), "download hard link fixture");
        using (var pins = new Custody())
            Refuse(() => pins.PrepareDownload(path, out volume, out number), "hard link collision");
        Check(File.ReadAllText(prior) == "keep" && File.ReadAllText(path) == "keep", "keep both links");
        Console.WriteLine("download");
    }

    static void Publish(string root) {
        string name = "OMP-Desktop-" + Version + "-Portable-x64.exe";
        string target = Custody.PrivateDirectory(root, "업데이트");
        string path = Path.Combine(target, name);
        string old = Path.Combine(target, "OMP-Desktop-1.0.0-beta.0-Portable-x64.exe");
        File.WriteAllText(old, "old");
        using (var custody = new Custody()) {
            Refuse(() => custody.Publish(source, target, "bad.exe", modulus, scope, Target, Version, digest, inventory), "name");
            Refuse(() => custody.Publish(source, target, name, modulus, scope, Target, Version, null, null), "unapproved");
            Refuse(() => custody.Publish(Path.Combine(root, "changed"), target, name, modulus, scope, Target, Version, digest, inventory), "tamper");
            Refuse(() => custody.Publish(source, Path.Combine(root, "개인 자료", "unsafe"), name, modulus, scope, Target, Version, digest, inventory), "unsafe parent");
            Check(!File.Exists(path), "published invalid");
            File.WriteAllText(path, "unrelated");
            Refuse(() => custody.Publish(source, target, name, modulus, scope, Target, Version, digest, inventory), "overwrite");
            Check(File.ReadAllText(path) == "unrelated" && Directory.GetFiles(target).Length == 2, "existing file");
            File.Move(path, path + ".keep");
            Check(custody.Publish(source, target, name, modulus, scope, Target, Version, digest, inventory) == path, "publication");
            Refuse(() => File.WriteAllText(path, "x"), "published write");
            Refuse(() => File.Delete(path), "published delete");
            Refuse(() => Directory.Move(target, target + "2"), "target moved");
            Check(File.ReadAllText(old) == "old" && File.GetAccessControl(path).AreAccessRulesProtected, "preservation");
            Check(custody.LockLauncher(path, modulus, scope, Target, Version, digest, inventory) == digest, "published bytes");
        }
        File.Move(path, path + ".moved");
        Console.WriteLine("publish");
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool CreateHardLink(string link, string existing, IntPtr attributes);

    static void Pointer(string root) {
        string parent = Custody.PrivateDirectory(root, "슬롯");
        string path = Path.Combine(parent, "active");
        byte[] old = { 1, 0, 2, 255 }, next = { 2, 0, 3, 255, 4 };
        Refuse(() => Custody.ReplacePointer(path, old, next), "missing");
        Refuse(() => Custody.ReplacePointer(path, null, new byte[65537]), "size");
        Refuse(() => Custody.ReplacePointer(path + ":data", null, next), "stream");
        Refuse(() => Custody.ReplacePointer(path + "\ud800", null, next), "malformed UTF-16");
        Check(!File.Exists(path), "created on failure");
        Custody.ReplacePointer(path, null, old);
        Check(File.GetAccessControl(path).AreAccessRulesProtected, "private pointer");
        Refuse(() => Custody.ReplacePointer(path, null, next), "no replace");
        Refuse(() => Custody.ReplacePointer(path, new byte[] { 1, 0, 2, 254 }, next), "stale");
        Refuse(() => Custody.ReplacePointer(path, old, new byte[65537]), "oversize");
        Refuse(() => Custody.ReplacePointer(Path.Combine(parent, "ACTIVE"), old, next), "alias");
        using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            Refuse(() => Custody.ReplacePointer(path, old, next), "external reader");
        using (File.Open(path, FileMode.Open, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
            Refuse(() => Custody.ReplacePointer(path, old, next), "external writer");
        string link = path + "-link";
        Check(CreateHardLink(link, path, IntPtr.Zero), "fixture hard link");
        Refuse(() => Custody.ReplacePointer(path, old, next), "hard link");
        File.Delete(link);
        File.SetAttributes(path, FileAttributes.ReadOnly);
        try { Refuse(() => Custody.ReplacePointer(path, old, next), "read-only"); }
        finally { File.SetAttributes(path, FileAttributes.Normal); }
        Check(File.ReadAllBytes(path).SequenceEqual(old) && Directory.GetFiles(parent).Length == 1, "prior pointer");
        using (var reader = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete)) {
            Custody.ReplacePointer(path, old, next);
            Check(reader.ReadByte() == 1 && File.ReadAllBytes(path).SequenceEqual(next), "atomic replacement");
        }
        Check(Directory.GetFiles(parent).Length == 1, "leftovers");
        Console.WriteLine("pointer");
    }

    static void Main(string[] args) {
        string root = Environment.CurrentDirectory;
        scope = args[0];
        digest = args[1];
        inventory = args[2];
        modulus = Convert.FromBase64String(args[3]);
        source = Path.Combine(root, "source", "stage.exe");
        if (args.Length == 5) {
            string path = Path.Combine(root, "downloads", args[4]);
            using (var pins = new Custody()) {
                uint volume;
                ulong number;
                pins.PrepareDownload(path, out volume, out number);
                Console.WriteLine(volume + " " + number);
                Console.ReadLine();
                Refuse(() => pins.LockLauncher(path, modulus, scope, Target, Version, digest, inventory), "injected download");
            }
            return;
        }
        Directories(root);
        Launcher(root);
        Download(root);
        Publish(root);
        Pointer(root);
    }
}`

test("전용 경로를 잠그고 서명된 실행본의 정체·내용·승인을 확인한다", {
  skip: process.platform !== "win32",
}, async (t) => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "omp-custody-")))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const options = { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true }
  const exe = join(cwd, "Probe.exe")
  writeFileSync(join(cwd, "Probe.cs"), `\uFEFF${harness}`)
  try {
    execFileSync(
      csc,
      [
        "/nologo",
        "/optimize+",
        "/platform:x64",
        "/r:System.Security.dll",
        "/r:System.Core.dll",
        source,
        "Probe.cs",
      ],
      options,
    )
  } catch (error) {
    assert.fail(error.stdout || error.message)
  }
  const scope = `OMPDesktop-Test-${randomBytes(16).toString("hex")}`
  const inventory = randomBytes(32).toString("hex")
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 })
  const modulus = Buffer.from(publicKey.export({ format: "jwk" }).n, "base64url").toString("base64")
  const pe = readFileSync(exe)
  function signed(version = "1.0.0-beta.1", image = pe, saltLength = 32, metadataLength) {
    const metadata = Buffer.from(`\nOMP-LAUNCHER-1 ${scope} Portable ${version} ${inventory}\n`)
    const length = Buffer.alloc(4)
    length.writeUInt32LE(metadataLength ?? metadata.length)
    const payload = Buffer.concat([image, metadata, length])
    const signature = sign("sha256", payload, {
      key: privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength,
    })
    return Buffer.concat([payload, signature])
  }
  const file = signed()
  const digest = createHash("sha256").update(file).digest("hex")
  const dir = join(cwd, "source")
  mkdirSync(dir)
  writeFileSync(join(dir, "stage.exe"), file)
  symlinkSync(dir, join(cwd, "alias"), "junction")
  const downloads = join(cwd, "downloads")
  symlinkSync(downloads, join(dir, "downloads"), "junction")
  writeFileSync(join(cwd, "link"), file)
  linkSync(join(cwd, "link"), join(cwd, "other-link"))
  writeFileSync(join(cwd, "invalid"), signed("1.0.0-beta.01"))
  writeFileSync(join(cwd, "salt"), signed(undefined, pe, 16))
  writeFileSync(join(cwd, "not-pe"), signed(undefined, Buffer.alloc(pe.length)))
  writeFileSync(join(cwd, "bounds"), signed(undefined, pe, 32, 0xffffffff))
  const changed = Buffer.from(file)
  changed[pe.length - 1] ^= 1
  writeFileSync(join(cwd, "changed"), changed)
  const damaged = Buffer.from(file)
  damaged[damaged.length - 1] ^= 1
  writeFileSync(join(cwd, "damaged"), damaged)
  const running = join(cwd, "signed.exe")
  writeFileSync(running, file)
  const args = [scope, digest, inventory, modulus]
  const output = execFileSync(running, args, options)
  assert.deepEqual(output.trim().split(/\r?\n/), [
    "directories",
    "launcher",
    "download",
    "publish",
    "pointer",
  ])

  const run = promisify(execFile)
  const prior = readdirSync(downloads)
  for (const mode of ["tamper", "ads", "kill"]) {
    const name = `${randomUUID()}.download`
    const path = join(downloads, name)
    const held = run(running, [...args, name], options)
    const lines = createInterface({ input: held.child.stdout })[Symbol.asyncIterator]()
    try {
      const first = await lines.next()
      if (first.done) await held
      const writer = await open(path, "r+")
      try {
        const { dev, ino, size, nlink } = await writer.stat({ bigint: true })
        assert.equal(first.value, `${dev} ${ino}`)
        assert.equal(size, 0n)
        assert.equal(nlink, 1n)
        await writer.writeFile(file)
      } finally {
        await writer.close()
      }
      if (mode === "tamper") writeFileSync(path, changed, { flag: "r+" })
      if (mode === "ads") writeFileSync(`${path}:extra`, "extra")
    } finally {
      if (mode === "kill") {
        held.child.kill()
        await assert.rejects(held, { signal: "SIGTERM" })
      } else {
        held.child.stdin.end("\n")
        await held
      }
    }
    assert.deepEqual(readdirSync(downloads), prior)
  }
})
