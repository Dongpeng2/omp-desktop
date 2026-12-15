import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { button, chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

function git(home: string, folder: string, ...args: string[]) {
  const system = process.env.SystemRoot ?? "C:\\Windows"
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
}

async function trust(app: ElectronApplication, folder: string) {
  const page = await app.firstWindow()
  await chooseFolder(app, folder)
  await button(page, "폴더 추가").click()
  await answer(await prompt(app), "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toBeVisible()
  return page
}

test("R12-AC9 새 규칙 문서 하나를 별도로 승인하고 다른 파일과 열린 편집기를 보호한다", async ({
  launch,
  home,
}, info) => {
  const folder = await mkdtemp(join(home, "..", "규칙 만들기-"))
  try {
    git(home, folder, "init", "-q", "--initial-branch=main")
    await writeFile(join(folder, "문서.md"), "초안")
    const file = join(await realpath(folder), "AGENTS.md")
    const app = await launch()
    const page = await trust(app, folder)
    async function prepare() {
      return page.evaluate(async () => {
        const list = await window.desktop.project.list()
        if (!list.ok) throw Error(list.error.code)
        const selected = list.data.projects.find((p) => p.projectId === list.data.selectedProjectId)
        if (!selected?.trusted) throw Error("expected-trusted-workspace")
        const { projectId, workspaceId } = selected
        const target = { projectId, workspaceId }
        const { inspect, compare } = window.desktop.rules
        const inspected = await inspect(target)
        if (!inspected.ok) throw Error(inspected.error.code)
        const review = { ...target, reviewId: inspected.data.reviewId }
        const plan = await compare({ ...review, keys: ["sdd", "tdd"] })
        if (!plan.ok) throw Error(plan.error.code)
        const change = plan.data.files[0]
        if (change?.kind !== "create") throw Error("expected-create")
        return {
          request: { ...review, planId: plan.data.planId, document: "AGENTS.md" as const },
          text: change.suggestion,
        }
      })
    }
    const create = ({ request }: Awaited<ReturnType<typeof prepare>>) =>
      page.evaluate((q) => window.desktop.rules.create(q), request)
    const cancel = await prepare()
    const cancelled = create(cancel)
    const first = await Promise.race([
      prompt(app, "새 규칙 문서를 만들까요?"),
      cancelled.then((reply) => {
        throw Error(reply.ok ? reply.data.status : reply.error.code)
      }),
    ])
    await expect(first.getByRole("button", { name: "취소" })).toBeFocused()
    await answer(first, "만들기", false)
    expect(await cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } })
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await create(cancel)).toMatchObject({ ok: false, error: { code: "stale" } })

    const collision = create(await prepare())
    const other = await prompt(app)
    const lower = join(folder, "agents.md")
    await writeFile(lower, "외부 문서", { flag: "wx" })
    await answer(other, "만들기")
    expect(await collision).toMatchObject({ ok: false, error: { code: "conflict" } })
    expect(await readFile(lower, "utf8")).toBe("외부 문서")
    await rm(lower)

    const blocked = await prepare()
    const tab = page.getByRole("tab", { name: "파일", exact: true })
    if (!(await tab.isVisible()))
      await page.getByRole("button", { name: "오른쪽 패널", exact: true }).click()
    await tab.click()
    await page.getByRole("button", { name: "문서.md", exact: true }).click()
    const editor = page.getByRole("dialog")
    await expect(editor.getByRole("textbox", { name: "파일 내용" })).toHaveValue("초안")
    expect(await create(blocked)).toMatchObject({ ok: false, error: { code: "busy" } })
    expect(app.windows()).toHaveLength(1)
    await editor.getByRole("button", { name: "닫기", exact: true }).click()
    await expect(editor).toHaveCount(0)
    await page.screenshot({
      path: info.outputPath("create-owner.png"),
      mask: [page.getByText(folder, { exact: true })],
    })
    const plan = await prepare()
    const result = create(plan)
    const panel = await prompt(app, "새 규칙 문서를 만들까요?")
    await expect(field(panel, "파일")).toHaveText(file)
    for (const text of [
      "원본이 없습니다",
      "암호화되지 않은 사본",
      "자동 삭제되지 않습니다",
      "이미 시작한 세션",
    ])
      await expect(panel.getByRole("alertdialog")).toContainText(text)
    const content = field(panel, "새 파일 내용")
    await expect(content).toContainText("명세 우선 개발")
    await expect(content).toContainText("테스트 우선 개발")
    await panel.screenshot({
      path: info.outputPath("create-first.png"),
      mask: [field(panel, "파일")],
    })
    await panel.locator("main").focus()
    await panel.keyboard.press("End")
    await expect(panel.getByRole("button", { name: "만들기", exact: true })).toBeEnabled()
    await panel.screenshot({
      path: info.outputPath("create-last.png"),
      mask: [field(panel, "파일")],
    })
    await answer(panel, "만들기")
    expect(await result).toEqual({
      requestId: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
      ok: true,
      data: { status: "applied" },
    })
    expect(plan.text).not.toMatch(/\r|\ufeff/u)
    expect(plan.text).toContain("\n")
    expect(await readFile(file)).toEqual(Buffer.from(plan.text))
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  }
})

for (const lang of ["ko", "en"]) {
  for (const scale of [1, 1.5]) {
    test(`R12-AC9·10 격리된 최초 생성 ${lang} ${scale}`, async ({ launch, home }, info) => {
      const ko = lang === "ko"
      const folder = await mkdtemp(join(home, "..", "규칙 만들기-"))
      const file = join(await realpath(folder), "AGENTS.md")
      try {
        git(home, folder, "init", "-q", "--initial-branch=main")
        const app = await launch("ko", {}, scale)
        const page = await trust(app, folder)
        const size = scale === 1 ? { width: 1536, height: 960 } : { width: 640, height: 440 }
        await app.evaluate(({ BrowserWindow }, { width, height }) => {
          BrowserWindow.getAllWindows()[0]?.setSize(width, height)
        }, size)
        // Windows 150%에서 창 프레임 반올림으로 441px이 되지 않도록 본문도 고정한다.
        if (scale === 1.5) {
          const session = await page.context().newCDPSession(page)
          await session.send("Emulation.setDeviceMetricsOverride", {
            ...size,
            deviceScaleFactor: scale,
            mobile: false,
          })
        }
        await expect
          .poll(() => page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
          .toEqual([size.width, size.height, scale])
        await page.keyboard.press("Control+Comma")
        await page.getByRole("combobox", { name: "테마" }).selectOption(ko ? "light" : "dark")
        if (!ko) await page.getByRole("combobox", { name: "언어" }).selectOption("en")
        const settings = page.getByRole("dialog", { name: ko ? "설정" : "Settings", exact: true })
        const shot = (state: string) =>
          settings.screenshot({ path: info.outputPath(`create-${lang}-${state}.png`) })
        await button(page, ko ? "프로젝트 규칙" : "Project rules").click()
        await button(page, ko ? "문서 확인" : "Inspect files").click()
        const tdd = settings.getByRole("checkbox", { name: "TDD" })
        const compare = button(page, ko ? "변경 내용 비교" : "Compare changes")
        const preview = settings.getByRole("region", { name: ko ? "변경 내용" : "Changes" })
        const create = button(page, ko ? "AGENTS.md 만들기…" : "Create AGENTS.md…")
        await tdd.check()
        const lock = join(folder, ".git", "index.lock")
        await writeFile(lock, "held", { flag: "wx" })
        await compare.click()
        await expect(preview).toContainText("테스트 우선 개발")
        await expect(preview.getByRole("status")).toContainText(ko ? "Git 작업 중" : "Git is busy")
        await expect(preview.getByRole("button")).toHaveCount(0)
        await shot("locked")
        expect(await readFile(lock, "utf8")).toBe("held")
        await rm(lock)
        git(home, folder, "config", "core.splitIndex", "true")
        await compare.click()
        await expect(preview.getByRole("status")).toContainText(
          ko ? "이 Git 구성" : "this Git setup",
        )
        await expect(preview).toContainText("테스트 우선 개발")
        await expect(preview.getByRole("button")).toHaveCount(0)
        await shot("split")
        git(home, folder, "config", "--unset", "core.splitIndex")
        await expect(create).toHaveCount(0)
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
        await compare.click()
        await expect(preview).toContainText("테스트 우선 개발")
        await expect(preview.getByRole("status")).toHaveCount(0)
        await shot("ready")
        await expect(create).toBeInViewport({ ratio: 1 })
        await expect(create).toHaveText(ko ? "만들기…" : "Create…")
        const createHint = ko ? "AGENTS.md를 만들려면" : "To create AGENTS.md"
        await expect(settings).toContainText(createHint)
        await page.keyboard.press("Tab")
        await expect(create).toBeFocused()
        await expect(create).toHaveCSS("outline-style", "solid")
        await shot("focus")
        if (scale === 1.5) {
          await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
          await expect(create).toBeInViewport({ ratio: 1 })
          await shot("contrast")
          await page.emulateMedia({ forcedColors: null, reducedMotion: null })
        }
        const log = settings.getByRole("checkbox", { name: ko ? "작업 기록" : "Work log" })
        await log.check()
        await expect(preview).toHaveCount(0)
        await compare.click()
        await expect(preview).toContainText(ko ? "연결 문서 검토 필요" : "Review linked files")
        await expect(preview).toContainText("WORKLOG.md")
        await expect(preview.getByRole("button")).toHaveCount(0)
        await shot("mixed")
        await log.uncheck()
        await tdd.uncheck()
        await expect(compare).toBeDisabled()
        const sdd = settings.getByRole("checkbox", { name: "SDD" })
        const again = settings.getByRole("button", {
          name: ko ? "다시 확인" : "Inspect again",
          exact: true,
        })
        const request = async () => {
          await sdd.check()
          await compare.press("Enter")
          await expect(preview).toContainText("명세 우선 개발")
          await page.keyboard.press("Tab")
          await expect(create).toBeFocused()
          await expect(create).toBeInViewport({ ratio: 1 })
          const text = await preview.locator("pre").textContent()
          if (!text) throw Error("Missing proposal")
          await page.keyboard.press("Enter")
          const panel = await prompt(
            app,
            ko ? "새 규칙 문서를 만들까요?" : "Create a new rules file?",
          )
          await expect(button(panel, ko ? "취소" : "Cancel")).toBeFocused()
          await expect(field(panel, ko ? "파일" : "File")).toHaveText(file)
          await expect(field(panel, ko ? "새 파일 내용" : "New file contents")).toContainText(
            "명세 우선 개발",
          )
          return { panel, text }
        }
        const result = async (message: string, alert = false) => {
          const notice = settings.getByRole(alert ? "alert" : "status")
          await expect(notice).toHaveText(message)
          await expect(notice).toBeFocused()
          await expect(notice).toBeInViewport({ ratio: 1 })
          await expect(preview).toHaveCount(0)
          await expect(settings.getByRole("checkbox")).toHaveCount(0)
          await expect(again).toBeEnabled()
          expect(app.windows()).toHaveLength(1)
        }
        const cancel = await request()
        expect(cancel.text).not.toContain("테스트 우선 개발")
        const cancelled = cancel.panel.waitForEvent("close")
        await Promise.race([cancelled, cancel.panel.keyboard.down("Escape")])
        await cancelled
        await result(ko ? "AGENTS.md · 미반영" : "AGENTS.md · Not applied")
        await shot("cancel")
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })

        await again.click()
        await tdd.check()
        const collision = await request()
        const lower = join(folder, "agents.md")
        const external = Buffer.from("\ufeff# 외부 문서\r\n")
        await writeFile(lower, external, { flag: "wx" })
        const action = ko ? "만들기" : "Create"
        await answer(collision.panel, action)
        expect(await readFile(lower)).toEqual(external)
        await expect(settings.getByRole("alert")).toBeVisible()
        await shot("conflict")
        await result(
          ko
            ? "AGENTS.md를 만들지 않았습니다. 같은 이름의 파일이나 진행 중인 작업이 있는지 다시 확인하세요."
            : "AGENTS.md was not created. Inspect again for a file with the same name or work in progress.",
          true,
        )
        await again.click()
        await tdd.check()
        await compare.click()
        await expect(preview).toContainText(ko ? "이름 충돌" : "Name conflict")
        await expect(preview.getByRole("button")).toHaveCount(0)
        expect(await readFile(lower)).toEqual(external)
        await rm(lower)

        await again.click()
        await tdd.check()
        const { panel, text } = await request()
        expect(text).toContain("테스트 우선 개발")
        expect(text).not.toMatch(/\r|\ufeff/u)
        await panel.keyboard.press("Shift+Tab")
        await expect(panel.locator("main")).toBeFocused()
        await panel.keyboard.press("End")
        await expect(button(panel, action)).toBeEnabled()
        await panel.keyboard.press("Tab")
        await panel.keyboard.press("Tab")
        await expect(button(panel, action)).toBeFocused()
        const accepted = panel.waitForEvent("close")
        await Promise.race([accepted, panel.keyboard.down("Enter")])
        await accepted
        await result(ko ? "AGENTS.md · 문서를 만들었습니다." : "AGENTS.md · File created.")
        await shot("created")
        expect(await readFile(file)).toEqual(Buffer.from(text))
        await expect(readFile(join(folder, "WORKLOG.md"))).rejects.toMatchObject({ code: "ENOENT" })
        await again.click()
        await tdd.check()
        await compare.click()
        await expect(preview).toContainText(ko ? "변경 없음" : "No changes")
        await expect(preview.getByRole("button")).toHaveCount(0)
        await writeFile(file, external)
        await again.click()
        await tdd.check()
        await compare.click()
        const append = button(page, ko ? "AGENTS.md에 추가…" : "Append to AGENTS.md…")
        await expect(append).toBeInViewport({ ratio: 1 })
        await expect(create).toHaveCount(0)
        await expect(settings).not.toContainText(createHint)
        await shot("append")
        await append.click()
        const confirmation = await prompt(
          app,
          ko ? "이 문서에 구역을 추가할까요?" : "Append sections to this file?",
        )
        await answer(confirmation, ko ? "추가" : "Append")
        await expect(settings.getByRole("status")).toHaveText(
          ko ? "AGENTS.md · 구역을 추가했습니다." : "AGENTS.md · Sections added.",
        )
        const appended = await readFile(file)
        expect(appended.subarray(0, external.length)).toEqual(external)
        expect(appended.toString()).toContain("테스트 우선 개발")
        await page.keyboard.press("Escape")
        await expect(settings).toHaveCount(0)
      } finally {
        await rm(folder, { recursive: true, force: true, maxRetries: 5 })
      }
    })
  }
}
