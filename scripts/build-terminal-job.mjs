import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const windows = process.env.SystemRoot
const output = process.argv[2]
if (!windows || !output || process.platform !== "win32" || process.arch !== "x64")
  throw new Error("Windows x64 and a new output directory are required")
const framework = join(windows, "Microsoft.NET", "Framework64", "v4.0.30319")
const source = fileURLToPath(new URL("../native/terminal/TerminalJob.cs", import.meta.url))
const binary = join(resolve(output), "terminal-job.exe")
mkdirSync(dirname(binary))
try {
  execFileSync(
    join(framework, "csc.exe"),
    [
      "/nologo",
      "/noconfig",
      "/nostdlib+",
      "/target:exe",
      "/platform:x64",
      "/optimize+",
      "/warnaserror+",
      ...(process.env.OMP_TERMINAL_OBSERVATION === "1" ? ["/define:TERMINAL_OBSERVATION"] : []),
      `/reference:${join(framework, "mscorlib.dll")}`,
      `/out:${binary}`,
      source,
    ],
    {
      cwd: framework,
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
