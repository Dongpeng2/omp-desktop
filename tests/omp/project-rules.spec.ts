import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./environment"

for (const ko of [true, false]) {
  test(
    ko
      ? "R12-AC8·9·10 Local의 원문과 변경 제안을 구별하고 외부 수정 뒤 이전 비교를 버린다"
      : "R12-AC8·9·10 선택한 Worktree의 문서만 영어 최소 창에서 직접 확인한다",
    async ({ home, project: workspace, launch, ompEnv }, info) => {
      test.setTimeout(130000)
      const tddHeading = ko ? "테스트 우선 개발" : "Test-driven development"
      const folder = join(workspace, "guide")
      await mkdir(folder)
      const app = await launch(
        "ko",
        { ...ompEnv, ProgramFiles: process.env.ProgramFiles ?? "C:\\Program Files" },
        ko ? 1 : 1.5,
      )
      if (!ko) {
        const system = process.env.SystemRoot ?? "C:\\Windows"
        const git = (...args: string[]) =>
          execFileSync(
            join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe"),
            args,
            {
              cwd: folder,
              env: {
                SystemRoot: system,
                HOME: home,
                USERPROFILE: home,
                PATH: join(system, "System32"),
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "NUL",
                GIT_TERMINAL_PROMPT: "0",
              },
            },
          )
        git("init", "-q", "--initial-branch=main")
        git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "-qm",
          "initial",
        )
      }
      if (ko) {
        const first = await app.firstWindow()
        await button(first, "설정").click()
        const panel = first.getByRole("dialog", { name: "설정", exact: true })
        await button(first, "프로젝트 규칙").click()
        await expect(button(first, "문서 확인")).toBeDisabled()
        await expect(panel).toContainText("신뢰한 프로젝트를 열어 주세요.")
        await expect(panel.getByRole("checkbox")).toHaveCount(0)
        await first.screenshot({ path: info.outputPath("rules-no-owner.png") })
        await first.keyboard.press("Escape")
        await expect(panel).toHaveCount(0)
        const rejected = await first.evaluate(async () => {
          const wrong = {
            projectId: crypto.randomUUID(),
            workspaceId: crypto.randomUUID(),
            document: "other.md",
          }
          try {
            await window.desktop.rules.inspect(wrong)
            return false
          } catch (error) {
            return error instanceof Error && error.message === "invalid"
          }
        })
        expect(rejected).toBe(true)
      }
      const page = await connect(app, folder)
      let selected = folder
      if (!ko) {
        await button(page, "Worktree 만들기").click()
        await page.getByRole("textbox", { name: "새 브랜치" }).fill("topic/notes")
        await button(page, "만들고 시작").click()
        const approve = await prompt(app, "새 Worktree를 만들고 신뢰할까요?")
        const work = await field(approve, "대상 경로").textContent()
        if (!work || !work.startsWith(workspace + "\\omp-"))
          throw Error("unexpected working directory")
        await answer(approve, "신뢰하고 만들기")
        await expect(page.getByRole("main")).toContainText("vllm/alpha")
        selected = work
        await writeFile(join(folder, "AGENTS.md"), "local-only")
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]?.setSize(640, 440),
        )
      }
      const original = "\ufeff# sample\r\n<em>literal</em> [guide](notes.md)\r\n"
      const file = join(selected, "AGENTS.md")
      const changes = join(selected, "WORKLOG.md")
      await writeFile(file, original)
      await writeFile(changes, "before")
      const damaged = join(selected, "DOCUMENTATION.md")
      await writeFile(damaged, Buffer.of(255))
      await mkdir(join(selected, ".pi"))
      await writeFile(join(selected, ".pi", "AGENTS.md"), "alternate-only")
      const names = await readdir(selected)
      await page.keyboard.press("Control+Comma")
      if (!ko) {
        await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
        await page.getByRole("combobox", { name: "언어" }).selectOption("en")
      }
      const settings = page.getByRole("dialog", { name: ko ? "설정" : "Settings", exact: true })
      const find = settings.getByRole("searchbox")
      await find.fill("AGENTS.md")
      await page.screenshot({ path: info.outputPath("search-rules.png") })
      await find.press("Enter")
      const inspect = button(page, ko ? "문서 확인" : "Inspect files")
      await expect(inspect).toBeVisible()
      await expect(settings).toContainText(ko ? "Local" : "Worktree")
      await expect(settings).not.toContainText(/literal|local-only|alternate-only/)
      await page.screenshot({ path: info.outputPath("rules-ready.png") })
      await inspect.press("Enter")
      await expect(settings).toContainText(ko ? "적용 여부 재확인 필요" : "Check which rules apply")
      await expect(settings).not.toContainText(/literal|local-only|alternate-only/)
      await page.screenshot({ path: info.outputPath("rules-list.png") })
      const show = button(page, ko ? "AGENTS.md 현재 내용" : "View AGENTS.md")
      await show.press("Enter")
      const current = settings.getByRole("textbox", {
        name: ko ? "AGENTS.md 현재 내용" : "AGENTS.md contents",
      })
      await expect(current).toHaveValue("# sample\n<em>literal</em> [guide](notes.md)\n")
      await expect(current).not.toBeEditable()
      const hide = button(page, ko ? "AGENTS.md 숨기기" : "Hide AGENTS.md")
      await expect(hide).toBeInViewport({ ratio: 1 })
      await expect(current).toBeInViewport({ ratio: 1 })
      await expect(current).toBeFocused()
      await expect(settings.getByRole("link")).toHaveCount(0)
      await page.screenshot({ path: info.outputPath("rules-original.png") })
      const tdd = settings.getByRole("checkbox", { name: "TDD", exact: true })
      await tdd.check()
      const damagedView = button(page, ko ? "DOCUMENTATION.md 현재 내용" : "View DOCUMENTATION.md")
      await damagedView.click()
      await expect(settings.getByRole("alert")).toContainText(ko ? "인코딩" : "encoding")
      await page.screenshot({ path: info.outputPath("rules-encoding.png") })
      await expect(settings.getByRole("alert")).toBeInViewport({ ratio: 1 })
      await expect(settings.getByRole("alert")).toBeFocused()
      await expect(tdd).toBeChecked()
      await expect(show).toBeVisible()
      await expect(damagedView).toHaveCount(0)
      const compare = button(page, ko ? "변경 내용 비교" : "Compare changes")
      await compare.click()
      const preview = settings.getByRole("region", {
        name: ko ? "변경 내용" : "Changes",
        exact: true,
      })
      await expect(preview).toContainText(tddHeading)
      await expect(preview).not.toContainText(/literal|local-only|alternate-only|WORKLOG/)
      await expect(preview.locator(ko ? "pre:lang(ko)" : "pre:lang(en)")).toContainText(tddHeading)
      await expect(current).toHaveCount(0)
      await settings
        .getByRole("checkbox", { name: ko ? "작업 기록" : "Work log", exact: true })
        .check()
      await expect(preview).toHaveCount(0)
      await compare.click()
      await expect(preview).toContainText(ko ? "연결 문서 검토 필요" : "Review linked files")
      await expect(preview).toContainText("WORKLOG.md")
      await expect(preview).not.toContainText(/literal|local-only|alternate-only|before/)
      await expect(preview).toContainText(ko ? "적용 불가" : "Cannot apply")
      expect(
        await settings.evaluate((dialog) =>
          Array.from(dialog.querySelectorAll("section")).every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
        ),
      ).toBe(true)
      await page.screenshot({ path: info.outputPath("rules-preview.png") })
      await writeFile(changes, "edited")
      await show.click()
      await expect(settings.getByRole("alert")).toContainText(ko ? "다시 확인" : "Inspect again")
      await expect(preview).toHaveCount(0)
      await expect(current).toHaveCount(0)
      await page.screenshot({ path: info.outputPath("rules-stale.png") })
      await page.keyboard.press("Escape")
      await expect(settings).toHaveCount(0)
      expect(await readFile(file, "utf8")).toBe(original)
      expect(await readFile(changes, "utf8")).toBe("edited")
      expect(await readFile(damaged)).toEqual(Buffer.of(255))
      expect(await readdir(selected)).toEqual(names)
      if (!ko) expect(await readFile(join(folder, "AGENTS.md"), "utf8")).toBe("local-only")
      await page.keyboard.press("Control+Comma")
      await expect(settings).toBeVisible()
      await settings.getByRole("searchbox").fill("AGENTS.md")
      await settings.getByRole("searchbox").press("Enter")
      if (!ko) {
        const admin = join(folder, ".git", "worktrees")
        const names = await readdir(admin)
        if (names.length !== 1 || !names[0]) throw Error("expected-one-worktree")
        const lock = join(admin, names[0], "index.lock")
        await writeFile(lock, "test", { flag: "wx" })
        try {
          await inspect.click()
          await tdd.check()
          await compare.click()
          await expect(preview.or(settings.getByRole("alert"))).toBeVisible()
          await page.screenshot({ path: info.outputPath("rules-locked.png") })
          await expect(preview).toContainText("Git is busy")
          await expect(preview).toContainText(tddHeading)
          await expect(button(page, "Append to AGENTS.md…")).toHaveCount(0)
          expect(await readFile(file, "utf8")).toBe(original)
          expect(await readFile(lock, "utf8")).toBe("test")
        } finally {
          await rm(lock)
        }
      }
      const selectAppend = async () => {
        await inspect.click()
        await tdd.check()
        await compare.click()
        await expect(preview).toContainText(tddHeading)
      }
      const append = button(page, ko ? "AGENTS.md에 추가…" : "Append to AGENTS.md…")
      if (ko) await selectAppend()
      else {
        await expect(tdd).toBeChecked()
        await compare.click()
        await expect(append).toBeVisible()
        await expect(preview).not.toContainText("Git is busy")
        await expect(preview).toContainText(tddHeading)
      }
      await page.screenshot({ path: info.outputPath("rules-append.png") })
      await expect(append).toBeInViewport({ ratio: 1 })
      const title = ko ? "이 문서에 구역을 추가할까요?" : "Append sections to this file?"
      const action = ko ? "추가" : "Append"
      const requestAppend = async () => {
        await append.press("Enter")
        const confirmation = await prompt(app, title)
        await expect(field(confirmation, ko ? "파일" : "File")).toHaveText(file)
        await expect(field(confirmation, ko ? "추가할 내용" : "Sections to add")).toContainText(
          tddHeading,
        )
        await expect(confirmation.getByRole("alertdialog")).toContainText(
          ko ? "암호화되지 않은" : "Unencrypted copies of both versions",
        )
        await expect(confirmation.getByRole("alertdialog")).not.toContainText(/literal|local-only/)
        await confirmation.screenshot({ path: info.outputPath("rules-approval.png") })
        return confirmation
      }
      await answer(await requestAppend(), action, false)
      await expect(settings).toContainText(ko ? "미반영" : "Not applied")
      await expect(append).toHaveCount(0)
      expect(await readFile(file, "utf8")).toBe(original)
      await selectAppend()
      const changed = await requestAppend()
      await writeFile(file, original + "external")
      await answer(changed, action)
      await expect(settings.getByRole("alert")).toContainText(ko ? "다시 확인" : "Inspect again")
      expect(await readFile(file, "utf8")).toBe(original + "external")
      await selectAppend()
      await answer(await requestAppend(), action)
      await expect(settings).toContainText(ko ? "추가했습니다" : "Sections added")
      await expect(append).toHaveCount(0)
      await page.screenshot({ path: info.outputPath("rules-applied.png") })
      const output = await readFile(file, "utf8")
      expect(output.startsWith(original + "external\r\n\r\n")).toBe(true)
      expect(output).toContain(tddHeading)
      if (!ko) expect(output.slice(original.length)).not.toMatch(/[가-힣]/u)
      expect(output).not.toMatch(/(?<!\r)\n/)
      expect(await readFile(changes, "utf8")).toBe("edited")
      expect(await readFile(damaged)).toEqual(Buffer.of(255))
      expect(await readdir(selected)).toEqual(names)
      if (!ko) expect(await readFile(join(folder, "AGENTS.md"), "utf8")).toBe("local-only")
      await inspect.click()
      await tdd.check()
      await compare.click()
      await expect(preview).toContainText(ko ? "변경 없음" : "No changes")
      await expect(append).toHaveCount(0)
      await page.keyboard.press("Escape")
      await expect(settings).toHaveCount(0)
      if (!ko) {
        const workName = "w".repeat(64)
        for (const [root, name] of [
          [folder, "local-only"],
          [selected, workName],
        ] as const) {
          const dir = join(root, ".agents", "skills", name)
          await mkdir(dir, { recursive: true })
          await writeFile(join(dir, "SKILL.md"), "not-displayed")
        }
        await page.keyboard.press("Control+Comma")
        await settings.getByRole("button", { name: "Skills", exact: true }).click()
        await expect(settings).toContainText("Worktree")
        await settings.getByRole("button", { name: "Inspect files" }).click()
        await expect(settings.getByRole("listitem")).toHaveText([workName])
        await expect(settings).not.toContainText(/local-only|not-displayed/)
        await settings.getByText("Inspection scope", { exact: true }).click()
        await expect(settings).toContainText("custom paths")
        expect(
          await settings.evaluate((dialog) =>
            Array.from(dialog.querySelectorAll("section")).every(
              (el) => el.scrollWidth <= el.clientWidth + 1,
            ),
          ),
        ).toBe(true)
        await page.screenshot({ path: info.outputPath("skill-worktree.png") })
        await page.keyboard.press("Escape")
        await expect(settings).toHaveCount(0)
        await button(page, "New task").click()
        await expect(button(page, "Start Local session")).toBeVisible()
        await page.keyboard.press("Control+Comma")
        await button(page, "Skills").click()
        await expect(settings).toContainText("Local")
        await expect(settings.getByRole("listitem")).toHaveCount(0)
        await button(page, "Inspect files").click()
        await expect(settings.getByRole("listitem")).toHaveText(["local-only"])
        await page.screenshot({ path: info.outputPath("skill-local.png") })
        await page.keyboard.press("Escape")
      }
    },
  )
}
