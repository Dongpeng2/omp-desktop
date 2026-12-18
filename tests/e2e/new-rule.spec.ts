import { type ChildProcess, execFileSync } from "node:child_process"
import { hash } from "node:crypto"
import { lstat, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ElectronApplication, Page } from "playwright"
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

function consentBody(text: string) {
  return text.replaceAll("\n", "⟦U+000A⟧\n")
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
  project: folder,
}, info) => {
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

  const lower = join(folder, "agents.md")
  async function introduceConflict() {
    const other = await prompt(app)
    await writeFile(lower, "외부 문서", { flag: "wx" })
    await answer(other, "만들기")
  }
  const [collision] = await Promise.all([create(await prepare()), introduceConflict()])
  expect(collision).toMatchObject({ ok: false, error: { code: "conflict" } })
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
  expect(await create(blocked)).toMatchObject({ ok: false, error: { code: "stale" } })
  await page.screenshot({
    path: info.outputPath("create-owner.png"),
    mask: [page.getByText(folder, { exact: true })],
  })
  const plan = await prepare()
  async function confirmCreation() {
    const panel = await prompt(app, "새 규칙 문서를 만들까요?")
    expect(await create(plan)).toMatchObject({ ok: false, error: { code: "busy" } })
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
    await answer(panel, "만들기", true, async () => {
      await panel.screenshot({
        path: info.outputPath("create-last.png"),
        mask: [field(panel, "파일")],
      })
    })
  }
  const [result] = await Promise.all([create(plan), confirmCreation()])
  expect(result).toEqual({
    requestId: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
    ok: true,
    data: { status: "applied" },
  })
  expect(plan.text).not.toMatch(/\r|\ufeff/u)
  expect(plan.text).toContain("\n")
  expect(await readFile(file)).toEqual(Buffer.from(plan.text))
})

function creationJournal(home: string, folder: string) {
  using db = new DatabaseSync(join(home, "desktop.sqlite"), { readOnly: true })
  const workspace = db.prepare("SELECT id FROM workspaces WHERE displayPath=?").get(folder)
  expect(workspace).toBeDefined()
  const rows = db.prepare("SELECT * FROM mutations").all()
  expect(rows.length).toBeLessThanOrEqual(1)
  const row = rows[0]
  if (row) {
    expect(row).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      kind: "editor-save",
      sessionId: null,
      workspaceId: workspace?.id,
      relativePath: "AGENTS.md",
    })
  }
  return row
}

// 창을 닫은 직후에는 기록 전일 수도 있다. 게시 중간에 종료했다고 가정하지 않는다.
for (const approve of [false, true]) {
  const when = approve ? "승인 직후" : "확인창 표시 중"
  test(`R1 R12-AC9·10 ${when} 앱 강제 종료 후 실제 생성 상태를 확인한다`, async ({
    launch,
    home,
    project: folder,
  }, info) => {
    git(home, folder, "init", "-q", "--initial-branch=main")
    const app = await launch()
    const page = await trust(app, folder)
    await page.keyboard.press("Control+Comma")
    await button(page, "프로젝트 규칙").click()
    await button(page, "문서 확인").click()
    await page.getByRole("checkbox", { name: "TDD" }).check()
    await button(page, "변경 내용 비교").click()
    const proposal = page.getByRole("region", { name: "변경 내용" }).locator("pre")
    await expect(proposal).toContainText("테스트 우선 개발")
    const text = await proposal.textContent()
    if (!text) throw Error("Missing proposal")
    const bytes = Buffer.from(text)
    const sha256 = hash("sha256", bytes)
    await button(page, "AGENTS.md 만들기…").click()
    const panel = await prompt(app, "새 규칙 문서를 만들까요?")
    await expect(button(panel, "취소")).toBeFocused()
    await expect(field(panel, "파일")).toHaveText(join(folder, "AGENTS.md"))
    expect(await field(panel, "새 파일 내용").textContent()).toBe(consentBody(text))
    await expect(panel.getByRole("alertdialog")).toContainText("원본이 없습니다")
    expect(await readdir(folder)).toEqual([".git"])
    expect(creationJournal(home, folder)).toBeUndefined()
    const capture = async () => {
      await panel.screenshot({
        path: info.outputPath("r1-consent.png"),
        mask: [field(panel, "파일")],
      })
    }
    const pid = await app.evaluate(() => process.pid)
    const closed = app.waitForEvent("close")
    if (approve) await answer(panel, "만들기", true, capture)
    else await capture()
    expect(process.kill(pid, "SIGKILL")).toBe(true)
    await closed

    const names = (await readdir(folder)).sort()
    const created = names.includes("AGENTS.md")
    if (created) expect(await readFile(join(folder, "AGENTS.md"))).toEqual(bytes)
    const restarted = await launch()
    const owner = await restarted.firstWindow()
    await expect(button(owner, "신뢰 철회")).toBeVisible()
    const tools = button(owner, "오른쪽 패널")
    if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
    await owner.getByRole("tab", { name: "변경 사항" }).click()
    const recovery = owner.getByRole("tabpanel", { name: "변경 사항" })
    const row = creationJournal(home, folder)
    if (!approve) expect(row).toBeUndefined()
    const stage = `.omp-desktop-${row?.id}.stage`
    const staged = names.includes(stage)
    const target = created ? "AGENTS.md" : staged ? stage : null
    expect(names).toEqual(target ? [".git", target] : [".git"])
    expect((await readdir(folder)).sort()).toEqual(names)
    const phase = row?.state ?? "unrecorded"
    const pending = row && phase !== "completed"
    let conflict = false
    let observedRef = row?.preRef
    if (!row) expect(target).toBeNull()
    else {
      expect(JSON.parse(String(row.intent))).toMatchObject({ kind: "rule-create", sha256 })
      expect(row.preRef).toBe(hash("sha256", JSON.stringify({ exists: false })))
      expect(row.expectedRef).toBe(
        hash("sha256", JSON.stringify({ exists: true, sha256, size: bytes.length })),
      )
      expect(await readFile(join(home, "checkpoint-objects", sha256))).toEqual(bytes)
      if (created) expect(["detached", "published", "completed"]).toContain(phase)
      else if (staged) expect(["pending", "ready", "prepared", "detached"]).toContain(phase)
      else expect(phase).toBe("pending")
      if (phase === "pending") expect(row.stagedIdentity).toBeNull()
      if (pending) expect(row.observedRef).toBeNull()
      if (target) {
        const path = join(folder, target)
        const stat = await lstat(path, { bigint: true })
        expect(stat.isFile()).toBe(true)
        const identity = `${stat.dev}:${stat.ino}`
        if (phase !== "pending") expect(row.stagedIdentity).toBe(identity)
        if (created) {
          const actual = {
            exists: true,
            identity,
            sha256,
            mode: Number(stat.mode),
            size: bytes.length,
          }
          observedRef = hash("sha256", JSON.stringify(actual))
          if (!pending) expect(row.observedRef).toBe(observedRef)
        }
        // DATA 전의 빈 준비 파일은 결과가 아니며 소유를 확인할 수 없다.
        conflict = staged && stat.size === 0n && (phase === "pending" || phase === "ready")
        if (!conflict) expect(await readFile(path)).toEqual(bytes)
      }
    }

    const item = recovery.getByRole("article")
    if (pending) {
      await expect(item).toHaveCount(1)
      await expect(item).toContainText("AGENTS.md")
      await expect(item).toContainText(conflict ? "충돌" : created ? "적용됨" : "미적용")
      const review = item.getByRole("button", { name: "현재 상태 검토: AGENTS.md" })
      await recovery.screenshot({ path: info.outputPath(`r1-${phase}-interrupted.png`) })
      if (conflict) {
        await expect(review).toHaveCount(0)
        await expect(item).toContainText("소유자를 확인할 수 없는 파일")
        expect(creationJournal(home, folder)).toEqual(row)
        expect((await readdir(folder)).sort()).toEqual(names)
        expect(await readFile(join(folder, stage))).toEqual(Buffer.alloc(0))
        return
      }
      await review.click()
      const keep = await prompt(restarted, "현재 파일 상태를 유지할까요?")
      await expect(field(keep, "작업 위치")).toHaveText(folder)
      await expect(field(keep, "대상")).toHaveText("AGENTS.md")
      await expect(field(keep, "작업 전 SHA-256")).toHaveText("파일 없음")
      await expect(field(keep, "현재 SHA-256")).toHaveText(created ? sha256 : "파일 없음")
      await expect(field(keep, "예정 SHA-256")).toHaveText(sha256)
      await keep.screenshot({
        path: info.outputPath("r1-keep.png"),
        mask: [field(keep, "작업 위치")],
      })
      expect(creationJournal(home, folder)).toEqual(row)
      expect((await readdir(folder)).sort()).toEqual(names)
      await answer(keep, "현재 상태 유지")
      await expect(recovery).toContainText("현재 상태를 유지했습니다.")
    }
    await expect(recovery).toContainText("확인할 작업이 없습니다.")
    await expect(item).toHaveCount(0)
    expect(restarted.windows()).toHaveLength(1)
    expect((await readdir(folder)).sort()).toEqual(created ? [".git", "AGENTS.md"] : [".git"])
    if (created) expect(await readFile(join(folder, "AGENTS.md"))).toEqual(bytes)
    const final = creationJournal(home, folder)
    if (row) {
      expect(final).toEqual({
        ...row,
        state: created ? "completed" : "cancelled",
        observedRef,
      })
    } else expect(final).toBeUndefined()
    await recovery.screenshot({ path: info.outputPath(`r1-${phase}-restart.png`) })
  })
}

async function ruleClock(app: ElectronApplication, panel: Page) {
  const win = await app.browserWindow(panel)
  try {
    return await win.evaluateHandle((approval) => {
      const channel = process
        .getBuiltinModule("node:diagnostics_channel")
        .channel("tracing:child_process.spawn:start")
      type Timing = {
        kind: "config" | "object" | "publish" | "other"
        startMs: number
        endMs?: number
        code?: number | null
      }
      const children: Timing[] = []
      const pending = new Map<ChildProcess, (code: number | null) => void>()
      let origin = -1
      const closed = () => {
        origin = performance.now()
      }
      const elapsed = () => Math.round(performance.now() - origin)
      function kind(child: ChildProcess): Timing["kind"] {
        if (/[\\/]mutation\.exe$/i.test(child.spawnfile)) return "publish"
        if (/[\\/]git\.exe$/i.test(child.spawnfile)) {
          if (child.spawnargs.includes("config")) return "config"
          if (child.spawnargs.includes("cat-file")) return "object"
        }
        return "other"
      }
      function spawned(value: unknown) {
        if (origin < 0) return
        const { process: child } = value as { process: ChildProcess }
        const timing: Timing = { kind: kind(child), startMs: elapsed() }
        children.push(timing)
        const finish = (code: number | null) => {
          timing.endMs = elapsed()
          timing.code = code
          pending.delete(child)
        }
        pending.set(child, finish)
        child.once("close", finish)
      }
      return {
        start() {
          approval.once("closed", closed)
          channel.subscribe(spawned)
          return channel.hasSubscribers
        },
        stop(failed: boolean) {
          channel.unsubscribe(spawned)
          for (const [child, finish] of pending) child.off("close", finish)
          if (origin < 0) {
            approval.off("closed", closed)
            return null
          }
          return { elapsedMs: elapsed(), children: failed ? children : undefined }
        },
      }
    })
  } finally {
    await win.dispose()
  }
}

for (const lang of ["ko", "en"]) {
  for (const scale of [1, 1.5]) {
    test(`R12-AC9·10 격리된 최초 생성 ${lang} ${scale}`, async ({
      launch,
      home,
      project: folder,
    }, info) => {
      const ko = lang === "ko"
      const tddHeading = ko ? "테스트 우선 개발" : "Test-driven development"
      const sddHeading = ko ? "명세 우선 개발" : "Spec-driven development"
      const file = join(await realpath(folder), "AGENTS.md")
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
      await expect(preview.locator(`pre:lang(${lang})`)).toContainText(tddHeading, {
        timeout: 3000,
      })
      await expect(preview).toContainText(tddHeading)
      await expect(preview.getByRole("status")).toContainText(ko ? "Git 작업 중" : "Git is busy")
      await expect(preview.getByRole("button")).toHaveCount(0)
      await shot("locked")
      expect(await readFile(lock, "utf8")).toBe("held")
      await rm(lock)
      git(home, folder, "config", "core.splitIndex", "true")
      await compare.click()
      await expect(preview.getByRole("status")).toContainText(ko ? "이 Git 구성" : "this Git setup")
      await expect(preview).toContainText(tddHeading)
      await expect(preview.getByRole("button")).toHaveCount(0)
      await shot("split")
      git(home, folder, "config", "--unset", "core.splitIndex")
      await expect(create).toHaveCount(0)
      await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
      await compare.click()
      await expect(preview).toContainText(tddHeading)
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
      await expect(preview).toContainText(ko ? "## 작업 기록" : "## Work log")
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
        await expect(preview).toContainText(sddHeading)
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
        const body = field(panel, ko ? "새 파일 내용" : "New file contents")
        await expect(body).toContainText(sddHeading)
        expect(await body.textContent()).toBe(consentBody(text))
        if (!ko) expect(text).not.toMatch(/[가-힣]/u)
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
      expect(cancel.text).not.toContain(tddHeading)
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
      expect(text).toContain(tddHeading)
      expect(text).not.toMatch(/\r|\ufeff/u)
      await panel.screenshot({ path: info.outputPath(`create-${lang}-approval.png`) })
      await panel.keyboard.press("Shift+Tab")
      await expect(panel.locator("main")).toBeFocused()
      await panel.keyboard.press("End")
      await expect(button(panel, action)).toBeEnabled()
      await panel.keyboard.press("Tab")
      await panel.keyboard.press("Tab")
      await expect(button(panel, action)).toBeFocused()
      async function observeResult(
        approval: Page,
        rule: "create" | "append",
        run: (start: () => Promise<void>) => Promise<void>,
      ) {
        const clock = await ruleClock(app, approval)
        let passed = false
        try {
          await run(async () => {
            expect(await clock.evaluate((watch) => watch.start())).toBe(true)
          })
          passed = true
        } finally {
          const timing = await clock
            .evaluate((watch, failed) => watch.stop(failed), !passed)
            .catch(() => null)
          await clock.dispose().catch(() => {})
          if (!passed || !timing) {
            // 첨부를 받을 수 없는 CI에서도 같은 기록만 남기고 원래 실패를 전달한다.
            const body = JSON.stringify({ rule, timing })
            console.error(body)
            await info
              .attach("rule-time", { body, contentType: "application/json" })
              .catch(() => {})
          }
          if (passed) expect(timing).not.toBeNull()
        }
      }
      await observeResult(panel, "create", async (start) => {
        await start()
        const accepted = panel.waitForEvent("close")
        await Promise.race([accepted, panel.keyboard.down("Enter")])
        await accepted
        await result(ko ? "AGENTS.md · 문서를 만들었습니다." : "AGENTS.md · File created.")
      })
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
      await expect(preview.locator(`pre:lang(${lang})`)).toContainText(tddHeading)
      await shot("append")
      const section = await preview.locator("pre").textContent()
      if (!section) throw Error("Missing section")
      await append.click()
      const confirmation = await prompt(
        app,
        ko ? "이 문서에 구역을 추가할까요?" : "Append sections to this file?",
      )
      const proposed = field(confirmation, ko ? "추가할 내용" : "Sections to add")
      expect(await proposed.textContent()).toBe(consentBody(section))
      await observeResult(confirmation, "append", async (start) => {
        await answer(confirmation, ko ? "추가" : "Append", true, start)
        await expect(settings.getByRole("status")).toHaveText(
          ko ? "AGENTS.md · 구역을 추가했습니다." : "AGENTS.md · Sections added.",
        )
      })
      const appended = await readFile(file)
      expect(appended.subarray(0, external.length)).toEqual(external)
      expect(appended.toString()).toContain(tddHeading)
      expect(appended.subarray(external.length).toString()).toBe(
        `\r\n${section.replaceAll("\n", "\r\n")}`,
      )
      await page.keyboard.press("Escape")
      await expect(settings).toHaveCount(0)
    })
  }
}

test("R01-AC3·R12-AC9 자동 언어에서는 앱 표시 언어로 작성하고 전환 후 같은 구역을 반복하지 않는다", async ({
  launch,
  home,
  project: folder,
}, info) => {
  git(home, folder, "init", "-q", "--initial-branch=main")
  const first = await launch("ko-KR")
  const initial = await trust(first, folder)
  await initial.keyboard.press("Control+Comma")
  await expect(initial.getByRole("combobox", { name: "언어" })).toHaveValue("auto")
  await button(initial, "프로젝트 규칙").click()
  await button(initial, "문서 확인").click()
  await initial.getByRole("checkbox", { name: "TDD" }).check()
  await button(initial, "변경 내용 비교").click()
  await expect(initial.getByRole("region", { name: "변경 내용" })).toContainText("테스트 우선 개발")
  await initial.keyboard.press("Escape")

  const app = await launch("fr")
  const page = await app.firstWindow()
  await expect(page.getByRole("navigation")).toBeVisible()
  const system = await app.evaluate(({ app }) => app.getLocale())
  const visible = await page.evaluate(() => document.documentElement.lang)
  expect({ system, visible }).toEqual({
    system: expect.stringMatching(/^fr(-|$)/i),
    visible: "en",
  })
  await page.keyboard.press("Control+Comma")
  await expect(page.getByRole("combobox", { name: "Language" })).toHaveValue("auto")
  await button(page, "Project rules").click()
  await button(page, "Inspect files").click()
  await page.getByRole("checkbox", { name: "TDD" }).check()
  await button(page, "Compare changes").click()
  const proposal = page.getByRole("region", { name: "Changes", exact: true }).locator("pre")
  await expect(proposal).toContainText("Test-driven development")
  expect(await proposal.evaluate((el) => el.matches(":lang(en)"))).toBe(true)
  const body = await proposal.textContent()
  if (!body) throw Error("Missing proposal")
  await button(page, "Create AGENTS.md…").click()
  const consent = await prompt(app, "Create a new rules file?")
  expect(await field(consent, "New file contents").textContent()).toBe(consentBody(body))
  await consent.screenshot({ path: info.outputPath("language-auto-en.png") })
  await answer(consent, "Create")
  await expect(page.getByRole("dialog")).toContainText("File created.")
  const path = join(folder, "AGENTS.md")
  expect(await readFile(path, "utf8")).toBe(body)

  await button(page, "General").click()
  await page.getByRole("combobox", { name: "Language" }).selectOption("ko")
  await button(page, "프로젝트 규칙").click()
  await button(page, "문서 확인").click()
  await page.getByRole("checkbox", { name: "TDD" }).check()
  await button(page, "변경 내용 비교").click()
  const result = page.getByRole("region", { name: "변경 내용" })
  await expect(result).toContainText("변경 없음")
  await page.getByRole("checkbox", { name: "SDD" }).check()
  await button(page, "변경 내용 비교").click()
  await expect(result).toContainText("명세 우선 개발")
  await expect(result).not.toContainText(/테스트 우선 개발|Test-driven development/)
  await page.getByRole("dialog").screenshot({ path: info.outputPath("language-switch-ko.png") })
  expect(await readFile(path, "utf8")).toBe(body)
  await page.keyboard.press("Escape")
})
