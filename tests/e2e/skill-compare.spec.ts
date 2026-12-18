import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { button, chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const lang of ["ko", "en"] as const) {
  test(`R12-AC4·R08-AC1 파일 탭에서 프로젝트 Skill 원본 비교·저장 취소·외부 변경 · ${lang}`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
    const folder = join(project, ".agents", "skills", "guide")
    const file = join(folder, "SKILL.md")
    const source = `# Review\nRead the changes.\n<img src=x>\n${"- 확인할 항목\n".repeat(40)}`
    const draft = source.replace("Read the changes.", "Check the tests.")
    await mkdir(folder, { recursive: true })
    await writeFile(file, source)
    const app = await launch(lang, {}, ko ? 1 : 1.5)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, light) => {
      nativeTheme.themeSource = light ? "light" : "dark"
      BrowserWindow.getAllWindows()[0]?.setSize(light ? 1536 : 640, light ? 960 : 440)
    }, ko)
    await chooseFolder(app, project)
    await button(page, ko ? "폴더 추가" : "Add folder").click()
    await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
    await expect(
      page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
    ).toBeVisible()
    const tab = page.getByRole("tab", { name: ko ? "파일" : "Files", exact: true })
    if (!(await tab.isVisible())) await button(page, ko ? "오른쪽 패널" : "Right panel").click()
    await tab.click()
    for (const name of [".agents", "skills", "guide", "SKILL.md"]) await button(page, name).click()
    const editor = page.getByRole("dialog", { name: ko ? "파일 편집기" : "File editor" })
    const input = editor.getByRole("textbox", { name: ko ? "파일 내용" : "File contents" })
    const original = editor.getByRole("textbox", { name: ko ? "불러온 원본" : "Loaded original" })
    const compare = button(page, ko ? "원본 비교" : "Compare original")
    const save = ko ? "저장" : "Save"
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(source)
    await input.fill(draft)
    await input.press("Control+Home")
    await expect(editor.getByRole("status")).toHaveText(
      ko ? "닫아도 암호화된 편집본 유지" : "Encrypted edits kept on close",
    )
    await page.screenshot({ path: info.outputPath("source.png") })
    await compare.press("Enter")
    await expect(compare).toBeFocused()
    await expect(original).not.toBeEditable()
    await expect(original).toHaveValue(source)
    await expect(input).toHaveValue(draft)
    await expect(
      editor.getByText(ko ? "처음 다른 줄: 2" : "First difference: line 2"),
    ).toBeInViewport()
    await expect(input).toBeInViewport()
    await expect(original).toBeInViewport()
    await expect(button(page, save)).toBeInViewport()
    expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath("compare.png") })
    // Chromium의 Ctrl+Home은 첫 줄을 보이게 하되 위쪽 여백까지 노출하지 않을 수 있다.
    const position = () =>
      input.evaluate((el: HTMLTextAreaElement) => ({
        top: el.scrollTop,
        cursor: el.selectionStart,
        firstLine: el.scrollTop < parseFloat(getComputedStyle(el).lineHeight),
      }))
    const before = await position()
    expect(before).toMatchObject({ cursor: 0, firstLine: true })
    await original.press("Control+End")
    await expect.poll(() => original.evaluate((el) => el.scrollTop)).toBeGreaterThan(before.top)
    expect(await position()).toEqual(before)
    await original.press("Control+Home")
    await input.press("Control+Home")
    await page.keyboard.insertText("# Updated\n")
    const revised = `# Updated\n${draft}`
    await expect(
      editor.getByText(ko ? "처음 다른 줄: 1" : "First difference: line 1"),
    ).toBeVisible()
    await input.press("Control+s")
    await answer(await prompt(app), save, false)
    await expect(editor.getByText(ko ? "취소했습니다." : "Cancelled.")).toBeVisible()
    await expect(input).toHaveValue(revised)
    await expect(original).toHaveValue(source)
    expect(await readFile(file, "utf8")).toBe(source)
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    await page.screenshot({ path: info.outputPath("cancelled.png") })
    await writeFile(file, "External edit")
    await original.press("Control+s")
    await expect(editor.getByText("External edit", { exact: true })).toBeVisible()
    await expect(compare).toHaveCount(0)
    await expect(original).toHaveCount(0)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(revised)
    await expect(button(page, save)).toBeDisabled()
    await page.screenshot({ path: info.outputPath("conflict.png") })
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
    const pending = `${ko ? "편집본 복구" : "Recover draft"}: .agents/skills/guide/SKILL.md`
    await expect(button(page, pending)).toBeVisible()
    expect(await readFile(file, "utf8")).toBe("External edit")
  })
}
