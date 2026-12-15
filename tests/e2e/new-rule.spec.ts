import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

test("R12-AC9 새 규칙 문서 하나를 별도로 승인하고 다른 파일과 열린 편집기를 보호한다", async ({
  launch,
  home,
}, info) => {
  const folder = await mkdtemp(join(home, "..", "규칙 만들기-"))
  try {
    const system = process.env.SystemRoot ?? "C:Windows"
    execFileSync(
      join(process.env.ProgramFiles ?? "C:Program Files", "Git", "cmd", "git.exe"),
      ["init", "-q", "--initial-branch=main"],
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
    await writeFile(join(folder, "문서.md"), "초안")
    const file = join(await realpath(folder), "AGENTS.md")
    const app = await launch()
    const page = await app.firstWindow()
    await chooseFolder(app, folder)
    await page.getByRole("button", { name: "폴더 추가", exact: true }).click()
    await answer(await prompt(app), "폴더 신뢰")
    await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toBeVisible()
    async function prepare() {
      return page.evaluate(async () => {
        const list = await window.desktop.project.list()
        if (!list.ok) throw Error(list.error.code)
        const selected = list.data.projects.find((p) => p.projectId === list.data.selectedProjectId)
        if (!selected || !selected.trusted) throw Error("expected-trusted-workspace")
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
    await page.screenshot({ path: info.outputPath("create-owner.png") })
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
    await panel.screenshot({ path: info.outputPath("create-first.png") })
    await panel.locator("main").focus()
    await panel.keyboard.press("End")
    await expect(panel.getByRole("button", { name: "만들기", exact: true })).toBeEnabled()
    await panel.screenshot({ path: info.outputPath("create-last.png") })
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
