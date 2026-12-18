import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitCommand } from "../../src/main/git/command"
import { button, chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const ko of [true, false])
  test(`R09-AC3 ${ko ? "한국어 일반" : "영어 최소"} · 스테이징 검토와 작성자 만료`, async ({
    launch,
  }, info) => {
    const work = await mkdtemp(join(await realpath(tmpdir()), "desk-staged-"))
    const app = await launch(ko ? "ko" : "en", {}, ko ? 1 : 1.5)
    try {
      const { executable, args, options } = gitCommand(work)
      const git = (...command: string[]) => execFileSync(executable, [...args, ...command], options)
      git("init", "--template=", "-q", "-b", "main")
      const email = `${"sample".repeat(10)}@example.invalid`
      git("config", "--local", "user.name", "테스트 Fixture")
      git("config", "--local", "user.email", email)
      const note = join(work, "notes.txt")
      await writeFile(note, "staged\n")
      git("add", "notes.txt")
      await writeFile(note, "working\n")
      await writeFile(join(work, "untracked.txt"), "other\n")
      const index = join(work, ".git", "index")
      const before = await readFile(index)
      const page = await app.firstWindow()
      await app.evaluate(({ BrowserWindow, nativeTheme }, ko) => {
        nativeTheme.themeSource = ko ? "light" : "dark"
        BrowserWindow.getAllWindows()[0]?.setSize(ko ? 1536 : 640, ko ? 960 : 440)
      }, ko)
      await chooseFolder(app, work)
      await button(page, ko ? "폴더 추가" : "Add folder").click()
      await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
      await expect(
        page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
      ).toBeVisible()
      const name = ko ? "변경 사항" : "Changes"
      const tab = page.getByRole("tab", { name, exact: true })
      if (!(await tab.isVisible())) await button(page, ko ? "오른쪽 패널" : "Right panel").click()
      await tab.click()
      const panel = page.getByRole("tabpanel", { name, exact: true })
      await button(page, ko ? "Git 변경" : "Git changes").click()
      await expect(panel).toContainText("notes.txt")
      await expect(panel).not.toContainText(email)
      await panel.screenshot({ path: info.outputPath("staged-panel.png") })
      const nameOfReview = ko ? "스테이징 검토" : "Review staged changes"
      const review = button(page, nameOfReview)
      await review.press("Enter")
      const dialog = page.getByRole("dialog", { name: nameOfReview })
      await expect(dialog).toContainText(email)
      await expect(dialog).toContainText("테스트 Fixture")
      await expect(dialog).toContainText("main")
      await expect(dialog.getByRole("listitem")).toHaveText([/notes\.txt/])
      await expect(dialog).not.toContainText("untracked.txt")
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await dialog.screenshot({ path: info.outputPath("staged-result.png") })
      await page.keyboard.press("Escape")
      await expect(review).toBeFocused()
      await expect(page.getByText(email)).toHaveCount(0)
      git("config", "--local", "--unset", "user.email")
      await page.emulateMedia({ forcedColors: "active" })
      await review.press("Enter")
      await expect(dialog.getByRole("alert")).toContainText(ko ? "만료" : "out of date")
      await expect(dialog).not.toContainText(email)
      await dialog.screenshot({ path: info.outputPath("staged-stale.png") })
      await dialog.getByRole("button", { name: ko ? "닫기" : "Close" }).click()
      await panel.getByRole("button", { name: ko ? "새로 고침" : "Refresh" }).click()
      await review.press("Enter")
      await expect(dialog).toContainText(ko ? "작성자 확인 불가" : "Author unavailable")
      await expect(dialog).not.toContainText("테스트 Fixture")
      await dialog.screenshot({ path: info.outputPath("staged-recovered.png") })
      await page.keyboard.press("Escape")
      await writeFile(join(work, "unknown.bin"), Buffer.from([0]))
      const refresh = panel.getByRole("button", { name: ko ? "새로 고침" : "Refresh" })
      await refresh.click()
      await review.press("Enter")
      await expect(dialog.getByRole("alert")).toContainText(ko ? "전체" : "complete review")
      await expect(dialog).not.toContainText("notes.txt")
      await dialog.screenshot({ path: info.outputPath("staged-blocked.png") })
      await page.keyboard.press("Escape")
      expect(await readFile(index)).toEqual(before)
      expect(await readFile(note, "utf8")).toBe("working\n")
      await rm(join(work, "unknown.bin"))
      git("read-tree", "--empty")
      await refresh.click()
      await review.press("Enter")
      await expect(dialog).toContainText(ko ? "스테이징한 파일이 없습니다." : "No staged files.")
      await dialog.screenshot({ path: info.outputPath("staged-empty.png") })
      await page.keyboard.press("Escape")
      for (let i = 0; i < 24; i++) {
        await writeFile(join(work, `staged-${i.toString().padStart(2, "0")}.txt`), `${i}`)
      }
      git("add", "--", "staged-*.txt")
      await refresh.click()
      await review.press("Enter")
      const last = dialog.getByRole("listitem").filter({ hasText: "staged-23.txt" })
      await last.scrollIntoViewIfNeeded()
      await expect(last).toBeInViewport({ ratio: 1 })
      await dialog.screenshot({ path: info.outputPath("staged-scroll.png") })
      await expect(dialog.getByRole("button", { name: ko ? "닫기" : "Close" })).toBeInViewport({
        ratio: 1,
      })
      await expect(dialog.getByText(nameOfReview, { exact: true })).toBeInViewport({ ratio: 1 })
    } finally {
      await app.close()
      await rm(work, { recursive: true, force: true, maxRetries: 5 })
    }
  })

for (const ko of [true, false])
  test(`R09-AC4 ${ko ? "한국어 일반" : "영어 최소"} · 로컬 브랜치 검색과 등록 위치 구분`, async ({
    launch,
  }, info) => {
    const base = await mkdtemp(join(await realpath(tmpdir()), "desk-branches-"))
    const app = await launch(ko ? "ko" : "en", {}, ko ? 1 : 1.5)
    try {
      const work = join(base, "project")
      await mkdir(work)
      const { executable, args, options } = gitCommand(work)
      const git = (...command: string[]) =>
        execFileSync(
          executable,
          [...args, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...command],
          options,
        )
      git("init", "--template=", "-q", "-b", "main")
      const note = join(work, "notes.txt")
      await writeFile(note, "original\n")
      git("add", "notes.txt")
      git("commit", "-qm", "base")
      const topic = `topic/${"새로운-변경-".repeat(8)}draft`
      git("branch", topic)
      git("branch", "topic/검토")
      git("pack-refs", "--all")
      git("worktree", "add", "-q", "-b", "design", join(base, "other"))
      await writeFile(note, "working\n")
      const index = join(work, ".git", "index")
      const before = await readFile(index)
      const page = await app.firstWindow()
      await app.evaluate(({ BrowserWindow, nativeTheme }, ko) => {
        nativeTheme.themeSource = ko ? "light" : "dark"
        BrowserWindow.getAllWindows()[0]?.setSize(ko ? 1536 : 640, ko ? 960 : 440)
      }, ko)
      await chooseFolder(app, work)
      await button(page, ko ? "폴더 추가" : "Add folder").click()
      await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
      await expect(
        page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
      ).toBeVisible()
      const name = ko ? "변경 사항" : "Changes"
      const tab = page.getByRole("tab", { name, exact: true })
      if (!(await tab.isVisible())) await button(page, ko ? "오른쪽 패널" : "Right panel").click()
      await tab.click()
      const panel = page.getByRole("tabpanel", { name, exact: true })
      await button(page, ko ? "Git 변경" : "Git changes").click()
      await expect(panel).toContainText("notes.txt")
      await panel.screenshot({ path: info.outputPath("branch-list.png") })
      const toggle = button(page, ko ? "로컬 브랜치" : "Local branches")
      await toggle.press("Enter")
      const search = panel.getByRole("searchbox", { name: ko ? "브랜치 검색" : "Search branches" })
      await expect(search).toBeFocused()
      await expect(panel.getByRole("listitem").filter({ hasText: "main" })).toContainText(
        ko ? "현재 위치" : "Current workspace",
      )
      await expect(panel.getByRole("listitem").filter({ hasText: "design" })).toContainText(
        ko ? "다른 위치" : "Other workspace",
      )
      await expect(panel.getByRole("listitem")).toHaveCount(4)
      await panel.screenshot({ path: info.outputPath("branch-results.png") })
      await search.fill("none")
      await expect(
        panel
          .getByRole("status")
          .filter({ hasText: ko ? "일치하는 브랜치가 없습니다." : "No matching branches." }),
      ).toBeVisible()
      await search.fill("DRAFT")
      const item = panel.getByRole("listitem")
      await expect(item).toHaveCount(1)
      await expect(item).toContainText(topic)
      await item.scrollIntoViewIfNeeded()
      expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await panel.screenshot({ path: info.outputPath("branch-long.png") })
      await search.press("Escape")
      await expect(toggle).toBeFocused()
      await expect(search).toHaveCount(0)
      await writeFile(note, "external\n")
      await page.emulateMedia({ forcedColors: "active" })
      await toggle.press("Enter")
      await expect(panel.getByRole("alert")).toContainText(ko ? "만료" : "out of date")
      await expect(panel.getByText("design")).toHaveCount(0)
      await panel.screenshot({ path: info.outputPath("branch-stale.png") })
      await panel.getByRole("button", { name: ko ? "새로 고침" : "Refresh" }).click()
      await toggle.click()
      await expect(search).toBeFocused()
      await expect(panel.getByRole("listitem")).toHaveCount(4)
      await panel.screenshot({ path: info.outputPath("branch-recovered.png") })
      expect(await readFile(index)).toEqual(before)
      expect(await readFile(note, "utf8")).toBe("external\n")
    } finally {
      await app.close()
      await rm(base, { recursive: true, force: true, maxRetries: 5 })
    }
  })

test("R09-AC1 Git 변경에서 같은 파일의 두 범위를 구분하고 실제 인덱스와 디스크를 보존한다", async ({
  launch,
}, info) => {
  const app = await launch("ko", {}, 1.5)
  const work = await mkdtemp(join(await realpath(tmpdir()), "desk-git-"))
  try {
    const { executable, args, options } = gitCommand(work)
    const git = (...command: string[]) =>
      execFileSync(
        executable,
        [...args, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...command],
        options,
      )
    git("init", "--template=", "-q", "-b", "feature/review")
    const file = join(work, "안내.txt")
    await writeFile(file, "첫 문장\n기존 본문\n")
    const multi = join(work, "두 변경.txt")
    await writeFile(multi, "첫 원본\n가운데\n끝 원본\n")
    git("add", ".")
    git("commit", "-qm", "original")
    await writeFile(file, "첫 문장\n선택한 본문\n")
    await writeFile(multi, "첫 선택\n가운데\n끝 선택\n")
    git("add", ".")
    const onDisk = "첫 수정\n가운데\n끝 수정\n"
    await writeFile(multi, onDisk)
    await writeFile(file, "새 첫 문장\n선택한 본문\n")
    await writeFile(join(work, "도움말.md"), "새 안내\n")
    await writeFile(join(work, "이진 파일"), Buffer.from([0, 3]))
    const index = join(work, ".git", "index")
    const before = await readFile(index)
    const page = await app.firstWindow()
    await chooseFolder(app, work)
    await button(page, "폴더 추가").click()
    await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
    await expect(button(page, "신뢰 철회")).toBeVisible()
    const toggle = button(page, "오른쪽 패널")
    if ((await toggle.getAttribute("aria-pressed")) === "false") await toggle.click()
    await page.getByRole("tab", { name: "변경 사항" }).click()
    const panel = page.getByRole("tabpanel", { name: "변경 사항" })
    await expect(panel).toContainText("작업 위치 복구")
    await page.screenshot({ path: info.outputPath("changes-opening.png") })
    await panel.getByRole("button", { name: "Git 변경", exact: true }).click()
    await expect(panel).toContainText("도움말.md")
    await expect(panel).toContainText("이진 파일")
    await page.screenshot({ path: info.outputPath("changes-list.png") })
    const staged = button(page, "스테이징: 안내.txt")
    await staged.press("Enter")
    await expect(panel).toContainText("기존 본문")
    await expect(panel).toContainText("선택한 본문")
    await expect(panel).not.toContainText("새 첫 문장")
    await page.screenshot({ path: info.outputPath("staged.png") })
    await page.keyboard.press("Escape")
    await expect(staged).toBeFocused()
    await button(page, "미스테이징: 안내.txt").click()
    await expect(panel).toContainText("새 첫 문장")
    await expect(panel).not.toContainText("기존 본문")
    await page.screenshot({ path: info.outputPath("unstaged.png") })
    await button(page, "파일 목록").click()
    for (const undo of [true, false]) {
      const entry = button(page, undo ? "스테이징: 두 변경.txt" : "미스테이징: 두 변경.txt")
      await entry.click()
      const block = panel.getByRole("checkbox", { name: /변경 묶음 선택.*-1,1/ })
      await block.press("Space")
      await expect(block).toBeChecked()
      await expect(block).toBeFocused()
      expect(
        await block.evaluate((el) => Number.parseFloat(getComputedStyle(el).outlineOffset)),
      ).toBeGreaterThan(0)
      const operation = undo ? "스테이징 해제" : "스테이징"
      const review = button(page, operation + " 미리보기 · 2개 중 1개")
      await expect(review).toBeVisible()
      if (undo) await page.screenshot({ path: info.outputPath("pick-one.png") })
      await review.press("Enter")
      const title = panel.getByRole("heading", { name: operation + " 후 인덱스" })
      await expect(title).toBeFocused()
      await expect(panel).toContainText(undo ? "첫 원본" : "첫 수정")
      await expect(panel).toContainText("끝 선택")
      await expect(panel).toContainText("가운데")
      await expect(panel).not.toContainText("끝 수정")
      await expect(panel).not.toContainText("끝 원본")
      await expect(panel).toContainText("변경 사항을 적용하지 않았습니다")
      await expect(review).toHaveCount(0)
      await expect(block).toHaveCount(0)
      await page.screenshot({ path: info.outputPath(undo ? "remaining.png" : "proposed.png") })
      await page.keyboard.press("Escape")
      await expect(entry).toBeFocused()
      await entry.press("Enter")
      await expect(block).not.toBeChecked()
      await button(page, "파일 목록").click()
    }
    await page.keyboard.press("Control+Comma")
    await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
    await page.getByRole("combobox", { name: "언어" }).selectOption("en")
    await page.keyboard.press("Escape")
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
    const side = button(page, "Right panel")
    if ((await side.getAttribute("aria-pressed")) === "false") await side.click()
    const changes = page.getByRole("tabpanel", { name: "Changes" })
    const gitView = button(page, "Git changes")
    if ((await gitView.getAttribute("aria-pressed")) === "false") await gitView.click()
    const mixed = button(page, "Unstaged: 두 변경.txt")
    await mixed.click()
    const selected = changes.getByRole("checkbox").first()
    await selected.press("Space")
    await expect(selected).toBeChecked()
    await expect(selected).toBeFocused()
    await page.screenshot({ path: info.outputPath("dark-selection.png") })
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    expect(
      await page.evaluate(
        () => matchMedia("(forced-colors: active) and (prefers-reduced-motion: reduce)").matches,
      ),
    ).toBe(true)
    await page.screenshot({ path: info.outputPath("contrast-selection.png") })
    await changes.getByRole("button", { name: /^Preview Stage/ }).press("Enter")
    await expect(changes.getByRole("heading", { name: "Index after Stage" })).toBeFocused()
    await expect(changes).toContainText("첫 수정")
    await page.screenshot({ path: info.outputPath("contrast-preview.png") })
    await page.keyboard.press("Escape")
    await expect(mixed).toBeFocused()
    await page.emulateMedia({ forcedColors: null, reducedMotion: null })
    await button(page, "Untracked: 도움말.md").click()
    await expect(changes).toContainText("새 안내")
    await expect(button(page, "Back to files")).toBeInViewport()
    await page.screenshot({ path: info.outputPath("git-small.png") })
    await expect(button(page, "Back to files")).toBeFocused()
    await page.keyboard.press("End")
    await expect(changes.getByText("새 안내", { exact: true })).toBeInViewport({ ratio: 0.95 })
    await page.screenshot({ path: info.outputPath("git-keyboard-end.png") })
    await page.keyboard.press("Home")
    await expect(button(page, "Back to files")).toBeInViewport()
    await button(page, "Preview Stage · Whole file").press("Enter")
    await expect(changes.getByRole("heading", { name: "Index after Stage" })).toBeFocused()
    await expect(changes).toContainText("Preview only. No changes applied.")
    await page.keyboard.press("End")
    await expect(changes.getByText("새 안내", { exact: true })).toBeInViewport({ ratio: 0.95 })
    await page.screenshot({ path: info.outputPath("preview-small-end.png") })
    await button(page, "Back to files").click()
    await writeFile(join(work, "도움말.md"), "외부 변경\n")
    await button(page, "Untracked: 도움말.md").click()
    await expect(changes.getByRole("alert")).toContainText("out of date")
    await expect(changes).not.toContainText("외부 변경")
    await page.screenshot({ path: info.outputPath("git-stale.png") })
    await changes.getByRole("button", { name: "Refresh" }).click()
    await button(page, "Untracked: 도움말.md").click()
    await expect(changes).toContainText("외부 변경")
    expect(await readFile(file, "utf8")).toBe("새 첫 문장\n선택한 본문\n")
    expect(await readFile(multi, "utf8")).toBe(onDisk)
    expect(await readFile(index)).toEqual(before)
  } finally {
    await app.close()
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("R09-AC1 첫 커밋 전에도 디스크와 인덱스 부재를 보존하며 결과를 본다", async ({
  launch,
}, info) => {
  const app = await launch("ko", {}, 1)
  const work = await mkdtemp(join(await realpath(tmpdir()), "desk-git-new-"))
  try {
    const { executable, args, options } = gitCommand(work)
    execFileSync(executable, [...args, "init", "--template=", "-q", "-b", "main"], options)
    const name = "자세한 프로젝트 시작 안내와 첫 번째 변경 사항.txt"
    const body = "첫 커밋 전의 파일\n"
    await writeFile(join(work, name), body)
    const index = join(work, ".git", "index")
    await expect(readFile(index)).rejects.toMatchObject({ code: "ENOENT" })
    const page = await app.firstWindow()
    await chooseFolder(app, work)
    await button(page, "폴더 추가").click()
    await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
    await expect(button(page, "신뢰 철회")).toBeVisible()
    const toggle = button(page, "오른쪽 패널")
    if ((await toggle.getAttribute("aria-pressed")) === "false") await toggle.click()
    await page.getByRole("tab", { name: "변경 사항" }).click()
    const panel = page.getByRole("tabpanel", { name: "변경 사항" })
    await expect(panel).toContainText("작업 위치 복구")
    await button(page, "Git 변경").click()
    await button(page, "미추적: " + name).click()
    await expect(panel).toContainText(body.trim())
    await page.screenshot({ path: info.outputPath("no-index-file.png") })
    await button(page, "스테이징 미리보기 · 파일 전체").press("Enter")
    await expect(panel.getByRole("heading", { name: "스테이징 후 인덱스" })).toBeFocused()
    await expect(panel).toContainText(body.trim())
    await expect(panel).toContainText("변경 사항을 적용하지 않았습니다")
    await page.screenshot({ path: info.outputPath("no-index-result.png") })
    expect(await readFile(join(work, name), "utf8")).toBe(body)
    await expect(readFile(index)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    await app.close()
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
})
