import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { gitCommand } from "../../src/main/git/command"
import { button, chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const lang of ["ko", "en"] as const) {
  test(`R09-AC4 Git만으로 Worktree를 승인하고 재시작 뒤 원래 위치와 구분한다 · ${lang}`, async ({
    project,
    home,
    launch,
  }, info) => {
    const ko = lang === "ko"
    const source = join(project, "source")
    await mkdir(source)
    const { executable, args, options } = gitCommand(source)
    const git = (...argv: string[]) =>
      execFileSync(
        executable,
        [...args, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...argv],
        options,
      )
        .toString()
        .trim()
    git("init", "--template=", "-q", "-b", "main")
    const file = join(source, "notes.txt")
    await writeFile(file, "committed")
    git("add", "notes.txt")
    git("commit", "-qm", "base")
    await writeFile(file, "staged")
    git("add", "notes.txt")
    await writeFile(file, "local only")
    const head = git("rev-parse", "HEAD")
    const index = join(source, ".git", "index")
    const before = await readFile(index)
    const branch = "topic/standalone"
    let app = await launch(lang, {}, ko ? 1 : 1.5)
    let page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, light) => {
      nativeTheme.themeSource = light ? "light" : "dark"
      BrowserWindow.getAllWindows()[0]?.setSize(light ? 1280 : 640, light ? 820 : 440)
    }, ko)
    await chooseFolder(app, source)
    await button(page, ko ? "폴더 추가" : "Add folder").click()
    await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
    const add = button(page, ko ? "Worktree 만들기" : "New Worktree")
    await expect(add).toBeVisible()
    await expect(add).toBeEnabled()
    await add.press("Enter")
    const name = () => page.getByRole("textbox", { name: ko ? "새 브랜치" : "New branch" })
    await name().fill(branch)
    const only = button(page, ko ? "Worktree만 만들기" : "Create Worktree only")
    await expect(button(page, ko ? "만들고 시작" : "Create and start")).toBeDisabled()
    await only.focus()
    await page.screenshot({ path: info.outputPath(`create-${lang}.png`) })
    const approve = async (allow: boolean) => {
      await only.press("Enter")
      const dialog = await prompt(
        app,
        ko ? "새 Worktree를 만들고 신뢰할까요?" : "Create and trust this Worktree?",
      )
      await expect(field(dialog, ko ? "원본 경로" : "Source path")).toHaveText(source)
      await expect(field(dialog, ko ? "브랜치" : "Branch")).toHaveText(branch)
      await expect(field(dialog, ko ? "시작 커밋" : "Starting commit")).toHaveText(head)
      const dest = await field(dialog, ko ? "대상 경로" : "Target path").innerText()
      expect(dest.startsWith(join(project, "omp-"))).toBe(true)
      await answer(dialog, ko ? "신뢰하고 만들기" : "Trust and create", allow)
      return dest
    }
    await approve(false)
    await expect(name()).toHaveValue(branch)
    expect(await readdir(project)).toEqual(["source"])
    expect(git("branch", "--list", branch)).toBe("")
    function registration(interrupt: boolean) {
      using db = new DatabaseSync(join(home, "desktop.sqlite"))
      db.exec(
        interrupt
          ? "CREATE TRIGGER stopRegistration BEFORE INSERT ON workspaces WHEN NEW.kind='worktree' BEGIN SELECT RAISE(ABORT,'interrupted'); END"
          : "DROP TRIGGER stopRegistration",
      )
    }
    if (!ko) registration(true)
    const dest = await approve(true)
    if (!ko) {
      const register = () => button(page, "Register only")
      await expect(register()).toBeEnabled()
      registration(false)
      app = await launch(lang, {}, 1.5)
      page = await app.firstWindow()
      await register().press("Enter")
      const reconnect = await prompt(app, "Trust and reconnect this Worktree?")
      await expect(field(reconnect, "Target path")).toHaveText(dest)
      await expect(field(reconnect, "Starting commit")).toHaveText(head)
      await answer(reconnect, "Trust and connect")
    }
    const inspectName = ko ? "Git 상태 확인" : "Check Git status"
    const check = () => button(page, `${inspectName}: ${dest}`)
    await expect(check()).toBeEnabled()
    await expect(name()).toHaveCount(0)
    await expect(check()).toBeFocused()
    await expect(page.getByRole("status").filter({ hasText: branch })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath(`registered-${lang}.png`) })
    expect(git("-C", dest, "rev-parse", "HEAD")).toBe(head)
    expect(git("-C", dest, "branch", "--show-current")).toBe(branch)
    expect(await readFile(join(dest, "notes.txt"), "utf8")).toBe("committed")
    await writeFile(join(dest, "tree.txt"), "working tree only")
    await check().press("Enter")
    const result = () => page.getByRole("status").filter({ hasText: branch })
    await expect(result()).toContainText(ko ? "변경 1건" : "1 change")
    await expect(check()).toBeFocused()
    await expect(result()).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath(`status-${lang}.png`) })
    app = await launch(lang, {}, ko ? 1 : 1.5)
    page = await app.firstWindow()
    await expect(check()).toBeVisible()
    await expect(result()).toHaveCount(0)
    await check().press("Enter")
    await expect(result()).toContainText(ko ? "변경 1건" : "1 change")
    if (!ko) await page.emulateMedia({ forcedColors: "active" })
    await rename(dest, join(project, "moved"))
    await check().press("Enter")
    const failure = page.getByRole("alert").filter({ hasText: ko ? "작업 위치" : "workspace" })
    await expect(failure).toBeVisible()
    await expect(failure).toBeInViewport({ ratio: 1 })
    await expect(check()).toBeFocused()
    await expect(result()).toHaveCount(0)
    await page.screenshot({ path: info.outputPath(`moved-${lang}.png`) })
    await rename(join(project, "moved"), dest)
    await check().press("Enter")
    await expect(result()).toContainText(ko ? "변경 1건" : "1 change")
    await expect(failure).toHaveCount(0)
    const title = ko ? "변경 사항" : "Changes"
    const tab = page.getByRole("tab", { name: title, exact: true })
    if (!(await tab.isVisible())) await button(page, ko ? "오른쪽 패널" : "Right panel").click()
    await tab.click()
    const panel = page.getByRole("tabpanel", { name: title, exact: true })
    await button(page, ko ? "Git 변경" : "Git changes").click()
    await expect(panel).toContainText("notes.txt")
    await expect(panel).not.toContainText("tree.txt")
    await button(page, ko ? "로컬 브랜치" : "Local branches").press("Enter")
    const rows = panel.getByRole("listitem")
    await expect(rows.filter({ hasText: branch })).toContainText(
      ko ? "다른 위치" : "Other workspace",
    )
    await expect(rows.filter({ hasText: "main" })).toContainText(
      ko ? "현재 위치" : "Current workspace",
    )
    const created = rows.filter({ hasText: branch })
    await created.scrollIntoViewIfNeeded()
    await expect(created).toBeInViewport({ ratio: 1 })
    await panel.screenshot({ path: info.outputPath(`origin-${lang}.png`) })
    expect(git("branch", "--show-current")).toBe("main")
    expect(await readFile(index)).toEqual(before)
    expect(await readFile(file, "utf8")).toBe("local only")
    using db = new DatabaseSync(join(home, "desktop.sqlite"), { readOnly: true })
    expect(db.prepare("SELECT count(*) AS n FROM sessions").get()?.n).toBe(0)
    expect(db.prepare("SELECT count(*) AS n FROM workspaces WHERE kind='worktree'").get()?.n).toBe(
      1,
    )
  })
}
