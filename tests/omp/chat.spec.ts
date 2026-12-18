import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { button, connect, create } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedVersion } from "./environment"

test("R11-AC5 활성 세션의 기록된 역할을 전역과 프로젝트로 분리하고 실제 설정과 입력을 보존한다", async ({
  launch,
  workspace,
  agent,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(86000)
  const source = join(agent, "config.yml")
  const secret = "custom-private-sentinel"
  const project = join(workspace, ".omp", "config.yml")
  const global = JSON.stringify({
    mcp: { shared: false },
    modelRoles: {
      default: "vllm/alpha",
      smol: "vllm/gamma:low",
      slow: "vllm/alpha",
      advisor: "vllm/absent",
      [secret]: "vllm/alpha",
    },
  })
  const local = JSON.stringify({
    modelRoles: { slow: "vllm/gamma", plan: "vllm/gamma:low", advisor: "vllm/alpha:low" },
  })
  await mkdir(join(workspace, ".omp"), { recursive: true })
  await writeFile(source, global)
  await writeFile(project, local)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const main = await app.browserWindow(page)
  await main.evaluate((w) => w.setContentSize(1536, 960))
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  await expect(input).toBeEditable({ timeout: 12000 })
  await input.fill("기존 초안 유지")
  await button(page, "설정").click()
  await button(page, "제공자·모델").click()
  const dialog = page.getByRole("dialog", { name: "설정", exact: true })
  await expect(dialog).toBeVisible()
  await dialog.screenshot({ path: info.outputPath("role-settings.png") })
  const load = button(page, "역할 설정 확인")
  await load.click({ timeout: 4500 })
  const table = dialog.getByRole("table", { name: "기록된 설정" })
  await expect(table.getByRole("columnheader")).toHaveText(["역할", "전역", "프로젝트"])
  await expect(table.getByRole("row", { name: /Default/ }).getByRole("cell")).toHaveText([
    "vllm/alpha",
    "미지정",
  ])
  await expect(table.getByRole("row", { name: /Smol/ }).getByRole("cell")).toHaveText([
    "vllm/gamma:low",
    "미지정",
  ])
  await expect(table.getByRole("row", { name: /Plan/ }).getByRole("cell")).toHaveText([
    "미지정",
    "vllm/gamma:low",
  ])
  await expect(table.getByRole("row")).toHaveCount(6)
  const slow = table.getByRole("row", { name: /Slow/ }).getByRole("cell")
  await expect(slow.first()).toHaveAccessibleName("vllm/alpha 프로젝트 값 우선")
  await expect(slow.last()).toHaveText("vllm/gamma")
  await expect(slow.last()).toHaveAccessibleDescription("기록 기준 예상")
  await expect(table.getByRole("row", { name: /Advisor/ }).getByRole("cell")).toHaveText([
    "사용 불가",
    "확인 필요",
  ])
  await expect(dialog).not.toContainText(/vllm\/(?:absent|alpha:low)/)
  await expect(
    table.getByRole("row", { name: /Plan/ }).getByRole("cell").last(),
  ).toHaveAccessibleDescription("기록 기준 예상")
  await expect(dialog).not.toContainText(secret)
  await expect(load).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(button(page, "목록 조회")).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(load).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(table).toBeVisible()
  await expect(load).toBeFocused()
  await dialog.screenshot({ path: info.outputPath("role-layers.png") })
  await button(page, "목록 조회").click()
  await dialog.getByRole("searchbox", { name: "제공자·모델 검색" }).fill("vllm/alpha")
  const details = dialog.locator("details").filter({ hasText: "vllm/alpha" })
  await details.locator("summary").press("Enter")
  await expect(details).toContainText("전역: Default, Slow · 확인 불가: Advisor")
  await expect(details).toContainText("프로젝트: 확인 불가: Advisor")
  await expect(details).not.toContainText(/gamma|absent|custom-private-sentinel/)
  await details.scrollIntoViewIfNeeded()
  await dialog.screenshot({ path: info.outputPath("model-role-details.png") })
  await page.keyboard.press("Escape")
  await expect(input).toHaveValue("기존 초안 유지")
  expect(chat.calls).toHaveLength(0)
  expect(await readFile(source, "utf8")).toBe(global)
  expect(await readFile(project, "utf8")).toBe(local)
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await main.evaluate((w) => w.setSize(640, 440))
  await main.dispose()
  await button(page, "Providers & models").click()
  await expect(page.getByRole("table", { name: "Recorded settings" })).toHaveCount(0)
  await button(page, "Check role settings").click()
  const en = page.getByRole("table", { name: "Recorded settings" })
  await expect(en.getByRole("columnheader")).toHaveText(["Role", "Global", "Project"])
  await expect(en.getByRole("cell", { name: /Overridden by project/ })).toHaveCount(1)
  await expect(en.getByRole("row", { name: /Advisor/ }).getByRole("cell")).toHaveText([
    "Unavailable",
    "Check setting",
  ])
  await expect(
    en
      .getByRole("row", { name: /Default/ })
      .getByRole("cell")
      .first(),
  ).toHaveAccessibleDescription("Expected from settings")
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toContainText(
    "Advisor off",
  )
  await en.getByRole("row", { name: /Advisor/ }).scrollIntoViewIfNeeded()
  await expect(en.getByRole("row", { name: /Advisor/ })).toBeInViewport({ ratio: 1 })
  expect(await en.evaluate((t) => t.scrollWidth <= t.clientWidth + 1)).toBe(true)
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.screenshot({ path: info.outputPath("role-small-dark.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await settings.screenshot({ path: info.outputPath("role-contrast.png") })
  await page.keyboard.press("Escape")
  await expect(settings).not.toBeVisible()
  expect(chat.calls).toHaveLength(0)
  expect(await readFile(source, "utf8")).toBe(global)
  expect(await readFile(project, "utf8")).toBe(local)
})
test("R01-AC2 작은 창에 두 패널을 복원하고 다시 연 뒤 같은 대화에서 입력한다", async ({
  launch,
  project,
  ompEnv,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv, 1)
  const page = await connect(app, project)
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960)
  })
  const title = "양쪽 패널을 다시 연 뒤에도 긴 대화 제목과 작업 위치를 함께 확인하기"
  await create(page, title)
  const left = page.getByRole("separator", { name: "왼쪽 패널 너비" })
  await left.press("ArrowRight")
  await expect(left).toHaveAttribute("aria-valuenow", "280")
  await page.keyboard.press("Control+Shift+b")
  const right = page.getByRole("separator", { name: "오른쪽 패널 너비" })
  await right.press("ArrowLeft")
  await expect(right).toHaveAttribute("aria-valuenow", "454")
  await page.getByRole("textbox", { name: "메시지", exact: true }).fill("복원한 초안")
  await page.screenshot({ path: info.outputPath("panels-wide.png") })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([640, 440])

  const next = await launch("ko", ompEnv, 1.5)
  const reopened = await next.firstWindow()
  await next.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark"
  })
  const client = await reopened.context().newCDPSession(reopened)
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 640,
    height: 440,
    deviceScaleFactor: 1.5,
    mobile: false,
  })
  await expect
    .poll(() => reopened.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
    .toEqual([640, 440, 1.5])
  const sidebar = reopened.getByRole("navigation")
  const tools = reopened.getByRole("tablist")
  await expect(tools).toBeInViewport({ ratio: 1 })
  await sidebar.getByRole("button", { name: title, exact: true }).click()
  const input = reopened.getByRole("textbox", { name: "메시지", exact: true })
  await expect(input).toHaveValue("복원한 초안")
  await reopened.screenshot({ path: info.outputPath("panels-restored.png") })
  const heading = reopened.getByRole("heading", { name: title, level: 1 })
  await expect(heading).toHaveAttribute("title", title)
  expect(
    await heading.evaluate(
      (el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1,
    ),
  ).toBe(true)
  const location = reopened.getByRole("main").getByTitle(project, { exact: true })
  for (const line of [heading, location]) {
    await expect(line).toBeInViewport({ ratio: 1 })
    expect(await line.evaluate((el) => el.clientHeight >= el.scrollHeight), line.toString()).toBe(
      true,
    )
  }
  await expect(input).toBeInViewport({ ratio: 1 })
  await input.click()
  await reopened.keyboard.press("End")
  await reopened.keyboard.type(" + panel")
  await reopened.keyboard.press("Control+b")
  await expect(sidebar).toBeHidden()
  await reopened.keyboard.press("Control+Shift+b")
  await expect(tools).toBeHidden()
  for (const title of ["왼쪽 패널", "오른쪽 패널"]) {
    const toggle = button(reopened, title)
    await expect(toggle).toBeInViewport({ ratio: 1 })
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-pressed", "true")
  }
  await expect(sidebar).toBeInViewport({ ratio: 1 })
  await expect(tools).toBeInViewport({ ratio: 1 })
  await expect(input).toHaveValue("복원한 초안 + panel")
  await expect(input).toBeInViewport({ ratio: 1 })
  await reopened.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await input.focus()
  await reopened.screenshot({ path: info.outputPath("panels-contrast.png") })
  await reopened.emulateMedia({ forcedColors: "none", reducedMotion: "no-preference" })
  const send = button(reopened, "전송")
  await expect(send).toBeInViewport({ ratio: 1 })
  expect(chat.calls).toHaveLength(0)
  await send.click()
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.finish(0, "패널을 연 뒤 받은 답변")
  expect(JSON.stringify(chat.calls[0]?.messages.at(-1)?.content)).toContain("복원한 초안 + panel")
  await expect(reopened.getByRole("region", { name: "대화 이력" })).toContainText(
    "패널을 연 뒤 받은 답변",
  )
  await reopened.keyboard.press("Control+Comma")
  await reopened.getByRole("combobox", { name: "언어" }).selectOption("en")
  await expect(reopened.getByRole("dialog", { name: "Settings" })).toBeVisible()
  await reopened.keyboard.press("Escape")
  await expect(reopened.getByRole("textbox", { name: "Message", exact: true })).toBeInViewport({
    ratio: 1,
  })
  await reopened.screenshot({ path: info.outputPath("panels-en.png") })
  await client.send("Emulation.clearDeviceMetricsOverride")
  await next.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960),
  )
  for (const [name, width] of [
    ["Left panel width", "280"],
    ["Right panel width", "454"],
  ] as const) {
    await expect(reopened.getByRole("separator", { name })).toHaveAttribute("aria-valuenow", width)
  }
  expect(chat.calls).toHaveLength(1)
})

test("R04-AC1·4·5 실제 한글 조각, 접수와 완료, 실행 전 선택과 원본 설정 유지", async ({
  launch,
  workspace,
  agent,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(120_000)
  const original = await readFile(join(agent, "config.yml"), "utf8")
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const main = page.getByRole("main")
  await expect(main).toContainText("vllm/alpha")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  await expect(input).toBeEditable({ timeout: 4000 })
  await input.fill("한글")
  await input.press("Shift+Enter")
  await input.pressSequentially("markdown")
  await expect(input).toHaveValue("한글\nmarkdown")
  expect(chat.calls).toHaveLength(0)
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const call = chat.calls[0]
  if (!call) throw new Error("Expected OMP request")
  expect(call.model).toBe("alpha")
  expect(call.tools).toBeUndefined()
  expect(JSON.stringify(call.messages)).toContain("한글\\nmarkdown")
  await expect(input).toHaveValue("")
  await input.fill("새로운 초안")
  chat.chunk(0, "답변 첫 조각")
  await expect(main).toContainText("답변 첫 조각")
  await expect(button(page, "중단")).toBeEnabled()
  await page.screenshot({ path: info.outputPath("streaming.png") })
  chat.finish(
    0,
    " — **두 번째**\n\n```ts\nconst value = 42\n```\n\n<script>throw new Error()</script>",
  )
  await expect(main.locator("strong").filter({ hasText: "두 번째" })).toContainText("두 번째")
  await expect(main.locator("pre")).toContainText("const value = 42")
  await expect(main.locator("script")).toHaveCount(0)
  await expect(main).toContainText("완료")
  await expect(input).toHaveValue("새로운 초안")
  expect((await main.innerText()).match(/답변 첫 조각/g)).toHaveLength(1)
  expect(chat.calls).toHaveLength(1)
  await page.screenshot({ path: info.outputPath("answered.png") })
  expect(await readFile(join(agent, "config.yml"), "utf8")).toBe(original)
})

test("R01-AC1 / R04-AC6·7 영어 다크 최소 창에서 대기와 중단을 키보드로 조작한다", async ({
  launch,
  workspace,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(117000)
  // 같은 버전의 전후 화면은 같은 배율로 비교한다. CI의 19.6.0은 기본 배율이다.
  const app = await launch("ko", ompEnv, expectedVersion === "19.6.1" ? 1.5 : undefined)
  const page = await connect(app, workspace)
  await button(page, "Local 세션 시작").click()
  const main = page.getByRole("main")
  await expect(main).toContainText("vllm/alpha")
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible()
  await page.keyboard.press("Escape")
  const input = main.getByRole("textbox", { name: "Message", exact: true })
  await input.fill("First question")
  await expect(button(page, "Send")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.chunk(0, "Partial answer / 한글 조각")
  await expect(main.getByRole("region", { name: "Conversation history" })).toContainText(
    "Partial answer",
  )
  await expect(button(page, "Stop")).toBeEnabled()
  await expect(button(page, "Stop")).toHaveCSS("background-color", "rgb(120, 180, 255)")
  await expect(
    main
      .getByRole("region", { name: "Conversation history" })
      .getByText("First question", { exact: true }),
  ).toHaveCSS("background-color", "rgb(39, 53, 73)")
  await page.screenshot({ path: info.outputPath("dark-english-stream.png") })
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
    await input.fill("Next question in the same session")
    await input.press("Enter")
    const list = main.getByRole("list", { name: "Queue" })
    await expect(list).toContainText("Next question")
    await expect(button(page, "Stop")).toBeInViewport({ ratio: 1 })
    await expect(input).toBeInViewport({ ratio: 1 })
    await expect(page.locator("html")).toHaveCSS("background-color", "rgb(23, 29, 38)")
    await expect(main.getByText("Partial answer / 한글 조각", { exact: true })).toBeInViewport({
      ratio: 0.5,
      timeout: 3200,
    })
    await button(page, "Stop").focus()
    await page.screenshot({ path: info.outputPath("dark-english-small.png") })
    const guidance = main.getByText(/^OMP tells the model to prioritize steering/)
    await guidance.scrollIntoViewIfNeeded()
    await expect(guidance).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("dark-english-hint-small.png") })
    await list.scrollIntoViewIfNeeded()
    await expect(button(page, "Stop")).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(main.getByRole("list", { name: "Saved inputs" })).toContainText("Next question")
    await expect(button(page, "Move to input")).toBeVisible()
    await expect(main.getByRole("status").filter({ hasText: "Stopped" })).toBeVisible()
    await page.screenshot({ path: info.outputPath("dark-english-recalled.png") })
    await button(page, "Move to input").press("Enter")
    await expect(input).toHaveValue("Next question in the same session")
    await expect(button(page, "Send")).toBeEnabled()
    expect(chat.calls).toHaveLength(1)
  } finally {
    // 실패 중 열린 응답이 종료 확인창에서 테스트를 막지 않아야 한다.
    if (
      await button(page, "Stop")
        .isEnabled({ timeout: 400 })
        .catch(() => false)
    ) {
      await button(page, "Stop").click({ timeout: 3000 })
      await expect(button(page, "Send")).toBeVisible()
    }
  }
})

test("R01-AC5·R04-AC4 현재 대화의 모델을 검색하고 명시적으로 바꿔도 초안과 설정은 보존한다", async ({
  launch,
  workspace,
  agent,
  ompEnv,
  chat,
}, info) => {
  test.setTimeout(105000)
  const file = join(agent, "config.yml")
  const original = await readFile(file)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const main = page.getByRole("main")
  const dialog = page.getByRole("dialog")
  const input = main.getByRole("textbox", { name: "메시지", exact: true })
  const model = main.getByRole("combobox", { name: "모델", exact: true })
  const search = dialog.getByRole("searchbox")
  const draft = "한글 초안을 그대로 보관"
  await button(page, "Local 세션 시작").click()
  await page.keyboard.press("Control+k")
  await search.fill("모델 변경")
  await expect(dialog).not.toBeVisible({ timeout: 30000 })
  await expect(model).toHaveAttribute("title", "vllm/alpha")
  await expect(model).toBeEnabled()
  await input.fill(draft)
  await input.press("Control+k")
  await search.fill("모델 변경")
  await page.screenshot({ path: info.outputPath("model-command-ko.png") })
  const gamma = dialog.getByRole("button", { name: /vllm\/gamma/ })
  await expect(gamma).toBeVisible()
  await expect(dialog.getByRole("button", { name: /vllm\/alpha/ })).toContainText("현재")
  await search.press("Escape")
  await expect(input).toBeFocused()
  await expect(input).toHaveValue(draft)
  await expect(model).toHaveAttribute("title", "vllm/alpha")
  await input.press("Control+k")
  await search.fill("VLLM/")
  await search.press("ArrowDown")
  await expect(gamma).toHaveAttribute("aria-current", "true")
  await search.press("Enter")
  await expect(model).toHaveAttribute("title", "vllm/gamma")
  await expect(main.getByRole("combobox", { name: "추론 수준" })).toBeVisible()
  await expect(input).toHaveValue(draft)
  expect(chat.calls).toHaveLength(0)
  await page.screenshot({ path: info.outputPath("model-selected-ko.png") })
  await page.keyboard.press("Control+Comma")
  await dialog.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await dialog.getByRole("combobox", { name: "언어" }).selectOption("en")
  await page.keyboard.press("Escape")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await page.keyboard.press("Control+k")
  await search.fill("Change model")
  await expect(gamma).toContainText("Current")
  await expect(gamma).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("model-command-en.png") })
  await page.emulateMedia({ forcedColors: "active" })
  await search.fill("Alpha")
  await expect(gamma).toHaveCount(0)
  const alpha = dialog.getByRole("button", { name: /vllm\/alpha/ })
  await expect(alpha).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("model-command-contrast.png") })
  await alpha.click()
  await expect(main.getByRole("combobox", { name: "Model", exact: true })).toHaveAttribute(
    "title",
    "vllm/alpha",
  )
  await expect(main.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(draft)
  expect(chat.calls).toHaveLength(0)
  expect(await readFile(file)).toEqual(original)
})
