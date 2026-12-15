import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "./consent"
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
  const restore = page.getByRole("button", { name: "설정 가져오기" })
  async function compare() {
    await restore.click()
    const panel = await prompt(app, "Desktop 설정을 모든 프로젝트에 적용할까요?")
    await expect(panel.locator("dl > div")).toHaveCount(1)
    await expect(field(panel, "테마")).toHaveText("라이트 → 다크")
    return panel
  }

  await answer(await compare(), "가져오기", false)
  await expect(page.getByRole("status")).toContainText("취소")
  await expect(theme).toHaveValue("light")
  const pending = await compare()
  await writeFile(file, JSON.stringify({ ...backup, locale: "en" }))
  await answer(pending, "가져오기")
  await expect(page.getByRole("alert")).toBeVisible()
  await expect(page.getByRole("alert")).toContainText("파일 변경")
  await expect(theme).toHaveValue("light")
  await writeFile(file, JSON.stringify(backup))
  await answer(await compare(), "가져오기")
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
    }, file)
    await page.getByRole("button", { name: ko ? "설정" : "Settings", exact: true }).click()
    await page.getByRole("button", { name: ko ? "설정 가져오기" : "Import settings" }).click()
    const panel = await prompt(
      app,
      ko ? "Desktop 설정을 모든 프로젝트에 적용할까요?" : "Apply Desktop settings to all projects?",
    )
    const expected: [string, string][] = ko
      ? [
          ["언어", "자동 → English"],
          ["테마", "시스템 → 라이트"],
          ["왼쪽 패널", "열림 → 닫힘"],
          ["오른쪽 패널", "닫힘 → 열림"],
          ["터미널", "닫힘 → 열림"],
          ["왼쪽 패널 너비", "272 → 360"],
          ["오른쪽 패널 너비", "446 → 580"],
          ["터미널 높이", "240 → 260"],
          ["오른쪽 패널 탭", "변경 사항 → 에이전트"],
          ["창 X", "미지정 → 0"],
          ["창 Y", "미지정 → -60"],
          ["창 너비", "미지정 → 1440"],
          ["창 높이", "미지정 → 900"],
          ["명령 팔레트 단축키", "Ctrl+K → Ctrl+P"],
          ["설정 단축키", "Ctrl+, → Ctrl+Shift+,"],
          ["왼쪽 패널 단축키", "Ctrl+B → Ctrl+Alt+B"],
          ["오른쪽 패널 단축키", "Ctrl+Shift+B → Ctrl+Shift+Alt+B"],
          ["터미널 단축키", "Ctrl+` → Ctrl+Shift+`"],
          ["데스크톱 알림", "켜짐 → 꺼짐"],
          ["알림 소리", "꺼짐 → 켜짐"],
          ["업데이트 채널", "안정판 → 베타"],
        ]
      : [
          ["Language", "Automatic → 한국어"],
          ["Theme", "System → Light"],
          ["Left panel", "Open → Closed"],
          ["Right panel", "Closed → Open"],
          ["Terminal", "Closed → Open"],
          ["Left panel width", "272 → 360"],
          ["Right panel width", "446 → 580"],
          ["Terminal height", "240 → 260"],
          ["Right panel tab", "Changes → Agents"],
          ["Window X", "Not set → 0"],
          ["Window Y", "Not set → -60"],
          ["Window width", "Not set → 1440"],
          ["Window height", "Not set → 900"],
          ["Command palette shortcut", "Ctrl+K → Ctrl+P"],
          ["Settings shortcut", "Ctrl+, → Ctrl+Shift+,"],
          ["Left panel shortcut", "Ctrl+B → Ctrl+Alt+B"],
          ["Right panel shortcut", "Ctrl+Shift+B → Ctrl+Shift+Alt+B"],
          ["Terminal shortcut", "Ctrl+` → Ctrl+Shift+`"],
          ["Desktop notifications", "On → Off"],
          ["Notification sound", "Off → On"],
          ["Update channel", "Stable → Beta"],
        ]
    expect(await panel.locator("dl > div > dt").allTextContents()).toEqual(
      expected.map(([label]) => label),
    )
    for (const [label, value] of expected) {
      expect(await field(panel, label).textContent()).toBe(value)
    }
    const allow = panel.getByRole("button", { name: ko ? "가져오기" : "Import", exact: true })
    await expect(panel.getByRole("status")).toContainText(ko ? "끝까지" : "Scroll")
    await expect(allow).toBeDisabled()
    await panel.locator("main").focus()
    await panel.keyboard.press("End")
    await expect(field(panel, ko ? "업데이트 채널" : "Update channel")).toBeInViewport()
    await expect(allow).toBeEnabled()
    await answer(panel, ko ? "가져오기" : "Import", false)
    await expect(page.getByRole("status")).toHaveText(ko ? "취소했습니다." : "Cancelled.")
    await expect(page.getByRole("combobox", { name: ko ? "테마" : "Theme" })).toHaveValue("system")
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

test("R15-AC2 TODO 선택을 내보내고 다른 탭에서 확인 후 복원한다", async ({
  launch,
  home,
}, info) => {
  const app = await launch("en")
  const page = await app.firstWindow()
  const file = join(home, "tabs.json")
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, file)
  await page.getByRole("button", { name: "Right panel", exact: true }).click()
  const todo = page.getByRole("tab", { name: "TODO" })
  await todo.click()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("button", { name: "Export settings" }).click()
  await expect(page.getByRole("status")).toContainText("exported")
  expect(JSON.parse(await readFile(file, "utf8")).layout.tab).toBe("todo")
  await page.keyboard.press("Escape")
  await page.getByRole("tab", { name: "Agents" }).click()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("button", { name: "Import settings" }).click()
  const consent = await prompt(app, "Apply Desktop settings to all projects?")
  await expect(field(consent, "Right panel tab")).toHaveText("Agents → TODO")
  await consent.screenshot({ path: info.outputPath("todo-import.png") })
  await answer(consent, "Import")
  await expect(page.getByRole("status")).toHaveText("Settings applied.")
  await page.keyboard.press("Escape")
  await expect(todo).toHaveAttribute("aria-selected", "true")
})
