import { dirname } from "node:path"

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
