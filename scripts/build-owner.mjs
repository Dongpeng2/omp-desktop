import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { link, mkdtemp, realpath, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import headers from "node-api-headers"

const compile = promisify(execFile)
const source = fileURLToPath(new URL("../native/startup/owner.c", import.meta.url))

export async function buildOwner(output) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !isAbsolute(output) ||
    (await realpath(output)) !== output
  ) {
    throw new Error("Expected a canonical Windows x64 build directory")
  }
  const target = join(output, "owner.node")
  if (existsSync(target)) throw new Error("Startup module already exists")
  const temp = await mkdtemp(join(output, ".owner-"))
  try {
    await compile(
      "gcc.exe",
      [
        "-m64",
        "-std=gnu17",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        // Keep intermediate names relative to this private cwd, even when TEMP is expanded by GCC.
        "-save-temps=obj",
        "-s",
        "-shared",
        "-static-libgcc",
        "-Wl,--no-insert-timestamp",
        "-I",
        headers.include_dir,
        source,
        "-o",
        "owner.node",
        "-lntdll",
        "-ladvapi32",
        "-lshell32",
        "-lole32",
        "-luuid",
      ],
      {
        cwd: temp,
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: temp, TMP: temp },
        windowsHide: true,
        timeout: 30_000,
      },
    )
    // Publish only a complete module. link, unlike rename, never replaces a raced target.
    await link(join(temp, "owner.node"), target)
    return target
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}
