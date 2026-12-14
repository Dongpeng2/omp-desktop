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
    const ps = `$me=[Security.Principal.WindowsIdentity]::GetCurrent();foreach($target in @($env:ROOT,$env:DIR,$env:FILE)){$acl=Get-Acl -LiteralPath $target; $meOwner=$acl.GetOwner([Security.Principal.SecurityIdentifier]) -eq $me.Owner; $inherit=$acl.AreAccessRulesProtected; $flags=($acl.Access|ForEach-Object {($_.AccessControlType.ToString()+'-'+[int]$_.InheritanceFlags+'-'+[int]$_.PropagationFlags+'-'+$_.IsInherited+'-'+$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).IsWellKnown([Security.Principal.WellKnownSidType]::CreatorOwnerSid))}) -join ','; Write-Output ('Owner='+$meOwner+' Protected='+$inherit+' Permissions='+$flags)}`
    const acls = execFileSync(
      join(
        process.env.SystemRoot as string,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NonInteractive", "-NoProfile", "-Command", ps],
      {
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, ROOT: data, DIR: objects, FILE: from },
      },
    )
    console.log("PROBE:policy", acls.replaceAll(/\r?\n/g, " / "))
    const child = spawn(join(out, "mutation.exe"), [], {
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 5000,
    })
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
