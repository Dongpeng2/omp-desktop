import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, chooseFolder, connect, expectConnected } from "./actions"
import { expect, expectedVersion, test } from "./environment"

async function addSkill(folder: string, name: string) {
  await mkdir(join(folder, name), { recursive: true })
  await writeFile(join(folder, name, "SKILL.md"), "---\nname: not-the-folder\n---\nprivate-note\n")
}

test("R12-AC1 프로젝트 확인 중 홈 환경이 모호하면 원인을 알리고 이전 목록을 지운다", async ({
  home,
  project,
  launch,
}, info) => {
  const app = await launch("ko", {}, 1)
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960)
  })
  await chooseFolder(app, project)
  await button(page, "폴더 추가").click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toBeVisible()
  await addSkill(join(project, ".agents", "skills"), "project-only")
  await page.keyboard.press("Control+Comma")
  await button(page, "Skills").click()
  const scope = page.getByRole("region", { name: "현재 프로젝트" })
  const items = scope.getByRole("listitem")
  await button(page, "파일 확인").press("Enter")
  await expect(items).toHaveText(["project-only"])

  // 격리한 Electron 프로세스에서만 USERPROFILE과 다른 홈 경로를 지정한다.
  await app.evaluate((_, path) => {
    process.env.HOMEPATH = path
  }, home.slice(2))
  await scope.getByRole("button", { name: "다시 확인", exact: true }).press("Enter")
  const alert = scope.getByRole("alert")
  await expect(alert).toBeInViewport()
  await expect(items).toHaveCount(0)
  await expect(scope.locator("time")).toHaveCount(0)
  await expect(scope.getByRole("button", { name: "다시 시도", exact: true })).toBeFocused()
  await page.screenshot({ path: info.outputPath("project-home-error.png") })
  await expect(alert).toContainText("OMP 프로필과 환경 설정", { timeout: 1500 })
  await expect(alert).not.toContainText("한도")

  await app.evaluate((_, path) => {
    process.env.HOMEPATH = path
  }, join(home, "profile").slice(2))
  await page.keyboard.press("Enter")
  await expect(items).toHaveText(["project-only"])
  await expect(alert).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("project-home-recovered.png") })
})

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
  await expect(button(first, "프로필 확인")).toBeDisabled()
  expect(
    await first.evaluate(async () => {
      const input = { folder: "custom" }
      try {
        // @ts-expect-error 렌더러가 계약을 벗어난 경로를 넣어도 거절해야 한다.
        await window.desktop.files.profileSkills(input)
        return false
      } catch (error) {
        return error instanceof Error && error.message === "invalid"
      }
    }),
  ).toBe(true)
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
  await page.keyboard.press("Control+Comma")
  await button(page, "Skills").click()
  await expect(settings).toContainText(".agents/skills")
  await expect(settings.getByRole("list")).toHaveCount(0)
  await button(page, "파일 확인").press("Enter")
  await expect(settings).toContainText("Skill 문서가 없습니다")
  await page.screenshot({ path: info.outputPath("skills-empty.png") })
  await addSkill(folder, "비공개 폴더")
  const recheck = settings.getByRole("button", { name: "다시 확인", exact: true })
  await recheck.click()
  await expect(settings).toContainText("표시할 수 있는 이름이 없습니다")
  await expect(settings).toContainText("이름 제외 1개")
  await addSkill(folder, "review-files")
  await addSkill(folder, "format")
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

test("R12-AC1 사용자 프로필은 프로젝트 없이 매번 승인하고 두 목록을 구분한다", async ({
  home,
  project,
  launch,
  ompEnv,
}, info) => {
  const app = await launch("ko", ompEnv, 1.5)
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960)
  })
  await button(page, "OMP 준비").click()
  const settings = page.getByRole("dialog", { name: "설정", exact: true })
  await button(page, "연결 확인").click()
  const connection = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
  const digest = await field(connection, "SHA-256").innerText()
  const exe = await field(connection, "대상 경로").innerText()
  await answer(connection, "연결")
  await expectConnected(settings)

  const profile = join(home, "profile")
  const folder = join(profile, ".agents", "skills")
  await addSkill(folder, "format")
  await addSkill(folder, "profile-only")
  await addSkill(folder, "비공개 폴더")
  await addSkill(join(profile, ".agent", "skills"), "wrong-agent")
  await addSkill(join(profile, ".omp", "agent", "skills"), "wrong-omp")
  await button(page, "Skills").click()
  await expect(button(page, "파일 확인")).toBeDisabled()
  const scope = settings.getByRole("region", { name: "사용자 프로필" })
  const inspect = button(page, "프로필 확인")
  await expect(inspect).toBeEnabled({ timeout: 5000 })
  await expect(scope).toContainText("~\\.agents\\skills")
  const items = scope.getByRole("listitem")
  const confirm = () => prompt(app, "사용자 프로필의 Skill 폴더를 확인할까요?")
  await inspect.press("Enter")
  const panel = await confirm()
  await expect(button(panel, "취소")).toBeFocused()
  await expect(field(panel, "사용자 홈")).toHaveText(profile)
  await expect(field(panel, "확인할 폴더")).toHaveText(folder)
  await expect(field(panel, "SHA-256")).toHaveText(digest)
  await expect(panel.getByRole("alertdialog")).toContainText(exe)
  await expect(panel.getByRole("alertdialog")).toContainText(expectedVersion)
  await panel.screenshot({ path: info.outputPath("profile-confirm.png") })
  await answer(panel, "폴더 확인", false)
  await expect(scope.getByRole("status")).toContainText("취소")
  await expect(items).toHaveCount(0)
  await expect(inspect).toBeFocused()
  await page.screenshot({ path: info.outputPath("profile-cancelled.png") })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(640, 440),
  )
  for (const viaEscape of [true, false]) {
    await inspect.press("Enter")
    const question = await confirm()
    await expect(scope.getByRole("status")).toHaveText("파일 확인 중…")
    await expect(items).toHaveCount(0)
    await expect(button(question, "취소")).toBeFocused()
    const closed = question.waitForEvent("close")
    await Promise.race([
      viaEscape ? question.keyboard.down("Escape") : button(question, "닫기").click(),
      closed,
    ])
    await closed
    await expect(scope.getByRole("status")).toContainText("취소")
    await expect(inspect).toBeFocused()
    await expect(items).toHaveCount(0)
  }
  await page.screenshot({ path: info.outputPath("profile-small-ko.png") })
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960),
  )

  await inspect.press("Space")
  await answer(await confirm(), "폴더 확인")
  await expect(items).toHaveText(["format", "profile-only"])
  await expect(scope).toContainText("이름 제외 1개")
  await expect(scope.locator("time")).toHaveText(/\d+:\d+:\d+/)
  await expect(settings).not.toContainText(profile)
  await expect(settings).not.toContainText(/비공개 폴더|private-note|not-the-folder|wrong-/)
  await page.screenshot({ path: info.outputPath("profile-checked.png") })
  await scope.getByRole("searchbox", { name: "프로필 Skill 이름 필터" }).fill("pro")
  await expect(items).toHaveText(["profile-only"])
  const boundary = join(folder, "format", ".git")
  await mkdir(boundary)
  await button(page, "프로필 다시 확인").click()
  const again = await confirm()
  await expect(items).toHaveCount(0)
  await expect(scope.locator("time")).toHaveCount(0)
  await answer(again, "폴더 확인")
  await expect(scope.getByRole("alert")).toBeInViewport()
  await expect(scope).not.toContainText("profile-only")
  await page.screenshot({ path: info.outputPath("profile-error.png") })
  await rm(boundary, { recursive: true })
  await rm(join(folder, "profile-only"), { recursive: true })
  await button(page, "프로필 다시 시도").click()
  await answer(await confirm(), "폴더 확인")
  await expect(items).toHaveText(["format"])
  await expect(scope.getByRole("searchbox")).toHaveValue("")
  await page.keyboard.press("Escape")

  await chooseFolder(app, project)
  await button(page, "폴더 열기").click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  const local = join(project, ".agents", "skills")
  await addSkill(local, "format")
  await addSkill(local, "project-only")
  await page.keyboard.press("Control+Comma")
  await button(page, "Skills").click()
  await button(page, "파일 확인").press("Enter")
  const current = page.getByRole("list", { name: "Skill 폴더", exact: true })
  await expect(current.getByRole("listitem")).toHaveText(["format", "project-only"])
  await inspect.press("Enter")
  await answer(await confirm(), "폴더 확인")
  await expect(items).toHaveCount(1)
  await page.screenshot({ path: info.outputPath("same-folder-ko.png") })
  await expect(current.getByRole("listitem")).toHaveText(["format프로필에도 있음", "project-only"])
  await expect(items).toHaveText(["format프로젝트에도 있음"])
  await expect(items.getByRole("button")).toHaveCount(0)
  await button(page, "프로필 다시 확인").press("Enter")
  const recheck = await confirm()
  await expect(current.getByRole("listitem")).toHaveText(["format", "project-only"])
  await answer(recheck, "폴더 확인", false)
  await expect(items).toHaveCount(0)
  await expect(scope.getByRole("status")).toContainText("취소")
  await expect(current.getByRole("listitem")).toHaveText(["format", "project-only"])
  await button(page, "일반").click()
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await button(page, "Skills").click()
  await button(page, "Inspect files").press("Enter")
  const projectList = page.getByRole("list", { name: "Skill folders", exact: true })
  await expect(projectList.getByRole("listitem")).toHaveText(["format", "project-only"])
  await button(page, "Inspect profile").press("Enter")
  const english = await prompt(app, "Inspect Skill folders in your user profile?")
  await english.screenshot({ path: info.outputPath("profile-confirm-en.png") })
  await answer(english, "Inspect folders")
  const user = page.getByRole("region", { name: "User profile" })
  await expect(user.getByRole("listitem")).toHaveText(["formatAlso in project"])
  await expect(projectList.getByRole("listitem")).toHaveText([
    "formatAlso in profile",
    "project-only",
  ])
  await page.screenshot({ path: info.outputPath("profile-both.png") })
  await page.getByRole("searchbox", { name: "Filter Skill names" }).fill("project")
  await expect(projectList.getByRole("listitem")).toHaveText(["project-only"])
  await expect(user.getByRole("listitem")).toHaveText(["formatAlso in project"])
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(640, 440),
  )
  const filter = user.getByRole("searchbox", { name: "Filter profile Skill names" })
  await filter.fill("for")
  await expect(filter).toBeInViewport()
  await page.screenshot({ path: info.outputPath("profile-compact.png") })
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
  await filter.press("Shift+Tab")
  await expect(button(page, "Inspect profile again")).toBeFocused()
  await page.screenshot({ path: info.outputPath("profile-contrast.png") })
  await mkdir(join(local, "format", ".git"))
  await button(page, "Inspect again").press("Enter")
  await expect(
    page.getByRole("region", { name: "Current project" }).getByRole("alert"),
  ).toBeVisible()
  await expect(user.getByRole("listitem")).toHaveText(["format"])
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
})
