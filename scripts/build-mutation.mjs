import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const windows = process.env.SystemRoot
const output = process.argv[2]
const fault = process.argv[3] === "--fault-rename"
const probe = process.argv[3] === "--index-probe"
if (process.argv.length > 3 && ((!fault && !probe) || process.argv.length !== 4))
  throw new Error("Unknown build option")
if (!windows || !output || process.platform !== "win32" || process.arch !== "x64")
  throw new Error("Windows x64 and a new output directory are required")
const source = resolve(dirname(fileURLToPath(import.meta.url)), "../native")
const binary = join(resolve(output), "mutation.exe")
const files = readdirSync(source)
  .filter((name) => name.endsWith(".cs"))
  .sort()
mkdirSync(dirname(binary))
try {
  execFileSync(
    join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    [
      "/nologo",
      "/noconfig",
      "/target:exe",
      "/platform:x64",
      "/optimize+",
      "/warnaserror+",
      ...(fault ? ["/define:FAULT_AFTER_RENAME"] : []),
      ...(probe ? ["/define:INDEX_PROBE"] : []),
      "/reference:System.dll",
      "/reference:System.Core.dll",
      "/reference:System.Numerics.dll",
      "/reference:System.Security.dll",
      "/out:" + binary,
      ...files,
    ],
    {
      cwd: source,
      env: {
        SystemRoot: windows,
        WINDIR: windows,
        PATH: join(windows, "System32"),
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
      timeout: 30_000,
      stdio: "pipe",
    },
  )
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout)
  throw error
}
process.stdout.write(createHash("sha256").update(readFileSync(binary)).digest("hex"))
