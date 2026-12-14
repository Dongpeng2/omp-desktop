import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { test as desktop, expect } from "./chat-fixture"

const test = desktop.extend<{ toolRoot: string }>({
  toolRoot: [
    async ({ browserName }, use) => {
      const dir = await mkdtemp(join(await realpath(tmpdir()), `omp-tools-${browserName}-`))
      try {
        await use(dir)
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 })
      }
    },
    { auto: true },
  ],
})

test("R05-AC3·4 실제 OMP 질문은 시작 전에도 보이고 답·다음 문맥은 사용자가 결정한다", async ({
  launch,
  ompEnv,
  toolRoot: workspace,
  chat,
}, info) => {
  test.setTimeout(120000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  await expect(input).toBeEditable()
  await page.screenshot({ path: info.outputPath("conversation.png") })
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  await expect(tools).toHaveValue("off", { timeout: 4500 })
  await tools.selectOption("plan")
  const enable = await prompt(app, "이 세션에서 계획 도구를 켤까요?")
  await enable.screenshot({ path: info.outputPath("tool-mode.png") })
  await answer(enable, "계획 도구 켜기")
  await expect(tools).toHaveValue("plan")
  await input.fill("먼저 원하는 출력 형식을 물어봐 주세요")
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const enabled = JSON.stringify(chat.calls[0]?.tools)
  expect(enabled).toContain("desk_plan")
  expect(enabled).not.toContain("desk_change")
  chat.tool(0, "ask", {
    html: '<form><p>문서 형식을 정해 주세요.</p><label>제목<input name="title" required></label></form>',
  })
  const dialog = page.getByRole("dialog")
  const title = dialog.getByRole("textbox", { name: /제목/ })
  await expect(title).toBeVisible()
  expect(chat.calls).toHaveLength(1)
  await title.fill("업무 보고")
  await page.screenshot({ path: info.outputPath("question.png") })
  await dialog.getByRole("button", { name: /답변|제출/ }).click()
  await expect.poll(() => chat.calls.length).toBe(2)
  expect(JSON.stringify(chat.calls[1]?.messages)).toContain("업무 보고")
  chat.finish(1, "제목을 확인했습니다")
  await expect(page.getByText("제목을 확인했습니다", { exact: true })).toBeVisible()
  await input.fill("확정한 내용을 요약해 주세요")
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(3)
  chat.finish(2, "요약 완료")
  await expect(page.getByText("요약 완료", { exact: true })).toBeVisible()
  await page.screenshot({ path: info.outputPath("answered.png") })
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: "완료" })).toBeVisible()
  await input.fill("질문 취소 후 상태를 알려줘")
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(4)
  chat.tool(3, "ask", { html: '<form><label>선호 시간<input name="time" required></label></form>' })
  await expect(dialog.getByRole("textbox", { name: /선호 시간/ })).toBeVisible()
  await dialog.getByRole("button", { name: "취소", exact: true }).click()
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: "중단" })).toBeVisible()
  await expect(input).toBeEditable()
  expect(chat.calls).toHaveLength(4)
})

test("R05-AC2·5 계획 승인 본문만 전달하고 OMP 일회 허용과 파일 변경 전문 확인을 나눠 적용한다", async ({
  launch,
  toolRoot: workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(150000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  await tools.selectOption("plan")
  await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
  await expect(tools).toHaveValue("plan")
  await input.fill("안내 파일의 계획을 세워 줘")
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.tool(0, "desk_plan", { goal: "안내서 준비", steps: ["제목 작성", "한글 확인"] })
  const dialog = page.getByRole("dialog")
  const approve = dialog.getByRole("button", { name: "Approve", exact: true })
  await expect(approve).toBeEnabled()
  await expect(dialog).toContainText("안내서 준비")
  await page.screenshot({ path: info.outputPath("permission.png") })
  await approve.click()
  await expect.poll(() => chat.calls.length).toBe(2)
  chat.finish(1, "계획을 확인해 주세요")
  await expect(button(page, "전송")).toBeVisible()
  await button(page, "계획 검토").click()
  await expect(dialog).toContainText("계획안")
  await page.screenshot({ path: info.outputPath("plan.png") })
  await dialog.getByRole("textbox", { name: "2단계" }).fill("한글 파일 확인")
  await button(page, "변경 저장").click()
  await expect(button(page, "요청 검토")).toBeEnabled()
  await button(page, "요청 검토").click()
  const approved = "안내서 준비\n\n1. 제목 작성\n2. 한글 파일 확인"
  await expect(dialog.getByLabel("보낼 요청")).toHaveText(approved)
  expect(chat.calls).toHaveLength(2)
  await page.screenshot({ path: info.outputPath("review.png") })
  await button(page, "승인 창 열기").click()
  const cancelled = await prompt(app, "이 계획으로 구현을 시작할까요?")
  await answer(cancelled, "구현 시작", false)
  await expect(button(page, "요청 검토")).toBeEnabled()
  expect(chat.calls).toHaveLength(2)
  await expect(page.getByRole("alert")).toHaveCount(0)
  await expect(input).toHaveValue("")
  await expect(tools).toHaveValue("plan")
  await button(page, "요청 검토").click()
  await button(page, "승인 창 열기").click()
  const start = await prompt(app, "이 계획으로 구현을 시작할까요?")
  await expect(start.getByRole("alertdialog")).toContainText("안내서 준비")
  expect(await field(start, "보낼 요청").textContent()).toBe(
    approved.replaceAll("\n", "⟦U+000A⟧\n"),
  )
  await start.screenshot({ path: info.outputPath("approved-plan.png") })
  expect(chat.calls).toHaveLength(2)
  await answer(start, "구현 시작")
  await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(3)
  const reviewed = chat.calls[2]
  expect(JSON.stringify(reviewed?.messages.at(-1))).toContain(JSON.stringify(approved))
  expect(JSON.stringify(reviewed?.tools)).toContain("desk_change")
  expect(JSON.stringify(reviewed?.tools)).not.toContain("desk_plan")
  await expect(tools).toHaveValue("implement")
  const path = "안내.txt",
    text = "한글 안내입니다.\n"
  const file = join(workspace, path)
  chat.tool(2, "desk_change", { path, text, before: null })
  await expect(approve).toBeEnabled()
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  await approve.click()
  await expect(dialog).toContainText("한글 안내입니다.")
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  await page.screenshot({ path: info.outputPath("create.png") })
  await button(page, "파일 만들기").click()
  const disk = await prompt(app, "이 파일 변경을 적용할까요?")
  await expect(disk.getByRole("alertdialog")).toContainText(text.trim())
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  await disk.screenshot({ path: info.outputPath("approved-change.png") })
  await answer(disk, "파일 만들기")
  await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(4)
  expect(await readFile(file, "utf8")).toBe(text)
  chat.finish(3, "파일을 만들었습니다")
  await expect(page.getByText("파일을 만들었습니다", { exact: true })).toBeVisible()
  await expect(button(page, "전송")).toBeVisible()
  await page.screenshot({ path: info.outputPath("created.png") })
  await button(page, "할 일 0/2 완료").click()
  await expect(dialog).toContainText("한글 파일 확인")
  await page.screenshot({ path: info.outputPath("tasks.png") })
})

test("R05-AC1·2·4 기억한 읽기는 같은 파일에서만 재사용하고 해제 즉시 다시 묻는다", async ({
  launch,
  ompEnv,
  toolRoot: workspace,
  chat,
}, info) => {
  test.setTimeout(150000)
  const path = "보고서.txt",
    file = join(workspace, path),
    body = "공개용 자료 28"
  await writeFile(file, body)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const permissions = page.getByRole("combobox", { name: "프로젝트 권한" })
  await permissions.selectOption("always-ask-cached")
  await answer(await prompt(app, "이 프로젝트의 OMP 권한을 변경할까요?"), "변경 후 연결")
  await expect(permissions).toHaveValue("always-ask-cached")
  await button(page, "Local 세션 시작").click()
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  await tools.selectOption("plan")
  await answer(await prompt(app), "계획 도구 켜기")
  await expect(tools).toHaveValue("plan")
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await page.keyboard.press("Escape")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  const input = page.getByRole("textbox", { name: "Message", exact: true })
  await input.fill("Read the report twice, then ask again.")
  await input.press("Enter")
  const dialog = page.getByRole("dialog")
  const approve = dialog.getByRole("button", { name: "Approve", exact: true })
  const again = button(page, "Allow and remember")
  const clear = button(page, "Clear remembered read permissions")
  async function ask(n: number) {
    await expect.poll(() => chat.calls.length).toBe(n + 1)
    chat.tool(n, "desk_read", { path })
    await expect(approve).toBeEnabled()
    await expect(dialog).toContainText(path)
    await expect(dialog.getByRole("button", { name: /for this session/ })).toBeDisabled()
    if (!n) await page.screenshot({ path: info.outputPath("permission-small.png") })
    await approve.click()
  }
  await ask(0)
  await expect(again).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("read-small.png") })
  await again.click()
  const disk = await prompt(app, "Send this file to the model?")
  await expect(field(disk, "File")).toHaveText(path)
  await disk.screenshot({ path: info.outputPath("remember.png") })
  expect(chat.calls).toHaveLength(1)
  await answer(disk, "Allow and remember")
  await expect.poll(() => chat.calls.length).toBe(2)
  expect(JSON.stringify(chat.calls[1]?.messages.at(-1))).toContain(body)
  await expect(clear).toBeVisible()
  await ask(1)
  await expect.poll(() => chat.calls.length).toBe(3)
  expect(JSON.stringify(chat.calls[2]?.messages.at(-1))).toContain(body)
  await expect(again).toHaveCount(0)
  await clear.click()
  await expect(clear).toHaveCount(0)
  await ask(2)
  await expect(again).toBeVisible()
  await button(page, "Deny").click()
  await expect.poll(() => chat.calls.length).toBe(4)
  expect(JSON.stringify(chat.calls[3]?.messages.at(-1))).not.toContain(body)
  chat.finish(3, "Read denied")
  await expect(page.getByText("Read denied", { exact: true })).toBeVisible()
  await expect(
    page.getByRole("main").getByRole("status").filter({ hasText: "Completed" }),
  ).toBeVisible()
  await expect(page.getByText("Read denied", { exact: true })).toBeInViewport()
  await page.screenshot({ path: info.outputPath("denied-reply.png") })
  await page.getByRole("button", { name: /desk_read/ }).click()
  await expect(dialog).toContainText("Tool activity")
  await page.screenshot({ path: info.outputPath("activity-small.png") })
  await page.keyboard.press("Escape")
  expect(await readFile(file, "utf8")).toBe(body)
})

for (const mode of ["write", "yolo"] as const) {
  test(`R05-AC2 · ${mode} 보호된 쓰기에서도 거부된 두 번째 변경을 적용하지 않는다`, async ({
    launch,
    ompEnv,
    toolRoot: workspace,
    chat,
  }, info) => {
    test.setTimeout(120000)
    const app = await launch("ko", ompEnv, mode === "yolo" ? 1.5 : undefined)
    const page = await connect(app, workspace)
    const permissions = page.getByRole("combobox", { name: "프로젝트 권한" })
    await permissions.selectOption(mode)
    await answer(await prompt(app), "변경 후 연결")
    await expect(permissions).toHaveValue(mode)
    await button(page, "Local 세션 시작").click()
    const tools = page.getByRole("combobox", { name: "도구 모드" })
    await tools.selectOption("implement")
    await answer(await prompt(app), "구현 도구 켜기")
    await expect(tools).toHaveValue("implement")
    const input = page.getByRole("textbox", { name: "메시지", exact: true })
    await input.fill("공유용 문서를 작성해 주세요.")
    await input.press("Enter")
    await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(1)
    const path = "자료.txt",
      text = "보고서 본문",
      file = join(workspace, path)
    const dialog = page.getByRole("dialog")
    chat.tool(0, "desk_change", { path, text, before: null })
    if (mode === "write") {
      await expect(dialog).toContainText(path)
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
      await button(page, "Approve").click()
    }
    await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(2)
    expect(await readFile(file, "utf8")).toBe(text)
    const blocked = join(workspace, ".env")
    let n = 1
    if (mode === "write") {
      const next = "거절.txt"
      chat.tool(n, "desk_change", { path: next, text: "no", before: null })
      await expect(dialog).toContainText(next)
      await button(page, "Deny").click()
      n++
      await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(n + 1)
      await expect(readFile(join(workspace, next))).rejects.toMatchObject({ code: "ENOENT" })
    }
    chat.tool(n, "desk_change", { path: ".env", text: "blocked", before: null })
    n++
    await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(n + 1)
    await expect(readFile(blocked)).rejects.toMatchObject({ code: "ENOENT" })
    chat.tool(n, "desk_read", { path: ".env" })
    n++
    await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(n + 1)
    expect(JSON.stringify(chat.calls[n]?.messages.at(-1))).not.toContain("blocked")
    chat.finish(n, "두 번째 변경은 적용되지 않았습니다.")
    await expect(
      page.getByText("두 번째 변경은 적용되지 않았습니다.", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("main").getByRole("status").filter({ hasText: "완료" }),
    ).toBeVisible()
    await page.getByRole("button", { name: /desk_read/ }).click()
    await expect(dialog).toContainText("도구 실행 기록")
    await expect(dialog).not.toContainText(/\.env|blocked/)
    await expect(readFile(file, "utf8")).resolves.toBe(text)
    await dialog.getByRole("button", { name: /자료.txt/ }).click()
    await expect(dialog).toContainText("적용한 변경")
    await expect(dialog).toContainText(text)
    await page.screenshot({ path: info.outputPath("file-history.png") })
  })
}
