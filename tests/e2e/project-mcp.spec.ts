import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { button, chooseFolder } from "../omp/actions"
import { answer, prompt } from "./consent"
import { expect, test } from "./desktop"

for (const asHome of [false, true]) {
  test(`R12-AC5 ${asHome ? "홈 자체 접근 차단" : "홈 환경 불일치"}을 파일 크기 초과와 구분한다`, async ({
    launch,
    project,
    home,
  }, info) => {
    const app = await launch("ko", { HOME: asHome ? project : home })
    const page = await app.firstWindow()
    await chooseFolder(app, project)
    await button(page, "폴더 추가").click()
    await answer(await prompt(app), "폴더 신뢰")
    await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toBeVisible()
    await page.keyboard.press("Control+Comma")
    await button(page, "MCP").click()
    await button(page, "선언 확인").press("Enter")
    const panel = page.getByRole("dialog")
    const alert = panel.getByRole("alert")
    await expect(alert).toBeVisible()
    await panel.screenshot({ path: info.outputPath(asHome ? "home.png" : "profile.png") })
    if (asHome) await expect(alert).toHaveText("신뢰 상태와 작업 위치의 접근 권한을 확인하세요.")
    else await expect(alert).toHaveText("OMP 프로필과 환경 설정을 확인한 뒤 다시 여세요.")
    await expect(alert).not.toContainText("256 KiB")
  })
}

for (const lang of ["ko", "en"] as const) {
  test(`R12-AC5·7 프로젝트 MCP 파일에서 실행 없이 선언 수만 확인한다 · ${lang}`, async ({
    launch,
    project,
  }, info) => {
    const ko = lang === "ko"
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
    await page.keyboard.press("Control+Comma")
    const mcp = button(page, "MCP")
    await expect(mcp).toBeVisible()
    await mcp.press("Enter")
    const dialog = page.getByRole("dialog")
    const inspect = button(page, ko ? "선언 확인" : "Inspect declarations")
    await expect(inspect).toBeEnabled()
    await expect(dialog).toContainText(".omp/mcp.json")
    const folder = join(project, ".omp")
    const file = join(folder, "mcp.json")
    await expect(stat(folder)).rejects.toMatchObject({ code: "ENOENT" })
    await inspect.press("Enter")
    const status = dialog.getByRole("status")
    await expect(status).toHaveText(
      ko ? ".omp/mcp.json 파일이 없습니다." : "No .omp/mcp.json file.",
    )
    await mkdir(folder)
    await writeFile(file, "{}")
    await inspect.press("Enter")
    await expect(status).toContainText(ko ? /선언.*없/ : /no .*declarations/i)
    const source = JSON.stringify({
      mcpServers: {
        "private-name": { command: "private-command", enabled: false },
        api: { type: "http", url: "https://private.invalid" },
        stream: { type: "sse", url: "https://private.invalid" },
        malformed: { enabled: true },
      },
    })
    await writeFile(file, source)
    const before = await stat(file, { bigint: true })
    await inspect.press("Enter")
    await expect(status).toContainText(/stdio\D*1/i)
    await expect(status).toContainText(/http\D*1/i)
    await expect(status).toContainText(/sse\D*1/i)
    await expect(status).toContainText(ko ? "확인 필요 1" : "Needs review 1")
    await expect(status).toContainText(
      ko ? "사용 안 함 1" : "Marked disabled within transport counts: 1",
    )
    await expect(dialog).toContainText(
      ko ? "등록·연결 여부는 확인하지 않습니다." : "Registration and connection are not checked.",
    )
    await expect(dialog).not.toContainText("private")
    await expect(inspect).toBeFocused()
    await expect(inspect).toBeInViewport({ ratio: 1 })
    await expect(dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).resolves.toBe(true)
    await page.screenshot({ path: info.outputPath(`counts-${lang}.png`) })
    expect(await readFile(file, "utf8")).toBe(source)
    expect(await stat(file, { bigint: true })).toMatchObject({
      ino: before.ino,
      mtimeNs: before.mtimeNs,
    })
    await writeFile(file, '{"private-name":')
    await inspect.press("Enter")
    await expect(dialog.getByRole("alert")).toContainText(
      ko ? "파일 형식이 올바르지 않습니다." : "Invalid file format.",
    )
    await expect(dialog).not.toContainText(/private|stdio\D*1/i)
    await page.screenshot({ path: info.outputPath(`error-${lang}.png`) })
    await writeFile(file, source)
    await inspect.press("Enter")
    await expect(status).toContainText(/stdio\D*1/i)
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)

    const name = `다른 위치-${"long-".repeat(14)}end`
    const second = join(project, name)
    await mkdir(second)
    await chooseFolder(app, second)
    await button(page, ko ? "폴더 추가" : "Add folder").click()
    await answer(await prompt(app), ko ? "폴더 신뢰" : "Trust folder")
    await expect(
      page.getByRole("combobox", { name: ko ? "프로젝트 권한" : "Project permissions" }),
    ).toBeVisible()
    await app.evaluate(({ BrowserWindow, nativeTheme }, light) => {
      nativeTheme.themeSource = light ? "light" : "dark"
      BrowserWindow.getAllWindows()[0]?.setSize(640, 440)
    }, !ko)
    await page.keyboard.press("Control+Comma")
    await mcp.press("Enter")
    await expect(dialog).toContainText(name)
    await expect(status).toHaveCount(0)
    await inspect.press("Enter")
    await expect(status).toHaveText(
      ko ? ".omp/mcp.json 파일이 없습니다." : "No .omp/mcp.json file.",
    )
    await expect(dialog).not.toContainText(/stdio\D*1/i)
    await expect(inspect).toBeFocused()
    await expect(inspect).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath(`second-${lang}.png`) })
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true)
    await expect(inspect).toBeFocused()
    await expect(inspect).toBeInViewport({ ratio: 1 })
    await expect(status).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath(`contrast-${lang}.png`) })
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
}
