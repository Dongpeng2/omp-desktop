import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { button, chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const lang of ["ko", "en"] as const) {
  test(`R12-AC1 현재 프로젝트에서 확인한 Skill만 편집기로 열기 · ${lang}`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
    const name = `guide-${"a".repeat(58)}`
    const dir = join(project, ".agents", "skills", name)
    const file = join(dir, "SKILL.md")
    const source = "# Local document\nprivate-skill-body\n"
    await mkdir(dir, { recursive: true })
    await writeFile(file, source)
    const app = await launch(lang, {}, ko ? 1 : 1.5)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, light) => {
      nativeTheme.themeSource = light ? "light" : "dark"
      BrowserWindow.getAllWindows()[0]?.setSize(light ? 1300 : 640, light ? 900 : 440)
    }, ko)
    await chooseFolder(app, project)
    await button(page, ko ? "폴더 추가" : "Add folder").click()
    await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
    await expect(
      page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
    ).toBeVisible()
    const scope = page.getByRole("region", { name: ko ? "현재 프로젝트" : "Current project" })
    const editor = page.getByRole("dialog", { name: ko ? "파일 편집기" : "File editor" })
    const content = editor.getByRole("textbox", { name: ko ? "파일 내용" : "File contents" })
    async function inspect(capture = false) {
      await page.keyboard.press("Control+Comma")
      await button(page, "Skills").click()
      await button(page, ko ? "파일 확인" : "Inspect files").press("Enter")
      const item = scope.getByRole("listitem")
      await expect(item).toContainText(name)
      await expect(page.getByRole("dialog")).not.toContainText("private-skill-body")
      await item.scrollIntoViewIfNeeded()
      const open = item.getByRole("button", {
        name: `${ko ? "편집기에서 열기" : "Open in editor"}: ${name}`,
        exact: true,
      })
      await scope.getByRole("searchbox").press("Tab")
      await expect(open).toBeFocused()
      await expect(open).toBeInViewport()
      if (capture) await page.screenshot({ path: info.outputPath("folders.png") })
      expect(await item.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    await inspect(true)
    await page.keyboard.press("Enter")
    await expect(scope).toHaveCount(0)
    await expect(content).toHaveValue(source)
    await expect(content).toBeFocused()
    await page.screenshot({ path: info.outputPath("editor.png") })
    const check = button(page, ko ? "Skill 형식 확인" : "Check Skill format")
    await check.press("Enter")
    await expect(check).toBeFocused()
    const basic = editor.getByText(ko ? /기본 형식에서/ : /No basic format/)
    await expect(basic).toBeInViewport()
    await expect(content).toHaveValue(source)
    await expect(button(page, ko ? "저장" : "Save")).toBeDisabled()
    await page.screenshot({ path: info.outputPath("checked.png") })
    if (ko) {
      const invalid = "---\nname: test/path\n---\n원문"
      await content.fill(invalid)
      await expect(basic).toHaveCount(0)
      await check.press("Enter")
      await expect(editor.getByRole("alert")).toContainText("경로 구분자")
      await expect(content).toHaveValue(invalid)
      expect(await readFile(file, "utf8")).toBe(source)
      await page.screenshot({ path: info.outputPath("separator.png") })
      await content.fill("---\nname: [test]\n---")
      await check.press("Enter")
      await expect(editor.getByRole("alert")).toContainText("확인할 수 없습니다")
      await content.fill("보관할 초안")
      await expect(editor.getByRole("alert")).toHaveCount(0)
      await expect(editor.getByRole("status")).toHaveText("닫아도 암호화된 편집본 유지")
    }
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
    await inspect()
    if (ko) {
      await page.keyboard.press("Enter")
      const consent = await prompt(app, "미저장 편집을 복구할까요?")
      await writeFile(file, "다른 프로그램의 변경")
      await answer(consent, "복구")
    } else {
      await rename(dir, `${dir}-moved`)
      await symlink(`${dir}-moved`, dir, "junction")
      await page.keyboard.press("Enter")
    }
    await expect(editor.getByRole("alert")).toContainText("Skills")
    await expect(content).toHaveCount(0)
    await expect(editor.getByRole("button", { name: ko ? "다시 시도" : "Retry" })).toHaveCount(0)
    await page.emulateMedia({ forcedColors: "active" })
    await page.screenshot({ path: info.outputPath("changed.png") })
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
    expect(await readFile(file, "utf8")).toBe(ko ? "다른 프로그램의 변경" : source)
    if (ko) {
      await inspect()
      await page.keyboard.press("Enter")
      await answer(await prompt(app, "미저장 편집을 복구할까요?"), "복구")
      await expect(content).toHaveValue("보관할 초안")
      await expect(editor.getByRole("alert")).toContainText("디스크 파일")
      await expect(editor.getByRole("status")).toHaveText("닫아도 암호화된 편집본 유지")
      await page.screenshot({ path: info.outputPath("recovered.png") })
      await page.keyboard.press("Escape")
      await expect(editor).toHaveCount(0)
      expect(await readFile(file, "utf8")).toBe("다른 프로그램의 변경")
    }
  })
}
