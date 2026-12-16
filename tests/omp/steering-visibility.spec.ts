import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"

test("R04-AC7 한글 다크·영문 라이트에서 추가 지시 안내와 고대비 초점을 유지한다", async ({
  launch,
  ompEnv,
  workspace,
  chat,
}, info) => {
  test.setTimeout(120_000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const win = await app.browserWindow(page)
  const original = await win.evaluate((w) => w.getBounds())
  const main = page.getByRole("main")
  await button(page, "Local 세션 시작").click()
  const question = main.getByRole("textbox", { name: "메시지" })
  await question.fill("첫 질문")
  await expect(button(page, "전송")).toBeEnabled()
  await question.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.chunk(0, "처리 중인 응답")
  await expect(main).toContainText("처리 중인 응답")

  try {
    for (const ko of [true, false]) {
      const theme = ko ? "dark" : "light"
      await page.keyboard.press("Control+Comma")
      await page.getByRole("combobox", { name: "테마" }).selectOption(theme)
      if (!ko) await page.getByRole("combobox", { name: "언어" }).selectOption("en")
      const settings = page.getByRole("dialog", { name: ko ? "설정" : "Settings" })
      await expect(settings).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(settings).toHaveCount(0)
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme)
      const input = main.getByRole("textbox", { name: ko ? "메시지" : "Message", exact: true })
      const steer = button(page, ko ? "추가 지시" : "Steer")
      const hint = main.getByText(
        ko ? /^OMP는 충돌 시/ : /^OMP tells the model to prioritize steering/,
      )
      await input.fill(ko ? "추가로 확인할 내용" : "One more thing")
      await expect(steer).toBeEnabled()
      await expect(hint).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath(`${theme}-running.png`) })
      await win.evaluate((w) => w.setSize(640, 440))
      await hint.scrollIntoViewIfNeeded()
      await expect(hint).toBeInViewport({ ratio: 1 })
      await expect(input).toBeFocused()
      await page.screenshot({ path: info.outputPath(`${theme}-small.png`) })
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
      expect(
        await page.evaluate(
          () => matchMedia("(forced-colors: active) and (prefers-reduced-motion: reduce)").matches,
        ),
      ).toBe(true)
      await input.scrollIntoViewIfNeeded()
      await expect(input).toBeInViewport({ ratio: 1 })
      await expect(input).toBeFocused()
      await page.screenshot({ path: info.outputPath(`${theme}-contrast-input.png`) })
      await input.press("Tab")
      await expect(steer).toBeFocused()
      await expect(steer).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath(`${theme}-contrast-action.png`) })
      await hint.scrollIntoViewIfNeeded()
      await expect(hint).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath(`${theme}-contrast-help.png`) })
      await page.emulateMedia({ forcedColors: null, reducedMotion: null })
      await win.evaluate((w, bounds) => w.setBounds(bounds), original)
      await steer.press("Shift+Tab")
      await expect(input).toBeFocused()
      await input.clear()
    }
  } finally {
    chat.finish(0, " 완료")
  }
  await expect(main.getByRole("status").filter({ hasText: "Completed" })).toBeVisible()
  expect(chat.calls).toHaveLength(1)
})
