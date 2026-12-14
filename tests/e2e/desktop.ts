import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test as base } from "@playwright/test"
import { type ElectronApplication, _electron as electron } from "playwright"

export const test = base.extend<{
  home: string
  launch: (lang?: string) => Promise<ElectronApplication>
}>({
  home: async ({ browserName }, use) => {
    const home = await mkdtemp(join(tmpdir(), `omp-desktop-${browserName}-`))
    try {
      await use(home)
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  launch: async ({ home }, use) => {
    let app: ElectronApplication | undefined
    try {
      await use(async (lang = "ko") => {
        await app?.close()
        app = await electron.launch({ args: [".", `--user-data-dir=${home}`, `--lang=${lang}`] })
        const page = await app.firstWindow()
        await page.waitForLoadState("domcontentloaded")
        // Playwright의 기본 라이트 강제 설정 대신 실제 Electron 테마를 사용한다.
        await page.emulateMedia({ colorScheme: null })
        return app
      })
    } finally {
      await app?.close()
    }
  },
})
export { expect } from "@playwright/test"
