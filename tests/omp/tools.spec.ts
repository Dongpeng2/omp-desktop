import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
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
  await button(page, "요청 검토").click()
  const approved = "안내서 준비\n\n1. 제목 작성\n2. 한글 확인"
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
})
