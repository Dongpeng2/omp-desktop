import { spawnSync } from "node:child_process"
import { join, resolve } from "node:path"

export function compileWitness(
  base: string,
  source: "ModelRoleFilePolicy" | "ObjectFilePolicy" | "PublicationInheritance",
) {
  const SystemRoot = process.env.SystemRoot as string
  const compiler = join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  const helper = join(base, `${source}.exe`)
  const options = {
    cwd: base,
    env: { SystemRoot, TEMP: base, TMP: base },
    windowsHide: true,
    encoding: "utf8" as const,
  }
  const start = performance.now()
  const compiled = spawnSync(
    compiler,
    [
      "/nologo",
      "/noconfig",
      "/platform:x64",
      "/codepage:65001",
      `/out:${helper}`,
      resolve("tests", `${source}.cs`),
    ],
    { ...options, timeout: 30000 },
  )
  const compileMs = Math.ceil(performance.now() - start)
  if (compiled.error || compiled.status !== 0 || compileMs >= 30000) {
    const code = compiled.stdout?.match(/\bCS\d{4}\b/)?.[0] ?? "unknown"
    throw new Error(`${source} 컴파일 실패 (${code}, ${compileMs}ms)`)
  }
  return { helper, options, start, compileMs }
}
