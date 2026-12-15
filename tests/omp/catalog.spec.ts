import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFile, unlink, writeFile } from "node:fs/promises"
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
