import { randomUUID } from "node:crypto"
import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ElectronApplication, Page } from "playwright"
import { editorProbe } from "../../src/main/files/external.fixture"
import { button, chooseFolder } from "../omp/actions"
import { answer, leaveDocument, prompt } from "./consent"
import { expect, test } from "./desktop"

async function files(project: string, app: ElectronApplication, ko: boolean) {
  const file = join(project, "notes", "문서.md")
  await mkdir(join(project, "notes"), { recursive: true })
  await writeFile(file, "\ufeff# 문서\r\n여기 한글\n")
  const page = await app.firstWindow()
  await chooseFolder(app, project)
  await page.getByRole("button", { name: ko ? "폴더 추가" : "Add folder", exact: true }).click()
  await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
  await expect(
    page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
  ).toBeVisible()
  const tab = page.getByRole("tab", { name: ko ? "파일" : "Files", exact: true })
  if (!(await tab.isVisible()))
    await page
      .getByRole("button", { name: ko ? "오른쪽 패널" : "Right panel", exact: true })
      .click()
  await tab.click()
  return { file, page }
}

for (const lang of ["ko", "en"] as const) {
  test(`R08-AC1 다른 작업 중 파일 열기를 거절하면 같은 문서를 다시 시도한다 · ${lang}`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
    await writeFile(join(project, "first.txt"), "Separate document")
    const app = await launch(lang, {}, ko ? 1 : 1.5)
    await app.evaluate(({ BrowserWindow, nativeTheme }, light) => {
      nativeTheme.themeSource = light ? "light" : "dark"
      BrowserWindow.getAllWindows()[0]?.setSize(light ? 1536 : 640, light ? 960 : 440)
    }, ko)
    const { file, page } = await files(project, app, ko)
    // 실제 첫 문서를 반납하기 전 다른 파일의 읽기는 busy로 거절된다.
    const first = await page.evaluate(async () => {
      const list = await window.desktop.project.list()
      const selected =
        list.ok && list.data.projects.find((p) => p.projectId === list.data.selectedProjectId)
      if (!selected || !selected.trusted) throw Error("Missing project")
      const { projectId, workspaceId } = selected
      const opened = await window.desktop.files.read({ projectId, workspaceId, path: "first.txt" })
      if (!opened.ok) throw Error("Cannot hold first document")
      const { handle, revision } = opened.data
      return { projectId, workspaceId, handle, revision }
    })
    await button(page, "notes").click()
    await button(page, "문서.md").click()
    const dialog = page.getByRole("dialog", { name: ko ? "파일 편집기" : "File editor" })
    const alert = dialog.getByRole("alert")
    await expect(alert).toBeVisible()
    await page.screenshot({ path: info.outputPath("busy.png") })
    if (!ko) {
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
      await expect(alert).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath("busy-contrast.png") })
    }
    const released = await page.evaluate((key) => window.desktop.files.close(key), first)
    expect(released.ok).toBe(true)
    await expect(alert).toContainText(
      ko
        ? "다른 작업이 끝난 뒤 다시 시도하세요."
        : "Try again when the current operation has finished.",
    )
    await dialog.getByRole("button", { name: ko ? "다시 시도" : "Retry" }).press("Enter")
    await expect(alert).toHaveCount(0)
    const content = dialog.getByRole("textbox", { name: ko ? "파일 내용" : "File contents" })
    await expect(content).toHaveValue("# 문서\n여기 한글\n")
    await expect(content).toBeFocused()
    await page.screenshot({ path: info.outputPath("retried.png") })
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    expect(await readFile(file, "utf8")).toBe("\ufeff# 문서\r\n여기 한글\n")
    expect(await readFile(join(project, "first.txt"), "utf8")).toBe("Separate document")
  })
}

test("R08-AC1 실제 파일 검색과 트리에서 같은 파일을 열고 저장한 UTF-8 BOM과 개행을 유지한다", async ({
  project,
  launch,
}, info) => {
  const app = await launch()
  const { file, page } = await files(project, app, true)
  await page.screenshot({ path: info.outputPath("tree.png") })
  const search = page.getByRole("searchbox", { name: "파일 이름과 내용 검색" })
  await search.fill("한글")
  await search.press("Enter")
  const row = page.getByRole("button", { name: /문서.md.*2:4/ })
  await expect(row).toBeVisible()
  await page.screenshot({ path: info.outputPath("results.png") })
  await row.click()
  const dialog = page.getByRole("dialog")
  const content = dialog.getByRole("textbox", { name: "파일 내용" })
  await expect(content).toHaveValue("# 문서\n여기 한글\n")
  expect(
    await content.evaluate((e: HTMLTextAreaElement) =>
      e.value.slice(e.selectionStart, e.selectionEnd),
    ),
  ).toBe("한글")
  await page.screenshot({ path: info.outputPath("match.png") })
  await content.fill("# 문서\n여기 새 글\n")
  await dialog.getByRole("button", { name: "저장", exact: true }).click()
  const check = await prompt(app, "편집한 파일을 저장할까요?")
  await check.screenshot({ path: info.outputPath("confirm.png") })
  await expect(check.getByRole("alertdialog")).toContainText("암호화되지 않은")
  const status = dialog.getByRole("status")
  await expect(status).toHaveText("저장 중…")
  expect(await readFile(file, "utf8")).toBe("\ufeff# 문서\r\n여기 한글\n")
  await answer(check, "저장")
  await expect(status).toHaveText(/^(저장 중…|저장했습니다\.)$/)
  await expect(status).toHaveText("저장했습니다.", { timeout: 20000 })
  expect(await readFile(file, "utf8")).toBe("\ufeff# 문서\r\n여기 새 글\n")
  await dialog.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(search).toHaveValue("한글")
  await search.clear()
  await expect(search).toHaveValue("")
  const folder = page.getByRole("button", { name: "notes", exact: true })
  await expect(folder).toBeVisible()
  await folder.click()
  await page.getByRole("button", { name: "문서.md", exact: true }).click()
  await expect(content).toHaveValue("# 문서\n여기 새 글\n")
  const origin = await content.evaluate(
    (e) => e.getBoundingClientRect().left + parseFloat(getComputedStyle(e).paddingLeft),
  )
  await dialog.getByRole("button", { name: "미리 보기", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "문서", exact: true })).toBeVisible()
  const title = dialog.getByRole("heading", { name: "문서", exact: true })
  await page.screenshot({ path: info.outputPath("preview.png") })
  expect(
    Math.abs((await title.evaluate((e) => e.getBoundingClientRect().left)) - origin),
  ).toBeLessThan(5)
  await dialog.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  // 편집기를 닫으면 파일 트리와 복구할 편집본을 다시 조회한다.
  await expect(folder).toBeVisible()
  await expect(page.getByText("편집본 확인 중…", { exact: true })).toHaveCount(0)
})

test("R08-AC1·3 외부 편집기는 사용자가 재확인한 실행본에 디스크 파일 한 경로만 전달한다", async ({
  launch,
  project,
  home,
}, info) => {
  const app = await launch()
  const { file, page } = await files(project, app, true)
  const { exe, report } = editorProbe(home)
  await page.getByRole("button", { name: "notes", exact: true }).click()
  await page.getByRole("button", { name: "문서.md", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "파일 편집기" })
  const action = dialog.getByRole("button", { name: "외부 편집기로 열기" })
  await chooseFolder(app, exe)
  await action.click()
  const blocked = await prompt(app, "외부 편집기로 열까요?")
  await expect(blocked.getByRole("alertdialog")).toContainText(exe)
  await expect(blocked.getByRole("alertdialog")).toContainText(file)
  await answer(blocked, "외부에서 열기", false)
  await expect(action).toBeEnabled()
  await expect(readFile(report)).rejects.toMatchObject({ code: "ENOENT" })
  await action.click()
  const choice = await prompt(app, "외부 편집기로 열까요?")
  await choice.screenshot({ path: info.outputPath("external-confirm.png") })
  await answer(choice, "외부에서 열기")
  const system = join(await realpath("\\\\?\\GLOBALROOT\\SystemRoot"), "System32")
  await expect
    .poll(async () => {
      try {
        return (await readFile(report, "utf16le")).split("\0").slice(0, 3)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
        return []
      }
    })
    .toEqual([exe, file, system])
  await expect(dialog.getByRole("textbox", { name: "파일 내용" })).toHaveValue(
    "# 문서\n여기 한글\n",
  )
  await dialog.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(dialog).toHaveCount(0)
})
test("R08-AC3 최초 사용 때 편집본을 보관한 직후 강제 종료해도 마지막 글 전체를 되찾는다", async ({
  launch,
  project,
}) => {
  let app = await launch("en")
  const pid = await app.evaluate(() => process.pid)
  const { page, file } = await files(project, app, false)
  const original = await readFile(file)
  await page.getByRole("button", { name: "notes", exact: true }).click()
  await page.getByRole("button", { name: "문서.md", exact: true }).click()
  const editor = page.getByRole("dialog")
  const content = editor.getByRole("textbox", { name: "File contents" })
  const last = "first use\n보관 직후 강제 종료\n\u{10437}\n"
  await content.fill(last)
  await editor.getByRole("button", { name: "Close", exact: true }).click()
  await expect(editor).toHaveCount(0)
  const closed = app.waitForEvent("close")
  process.kill(pid, "SIGKILL")
  await closed
  expect(await readFile(file)).toEqual(original)
  app = await launch("en")
  const restarted = await app.firstWindow()
  const tab = restarted.getByRole("tab", { name: "Files", exact: true })
  if (!(await tab.isVisible()))
    await restarted.getByRole("button", { name: "Right panel", exact: true }).click()
  await tab.click()
  await restarted.getByRole("button", { name: /notes\/문서.md/ }).click()
  await answer(await prompt(app, "Recover unsaved changes?"), "Recover")
  const restored = restarted.getByRole("dialog")
  await expect(restored.getByRole("textbox", { name: "File contents" })).toHaveValue(last)
  await restored.getByRole("button", { name: "Close", exact: true }).click()
  await expect(restored).toHaveCount(0)
  expect(await readFile(file)).toEqual(original)
})

test("R08-AC3 R14-AC3 구형 Windows 편집본을 다시 편집하면 재시작 뒤 마지막 글을 복구한다", async ({
  home,
  project,
  launch,
}, info) => {
  const first = await launch()
  const { file, page } = await files(project, first, true)
  const original = await readFile(file)
  const path = "notes/문서.md"
  const pending = `편집본 복구: ${path}`
  async function closeEditor(page: Page) {
    const dialog = page.getByRole("dialog", { name: "파일 편집기" })
    await expect(dialog.getByRole("status")).toHaveText("닫아도 암호화된 편집본 유지")
    await dialog.getByRole("button", { name: "닫기", exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(button(page, pending)).toBeVisible()
    expect(await readFile(file)).toEqual(original)
  }

  await button(page, "notes").click()
  await button(page, "문서.md").click()
  await page.getByRole("textbox", { name: "파일 내용" }).fill("복사할 편집본\n")
  await closeEditor(page)
  await first.close()

  // 63df485의 EditorDrafts: 앱이 부여한 위치·버전에 합성 본문을 묶어 safeStorage로 보호했다.
  // 원본 DB를 보존하고, 앱이 종료된 동안에만 복사본의 암호문을 교체한다.
  const live = join(home, "desktop.sqlite")
  const copy = join(home, "legacy.sqlite")
  await copyFile(live, copy)
  const edited = "# 구형 문서\n보관한 한글 𠮷\n"
  const current = Buffer.from("OMPDRAFT\x02")
  let draftId: string
  {
    using db = new DatabaseSync(copy)
    const key = db
      .prepare(`SELECT draftId, workspaceId, rootIdentity, relativePath, version, revision
        FROM editorDrafts WHERE relativePath=? AND substr(ciphertext,1,?)=?`)
      .get(path, current.length, current)
    if (typeof key?.draftId !== "string") throw Error("앱이 보관한 편집본이 없습니다.")
    draftId = key.draftId
    const envelope = JSON.stringify({
      purpose: "omp-desktop-editor-draft",
      key,
      body: { original: original.toString("utf8", 3), edited, bom: true, generation: randomUUID() },
    })
    const encoder = await launch()
    const encoded = await encoder.evaluate(({ safeStorage }, text) => {
      const bytes = safeStorage.encryptString(text)
      if (bytes.toString("latin1", 0, 3) !== "v10" || safeStorage.decryptString(bytes) !== text)
        throw Error("구형 Windows 보관 형식을 확인하지 못했습니다.")
      return bytes.toString("base64")
    }, envelope)
    await encoder.close()
    expect(
      db
        .prepare("UPDATE editorDrafts SET ciphertext=? WHERE draftId=?")
        .run(Buffer.from(encoded, "base64"), draftId).changes,
    ).toBe(1)
  }
  await rename(live, join(home, "source.sqlite"))
  await rename(copy, live)

  async function recover(app: ElectronApplication, expected: string) {
    const window = await app.firstWindow()
    await expect(window.getByRole("combobox", { name: "프로젝트 권한" })).toBeVisible()
    const tab = window.getByRole("tab", { name: "파일", exact: true })
    if (!(await tab.isVisible())) await button(window, "오른쪽 패널").click()
    await tab.click()
    await button(window, pending).click()
    const check = await prompt(app, "미저장 편집을 복구할까요?")
    await expect(check.getByRole("alertdialog")).toContainText(file)
    await answer(check, "복구")
    const dialog = window.getByRole("dialog", { name: "파일 편집기" })
    const content = dialog.getByRole("textbox", { name: "파일 내용" })
    await expect(content).toHaveValue(expected)
    await expect(dialog.getByText("미저장", { exact: true })).toBeVisible()
    await expect(dialog.getByRole("button", { name: "저장", exact: true })).toBeEnabled()
    return { window, content }
  }

  const app = await launch()
  const legacy = await recover(app, edited)
  await legacy.window.screenshot({ path: info.outputPath("legacy-draft.png") })
  const latest = `${edited}복구 후 추가한 글\n`
  await legacy.content.fill(latest)
  await closeEditor(legacy.window)
  await app.close()
  {
    using db = new DatabaseSync(live, { readOnly: true })
    const row = db
      .prepare("SELECT relativePath FROM editorDrafts WHERE draftId=? AND substr(ciphertext,1,?)=?")
      .get(draftId, current.length, current)
    expect(row?.relativePath).toBe(path)
  }
  const restarted = await recover(await launch(), latest)
  await restarted.window.screenshot({ path: info.outputPath("upgraded-draft.png") })
  await closeEditor(restarted.window)
})

test("R08-AC3 작은 창에서 외부 변경과 편집본을 모두 보고 재시작 뒤 확인한 초안만 정리한다", async ({
  project,
  launch,
}, info) => {
  let app = await launch("en", {}, 1.5)
  const opened = await files(project, app, false)
  const { file } = opened
  let { page } = opened
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "Theme" }).selectOption("dark")
  await page.keyboard.press("Escape")
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  await page.getByRole("button", { name: "notes", exact: true }).click()
  await page.getByRole("button", { name: "문서.md", exact: true }).click()
  let dialog = page.getByRole("dialog")
  const input = dialog.getByRole("textbox", { name: "File contents" })
  await expect(input).toHaveValue("# 문서\n여기 한글\n")
  await input.fill("Unsaved draft")
  await writeFile(file, "External edit")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog.getByText("External edit", { exact: true })).toBeVisible()
  await expect(input).toHaveValue("Unsaved draft")
  await page.screenshot({ path: info.outputPath("conflict.png") })
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(await readFile(file, "utf8")).toBe("External edit")
  await page.screenshot({ path: info.outputPath("pending.png") })
  app = await launch("en", {}, 1.5)
  page = await app.firstWindow()
  const tab = page.getByRole("tab", { name: "Files", exact: true })
  if (!(await tab.isVisible()))
    await page.getByRole("button", { name: "Right panel", exact: true }).click()
  await tab.click()
  const pending = page.getByRole("button", { name: /notes\/문서.md/ })
  await pending.click()
  await answer(await prompt(app, "Recover unsaved changes?"), "Recover", false)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await pending.click()
  await answer(await prompt(app, "Recover unsaved changes?"), "Recover")
  dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("textbox", { name: "File contents" })).toHaveValue("Unsaved draft")
  await page.screenshot({ path: info.outputPath("restored.png") })
  const discard = dialog.getByRole("button", { name: "Discard changes", exact: true })
  await discard.click()
  await answer(await prompt(app, "Discard unsaved changes?"), "Discard", false)
  await expect(dialog.getByRole("textbox", { name: "File contents" })).toHaveValue("Unsaved draft")
  await discard.click()
  await answer(await prompt(app, "Discard unsaved changes?"), "Discard")
  await expect(dialog).toHaveCount(0)
  await expect(pending).toHaveCount(0)
  expect(await readFile(file, "utf8")).toBe("External edit")
})

test("R08-AC3 원본이 없어진 편집본은 격리된 창에서 읽은 뒤 선택한 한 건만 정리한다", async ({
  launch,
  project,
}, info) => {
  const app = await launch("ko", {}, 1.5)
  const { page, file } = await files(project, app, true)
  await writeFile(file, "원본\n")
  const panel = page.getByRole("dialog")
  await page.getByRole("button", { name: "notes", exact: true }).click()
  await page.getByRole("button", { name: "문서.md", exact: true }).click()
  const text = panel.getByRole("textbox", { name: "파일 내용" })
  const prefix = "중요	본문\n<script>보존</script>\n\u202e확인\n"
  const draft =
    prefix + "a\n".repeat(2000) + "b".repeat(1024 * 1024 - Buffer.byteLength(prefix) - 4000)
  expect(Buffer.byteLength(draft)).toBe(1024 * 1024)
  await text.fill(draft)
  await panel.getByRole("button", { name: "닫기", exact: true }).click()
  await expect(panel).toHaveCount(0)
  await rm(file)
  await page.keyboard.press("Control+Comma")
  await panel.getByRole("button", { name: "업데이트", exact: true }).click()
  await page.screenshot({ path: info.outputPath("retained-updates.png") })
  const review = panel.getByRole("button", { name: /편집본 확인: notes\/문서.md/ })
  await expect(review).toBeVisible({ timeout: 6000 })
  const show = async () => {
    await review.click()
    await answer(await prompt(app, "보관한 편집본을 확인할까요?"), "확인")
    const read = await prompt(app, "보관한 편집본")
    const win = await app.browserWindow(read)
    await win.evaluate((w) => w.setSize(640, 440))
    await win.dispose()
    const pre = read.locator("pre")
    await expect(pre).toBeVisible()
    expect(await pre.textContent()).toBe(draft)
    expect(
      await pre.evaluate((p) => p.scrollHeight > p.clientHeight && p.scrollWidth > p.clientWidth),
    ).toBe(true)
    await expect(read.getByRole("button", { name: "폐기 검토로", exact: true })).toBeInViewport()
    await pre.focus()
    await read.keyboard.press("Control+a")
    // 사용자의 Windows 클립보드에 쓰지 않고, 실제 선택한 원문을 격리한 복사 이벤트에서 대조한다.
    const copied = await pre.evaluate((el) => {
      const clipboardData = new DataTransfer()
      el.dispatchEvent(
        new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
      )
      return clipboardData.getData("text/plain")
    })
    expect(Buffer.from(copied).equals(Buffer.from(draft))).toBe(true)
    return read
  }
  const first = await show()
  await first.screenshot({ path: info.outputPath("review-content.png") })
  const escaped = first.waitForEvent("close")
  await Promise.race([escaped, first.keyboard.press("Escape")])
  await escaped
  await expect(panel).toContainText("편집본을 유지했습니다.")
  await expect(review).toBeEnabled()
  await review.click()
  await answer(await prompt(app), "확인", false)
  await expect(review).toBeEnabled()
  const loseFocus = async (dialog: Page) => {
    const closed = dialog.waitForEvent("close")
    await leaveDocument(app, dialog)
    await closed
    await expect(panel).toContainText("편집본을 유지했습니다.")
    await expect(review).toBeEnabled()
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
  }
  const confirmDiscard = async () => {
    const preview = await show()
    const next = preview.getByRole("button", { name: "폐기 검토로" })
    const closed = preview.waitForEvent("close")
    await Promise.race([next.click(), closed])
    await closed
    return prompt(app, "이 편집본을 영구히 폐기할까요?")
  }
  await loseFocus(await show())
  await loseFocus(await confirmDiscard())
  const final = await confirmDiscard()
  const discard = final.getByRole("button", { name: "폐기", exact: true })
  await expect(final.getByRole("button", { name: "취소" })).toBeFocused()
  await answer(final, "폐기", true, async () => {
    await discard.focus()
    await final.keyboard.press("Enter")
    await final.keyboard.press("Space")
    await expect(discard).toBeVisible()
    await final.screenshot({ path: info.outputPath("review-final.png") })
  })
  await expect(review).toHaveCount(0)
  await expect(panel).toContainText("편집본을 폐기했습니다.")
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
})

test("R08-AC1 파일 목록과 제목에서 방향 제어 문자로 확장자를 위장하지 못한다", async ({
  project,
  launch,
}, info) => {
  const app = await launch("en")
  await mkdir(join(project, "notes"))
  await writeFile(join(project, "notes", "report\u202etxt.md"), "# Title")
  const { page } = await files(project, app, false)
  await page.getByRole("button", { name: "notes", exact: true }).click()
  const name = "report\\u202etxt.md"
  await page.getByRole("button", { name, exact: true }).click()
  const editor = page.getByRole("dialog", { name: "File editor" })
  await expect(editor.getByRole("heading")).toHaveText("notes/" + name)
  await expect(editor.getByRole("textbox", { name: "File contents" })).toHaveValue("# Title")
  await page.screenshot({ path: info.outputPath("file-identity.png") })
  await editor.getByRole("button", { name: "Close", exact: true }).click()
  await expect(editor).toHaveCount(0)
})
