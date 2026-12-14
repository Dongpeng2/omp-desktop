import type { ElectronApplication } from "playwright"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedRuntime } from "./environment"

async function quit(app: ElectronApplication) {
  await app.evaluate(({ app }) => app.quit())
  return prompt(app, "작업을 중단하고 종료할까요?")
}

for (const crash of [true, false]) {
  test(
    "R04-AC6·7 / R14-AC5 " +
      (crash
        ? "첫 델타 전 강제 종료 후 원문을 대조하기 전에는 재전송하지 않는다"
        : "종료 취소는 작업을 계속하고, 승인하면 대기 두 종류와 별도 초안을 복원한다"),
    async ({ launch, workspace, ompEnv, chat }, info) => {
      test.setTimeout(107000)
      const app = await launch("ko", ompEnv)
      const page = await connect(app, workspace)
      await button(page, "Local 세션 시작").click()
      const input = page.getByRole("textbox", { name: "메시지", exact: true })
      await input.fill("전달 중인 질문")
      await button(page, "전송").click()
      await expect.poll(() => chat.calls.length).toBe(1)
      await expect(input).toHaveValue("")
      if (crash) {
        // Windows Playwright can spawn through cmd.exe; kill the isolated Electron main, not its shell.
        const pid = await app.evaluate(() => process.pid)
        const closed = app.waitForEvent("close")
        expect(process.kill(pid, "SIGKILL")).toBe(true)
        await closed
      } else {
        chat.chunk(0, "취소 전 델타")
        const log = page.getByRole("region", { name: "대화 이력" })
        await expect(log).toContainText("취소 전 델타")
        const main = await app.browserWindow(page)
        await main.evaluate((win) => win.close())
        await expect.poll(() => main.evaluate((win) => win.isVisible())).toBe(false)
        chat.chunk(0, "숨긴 뒤 델타")
        await answer(await quit(app), "중단 후 종료", false)
        await expect(log).toContainText("숨긴 뒤 델타")
        await expect
          .poll(() => main.evaluate((win) => win.isEnabled() && win.isVisible()))
          .toBe(true)
        chat.chunk(0, "취소 후 델타")
        await expect(log).toContainText("취소 후 델타")
        for (const action of ["추가 지시", "후속 요청"]) {
          await input.fill(`${action} 원문`)
          await button(page, action).click()
          await expect(input).toHaveValue("")
        }
        await input.fill("비워지지 않은 새 초안")
        const confirmation = await quit(app)
        await expect(confirmation.getByRole("alertdialog")).toContainText("새 세션")
        await expect(confirmation.getByRole("alertdialog")).toContainText(workspace)
        await expect(confirmation.getByRole("alertdialog")).not.toContainText(/원문|질문|초안/)
        await confirmation.screenshot({ path: info.outputPath("exit-decision.png") })
        await Promise.all([app.waitForEvent("close"), answer(confirmation, "중단 후 종료")])
      }
      await expect.poll(() => chat.closed(0)).toBe(true)
      const reopened = await launch("ko", ompEnv)
      const next = await reopened.firstWindow()
      await button(next, "새 세션").click()
      await expect(next.getByRole("contentinfo")).toContainText(expectedRuntime)
      await expect(next.getByRole("alert").filter({ hasText: "점유" })).toHaveCount(0)
      const current = next.getByRole("main")
      const saved = current.getByRole("list", { name: "보관된 입력" }).getByRole("listitem")
      const restored = current.getByRole("textbox", { name: "메시지", exact: true })
      const take = button(next, "입력창으로 가져오기")
      const send = button(next, "전송")
      if (crash) {
        await expect(saved).toHaveText([/전달 미확인\s*전달 중인 질문/])
        await expect(current).toContainText("자동으로 다시 보내지 않습니다.")
        await expect(restored).toHaveValue("")
        await expect(send).toBeDisabled()
        await next.screenshot({ path: info.outputPath("interrupted.png") })
        await take.click()
        await expect(restored).toHaveValue("전달 중인 질문")
        await expect(saved).toHaveCount(0)
        await expect(send).toBeEnabled()
      } else {
        await expect(saved).toHaveText([
          /추가 지시 · 회수됨\s*추가 지시 원문/,
          /후속 요청 · 회수됨\s*후속 요청 원문/,
        ])
        await expect(restored).toHaveValue("비워지지 않은 새 초안")
        await expect(take.first()).toBeDisabled()
        await next.screenshot({ path: info.outputPath("queue-recovered.png") })
      }
      expect(chat.calls).toHaveLength(1)
      await restored.fill("새로 승인한 질문")
      await send.click()
      await expect.poll(() => chat.calls.length).toBe(2)
      expect(
        JSON.stringify(chat.calls[1]?.messages.at(-1)?.content)?.includes("새로 승인한 질문"),
      ).toBe(true)
      chat.finish(1, "복구 후 답변")
      await expect(current.getByRole("region", { name: "대화 이력" })).toContainText("복구 후 답변")
      await expect(current.getByRole("status").filter({ hasText: "완료" })).toBeVisible()
      expect(chat.calls).toHaveLength(2)
      const shutdown = reopened.waitForEvent("close")
      await reopened.evaluate(({ app }) => app.quit())
      await shutdown
    },
  )
}
