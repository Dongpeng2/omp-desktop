import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { button, chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const lang of ["ko", "en"] as const) {
  test(`R12-AC4·R08-AC1 프로젝트 Skill 직접 편집의 저장 승인과 재열기 · ${lang}`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
    const skills = join(project, ".agents", "skills")
    const folder = join(skills, "guide")
    const file = join(folder, "SKILL.md")
    const note = join(folder, "notes.md")
    const other = join(skills, "guide-next", "SKILL.md")
    const source = "# 작업 안내\n원래 문장\n끝\n"
    const draft = source.replace("원래 문장", "수정한 문장")
    const disk = (text: string) => `\ufeff${text.replaceAll("\n", "\r\n")}`
    await mkdir(folder, { recursive: true })
    await mkdir(join(skills, "guide-next"))
    await writeFile(file, disk(source))
    await writeFile(note, "같은 폴더의 메모")
    await writeFile(other, "# 두 번째 문서\n")
    const names = (await readdir(folder)).sort()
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
    const editor = page.getByRole("dialog", { name: ko ? "파일 편집기" : "File editor" })
    const content = editor.getByRole("textbox", { name: ko ? "파일 내용" : "File contents" })
    const original = editor.getByRole("textbox", { name: ko ? "불러온 원본" : "Loaded original" })
    const compare = button(page, ko ? "원본 비교" : "Compare original")
    const save = button(page, ko ? "저장" : "Save")
    const title = ko ? "편집한 파일을 저장할까요?" : "Save your edits?"
    async function openSkill(text: string) {
      await page.keyboard.press("Control+Comma")
      await button(page, "Skills").click()
      await button(page, ko ? "파일 확인" : "Inspect files").press("Enter")
      await button(page, ko ? "편집기에서 열기: guide" : "Open in editor: guide").click()
      await expect(content).toHaveValue(text)
      await expect(content).toBeFocused()
      await expect(save).toBeDisabled()
    }
    await openSkill(source)
    await content.fill(draft)
    await expect(editor.getByRole("status")).toHaveText(
      ko ? "닫아도 암호화된 편집본 유지" : "Encrypted edits kept on close",
    )
    await button(page, ko ? "Skill 형식 확인" : "Check Skill format").press("Enter")
    await expect(editor.getByRole("alert")).toContainText(
      ko ? "확인할 수 없습니다" : "cannot check this format",
    )
    await compare.press("Enter")
    await expect(original).toHaveValue(source)
    await expect(
      editor.getByText(ko ? "처음 다른 줄: 2" : "First difference: line 2"),
    ).toBeVisible()
    await page.screenshot({ path: info.outputPath("before.png") })
    await save.click()
    const first = await prompt(app, title)
    await expect(field(first, ko ? "파일" : "File")).toHaveText(file)
    const closed = first.waitForEvent("close")
    await Promise.race([closed, first.keyboard.press("Escape")])
    await closed
    await expect(editor.getByText(ko ? "취소했습니다." : "Cancelled.")).toBeVisible()
    expect(await readFile(file, "utf8")).toBe(disk(source))
    await expect(content).toHaveValue(draft)
    await expect(original).toHaveValue(source)
    await content.press("Control+s")
    const confirm = await prompt(app, title)
    await expect(field(confirm, ko ? "파일" : "File")).toHaveText(file)
    await expect(confirm.getByRole("alertdialog")).toContainText(
      ko ? "암호화되지 않은" : "unencrypted",
    )
    await confirm.screenshot({ path: info.outputPath("confirm.png") })
    await answer(confirm, ko ? "저장" : "Save")
    await expect(editor.getByText(ko ? "저장했습니다." : "Saved.", { exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(original).toHaveValue(draft)
    await expect(content).toHaveValue(draft)
    await expect(editor.getByText(ko ? "본문 동일" : "Same text")).toBeVisible()
    await expect(save).toBeDisabled()
    await page.screenshot({ path: info.outputPath("saved.png") })
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
    await openSkill(draft)
    expect(app.windows()).toHaveLength(1)
    await page.screenshot({ path: info.outputPath("reopened.png") })
    expect(await readFile(file, "utf8")).toBe(disk(draft))
    expect(await readFile(note, "utf8")).toBe("같은 폴더의 메모")
    expect(await readFile(other, "utf8")).toBe("# 두 번째 문서\n")
    expect((await readdir(folder)).sort()).toEqual(names)
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
  })
}
