import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { SessionKey } from "../../src/shared/chat"
import { button, connect } from "./actions"
import { expect, test } from "./chat-fixture"

test("R04-AC1·4·5·7 명시적 확인 전과 명령·첨부·치환 입력은 일반·추가·후속 모두 실행하지 않는다", async ({
  launch,
  workspace,
  home,
  agent,
  ompEnv,
  chat,
}) => {
  test.setTimeout(120_000)
  const config = join(agent, "config.yml")
  const original = JSON.stringify({ mcp: { shared: false }, modelRoles: { default: "vllm/gone" } })
  await writeFile(config, original)
  await writeFile(join(workspace, "hidden.txt"), "HIDDEN_FILE_MARKER")
  await writeFile(join(home, "outside.txt"), "OUTSIDE_FILE_MARKER")
  await mkdir(join(agent, "prompts"))
  await writeFile(join(agent, "prompts", "dryprobe.md"), "EXPANDED_MACRO $ARGUMENTS @hidden.txt")
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const main = page.getByRole("main")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const articles = main.getByRole("article")
  const send = button(page, "전송")
  const model = main.getByRole("combobox", { name: "모델", exact: true })
  await expect(model).toHaveAttribute("title", /^vllm\/(alpha|gamma)$/)
  const fallback = await model.getAttribute("title")
  await input.fill("확인 전 초안")
  await expect(send).toBeDisabled()
  await input.press("Enter")
  await expect(input).toHaveValue("확인 전 초안")
  await button(page, "이 모델 사용").click()
  await expect(send).toBeEnabled()
  expect(chat.calls.length).toBe(0)

  async function refuse(action: string, posts: number) {
    const submit = button(page, action)
    const history = await articles.allTextContents()
    for (const body of [
      "/session delete",
      "/model",
      "/mcp",
      "/skill:dryprobe",
      "!echo",
      "^model",
      "@hidden.txt",
      "$cmd",
      "/dryprobe 인자",
      "인라인 `/dryprobe 인자`",
      "본문\n  `@hidden.txt`",
      "인용 (@../outside.txt)",
      "본문 session://1",
      "ultrathink 확인",
      "한 줄\n+20k!",
    ]) {
      await input.fill(body)
      await submit.click()
      await expect(main.getByRole("alert")).toContainText("전송 거절")
      await expect(submit).toBeEnabled()
      await expect(input).toHaveValue(body)
      await expect(main.getByRole("list", { name: /대기열|보관된 입력/ })).toHaveCount(0)
      await expect(articles).toHaveText(history)
      expect(chat.calls.length, `${action}: ${body}`).toBe(posts)
    }
  }
  await expect(articles).toHaveCount(0)
  await refuse("전송", 0)

  // Chromium의 조합 중 Enter와 확정 후 Enter를 분리한다. Windows IME 자체는 별도 검수한다.
  await input.clear()
  const client = await page.context().newCDPSession(page)
  try {
    await client.send("Input.imeSetComposition", {
      text: "한글",
      selectionStart: 2,
      selectionEnd: 2,
    })
    await expect(input).toHaveValue("한글")
    await expect(send).toBeDisabled()
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 229 }
    await client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...enter })
    await client.send("Input.insertText", { text: "한글" })
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter })
  } finally {
    await client.detach()
  }
  await expect(input).toHaveValue("한글")
  await expect(send).toBeEnabled()
  expect(chat.calls.length).toBe(0)
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const call = chat.calls[0]
  if (!call) throw Error("Missing first request")
  expect(`vllm/${call.model}`).toBe(fallback)
  expect(call.tools).toBeUndefined()
  expect(
    /HIDDEN_FILE_MARKER|OUTSIDE_FILE_MARKER|EXPANDED_MACRO/.test(JSON.stringify(call.messages)),
  ).toBe(false)
  chat.chunk(0, "한글 응답")
  await expect(articles).toContainText(["한글", "한글 응답"])
  await refuse("추가 지시", 1)
  await refuse("후속 요청", 1)

  const url = page.url()
  const probe = "http://127.0.0.1:1/dispatch-probe"
  let loads = 0
  await page.context().route(`${probe}**`, (route) => {
    loads++
    return route.abort()
  })
  chat.finish(
    0,
    `\n\n|결과|\n|---|\n|안전|\n\n[외부 링크](${probe}) ![그림 설명](${probe}.png)\n\n<img src="${probe}.html">`,
  )
  await expect(main.getByRole("status").filter({ hasText: "완료" })).toBeVisible()
  const answer = main.getByRole("article", { name: "OMP" })
  await expect(answer.getByRole("table")).toContainText("안전")
  await expect(answer).toContainText("외부 링크 그림 설명")
  await expect(answer.locator("a, img")).toHaveCount(0)
  await expect(page).toHaveURL(url)
  expect(loads).toBe(0)
  expect(chat.calls.length).toBe(1)
  expect(await readFile(config, "utf8")).toBe(original)
})

test("R04-AC4·5 401은 원문 없이 실패로 남고, 지원하지 않는 추론은 직전 모델로 복구하며 선택한 수준만 전송한다", async ({
  launch,
  workspace,
  agent,
  ompEnv,
  chat,
}) => {
  test.setTimeout(120_000)
  const config = join(agent, "config.yml")
  const original = await readFile(config)
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const main = page.getByRole("main")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const model = main.getByRole("combobox", { name: "모델", exact: true })
  const level = main.getByRole("combobox", { name: "추론 수준" })
  const send = button(page, "전송")
  await expect(model).toHaveAttribute("title", "vllm/alpha")
  await input.fill("처음 요청")
  // 다시 열어 세대를 바꾸지 않고 실제 전송의 공개 이벤트에서 대상만 가져온다.
  const [key] = await Promise.all([
    page.evaluate(() => {
      const { promise, resolve } = Promise.withResolvers<SessionKey>()
      const unsubscribe = window.desktop.chat.onUpdate((event) => {
        if (event.type !== "state") return
        const { projectId, workspaceId, sessionId, generation } = event.chat
        unsubscribe()
        resolve({ projectId, workspaceId, sessionId, generation })
      })
      return promise
    }),
    send.click(),
  ])
  await expect.poll(() => chat.calls.length).toBe(1)
  expect(chat.calls[0]?.model).toBe("alpha")
  expect(chat.calls[0]?.tools).toBeUndefined()
  await expect(input).toHaveValue("")
  await input.fill("새로 쓴 질문")
  chat.reject(0, 401)
  await expect(main.getByRole("status").filter({ hasText: "작업 실패" })).toBeVisible()
  await expect(main.getByRole("article", { name: "나" })).toContainText("처음 요청")
  await expect(main.getByRole("article", { name: "OMP" })).toHaveCount(0)
  await expect(main).not.toContainText("PRIVATE_RESPONSE_MARKER")
  await expect(input).toHaveValue("새로 쓴 질문")
  await expect(send).toBeEnabled()
  const history = await page.evaluate((link) => window.desktop.session.history(link), key)
  expect(history.ok && history.data.messages).toEqual([{ role: "user", text: "처음 요청" }])

  // max는 유효한 수준 이름이지만 gamma 전환 후 조회한 실제 지원 목록에는 없다.
  const refused = await page.evaluate(
    (link) =>
      window.desktop.chat.choose({
        ...link,
        model: { provider: "vllm", id: "gamma" },
        thinking: "max",
      }),
    key,
  )
  expect(refused).toMatchObject({ ok: false, error: { code: "unsupported" } })
  const restored = await page.evaluate((link) => window.desktop.chat.view(link), key)
  expect(restored.ok && restored.data.options?.model).toEqual({ provider: "vllm", id: "alpha" })
  await expect(model).toHaveAttribute("title", "vllm/alpha")
  await expect(input).toHaveValue("새로 쓴 질문")
  expect(chat.calls.length).toBe(1)

  async function complete(index: number, body: string, selected: string, effort?: string) {
    await expect(input).toHaveValue(body)
    await send.click()
    await expect.poll(() => chat.calls.length).toBe(index + 1)
    const call = chat.calls[index]
    if (!call) throw Error("Missing request")
    expect(call.model).toBe(selected)
    expect(call.reasoning_effort).toBe(effort)
    expect(call.tools).toBeUndefined()
    expect(
      call.messages.some(
        ({ role, content }) => role === "user" && JSON.stringify(content).includes(body),
      ),
    ).toBe(true)
    expect(JSON.stringify(call.messages).includes("PRIVATE_RESPONSE_MARKER")).toBe(false)
    chat.finish(index, `확인한 답변 ${index}`)
    await expect(main).toContainText(`확인한 답변 ${index}`)
    await expect(main.getByRole("status").filter({ hasText: "완료" })).toBeVisible()
    expect(chat.calls.length).toBe(index + 1)
  }
  await complete(1, "새로 쓴 질문", "alpha")
  await model.selectOption({ label: "vllm/gamma" })
  await expect(model).toHaveAttribute("title", "vllm/gamma")
  for (const [index, effort] of ["low", "high"].entries()) {
    const body = `추론 확인 ${index}`
    await input.fill(body)
    await level.selectOption(effort)
    await expect(level).toHaveValue(effort)
    await expect(send).toBeEnabled()
    expect(chat.calls.length).toBe(index + 2)
    await complete(index + 2, body, "gamma", effort)
  }
  await expect(main).not.toContainText("PRIVATE_RESPONSE_MARKER")
  expect(await readFile(config)).toEqual(original)
})
