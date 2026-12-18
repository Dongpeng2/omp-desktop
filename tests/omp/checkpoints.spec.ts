import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Page } from "playwright"

import { openDatabase } from "../../src/main/database"
import { gitCommand } from "../../src/main/git/command"
import { inspectRoot } from "../../src/main/paths"
import { Objects } from "../../src/main/protection/objects"
import { checkpoint, finishCheckpoint } from "../../src/main/protection/snapshot"
import { publish } from "../../src/main/protection/writer"
import type { Scope } from "../../src/shared/session"
import { answer, field, prompt } from "../e2e/consent"
import { desktopOptions } from "../e2e/desktop"
import { button, chooseFolder, connect, create, expectConnected } from "./actions"
import { test as chatTest } from "./chat-fixture"
import { expect, expectedRuntime, expectedVersion, inReleasedWindow, test } from "./environment"

for (const denied of [false, true]) {
  test(
    denied
      ? "R10-AC1 앱 데이터 안에 있는 작업 위치는 보호 경계 중첩으로 거부한다"
      : "R10-AC1·2 연결한 실제 세션의 변경 패널을 키보드로 다시 확인한다",
    async ({ launch, workspace, project, ompEnv }, info) => {
      test.setTimeout(125000)
      const app = await launch("ko", ompEnv)
      const page = await connect(app, denied ? workspace : project)
      await button(page, "Local 세션 시작").click()
      await expect(page.getByRole("main")).toContainText("vllm/alpha")
      const tools = button(page, "오른쪽 패널")
      if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
      await page.getByRole("tab", { name: "변경 사항" }).click()
      const panel = page.getByRole("tabpanel", { name: "변경 사항" })
      await page.screenshot({ path: info.outputPath("checkpoints-opening.png") })
      if (denied) {
        await expect(panel.getByRole("alert")).toContainText("작업 폴더 접근 권한")
        await expect(panel.getByRole("button", { name: "복원", exact: true })).toHaveCount(0)
        await page.screenshot({ path: info.outputPath("checkpoints-overlap.png") })
        return
      }
      await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
      await expect(panel.getByRole("button", { name: "새로 고침" })).toBeEnabled()
      await panel.getByRole("button", { name: "새로 고침" }).press("Enter")
      await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
      await page.screenshot({ path: info.outputPath("checkpoints-empty.png") })
      const mode = panel.getByRole("combobox", { name: "기록 범위" })
      await mode.selectOption("workspace")
      await expect(panel).toContainText("확인할 작업이 없습니다.")
      await page.screenshot({ path: info.outputPath("checkpoints-workspace.png") })
      await mode.selectOption("session")
      await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
      await app.close()
    },
  )
}

// 실제 앱의 선택과 같은 DB·보호 계층을 사용한다. 작성자는 시험 입력이며 OMP 도구 인수가 아니다.
async function stagedEdit(
  home: string,
  work: string,
  path: string,
  body: string,
  selected: Scope,
  assertActive: () => void,
) {
  assertActive()
  const db = openDatabase(home)
  try {
    const row = db
      .prepare(
        "SELECT a.selectedProjectId AS projectId,a.selectedSessionId AS sessionId,s.workspaceId FROM appState a JOIN sessions s ON a.selectedSessionId=s.id",
      )
      .get()
    if (
      !row ||
      row.projectId !== selected.projectId ||
      row.sessionId !== selected.sessionId ||
      row.workspaceId !== selected.workspaceId
    )
      throw Error("selection")
    const { projectId, sessionId, workspaceId } = selected
    const root = inspectRoot(work)
    const helperPath = resolve("out/main/protection/mutation.exe")
    const helper = { path: helperPath, sha256: hash("sha256", await readFile(helperPath)) }
    const objects = new Objects(home, helper)
    const ctx = {
      projectId,
      sessionId,
      workspaceId,
      generation: randomUUID(),
      root,
      repository: root,
      objects,
      db,
      helper,
      assertAccess() {
        if (
          !db
            .prepare("SELECT 1 FROM appState WHERE selectedProjectId=? AND selectedSessionId=?")
            .get(projectId, sessionId)
        )
          throw Error("session changed")
      },
    }
    const runId = randomUUID()
    assertActive()

    db.prepare("INSERT INTO runs(id,sessionId,state,startedAt) VALUES(?,?,'running',?)").run(
      runId,
      row.sessionId,
      Date.now(),
    )
    const point = await checkpoint(ctx, runId)
    const actor = {
      kind: "ai-write" as const,
      checkpointId: point.id,
      runId,
      toolCallId: randomUUID(),
      callId: randomUUID(),
      argsHash: hash("sha256", body),
    }
    const before = await objects.capture(root, path)
    assertActive()
    await publish(ctx, [
      {
        actor,
        relativePath: path,
        before,
        after: Buffer.from(body),
        parentIdentity: root.identity,
        index: point.manifest.index,
      },
    ])
    await finishCheckpoint(ctx, point.id, false)
    assertActive()

    db.prepare("UPDATE runs SET state='completed',endedAt=? WHERE id=?").run(Date.now(), runId)
  } finally {
    db.close()
  }
}

// 실패했거나 종료·점유를 확인하지 못했다면 준비 자료를 지우지 않는다.
const sameSessionTimeout = 125000
const restored = test.extend<{ assertActive: () => void }>({
  screenshot: "off",
  assertActive: async ({ browserName: _browserName }, use, info) => {
    const started = performance.now()
    // Playwright가 시간 초과를 보고해도 진행 중이던 비동기 콜백이 돌아올 수 있다.
    await use(() => {
      if (info.status !== "passed" || performance.now() - started >= sameSessionTimeout)
        throw Error("복원 시험이 끝났습니다.")
    })
  },
  home: async ({ browserName, assertActive }, use, info) => {
    const home = await mkdtemp(join(await realpath(tmpdir()), `restore-${browserName}-`))
    await use(home)
    if (info.status === "passed") {
      assertActive()
      await rm(home, { recursive: true, maxRetries: 5 })
    }
  },
})

async function selected(page: Page, work: string) {
  await expect(
    page.getByRole("contentinfo").getByRole("button", { name: expectedRuntime }),
  ).toHaveAttribute("title", "OMP 준비 · RPC-UI v2")
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await expect(
    page.getByRole("navigation").getByRole("button", { name: "새 세션", exact: true }),
  ).toHaveAttribute("aria-current", "true")
  return page.evaluate(async (work): Promise<Scope> => {
    const projects = await window.desktop.project.list()
    const sessions = await window.desktop.session.list({ folder: "active", query: "" })
    if (!projects.ok || !sessions.ok) throw Error("connection")
    const project = projects.data.projects.find(
      (p) => p.projectId === projects.data.selectedProjectId,
    )
    const item = sessions.data.find((s) => s.sessionId === projects.data.selectedSessionId)
    if (
      !project?.trusted ||
      project.displayPath !== work ||
      !item ||
      item.kind !== "local" ||
      item.projectId !== project.projectId ||
      item.workspaceId !== project.workspaceId
    )
      throw Error("session")
    return { projectId: item.projectId, workspaceId: item.workspaceId, sessionId: item.sessionId }
  }, work)
}

async function stagedNotes(work: string) {
  const { executable, args, options } = gitCommand(work)
  const git = (...command: string[]) => execFileSync(executable, [...args, ...command], options)
  git("init", "-q")
  const path = "notes.txt"
  const file = join(work, path)
  await writeFile(file, "head\n")
  git("add", "--", path)
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "base")
  await writeFile(file, "stage\n")
  git("add", "--", path)
  const before = "stage\nfirst\nsecond\nthird\nfourth\nlast\n"
  const after = "stage\nONE\nsecond\nthird\nfourth\nTWO\n"
  await writeFile(file, before)
  return { path, file, before, after, index: join(work, ".git", "index") }
}

async function sessionCheckpoints(page: Page) {
  const tools = button(page, "오른쪽 패널")
  if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
  await page.getByRole("tab", { name: "변경 사항" }).click()
  const panel = page.getByRole("tabpanel", { name: "변경 사항" })
  await expect(panel.getByRole("combobox", { name: "기록 범위" })).toHaveValue("session")
  return panel
}

chatTest(
  "R10-AC2·3 AT10 실제 OMP 변경 복원 승인 중 외부 편집이 겹치면 재비교한 블록만 복원한다",
  async ({ launch, project, ompEnv, chat }, info) => {
    const { path, file, before, after, index } = await stagedNotes(project)
    const original = await readFile(index)
    const app = await launch("ko", ompEnv)
    const page = await connect(app, project)
    await button(page, "Local 세션 시작").click()
    const mode = page.getByRole("combobox", { name: "도구 모드" })
    await mode.selectOption("implement")
    const enable = await prompt(app, "이 세션에서 구현 도구를 켤까요?")
    expect((await field(enable, "작업 위치").textContent()) === project).toBe(true)
    await answer(enable, "구현 도구 켜기")
    await expect(mode).toHaveValue("implement")
    const panel = await sessionCheckpoints(page)
    await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
    await page
      .getByRole("textbox", { name: "메시지", exact: true })
      .fill("notes.txt의 두 줄을 바꿔 줘")
    await button(page, "전송").click()
    await expect.poll(() => chat.calls.length).toBe(1)
    chat.tool(0, "desk_change", { path, text: after, before: hash("sha256", before) })
    const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
    await expect(permission).toContainText(path)
    await permission.getByRole("button", { name: "Approve", exact: true }).click()
    await button(page, "파일 덮어쓰기").click()
    const disk = await prompt(app, "이 파일 변경을 적용할까요?")
    await expect(field(disk, "파일")).toHaveText(path)
    await expect(field(disk, "변경 전 · SHA-256")).toHaveText(hash("sha256", before))
    await expect(field(disk, "변경 후 · SHA-256")).toHaveText(hash("sha256", after))
    await answer(disk, "덮어쓰기")
    await expect.poll(() => chat.calls.length).toBe(2)
    chat.finish(1, "두 줄을 수정했습니다.")
    await expect(
      page.getByRole("main").getByRole("status").filter({ hasText: "완료" }),
    ).toBeVisible()
    expect(await readFile(file, "utf8")).toBe(after)
    expect(await readFile(index)).toEqual(original)

    const point = panel.getByRole("button", { name: /체크포인트.*파일 1개/ })
    await panel.screenshot({ path: info.outputPath("checkpoint-at-completion.png") })
    await expect(point).toBeEnabled()
    await panel.screenshot({ path: info.outputPath("checkpoint-list.png") })
    await point.click()
    const first = panel.getByRole("checkbox", { name: "블록 1: notes.txt" })
    const second = panel.getByRole("checkbox", { name: "블록 2: notes.txt" })
    const review = panel.getByRole("button", { name: "복원 검토" })
    await first.check()
    await second.check()
    await review.click()
    const title = "선택한 변경을 되돌릴까요?"
    const permit = await prompt(app, title)
    await expect(field(permit, "변경 후 시작 행: 2, 6")).toHaveText(path)
    const external = "stage\n외부 수정\nsecond\nthird\n외부 메모\nTWO\n"
    await answer(permit, "선택 복원", true, () => writeFile(file, external))
    await expect(panel.getByRole("alert")).toContainText(/충돌.*다시 비교/)
    await expect(review).toBeDisabled()
    expect(await readFile(file, "utf8")).toBe(external)
    expect(await readFile(index)).toEqual(original)
    await panel.screenshot({ path: info.outputPath("checkpoint-conflict.png") })
    await expect(panel.getByText("비교 시점", { exact: true })).toBeVisible()
    await expect(panel.getByText("현재", { exact: true })).toHaveCount(0)
    await page.keyboard.press("Control+Comma")
    await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
    await page.getByRole("combobox", { name: "언어" }).selectOption("en")
    await page.keyboard.press("Escape")
    const main = await app.browserWindow(page)
    const bounds = await main.evaluate((window) => window.getBounds())
    await main.evaluate((window) => window.setContentSize(640, 440))
    const translated = page.getByRole("tabpanel").getByText("At comparison", { exact: true })
    for (const colors of ["none", "active"] as const) {
      await page.emulateMedia({ forcedColors: colors })
      await translated.scrollIntoViewIfNeeded()
      await expect(translated).toBeInViewport({ ratio: 1 })
      const name = colors === "active" ? "checkpoint-contrast.png" : "checkpoint-dark.png"
      await page.getByRole("tabpanel").screenshot({ path: info.outputPath(name) })
    }
    await page.emulateMedia({ forcedColors: null })
    const compare = page.getByRole("button", { name: "Compare again" })
    await compare.focus()
    await expect(compare).toBeFocused()
    await page.getByRole("tabpanel").screenshot({ path: info.outputPath("checkpoint-focus.png") })
    await main.evaluate((window, bounds) => window.setBounds(bounds), bounds)
    await main.dispose()
    await page.keyboard.press("Control+Comma")
    await page.getByRole("combobox", { name: "Language" }).selectOption("ko")
    await page.keyboard.press("Escape")

    await panel.getByRole("button", { name: "다시 비교" }).press("Enter")
    await expect(panel.getByText("현재", { exact: true })).toBeVisible()
    await expect(panel).toContainText("전체 복원 불가")
    await expect(panel).toContainText("비교만 가능")
    await expect(first).toHaveCount(0)
    await expect(second).not.toBeChecked()
    await expect(review).toBeDisabled()
    await panel.getByTitle("내용 및 해시 보기").click()
    await expect(panel.locator("details pre")).toHaveText([before, after, external])
    await second.check()
    await panel.screenshot({ path: info.outputPath("checkpoint-recompared.png") })
    await review.click()
    const fresh = await prompt(app, title)
    await expect(field(fresh, "변경 후 시작 행: 6")).toHaveText(path)
    await answer(fresh, "선택 복원")
    await expect(panel.getByRole("status")).toHaveText([/^적용\s*notes\.txt$/], { timeout: 16000 })
    expect(await readFile(file, "utf8")).toBe("stage\n외부 수정\nsecond\nthird\n외부 메모\nlast\n")
    expect(await readFile(index)).toEqual(original)
  },
)

chatTest(
  "R10-AC2·3 같은 파일을 두 대화에서 수정하면 타 세션이 고치지 않은 블록만 복원한다",
  async ({ launch, project, ompEnv, chat }, info) => {
    const { path, file, before, after, index } = await stagedNotes(project)
    const original = await readFile(index)
    const app = await launch("ko", ompEnv)
    const page = await connect(app, project)
    await expect(button(page, expectedRuntime)).toBeVisible()
    const input = page.getByRole("textbox", { name: "메시지", exact: true })
    const mode = page.getByRole("combobox", { name: "도구 모드" })
    async function change(name: string, prior: string, text: string) {
      const n = chat.calls.length
      await create(page, name)
      await mode.selectOption("implement")
      await answer(await prompt(app, "이 세션에서 구현 도구를 켤까요?"), "구현 도구 켜기")
      await expect(mode).toHaveValue("implement")
      await expect(input).toHaveValue("")
      await input.fill(`${name}의 두 줄을 변경해 줘`)
      await button(page, "전송").click()
      await expect.poll(() => chat.calls.length).toBe(n + 1)
      chat.tool(n, "desk_change", { path, text, before: hash("sha256", prior) })
      const permission = page.getByRole("dialog", { name: "OMP 도구 실행 승인" })
      await expect(permission).toContainText(path)
      await button(page, "Approve").click()
      await button(page, "파일 덮어쓰기").click()
      const disk = await prompt(app, "이 파일 변경을 적용할까요?")
      await expect(field(disk, "파일")).toHaveText(path)
      await expect(field(disk, "변경 전 · SHA-256")).toHaveText(hash("sha256", prior))
      await expect(field(disk, "변경 후 · SHA-256")).toHaveText(hash("sha256", text))
      await answer(disk, "덮어쓰기")
      await expect.poll(() => chat.calls.length).toBe(n + 2)
      chat.finish(n + 1, `${name} 수정 완료`)
      await expect(button(page, name)).toHaveAccessibleDescription(/^완료 · Local/)
      expect(await readFile(file, "utf8")).toBe(text)
      expect(await readFile(index)).toEqual(original)
      await input.fill(`${name} 초안`)
    }
    await change("원고", before, after)
    await button(page, "새 작업").click()
    const edited = "stage\n다른 대화\nsecond\n추가 수정\nfourth\nTWO\n"
    await change("교정", after, edited)
    await button(page, "원고").click()
    await expect(input).toHaveValue("원고 초안")
    const panel = await sessionCheckpoints(page)
    await panel.getByRole("button", { name: /체크포인트.*파일 1개/ }).click()
    await expect(panel).toContainText("전체 복원 불가")
    await expect(panel).toContainText("비교만 가능")
    const only = panel.getByRole("checkbox")
    await expect(only).toHaveCount(1)
    await expect(only).toHaveAccessibleName("블록 2: notes.txt")
    await only.check()
    await panel.screenshot({ path: info.outputPath("other-session.png") })
    await button(page, "복원 검토").click()
    const approval = await prompt(app, "선택한 변경을 되돌릴까요?")
    await expect(field(approval, "변경 후 시작 행: 6")).toHaveText(path)
    await answer(approval, "선택 복원")
    await expect(panel.getByRole("status")).toHaveText([/^적용\s*notes\.txt$/], { timeout: 16000 })
    expect(await readFile(file, "utf8")).toBe("stage\n다른 대화\nsecond\n추가 수정\nfourth\nlast\n")
    expect(await readFile(index)).toEqual(original)
    await expect(input).toHaveValue("원고 초안")
    await button(page, "교정").click()
    await expect(input).toHaveValue("교정 초안")
    expect(chat.calls).toHaveLength(4)
  },
)

restored(
  "R10-AC2·3·4 Git Local의 한 블록만 복원하고 부분 스테이징과 다른 편집을 유지한 채 복원을 취소한다",
  async ({ home, ompEnv, assertActive }, info) => {
    restored.setTimeout(sameSessionTimeout)
    const work = await mkdtemp(join(await realpath(tmpdir()), "desk-index-"))
    const exe = process.env.OMP_TEST_EXE
    if (!exe || join(ompEnv.PATH?.split(";")[0] ?? "", "omp.exe") !== exe)
      throw Error("전용 설치본이 필요합니다.")
    const natives = join(home, "natives")
    await mkdir(natives)
    const launchOptions = desktopOptions(home, "ko", { ...ompEnv, PI_NATIVES_DIR: natives })
    const { path, file, after, index } = await stagedNotes(work)
    const { scope, original } = await inReleasedWindow(
      launchOptions,
      exe,
      assertActive,
      async (app, page) => {
        await chooseFolder(app, work)
        await button(page, "OMP 준비").click()
        await button(page, "연결 확인").click()
        const target = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
        expect((await field(target, "대상 경로").textContent()) === exe).toBe(true)
        await expect(field(target, "대상 버전")).toHaveText(expectedVersion)
        await expect(field(target, "출처")).toHaveText("서명된 로컬 실행 파일")
        await answer(target, "연결")
        await expectConnected(page.getByRole("dialog"))
        await page.keyboard.press("Escape")
        await button(page, "폴더 열기").click()
        const trust = await prompt(app, "이 폴더를 신뢰할까요?")
        expect((await field(trust, "프로젝트 경로").textContent()) === work).toBe(true)
        await answer(trust, "폴더 신뢰")
        await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue(
          "always-ask",
        )
        await button(page, "Local 세션 시작").click()
        return { scope: await selected(page, work), original: await readFile(index) }
      },
    )
    expect(await readFile(index)).toEqual(original)
    await stagedEdit(home, work, path, after, scope, assertActive)
    expect(await readFile(index)).toEqual(original)
    await inReleasedWindow(launchOptions, exe, assertActive, async (app, page) => {
      await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
      await page
        .getByRole("navigation")
        .getByRole("button", { name: "새 세션", exact: true })
        .click()
      expect(await selected(page, work)).toEqual(scope)
      const panel = await sessionCheckpoints(page)
      const refresh = panel.getByRole("button", { name: "새로 고침" })
      await refresh.click()
      await expect(refresh).toBeEnabled()
      const files = page.getByRole("tab", { name: "파일", exact: true })
      await files.click()
      await button(page, path).click()
      const editor = page.getByRole("dialog", { name: "파일 편집기" })
      const content = editor.getByRole("textbox", { name: "파일 내용" })
      const close = editor.getByRole("button", { name: "닫기", exact: true })
      await expect(content).toHaveValue(after)
      const draft = "보관한 편집본"
      await content.fill(draft)
      await close.click()
      const recover = button(page, "편집본 복구: " + path)
      await expect(recover).toBeVisible()
      await sessionCheckpoints(page)
      await panel.getByRole("button", { name: /체크포인트.*파일 1개/ }).click()
      const current = panel.getByRole("article").filter({ hasText: path })
      await expect(current).toBeVisible()
      await page.screenshot({ path: info.outputPath("editing-light.png") })
      await page.keyboard.press("Control+Comma")
      await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
      await page.getByRole("combobox", { name: "언어" }).selectOption("en")
      await page.keyboard.press("Escape")
      const main = await app.browserWindow(page)
      const bounds = await main.evaluate((window) => window.getBounds())
      await main.evaluate((window) => window.setContentSize(640, 440))
      const article = page.getByRole("article").filter({ hasText: path })
      const warning = article.getByText("Check the Files tab, then compare again.", {
        exact: false,
      })
      await warning.scrollIntoViewIfNeeded()
      await expect(warning).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath("editing-dark.png") })
      await page.emulateMedia({ forcedColors: "active" })
      await page.screenshot({ path: info.outputPath("editing-contrast.png") })
      await page.emulateMedia({ forcedColors: null })
      await expect(article.getByRole("checkbox")).toHaveCount(0)
      await expect(article).not.toContainText(draft)
      await main.evaluate((window, bounds) => window.setBounds(bounds), bounds)
      await main.dispose()
      await page.keyboard.press("Control+Comma")
      await page.getByRole("combobox", { name: "Language" }).selectOption("ko")
      await page.keyboard.press("Escape")
      await expect(current).toContainText("파일 탭에서 확인한 뒤 다시 비교하세요.")
      await expect(panel.getByRole("button", { name: "복원 검토" })).toBeDisabled()
      await files.click()
      await recover.click()
      await answer(await prompt(app, "미저장 편집을 복구할까요?"), "복구")
      await expect(content).toHaveValue(draft)
      await editor.getByRole("button", { name: "변경 사항 폐기" }).click()
      await answer(await prompt(app, "미저장 편집을 폐기할까요?"), "폐기")
      await expect(recover).toHaveCount(0)
      expect(await readFile(file, "utf8")).toBe(after)
      expect(await readFile(index)).toEqual(original)
      await sessionCheckpoints(page)
      await panel.screenshot({ path: info.outputPath("checkpoint-list.png") })
      await panel.getByRole("button", { name: /체크포인트.*파일 1개/ }).click()
      const block = panel.getByRole("checkbox", { name: "블록 1: notes.txt" })
      await expect(block).toBeEnabled({ timeout: 16000 })
      await block.check()
      await page.screenshot({ path: info.outputPath("checkpoint-block.png") })
      const review = panel.getByRole("button", { name: "복원 검토" })
      await review.click()
      const permit = await prompt(app, "선택한 변경을 되돌릴까요?")
      await expect(permit.locator("main")).toContainText(path)
      await permit.screenshot({ path: info.outputPath("checkpoint-permit.png") })
      await answer(permit, "선택 복원", false)
      await expect(panel.getByRole("status")).toContainText("취소했습니다.")
      expect(await readFile(file, "utf8")).toBe(after)
      expect(await readFile(index)).toEqual(original)
      await panel.getByRole("button", { name: "다시 비교" }).click()
      await block.check()
      await review.click()
      await answer(await prompt(app, "선택한 변경을 되돌릴까요?"), "선택 복원")
      const undo = panel.getByRole("button", { name: /복원 취소.*파일 1개/ })
      await expect(undo).toBeEnabled({ timeout: 16000 })
      expect(await readFile(file, "utf8")).toBe(after.replace("ONE", "first"))
      expect(await readFile(index)).toEqual(original)
      await page.screenshot({ path: info.outputPath("checkpoint-applied.png") })
      await undo.click()
      await panel.getByRole("checkbox", { name: "파일 전체: notes.txt" }).check()
      await panel.getByRole("button", { name: "복원 취소 검토" }).click()
      await answer(await prompt(app, "이 복원을 취소할까요?"), "복원 취소")
      await expect(panel.getByRole("status")).toHaveText([/^적용\s*notes\.txt$/], {
        timeout: 16000,
      })
      expect(await readFile(file, "utf8")).toBe(after)
      expect(await readFile(index)).toEqual(original)
    })
    assertActive()

    await rm(work, { recursive: true, maxRetries: 5 })
  },
)
