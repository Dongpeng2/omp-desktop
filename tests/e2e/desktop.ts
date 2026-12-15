import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test as base } from "@playwright/test"
import { type ElectronApplication, _electron as electron } from "playwright"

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
    try {
      const system = process.env.SystemRoot ?? "C:\\Windows"
      const profile = join(home, "profile")
      const agent = join(profile, ".omp", "agent")
      await mkdir(agent, { recursive: true })
      await use(async (lang = "ko", env = {}, scale) => {
        await app?.close()
        app = await electron.launch({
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
            ...(process.env.OMP_TERMINAL_OBSERVATION === "1"
              ? { OMP_TERMINAL_OBSERVATION: "1" }
              : {}),
            BUN_ENV: "test",
            HTTP_PROXY: "http://127.0.0.1:1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            ALL_PROXY: "http://127.0.0.1:1",
            NO_PROXY: "localhost,127.0.0.1",
            ...env,
          },
        })
        if (process.env.OMP_TERMINAL_OBSERVATION === "1")
          app.on("console", (message) => {
            const note = message.text()
            if (
              /^LEASE (?:(?:closed|incomplete|recheck) (?:\d+ (?:-|\d+) [01] [01]|error)|bind-error|exit-timeout)$/.test(
                note,
              )
            )
              console.log(note)
          })
        const page = await app.firstWindow()
        await page.waitForLoadState("domcontentloaded")
        // Playwright의 기본 라이트 강제 설정 대신 실제 Electron 테마를 사용한다.
        await page.emulateMedia({ colorScheme: null })
        return app
      })
    } finally {
      // A failed flow can leave a native child or an unanswered close prompt in the isolated app.
      if (app && info.status !== info.expectedStatus && app.process().exitCode === null) {
        const closing = app.waitForEvent("close")
        process.kill(await app.evaluate(() => process.pid), "SIGKILL")
        await closing
      } else await app?.close()
    }
  },
})
export { expect } from "@playwright/test"
