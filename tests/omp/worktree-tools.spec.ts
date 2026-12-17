import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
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
}) => {
  // 2행에서는 xterm 접근성 갱신(초당 1회)과 전환 전후 전체 왕복에 184초가 걸렸다.
  // 이 시나리오 전체만 제한한다. 입력·표시·승인별 기한은 그대로 둔다.
  test.setTimeout(240000)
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
  const initialIndex = git("ls-files", "--stage")
  const app = await launch("ko", { ...ompEnv, ProgramFiles })
  const page = await connect(app, folder)
  const main = page.getByRole("main")
  const panel = page.getByRole("region", { name: "터미널", exact: true })
  const tabs = panel.getByRole("tab")
  const rows = panel.locator(".xterm-rows:visible")
  const outputLine = (marker: string) =>
    rows.locator(":scope > div").filter({ hasText: new RegExp(`^\\s*${marker}\\s*$`) })
  const pane = panel.getByRole("tabpanel")
  const input = pane.locator("textarea.xterm-helper-textarea")
  const cursor = rows.locator(":scope > div:has(.xterm-cursor)")
  async function command(text: string) {
    await expect(input).toBeFocused()
    await expect(cursor).toHaveText(/>\s*$/)
    await expect(pane).toHaveAttribute("aria-busy", "false")
    await page.keyboard.type(text)
    await expect(rows).toContainText(text)
    // 같은 경로의 프롬프트가 다시 그려질 때 이전 행 번호를 새 출력으로 읽지 않는다.
    await expect(pane.locator(".xterm-accessibility-tree")).toContainText(text)
    await page.keyboard.press("Enter")
    await expect(cursor).toHaveText(/>\s*$/)
  }
  // xterm은 보이는 행만 DOM에 둔다. 보조 기술의 행 번호와 실제 그려진 행이
  // 일치한 뒤 한 행씩 겹쳐 읽고, 다시 프롬프트가 있는 마지막 화면으로 돌려놓는다.
  async function transcript(marker: string, scope: "marker" | "all") {
    let shown = false
    await expect(input).toBeFocused()
    const lines: string[] = []
    let start = 0
    let end = 0
    let total = 0
    let down = false
    for (;;) {
      await expect
        .poll(
          async () => {
            const frame = await pane.evaluate((host) => {
              const grid = Array.from(host.querySelectorAll(".xterm-rows > div"))
              const list = host.querySelectorAll(".xterm-accessibility-tree > *")
              if (host.ariaBusy !== "false" || list.length !== grid.length || grid.length < 2)
                return
              const top = Number(list[0]?.ariaPosInSet)
              const size = Number(list[0]?.ariaSetSize)
              if (!top || top + grid.length - 1 > size) return
              const rect = host.getBoundingClientRect()
              const range = document.createRange()
              const text: string[] = []
              for (const [i, row] of grid.entries()) {
                const value = row.textContent.trimEnd()
                const item = list[i]
                if (
                  Number(item?.ariaPosInSet) !== top + i ||
                  Number(item?.ariaSetSize) !== size ||
                  item?.textContent.trimEnd() !== value
                )
                  return
                if (value) {
                  range.selectNodeContents(row)
                  const box = range.getBoundingClientRect()
                  if (
                    !box.width ||
                    !box.height ||
                    box.top < Math.max(0, rect.top) ||
                    box.bottom > Math.min(innerHeight, rect.top + host.clientHeight) ||
                    box.left < Math.max(0, rect.left) ||
                    box.right > Math.min(innerWidth, rect.left + host.clientWidth)
                  )
                    return
                }
                text.push(value)
              }
              return { top, size, text }
            })
            if (!frame) return false
            const { top, size, text } = frame
            const last = top + text.length - 1
            if (!total && last !== size) return false
            if (total && size !== total) return `기록 행 수 변경: ${total} → ${size}`
            if (total && (down ? top <= start : top >= start)) return false
            if (total && (down ? top > end : last < start)) return false
            for (const [i, value] of text.entries()) {
              const index = top + i - 1
              if (lines[index] !== undefined && lines[index] !== value) return false
            }
            for (const [i, value] of text.entries()) lines[top + i - 1] = value
            start = top
            end = last
            total = size
            return true
          },
          { intervals: [100, 250, 350, 350, 1000] },
        )
        .toBe(true)
      if (!down && !shown) shown = await outputLine(marker).isVisible()
      if (start === 1 || (scope === "marker" && shown)) down = true
      if (down && end === total) {
        expect(shown, `단독 출력행 표시: ${marker}, 전체 ${total}행`).toBe(true)
        return lines
      }
      await page.keyboard.press(down ? "Shift+PageDown" : "Shift+PageUp")
    }
  }
  const saved = new Map<string, string[]>()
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
    await page.getByRole("separator", { name: "터미널 높이" }).press("Home")
    await panel.getByRole("combobox", { name: "셸" }).selectOption("cmd")
    await button(page, "새 터미널").click()
    const open = await prompt(app, "터미널을 열까요?")
    expect(await field(open, "시작 폴더").textContent()).toBe(target)
    await expect(field(open, "셸")).toHaveText("CMD")
    await answer(open, "터미널 열기")
    await expect(tabs).toHaveText([tab])
    await expect(input).toBeFocused({ timeout: 16000 })
    await command("type hello.txt")
    const first = await transcript(marker, "marker")
    expect(first.some((line) => line.trim() === marker)).toBe(true)
    await command(`echo ${marker}>${file}`)
    await expect
      .poll(() => readFile(join(target, file), "utf8").catch(() => undefined))
      .toBe(`${marker}\r\n`)
    const before = await transcript(marker, "all")
    expect(before.some((line) => line.trim() === marker)).toBe(true)
    expect(before.join("").includes(file)).toBe(true)
    saved.set(name, before)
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
    await expect(tabs).toHaveAttribute("aria-selected", "true")
    await expect(pane).toHaveAccessibleName(tab)
    const after = await transcript(marker, "all")
    expect(after.some((line) => line.trim() === marker)).toBe(true)
    const output = after.join("")
    expect(output.includes(file)).toBe(true)
    expect(isDeepStrictEqual(after, saved.get(name)), "전환 전후 터미널 전체 행").toBe(true)
    for (const other of jobs) {
      if (other.name === name) continue
      expect(output.includes(other.marker)).toBe(false)
      expect(output.includes(other.file)).toBe(false)
      await expect(stat(join(target, other.file))).rejects.toMatchObject({ code: "ENOENT" })
    }
    await panel.getByRole("button", { name: "탭 닫기", exact: true }).click()
    await answer(await prompt(app, "터미널을 닫을까요?"), "탭 닫기")
    await expect(tabs).toHaveCount(0)
    await page.keyboard.press("Control+Backquote")
    expect(await readFile(join(target, "hello.txt"), "utf8")).toBe(marker)
    expect(await readFile(join(target, file), "utf8")).toBe(`${marker}\r\n`)
    await expect(stat(join(folder, file))).rejects.toMatchObject({ code: "ENOENT" })
  }
  expect(await readFile(join(folder, "hello.txt"), "utf8")).toBe("BASE")
  expect(git("ls-files", "--stage")).toBe(initialIndex)
  expect(git("rev-parse", "HEAD")).toBe(initial)
  expect(git("branch", "--show-current")).toBe("main")
})
