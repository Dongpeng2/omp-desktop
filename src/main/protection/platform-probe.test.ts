import { execFileSync, spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { createInterface } from "node:readline"
import { expect, test } from "vitest"

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}

test("T10 private runner document-only diagnostic of native preconditions", async () => {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-policy-"))
  try {
    const source = join(base, "native"),
      script = join(base, "scripts", "build-mutation.mjs")
    cpSync("native", source, { recursive: true })
    mkdirSync(join(base, "scripts"))
    copyFileSync("scripts/build-mutation.mjs", script)
    const file = join(source, "Mutation.cs")
    writeFileSync(
      file,
      readFileSync(file, "utf8")
        .replace(
          "bool ok, string code)",
          "bool ok, string code, [System.Runtime.CompilerServices.CallerMemberName] string method = null, [System.Runtime.CompilerServices.CallerLineNumber] int line = 0)",
        )
        .replace(
          "if (!ok) throw new Failure(code);",
          "if (!ok) throw new Failure(code + method + line);",
        ),
    )
    const metadata = join(source, "Metadata.cs")
    writeFileSync(
      metadata,
      readFileSync(metadata, "utf8")
        .replace(
          "InheritedAcl(byte[] bytes)",
          "InheritedAcl(byte[] bytes, [System.Runtime.CompilerServices.CallerMemberName] string caller = null)",
        )
        .replace(
          'foreach (GenericAce ace in acl) Require(ace.IsInherited, "unsupported");',
          'Console.Error.Write(caller + ":" + (int)security.ControlFlags + ":");\n        foreach(GenericAce ace in acl) Console.Error.Write((int)ace.AceFlags+"."+ace.AceType+"."+((KnownAce)ace).SecurityIdentifier.IsWellKnown(WellKnownSidType.CreatorOwnerSid)+" ");\n        foreach (GenericAce ace in acl) Require(ace.IsInherited, "unsupported");',
        ),
    )
    const out = join(base, "helper"),
      data = join(base, "data"),
      staging = join(data, "checkpoint-staging"),
      objects = join(data, "checkpoint-objects")
    mkdirSync(staging, { recursive: true })
    mkdirSync(objects)
    execFileSync(process.execPath, [script, out], { windowsHide: true })
    let current = data.slice(0, 3)
    const chain = data
      .slice(3)
      .split(sep)
      .map((part) => {
        current = join(current, part)
        return identity(current)
      })
    const id = randomUUID(),
      digest = hash("sha256", "x"),
      from = join(staging, `${digest}.${id}.tmp`)
    writeFileSync(from, "x", { flag: "wx" })
    const child = spawn(join(out, "mutation.exe"), [], {
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 5000,
    })
    child.stderr.on("data", (bytes) => console.log("PROBE:acl", String(bytes)))
    const closed = once(child, "close")
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    child.stdin.write(
      `${["P1", Buffer.from(data).toString("base64"), chain.join(","), identity(staging), identity(objects), id, digest, 1, identity(from)].join(" ")}\n`,
    )
    const result = (await lines.next()).value
    console.log("PROBE:guard", result)
    child.stdin.end()
    await closed
    expect(result).toBe("READY")
    expect(readdirSync(objects)).toEqual([])
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  }
}, 25000)
