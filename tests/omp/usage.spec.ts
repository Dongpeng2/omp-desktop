import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionKey } from "../../src/shared/chat"
import { answer, field, prompt } from "../e2e/consent"
import { desktopOptions } from "../e2e/desktop"
import { button, chooseFolder, connect, create, expectConnected } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedVersion, inReleasedWindow } from "./environment"

// 종료 실패 시에는 프로필을 지우지 않고 소유권 확인을 기다린다.
const usageTimeout = 130000
const measured = test.extend<{ assertActive: () => void }>({
  screenshot: "off",
  assertActive: async ({ browserName: _browserName }, use, info) => {
    const started = performance.now()
    await use(() => {
      if (info.status !== "passed" || performance.now() - started >= usageTimeout)
        throw Error("사용량 시험이 끝났습니다.")
    })
  },
  home: async ({ browserName, assertActive }, use, info) => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), `usage-${browserName}-`))
    await use(dir)
    if (info.status === "passed") {
      assertActive()
      await rm(dir, { recursive: true, maxRetries: 5 })
    }
  },
})

measured(
  "R07-AC2 동명 프로젝트의 서로 다른 사용량과 재집계 결과를 구분한다",
  async ({ home, ompEnv, chat, assertActive }, info) => {
    measured.setTimeout(usageTimeout)
    const exe = process.env.OMP_TEST_EXE
    if (!exe || join(ompEnv.PATH?.split(";")[0] ?? "", "omp.exe") !== exe)
      throw Error("전용 설치본이 필요합니다.")
    const natives = join(home, "natives")
    await mkdir(natives)
    const launchOptions = desktopOptions(home, "ko", { ...ompEnv, PI_NATIVES_DIR: natives })
    await inReleasedWindow(launchOptions, exe, assertActive, async (app, page) => {
      await button(page, "OMP 준비").click()
      await button(page, "연결 확인").click()
      const confirmation = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
      expect((await field(confirmation, "대상 경로").textContent()) === exe).toBe(true)
      await expect(field(confirmation, "대상 버전")).toHaveText(expectedVersion)
      await expect(field(confirmation, "출처")).toHaveText("서명된 로컬 실행 파일")
      await answer(confirmation, "연결")
      await expectConnected(page.getByRole("dialog"))
      await page.keyboard.press("Escape")
      for (const [index, parent, input, output] of [
        [0, "alpha", 101, 12],
        [1, "beta", 201, 23],
      ] as const) {
        const folder = join(home, parent, "공유")
        await mkdir(folder, { recursive: true })
        await chooseFolder(app, folder)
        await button(page, index ? "폴더 추가" : "폴더 열기").click()
        const trust = await prompt(app, "이 폴더를 신뢰할까요?")
        expect((await field(trust, "프로젝트 경로").textContent()) === folder).toBe(true)
        await answer(trust, "폴더 신뢰")
        await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue(
          "always-ask",
        )
        await button(page, "Local 세션 시작").click()
        const box = page.getByRole("textbox", { name: "메시지", exact: true })
        await box.fill("기록 확인")
        await expect(button(page, "전송")).toBeEnabled()
        await box.press("Enter")
        await expect.poll(() => chat.calls.length).toBe(index + 1)
        chat.finish(index, "확인 완료", {
          prompt_tokens: input,
          completion_tokens: output,
          total_tokens: input + output,
        })
        await expect(page.getByText("확인 완료", { exact: true })).toBeVisible()
        await expect(button(page, "사용량")).toContainText(String(input))
      }
      for (const ko of [true, false]) {
        if (!ko) {
          await page.keyboard.press("Control+Comma")
          await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
          await page.getByRole("combobox", { name: "언어" }).selectOption("en")
          await page.keyboard.press("Escape")
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0]?.setSize(640, 440),
          )
        }
        const name = ko ? "사용량" : "Usage"
        const open = button(page, name)
        await open.focus()
        await open.press("Enter")
        const dialog = page.getByRole("dialog", { name })
        await dialog
          .getByRole("button", { name: ko ? "프로젝트" : "Project", exact: true })
          .press("Enter")
        const total = dialog.getByRole("row", { name: ko ? /^전체 / : /^Total / })
        const rows = dialog.getByRole("row", { name: /^공유/ })
        for (const refresh of [false, true]) {
          if (refresh) {
            const again = dialog.getByRole("button", { name: ko ? "새로 고침" : "Refresh" })
            await expect(again).toBeEnabled()
            const observed = await again.evaluateHandle((button) => {
              const state = { started: false, finished: false }
              const observer = new MutationObserver((changes) => {
                for (const change of changes) {
                  if (change.oldValue === null) state.started = true
                  else if (state.started) {
                    state.finished = true
                    observer.disconnect()
                  }
                }
              })
              observer.observe(button, {
                attributes: true,
                attributeFilter: ["disabled"],
                attributeOldValue: true,
              })
              return state
            })
            await again.press("Enter")
            await expect.poll(() => observed.evaluate((state) => state.finished)).toBe(true)
            await observed.dispose()
            await expect(again).toBeEnabled()
          }
          await expect(dialog.getByRole("alert")).toHaveCount(0)
          await expect(dialog.locator("details")).toHaveCount(0)
          await expect(total).toContainText("337")
          await expect(rows).toHaveCount(2)
          await expect(rows.filter({ hasText: "113" })).toHaveCount(1)
          await expect(rows.filter({ hasText: "224" })).toHaveCount(1)
          const alpha = rows.filter({ hasText: "공유 · alpha" })
          const beta = rows.filter({ hasText: "공유 · beta" })
          await expect(alpha.getByRole("cell", { name: "113", exact: true })).toBeVisible()
          await expect(beta.getByRole("cell", { name: "224", exact: true })).toBeVisible()
        }
        await rows.last().scrollIntoViewIfNeeded()
        await expect(rows.first()).toBeInViewport({ ratio: 1 })
        await expect(rows.last()).toBeInViewport({ ratio: 1 })
        await expect(dialog.getByRole("button", { name: ko ? "닫기" : "Close" })).toBeInViewport({
          ratio: 1,
        })
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
        await dialog.screenshot({
          path: info.outputPath(ko ? "projects-ko.png" : "projects-en.png"),
        })
        await page.keyboard.press("Escape")
        await expect(open).toBeFocused()
      }
      expect(chat.calls.length).toBe(2)
    })
  },
)

test("R07-AC1·2 재시작 후 다른 세션을 열어도 두 대화의 사용량을 한 번씩만 센다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv)
  let page = await connect(app, workspace)
  for (const [index, name, input, output] of [
    [0, "봄 기록", 101, 12],
    [1, "여름 기록", 201, 23],
  ] as const) {
    if (index) await button(page, "새 작업").click()
    await create(page, name)
    await page.getByRole("textbox", { name: "메시지", exact: true }).fill(`${name} 확인`)
    await button(page, "전송").click()
    await expect.poll(() => chat.calls.length).toBe(index + 1)
    chat.finish(index, `${name} 답변`, {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: input + output,
    })
    await expect(button(page, name)).toHaveAccessibleDescription(/^완료/)
    await expect(button(page, "사용량")).toContainText(`입력 ${input} / 출력 ${output} ·`)
  }

  for (const reopened of [false, true]) {
    if (reopened) {
      const next = await launch("ko", ompEnv)
      page = await next.firstWindow()
      await button(page, "봄 기록").click()
      await expect(page.getByRole("region", { name: "대화 이력" })).toContainText("봄 기록 답변")
      await expect(button(page, "사용량")).toContainText("입력 101 / 출력 12 ·")
    }
    await button(page, "사용량").click()
    const dialog = page.getByRole("dialog", { name: "사용량" })
    await dialog.getByRole("button", { name: "세션", exact: true }).click()
    const table = dialog.getByRole("table", { name: "토큰·비용" })
    await expect(table.getByRole("rowheader")).toHaveCount(3)
    for (const [name, total] of [
      [/^전체 /, "337"],
      [/^봄 기록 · /, "113"],
      [/^여름 기록 · /, "224"],
    ] as const) {
      const row = table.getByRole("row", { name })
      await expect(row.getByRole("cell", { name: total, exact: true })).toBeVisible()
    }
    await expect(dialog.locator("details")).toHaveCount(0)
    await dialog.screenshot({
      path: info.outputPath(reopened ? "usage-after.png" : "usage-before.png"),
    })
    await page.keyboard.press("Escape")
    expect(chat.calls).toHaveLength(2)
  }
})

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
