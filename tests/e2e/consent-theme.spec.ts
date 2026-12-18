import { writeFile } from "node:fs/promises"
import type { Locator, Page } from "playwright"
import { button, chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

const palette = {
  light: { backgroundColor: "rgb(253, 254, 255)", color: "rgb(26, 34, 43)" },
  dark: { backgroundColor: "rgb(23, 29, 38)", color: "rgb(240, 242, 245)" },
}
type Theme = keyof typeof palette

function appearance(surface: Locator) {
  return surface.evaluate((element) => {
    const { backgroundColor, color } = getComputedStyle(element)
    return {
      backgroundColor,
      color,
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      width: innerWidth,
      height: innerHeight,
      scale: devicePixelRatio,
    }
  })
}

for (const [lang, initial, opposite, scale] of [
  ["ko", "light", "dark", 1],
  ["en", "dark", "light", 1.5],
] as const) {
  test(`R01-AC4 기본 창과 폴더 신뢰 확인창이 시스템 전환과 명시한 테마를 함께 따른다 (${lang})`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
    const app = await launch(lang, {}, scale)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }, wide) => {
      BrowserWindow.getAllWindows()[0]?.setSize(wide ? 1536 : 640, wide ? 960 : 440)
    }, ko)
    await chooseFolder(app, project)
    const add = button(page, ko ? "폴더 추가" : "Add folder")
    const main = page.getByRole("main")
    async function system(theme: Theme) {
      await app.evaluate(({ nativeTheme }, value) => {
        nativeTheme.themeSource = value
      }, theme)
      await expect.poll(() => appearance(main)).toMatchObject({ dark: theme === "dark", scale })
    }
    async function open() {
      await add.click()
      const panel = await prompt(app, ko ? "이 폴더를 신뢰할까요?" : "Trust this folder?")
      await expect(field(panel, ko ? "프로젝트 경로" : "Project path")).toHaveText(project)
      return panel
    }
    async function capture(panel: Page, name: string, native: Theme, selected?: Theme) {
      const read = () => Promise.all([appearance(main), appearance(panel.locator("html"))])
      // 새 Page에서 Playwright가 처음 제공한 색은 관찰만 하고 제품 요구로 고정하지 않는다.
      if (selected) {
        const expected = { ...palette[selected], dark: native === "dark", scale }
        await expect.poll(read).toMatchObject([expected, expected])
      }
      await expect(button(panel, ko ? "취소" : "Cancel")).toBeFocused()
      const [owner, consent] = await read()
      await writeFile(info.outputPath(`${name}.json`), JSON.stringify({ native, owner, consent }))
      await page.screenshot({ path: info.outputPath(`${name}-main.png`) })
      await panel.screenshot({ path: info.outputPath(`${name}-consent.png`) })
    }
    async function decline(panel: Page) {
      await answer(panel, ko ? "폴더 신뢰" : "Trust folder", false)
      await expect(add).toBeEnabled()
      await expect(page.getByRole("navigation")).toContainText(
        ko ? "열린 프로젝트가 없습니다." : "No open projects.",
      )
    }

    await system(initial)
    const panel = await open()
    await capture(panel, "original", initial)
    await panel.emulateMedia({ colorScheme: null })
    await capture(panel, "system", initial, initial)
    await system(opposite)
    await capture(panel, "switched", opposite, opposite)
    await decline(panel)

    await button(page, ko ? "설정" : "Settings").click()
    const theme = page.getByRole("combobox", { name: ko ? "테마" : "Theme" })
    await expect(theme).toHaveValue("system")
    await theme.selectOption(initial)
    await expect(main).toHaveCSS("background-color", palette[initial].backgroundColor)
    await page.keyboard.press("Escape")
    const next = await open()
    await next.emulateMedia({ colorScheme: null })
    await capture(next, "explicit", opposite, initial)
    await decline(next)
  })
}
