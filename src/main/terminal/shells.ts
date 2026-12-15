import { execFile } from "node:child_process"
import { lstat, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { shellName } from "../../shared/terminal"
import { DesktopError } from "../ipc"

const run = promisify(execFile)
type System = Record<string, string> & { PATH: string; SystemRoot: string }
type Candidate = {
  id: string
  name: string
  file: string
  args: (cwd: string) => string[]
  path?: string[]
}

async function system(): Promise<System> {
  if (process.platform !== "win32") throw new DesktopError("unsupported")
  // NT의 SystemRoot를 사용한다. 부모 프로세스의 환경 변수는 설치 증거가 아니다.
  const root = await realpath("\\\\?\\GLOBALROOT\\SystemRoot").catch(() => {
    throw new DesktopError("io")
  })
  const dir = join(root, "System32")
  return { SystemRoot: root, PATH: dir, NoDefaultCurrentDirectoryInExePath: "1" }
}

async function installed(path: string) {
  try {
    return (await lstat(path)).isFile() && (await realpath(path)) === path
  } catch {
    return false
  }
}

// Git for Windows 2.56 moved git.exe from mingw64 to ucrt64. Never combine installations.
export async function gitBin(root: string) {
  const current = join(root, "ucrt64", "bin")
  const previous = join(root, "mingw64", "bin")
  const modern = await installed(join(current, "git.exe"))
  if (modern === (await installed(join(previous, "git.exe")))) return
  return modern ? current : previous
}

async function registry(env: System, ...args: string[]) {
  const file = join(env.PATH, "reg.exe")
  if (!(await installed(file))) return ""
  try {
    const { stdout } = await run(file, ["query", ...args, "/reg:64"], {
      env,
      cwd: env.PATH,
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 64 * 1024,
    })
    return stdout
  } catch {
    // 조회할 수 없는 선택지는 목록과 실행 양쪽에서 제외한다.
    return ""
  }
}

const lxss = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss"

// Job 결합 후 같은 프로세스에서 실제 작업 위치를 확인한다. 인자는 스크립트에 삽입하지 않는다.
const enterWsl = `if [[ $WSL_DISTRO_NAME == "$1" ]] &&
  mapped=$(/usr/bin/wslpath -a -w .) && [[ $mapped == "$2" ]]; then
  export HISTFILE=/dev/null INPUTRC=/dev/null
  exec /bin/bash --noprofile --norc -i
fi
echo 'WSL: 배포판과 작업 폴더의 연결을 확인하세요.' >&2
exit 1`

export function distributions(output: string) {
  const names = new Map<string, string | undefined>()
  const lines = output.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith(`${lxss}\\`)) continue
    if (!/^\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}$/i.test(line.slice(lxss.length + 1))) {
      continue
    }
    const name = /^ +DistributionName +REG_SZ +([a-z\d][a-z\d._-]{0,127})$/i.exec(
      lines[index + 1] ?? "",
    )?.[1]
    if (!name) continue
    const key = name.toLowerCase()
    names.set(key, names.has(key) ? undefined : name)
  }
  const items = []
  for (const name of names.values()) {
    if (!name) continue
    items.push({
      id: `wsl:${name}`,
      name: shellName(`wsl:${name}`),
      args: (cwd: string) => [
        "--distribution",
        name,
        "--cd",
        cwd,
        "--exec",
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        enterWsl,
        "bash",
        name,
        cwd,
      ],
    })
  }
  return items
}

async function candidates(env: System, id?: string) {
  const dir = env.PATH
  const items: Candidate[] = []
  const ps = join(dir, "WindowsPowerShell", "v1.0", "powershell.exe")
  const cmd = join(dir, "cmd.exe")
  if ((id === undefined || id === "powershell") && (await installed(ps))) {
    items.push({
      id: "powershell",
      name: shellName("powershell"),
      file: ps,
      path: [dirname(ps)],
      args: () => ["-NoLogo", "-NoProfile"],
    })
  }
  if ((id === undefined || id === "cmd") && (await installed(cmd))) {
    items.push({ id: "cmd", name: shellName("cmd"), file: cmd, args: () => ["/d"] })
  }
  if (id === undefined || id === "git-bash") {
    const value = await registry(
      env,
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion",
      "/v",
      "ProgramFilesDir",
    )
    const root = /^ +ProgramFilesDir +REG_SZ +([A-Z]:\\Program Files)$/im.exec(value)?.[1]
    if (root) {
      const file = join(root, "Git", "bin", "bash.exe")
      const usr = join(root, "Git", "usr", "bin")
      const bin = await gitBin(join(root, "Git"))
      if (bin && (await installed(file)) && (await installed(join(usr, "bash.exe")))) {
        items.push({
          id: "git-bash",
          name: shellName("git-bash"),
          file,
          path: [bin, usr],
          args: () => ["--noprofile", "--norc", "-i"],
        })
      }
    }
  }
  if (id === undefined || id.startsWith("wsl:")) {
    const file = join(dir, "wsl.exe")
    if (await installed(file)) {
      const data = await registry(env, lxss, "/s", "/v", "DistributionName")
      for (const distro of distributions(data)) items.push({ ...distro, file })
    }
  }
  return items
}

export async function shells() {
  return (await candidates(await system())).map(({ id, name }) => ({ id, name }))
}

export async function shell(id: string, cwd: string) {
  // CMD는 UNC 경로에서 시작하면 Windows 폴더로 이동한다.
  if (!/^[a-z]:\\/i.test(cwd)) throw new DesktopError("unsupported")
  const env = await system()
  const selected = (await candidates(env, id)).find((item) => item.id === id)
  if (!selected) throw new DesktopError("unsupported")
  const { file, args, path } = selected
  if (path) env.PATH += `;${path.join(";")}`
  if (id === "powershell") {
    env.PSModulePath = join(dirname(file), "Modules")
  } else if (id === "git-bash") {
    env.HISTFILE = "/dev/null"
    env.INPUTRC = "/dev/null"
  }
  return { file, args: args(cwd), env }
}
