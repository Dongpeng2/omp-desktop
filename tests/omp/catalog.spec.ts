import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, prompt } from "../e2e/consent"
import { button, chooseFolder, connect } from "./actions"
import { expect, expectedVersion, test } from "./environment"

test("R11-AC1 로그인 후보와 실제 사용 가능한 로컬 모델을 분리해 조회한다", async ({
  launch,
  workspace,
  ompEnv,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "설정").click()
  await button(page, "제공자·모델").click({ timeout: 3000 })
  const dialog = page.getByRole("dialog")
  await button(page, "목록 조회").click()
  await expect(dialog).toContainText("openai-codex")
  await expect(dialog).toContainText("Alpha")
  await expect(dialog.getByText(/인증 방식을 보고하지 않습니다/)).toHaveCount(1)
  await expect(dialog).not.toContainText(/저장된 인증 정보|인증 정보 저장 여부/)
  await expect(dialog.getByRole("combobox", { name: "상태 필터" })).toBeVisible()
  await page.screenshot({ path: info.outputPath("catalog.png") })
  const model = dialog.locator("summary").filter({ hasText: "vllm/alpha" })
  await expect(dialog.getByText("입력: 텍스트, 이미지")).toHaveCount(0)
  await model.press("Enter")
  await expect(model).toBeFocused()
  await expect(dialog.getByText("입력: 텍스트, 이미지")).toBeVisible()
  await expect(dialog.getByText("역할 미조회")).toBeVisible()
  await page.screenshot({ path: info.outputPath("model-details.png") })
  await model.press("Space")
  await expect(dialog.getByText("입력: 텍스트, 이미지")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await button(page, "Providers & models").click()
  await button(page, "Load catalog").click()
  await expect(dialog.getByText(/Sign-in method: not reported by this OMP version/)).toHaveCount(1)
  const search = dialog.getByRole("searchbox", { name: "Search providers and models" })
  await search.fill("openai-codex")
  await expect(dialog.getByText("openai-codex", { exact: true })).toBeVisible()
  await expect(dialog.getByText("openai-codex-device", { exact: true })).toBeVisible()
  await expect(dialog).toContainText("No auth source reported")
  await expect(dialog).not.toContainText(/Saved credentials|whether credentials are saved/)
  expect(
    await dialog.evaluate((el) =>
      Array.from(el.querySelectorAll("section")).every(
        (group) => group.scrollWidth <= group.clientWidth + 1,
      ),
    ),
  ).toBe(true)
  await page.screenshot({ path: info.outputPath("catalog-small-dark.png") })
  await search.fill("vllm/alpha")
  await model.press("Enter")
  const formats = dialog.getByText("Input: Text, Image")
  await expect(formats).toBeVisible()
  await dialog.getByText("Roles not checked").scrollIntoViewIfNeeded()
  await expect(formats).toBeInViewport({ ratio: 1 })
  await expect(model).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("model-details-dark.png") })
})

for (const missing of [true, false]) {
  const title = missing
    ? "기본 모델이 없어도 관리 전용으로 열고 설정과 전송 차단을 유지한다"
    : "기본 연결 시작 실패를 모델 후보 없음과 구별해 관리 전용으로 연다"
  test(`R11-AC1 ${title}`, async ({ launch, agent, workspace, ompEnv }, info) => {
    const config = join(agent, "config.yml")
    const original = JSON.stringify({
      mcp: { shared: false },
      ...(!missing && { modelRoles: { default: "vllm/absent" } }),
    })
    await writeFile(config, original)
    await unlink(join(agent, "models.yml"))
    const app = await launch(
      "ko",
      { ...ompEnv, NODE_USE_ENV_PROXY: "1", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" },
      1.5,
    )
    const page = await app.firstWindow()
    const main = await app.browserWindow(page)
    await main.evaluate((w) => w.setContentSize(1536, 960))
    await page.emulateMedia({ colorScheme: "light" })
    await button(page, "OMP 준비").click()
    await button(page, "연결 확인").click()
    await answer(await prompt(app), "연결")
    const dialog = page.getByRole("dialog")
    const reason = missing
      ? "관리 전용 · 사용할 수 있는 모델 후보가 없습니다."
      : "관리 전용 · 기본 연결을 시작하지 못했습니다."
    await expect(dialog).toContainText(reason, missing ? { timeout: 12000 } : {})
    await page.screenshot({ path: info.outputPath("setup.png"), mask: [dialog.locator("code")] })
    await page.keyboard.press("Escape")
    const bar = page.getByRole("contentinfo")
    const status = bar.getByRole("button", { name: /^OMP v/ })
    await bar.getByRole("button", { name: "터미널" }).focus()
    await page.keyboard.press("Shift+Tab")
    await expect(status).toBeFocused()
    await page.screenshot({ path: info.outputPath("ko-light.png") })
    await expect(status).toContainText(`OMP v${expectedVersion} 설치됨`, { timeout: 2000 })
    await expect(status).not.toContainText("관리 전용")
    await expect(status).toContainText(
      missing ? "대화 불가: 모델 없음" : "대화 불가: 연결 시작 실패",
    )
    await expect(status).toHaveAccessibleName(/대화 불가.*관리 전용/)
    await expect(status).toHaveAccessibleDescription(/OMP 준비.*RPC-UI v2/)
    await page.keyboard.press("Enter")
    await expect(dialog).toContainText(reason)
    await expect(dialog).toContainText("제공자·모델에서 구성을 확인하고 다시 연결하세요.")
    if (missing) {
      await button(page, "제공자·모델").click()
      await button(page, "목록 조회").click()
      await expect(dialog).toContainText("사용 가능한 모델 후보가 없습니다.")
      await expect(dialog).toContainText("openai-codex")
      await button(page, "OMP 설정").click()
      const search = dialog.getByRole("searchbox", { name: "OMP 설정 검색" })
      await search.fill("symbolPreset")
      await expect(dialog.getByText("아이콘 및 기호 프리셋", { exact: true })).toBeVisible()
      await dialog.screenshot({ path: info.outputPath("cli-management.png") })
    }
    await button(page, "진단 센터").click()
    const report = dialog.getByRole("textbox", { name: "보고서 미리보기" })
    await expect(report).toHaveValue(/RPC-UI v2/)
    await page.screenshot({ path: info.outputPath("diagnostic-reason.png") })
    const summary = await report.inputValue()
    expect(summary).not.toMatch(/vllm|absent|127.0.0.1/i)
    expect(summary).not.toContain(agent)
    expect(summary).toContain(reason)
    await page.keyboard.press("Escape")
    await expect(status).toBeFocused()
    await page.keyboard.press("Control+Comma")
    await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
    await page.getByRole("combobox", { name: "언어" }).selectOption("en")
    await page.keyboard.press("Escape")
    await page.screenshot({ path: info.outputPath("en-dark.png") })
    await main.evaluate((w) => w.setSize(640, 440))
    await main.dispose()
    await expect(bar).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("en-small-dark.png") })
    await expect(status).toContainText(`OMP v${expectedVersion} installed`)
    await expect(status).not.toContainText("Management only")
    await expect(status).toHaveAccessibleName(/Chat unavailable.*Management only/)
    await expect(status).toHaveAccessibleDescription(/Set up OMP.*RPC-UI v2/)
    await expect(status).toContainText(
      missing ? "Chat unavailable: no models" : "Chat unavailable: startup failed",
    )
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    await page.screenshot({ path: info.outputPath("contrast.png") })
    await expect(bar.getByRole("button", { name: "Terminal" })).toBeInViewport({ ratio: 1 })
    await status.click()
    await expect(dialog).toContainText("Chat is disabled. Check Providers & models and reconnect.")
    await button(page, "Diagnostics").click()
    const englishReport = dialog.getByRole("textbox", { name: "Report preview" })
    await expect(englishReport).toHaveValue(/RPC-UI v2/)
    await page.screenshot({ path: info.outputPath("diagnostic-small.png") })
    expect(await englishReport.inputValue()).toContain(
      missing
        ? "Management only. No models are available."
        : "Management only. Normal startup failed.",
    )
    await button(page, "General").click()
    await page.getByRole("combobox", { name: "Language" }).selectOption("ko")
    await page.keyboard.press("Escape")
    await page.emulateMedia({ forcedColors: "none" })
    await page.screenshot({ path: info.outputPath("ko-small-dark.png") })
    execFileSync(
      join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe"),
      ["init", "--quiet", "--initial-branch=main"],
      {
        cwd: workspace,
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: workspace,
          USERPROFILE: workspace,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "NUL",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    )
    await chooseFolder(app, workspace)
    await button(page, "폴더 열기").click()
    await answer(await prompt(app), "폴더 신뢰")
    await expect(button(page, "Local 세션 시작")).toBeDisabled()
    await expect(bar.getByText("main", { exact: true })).toBeVisible()
    await page.keyboard.press("Control+Comma")
    await page.getByRole("combobox", { name: "언어" }).selectOption("en")
    await page.keyboard.press("Escape")
    await expect(status).toBeInViewport({ ratio: 1 })
    await expect(bar.getByRole("button", { name: "Terminal" })).toBeInViewport({ ratio: 1 })
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await bar.screenshot({ path: info.outputPath("compact-branch.png") })
    expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(original))
  })
}

test("R11-AC1 역할과 모델 파일이 없어도 후보가 있으면 관리 연결을 대화 연결로 쓰지 않는다", async ({
  launch,
  agent,
  workspace,
  ompEnv,
}, info) => {
  const config = join(agent, "config.yml")
  const original = JSON.stringify({ mcp: { shared: false } })
  await writeFile(config, original)
  await unlink(join(agent, "models.yml"))
  const app = await launch("ko", {
    ...ompEnv,
    NODE_USE_ENV_PROXY: "1",
    OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    OPENAI_API_KEY: `local-test-${randomUUID()}`,
  })
  const page = await connect(app, workspace)
  await expect(button(page, "Local 세션 시작")).toBeEnabled()
  await page.getByRole("contentinfo").screenshot({ path: info.outputPath("connected.png") })
  expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(original))
})

test("R11-AC6 선택한 OMP의 한영 메뉴·고정 선택지를 실제 값과 구별하고 키보드로 찾는다", async ({
  launch,
  ompEnv,
  agent,
  workspace,
}, info) => {
  test.setTimeout(105000)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const config = join(agent, "config.yml")
  const original = await readFile(config)
  const win = await app.browserWindow(page)
  await win.evaluate((w) => w.setContentSize(1536, 960))
  await page.emulateMedia({ colorScheme: "light" })
  await button(page, "설정").click()
  const dialog = page.getByRole("dialog")
  const menu = dialog.getByRole("searchbox", { name: "설정 검색" })
  await menu.fill("CLI")
  await menu.press("Enter")
  const search = dialog.getByRole("searchbox", { name: "OMP 설정 검색" })
  await expect(search).toBeVisible({ timeout: 4000 })
  await expect(dialog).toContainText(expectedVersion)
  await expect(dialog).toContainText("Desktop 테마")
  const filter = dialog.getByRole("combobox", { name: "설정 분류" })
  await expect(filter.getByRole("option")).toHaveText([
    "모든 분류",
    "외관",
    "모델",
    "상호작용",
    "컨텍스트",
    "메모리",
    "파일",
    "셸",
    "도구",
    "작업",
    "제공자",
  ])
  await search.focus()
  await page.screenshot({ path: info.outputPath("cli-browser-ko.png") })
  await search.fill("제공자별 동시 요청 한도")
  await expect(dialog.getByText("providers.maxInFlightRequests", { exact: true })).toBeVisible()
  await search.press("Tab")
  await expect(filter).toBeFocused()
  await filter.press("Home")
  await filter.press("ArrowDown")
  await expect(dialog).toContainText("일치하는 항목이 없습니다.")
  await dialog.screenshot({ path: info.outputPath("cli-empty-ko.png") })
  await filter.press("End")
  await expect(filter).toHaveValue("providers")
  await search.fill("Long (1h+)")
  const summary = dialog.locator("summary").filter({ hasText: "providers.cacheRetention" })
  await filter.press("Tab")
  await expect(summary).toBeFocused()
  await summary.press("Enter")
  await expect(dialog.getByText(/Short \(5m\)/)).toBeVisible()
  await expect(dialog.getByText("Prompt Cache Retention", { exact: true })).toBeVisible()
  await dialog.screenshot({ path: info.outputPath("cli-detail-ko.png") })
  await summary.press("Space")
  await expect(dialog.getByText(/Short \(5m\)/)).toBeHidden()
  await filter.selectOption("all")
  await search.fill("out.enabled")
  if (expectedVersion === "19.6.0")
    await expect(dialog.getByText("out.enabled", { exact: true })).toBeVisible()
  else await expect(dialog).toContainText("일치하는 항목이 없습니다.")
  await search.fill("advisor.maxNotesPerUpdate")
  await expect(dialog).toContainText("표시 조건 미확인")
  await dialog.screenshot({ path: info.outputPath("cli-condition.png") })
  await button(page, "일반").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await win.evaluate((w) => w.setSize(640, 440))
  await win.dispose()
  await button(page, "OMP settings").click()
  const query = dialog.getByRole("searchbox", { name: "Search OMP settings" })
  await expect(query).toHaveValue("")
  const bounds = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio])
  expect(bounds[0]).toBe(640)
  expect([440, 441]).toContain(bounds[1])
  expect(bounds[2]).toBe(1.5)
  await dialog.screenshot({ path: info.outputPath("cli-compact-en.png") })
  await query.fill("externalThinking")
  const external = dialog.locator("summary").filter({ hasText: "externalThinking" })
  await external.press("Enter")
  const warning = dialog.getByText(/account-level enforcement/)
  await warning.scrollIntoViewIfNeeded()
  await expect(warning).toBeInViewport()
  await expect(query).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeInViewport({
    ratio: 1,
  })
  expect(
    await dialog.evaluate((el) =>
      Array.from(el.querySelectorAll("section, details, li")).every(
        (n) => n.scrollWidth <= n.clientWidth + 1,
      ),
    ),
  ).toBe(true)
  await dialog.screenshot({ path: info.outputPath("cli-warning-en.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await query.fill("테마")
  const theme = dialog.locator("summary").filter({ hasText: "theme.dark" })
  await theme.press("Enter")
  await expect(theme).toBeFocused()
  await expect(dialog).toContainText("Choices depend on the running CLI.")
  await page.screenshot({ path: info.outputPath("cli-contrast.png") })
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  expect(await readFile(config)).toEqual(original)
})

test("R11-AC7 한 항목의 config.yml 기록을 요청하고 적용 여부와 구별한다", async ({
  launch,
  agent,
  workspace,
  ompEnv,
}, info) => {
  test.setTimeout(100000)
  const globalFile = join(agent, "config.yml")
  const projectFile = join(workspace, ".omp", "config.yml")
  const globalText =
    "mcp:\n  shared: false\nmodel:\n  default: vllm/alpha\ntui:\n  autoGraph: 'off'\n  vimMode: true\n  maxFps: 15\n"
  const projectText = "tui:\n  autoGraph: off\n  vimMode: false\n  maxFps: 60\n"
  await writeFile(globalFile, globalText)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  await mkdir(join(workspace, ".omp"), { recursive: true })
  await button(page, "설정").click()
  const panel = page.getByRole("dialog")
  await button(page, "OMP 설정").click()
  const query = panel.getByRole("searchbox", { name: "OMP 설정 검색" })
  await expect(panel).toContainText(expectedVersion)
  const findRow = (id: string) =>
    panel.locator("details").filter({ has: page.getByText(id, { exact: true }) })
  const lookup = async (id: string) => {
    await query.fill(id)
    const row = findRow(id)
    await row.locator("summary").press("Enter")
    return row
  }
  const graph = await lookup("tui.autoGraph")
  const compare = button(page, "이 항목의 기록 확인")
  const output = graph.getByRole("group", { name: "config.yml 기록" })
  await expect(output).toHaveCount(0)
  await expect(graph).toContainText("선택지:")
  await panel.screenshot({ path: info.outputPath("one-graph-ko.png") })
  await expect(compare).toBeVisible({ timeout: 5000 })
  await compare.press("Enter")
  await expect(output).toContainText("프로젝트파일 없음")
  await writeFile(projectFile, projectText, { flag: "wx" })
  await button(page, "저장된 값 확인").press("Enter")
  const table = panel.getByRole("table", { name: "저장된 설정 기록" })
  await expect(table.getByRole("row", { name: /스크롤 막대/ })).toContainText("미지정미지정")
  await panel.screenshot({ path: info.outputPath("latest-table-ko.png") })
  await expect(output).toHaveCount(0)
  await compare.press("Enter")
  await expect(table).toHaveCount(0)
  await expect(button(page, "이 항목 다시 확인")).toBeFocused()
  await expect(output).toContainText("전역Off")
  await expect(output).toContainText("프로젝트확인 필요")
  await expect(graph).toContainText("프로젝트 기록의 적용 여부는 확인할 수 없습니다.")
  await expect(output).not.toContainText(/vllm|alpha|off|[a-f0-9]{64}|[A-Z]:\\/)
  await panel.screenshot({ path: info.outputPath("one-checked-ko.png") })
  await graph.locator("summary").press("Space")
  await expect(output).toHaveCount(0)
  const fps = await lookup("tui.maxFps")
  const rates = fps.getByRole("group", { name: "config.yml 기록" })
  await expect(rates).toHaveCount(0)
  await compare.press("Enter")
  await expect(rates).toContainText("전역15 fps프로젝트메뉴 밖 숫자")
  await expect(rates).not.toContainText(/60|vllm|alpha|[a-f0-9]{64}|[A-Z]:\\/)
  await expect(fps).toContainText("프로젝트 기록의 적용 여부는 확인할 수 없습니다.")
  await expect(rates).toBeInViewport({ ratio: 1 })
  await panel.screenshot({ path: info.outputPath("number-ko.png") })
  for (const id of [
    "steeringMode",
    "doubleEscapeAction",
    "startup.changelogMode",
    "statusLine.contextLine",
    "task.eager",
    "colorBlindMode",
    "symbolPreset",
    "model.loopGuard.checkAssistantContent",
    "tui.scrollbar",
  ]) {
    const row = await lookup(id)
    await expect(row).toHaveAttribute("open", "")
    await expect(compare).toHaveCount(0)
  }
  if (expectedVersion === "19.6.0") {
    await lookup("out.enabled")
    await compare.click()
    await expect(panel.getByRole("group", { name: "config.yml 기록" })).toContainText(
      "전역미지정프로젝트미지정",
    )
  } else {
    await query.fill("out.enabled")
    await expect(panel).toContainText("일치하는 항목이 없습니다.")
  }
  const conditional = await lookup("lsp.projectConfig")
  await compare.click()
  await expect(conditional).toContainText("프로젝트 기록은 CLI의 표시 조건에 영향을 줍니다.")
  await panel.screenshot({ path: info.outputPath("one-conditional-ko.png") })
  await button(page, "일반").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  const main = await app.browserWindow(page)
  await main.evaluate((w) => w.setSize(640, 440))
  await main.dispose()
  await button(page, "OMP settings").click()
  const find = panel.getByRole("searchbox", { name: "Search OMP settings" })
  await find.fill("tui.vimMode")
  await findRow("tui.vimMode").locator("summary").press("Enter")
  const read = button(page, "Check this record")
  await read.press("Enter")
  const records = panel.getByRole("group", { name: "config.yml records" })
  await expect(records).toContainText("GlobalOnProjectOff")
  const note = panel.getByText(/Project applicability is unknown/)
  await expect(note).toBeVisible()
  await expect(note).toBeInViewport({ ratio: 1 })
  await expect(button(page, "Check this record again")).toBeFocused()
  await expect(button(page, "Check this record again")).toBeInViewport({ ratio: 1 })
  await expect(records).toBeInViewport({ ratio: 1 })
  await expect(find).toBeInViewport({ ratio: 1 })
  expect(await records.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await panel.screenshot({ path: info.outputPath("one-small-en.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await panel.getByRole("combobox", { name: "Settings category" }).selectOption("interaction")
  await expect(records).toHaveCount(0)
  await read.press("Enter")
  await expect(records).toContainText("GlobalOnProjectOff")
  await expect(note).toBeInViewport({ ratio: 1 })
  await expect(records).toBeInViewport({ ratio: 1 })
  await panel.screenshot({ path: info.outputPath("one-contrast-en.png") })
  await page.emulateMedia({ forcedColors: "none" })
  const category = panel.getByRole("combobox", { name: "Settings category" })
  await category.selectOption("all")
  await find.fill("tui.maxFps")
  await findRow("tui.maxFps").locator("summary").press("Enter")
  for (const contrast of [false, true]) {
    if (contrast) {
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
      await category.selectOption("appearance")
    }
    await expect(records).toHaveCount(0)
    await read.press("Enter")
    await expect(records).toContainText("Global15 fpsProjectNumber outside menu")
    await expect(records).not.toContainText("60")
    await expect(note).toBeInViewport({ ratio: 1 })
    await expect(button(page, "Check this record again")).toBeFocused()
    await expect(button(page, "Check this record again")).toBeInViewport({ ratio: 1 })
    await expect(records).toBeInViewport({ ratio: 1 })
    expect(await records.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await panel.screenshot({
      path: info.outputPath(contrast ? "number-contrast-en.png" : "number-small-en.png"),
    })
  }
  expect(await readFile(globalFile, "utf8")).toBe(globalText)
  expect(await readFile(projectFile, "utf8")).toBe(projectText)
})

test("R11-AC7 실제 설치본과 연결한 뒤 요청한 두 파일의 기록만 읽고 기존 원문과 구별한다", async ({
  launch,
  agent,
  workspace,
  ompEnv,
}, info) => {
  test.setTimeout(100000)
  const globalFile = join(agent, "config.yml")
  const projectFile = join(workspace, ".omp", "config.yml")
  const globalText =
    "mcp:\n  shared: false\nmodel:\n  default: vllm/alpha\ncolorBlindMode: false\nsymbolPreset: ascii\ntui:\n  scrollbar: true\n"
  await writeFile(globalFile, globalText)
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  await button(page, "설정").click()
  await button(page, "OMP 설정").click()
  const panel = page.getByRole("dialog")
  const inspect = button(page, "저장된 값 확인")
  await expect(inspect).toBeVisible({ timeout: 5000 })
  const table = panel.getByRole("table", { name: "저장된 설정 기록" })
  await expect(table).toHaveCount(0)
  await inspect.click()
  await expect(table.getByRole("row", { name: /아이콘 및 기호 프리셋/ })).toContainText(
    "ASCII파일 없음",
  )
  await expect(table.getByRole("row", { name: /색각 이상/ })).toContainText("끔파일 없음")
  await panel.screenshot({ path: info.outputPath("recorded-global-ko.png") })
  await mkdir(join(workspace, ".omp"), { recursive: true })
  const projectText = "symbolPreset: nerd\ntui:\n  scrollbar: True\n"
  await writeFile(projectFile, projectText, { flag: "wx" })
  await panel.getByRole("button", { name: "다시 확인", exact: true }).click()
  await expect(table.getByRole("row", { name: /아이콘 및 기호 프리셋/ })).toContainText(
    "ASCIINerd Font",
  )
  await expect(table.getByRole("row", { name: /스크롤 막대/ })).toContainText("켬확인 필요")
  await expect(table).not.toContainText(/vllm|alpha|True/)
  await panel.screenshot({ path: info.outputPath("recorded-both-ko.png") })
  async function snapshot() {
    const files = await Promise.all(
      [globalFile, projectFile].map(async (path) => {
        const { ino, mtimeNs, ctimeNs } = await stat(path, { bigint: true })
        return { ino, mtimeNs, ctimeNs, bytes: await readFile(path) }
      }),
    )
    return { files, names: await readdir(agent) }
  }
  const original = await snapshot()
  await table.getByRole("button", { name: /기호 프리셋.*전역 변경 비교/ }).press("Enter")
  const preset = table.getByRole("status")
  await button(page, "Nerd Font").press("Enter")
  await expect(preset).toContainText("ASCII → Nerd Font")
  await expect(preset).toContainText("저장하지 않음")
  await expect(button(page, "Nerd Font")).toBeFocused()
  await panel.screenshot({ path: info.outputPath("preset-ko.png") })
  await button(page, "ASCII").click()
  await expect(preset).toContainText("변경 없음")
  await button(page, "해제").click()
  await expect(preset).toContainText("ASCII → 미지정")
  expect(await snapshot()).toEqual(original)
  const compare = table.getByRole("button", { name: /색각 이상.*전역 변경 비교/ })
  await compare.press("Enter")
  const beforeAfter = table.getByRole("status")
  await button(page, "켬").press("Enter")
  await expect(beforeAfter).toContainText("끔 → 켬")
  await expect(beforeAfter).toContainText("저장하지 않음")
  await expect(button(page, "켬")).toBeFocused()
  await panel.screenshot({ path: info.outputPath("preview-ko.png") })
  await button(page, "끔").click()
  await expect(beforeAfter).toContainText("변경 없음")
  await button(page, "해제").click()
  await expect(beforeAfter).toContainText("끔 → 미지정")
  expect(await snapshot()).toEqual(original)
  await writeFile(projectFile, `${projectText}# 이웃 변경\n`)
  await button(page, "켬").click()
  await expect(panel.getByRole("alert")).toContainText("다시 확인")
  await expect(table).toHaveCount(0)
  await panel.screenshot({ path: info.outputPath("preview-conflict-ko.png") })
  await writeFile(projectFile, projectText)
  await panel.getByRole("button", { name: "다시 확인", exact: true }).click()
  await expect(compare).toBeVisible()
  await expect(beforeAfter).toHaveCount(0)
  await button(page, "기록 숨기기").click()
  await expect(inspect).toBeFocused()
  await expect(table).toHaveCount(0)
  await button(page, "일반").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  const main = await app.browserWindow(page)
  await main.evaluate((w) => w.setSize(640, 440))
  await main.dispose()
  await button(page, "OMP settings").click()
  await button(page, "Check saved values").press("Enter")
  const records = panel.getByRole("table", { name: "Saved settings records" })
  await expect(records.getByRole("row", { name: /Fullscreen Scrollbar/ })).toContainText(
    "OnCheck value",
  )
  await expect(
    records.getByRole("columnheader", { name: "Project config.yml record" }),
  ).toBeInViewport()
  expect(await records.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await panel.screenshot({ path: info.outputPath("recorded-small-en.png") })
  const last = records.getByRole("row", { name: /Symbol Preset/ })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
  await panel.screenshot({ path: info.outputPath("recorded-small-bottom.png") })
  const filesBefore = await snapshot()
  await records.getByRole("button", { name: /Symbol Preset.*Compare global/ }).press("Enter")
  await button(page, "Unicode").press("Enter")
  const previewPreset = records.getByRole("status")
  await expect(previewPreset).toContainText("ASCII → Unicode")
  await expect(previewPreset).toContainText("Not saved")
  await expect(previewPreset).toBeInViewport({ ratio: 1 })
  await expect(button(page, "Unicode")).toBeFocused()
  await expect(button(page, "Unicode")).toBeInViewport({ ratio: 1 })
  await expect(records.getByText(/project record may take precedence/)).toBeInViewport({ ratio: 1 })
  expect(await records.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await snapshot()).toEqual(filesBefore)
  await panel.screenshot({ path: info.outputPath("preset-en.png") })
  await records.getByRole("button", { name: /Fullscreen Scrollbar.*Compare global/ }).press("Enter")
  const result = records.getByRole("status")
  await button(page, "Off").press("Enter")
  await expect(result).toContainText("On → Off")
  await expect(records.getByText(/project record may take precedence/)).toBeInViewport({ ratio: 1 })
  await expect(result).toContainText("Not saved")
  await expect(result).toBeInViewport({ ratio: 1 })
  await expect(button(page, "Off")).toBeFocused()
  await expect(button(page, "Off")).toBeInViewport({ ratio: 1 })
  await panel.screenshot({ path: info.outputPath("preview-small-en.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await button(page, "On").press("Enter")
  await expect(result).toContainText("No change")
  await expect(result).toBeInViewport({ ratio: 1 })
  await panel.screenshot({ path: info.outputPath("preview-contrast.png") })
  await button(page, "Unset").press("Enter")
  await expect(panel.getByRole("alert")).toContainText("cannot be previewed")
  await expect(records).toHaveCount(0)
  await page.emulateMedia({ forcedColors: "none" })
  expect(await readFile(globalFile, "utf8")).toBe(globalText)
  expect(await readFile(projectFile, "utf8")).toBe(projectText)
  await writeFile(projectFile, "tui: [")
  await panel.getByRole("button", { name: "Check again", exact: true }).click()
  await expect(records).toHaveCount(0)
  await expect(panel.getByRole("alert")).toContainText("Check")
  await panel.screenshot({ path: info.outputPath("recorded-failed-en.png") })
  expect(await readFile(projectFile, "utf8")).toBe("tui: [")
})
