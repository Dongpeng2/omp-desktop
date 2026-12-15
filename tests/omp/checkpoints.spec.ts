import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openDatabase } from "../../src/main/database"
import { gitCommand } from "../../src/main/git/command"
import { inspectRoot } from "../../src/main/paths"
import { Objects } from "../../src/main/protection/objects"
import { checkpoint, finishCheckpoint } from "../../src/main/protection/snapshot"
import { publish } from "../../src/main/protection/writer"
import { answer, prompt } from "../e2e/consent"
import { button, connect } from "./actions"
import { expect, test } from "./environment"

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
async function stagedEdit(home: string, work: string, path: string, body: string) {
  const db = openDatabase(home)
  try {
    const row = db
      .prepare(
        "SELECT a.selectedProjectId AS projectId,a.selectedSessionId AS sessionId,s.workspaceId FROM appState a JOIN sessions s ON a.selectedSessionId=s.id",
      )
      .get()
    if (
      typeof row?.projectId !== "string" ||
      typeof row.workspaceId !== "string" ||
      typeof row.sessionId !== "string"
    )
      throw Error("selection")
    const { projectId, sessionId, workspaceId } = row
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
    await publish(ctx, [
      {
        actor,
        relativePath: path,
        before: await objects.capture(root, path),
        after: Buffer.from(body),
        parentIdentity: root.identity,
        index: point.manifest.index,
      },
    ])
    await finishCheckpoint(ctx, point.id, false)
    db.prepare("UPDATE runs SET state='completed',endedAt=? WHERE id=?").run(Date.now(), runId)
  } finally {
    db.close()
  }
}

test("R10-AC2·3·4 Git Local의 한 블록만 복원하고 부분 스테이징과 다른 편집을 유지한 채 복원을 취소한다", async ({
  launch,
  home,
  ompEnv,
}, info) => {
  test.setTimeout(125000)
  const work = await mkdtemp(join(await realpath(tmpdir()), "desk-index-"))
  const app = await launch("ko", ompEnv)
  try {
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
    const page = await connect(app, work)
    await button(page, "Local 세션 시작").click()
    await expect(page.getByRole("main")).toContainText("vllm/alpha")
    const index = join(work, ".git", "index")
    const original = await readFile(index)
    await stagedEdit(home, work, path, after)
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
    await expect(panel.getByRole("status")).toHaveText([/^적용\s*notes\.txt$/], { timeout: 16000 })
    expect(await readFile(file, "utf8")).toBe(after)
    expect(await readFile(index)).toEqual(original)
  } finally {
    await app.close()
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
})
