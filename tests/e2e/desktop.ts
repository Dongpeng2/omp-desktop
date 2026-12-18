import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test as base } from "@playwright/test"
import { type ElectronApplication, _electron as electron } from "playwright"

export function desktopOptions(home: string, lang: string, env: NodeJS.ProcessEnv, scale?: number) {
  const system = process.env.SystemRoot ?? "C:\\Windows"
  const profile = join(home, "profile")
  const agent = join(profile, ".omp", "agent")
  return {
    args: [
      ".",
      `--user-data-dir=${home}`,
      `--lang=${lang}`,
      ...(scale ? [`--force-device-scale-factor=${scale}`] : []),
    ],
    env: {
      SystemRoot: system,
      WINDIR: system,
      PATH: join(system, "System32"),
      USERPROFILE: profile,
      HOME: profile,
      PI_CODING_AGENT_DIR: agent,
      HOMEDRIVE: profile.slice(0, 2),
      HOMEPATH: profile.slice(2),
      APPDATA: join(profile, "roaming"),
      LOCALAPPDATA: join(profile, "local"),
      TEMP: home,
      TMP: home,
      TMPDIR: home,
      NODE_ENV: "test",
      BUN_ENV: "test",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "localhost,127.0.0.1",
      ...env,
    },
  }
}

type DesktopFolders = { home: string; project?: string; inUse: boolean }

export const test = base.extend<{
  folders: DesktopFolders
  home: string
  project: string
  launch: (
    lang?: string,
    env?: Record<string, string>,
    scale?: number,
    observe?: "network",
  ) => Promise<ElectronApplication>
}>({
  folders: async ({ browserName }, use) => {
    const home = await mkdtemp(join(await realpath(tmpdir()), `omp-desktop-${browserName}-`))
    const folders: DesktopFolders = { home, inUse: false }
    try {
      await use(folders)
    } finally {
      // Playwright는 실행기 정리가 실패해도 다음 fixture를 정리한다.
      if (!folders.inUse) {
        try {
          if (folders.project)
            await rm(folders.project, { recursive: true, force: true, maxRetries: 5 })
        } finally {
          await rm(home, { recursive: true, force: true, maxRetries: 5 })
        }
      }
    }
  },
  home: async ({ folders }, use) => use(folders.home),
  project: async ({ folders }, use) => {
    folders.project = await mkdtemp(join(folders.home, "..", "편집 작업-"))
    await use(folders.project)
  },
  launch: async ({ home, folders }, use, info) => {
    let app: ElectronApplication | undefined
    let stopping = false
    let pending: Promise<ElectronApplication | undefined> | undefined
    // 본문 만료로 정리가 먼저 시작돼도 생성한 자식은 실행기가 인계받아 닫는다.
    async function acquire(options: ReturnType<typeof desktopOptions>, observe?: "network") {
      await app?.close()
      if (observe === "network") {
        // CJS 파일을 바로 열면 app.getVersion()이 Electron 버전으로 바뀐다.
        const dir = join(home, "app")
        const { name, productName, version, main } = JSON.parse(
          await readFile("package.json", "utf8"),
        )
        await mkdir(dir)
        await writeFile(
          join(dir, "package.json"),
          JSON.stringify({ name, productName, version, main: "index.cjs" }),
        )
        await writeFile(
          join(dir, "index.cjs"),
          [resolve("tests/e2e/network.cjs"), resolve(main)]
            .map((file) => `require(${JSON.stringify(file)})`)
            .join("\n"),
        )
        options.args[0] = dir
      }
      if (stopping) return
      const current = await electron.launch(options)
      app = current
      current.once("close", () => {
        if (app === current) app = undefined
      })
      return current
    }
    // 실패한 흐름은 자식 프로세스나 응답하지 않은 확인창을 남길 수 있다.
    async function closeFailed(current: ElectronApplication) {
      const child = current.process()
      const running = () => app === current && child.exitCode === null && child.signalCode === null
      if (!running()) return
      let pid: number
      try {
        pid = await current.evaluate(() => process.pid)
      } catch (error) {
        if (!running()) return
        throw error
      }
      if (!running()) return
      const closing = current.waitForEvent("close")
      process.kill(pid, "SIGKILL")
      await closing
    }
    try {
      await mkdir(join(home, "profile", ".omp", "agent"), { recursive: true })
      folders.inUse = true
      await use(async (lang = "ko", env = {}, scale, observe) => {
        if (stopping || pending) throw Error("앱을 실행할 수 없는 상태입니다.")
        pending = acquire(desktopOptions(home, lang, env, scale), observe)
        const current = await pending
        pending = undefined
        if (stopping || !current) throw Error("앱을 실행하던 시험이 종료됐습니다.")
        const page = await current.firstWindow()
        await page.waitForLoadState("domcontentloaded")
        // Playwright의 기본 라이트 강제 설정 대신 실제 Electron 테마를 사용한다.
        await page.emulateMedia({ colorScheme: null })
        return current
      })
    } finally {
      stopping = true
      try {
        await pending
      } finally {
        if (app && info.status !== info.expectedStatus) await closeFailed(app)
        else await app?.close()
      }
      folders.inUse = false
    }
  },
})
export { expect } from "@playwright/test"
