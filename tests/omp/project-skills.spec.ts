import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, prompt } from "../e2e/consent"
import { button, chooseFolder, connect } from "./actions"
import { expect, test } from "./environment"

test("R12-AC1 현재 작업 위치에서 직접 확인한 Skill만 필터하고 오류 뒤에는 목록을 지운다", async ({
  project: toolRoot,
  launch,
  ompEnv,
}, info) => {
  const project = join(toolRoot, "guide")
  const folder = join(project, ".agents", "skills")
  await mkdir(project)
  const app = await launch("ko", ompEnv, 1)
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setSize(1536, 960)
  })
  const first = await app.firstWindow()
  await expect(first.getByRole("navigation", { name: "프로젝트" })).toBeVisible()
  await button(first, "설정").click()
  const settings = first.getByRole("dialog", { name: "설정", exact: true })
  const search = settings.getByRole("searchbox", { name: "설정 검색" })
  await search.fill("SKILL.md")
  await first.screenshot({ path: info.outputPath("skill-search.png") })
  await search.press("Enter")
  await expect(settings.getByRole("heading", { name: "Skills", exact: true })).toBeVisible({
    timeout: 5000,
  })
  await expect(button(first, "파일 확인")).toBeDisabled()
  await first.screenshot({ path: info.outputPath("skills-untrusted.png") })
  await expect(settings).toContainText("신뢰한 프로젝트")
  expect(
    await first.evaluate(async () => {
      const input = {
        projectId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        folder: "custom",
      }
      try {
        await window.desktop.files.skills(input)
        return false
      } catch (error) {
        return error instanceof Error && error.message === "invalid"
      }
    }),
  ).toBe(true)
  await first.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
  const page = await connect(app, project)
  const add = async (name: string) => {
    await mkdir(join(folder, name), { recursive: true })
    await writeFile(
      join(folder, name, "SKILL.md"),
      "---\nname: not-the-folder\n---\nprivate-note\n",
    )
  }
  await page.keyboard.press("Control+Comma")
  await button(page, "Skills").click()
  await expect(settings).toContainText(".agents/skills")
  await expect(settings.getByRole("list")).toHaveCount(0)
  await button(page, "파일 확인").press("Enter")
  await expect(settings).toContainText("Skill 문서가 없습니다")
  await page.screenshot({ path: info.outputPath("skills-empty.png") })
  await add("비공개 폴더")
  const recheck = settings.getByRole("button", { name: "다시 확인", exact: true })
  await recheck.click()
  await expect(settings).toContainText("표시할 수 있는 이름이 없습니다")
  await expect(settings).toContainText("이름 제외 1개")
  await add("review-files")
  await add("format")
  await recheck.click()
  const items = settings.getByRole("listitem")
  await expect(items).toHaveText(["format", "review-files"])
  await expect(settings).toContainText("이름 제외 1개")
  await expect(settings.locator("time")).toHaveText(/\d+:\d+:\d+/)
  await expect(settings).not.toContainText(/private-note|not-the-folder|비공개 폴더/)
  await page.screenshot({ path: info.outputPath("skills-project.png") })
  const filter = settings.getByRole("searchbox", { name: "Skill 이름 필터" })
  await rm(join(folder, "format"), { recursive: true })
  await filter.fill("FoR")
  await expect(items).toHaveText(["format"])
  await filter.fill("unavailable")
  await expect(settings).toContainText("일치하는 이름이 없습니다")
  await page.screenshot({ path: info.outputPath("skill-filter.png") })
  await page.keyboard.press("Control+A")
  await page.keyboard.press("Backspace")
  await expect(items).toHaveCount(2)
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
  const other = join(toolRoot, "other")
  await mkdir(other)
  await chooseFolder(app, other)
  await button(page, "폴더 추가").click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(button(page, "other")).toHaveAttribute("aria-current", "true")
  await page.keyboard.press("Control+Comma")
  await button(page, "Skills").click()
  await expect(settings).toContainText("other")
  await expect(items).toHaveCount(0)
  await button(page, "파일 확인").press("Space")
  await expect(settings).toContainText("Skill 문서가 없습니다")
  await page.screenshot({ path: info.outputPath("skills-other.png") })
  await page.keyboard.press("Escape")
  await button(page, "guide").click()
  await expect(button(page, "guide")).toHaveAttribute("aria-current", "true")
  await page.keyboard.press("Control+Comma")
  await button(page, "일반").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  const panel = page.getByRole("dialog", { name: "Settings", exact: true })
  const find = panel.getByRole("searchbox", { name: "Search settings" })
  await find.fill("Skills")
  await find.press("Enter")
  await expect(panel.getByRole("listitem")).toHaveCount(0)
  await button(page, "Inspect files").press("Enter")
  await expect(panel.getByRole("listitem")).toHaveText(["review-files"])
  await expect(button(page, "Inspect again")).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(panel.getByRole("searchbox", { name: "Filter Skill names" })).toBeFocused()
  await page.screenshot({ path: info.outputPath("skills-small.png") })
  await mkdir(join(folder, "review-files", ".git"))
  await page.keyboard.press("Shift+Tab")
  await expect(button(page, "Inspect again")).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(panel.getByRole("alert")).toBeInViewport()
  await expect(panel.getByRole("listitem")).toHaveCount(0)
  await expect(panel).not.toContainText(/review-files|private-note|not-the-folder/)
  await page.screenshot({ path: info.outputPath("skills-error.png") })
  await rm(join(folder, "review-files", ".git"), { recursive: true })
  await expect(panel.getByRole("button", { name: "Try again", exact: true })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(panel.getByRole("listitem")).toHaveText(["review-files"])
  await page.screenshot({ path: info.outputPath("skills-recovered.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await page.keyboard.press("Tab")
  await expect(panel.getByRole("searchbox", { name: "Filter Skill names" })).toBeFocused()
  await page.screenshot({ path: info.outputPath("skills-contrast.png") })
  expect(await readFile(join(folder, "review-files", "SKILL.md"), "utf8")).toBe(
    "---\nname: not-the-folder\n---\nprivate-note\n",
  )
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
})
