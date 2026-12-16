import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type ElectronApplication, _electron as electron, type Page } from "playwright"

import { openDatabase } from "../../src/main/database"
import { gitCommand } from "../../src/main/git/command"
import { inspectRoot } from "../../src/main/paths"
import { Objects } from "../../src/main/protection/objects"
import { checkpoint, finishCheckpoint } from "../../src/main/protection/snapshot"
import { publish } from "../../src/main/protection/writer"
import type { Scope } from "../../src/shared/session"
import { answer, field, prompt } from "../e2e/consent"
import { desktopOptions } from "../e2e/desktop"
import { button, chooseFolder, connect } from "./actions"
import { expect, expectedRuntime, expectedVersion, test } from "./environment"

for (const denied of [false, true]) {
  test(
    denied
      ? "R10-AC1 앱 데이터 안에 있는 작업 위치는 보호 경계 중첩으로 거부한다"
      : "R10-AC1·2 연결한 실제 세션의 변경 패널을 키보드로 다시 확인한다",
    async ({ launch, workspace, ompEnv }, info) => {
      test.setTimeout(125000)
      const safe = denied
        ? undefined
        : await mkdtemp(join(await realpath(tmpdir()), "omp-restore-work-"))
      try {
        const app = await launch("ko", ompEnv)
        const page = await connect(app, safe ?? workspace)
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
      } finally {
        if (safe) await rm(safe, { recursive: true, force: true, maxRetries: 5 })
      }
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
    async function inWindow<T>(use: (app: ElectronApplication, page: Page) => Promise<T>) {
      assertActive()

      const app = await electron.launch(launchOptions)
      const child = app.process()
      let result: { value: T } | { failure: unknown }
      let pid: number | undefined
      try {
        pid = await app.evaluate(() => process.pid)
        const page = await app.firstWindow()
        await page.waitForLoadState("domcontentloaded")
        await page.emulateMedia({ colorScheme: null })
        assertActive()

        result = { value: await use(app, page) }
      } catch (failure) {
        result = { failure }
      }
      try {
        if ("failure" in result) {
          // 확인창을 승인하지 않는다. 닫힘은 제품에서 취소로 처리한다.
          await app.evaluate(async ({ BrowserWindow }) => {
            await Promise.all(
              BrowserWindow.getAllWindows()
                .filter((w) => w.isModal() && w.getParentWindow())
                .map(
                  (w) =>
                    new Promise<void>((resolve) => {
                      w.once("closed", () => resolve())
                      w.close()
                    }),
                ),
            )
          })
        }
        await app.close()
        if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
        expect([child.exitCode, child.signalCode]).toEqual([0, null])
        const system = launchOptions.env.SystemRoot
        execFileSync(
          join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; if ([Diagnostics.Process]::GetProcesses().Id -contains [int]$env:OMPD_PID) { exit 1 }; foreach ($p in [Diagnostics.Process]::GetProcessesByName('omp')) { if (!$p.HasExited -and (!$p.Path -or $p.Path -eq $env:OMP_TEST_EXE)) { exit 2 } }",
          ],
          {
            windowsHide: true,
            stdio: "ignore",
            env: { SystemRoot: system, OMP_TEST_EXE: exe, OMPD_PID: String(pid) },
          },
        )
      } catch (closeError) {
        if ("failure" in result)
          throw new AggregateError(
            [result.failure, closeError],
            "시험과 종료 확인이 모두 실패했습니다.",
          )
        throw closeError
      }
      if ("failure" in result) throw result.failure
      return result.value
    }
    const { executable, args, options } = gitCommand(work)
    const git = (...command: string[]) => execFileSync(executable, [...args, ...command], options)
    git("init", "-q")
    const path = "notes.txt"
    const file = join(work, path)
    await writeFile(file, "head\n")
    git("add", "--", path)
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "-m",
      "base",
    )
    await writeFile(file, "stage\n")
    git("add", "--", path)
    const before = "stage\nfirst\nsecond\nthird\nfourth\nlast\n"
    const after = "stage\nONE\nsecond\nthird\nfourth\nTWO\n"
    await writeFile(file, before)
    const index = join(work, ".git", "index")
    const { scope, original } = await inWindow(async (app, page) => {
      await chooseFolder(app, work)
      await button(page, "OMP 준비").click()
      await button(page, "연결 확인").click()
      const target = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
      expect((await field(target, "대상 경로").textContent()) === exe).toBe(true)
      await expect(field(target, "대상 버전")).toHaveText(expectedVersion)
      await expect(field(target, "출처")).toHaveText("서명된 로컬 실행 파일")
      await answer(target, "연결")
      await expect(page.getByRole("dialog")).toContainText("RPC-UI v2")
      await page.keyboard.press("Escape")
      await button(page, "폴더 열기").click()
      const trust = await prompt(app, "이 폴더를 신뢰할까요?")
      expect((await field(trust, "프로젝트 경로").textContent()) === work).toBe(true)
      await answer(trust, "폴더 신뢰")
      await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
      await button(page, "Local 세션 시작").click()
      return { scope: await selected(page, work), original: await readFile(index) }
    })
    expect(await readFile(index)).toEqual(original)
    await stagedEdit(home, work, path, after, scope, assertActive)
    expect(await readFile(index)).toEqual(original)
    await inWindow(async (app, page) => {
      await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
      await page
        .getByRole("navigation")
        .getByRole("button", { name: "새 세션", exact: true })
        .click()
      expect(await selected(page, work)).toEqual(scope)
      const tools = button(page, "오른쪽 패널")
      if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
      await page.getByRole("tab", { name: "변경 사항" }).click()
      const panel = page.getByRole("tabpanel", { name: "변경 사항" })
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
