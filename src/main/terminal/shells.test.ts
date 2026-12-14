import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it, vi } from "vitest"
import { DesktopError } from "../ipc"
import { distributions, shell } from "./shells"

const windows = it.runIf(process.platform === "win32")

async function installedBash(cwd: string) {
  try {
    return await shell("git-bash", cwd)
  } catch (error) {
    if (error instanceof DesktopError && error.code === "unsupported") {
      const root = await realpath("\\\\?\\GLOBALROOT\\SystemRoot")
      const dir = join(root, "System32")
      const reg = join(dir, "reg.exe")
      const inspect = async (path: string) => {
        const file = await lstat(path).catch(() => undefined)
        const actual = await realpath(path).catch(() => "")
        const match = actual === path
        return {
          file: file?.isFile() ?? false,
          match,
          reason: match
            ? undefined
            : !actual
              ? "missing"
              : actual.toLowerCase() === path.toLowerCase()
                ? "case"
                : /~[0-9]/.test(actual)
                  ? "short"
                  : "different",
        }
      }
      const tool = await inspect(reg)
      const result =
        tool.match && tool.file
          ? await promisify(execFile)(
              reg,
              [
                "query",
                "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion",
                "/v",
                "ProgramFilesDir",
                "/reg:64",
              ],
              {
                env: { SystemRoot: root, PATH: dir, NoDefaultCurrentDirectoryInExePath: "1" },
                cwd: dir,
                windowsHide: true,
                timeout: 3000,
                maxBuffer: 64 * 1024,
              },
            ).then(
              ({ stdout }) => ({ code: 0, stdout }),
              (e) => ({ code: typeof e.code === "number" ? e.code : -1, stdout: "" }),
            )
          : undefined
      const parsed = /^ +ProgramFilesDir +(REG_SZ|REG_EXPAND_SZ) +([^\r\n]*)$/im.exec(
        result?.stdout ?? "",
      )
      const base = parsed?.[2] ?? ""
      const standard = /^[A-Z]:\\Program Files$/i.test(base)
      const volume = standard ? base : "C:\\Program Files"
      const paths = await Promise.all(
        ["bin/bash.exe", "usr/bin/bash.exe", "mingw64/bin/git.exe"].map((name) =>
          inspect(join(volume, "Git", name)),
        ),
      )
      const kind = parsed?.[1]
      const fixed = base === "%SystemDrive%\\Program Files"
      throw new Error(
        "Git installation checks: " +
          JSON.stringify({
            tool,
            code: result?.code,
            kind,
            length: base.length,
            standard,
            fixed,
            paths,
          }),
      )
    }
    throw error
  }
}

const key = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss"
const registration = (i: number, name: string) =>
  `${key}\\{00000000-0000-0000-0000-00000000000${i}}\r\n    DistributionName    REG_SZ    ${name}\r\n`

it("only explicit WSL registrations become launch options, with paths kept out of shell code", () => {
  const options = distributions(
    `${key}\r\n    DistributionName    REG_SZ    NotADistro\r\n` +
      registration(1, "Ubuntu-24.04") +
      registration(2, "--help") +
      registration(3, "Unsafe;Name") +
      registration(4, "Debian") +
      registration(5, "debian"),
  )
  expect(options.map(({ id }) => id)).toEqual(["wsl:Ubuntu-24.04"])
  const cwd = "D:\\한글 $(exit 41) 'work'"
  const args = options[0]?.args(cwd)
  expect(args).toEqual([
    "--distribution",
    "Ubuntu-24.04",
    "--cd",
    cwd,
    "--exec",
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    expect.not.stringContaining(cwd),
    "bash",
    "Ubuntu-24.04",
    cwd,
  ])
})

windows("CMD starts in the selected folder without inheriting launch hooks or PATH", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "terminal test "))
  try {
    await writeFile(join(cwd, "marker"), "selected")
    const root = await realpath("\\\\?\\GLOBALROOT\\SystemRoot")
    vi.stubEnv("PATH", `.;${cwd};;`)
    vi.stubEnv("ComSpec", join(cwd, "cmd.exe"))
    vi.stubEnv("SystemRoot", cwd)
    vi.stubEnv("NODE_OPTIONS", "--require=local")
    vi.stubEnv("OMP_TOKEN", "private")
    const { file, args, env } = await shell("cmd", cwd)
    expect(file).toBe(join(root, "System32", "cmd.exe"))
    expect(args).toEqual(["/d"])
    expect(env.SystemRoot).toBe(root)
    expect(env.PATH).toBe(join(root, "System32"))
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1")
    expect(env).not.toHaveProperty("OMP_TOKEN")
    expect(env).not.toHaveProperty("NODE_OPTIONS")
    const { stdout } = await promisify(execFile)(file, [...args, "/c", "type marker"], {
      cwd,
      env,
      windowsHide: true,
      timeout: 3000,
    })
    expect(stdout).toBe("selected")
  } finally {
    vi.unstubAllEnvs()
    await rm(cwd, { recursive: true, force: true })
  }
})

windows("PowerShell starts without a profile or injected module path", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "terminal ps "))
  try {
    await writeFile(join(cwd, "marker"), "selected")
    vi.stubEnv("PSModulePath", cwd)
    vi.stubEnv("ProgramFiles", cwd)
    const { file, args, env } = await shell("powershell", cwd)
    const root = await realpath("\\\\?\\GLOBALROOT\\SystemRoot")
    expect(file).toBe(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"))
    expect(args).toEqual(["-NoLogo", "-NoProfile"])
    expect(env.PSModulePath).not.toContain(cwd)
    const { stdout } = await promisify(execFile)(
      file,
      [...args, "-NonInteractive", "-Command", '[IO.File]::ReadAllText("$pwd\\marker")'],
      {
        cwd,
        env: { ...env, USERPROFILE: cwd, HOME: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd },
        windowsHide: true,
        timeout: 3000,
      },
    )
    expect(stdout.trim()).toBe("selected")
  } finally {
    vi.unstubAllEnvs()
    await rm(cwd, { recursive: true, force: true })
  }
})

windows("an alias, arbitrary path or UNC folder never selects a fallback", async () => {
  for (const id of ["pwsh", "wsl", "cmd /k", "C:\\tools\\bash.exe", "constructor"]) {
    await expect(shell(id, "C:\\")).rejects.toBeInstanceOf(DesktopError)
  }
  await expect(shell("cmd", "\\\\server\\folder")).rejects.toBeInstanceOf(DesktopError)
})

it.runIf(process.platform === "win32" && existsSync("C:\\Program Files\\Git\\bin\\bash.exe"))(
  "WSL guard fails before entering an unintended distribution",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "terminal mapping "))
    try {
      const { file, env } = await installedBash(cwd)
      const [distro] = distributions(registration(1, "Ubuntu"))
      if (!distro) throw new Error("missing distribution")
      // WSL 자체를 호출하지 않고 고정된 검증 명령만 비대화형 Bash에서 실행한다.
      await expect(
        promisify(execFile)(file, distro.args(cwd).slice(6), {
          cwd,
          env: { ...env, USERPROFILE: cwd, HOME: cwd, TEMP: cwd, WSL_DISTRO_NAME: "Debian" },
          windowsHide: true,
          timeout: 3000,
        }),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("WSL:") })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  },
)

windows("Git Bash ignores project startup scripts and a forged installation root", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "terminal git "))
  try {
    const startup = join(cwd, ".bashrc")
    await writeFile(startup, "exit 41")
    await writeFile(join(cwd, "marker"), "selected")
    vi.stubEnv("BASH_ENV", startup)
    vi.stubEnv("ENV", startup)
    vi.stubEnv("GIT_EXEC_PATH", cwd)
    vi.stubEnv("ProgramFiles", cwd)
    if (!existsSync("C:\\Program Files\\Git\\bin\\bash.exe")) {
      await expect(shell("git-bash", cwd)).rejects.toBeInstanceOf(DesktopError)
      return
    }
    const { file, args, env } = await installedBash(cwd)
    expect(file).toBe("C:\\Program Files\\Git\\bin\\bash.exe")
    expect(args).toEqual(["--noprofile", "--norc", "-i"])
    expect(env).not.toHaveProperty("GIT_EXEC_PATH")
    expect(env).not.toHaveProperty("ENV")
    expect(env).not.toHaveProperty("BASH_ENV")
    const { stdout } = await promisify(execFile)(
      file,
      [...args.slice(0, -1), "-c", 'command -v git >/dev/null && printf %s "$(<marker)"'],
      {
        cwd,
        env: { ...env, USERPROFILE: cwd, HOME: cwd, TEMP: cwd },
        windowsHide: true,
        timeout: 3000,
      },
    )
    expect(stdout).toBe("selected")
  } finally {
    vi.unstubAllEnvs()
    await rm(cwd, { recursive: true, force: true })
  }
})
