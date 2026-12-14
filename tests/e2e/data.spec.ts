import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "./desktop"

test("R15-AC2 설정 내보내기와 변경 확인·거절·승인·손상 거부", async ({ home, launch }) => {
  const file = join(home, "transfer.json")
  const app = await launch()
  const page = await app.firstWindow()
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, file)
  await page.getByRole("button", { name: "설정", exact: true }).click()
  const theme = page.getByRole("combobox", { name: "테마" })
  await theme.selectOption("dark")
  await page.getByRole("button", { name: "설정 내보내기" }).click({ timeout: 2500 })
  await expect(page.getByRole("status")).toContainText("내보냈습니다")
  const backup = JSON.parse(await readFile(file, "utf8"))
  expect(backup.theme).toBe("dark")
  expect(Object.keys(backup).sort()).toEqual([
    "layout",
    "locale",
    "notifications",
    "schemaVersion",
    "shortcuts",
    "theme",
    "updateChannel",
  ])
  await theme.selectOption("light")
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
      if (options) Reflect.set(globalThis, "comparison", options.detail)
      return { response: 0, checkboxChecked: false }
    }
  })
  const restore = page.getByRole("button", { name: "설정 가져오기" })
  await restore.click()
  await expect(page.getByRole("status")).toContainText("취소")
  expect(await app.evaluate(() => Reflect.get(globalThis, "comparison"))).toBe(
    "테마: 라이트 → 다크",
  )
  await expect(theme).toHaveValue("light")
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = () => {
      const { promise, resolve } = Promise.withResolvers<Electron.MessageBoxReturnValue>()
      Reflect.set(globalThis, "approveImport", () =>
        resolve({ response: 1, checkboxChecked: false }),
      )
      return promise
    }
  })
  await restore.click()
  await expect.poll(() => app.evaluate(() => Reflect.has(globalThis, "approveImport"))).toBe(true)
  await writeFile(file, JSON.stringify({ ...backup, locale: "en" }))
  await app.evaluate(() => Reflect.get(globalThis, "approveImport")())
  await expect(page.getByRole("alert")).toBeVisible()
  await expect(theme).toHaveValue("light")
  await writeFile(file, JSON.stringify(backup))
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await restore.click()
  await expect(theme).toHaveValue("dark")
  for (const bad of [
    "{",
    JSON.stringify({ ...backup, schemaVersion: 999 }),
    JSON.stringify({ ...backup, trust: true }),
  ]) {
    await writeFile(file, bad)
    await restore.click()
    await expect(page.getByRole("alert")).toContainText("올바른 설정")
    await expect(theme).toHaveValue("dark")
  }
  const next = await (await launch()).firstWindow()
  await next.getByRole("button", { name: "설정", exact: true }).click()
  await expect(next.getByRole("combobox", { name: "테마" })).toHaveValue("dark")
})

for (const lang of ["ko", "en"]) {
  test(`R15-AC2 ${lang} 가져오기 확인창에서 모든 변경 전후를 현재 언어로 비교한다`, async ({
    home,
    launch,
  }) => {
    const ko = lang === "ko"
    const file = join(home, "import.json")
    const settings = {
      schemaVersion: 1,
      locale: ko ? "en" : "ko",
      theme: "light",
      layout: {
        left: false,
        right: true,
        terminal: true,
        leftWidth: 360,
        rightWidth: 580,
        terminalHeight: 260,
        tab: "agents",
        bounds: { x: 0, y: -60, width: 1440, height: 900 },
      },
      shortcuts: {
        palette: "Ctrl+P",
        settings: "Ctrl+Shift+,",
        sidebar: "Ctrl+Alt+B",
        tools: "Ctrl+Shift+Alt+B",
        terminal: "Ctrl+Shift+`",
      },
      notifications: { desktop: false, sound: true },
      updateChannel: "beta",
    }
    await writeFile(file, JSON.stringify(settings))
    const app = await launch(lang)
    const page = await app.firstWindow()
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
      dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
        if (options) Reflect.set(globalThis, "comparison", options.detail)
        return { response: 0, checkboxChecked: false }
      }
    }, file)
    await page.getByRole("button", { name: ko ? "설정" : "Settings", exact: true }).click()
    await page.getByRole("button", { name: ko ? "설정 가져오기" : "Import settings" }).click()
    const expected = ko
      ? `언어: 자동 → English
테마: 시스템 → 라이트
왼쪽 패널: 열림 → 닫힘
오른쪽 패널: 닫힘 → 열림
터미널: 닫힘 → 열림
왼쪽 패널 너비: 272 → 360
오른쪽 패널 너비: 446 → 580
터미널 높이: 240 → 260
오른쪽 패널 탭: 변경 사항 → 에이전트
창 X: 미지정 → 0
창 Y: 미지정 → -60
창 너비: 미지정 → 1440
창 높이: 미지정 → 900
명령 팔레트 단축키: Ctrl+K → Ctrl+P
설정 단축키: Ctrl+, → Ctrl+Shift+,
왼쪽 패널 단축키: Ctrl+B → Ctrl+Alt+B
오른쪽 패널 단축키: Ctrl+Shift+B → Ctrl+Shift+Alt+B
터미널 단축키: Ctrl+\` → Ctrl+Shift+\`
데스크톱 알림: 켜짐 → 꺼짐
알림 소리: 꺼짐 → 켜짐
업데이트 채널: 안정판 → 베타`
      : `Language: Automatic → 한국어
Theme: System → Light
Left panel: Open → Closed
Right panel: Closed → Open
Terminal: Closed → Open
Left panel width: 272 → 360
Right panel width: 446 → 580
Terminal height: 240 → 260
Right panel tab: Changes → Agents
Window X: Not set → 0
Window Y: Not set → -60
Window width: Not set → 1440
Window height: Not set → 900
Command palette shortcut: Ctrl+K → Ctrl+P
Settings shortcut: Ctrl+, → Ctrl+Shift+,
Left panel shortcut: Ctrl+B → Ctrl+Alt+B
Right panel shortcut: Ctrl+Shift+B → Ctrl+Shift+Alt+B
Terminal shortcut: Ctrl+\` → Ctrl+Shift+\`
Desktop notifications: On → Off
Notification sound: Off → On
Update channel: Stable → Beta`
    await expect
      .poll(() => app.evaluate(() => Reflect.get(globalThis, "comparison")))
      .toBe(expected)
  })
}

test("R15-AC4·5 원본이 손상돼도 정제한 진단 미리보기와 복사·저장 결과만 제공한다", async ({
  home,
  launch,
}, info) => {
  const db = join(home, "desktop.sqlite")
  const invalid = "invalid-local-data-do-not-copy"
  await writeFile(db, invalid)
  const file = join(home, "report.txt")
  const app = await launch()
  const page = await app.firstWindow()
  await expect(page.getByRole("alert")).toContainText("desktop.sqlite")
  await page.getByRole("button", { name: "OMP 준비" }).click()
  const recovery = page.getByRole("dialog")
  await expect(recovery.getByRole("alert")).toContainText("백업")
  await expect(recovery.getByRole("button", { name: "관리형 설치 확인" })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await app.evaluate(({ dialog, clipboard }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    clipboard.writeText = async (text: string) => {
      Reflect.set(globalThis, "copied", text)
    }
  }, file)
  await page.getByRole("button", { name: "설정", exact: true }).click()
  await page.getByRole("button", { name: "진단 센터" }).click({ timeout: 2500 })
  const preview = page.getByRole("textbox", { name: "보고서 미리보기" })
  await expect(preview).toHaveValue(/OMP Desktop \d+\.\d+/)
  const report = await preview.inputValue()
  expect(report).toContain("저장소")
  expect(report).toMatch(
    /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d · 저장소 · 읽기 또는 쓰기 실패 \(io\)\n원본을 보존/,
  )
  expect(report).not.toContain(invalid)
  expect(report).not.toContain(home)
  await page.getByRole("button", { name: "보고서 복사" }).click()
  await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, "copied"))).toBe(report)
  await app.evaluate(({ clipboard }) => {
    clipboard.writeText = async () => {
      throw new Error("Clipboard is not available")
    }
  })
  await page.getByRole("button", { name: "보고서 복사" }).click()
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("권한")
  await page.getByRole("button", { name: "보고서 저장" }).click()
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("저장했습니다")
  expect(await readFile(file, "utf8")).toBe(report)
  await page.screenshot({ path: info.outputPath("report.png") })
  await page.getByRole("button", { name: "보고서 저장" }).click()
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("이름")
  expect(await readFile(file, "utf8")).toBe(report)
  await app.close()
  expect(await readFile(db, "utf8")).toBe(invalid)
})
