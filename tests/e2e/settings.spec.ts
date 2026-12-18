import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Locator } from "@playwright/test"
import { expect, test } from "./desktop"

async function expectClearOfCaption(control: Locator) {
  await expect(control).toBeInViewport({ ratio: 1 })
  const safe = await control.evaluate((element) => {
    const overlay = (
      navigator as Navigator & { windowControlsOverlay?: { getTitlebarAreaRect(): DOMRect } }
    ).windowControlsOverlay?.getTitlebarAreaRect()
    if (!overlay?.height) throw Error("창 제어 영역이 확인되지 않았습니다.")
    const rect = element.getBoundingClientRect()
    return rect.right <= overlay.right || rect.top >= overlay.bottom
  })
  expect(safe, control.toString()).toBe(true)
}

test("R07-AC3 알림 검색과 소리 설정은 작은 창에서 키보드로 조작하고 다시 열어도 유지된다", async ({
  launch,
}, info) => {
  const app = await launch("en", {}, 1.5)
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  const inbox = page
    .getByRole("navigation")
    .getByRole("button", { name: "Notifications", exact: true })
  await expect(inbox).toHaveText("Notifications")
  await expect(inbox).toBeInViewport({ ratio: 1 })
  await inbox.hover()
  await page.screenshot({ path: info.outputPath("sidebar-small.png") })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const panel = page.getByRole("dialog", { name: "Settings" })
  await expect(panel).toBeVisible()
  await page.screenshot({ path: info.outputPath("general-notifications.png") })
  const search = panel.getByRole("searchbox")
  await search.fill("sound")
  await search.press("Enter")
  const desktop = panel.getByRole("checkbox", { name: "Desktop notifications" })
  const sound = panel.getByRole("checkbox", { name: "Notification sound" })
  await expect(desktop).toBeChecked()
  await sound.focus()
  await expect(sound).toBeInViewport({ ratio: 1 })
  await page.keyboard.press("Space")
  await expect(sound).toBeChecked()
  await desktop.focus()
  await page.keyboard.press("Space")
  await expect(sound).toBeDisabled()
  await search.clear()
  await panel.getByRole("combobox", { name: "Theme" }).selectOption("dark")
  await panel.getByRole("combobox", { name: "Language" }).selectOption("ko")
  const ko = page.getByRole("dialog", { name: "설정", exact: true })
  await ko.getByRole("checkbox", { name: "데스크톱 알림" }).focus()
  await page.screenshot({ path: info.outputPath("muted-notifications.png") })
  await page.keyboard.press("Escape")
  const restoredBell = page
    .getByRole("navigation")
    .getByRole("button", { name: "알림함", exact: true })
  await restoredBell.focus()
  await expect(restoredBell).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath("sidebar-dark.png") })
  const restored = await (await launch("en", {}, 1.5)).firstWindow()
  await restored.getByRole("button", { name: "설정", exact: true }).click()
  await expect(restored.getByRole("checkbox", { name: "데스크톱 알림" })).not.toBeChecked()
  await expect(restored.getByRole("checkbox", { name: "알림 소리" })).toBeDisabled()
  await restored.getByRole("checkbox", { name: "데스크톱 알림" }).check()
  await expect(restored.getByRole("checkbox", { name: "알림 소리" })).toBeChecked()
})
test("R01-AC5 설정을 검색하고 Enter로 연다", async ({ launch }) => {
  const page = await (await launch()).firstWindow()
  await page.getByRole("button", { name: "검색", exact: true }).click()
  await page.getByRole("searchbox").fill("설정")
  await page.keyboard.press("Enter")
  await expect(page.getByRole("dialog", { name: "설정" })).toBeVisible()
})

test("R01-AC5 설정을 검색해 작은 창에서 단축키를 찾아도 분류와 닫기가 남는다", async ({
  launch,
}) => {
  const app = await launch("en")
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 440))
  const trigger = page.getByRole("button", { name: "Settings", exact: true })
  await trigger.click()
  const dialog = page.getByRole("dialog", { name: "Settings" })
  const search = dialog.getByRole("searchbox", { name: "Search settings" })
  await expect(search).toBeFocused({ timeout: 2500 })
  await expectClearOfCaption(dialog.getByRole("button", { name: "Close" }))
  await search.fill("nothing matches")
  await expect(dialog.getByText("No matching settings.")).toBeVisible()
  await search.fill("terminal")
  await expect(dialog.getByRole("combobox", { name: "Language" })).toBeVisible()
  await search.press("Enter")
  const nav = dialog.getByRole("navigation", { name: "Settings categories" })
  const shortcuts = nav.getByRole("button", { name: "Shortcuts" })
  await expect(shortcuts).toHaveAttribute("aria-current", "page")
  const last = dialog.getByRole("textbox", { name: "Terminal" })
  await last.focus()
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(shortcuts).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 })
  await search.fill("theme")
  await search.press("Enter")
  await expect(dialog.getByRole("combobox", { name: "Theme" })).toHaveValue("system")
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
})

for (const [lang, title, theme, scale] of [
  ["ko", "진단 센터", "light", 1],
  ["en", "Diagnostics", "dark", 1.5],
] as const) {
  test(`R01-AC5 ${lang} 일반 설정을 화면의 전체 항목명으로 찾아도 직접 실행하지 않는다`, async ({
    launch,
  }, info) => {
    const ko = lang === "ko"
    const app = await launch(lang, {}, scale)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, theme) => {
      nativeTheme.themeSource = theme
      BrowserWindow.getAllWindows()[0]?.setContentSize(640, 440)
    }, theme)
    await page.getByRole("button", { name: ko ? "설정" : "Settings", exact: true }).click()
    const dialog = page.getByRole("dialog")
    const nav = dialog.getByRole("navigation")
    const general = nav.getByRole("button", { name: ko ? "일반" : "General", exact: true })
    const search = dialog.getByRole("searchbox")
    const shortcuts = ko ? "단축키" : "Shortcuts"
    await nav.getByRole("button", { name: shortcuts, exact: true }).click()
    const imports = await app.evaluateHandle(({ dialog }) => {
      const calls = { count: 0 }
      dialog.showOpenDialog = async () => {
        calls.count++
        return { canceled: true, filePaths: [] }
      }
      return calls
    })
    const label = ko ? "설정 가져오기" : "Import settings"
    const names = ko
      ? [label, "설정 내보내기", "언어 및 외관", "알림 소리"]
      : [label, "Export settings", "Language and appearance", "Notification sound"]
    for (const name of names) {
      await search.fill(name)
      await expect(dialog.getByRole("heading", { name: shortcuts, exact: true })).toBeVisible()
      if (name === label) await page.screenshot({ path: info.outputPath("lookup.png") })
      await expect(general).toBeInViewport({ ratio: 1 })
    }
    if (!ko) await page.emulateMedia({ forcedColors: "active" })
    await search.fill(label.toUpperCase())
    await search.press("Enter")
    await expect(search).toHaveValue("")
    await expect(general).toBeFocused()
    await expect(general).toHaveAttribute("aria-current", "page")
    await expect(
      dialog.getByRole("checkbox", { name: ko ? "알림 소리" : "Notification sound" }),
    ).not.toBeChecked()
    expect(await imports.jsonValue()).toEqual({ count: 0 })
    await imports.dispose()
    const action = dialog.getByRole("button", { name: label, exact: true })
    await action.focus()
    await expect(action).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("category.png") })
  })

  test(`R01-AC5 작은 창에서 ${title} 검색을 열면 분류 전체와 초점이 보인다`, async ({
    launch,
  }, info) => {
    const app = await launch(lang, {}, scale)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, theme) => {
      nativeTheme.themeSource = theme
      BrowserWindow.getAllWindows()[0]?.setSize(640, 440)
    }, theme)
    await page
      .getByRole("button", { name: lang === "ko" ? "설정" : "Settings", exact: true })
      .click()
    const dialog = page.getByRole("dialog")
    const search = dialog.getByRole("searchbox")
    const nav = dialog.getByRole("navigation")
    const category = nav.getByRole("button", { name: title, exact: true })
    await search.fill(title)
    await search.press("ArrowDown")
    await expect(category).toBeFocused()
    await page.screenshot({ path: info.outputPath("filtered.png") })
    await search.press("Enter")
    await expect(dialog.getByRole("heading", { name: title, exact: true })).toBeVisible()
    await expect(category).toHaveAttribute("aria-current", "page")
    await expect(category).toBeFocused()
    await page.screenshot({ path: info.outputPath("selected.png") })
    await expect(category).toBeInViewport({ ratio: 1 })
    await search.fill(title)
    await category.click()
    await expect(search).toHaveValue("")
    await expect(category).toBeInViewport({ ratio: 1 })
    await expect(search).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("reselected.png") })
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })

  test(`R01-AC5 설정 창 크기를 바꿔도 선택한 분류와 읽던 위치를 유지한다 (${lang})`, async ({
    launch,
  }, info) => {
    const app = await launch(lang, {}, scale)
    const page = await app.firstWindow()
    const session = scale === 1.5 ? await page.context().newCDPSession(page) : undefined
    async function resize(width: number, height: number) {
      await app.evaluate(
        ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h),
        [width, height] as const,
      )
      // Windows 150% 창 프레임 반올림에 관계없이 같은 콘텐츠 크기로 비교한다.
      await session?.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: scale,
        mobile: false,
      })
      await expect
        .poll(() => page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
        .toEqual([width, height, scale])
    }
    await app.evaluate(({ nativeTheme }, theme) => {
      nativeTheme.themeSource = theme
    }, theme)
    await resize(1536, 960)
    await page
      .getByRole("button", { name: lang === "ko" ? "설정" : "Settings", exact: true })
      .click()
    const dialog = page.getByRole("dialog")
    const nav = dialog.getByRole("navigation")
    const search = dialog.getByRole("searchbox")
    const name = lang === "ko" ? "업데이트" : "Updates"
    const category = nav.getByRole("button", { name, exact: true })
    const content = dialog.getByRole("region", {
      name: lang === "ko" ? "설정 내용" : "Settings content",
    })
    await category.click()
    await expect(content.getByRole("combobox")).toBeVisible()
    await search.click()
    await expect(category).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath("wide.png") })
    await resize(640, 440)
    await page.screenshot({ path: info.outputPath("minimum.png") })
    await expect(category).toBeInViewport({ ratio: 1 })
    await expect(category).toHaveAttribute("aria-current", "page")
    await expect(search).toBeFocused()

    // 창을 늘리면 본문 끝이 당겨지므로 읽던 위치는 줄일 때 비교한다.
    await resize(640, 480)
    await content.hover()
    await page.mouse.wheel(0, 80)
    const scrollTop = () => content.evaluate((element) => element.scrollTop)
    await expect.poll(scrollTop).toBeGreaterThan(0)
    const position = await scrollTop()
    await page.screenshot({ path: info.outputPath("reading.png") })
    await resize(640, 440)
    await expect(category).toBeInViewport({ ratio: 1 })
    await expect(search).toBeFocused()
    expect(await scrollTop()).toBe(position)
    await nav.hover()
    await page.mouse.wheel(0, -800)
    await expect(category).not.toBeInViewport()
    await expect(category).toHaveAttribute("aria-current", "page")

    await search.fill("s")
    const first = nav.getByRole("button", {
      name: lang === "ko" ? "프로젝트 규칙" : "General",
      exact: true,
    })
    await expect(first).toBeInViewport({ ratio: 1 })
    await resize(640, 480)
    await expect(first).toBeInViewport({ ratio: 1 })
    await expect(search).toHaveValue("s")
    await expect(search).toBeFocused()
    await expect(dialog.getByRole("heading", { name, exact: true })).toBeVisible()
    expect(await scrollTop()).toBe(position)
    await search.clear()
    await expect(category).toBeInViewport({ ratio: 1 })
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" })
    await page.screenshot({ path: info.outputPath("restored.png") })
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
}

test("R01-AC3 자동 언어는 한국어 외 영어로 표시하고 명시한 선택은 유지한다", async ({ launch }) => {
  let page = await (await launch("fr")).firstWindow()
  await expect(page.getByRole("navigation", { name: "Projects" })).toBeVisible()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "Language" }).selectOption("ko")
  await expect(page.getByRole("dialog", { name: "설정" })).toBeVisible()
  page = await (await launch("en-US")).firstWindow()
  await expect(page.getByRole("navigation", { name: "프로젝트" })).toBeVisible()
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await expect(page.getByRole("dialog", { name: "Settings" })).toContainText("Shortcuts")
  page = await (await launch("ko")).firstWindow()
  await expect(page.getByRole("navigation", { name: "Projects" })).toBeVisible()
})

test("R01-AC4 시스템 테마를 따라가되 명시한 선택은 재실행 후 우선한다", async ({
  launch,
}, info) => {
  const app = await launch()
  const page = await app.firstWindow()
  const main = page.getByRole("main")
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark"
  })
  await expect(main).toHaveCSS("background-color", "rgb(23, 29, 38)")
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "light"
  })
  await expect(main).toHaveCSS("background-color", "rgb(253, 254, 255)")
  await page.keyboard.press("Control+Comma")
  await page.getByRole("combobox", { name: "테마" }).selectOption("dark")
  await expect(main).toHaveCSS("background-color", "rgb(23, 29, 38)")
  const current = page.getByRole("dialog").getByRole("button", { name: "일반", exact: true })
  await expect(current).toHaveCSS("color", "rgb(120, 180, 255)")
  await expect(current).toHaveCSS("background-color", "rgb(40, 56, 78)")
  await page.screenshot({ path: info.outputPath("dark.png") })
  const next = await launch()
  await next.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "light"
  })
  const reopened = await next.firstWindow()
  await expect(reopened.getByRole("main")).toHaveCSS("background-color", "rgb(23, 29, 38)")
  await reopened.keyboard.press("Control+Comma")
  await reopened.getByRole("combobox", { name: "테마" }).selectOption("light")
  await next.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark"
  })
  await expect(reopened.getByRole("main")).toHaveCSS("background-color", "rgb(253, 254, 255)")
  const light = reopened.getByRole("dialog").getByRole("button", { name: "일반", exact: true })
  await expect(light).toHaveCSS("color", "rgb(25, 90, 171)")
  await expect(light).toHaveCSS("background-color", "rgb(209, 222, 239)")
})

test("R01-AC6 충돌한 명령을 알려 주고 재실행 후 새 조합만 실행한다", async ({ launch }) => {
  const page = await (await launch()).firstWindow()
  await page.getByRole("button", { name: "설정", exact: true }).click()
  await page.getByRole("button", { name: "단축키", exact: true }).click()
  const hotkey = page.getByRole("textbox", { name: "명령 팔레트" })
  await hotkey.press("Control+b")
  await expect(page.getByRole("alert")).toContainText("왼쪽 패널")
  await expect(hotkey).toHaveValue("Ctrl+K")
  await hotkey.press("Control+Shift+p")
  await expect(hotkey).toHaveValue("Ctrl+Shift+P")
  const reopened = await (await launch()).firstWindow()
  await expect(reopened.getByRole("button", { name: "검색", exact: true })).toContainText(
    "Ctrl+Shift+P",
  )
  await reopened.keyboard.press("Control+k")
  await expect(reopened.getByRole("dialog")).toBeHidden()
  await reopened.keyboard.press("Control+Shift+p")
  await expect(reopened.getByRole("searchbox")).toBeFocused()
})

test("AT01 언어·테마·패널과 단축키를 함께 바꾼 뒤 새 키로 설정을 찾아 복귀한다", async ({
  launch,
}, info) => {
  const app = await launch("ko", {}, 1)
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setContentSize(1536, 960)
  })
  const left = page.getByRole("separator", { name: "왼쪽 패널 너비" })
  const width = Number(await left.getAttribute("aria-valuenow")) - 8
  await left.press("ArrowLeft")
  await expect(left).toHaveAttribute("aria-valuenow", String(width))
  await page.keyboard.press("Control+Comma")
  const settings = page.getByRole("dialog", { name: "설정", exact: true })
  await expect(settings.getByRole("searchbox", { name: "설정 검색" })).toBeFocused()
  await expectClearOfCaption(settings.getByRole("heading", { name: "일반" }))
  await expectClearOfCaption(settings.getByRole("searchbox"))
  await expectClearOfCaption(settings.getByRole("button", { name: "닫기" }))
  await page.screenshot({ path: info.outputPath("general-ko.png") })
  await page.getByRole("combobox", { name: "언어" }).selectOption("en")
  await page.getByRole("combobox", { name: "Theme" }).selectOption("dark")
  const search = page.getByRole("searchbox", { name: "Search settings" })
  await search.fill("Command palette")
  await search.press("Enter")
  await page.getByRole("textbox", { name: "Command palette" }).press("Control+Shift+p")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("separator", { name: "Left panel width" })).toBeFocused()

  const next = await launch("ko", {}, 1.5)
  await next.evaluate(({ BrowserWindow, nativeTheme }) => {
    nativeTheme.themeSource = "light"
    BrowserWindow.getAllWindows()[0]?.setContentSize(640, 440)
  })
  const reopened = await next.firstWindow()
  // Windows 150%에서 창 프레임 반올림과 무관하게 최소 콘텐츠 크기를 검증한다.
  const session = await reopened.context().newCDPSession(reopened)
  await session.send("Emulation.setDeviceMetricsOverride", {
    width: 640,
    height: 440,
    deviceScaleFactor: 1.5,
    mobile: false,
  })
  const handle = reopened.getByRole("separator", { name: "Left panel width" })
  await expect(handle).toHaveAttribute("aria-valuenow", String(width))
  await expect
    .poll(() => reopened.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]))
    .toEqual([640, 440, 1.5])
  await expect(reopened.getByRole("main")).toHaveCSS("background-color", "rgb(23, 29, 38)")
  await handle.press("Control+Shift+p")
  const palette = reopened.getByRole("dialog", { name: "Command palette" })
  const commands = palette.getByRole("searchbox", { name: "Search commands" })
  await expect(commands).toBeFocused()
  await expectClearOfCaption(commands)
  await expectClearOfCaption(palette.getByRole("button", { name: "Close" }))
  await reopened.keyboard.type("no-such-command")
  await reopened.keyboard.press("Enter")
  await expect(palette.getByRole("status")).toHaveText("No matching commands.")
  await expect(commands).toBeFocused()
  await expect(commands).toHaveValue("no-such-command")
  await reopened.screenshot({ path: info.outputPath("no-match-en.png") })
  await reopened.keyboard.press("Control+a")
  await reopened.keyboard.type("Settings")
  await reopened.keyboard.press("Enter")
  const dialog = reopened.getByRole("dialog", { name: "Settings", exact: true })
  const find = dialog.getByRole("searchbox", { name: "Search settings" })
  await expect(find).toBeFocused()
  await expectClearOfCaption(find)
  await expectClearOfCaption(dialog.getByRole("heading", { name: "General" }))
  await expectClearOfCaption(dialog.getByRole("button", { name: "Close" }))
  await reopened.screenshot({ path: info.outputPath("general-en.png") })
  await reopened.keyboard.type("Command palette")
  await reopened.keyboard.press("Enter")
  const category = reopened.getByRole("button", { name: "Shortcuts", exact: true })
  await expect(category).toBeFocused()
  await expect(category).toBeInViewport({ ratio: 1 })
  await expect(reopened.getByRole("textbox", { name: "Command palette" })).toHaveValue(
    "Ctrl+Shift+P",
  )
  await reopened.screenshot({ path: info.outputPath("shortcuts-en.png") })
  await reopened.keyboard.press("Escape")
  await expect(handle).toBeFocused()
})

test("R01-AC2 / R15-AC2 손상된 설정은 자동 저장·창 종료 시에도 보존한다", async ({
  home,
  launch,
}) => {
  const file = join(home, "settings.json")
  const original = '{"schemaVersion":'
  await writeFile(file, original)
  const page = await (await launch()).firstWindow()
  await expect(page.getByRole("alert")).toContainText("저장할 수 없습니다")
  await page.keyboard.press("Control+Comma")
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("alert")).toContainText("원본")
  await expect(dialog.getByRole("button", { name: "설정 가져오기" })).toBeDisabled()
  await page.keyboard.press("Escape")
  await page.keyboard.press("Control+b")
  await expect(page.getByRole("navigation")).toBeHidden()
  const next = await launch()
  await expect((await next.firstWindow()).getByRole("alert")).toBeVisible()
  expect(await readFile(file, "utf8")).toBe(original)
})

test("R11-AC6 연결 전 설정 검색은 빈 결과가 아니라 OMP 연결 위치로 안내한다", async ({
  launch,
}, info) => {
  const app = await launch("ko")
  const page = await app.firstWindow()
  await page.getByRole("button", { name: "설정", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "설정", exact: true })
  const find = dialog.getByRole("searchbox", { name: "설정 검색" })
  await find.fill("CLI")
  await expect(dialog.getByRole("button", { name: "OMP 설정", exact: true })).toBeVisible({
    timeout: 3000,
  })
  await find.press("Enter")
  await expect(dialog.getByRole("heading", { name: "OMP 설정", exact: true })).toBeVisible()
  await expect(dialog).toContainText("OMP 준비에서 설치본을 연결하세요.")
  await expect(dialog.getByRole("searchbox", { name: "OMP 설정 검색" })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("cli-not-connected.png") })
  await dialog.getByRole("button", { name: "OMP 준비", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "OMP 준비", exact: true })).toBeVisible()
})
