import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { editorProbe } from "../../src/main/files/external.fixture"
import { chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { test as desktop, expect } from "./desktop"

const test = desktop.extend<{ project: string }>({
  project: async ({ home }, use) => {
    const root = await mkdtemp(join(home, "..", "편집 작업-"))
    try {
      await use(root)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
})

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
  await answer(check, "저장")
  await expect(dialog).toContainText("저장했습니다.")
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
