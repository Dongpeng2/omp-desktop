import { readdir } from "node:fs/promises"
import { answer, prompt } from "../e2e/consent"
import { button, connect, create } from "./actions"
import { expect, toolTest as test } from "./chat-fixture"

test("R05-AC5 영문 다크와 강제 색에서 키보드로 수정을 요청해도 한글 초안이 남는다", async ({
  launch,
  ompEnv,
  toolRoot: workspace,
  chat,
}, info) => {
  const app = await launch("ko", ompEnv, 1.5)
  const page = await connect(app, workspace)
  const session = "안내서 계획"
  await create(page, session)
  const tools = page.getByRole("combobox", { name: "도구 모드" })
  await tools.selectOption("plan")
  await answer(await prompt(app, "이 세션에서 계획 도구를 켤까요?"), "계획 도구 켜기")
  await expect(tools).toHaveValue("plan")
  expect(await readdir(workspace)).toEqual([])

  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  const request = "설치 안내서 계획을 세워 주세요"
  await input.fill(request)
  await expect(button(page, "전송")).toBeEnabled()
  await input.press("Enter")
  await expect.poll(() => chat.calls.length).toBe(1)
  const initialTools = JSON.stringify(chat.calls[0]?.tools)
  expect(initialTools).toContain("desk_plan")
  expect(initialTools).not.toContain("desk_change")
  chat.tool(0, "desk_plan", { goal: "설치 안내", steps: ["설치 조건 정리"] })
  const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
  await expect(permission).toContainText("설치 조건 정리")
  await permission.getByRole("button", { name: "Approve", exact: true }).click()
  await expect.poll(() => chat.calls.length).toBe(2)
  expect(JSON.stringify(chat.calls[1]?.tools ?? [])).not.toContain("desk_change")
  chat.finish(1, "설치 계획을 확인해 주세요")
  await expect(page.getByText("설치 계획을 확인해 주세요", { exact: true })).toBeVisible()

  const draft = "첫 실행 단계도 추가해 주세요"
  await input.fill(draft)
  await expect(input).toHaveValue(draft)
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await expect(page.getByRole("combobox", { name: "Theme" })).toHaveValue("dark")
  await page.keyboard.press("Escape")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await expect.poll(() => page.evaluate(() => [innerWidth, devicePixelRatio])).toEqual([640, 1.5])
  // Windows 150%에서는 최소 창의 콘텐츠 높이가 물리 픽셀 반올림으로 441이 될 수 있다.
  const height = await page.evaluate(() => innerHeight)
  console.log(`viewport: 640×${height}, scale: 1.5`)
  expect([440, 441]).toContain(height)
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark")
  const message = page.getByRole("textbox", { name: "Message", exact: true })
  const mode = page.getByRole("combobox", { name: "Tool mode" })
  await expect(message).toHaveValue(draft)
  await expect(mode).toHaveValue("plan")
  await expect(page.getByRole("article", { name: "You" })).toContainText(request)
  expect(chat.calls.length).toBe(2)

  async function requestChanges(theme: string) {
    await button(page, "Review plan").press("Enter")
    const plan = page.getByRole("dialog", { name: "Proposed plan" })
    const revise = plan.getByRole("button", { name: "Request changes" })
    await expect(plan.getByRole("textbox", { name: "Goal" })).toHaveValue("설치 안내")
    await expect(plan.getByRole("status")).toContainText("unsent draft")
    await expect(button(page, "Review request")).toBeDisabled()
    await expect(revise).toBeEnabled()
    const controls = await plan.locator("button, textarea").count()
    for (let i = 0; i < controls; i++) {
      await page.keyboard.press("Tab")
      if (await revise.evaluate((el) => el.matches(":focus"))) break
    }
    await expect(revise).toBeFocused()
    await plan.screenshot({ path: info.outputPath(`${theme}-plan.png`) })
    await page.keyboard.press("Enter")
    await expect(plan).toHaveCount(0)
    await expect(message).toBeFocused()
    await expect(message).toHaveValue(draft)
    expect(chat.calls.length).toBe(2)
    await page
      .locator(".composer-input")
      .screenshot({ path: info.outputPath(`${theme}-draft.png`) })
    await expect(button(page, session)).toHaveAttribute("aria-current", "true")
    await expect(mode).toHaveValue("plan")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    expect(app.windows()).toHaveLength(1)
  }

  await requestChanges("dark")
  try {
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    expect(
      await page.evaluate(
        () => matchMedia("(forced-colors: active) and (prefers-reduced-motion: reduce)").matches,
      ),
    ).toBe(true)
    await requestChanges("contrast")
  } finally {
    await page.emulateMedia({ forcedColors: null, reducedMotion: null })
  }
  expect(await readdir(workspace)).toEqual([])
  expect(chat.calls.length).toBe(2)
})
