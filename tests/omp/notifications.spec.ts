import { readFile, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import type { ElectronApplication } from "playwright"

import { answer, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"

function observeTray(app: ElectronApplication) {
  // 실제 Tray가 받은 문구와 메뉴 명령만 관측한다. 시험 PC의 Windows 알림은 사용하지 않는다.
  return app.evaluateHandle(({ Tray }) => {
    const setter = Tray.prototype.setToolTip
    let target: Electron.Tray | undefined
    let tip = ""
    Tray.prototype.setToolTip = function (text: string) {
      setter.call(this, text)
      tip = text
      target = this
    }
    return {
      tip: () => tip,
      restore: () => {
        Tray.prototype.setToolTip = setter
      },
      open() {
        if (!target) throw new Error("tray missing")
        const popup = target.popUpContextMenu
        try {
          let inbox: Electron.MenuItem | undefined
          target.popUpContextMenu = (menu) => {
            inbox = menu?.items.find((item) => item.label.startsWith("알림함 열기"))
          }
          target.emit("right-click")
          if (!inbox) throw new Error("missing inbox menu")
          Reflect.apply(inbox.click, inbox, [])
          return inbox.label
        } finally {
          target.popUpContextMenu = popup
        }
      },
    }
  })
}

test("R07-AC4·R14-AC1 숨긴 창에서 알림함을 열면 동명 세션 중 원래 질문과 다른 초안을 구별한다", async ({
  launch,
  project: workspace,
  ompEnv,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv)
  expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(false)
  const page = await connect(app, workspace)
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const bell = page.getByRole("button", { name: /^알림함/ })
  const win = await app.browserWindow(page)
  const tray = await observeTray(app)
  try {
    await page.keyboard.press("Control+Comma")
    const desktop = page.getByRole("checkbox", { name: "데스크톱 알림" })
    await desktop.uncheck()
    await expect(desktop).not.toBeChecked()
    await page.keyboard.press("Escape")
    const title = "주간 기록"
    await create(page, title)
    const same = button(page, title)
    const current = same.and(page.locator('[aria-current="true"]'))
    const identity = async () => {
      const id = (await current.getAttribute("title"))?.split(" · ").at(-1)
      if (!id) throw new Error("세션 식별자가 없습니다")
      return id
    }
    const first = await identity()
    expect(first).toMatch(/^[a-f0-9]{8}$/i)
    const mode = page.getByRole("combobox", { name: "도구 모드" })
    await mode.selectOption("plan")
    await answer(await prompt(app), "계획 도구 켜기")
    await expect(mode).toHaveValue("plan")
    await input.fill("먼저 언어를 물어봐 주세요")
    await button(page, "전송").click()
    await expect.poll(() => chat.calls.length).toBe(1)
    await button(page, "새 작업").click()
    await button(page, "Local 세션 시작").click()
    await button(page, "새 세션 메뉴").click()
    await page.getByRole("menuitem", { name: "이름 변경" }).click()
    const name = page.getByRole("textbox", { name: "세션 이름" })
    await name.fill(title)
    await name.press("Enter")
    await expect(same).toHaveCount(2)
    const second = await identity()
    expect(second).toMatch(/^[a-f0-9]{8}$/i)
    expect(second).not.toBe(first)
    const draft = "두 번째 기록은 미전송 상태"
    await input.fill(draft)
    chat.tool(0, "ask", {
      html: '<form><label>작성 언어<input name="lang" required></label></form>',
    })
    await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
    await expect(input).toHaveValue(draft)
    await page.screenshot({ path: info.outputPath("same-title-draft.png") })
    await win.evaluate((w) => w.close())
    await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(false)
    expect(await tray.evaluate((t) => t.tip())).toBe("OMP Desktop · 읽지 않음 1개")
    expect(await tray.evaluate((t) => t.open())).toContain("1")
    const inbox = page.getByRole("dialog", { name: "알림함" })
    await expect(inbox).toBeVisible()
    expect(await win.evaluate((w) => w.isVisible())).toBe(true)
    const row = inbox.getByRole("button", { name: /질문.*주간 기록/ })
    await expect(row).toContainText(first)
    await expect(row).toContainText(basename(workspace))
    await expect(row).toHaveAccessibleName(/읽지 않음/)
    await page.screenshot({ path: info.outputPath("tray-inbox.png") })
    await row.click()
    const question = page.getByRole("dialog", { name: "OMP 질문" })
    await expect(question).toContainText("작성 언어")
    expect(await identity()).toBe(first)
    expect(chat.calls).toHaveLength(1)
    await page.screenshot({ path: info.outputPath("returned-question.png") })
    await question.getByRole("textbox", { name: /작성 언어/ }).fill("한국어")
    await button(page, "답변 보내기").click()
    await expect.poll(() => chat.calls.length).toBe(2)
    await expect(bell).toHaveAccessibleName("알림함")
    await expect.poll(() => tray.evaluate((t) => t.tip())).toBe("OMP Desktop")
    chat.finish(1, "언어를 확인했습니다")
    await expect(page.getByText("언어를 확인했습니다", { exact: true })).toBeVisible()
    await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
    await expect.poll(() => tray.evaluate((t) => t.tip())).toBe("OMP Desktop · 읽지 않음 1개")
    await same.and(page.locator('[aria-current="false"]')).click()
    await expect(input).toHaveValue(draft)
    expect(await identity()).toBe(second)
    await bell.click()
    const completed = inbox.getByRole("button", { name: /작업 완료.*주간 기록/ })
    await expect(completed).toContainText(first)
    await expect(completed).toHaveAccessibleName(/읽지 않음/)
    await expect(row).toContainText(first)
    await expect(row).not.toHaveAccessibleName(/읽지 않음/)
    await row.click()
    await expect(inbox).toContainText("이미 처리했거나 만료된 요청입니다.")
    await expect(question).toHaveCount(0)
    await page.screenshot({ path: info.outputPath("handled-question.png") })
    await page.keyboard.press("Escape")
    await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
    await expect(input).toHaveValue(draft)
    expect(await identity()).toBe(second)
    expect(chat.calls).toHaveLength(2)
  } finally {
    await tray.evaluate((t) => t.restore())
    await tray.dispose()
    await win.dispose()
  }
})

test("R07-AC3·4 다른 세션의 초안을 지키고 질문과 이전 결과에 각각 돌아간다", async ({
  launch,
  project: workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(172000)
  const file = join(workspace, "memo.txt")
  const before = "알림과 별도의 원본"
  await writeFile(file, before)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const bell = page.getByRole("button", { name: /^알림함/ })
  const inbox = page.getByRole("dialog", { name: "알림함", exact: true })
  const question = page.getByRole("dialog", { name: "OMP 질문" })
  const tray = await observeTray(app)
  await page.keyboard.press("Control+Comma")
  await page.getByRole("checkbox", { name: "데스크톱 알림" }).uncheck()
  await page.keyboard.press("Escape")
  await create(page, "번역 작업")
  await expect(bell).toHaveAccessibleName("알림함")
  await bell.click()
  await expect(inbox).toContainText("알림이 없습니다.")
  await page.keyboard.press("Escape")
  await page.getByRole("combobox", { name: "도구 모드" }).selectOption("plan")
  await answer(await prompt(app), "계획 도구 켜기")
  await expect(page.getByRole("combobox", { name: "도구 모드" })).toHaveValue("plan")
  await input.fill("언어부터 확인해 주세요")
  await expect(button(page, "전송")).toBeEnabled()
  await button(page, "전송").click()
  await expect.poll(() => chat.calls.length).toBe(1)
  await button(page, "새 작업").click()
  await create(page, "목차 편집")
  const draft = "다른 세션의 미전송 초안"
  await input.fill(draft)
  chat.tool(0, "ask", { html: '<form><label>번역 언어<input name="lang" required></label></form>' })
  await expect(page.getByRole("button", { name: /번역 작업/ }).first()).toBeVisible()
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개", { timeout: 9000 })
  await expect(page.getByRole("navigation").getByRole("button", { name: /^알림함/ })).toHaveText(
    "알림함1",
  )
  await expect(bell).toHaveCount(1)
  await page.screenshot({ path: info.outputPath("inactive-session.png") })
  await button(page, "왼쪽 패널").click()
  await expect(page.getByRole("navigation", { name: "프로젝트" })).toHaveCount(0)
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
  await bell.focus()
  await expect(bell).toBeFocused()
  await page.screenshot({ path: info.outputPath("inbox-collapsed.png") })
  await bell.press("Enter")
  await expect(inbox).toBeVisible()
  await page.keyboard.press("Escape")
  await button(page, "왼쪽 패널").click()
  await expect(bell).toHaveText("알림함1")
  await expect(input).toHaveValue(draft)
  await expect(question).toHaveCount(0)
  await expect.poll(() => tray.evaluate((t) => t.tip())).toBe("OMP Desktop · 읽지 않음 1개")
  const toggle = async () => tray.evaluate((t) => t.open())
  const win = await app.browserWindow(page)
  await win.evaluate((w) => w.minimize())
  await expect.poll(() => win.evaluate((w) => w.isMinimized())).toBe(true)
  expect(await toggle()).toContain("1")
  await expect(inbox).toBeVisible()
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Control+Comma")
  const settings = page.getByRole("dialog", { name: "설정", exact: true })
  await expect(settings).toBeVisible()
  await toggle()
  await expect(settings).toBeVisible()
  await expect(inbox).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(input).toHaveValue(draft)
  const files = page.getByRole("tab", { name: "파일", exact: true })
  if (!(await files.isVisible())) await button(page, "오른쪽 패널").click()
  await files.click()
  await button(page, "memo.txt").click()
  const editor = page.getByRole("dialog", { name: "파일 편집기" })
  const content = editor.getByRole("textbox", { name: "파일 내용" })
  await expect(content).toHaveValue(before)
  const changed = "질문에 답하기 전 편집본"
  await content.fill(changed)
  await toggle()
  await expect(inbox).toHaveCount(0)
  const refused = await page.evaluate(async () => {
    const api = window.desktop.notifications
    const list = await api.list({})
    if (!list.ok) throw new Error("no inbox")
    const target = list.data.items.find((item) => item.kind === "question")
    if (!target) throw new Error("no question")
    const opened = await api.open({ id: target.id, editor: null })
    return opened.ok ? "opened" : opened.error.code
  })
  expect(refused).toBe("busy")
  await page.screenshot({ path: info.outputPath("protected-editor.png") })
  await expect(content).toHaveValue(changed)
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
  await editor.getByRole("button", { name: "닫기", exact: true }).click()
  const recover = button(page, "편집본 복구: memo.txt")
  await expect(recover).toBeVisible()
  expect(await readFile(file, "utf8")).toBe(before)
  await recover.click()
  await answer(await prompt(app, "미저장 편집을 복구할까요?"), "복구")
  await expect(content).toHaveValue(changed)
  await content.press("Control+s")
  await answer(await prompt(app, "편집한 파일을 저장할까요?"), "저장")
  await expect(editor).toContainText("저장했습니다.")
  expect(await readFile(file, "utf8")).toBe(changed)
  await editor.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(recover).toHaveCount(0)
  await expect(input).toHaveValue(draft)
  await win.dispose()
  await bell.click()
  const askRow = inbox.getByRole("button", { name: /질문.*번역 작업/ })
  await expect(askRow).toBeVisible()
  await expect(inbox).not.toContainText("번역 언어")
  await page.screenshot({ path: info.outputPath("inbox-question.png") })
  await askRow.click()
  await expect(question).toContainText("번역 언어")
  expect(chat.calls).toHaveLength(1)
  await question.getByRole("textbox", { name: /번역 언어/ }).fill("한국어")
  await button(page, "답변 보내기").click()
  await expect.poll(() => chat.calls.length).toBe(2)
  await expect(bell).toHaveAccessibleName("알림함")
  await expect.poll(() => tray.evaluate((t) => t.tip())).toBe("OMP Desktop")
  await tray.evaluate((t) => t.restore())
  await tray.dispose()
  await button(page, "목차 편집").click()
  await expect(input).toHaveValue(draft)
  chat.finish(1, "해당 요청의 답변")
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
  await button(page, "번역 작업").click()
  await expect(button(page, "번역 작업")).toHaveAttribute("aria-current", "true")
  await expect(page.getByText("해당 요청의 답변", { exact: true })).toBeVisible()
  await expect(input).toHaveValue("")
  await input.fill("두 번째 질문")
  await expect(button(page, "전송")).toBeEnabled()
  // 실제 활성 연결의 세대를 유지하고 다음 저장 전의 편집 버전으로는 이동할 수 없어야 한다.
  const [key] = await Promise.all([
    page.evaluate(() => {
      const { promise, resolve } =
        Promise.withResolvers<import("../../src/shared/chat").SessionKey>()
      const unsubscribe = window.desktop.chat.onUpdate((event) => {
        if (event.type !== "state") return
        const { projectId, workspaceId, sessionId, generation } = event.chat
        unsubscribe()
        resolve({ projectId, workspaceId, sessionId, generation })
      })
      return promise
    }),
    button(page, "전송").click(),
  ])
  await expect.poll(() => chat.calls.length).toBe(3)
  chat.finish(2, "더 최근의 결과")
  await expect(page.getByText("더 최근의 결과", { exact: true })).toBeVisible()
  await expect(button(page, "전송")).toBeVisible()
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 2개")
  const rejected = await page.evaluate(async (key) => {
    const listed = await window.desktop.notifications.list({})
    if (!listed.ok) throw new Error("missing inbox")
    const old = listed.data.items.find((item) => item.kind === "completed")
    if (!old) throw new Error("missing receipt")
    const result = await window.desktop.notifications.open({
      id: old.id,
      editor: { ...key, revision: 0 },
    })
    const after = await window.desktop.notifications.list({})
    return { code: result.ok ? "opened" : result.error.code, unread: after.ok && after.data.unread }
  }, key)
  expect(rejected).toEqual({ code: "stale", unread: 2 })
  await expect(page.getByText("더 최근의 결과", { exact: true })).toBeVisible()
  await bell.click()
  await expect(askRow).toHaveCount(1)
  await askRow.click()
  await expect(inbox).toContainText("이미 처리했거나 만료된 요청입니다.")
  await expect(question).toHaveCount(0)
  await page.keyboard.press("Escape")
  await bell.click()
  const completed = inbox.getByRole("button", { name: /작업 완료.*번역 작업/ })
  await expect(completed).toHaveCount(2)
  await completed.last().click()
  await expect(inbox).toContainText("해당 요청의 답변")
  await expect(inbox.getByRole("button", { name: "알림 목록" })).toBeFocused()
  await expect(inbox).not.toContainText("더 최근의 결과")
  await expect(inbox).not.toContainText("<form>")
  await page.screenshot({ path: info.outputPath("inbox-result.png") })
  await page.keyboard.press("Escape")
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개")
  await button(page, "목차 편집").click()
  await expect(input).toHaveValue(draft)
  expect(chat.calls).toHaveLength(3)
})

test("R07-AC3·4 승인 이동은 실행하지 않고 원본 오류와 보관·삭제 상태를 구별한다", async ({
  launch,
  project: workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(157000)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const title = "일정 검토"
  const bell = page.getByRole("button", { name: /^알림함/ })
  const inbox = page.getByRole("dialog", { name: "알림함", exact: true })
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  const open = async (pattern: RegExp) => {
    await bell.click()
    await inbox.getByRole("button", { name: pattern }).click()
  }
  const manage = async (name: string) => {
    await button(page, `${title} 메뉴`).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  await create(page, title)
  const mode = page.getByRole("combobox", { name: "도구 모드" })
  await mode.selectOption("plan")
  await answer(await prompt(app), "계획 도구 켜기")
  await expect(mode).toHaveValue("plan")
  await input.fill("계획 먼저 검토")
  await button(page, "전송").click()
  await expect.poll(() => chat.calls.length).toBe(1)
  await button(page, "새 작업").click()
  await create(page, "메모")
  await input.fill("원래 작성 중인 메모")
  chat.tool(0, "desk_plan", { goal: "일정 재검토", steps: ["발표 순서 정리"] })
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개", { timeout: 11000 })
  await expect(permission).toHaveCount(0)
  await open(/승인 요청.*일정 검토/)
  await expect(permission).toContainText("발표 순서 정리")
  await expect(permission).toBeVisible()
  expect(chat.calls).toHaveLength(1)
  await page.screenshot({ path: info.outputPath("notice-approval.png") })
  await button(page, "Deny").click()
  await expect.poll(() => chat.calls.length).toBe(2)
  await expect(bell).toHaveAccessibleName("알림함")
  await button(page, "메모").click()
  await expect(input).toHaveValue("원래 작성 중인 메모")
  chat.reject(1, 401)
  await expect(bell).toHaveAccessibleName("알림함 · 읽지 않음 1개", { timeout: 15000 })
  const error = /작업 오류.*일정 검토/
  await open(error)
  await expect(inbox).toContainText("작업을 마치지 못했습니다")
  await expect(inbox).not.toContainText("PRIVATE_RESPONSE_MARKER")
  await page.screenshot({ path: info.outputPath("notice-failure.png") })
  await page.keyboard.press("Escape")
  await expect(button(page, title)).toHaveAttribute("aria-current", "true")
  await expect(bell).toHaveAccessibleName("알림함")
  await manage("보관")
  await expect(button(page, title)).not.toBeVisible()
  await open(error)
  await expect(inbox).toContainText("보관된 세션입니다.")
  await page.keyboard.press("Escape")
  await button(page, "보관함").click()
  await manage("복원")
  await expect(page.getByRole("main")).toContainText(title)
  await manage("삭제")
  await expect(button(page, title)).not.toBeVisible()
  await open(/작업 오류.*사용할 수 없는 세션/)
  await expect(inbox).toContainText("삭제된 세션을 찾을 수 없습니다.")
  await page.screenshot({ path: info.outputPath("notice-deleted.png") })
  expect(chat.calls).toHaveLength(2)
})
