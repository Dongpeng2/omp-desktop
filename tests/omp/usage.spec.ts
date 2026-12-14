import type { SessionKey } from "../../src/shared/chat"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"

test("R07-AC1·2 현재 세션 통계와 누적 사용량을 구별하고 새로 고쳐도 다시 더하지 않는다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(130000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  await input.fill("토큰 집계 확인")
  await expect(button(page, "전송")).toBeEnabled()
  const active = page.evaluate(
    () =>
      new Promise<SessionKey>((resolve) => {
        const stop = window.desktop.chat.onUpdate((u) => {
          if (u.type !== "state" || u.chat.phase !== "completed") return
          const { sessionId, projectId, workspaceId, generation } = u.chat
          stop()
          resolve({ sessionId, projectId, workspaceId, generation })
        })
      }),
  )
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.finish(0, "집계 완료", { prompt_tokens: 101, completion_tokens: 12, total_tokens: 113 })
  await expect(page.getByText("집계 완료", { exact: true })).toBeVisible()
  const status = button(page, "사용량")
  await page.screenshot({ path: info.outputPath("usage-start.png") })
  await expect(status).toContainText("101")
  await expect(status).toContainText("12")
  await expect(status).toContainText("0명")
  await expect(status).toContainText("%")
  await page.screenshot({ path: info.outputPath("usage-live.png") })
  await status.click()
  const dialog = page.getByRole("dialog", { name: "사용량" })
  const total = dialog.getByRole("row", { name: /^전체 / })
  await expect(total).toContainText("113")
  await expect(total).toContainText("미제공")
  await expect(dialog.getByRole("row", { name: /vllm/ })).toContainText("113")
  await page.screenshot({ path: info.outputPath("usage-totals.png") })
  await dialog.getByRole("button", { name: "새로 고침" }).press("Enter")
  await expect(dialog.getByRole("button", { name: "새로 고침" })).toBeEnabled()
  await expect(total).toContainText("113")
  await dialog.getByRole("button", { name: "세션", exact: true }).click()
  await expect(dialog.getByRole("row").last()).toContainText("113")
  await dialog.getByRole("button", { name: "프로젝트", exact: true }).click()
  await expect(dialog.getByRole("row").last()).toContainText("113")
  await page.keyboard.press("Escape")
  await expect(status).toBeFocused()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await page.keyboard.press("Escape")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  const compact = button(page, "Usage")
  await expect(compact).toBeInViewport({ ratio: 1 })
  await expect(
    page.getByRole("contentinfo").getByRole("button", { name: "Terminal", exact: true }),
  ).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("usage-compact.png") })
  await compact.press("Enter")
  const small = page.getByRole("dialog", { name: "Usage" })
  await expect(small.getByRole("row", { name: /vllm/ })).toContainText("113")
  await expect(small.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 })
  expect(await small.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath("usage-small.png") })
  await page.keyboard.press("Escape")
  expect(chat.calls).toHaveLength(1)
  const closing = app.waitForEvent("close")
  await page.evaluate(
    (key) => {
      void window.desktop.usage.live(key)
    },
    await active,
  )
  await app.evaluate(({ app }) => app.quit())
  await closing
})
