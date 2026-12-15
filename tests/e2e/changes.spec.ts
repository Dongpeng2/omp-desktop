import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitCommand } from "../../src/main/git/command"
import { button, chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { expect, test } from "./desktop"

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
    git("add", ".")
    git("commit", "-qm", "original")
    await writeFile(file, "첫 문장\n선택한 본문\n")
    git("add", ".")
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
    expect(await readFile(index)).toEqual(before)
  } finally {
    await app.close()
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
})
