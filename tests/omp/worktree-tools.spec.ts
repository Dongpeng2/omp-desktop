import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { test as desktop, expect } from "./environment"

const test = desktop.extend({
  workspace: async ({ home }, use) => {
    const root = await mkdtemp(join(dirname(home), "two-worktrees-"))
    try {
      await use(root)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
})

test("AT08 두 Worktree의 같은 파일과 터미널을 세션 전환 후에도 섞지 않는다", async ({
  home,
  workspace,
  launch,
  ompEnv,
}, info) => {
  test.setTimeout(180000)
  const folder = join(workspace, "source")
  await mkdir(folder)
  const ProgramFiles = process.env.ProgramFiles ?? "C:\\Program Files"
  const system = process.env.SystemRoot ?? "C:\\Windows"
  const git = (...args: string[]) =>
    execFileSync(join(ProgramFiles, "Git", "cmd", "git.exe"), args, {
      cwd: folder,
      encoding: "utf8",
      env: {
        SystemRoot: system,
        HOME: home,
        USERPROFILE: home,
        PATH: join(system, "System32"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "NUL",
        GIT_TERMINAL_PROMPT: "0",
      },
    }).trim()
  git("init", "-q", "--initial-branch=main")
  await writeFile(join(folder, "hello.txt"), "BASE")
  git("add", "hello.txt")
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
  const initial = git("rev-parse", "HEAD")
  const app = await launch("ko", { ...ompEnv, ProgramFiles })
  const page = await connect(app, folder)
  const main = page.getByRole("main")
  const panel = page.getByRole("region", { name: "터미널", exact: true })
  const tabs = panel.getByRole("tab")
  const rows = panel.locator(".xterm-rows:visible")
  const outputLine = (marker: string) =>
    rows.locator(":scope > div").filter({ hasText: new RegExp(`^\\s*${marker}\\s*$`) })
  const paths = new Map<string, string>()
  const editor = page.getByRole("dialog")
  const text = editor.getByRole("textbox", { name: "파일 내용" })
  async function openFile(expected: string) {
    const files = page.getByRole("tab", { name: "파일", exact: true })
    if (!(await files.isVisible())) await button(page, "오른쪽 패널").click()
    await files.click()
    await expect(page.getByRole("region", { name: "폴더 트리" })).toContainText("hello.txt")
    await button(page, "hello.txt").click()
    await expect(text).toHaveValue(expected)
  }
  async function closeFile() {
    await editor.getByRole("button", { name: "닫기", exact: true }).click()
    await expect(editor).toHaveCount(0)
  }
  const jobs = [
    {
      name: "초록 작업",
      branch: "topic/green",
      marker: "ALPHA",
      file: "only-a.txt",
      tab: "CMD · 1",
    },
    { name: "파랑 작업", branch: "topic/blue", marker: "BETA", file: "only-b.txt", tab: "CMD · 2" },
  ]
  for (const { name, branch, marker, file, tab } of jobs) {
    if (paths.size) await button(page, "새 작업").click()
    await button(page, "Worktree 만들기").click()
    await page.getByRole("textbox", { name: "새 브랜치" }).fill(branch)
    await button(page, "만들고 시작").click()
    const confirmation = await prompt(app, "새 Worktree를 만들고 신뢰할까요?")
    expect(await field(confirmation, "원본 경로").textContent()).toBe(folder)
    expect(await field(confirmation, "브랜치").textContent()).toBe(branch)
    expect(await field(confirmation, "시작 커밋").textContent()).toBe(initial)
    const target = await field(confirmation, "대상 경로").textContent()
    if (!target || dirname(target) !== workspace || !target.startsWith(join(workspace, "omp-")))
      throw Error("Unexpected working directory")
    expect([...paths.values()]).not.toContain(target)
    paths.set(name, target)
    await answer(confirmation, "신뢰하고 만들기")
    await expect(main).toContainText(target)
    await expect(main).toContainText("vllm/alpha")
    await button(page, "새 세션 메뉴").click()
    await page.getByRole("menuitem", { name: "이름 변경", exact: true }).click()
    const title = page.getByRole("textbox", { name: "세션 이름" })
    await title.fill(name)
    await title.press("Enter")
    await expect(button(page, name)).toHaveAttribute("aria-current", "true")

    await openFile("BASE")
    await text.fill(marker)
    await editor.getByRole("button", { name: "저장", exact: true }).click()
    const save = await prompt(app, "편집한 파일을 저장할까요?")
    expect(await field(save, "파일").textContent()).toBe(join(target, "hello.txt"))
    await answer(save, "저장")
    await expect(editor).toContainText("저장했습니다.")
    await closeFile()
    expect(await readFile(join(target, "hello.txt"), "utf8")).toBe(marker)

    await page.keyboard.press("Control+Backquote")
    await expect(panel).toBeVisible()
    await expect(tabs).toHaveCount(0)
    await panel.getByRole("combobox", { name: "셸" }).selectOption("cmd")
    await button(page, "새 터미널").click()
    const open = await prompt(app, "터미널을 열까요?")
    expect(await field(open, "시작 폴더").textContent()).toBe(target)
    await expect(field(open, "셸")).toHaveText("CMD")
    await answer(open, "터미널 열기")
    await expect(tabs).toHaveText([tab])
    const input = panel.getByRole("tabpanel").locator("textarea.xterm-helper-textarea")
    await expect(input).toBeFocused({ timeout: 16000 })
    await page.keyboard.type("type hello.txt")
    await page.keyboard.press("Enter")
    await expect(outputLine(marker)).toBeVisible()
    await page.keyboard.type(`echo ${marker}>${file}`)
    await page.keyboard.press("Enter")
    await expect
      .poll(() => readFile(join(target, file), "utf8").catch(() => undefined))
      .toBe(`${marker}\r\n`)
    await expect(rows).toContainText(file)
    await page.screenshot({ path: info.outputPath(`${marker}-active.png`) })
    await page.keyboard.press("Control+Backquote")
    await expect(panel).toBeHidden()
  }

  for (const { name, marker, file, tab } of jobs) {
    const target = paths.get(name)
    if (!target) throw Error("Missing Worktree")
    await button(page, name).click()
    await expect(main).toContainText(target)
    await openFile(marker)
    await closeFile()
    await page.keyboard.press("Control+Backquote")
    await expect(tabs).toHaveText([tab])
    await expect(tabs).toHaveAttribute("title", `${tab} · ${target}`)
    await expect(panel.getByRole("combobox", { name: "셸" })).toBeEnabled()
    await expect(outputLine(marker)).toBeVisible()
    await expect(rows).toContainText(file)
    for (const other of jobs) {
      if (other.name === name) continue
      await expect(rows).not.toContainText(other.marker)
      await expect(stat(join(target, other.file))).rejects.toMatchObject({ code: "ENOENT" })
    }
    await page.screenshot({ path: info.outputPath(`${marker}-restored.png`) })
    await panel.getByRole("button", { name: "탭 닫기", exact: true }).click()
    await answer(await prompt(app, "터미널을 닫을까요?"), "탭 닫기")
    await expect(tabs).toHaveCount(0)
    await page.keyboard.press("Control+Backquote")
    expect(await readFile(join(target, "hello.txt"), "utf8")).toBe(marker)
    expect(await readFile(join(target, file), "utf8")).toBe(`${marker}\r\n`)
    await expect(stat(join(folder, file))).rejects.toMatchObject({ code: "ENOENT" })
  }
  expect(await readFile(join(folder, "hello.txt"), "utf8")).toBe("BASE")
  expect(git("show", ":hello.txt")).toBe("BASE")
  expect(git("rev-parse", "HEAD")).toBe(initial)
  expect(git("branch", "--show-current")).toBe("main")
})
