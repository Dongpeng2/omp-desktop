import { execFile } from "node:child_process"
import { dirname } from "node:path"
import { DesktopError } from "../ipc"
import type { Plumbing } from "../protection/git-index"

export function run(
  { executable, args, options }: Plumbing,
  command: string[],
  input?: string | Buffer,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  const child = execFile(
    executable,
    [...args, ...command],
    { ...options, encoding: "buffer" },
    (error, stdout, stderr) => {
      signal?.removeEventListener("abort", stop)
      const noIgnores = command[1] === "check-ignore" && error?.code === 1 && !stdout.length
      if (signal?.aborted || stderr.length || (error && !noIgnores))
        reject(new DesktopError("unsupported"))
      else resolve(stdout)
    },
  )
  // AbortError 콜백은 프로세스 종료보다 빠를 수 있어 종료까지 기다린 뒤 폴더를 정리한다.
  const stop = () => child.kill()
  signal?.addEventListener("abort", stop, { once: true })
  child.stdin?.on("error", stop).end(input)
  return promise
}

const windows = process.platform === "win32"
export const executable = windows ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git"

export function gitCommand(cwd: string) {
  return {
    executable,
    args: [
      "--no-optional-locks",
      "--no-lazy-fetch",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "submodule.recurse=false",
      "-c",
      "status.submoduleSummary=false",
      "-c",
      "credential.helper=",
    ],
    options: {
      cwd,
      shell: false as const,
      windowsHide: true as const,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        PATH: windows ? "C:\\Program Files\\Git\\cmd;C:\\Windows\\System32" : "/usr/bin:/bin",
        SystemRoot: process.env.SystemRoot,
        GIT_CEILING_DIRECTORIES: dirname(cwd),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_ALLOW_PROTOCOL: "",
        LC_ALL: "C",
      },
    },
  }
}
