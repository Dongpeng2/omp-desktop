import { hash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { openDatabase } from "../../src/main/database"
import { inspectRoot } from "../../src/main/paths"
import { Objects } from "../../src/main/protection/objects"
import { publish } from "../../src/main/protection/writer"
import { button, chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

// 파일 게시는 실제 도우미가 끝낸다. 마지막 완료 영수증만 SQLite에서 실패시킨다.
async function interrupt(home: string, work: string, relativePath: string) {
  const db = openDatabase(home)
  try {
    const row = db
      .prepare("SELECT id AS workspaceId,projectId FROM workspaces WHERE displayPath=?")
      .get(work)
    if (typeof row?.projectId !== "string" || typeof row.workspaceId !== "string")
      throw Error("project not found")
    const root = inspectRoot(work)
    const path = resolve("out/main/protection/mutation.exe")
    const helper = { path, sha256: hash("sha256", await readFile(path)) }
    const objects = new Objects(home, helper)
    db.exec(`CREATE TEMP TRIGGER lose_receipt BEFORE UPDATE OF state ON mutations
  WHEN new.state='completed' BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END`)
    await expect(
      publish(
        {
          projectId: row.projectId,
          workspaceId: row.workspaceId,
          sessionId: null,
          generation: randomUUID(),
          root,
          repository: undefined,
          objects,
          helper,
          db,
          assertAccess() {
            if (!db.isOpen) throw Error("closed")
          },
        },
        [
          {
            actor: { kind: "editor-save", draftId: randomUUID(), revision: 1 },
            relativePath,
            parentIdentity: inspectRoot(dirname(join(work, relativePath))).identity,
            before: await objects.capture(root, relativePath),
            after: Buffer.from("new"),
            index: { git: false },
          },
        ],
      ),
    ).rejects.toMatchObject({ code: "io" })
    expect(db.prepare("SELECT state,observedRef FROM mutations").get()).toEqual({
      state: "published",
      observedRef: null,
    })
  } finally {
    db.close()
  }
}

test("R08·R10·R14 대화가 없어도 중단한 편집을 확인하고 승인한 실제 상태만 유지한다", async ({
  home,
  launch,
}, info) => {
  test.setTimeout(60000)
  const work = await mkdtemp(join(await realpath(tmpdir()), "desk-files-"))
  try {
    const file = "folder/편집 결과.txt"
    await mkdir(join(work, "folder"))
    await writeFile(join(work, file), "old")
    const first = await launch()
    const original = await first.firstWindow()
    await chooseFolder(first, work)
    await button(original, "폴더 추가").click()
    await answer(await prompt(first, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
    await expect(button(original, "신뢰 철회")).toBeVisible()
    await first.close()
    await interrupt(home, work, file)
    expect(await readFile(join(work, file), "utf8")).toBe("new")
    const app = await launch()
    const page = await app.firstWindow()
    await expect(button(page, "신뢰 철회")).toBeVisible()
    const tools = button(page, "오른쪽 패널")
    if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
    await page.getByRole("tab", { name: "변경 사항" }).click()
    const panel = page.getByRole("tabpanel", { name: "변경 사항" })
    await page.screenshot({ path: info.outputPath("recovery-opening.png") })
    await expect(panel).toContainText(file)
    await expect(panel).toContainText("적용됨")
    await page.screenshot({ path: info.outputPath("recovery-file.png") })
    const inspect = panel.getByRole("button", { name: `현재 상태 검토: ${file}` })
    await rename(join(work, "folder"), join(work, "elsewhere"))
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = "dark"
    })
    const refresh = panel.getByRole("button", { name: "새로 고침" })
    await refresh.click()
    await page.screenshot({ path: info.outputPath("recovery-missing.png") })
    await expect(panel).toContainText("파일을 확인할 수 없습니다")
    await expect(panel).toContainText(file)
    await expect(inspect).toHaveCount(0)
    await page.screenshot({ path: info.outputPath("recovery-locked.png") })
    await rename(join(work, "elsewhere"), join(work, "folder"))
    await refresh.click()
    await expect(inspect).toBeEnabled()
    await inspect.press("Enter")
    const approval = await prompt(app, "현재 파일 상태를 유지할까요?")
    await expect(field(approval, "대상")).toHaveText(file)
    await expect(field(approval, "현재 SHA-256")).toHaveText(hash("sha256", "new"))
    await approval.screenshot({ path: info.outputPath("recovery-keep.png") })
    await answer(approval, "현재 상태 유지", false)
    await expect(inspect).toBeDisabled()
    await refresh.press("Enter")
    await expect(inspect).toBeEnabled()
    await inspect.click()
    await answer(await prompt(app, "현재 파일 상태를 유지할까요?"), "현재 상태 유지")
    await expect(panel).toContainText("현재 상태를 유지했습니다.")
    await expect(panel).toContainText("확인할 작업이 없습니다.")
    expect(await readFile(join(work, file), "utf8")).toBe("new")
    await page.screenshot({ path: info.outputPath("recovery-resolved.png") })
    await app.close()
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
})
