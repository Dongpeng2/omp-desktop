import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

export const test = base.extend<{
  home: string
  launch: (
    lang?: string,
    env?: Record<string, string>,
    scale?: number,
  ) => Promise<ElectronApplication>
}>({
  home: async ({ browserName }, use) => {
    const home = await mkdtemp(join(await realpath(tmpdir()), `omp-desktop-${browserName}-`))
    try {
      await use(home)
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  launch: async ({ home }, use, info) => {
    let app: ElectronApplication | undefined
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
      await use(async (lang = "ko", env = {}, scale) => {
        await app?.close()
        const current = await electron.launch(desktopOptions(home, lang, env, scale))
        app = current
        current.once("close", () => {
          if (app === current) app = undefined
        })
        const page = await current.firstWindow()
        await page.waitForLoadState("domcontentloaded")
        // Playwright의 기본 라이트 강제 설정 대신 실제 Electron 테마를 사용한다.
        await page.emulateMedia({ colorScheme: null })
        return current
      })
    } finally {
      if (app && info.status !== info.expectedStatus) await closeFailed(app)
      else await app?.close()
    }
  },
})
export { expect } from "@playwright/test"
