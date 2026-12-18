import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"

test("R05-AC5 수정 요청 뒤 구현 확인을 취소해도 대화·다른 초안·파일을 지킨다", async ({
  launch,
  ompEnv,
  project: workspace,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const other = "배포 기록"
  const draft = "다음 배포에 포함할 문구는 아직 보내지 않음"
  await create(page, other)
  await input.fill(draft)
  await expect(input).toHaveValue(draft)

  await button(page, "새 작업").click()
  const session = "안내서 계획"
  await create(page, session)
  await expect(input).toHaveValue("")
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  const plan = page.getByRole("dialog", { name: "계획안" })
  const goal = plan.getByRole("textbox", { name: "목표" })
  await tools.selectOption("plan")
  await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
  await expect(tools).toHaveValue("plan")
  expect(await readdir(workspace)).toEqual([])

  const file = "안내서.txt"
  const original = Buffer.from("기존 설치 안내\r\n작성 중인 문구\n")
  await writeFile(join(workspace, file), original, { flag: "wx" })
  async function expectUnchanged() {
    expect(await readdir(workspace)).toEqual([file])
    expect(await readFile(join(workspace, file))).toEqual(original)
  }

  const request = "설치 안내서 계획을 세워 주세요"
  await input.fill(request)
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const initialTools = JSON.stringify(chat.calls[0]?.tools)
  expect(initialTools).toContain("desk_plan")
  expect(initialTools).not.toContain("desk_change")
  chat.tool(0, "desk_plan", { goal: "설치 안내", steps: ["설치 조건 정리"] })
  await expect(permission).toContainText("설치 조건 정리")
  await permission.getByRole("button", { name: "Approve", exact: true }).click()
  await expect.poll(() => chat.calls.length).toBe(2)
  chat.finish(1, "설치 계획을 확인해 주세요")
  await expect(page.getByText("설치 계획을 확인해 주세요", { exact: true })).toBeVisible()
  await button(page, "계획 검토").click()
  await expect(goal).toHaveValue("설치 안내")
  await expect(button(page, "수정 요청")).toBeEnabled()
  await page.screenshot({ path: info.outputPath("original-plan.png") })
  await button(page, "수정 요청").click()
  await expect(plan).toHaveCount(0)
  expect(chat.calls).toHaveLength(2)
  await page.screenshot({ path: info.outputPath("request-changes.png") })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue("")
  await expect(button(page, session)).toHaveAttribute("aria-current", "true")
  await expect(tools).toHaveValue("plan")

  const revision = "설치 대신 첫 실행과 연결 확인을 안내해 주세요"
  await input.fill(revision)
  await expect(button(page, "전송")).toBeEnabled()
  expect(chat.calls).toHaveLength(2)
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(3)
  const revised = chat.calls[2]
  const message = revised?.messages.at(-1)
  expect(message?.role).toBe("user")
  expect(JSON.stringify(message?.content)).toContain(revision)
  const revisedTools = JSON.stringify(revised?.tools)
  expect(revisedTools).toContain("desk_plan")
  expect(revisedTools).not.toContain("desk_change")
  chat.tool(2, "desk_plan", { goal: "시작 안내", steps: ["첫 실행 설명", "연결 확인"] })
  await expect(permission).toContainText("첫 실행 설명")
  await permission.getByRole("button", { name: "Approve", exact: true }).click()
  await expect.poll(() => chat.calls.length).toBe(4)
  chat.finish(3, "수정한 계획을 확인해 주세요")
  await expect(page.getByText("수정한 계획을 확인해 주세요", { exact: true })).toBeVisible()
  await button(page, "계획 검토").click()
  await expect(goal).toHaveValue("시작 안내")
  await expect(plan.getByRole("textbox", { name: "1단계" })).toHaveValue("첫 실행 설명")
  await expect(plan.getByRole("textbox", { name: "2단계" })).toHaveValue("연결 확인")
  await expect(button(page, "요청 검토")).toBeEnabled()
  await page.screenshot({ path: info.outputPath("revised-plan.png") })
  await button(page, "요청 검토").click()
  const latest = "시작 안내\n\n1. 첫 실행 설명\n2. 연결 확인"
  const preview = page.getByRole("dialog", { name: "구현 요청 검토" }).getByLabel("보낼 요청")
  await expect(preview).toBeVisible()
  expect(await preview.textContent()).toBe(latest)
  expect(chat.calls).toHaveLength(4)
  await page.screenshot({ path: info.outputPath("revised-request.png") })
  await button(page, "승인 창 열기").click()
  const confirm = await prompt(app, "이 계획으로 구현을 시작할까요?")
  expect(await field(confirm, "보낼 요청").textContent()).toBe(
    latest.replaceAll("\n", "⟦U+000A⟧\n"),
  )
  expect(chat.calls).toHaveLength(4)
  await expectUnchanged()
  await confirm.screenshot({ path: info.outputPath("confirm-revision.png") })
  await answer(confirm, "구현 시작", false)
  await expect(button(page, "요청 검토")).toBeEnabled()
  await expect(goal).toHaveValue("시작 안내")
  await expect(page.getByRole("alert")).toHaveCount(0)
  expect(chat.calls).toHaveLength(4)
  await expectUnchanged()
  await page.screenshot({ path: info.outputPath("cancelled-revision.png") })

  await button(page, "계획 거절").click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(button(page, "계획 검토")).toHaveCount(0)
  await expect(button(page, session)).toHaveAttribute("aria-current", "true")
  await expect(tools).toHaveValue("plan")
  await expect(input).toHaveValue("")
  await expect(page.getByRole("alert")).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("rejected-plan.png") })
  await expectUnchanged()
  expect(chat.calls).toHaveLength(4)

  await button(page, other).click()
  await expect(button(page, other)).toHaveAttribute("aria-current", "true")
  await expect(input).toHaveValue(draft)
  await expect(tools).toHaveValue("off")
  await expect(page.getByText("저장된 대화가 없습니다.", { exact: true })).toBeVisible()
  await expect(button(page, "계획 검토")).toHaveCount(0)

  await button(page, session).click()
  await expect(button(page, session)).toHaveAttribute("aria-current", "true")
  await expect(tools).toHaveValue("plan")
  await expect(input).toHaveValue("")
  const history = page.getByRole("region", { name: "대화 이력" })
  await expect(history.getByText("수정한 계획을 확인해 주세요", { exact: true })).toBeVisible()
  await expect(history.getByText(revision, { exact: true })).toBeVisible()
  const start = button(page, "처음으로 이동")
  if (await start.isVisible()) await start.click()
  await expect(history.getByText(request, { exact: true })).toBeVisible()
  await expect(history.getByText("설치 계획을 확인해 주세요", { exact: true })).toBeVisible()
  expect(chat.calls).toHaveLength(4)
  for (const call of chat.calls) {
    expect(JSON.stringify(call.tools ?? [])).not.toContain("desk_change")
    expect(JSON.stringify(call.messages)).not.toContain(draft)
  }
})
