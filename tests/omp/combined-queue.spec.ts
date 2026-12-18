import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import type { ChatState } from "../../src/shared/chat"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedVersion } from "./environment"

test.describe.configure({ timeout: 120_000 })

async function begin(
  app: ElectronApplication,
  workspace: string,
  chat: { calls: unknown[]; chunk(n: number, text: string): void },
  plan = false,
) {
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  if (plan) {
    const mode = page.getByRole("combobox", { name: "도구 모드" })
    await mode.selectOption("plan")
    await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
    await expect(mode).toHaveValue("plan")
  }
  const main = page.getByRole("main")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const history = main.getByRole("region", { name: "대화 이력" })
  const queue = main.getByRole("list", { name: "대기열" }).getByRole("listitem")
  const held = main.getByRole("list", { name: "보관된 입력" }).getByRole("listitem")
  const status = (text: string) => main.getByRole("status").filter({ hasText: text })
  async function send(body: string, action: "전송" | "추가 지시" | "후속 요청") {
    await input.fill(body)
    await button(page, action).click()
    await expect(input).toHaveValue("")
  }
  await send("시작 질문", "전송")
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.chunk(0, "보류한 첫 조각")
  await expect(history).toContainText("보류한 첫 조각")
  async function pair() {
    await send("첫 지시", "추가 지시")
    await send("첫 후속", "후속 요청")
    await expect(queue).toHaveText([/추가 지시\s*첫 지시/, /후속 요청\s*첫 후속/])
    expect(chat.calls).toHaveLength(1)
  }
  return { page, main, input, history, queue, held, status, send, pair }
}

test("R04-AC6·7 대기 제거와 중단: 중복의 첫 항목만 제거하고 미소비 입력은 등록순으로 회수한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}, info) => {
  // 같은 버전의 전후 화면은 같은 배율로 비교한다. CI의 19.6.0은 기본 배율이다.
  const app = await launch("ko", ompEnv, expectedVersion === "19.6.1" ? 1.5 : undefined)
  const { page, input, history, queue, held, status, send, pair } = await begin(
    app,
    workspace,
    chat,
  )
  const window = await app.browserWindow(page)
  const initial = await window.evaluate((win) => win.getBounds())
  try {
    await window.evaluate((win) => win.setSize(640, 440))
    await input.focus()
    await expect(input).toBeFocused()
    await expect(button(page, "추가 지시")).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("steering-small.png") })
    const guidance = page.getByText(/^OMP는 충돌 시/)
    await guidance.scrollIntoViewIfNeeded()
    await expect(guidance).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("steering-hint-small.png") })
    await input.scrollIntoViewIfNeeded()
    await expect(input).toBeFocused()
  } finally {
    await window.evaluate((win, bounds) => win.setBounds(bounds), initial)
  }
  await pair()
  await send("남은 후속", "후속 요청")
  await send("첫 지시", "추가 지시")
  await expect(queue).toHaveText([
    /추가 지시\s*첫 지시\s*대기에서 제거/,
    /후속 요청\s*첫 후속\s*대기에서 제거/,
    /후속 요청\s*남은 후속\s*대기에서 제거/,
    /추가 지시\s*첫 지시\s*제거 불가/,
  ])
  await page.screenshot({ path: info.outputPath("queue.png") })
  const remove = queue.first().getByRole("button", { name: "대기에서 제거" })
  await remove.click()
  await expect(queue).toHaveText([/첫 후속/, /남은 후속/, /첫 지시\s*대기에서 제거/])
  await expect(held).toHaveText([/추가 지시 · 대기에서 제거됨\s*첫 지시/])
  await remove.click()
  await expect(queue).toHaveText([/후속 요청\s*남은 후속/, /추가 지시\s*첫 지시/])
  await input.fill("중단 후 새 질문")
  // 루프백에서 중단 응답이 다음 Playwright 조회보다 빨리 올 수 있다.
  const stopping = await status("실행 중").evaluateHandle((el) => {
    let requested = false
    const observer = new MutationObserver(() => {
      if (el.textContent === "중단 요청 중") requested = true
    })
    observer.observe(el, { subtree: true, childList: true, characterData: true })
    return () => {
      observer.disconnect()
      return requested
    }
  })
  await button(page, "중단").click()
  await expect(status("중단됨")).toBeVisible()
  expect(await stopping.evaluate((read) => read())).toBe(true)
  await expect.poll(() => chat.closed(0)).toBe(true)
  await expect(history.getByRole("article").filter({ hasText: "보류한 첫 조각" })).toContainText(
    "중단됨",
  )
  await expect(queue).toHaveCount(0)
  await expect(held).toHaveText([
    /추가 지시 · 대기에서 제거됨\s*첫 지시/,
    /후속 요청 · 대기에서 제거됨\s*첫 후속/,
    /후속 요청 · 회수됨\s*남은 후속/,
    /추가 지시 · 회수됨\s*첫 지시/,
  ])
  await expect(input).toHaveValue("중단 후 새 질문")
  await page.screenshot({ path: info.outputPath("stopped.png") })
  expect(chat.calls).toHaveLength(1)
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(2)
  const messages = chat.calls[1]?.messages
  if (!messages) throw Error("두 번째 응답에 요청 이력이 없습니다.")
  expect(JSON.stringify(messages.at(-1)?.content)?.includes("중단 후 새 질문")).toBe(true)
  expect(/첫 지시|첫 후속|남은 후속/.test(JSON.stringify(messages))).toBe(false)
  chat.finish(1, "새 답변")
  await expect(status("완료")).toBeVisible()
  await expect(history).toContainText("새 답변")
  await expect(history).not.toContainText(/첫 지시|첫 후속|남은 후속/)
  expect(chat.calls).toHaveLength(2)
})

test("R04-AC6·7 소비 뒤 제거를 거절하고 중단 시 실행된 요청과 아직 대기 중인 요청을 구분한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}) => {
  const { page, main, queue, held, history, status, send, pair } = await begin(
    await launch("ko", ompEnv),
    workspace,
    chat,
  )
  const pending = await page.evaluateHandle(() => {
    let state: ChatState | undefined
    const off = window.desktop.chat.onUpdate((event) => {
      if (event.type === "state" && event.chat.queue.length === 2) state = event.chat
    })
    return () => {
      off()
      if (!state) throw Error("대기열 갱신을 받지 못했습니다.")
      return state
    }
  })
  await pair()
  const state = await pending.evaluate((read) => read())
  const { projectId, workspaceId, sessionId, generation, runId } = state
  if (!runId) throw Error("실행 식별자가 없습니다.")
  const link = { projectId, workspaceId, sessionId, generation }
  const mode = main.getByRole("combobox", { name: "프로젝트 권한" })
  const model = main.getByRole("combobox", { name: "모델", exact: true })
  await expect(mode).toBeDisabled()
  await expect(model).toBeDisabled()
  const blocked = await page.evaluate(async (link) => {
    const { project, runtime, chat } = window.desktop
    const list = await project.list()
    if (!list.ok) throw Error(list.error.code)
    const current = list.data.projects.find((p) => p.projectId === link.projectId)
    if (!current) throw Error("프로젝트를 찾을 수 없습니다.")
    return [
      await chat.choose({ ...link, model: { provider: "vllm", id: "gamma" }, thinking: "low" }),
      await project.permission({
        projectId: link.projectId,
        revision: current.revision,
        mode: "write",
      }),
      await runtime.select({}),
    ]
  }, link)
  for (const reply of blocked) expect(reply).toMatchObject({ ok: false, error: { code: "busy" } })
  await expect(mode).toHaveValue("always-ask")
  await expect(model.getByRole("option", { selected: true })).toHaveText("vllm/alpha")

  chat.finish(0)
  for (const [index, body] of ["첫 지시", "첫 후속"].entries()) {
    const n = index + 1
    await expect.poll(() => chat.calls.length).toBe(n + 1)
    const call = chat.calls[n]
    const consumed = state.queue[index]
    if (!call || !consumed) throw Error("요청과 대기열을 대조할 수 없습니다.")
    expect(call.model).toBe("alpha")
    expect(JSON.stringify(call.messages.at(-1)?.content)?.includes(body)).toBe(true)
    chat.chunk(n, `소비한 응답 ${n}`)
    await expect(history).toContainText(`소비한 응답 ${n}`)
    await expect(queue).toHaveCount(1 - index)
    const removed = await page.evaluate((input) => window.desktop.chat.remove(input), {
      ...link,
      runId,
      id: consumed.id,
    })
    expect(removed.ok).toBe(false)
    await expect(held).toHaveCount(0)
    await expect(status("실행 중")).toBeVisible()
    if (index === 0) chat.finish(n)
  }
  await send("미소비 후속", "후속 요청")
  await expect(queue).toHaveText([/후속 요청\s*미소비 후속/])
  await button(page, "중단").click()
  await expect(status("중단됨")).toBeVisible()
  await expect.poll(() => chat.closed(2)).toBe(true)
  await expect(held).toHaveText([/후속 요청 · 회수됨\s*미소비 후속/])
  await expect(history).toContainText("첫 지시")
  await expect(history).toContainText("첫 후속")
  await expect(history).not.toContainText("미소비 후속")
  expect(chat.calls).toHaveLength(3)
})

const returnedPair = [/추가 지시 · 회수됨\s*첫 지시/, /후속 요청 · 회수됨\s*첫 후속/]

test("R04-AC7 신뢰 철회 취소: 확인 전에 회수하고 새 등록은 막되 진행 중인 응답과 초안을 유지한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}) => {
  const app = await launch("ko", ompEnv)
  const { page, input, history, status, queue, held, pair } = await begin(app, workspace, chat)
  await pair()
  await input.fill("별도 편집 문장")
  const request = await page.evaluate(async () => {
    const { session, chat } = window.desktop
    const list = await session.list({ folder: "active", query: "" })
    if (!list.ok) throw Error(list.error.code)
    if (!list.data[0]) throw Error("세션을 찾을 수 없습니다.")
    const { projectId, workspaceId, sessionId } = list.data[0]
    const scope = { projectId, workspaceId, sessionId }
    const opened = await session.open(scope)
    if (!opened.ok) throw Error(opened.error.code)
    const { generation, draft } = opened.data
    const link = { ...scope, generation }
    const state = await chat.view(link)
    if (!state.ok) throw Error(state.error.code)
    const {
      options,
      chat: { runId },
    } = state.data
    if (!options || !runId) throw Error("실행 정보를 찾을 수 없습니다.")
    return { ...link, ...draft, runId, model: options.model, thinking: options.thinking }
  })
  expect(request.body).toBe("별도 편집 문장")
  await button(page, "새 작업").click()
  await button(page, "신뢰 철회").click()
  const panel = await prompt(app, "프로젝트 신뢰를 철회할까요?")
  const dialog = panel.getByRole("alertdialog")
  await expect(dialog).toContainText("회수")
  await expect(dialog).toContainText("중단")
  await expect(dialog).not.toContainText(/첫 지시|첫 후속|별도 편집 문장/)
  const rejected = await page.evaluate(
    (request) =>
      window.desktop.chat.send({
        ...request,
        kind: "followUp",
        mode: "always-ask",
      }),
    request,
  )
  expect(rejected).toMatchObject({
    ok: false,
    error: { code: expect.stringMatching(/^(busy|denied)$/) },
  })
  chat.chunk(0, "확인 중에도 이어진 조각")
  await answer(panel, "철회", false)
  await button(page, "새 세션").click()
  await expect(status("실행 중")).toBeVisible()
  await expect(history).toContainText("확인 중에도 이어진 조각")
  await expect(input).toHaveValue("별도 편집 문장")
  await expect(queue).toHaveCount(0)
  await expect(held).toHaveText(returnedPair)
  chat.finish(0, "철회 취소 후 마침")
  await expect(status("완료")).toBeVisible()
  await expect(history).toContainText("철회 취소 후 마침")
  await expect(held).toHaveText(returnedPair)
  await expect(input).toHaveValue("별도 편집 문장")
  expect(chat.calls).toHaveLength(1)
})

test("R04·R05 설정 변경 회수: 도구 대화는 두 대기를 회수한 뒤 응답도 중단한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
  agent,
}) => {
  const { input, held, queue, status, pair } = await begin(
    await launch("ko", ompEnv),
    workspace,
    chat,
    true,
  )
  await pair()
  await input.fill("전송하지 않은 초안")
  await writeFile(
    join(agent, "config.yml"),
    "mcp: { shared: false }\nmodelRoles: { default: vllm/gamma }\n",
  )
  await expect.poll(() => chat.closed(0)).toBe(true)
  await expect(held).toHaveText([/요청 · 전달 미확인\s*시작 질문/, ...returnedPair])
  await expect(queue).toHaveCount(0)
  await expect(status("결과 미확인")).toBeVisible()
  await expect(input).toHaveValue("전송하지 않은 초안")
  expect(chat.calls).toHaveLength(1)
})
test("R04-AC7 설정 변경 회수: 대기한 두 종류는 전송하지 않고 새 입력을 보존한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
  agent,
}) => {
  const { page, input, queue, held, pair } = await begin(
    await launch("ko", ompEnv),
    workspace,
    chat,
  )
  await pair()
  await input.fill("변경 중 편집")
  await writeFile(
    join(agent, "config.yml"),
    JSON.stringify({
      mcp: { shared: false },
      modelRoles: { default: "vllm/gamma" },
    }),
  )
  await expect(held).toHaveText(returnedPair)
  await expect(queue).toHaveCount(0)
  await expect(button(page, "추가 지시")).toBeDisabled()
  await expect(button(page, "후속 요청")).toBeDisabled()
  await input.press("Enter")
  await expect(input).toHaveValue("변경 중 편집")
  chat.finish(0, "변경 전 요청 종료")
  await expect(button(page, "전송")).toBeDisabled()
  await expect(held).toHaveText(returnedPair)
  await expect(input).toHaveValue("변경 중 편집")
  expect(chat.calls).toHaveLength(1)
})
