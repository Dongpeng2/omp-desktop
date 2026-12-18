import type { ChildProcess } from "node:child_process"
import type { ElectronApplication, Page } from "playwright"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedRuntime, expectedVersion } from "./environment"

// 진단 보고서와 독립적으로 이 임시 작업 폴더의 세션 RPC만 관찰한다.
async function observeSession(app: ElectronApplication, workspace: string) {
  const active = await app.evaluateHandle((_, cwd) => {
    const pids = new Set<number>()
    process
      .getBuiltinModule("node:diagnostics_channel")
      .subscribe("tracing:child_process.spawn:start", (value) => {
        const { process: child, options } = value as {
          process: ChildProcess
          options: { cwd?: string }
        }
        if (options.cwd !== cwd || !child.spawnargs.includes("--session-id")) return
        child.once("spawn", () => {
          const pid = child.pid
          if (!pid) return
          pids.add(pid)
          child.once("exit", () => pids.delete(pid))
        })
      })
    return pids
  }, workspace)
  return async (page: Page, count: 0 | 1, path: string) => {
    const pids = await active.evaluate((ids) => [...ids])
    expect(pids).toHaveLength(count)
    await expectDiagnostics(page, pids, path)
  }
}

async function expectDiagnostics(page: Page, pids: number[], path: string) {
  await button(page, "설정").click()
  await button(page, "진단 센터").click()
  const dialog = page.getByRole("dialog")
  const preview = dialog.getByRole("textbox", { name: "보고서 미리보기" })
  await expect(dialog.getByRole("button", { name: "보고서 저장" })).toBeEnabled()
  if (!pids.length) {
    // 재시작 직후 설치본 검증이 끝나도 세션을 다시 열기 전에는 실행 목록이 비어야 한다.
    await expect(page.getByRole("contentinfo", { includeHidden: true })).toContainText(
      expectedRuntime,
    )
    const refresh = dialog.getByRole("button", { name: "새로 고침" })
    await refresh.click()
    await expect(refresh).toBeEnabled()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
  }
  const report = await preview.inputValue()
  expect(/^OMP Desktop \d+\.\d+/.test(report)).toBe(true)
  expect(report.includes(`OMP ${expectedVersion} · RPC-UI v2 · 연결 검증됨`)).toBe(true)
  expect(report.includes("실행 중인 프로세스 없음")).toBe(!pids.length)
  expect(Array.from(report.matchAll(/^PID (\d+) /gm), (row) => Number(row[1]))).toEqual(pids)
  if (pids.length) {
    const metrics = /^PID \d+ · CPU (확인 불가|\d+\.\d+%) · RAM (확인 불가|\d+\.\d+ MiB)$/m
    expect(metrics.test(report)).toBe(true)
  }
  const privateText = /[a-z]:[\\/]|\\\\|127\.0\.0\.1|vllm|질문|델타|원문|초안|복구 후 답변/i
  expect(privateText.test(report)).toBe(false)
  await dialog.screenshot({ path })
  await page.keyboard.press("Escape")
}

async function quit(app: ElectronApplication) {
  await app.evaluate(({ app }) => app.quit())
  return prompt(app, "작업을 중단하고 종료할까요?")
}

for (const scenario of ["before", "normal", "after"] as const) {
  test(
    "R04-AC6·7 / " +
      {
        before: "R14-AC5 첫 델타 전 강제 종료 후 원문을 대조하기 전에는 재전송하지 않는다",
        normal:
          "R14-AC5 종료 취소는 작업을 계속하고, 승인하면 대기 두 종류와 별도 초안을 복원한다 / R15-AC4·5 AT15 진단에 현재 RPC만 표시한다",
        after:
          "R14-AC3·4·5 AT14 첫 델타 후 강제 종료 시 후속 요청과 초안을 분리하고 재전송하지 않는다",
      }[scenario],
    async ({ launch, workspace, ompEnv, chat }, info) => {
      test.setTimeout(107000)
      const app = await launch("ko", ompEnv)
      const page = await connect(app, workspace)
      const running = scenario === "normal" && (await observeSession(app, workspace))
      await button(page, "Local 세션 시작").click()
      const input = page.getByRole("textbox", { name: "메시지", exact: true })
      await input.fill("전달 중인 질문")
      await button(page, "전송").click()
      await expect.poll(() => chat.calls.length).toBe(1)
      await expect(input).toHaveValue("")
      const partial = "끝나지 않은 답변"
      const followUp = "대기한 후속 요청\n둘째 줄"
      const draft = "따로 작성한 초안\n아직 보내지 않음"
      if (scenario === "after") {
        const reply = page.getByRole("article", { name: "OMP", exact: true })
        chat.chunk(0, partial)
        await expect(reply).toContainText(partial)
        await input.fill(followUp)
        await button(page, "후속 요청").click()
        await expect(input).toHaveValue("")
        await input.fill(draft)
        // 새 작업 화면을 거쳐 저장한 초안을 다시 읽고, 같은 응답이 진행 중일 때 종료한다.
        await button(page, "새 작업").click()
        await expect(button(page, "Local 세션 시작")).toBeVisible()
        await button(page, "새 세션").click()
        await expect(input).toHaveValue(draft)
        await expect(reply).toContainText(partial)
        await expect(reply).toContainText("응답 중")
        const queue = page.getByRole("list", { name: "대기열" })
        await expect(queue.getByRole("listitem")).toHaveText([
          /후속 요청\s*대기한 후속 요청\n둘째 줄/,
        ])
        expect(chat.calls.length).toBe(1)
        await page.screenshot({ path: info.outputPath("delta-running.png") })
      }
      if (scenario !== "normal") {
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
        if (running) await running(page, 1, info.outputPath("diagnosis-running.png"))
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
      const resumed = scenario === "normal" && (await observeSession(reopened, workspace))
      if (resumed) await resumed(next, 0, info.outputPath("diagnosis-idle.png"))
      await button(next, "새 세션").click()
      await expect(next.getByRole("contentinfo")).toContainText(expectedRuntime)
      await expect(next.getByRole("alert").filter({ hasText: "점유" })).toHaveCount(0)
      const current = next.getByRole("main")
      const saved = current.getByRole("list", { name: "보관된 입력" }).getByRole("listitem")
      const restored = current.getByRole("textbox", { name: "메시지", exact: true })
      const take = button(next, "입력창으로 가져오기")
      const send = button(next, "전송")
      if (scenario !== "normal") {
        if (scenario === "after") {
          await expect(current.getByRole("status").filter({ hasText: "결과 미확인" })).toBeVisible()
          await expect(button(next, "새 세션")).toHaveAccessibleDescription(/^상태 확인 불가/)
          await expect(button(next, "다시 확인")).toBeEnabled()
          await expect(current.getByRole("list", { name: "대기열" })).toHaveCount(0)
          await expect(
            current
              .getByRole("article", { name: "OMP", exact: true })
              .filter({ hasText: partial, hasNotText: "중단됨" }),
          ).toHaveCount(0)
          await expect(saved).toHaveText([
            /^요청 · 전달 미확인\s*전달 중인 질문/,
            /^후속 요청 · 전달 미확인\s*대기한 후속 요청\n둘째 줄/,
          ])
          await expect(restored).toHaveValue(draft)
          await expect(take.first()).toBeDisabled()
          await expect(take.last()).toBeDisabled()
          await expect(send).toBeDisabled()
          expect(chat.calls.length).toBe(1)
          await next.screenshot({ path: info.outputPath("delta-recovered.png") })
          await restored.clear()
          await take.last().click()
          await expect(restored).toHaveValue(followUp)
          await expect(send).toBeDisabled()
          await next.screenshot({ path: info.outputPath("delta-follow-up.png") })
          await restored.clear()
        }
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
      if (scenario === "after") {
        const messages = JSON.stringify(chat.calls[1]?.messages)
        expect(/대기한 후속 요청|따로 작성한 초안/.test(messages)).toBe(false)
      }
      chat.finish(1, "복구 후 답변")
      await expect(current.getByRole("region", { name: "대화 이력" })).toContainText("복구 후 답변")
      await expect(current.getByRole("status").filter({ hasText: "완료" })).toBeVisible()
      if (resumed) await resumed(next, 1, info.outputPath("diagnosis-reopened.png"))
      expect(chat.calls).toHaveLength(2)
      const shutdown = reopened.waitForEvent("close")
      await reopened.evaluate(({ app }) => app.quit())
      await shutdown
    },
  )
}
