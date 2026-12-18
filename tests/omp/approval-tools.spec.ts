import { hash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"

test("R05-AC3·4 실제 OMP 질문은 시작 전에도 보이고 답·다음 문맥은 사용자가 결정한다", async ({
  launch,
  ompEnv,
  project: workspace,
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
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(4)
  chat.tool(3, "ask", { html: '<form><label>선호 시간<input name="time" required></label></form>' })
  await expect(dialog.getByRole("textbox", { name: /선호 시간/ })).toBeVisible()
  await dialog.getByRole("button", { name: "취소", exact: true }).click()
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: "중단" })).toBeVisible()
  await expect(input).toBeEditable()
  expect(chat.calls).toHaveLength(4)
})

test("R05-AC3·4 요청을 숨기고 세션을 바꿔도 다른 세션의 승인이나 이미 만료된 질문에 답하지 않는다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  test.setTimeout(180000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const text = page.getByRole("textbox", { name: "메시지", exact: true })
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  const question = page.getByRole("dialog", { name: "OMP 질문" })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  const status = page.getByRole("main").getByRole("status")
  const first = "번역 작업",
    second = "도표 작업"
  for (const name of [first, second]) {
    await create(page, name)
    await tools.selectOption("plan")
    await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
    await expect(tools).toHaveValue("plan")
    await text.fill(name)
    await expect(button(page, "전송")).toBeEnabled()
    await text.press("Enter")
    if (name === first) {
      await expect.poll(() => chat.calls.length).toBe(1)
      chat.tool(0, "ask", {
        html: '<form><label>번역 언어<input name="lang" required></label></form>',
      })
      await expect(question).toContainText("번역 언어")
      await page.keyboard.press("Escape")
      await expect(question).toHaveCount(0)
      await expect(button(page, "응답 대기 · 1")).toBeVisible()
      await button(page, "새 작업").click()
    } else {
      await answer(await prompt(app, "같은 폴더에서 작업을 계속할까요?"), "Local 계속")
      await expect.poll(() => chat.calls.length).toBe(2)
      chat.tool(1, "desk_plan", { goal: "도표 그리기", steps: ["축 단위 설정"] })
      await expect(permission).toContainText("축 단위 설정")
      await expect(question).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(permission).toHaveCount(0)
    }
  }
  await button(page, first).click()
  await expect(question).toContainText("번역 언어")
  await expect(permission).toHaveCount(0)
  await question.getByRole("textbox", { name: /번역 언어/ }).fill("한국어로요")
  await page.screenshot({ path: info.outputPath("question-again.png") })
  await button(page, "답변 보내기").click()
  await expect.poll(() => chat.calls.length).toBe(3)
  const reply = JSON.stringify(chat.calls[2]?.messages)
  expect(reply).toContain("한국어로요")
  expect(reply).not.toContain("도표 그리기")
  chat.finish(2, "한국어 작업을 시작할게요")
  await expect(status.filter({ hasText: "완료" })).toBeVisible()
  await button(page, second).click()
  await expect(permission).toContainText("도표 그리기")
  await expect(question).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("permission-again.png") })
  await button(page, "Deny").click()
  await expect.poll(() => chat.calls.length).toBe(4)
  const other = JSON.stringify(chat.calls[3]?.messages)
  expect(other).not.toContain("한국어로요")
  expect(other).toContain("도표 그리기")
  chat.finish(3, "계획을 취소했습니다")
  await expect(status.filter({ hasText: "완료" })).toBeVisible()
  await expect(button(page, "계획 검토")).toHaveCount(0)
  await button(page, first).click()
  await expect(page.getByText("한국어 작업을 시작할게요", { exact: true })).toBeVisible()
  await expect(question).toHaveCount(0)
  await expect(button(page, "응답 대기 · 1")).toHaveCount(0)
  await text.fill("필요한 항목을 물어봐 줘")
  await expect(button(page, "전송")).toBeEnabled()
  await text.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(5)
  chat.tool(4, "ask", {
    html: '<form><input type="hidden" name="silent" value="yes"><label>승인<input name="name"></label></form>',
  })
  await expect(page.getByText(/안전하게 표시할 수 없어 취소했습니다/)).toBeVisible()
  await expect(status.filter({ hasText: "중단" })).toBeVisible()
  await expect(question).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("cancel-unsafe.png") })
  expect(chat.calls).toHaveLength(5)
})

test("R05-AC2·4 / AT05 세션을 바꿔도 원래 대화에서 거절한 파일은 새 요청을 승인해야 바뀐다", async ({
  project: workspace,
  ompEnv,
  chat,
  launch,
}, info) => {
  const path = "안내.txt"
  const target = join(workspace, path)
  const sibling = join(workspace, "기록.txt")
  const before = "처음 안내"
  const denied = "거절할 안내"
  const approved = "최종 안내"
  await writeFile(target, before)
  await writeFile(sibling, "보존할 기록")
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const owner = "안내 수정"
  const other = "기록 검토"
  const draft = "다른 대화에만 남겨 둔 초안"
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  const review = page.getByRole("dialog", { name: "Desktop 파일 덮어쓰기 확인" })
  const pending = button(page, "응답 대기 · 1")
  const done = page.getByRole("main").getByRole("status").filter({ hasText: "완료" })
  await create(page, other)
  await input.fill(draft)
  await button(page, "새 작업").click()
  await create(page, owner)
  await tools.selectOption("implement")
  await answer(await prompt(app, "이 세션에서 구현 도구를 켤까요?"), "구현 도구 켜기")
  await expect(tools).toHaveValue("implement")

  async function files(expected: string) {
    expect(await readFile(target, "utf8")).toBe(expected)
    expect(await readFile(sibling, "utf8")).toBe("보존할 기록")
  }
  async function request(index: number, text: string) {
    const message = `${path} 내용을 ${text}로 바꿔 주세요`
    await input.fill(message)
    await button(page, "전송").click()
    await expect.poll(() => chat.calls.length).toBe(index + 1)
    expect(JSON.stringify(chat.calls[index]?.messages.at(-1)?.content)).toContain(message)
    chat.tool(index, "desk_change", { path, before: hash("sha256", before), text })
    await expect(permission).toContainText(path)
    await expect(permission).toContainText(text)
    await expect(button(page, "Approve desk_change for this session")).toBeDisabled()
    await files(before)
  }
  async function visitOther() {
    await button(page, other).click()
    await expect(button(page, other)).toHaveAttribute("aria-current", "true")
    await expect(input).toHaveValue(draft)
    await expect(button(page, "전송")).toBeEnabled()
    await expect(tools).toHaveValue("off")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(pending).toHaveCount(0)
    await expect(button(page, "Approve")).toHaveCount(0)
    await expect(button(page, "파일 덮어쓰기")).toHaveCount(0)
    await expect(page.getByRole("main")).not.toContainText(path)
  }
  async function switchWhilePending(stage: string, calls: number) {
    await page.keyboard.press("Escape")
    await expect(pending).toBeVisible()
    await visitOther()
    await expect(button(page, owner)).toHaveAccessibleDescription(/^승인 대기/)
    await files(before)
    expect(chat.calls).toHaveLength(calls)
    await page.screenshot({ path: info.outputPath(`other-during-${stage}.png`) })
    await button(page, owner).click()
  }

  await request(0, denied)
  await switchWhilePending("permission", 1)
  await expect(permission).toContainText(path)
  await expect(permission).toContainText(denied)
  await button(page, "Deny").click()
  await expect.poll(() => chat.calls.length).toBe(2)
  await files(before)
  chat.finish(1, "첫 요청을 거절했습니다")
  await expect(done).toBeVisible()
  await expect(pending).toHaveCount(0)
  await files(before)

  await request(2, approved)
  await button(page, "Approve").click()
  await expect(review).toContainText(approved)
  await switchWhilePending("file-review", 3)
  await expect(review).toContainText(path)
  await expect(review.getByRole("region", { name: "변경 전" })).toContainText(before)
  await expect(review.getByRole("region", { name: "변경 후" })).toContainText(approved)
  await expect(review).not.toContainText(denied)
  await button(page, "파일 덮어쓰기").click()
  const disk = await prompt(app, "이 파일 변경을 적용할까요?")
  await expect(field(disk, "세션")).toHaveText(owner)
  await expect(field(disk, "작업 위치")).toHaveText(workspace)
  await expect(field(disk, "파일")).toHaveText(path)
  await expect(field(disk, "변경 전")).toHaveText(before)
  await expect(field(disk, "변경 후")).toHaveText(approved)
  await disk.screenshot({ path: info.outputPath("owner-file-review.png") })
  await answer(disk, "덮어쓰기", true, () => files(before))
  await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(4)
  expect(JSON.stringify(chat.calls[3]?.messages.at(-1))).toContain(hash("sha256", approved))
  chat.finish(3, "안내를 수정했습니다")
  await expect(done).toBeVisible()
  await expect(
    page.getByRole("button", { name: /desk_change.*안내\.txt.*파일 수정됨/ }),
  ).toBeVisible()
  await expect(pending).toHaveCount(0)
  await files(approved)
  await page.screenshot({ path: info.outputPath("owner-file-applied.png") })
  await visitOther()
  expect(chat.calls).toHaveLength(4)
  expect(JSON.stringify(chat.calls)).not.toContain(draft)
})

test("R05-AC2·4 / R14 종료를 취소하면 파일 승인이 유지되고 실제 중단 뒤에는 되살아나지 않는다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  test.setTimeout(150000)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await create(page, "검토 중인 요청")
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  await tools.selectOption("implement")
  await answer(await prompt(app), "구현 도구 켜기")
  await expect(tools).toHaveValue("implement")
  const text = page.getByRole("textbox", { name: "메시지", exact: true })
  await text.fill("자료를 작성해 주세요")
  await expect(button(page, "전송")).toBeEnabled()
  await text.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const path = "검토 자료.txt",
    file = join(workspace, path)
  chat.tool(0, "desk_change", { path, text: "허용하지 않은 자료", before: null })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  await expect(permission).toContainText(path)
  const win = await app.browserWindow(page)
  await win.evaluate((w) => w.close())
  await expect.poll(() => win.evaluate((w) => w.isVisible())).toBe(false)
  const quit = async () => {
    await app.evaluate(({ app }) => app.quit())
    const ask = await prompt(app, "작업을 중단하고 종료할까요?")
    await expect(ask.getByRole("alertdialog")).toContainText("검토 중인 요청")
    await expect(ask.getByRole("alertdialog")).not.toContainText("허용하지 않은 자료")
    return ask
  }
  await answer(await quit(), "중단 후 종료", false)
  await expect.poll(() => win.evaluate((w) => w.isVisible() && w.isEnabled())).toBe(true)
  await expect(permission).toContainText(path)
  await expect(button(page, "Approve")).toBeEnabled()
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  expect(chat.calls).toHaveLength(1)
  await page.screenshot({ path: info.outputPath("pending-after-cancel.png") })
  const action = await quit()
  await Promise.all([app.waitForEvent("close"), answer(action, "중단 후 종료")])
  const reopened = await launch("ko", ompEnv)
  const next = await reopened.firstWindow()
  await button(next, "검토 중인 요청").click()
  await expect(next.getByRole("main")).toContainText("vllm/alpha")
  await expect(next.getByRole("region", { name: "대화 이력" })).toContainText(
    "자료를 작성해 주세요",
  )
  await expect(next.getByRole("dialog")).toHaveCount(0)
  await expect(button(next, "응답 대기 · 1")).toHaveCount(0)
  await expect(button(next, "Approve")).toHaveCount(0)
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  expect(chat.calls).toHaveLength(1)
  await next.screenshot({ path: info.outputPath("permission-expired.png") })
})
test("R05-AC3·4·6 한 응답의 질문과 할 일 권한을 따로 확인하고 재개된 목록을 다시 센다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const mode = page.getByRole("combobox", { name: "도구 모드" })
  await mode.selectOption("plan")
  await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
  await expect(mode).toHaveValue("plan")
  await input.fill("공개 안내서의 형식과 남은 작업을 확인해 줘")
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const first = { content: "초안", status: "completed" },
    second = { content: "검토", status: "in_progress" }
  const todo = (tasks: (typeof first)[]) => ({ phases: [{ name: "발행 준비", tasks }] })
  chat.tool(
    0,
    "ask",
    {
      html: '<form><fieldset><legend>발행 형태</legend><label><input name="format" type="radio" value="메모" required>메모</label><label><input name="format" type="radio" value="보고서">보고서</label></fieldset><label><input name="flags" type="checkbox" value="표">표</label><label><input name="flags" type="checkbox" value="그림">그림</label><label><input type="checkbox" name="check" value="감수">감수</label></form>',
    },
    { name: "desk_todo", args: todo([first, second]) },
  )
  const permit = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  const question = page.getByRole("dialog", { name: "OMP 질문" })
  const approve = async () => {
    await expect(permit).toContainText("desk_todo")
    await expect(permit).toContainText("검토")
    await permit.getByRole("button", { name: "Approve", exact: true }).click()
  }
  await expect(permit.or(question)).toBeVisible()
  const permissionFirst = await permit.isVisible()
  if (permissionFirst) await approve()
  await question.getByRole("radio", { name: "보고서" }).check()
  for (const name of ["표", "그림", "감수"])
    await question.getByRole("checkbox", { name, exact: true }).check()
  await page.screenshot({ path: info.outputPath("answers.png") })
  expect(chat.calls).toHaveLength(1)
  await question.getByRole("button", { name: "답변 보내기" }).click()
  if (!permissionFirst) await approve()
  await expect.poll(() => chat.calls.length).toBe(2)
  const replies = chat.calls[1]?.messages.filter((m) => m.role === "tool") ?? []
  expect(replies).toHaveLength(2)
  const answerText = JSON.stringify(replies[0]?.content)
  for (const choice of ["보고서", "표", "그림", "감수"]) expect(answerText).toContain(choice)
  expect(answerText).not.toContain("메모")
  chat.finish(1, "확인 완료")
  await expect(page.getByText("확인 완료", { exact: true })).toBeVisible()
  await expect(button(page, "할 일 1/2 완료")).toBeVisible()
  await input.fill("초안을 다시 열고 발행도 추가해 줘")
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(3)
  chat.tool(
    2,
    "desk_todo",
    todo([
      { ...first, status: "in_progress" },
      { ...second, status: "pending" },
      { content: "최종 발행", status: "pending" },
    ]),
  )
  await approve()
  await expect.poll(() => chat.calls.length).toBe(4)
  chat.finish(3, "다시 준비합니다")
  await expect(page.getByText("다시 준비합니다", { exact: true })).toBeVisible()
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: "완료" })).toBeVisible()
  await button(page, "할 일 0/3 완료").click()
  const tasks = page.getByRole("dialog")
  await expect(tasks).toContainText("최종 발행")
  await expect(tasks).toContainText("진행 중")
  await page.screenshot({ path: info.outputPath("resumed-todo.png") })
  await page.keyboard.press("Escape")
  expect(chat.calls).toHaveLength(4)
})

test("R05-AC2·5 계획 승인 본문만 전달하고 OMP 일회 허용과 파일 변경 전문 확인을 나눠 적용한다", async ({
  launch,
  project: workspace,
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
  await dialog.getByRole("button", { name: "Deny", exact: true }).click()
  await expect.poll(() => chat.calls.length).toBe(4)
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  chat.tool(3, "desk_change", { path, text, before: null })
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
  await expect.poll(() => chat.calls.length, { timeout: 15000 }).toBe(5)
  expect(await readFile(file, "utf8")).toBe(text)
  chat.finish(4, "파일을 만들었습니다")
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
  project: workspace,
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

test("R08-AC3 · R05-AC2 구현 도구가 닫힌 편집본을 덮지 않고 폐기 뒤 새 승인만 적용한다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  test.setTimeout(145000)
  const path = "작업.txt",
    file = join(workspace, path)
  const before = "지금 파일\n",
    draft = "전송하지 않을 임시 문장",
    text = "사용자가 요청한 내용\n"
  await writeFile(file, before)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const permissions = page.getByRole("combobox", { name: "프로젝트 권한" })
  await permissions.selectOption("write")
  await answer(await prompt(app), "변경 후 연결")
  await expect(permissions).toHaveValue("write")
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  // 기존 선택 동작의 30초를 공유한다. Playwright에서 timeout 0은 무제한이다.
  const deadline = performance.now() + 30_000
  function remaining() {
    const timeout = Math.floor(deadline - performance.now())
    if (timeout <= 0) throw new Error("Local 세션 시작 후 도구 모드 선택 기한 초과")
    return { timeout }
  }
  await expect(input, "Local 세션 대화 입력창 표시").toBeVisible(remaining())
  await expect(tools, "도구 모드 표시").toBeVisible(remaining())
  await expect(tools, "도구 모드 활성화").toBeEnabled(remaining())
  await tools.selectOption("implement", remaining())
  await answer(await prompt(app), "구현 도구 켜기")
  await expect(tools).toHaveValue("implement")
  const files = page.getByRole("tab", { name: "파일", exact: true })
  if (!(await files.isVisible())) await button(page, "오른쪽 패널").click()
  await files.click()
  await button(page, path).click()
  const editor = page.getByRole("dialog", { name: "파일 편집기" })
  const content = editor.getByRole("textbox", { name: "파일 내용" })
  await expect(content).toHaveValue(before)
  await content.fill(draft)
  await editor.getByRole("button", { name: "닫기", exact: true }).click()
  const recover = button(page, "편집본 복구: " + path)
  await expect(recover).toBeVisible()
  async function change(start: number) {
    await input.fill("작업 파일의 내용을 바꿔 주세요")
    await input.press("Enter")
    await expect.poll(() => chat.calls.length).toBe(start + 1)
    chat.tool(start, "desk_change", { path, text, before: hash("sha256", before) })
    const permit = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
    await expect(permit).toContainText(path)
    await button(page, "Approve").click()
    await expect.poll(() => chat.calls.length).toBe(start + 2)
    return JSON.stringify(chat.calls[start + 1]?.messages.at(-1))
  }
  expect(await change(0)).toContain("Action not confirmed: conflict")
  expect(await readFile(file, "utf8")).toBe(before)
  chat.finish(1, "변경을 중단했습니다")
  await expect(page.getByText("변경을 중단했습니다", { exact: true })).toBeVisible()
  await expect(button(page, "전송")).toBeVisible()
  await page.screenshot({ path: info.outputPath("editing-conflict.png") })
  await recover.click()
  await answer(await prompt(app, "미저장 편집을 복구할까요?"), "복구")
  await expect(content).toHaveValue(draft)
  await editor.getByRole("button", { name: "변경 사항 폐기" }).click()
  await answer(await prompt(app, "미저장 편집을 폐기할까요?"), "폐기")
  await expect(editor).toHaveCount(0)
  await expect(recover).toHaveCount(0)
  expect(await change(2)).toContain(hash("sha256", text))
  expect(await readFile(file, "utf8")).toBe(text)
  chat.finish(3, "요청한 문장을 저장했습니다")
  await expect(page.getByText("요청한 문장을 저장했습니다", { exact: true })).toBeVisible()
  await expect(button(page, "전송")).toBeVisible()
  expect(JSON.stringify(chat.calls)).not.toContain(draft)
})
for (const mode of ["write", "yolo"] as const) {
  test(`R05-AC2 · ${mode} 보호된 쓰기에서도 거부된 두 번째 변경을 적용하지 않는다`, async ({
    launch,
    ompEnv,
    project: workspace,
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

test("R05-AC6 오른쪽 TODO는 승인한 현재 세션의 모든 단계를 접고 갱신한다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  test.setTimeout(120000)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const resize = async (width: number, height: number) => {
    await app.evaluate(
      ({ BrowserWindow }, size) =>
        BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height),
      { width, height },
    )
    await expect
      .poll(() => page.evaluate(() => [innerWidth, devicePixelRatio]))
      .toEqual([width, 1.5])
    // Windows 150%에서는 최소 창의 콘텐츠 높이가 물리 픽셀 반올림으로 441이 될 수 있다.
    expect(height === 440 ? [440, 441] : [height, height + 1]).toContain(
      await page.evaluate(() => innerHeight),
    )
  }
  await resize(1536, 960)
  await create(page, "목록 확인")
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const mode = page.getByRole("combobox", { name: "도구 모드" })
  await expect(mode).toHaveValue("off")
  await page.keyboard.press("Control+Shift+b")
  const tab = page.getByRole("tab", { name: "TODO" })
  await tab.click()
  const tasks = page.getByRole("tabpanel", { name: "TODO" })
  await expect(tasks).toContainText("도구가 꺼져")
  await mode.selectOption("plan")
  await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
  await expect(mode).toHaveValue("plan")
  await expect(tasks).toContainText("아직 할 일이 없습니다")
  await expect(tasks).not.toContainText("0/0")
  await page.screenshot({ path: info.outputPath("todo-none.png") })
  const phases = [
    {
      name: "요구사항 확인",
      tasks: [
        { content: "범위 정리", status: "completed" },
        { content: "이전 방식", status: "abandoned" },
      ],
    },
    {
      name: "목록과 상세 설계",
      tasks: [
        { content: "정보 순서 확정", status: "completed" },
        { content: "일반 창과 작은 창에서 단계별 상태 확인", status: "in_progress" },
        { content: "키보드 동작 확인", status: "pending" },
      ],
    },
    { name: "접근성 점검", tasks: [{ content: "문구와 대비 검토", status: "pending" }] },
    { name: "변경 기록", tasks: [{ content: "검증 결과 기록", status: "pending" }] },
  ]
  const send = async (n: number, message: string, list: typeof phases) => {
    await input.fill(message)
    await expect(button(page, "전송")).toBeEnabled()
    await input.press("Enter")
    await expect.poll(() => chat.calls.length).toBe(n + 1)
    chat.tool(n, "desk_todo", { phases: list })
    const approval = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
    await expect(approval).toContainText("desk_todo")
    expect(await tasks.textContent()).not.toContain(n ? "범위 재확인" : "목록과 상세 설계")
    await approval.getByRole("button", { name: "Approve", exact: true }).click()
    await expect.poll(() => chat.calls.length).toBe(n + 2)
    chat.finish(n + 1, n ? "목록을 갱신했습니다." : "네 단계로 준비했습니다.")
  }
  await send(0, "화면 점검 계획을 단계별로 정리해 줘", phases)
  await expect(button(page, "할 일 2/6 완료 · 포기 1")).toBeVisible()
  const prep = tasks.getByRole("button", { name: /요구사항 확인/ })
  const design = tasks.getByRole("button", { name: /목록과 상세 설계/ })
  const review = tasks.getByRole("button", { name: /접근성 점검/ })
  const log = tasks.getByRole("button", { name: /변경 기록/ })
  await expect(prep).toHaveAttribute("aria-expanded", "false")
  await expect(prep).toContainText("1/1")
  await expect(design).toHaveAttribute("aria-expanded", "true")
  await expect(design).toContainText("1/3")
  await expect(review).toHaveAttribute("aria-expanded", "false")
  await expect(log).toHaveAttribute("aria-expanded", "false")
  await expect(tasks).toContainText("일반 창과 작은 창에서 단계별 상태 확인")
  await expect(tasks.getByText("검증 결과 기록")).toBeHidden()
  await page.screenshot({ path: info.outputPath("todo-current.png") })
  await expect(prep).toHaveAccessibleName(/^I\. 요구사항 확인/)
  await expect(log).toHaveAccessibleName(/^IV\. 변경 기록/)
  await prep.hover()
  await page.screenshot({ path: info.outputPath("todo-hover.png") })
  await prep.click()
  await expect(tasks.getByText("이전 방식")).toBeVisible()
  await expect(tasks.getByText("포기", { exact: true })).toBeVisible()
  await design.press("Space")
  await expect(design).toHaveAttribute("aria-expanded", "false")
  await log.press("Enter")
  await expect(tasks.getByText("검증 결과 기록")).toBeVisible()
  await expect(tasks.getByText("범위 정리")).toBeVisible()
  await expect(log).toBeFocused()
  await expect(log).toHaveCSS("outline-style", "solid")
  await page.screenshot({ path: info.outputPath("todo-two-open.png") })
  await page.getByRole("tab", { name: "에이전트" }).click()
  await tab.click()
  await expect(log).toHaveAttribute("aria-expanded", "true")
  await send(
    2,
    "요구사항을 다시 열고 문구 점검을 시작해 줘",
    phases.map((p, i) =>
      i === 0
        ? { ...p, tasks: [{ content: "범위 재확인", status: "pending" }] }
        : i === 2
          ? {
              ...p,
              tasks: [
                { content: "문구와 대비 검토", status: "in_progress" },
                { content: "keyboard-focus-and-expanded-state-".repeat(4), status: "pending" },
              ],
            }
          : p,
    ),
  )
  await expect(prep).toContainText("0/1")
  await expect(tasks.getByText("범위 재확인")).toBeVisible()
  await expect(tasks.getByText("범위 정리")).toHaveCount(0)
  await expect(design).toHaveAttribute("aria-expanded", "false")
  await expect(review).toHaveAttribute("aria-expanded", "true")
  await expect(log).toHaveAttribute("aria-expanded", "true")
  await expect(button(page, "할 일 1/7 완료")).toBeVisible()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(tasks).toContainText("In progress")
  await expect(button(page, "Tasks 1/7 completed")).toBeVisible()
  await page.screenshot({ path: info.outputPath("todo-dark.png") })
  await resize(640, 440)
  await page.getByRole("separator", { name: "Right panel width" }).press("Home")
  await log.focus()
  await tasks.getByText("검증 결과 기록").scrollIntoViewIfNeeded()
  await expect(tasks.getByText("검증 결과 기록")).toBeInViewport({ ratio: 1 })
  await expect(tab).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole("button", { name: "Close", exact: true })).toBeInViewport({
    ratio: 1,
  })
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeInViewport()
  await page.screenshot({ path: info.outputPath("todo-small.png") })
  await tasks.getByText(/^keyboard-focus/).scrollIntoViewIfNeeded()
  expect(
    await tasks
      .getByText(/^keyboard-focus/)
      .evaluate(
        (el) =>
          el.getBoundingClientRect().right <=
          (el.closest('[role="tabpanel"]')?.getBoundingClientRect().right ?? 0),
      ),
  ).toBe(true)
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await review.press("Space")
  await expect(review).toBeFocused()
  await expect(review).toHaveAttribute("aria-expanded", "false")
  await page.screenshot({ path: info.outputPath("todo-contrast.png") })
  await page.emulateMedia({ forcedColors: null, reducedMotion: null })
  await resize(1536, 960)
  await button(page, "New task").click()
  await expect(tasks).toContainText("Open a session")
  await expect(tasks).not.toContainText("요구사항 확인")
  await button(page, "Start Local session").click()
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await expect(tasks).toContainText("Tools are off")
  await expect(tasks).not.toContainText("목록과 상세 설계")
  await page.screenshot({ path: info.outputPath("todo-other-session.png") })
  await button(page, "목록 확인").click()
  await expect(prep).toHaveAttribute("aria-expanded", "false")
  await expect(design).toHaveAttribute("aria-expanded", "true")
  await expect(review).toHaveAttribute("aria-expanded", "true")
  await expect(log).toHaveAttribute("aria-expanded", "false")
  expect(chat.calls).toHaveLength(4)
})
