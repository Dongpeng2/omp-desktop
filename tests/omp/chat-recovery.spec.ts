import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page } from "playwright"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedRuntime, expectedVersion } from "./environment"

// 첫 창보다 먼저 시작된 프로세스도 포함한다. 명령행·경로·다른 부모의 자식은 조회하지 않는다.
const SystemRoot = process.env.SystemRoot ?? "C:\\Windows"
let folder: string | undefined
const phases: [string, number][] = []

test.beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "omp-session-pids-"))
  execFileSync(
    join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    [
      "/nologo",
      "/noconfig",
      "/target:exe",
      "/platform:x64",
      "/r:System.dll",
      "/r:System.Management.dll",
      "/out:ids.exe",
      join(process.cwd(), "tests", "SessionProcessIds.cs"),
    ],
    {
      cwd: folder,
      windowsHide: true,
      timeout: 15000,
      env: { SystemRoot, TEMP: folder, TMP: folder },
    },
  )
})
test.afterAll(() => {
  if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})
test.afterEach(async () => {
  const info = test.info()
  if (info.status !== info.expectedStatus && phases.length) {
    const body = JSON.stringify(phases)
    console.error("[diagnostics]", body)
    await info.attach("diagnostics-ms", { body, contentType: "application/json" })
  }
  phases.length = 0
})

function running(parent: number) {
  if (!folder || !Number.isSafeInteger(parent) || parent <= 0)
    throw Error("앱 프로세스를 확인할 수 없습니다.")
  const result = spawnSync(join(folder, "ids.exe"), [String(parent)], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    env: { SystemRoot, TEMP: folder, TMP: folder },
  })
  if (result.error || result.status !== 0) throw Error("세션 프로세스 조회에 실패했습니다.")
  const output = result.stdout.trim()
  return output
    ? output
        .split(/\s+/)
        .map(Number)
        .sort((a, b) => a - b)
    : []
}

async function expectDiagnostics(app: ElectronApplication, page: Page, count: 0 | 1, path: string) {
  await button(page, "설정").click()
  await button(page, "진단 센터").click()
  const dialog = page.getByRole("dialog")
  const preview = dialog.getByRole("textbox", { name: "보고서 미리보기" })
  await expect(dialog.getByRole("button", { name: "보고서 저장" })).toBeEnabled()
  if (!count) {
    // 재시작 직후 설치본 검증이 끝나도 세션을 다시 열기 전에는 실행 목록이 비어야 한다.
    await expect(page.getByRole("contentinfo", { includeHidden: true })).toContainText(
      expectedRuntime,
    )
    const refresh = dialog.getByRole("button", { name: "새로 고침" })
    await refresh.click()
    await expect(refresh).toBeEnabled()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
  }
  const parent = await app.evaluate(() => process.pid)
  const pids = running(parent)
  const report = await preview.inputValue()
  expect(isDeepStrictEqual(pids, running(parent))).toBe(true)
  expect(pids.length).toBe(count)
  expect(/^OMP Desktop \d+\.\d+/.test(report)).toBe(true)
  expect(report.includes(`OMP ${expectedVersion} · RPC-UI v2 · 연결 검증됨`)).toBe(true)
  expect(report.includes("실행 중인 프로세스 없음")).toBe(!pids.length)
  const listed = Array.from(report.matchAll(/^PID (\d+) /gm), (row) => Number(row[1]))
  expect(isDeepStrictEqual(listed, pids)).toBe(true)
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
      const start = performance.now()
      async function diagnose(
        current: ElectronApplication,
        view: Page,
        phase: "running" | "idle" | "reopened",
      ) {
        phases.push([`${phase}:start`, Math.round(performance.now() - start)])
        await expectDiagnostics(
          current,
          view,
          phase === "idle" ? 0 : 1,
          info.outputPath(`diagnosis-${phase}.png`),
        )
        phases.push([`${phase}:end`, Math.round(performance.now() - start)])
      }
      if (
        scenario === "normal" &&
        basename(process.env.OMP_TEST_EXE ?? "").toLowerCase() !== "omp.exe"
      )
        throw Error("진단 대조에 전용 omp.exe를 지정하세요.")
      const app = await launch("ko", ompEnv)
      const page = await connect(app, workspace)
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
        await diagnose(app, page, "running")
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
      if (scenario === "normal") await diagnose(reopened, next, "idle")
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
      if (scenario === "normal") await diagnose(reopened, next, "reopened")
      expect(chat.calls).toHaveLength(2)
      const shutdown = reopened.waitForEvent("close")
      await reopened.evaluate(({ app }) => app.quit())
      await shutdown
    },
  )
}
