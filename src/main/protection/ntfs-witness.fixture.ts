import { spawnSync } from "node:child_process"
import { join, resolve } from "node:path"

// Windows libuv가 생략한 홈·계정·검색 경로를 부모에서 다시 채우지 않도록 한다.
export function witnessEnv(dir: string) {
  const SystemRoot = process.env.SystemRoot as string
  return {
    SystemRoot,
    WINDIR: SystemRoot,
    SYSTEMDRIVE: SystemRoot.slice(0, 2),
    PATH: join(SystemRoot, "System32"),
    LOGONSERVER: "",
    USERNAME: "",
    USERDOMAIN: "",
    HOMEDRIVE: "",
    HOMEPATH: "",
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TEMP: dir,
    TMP: dir,
  }
}

export function compileWitness(
  base: string,
  source:
    | "ModelRoleFilePolicy"
    | "ObjectFilePolicy"
    | "PublicationInheritance"
    | "IndexShareReader",
) {
  const env = witnessEnv(base)
  const compiler = join(env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  const helper = join(base, `${source}.exe`)
  const options = {
    cwd: base,
    env,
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
