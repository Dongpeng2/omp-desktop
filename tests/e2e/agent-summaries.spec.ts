import { expect, test } from "./desktop"

for (const ko of [true, false])
  test(`R06-AC5 연결 전에는 먼저 신뢰와 연결을 안내한다 (${ko ? "한국어" : "영어"})`, async ({
    launch,
  }, info) => {
    const app = await launch(ko ? "ko" : "en", {}, ko ? 1 : 1.5)
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, nativeTheme }, ko) => {
      nativeTheme.themeSource = ko ? "light" : "dark"
      if (!ko) BrowserWindow.getAllWindows()[0]?.setSize(640, 440)
    }, ko)
    await page.getByRole("button", { name: ko ? "설정" : "Settings", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: ko ? "설정" : "Settings", exact: true })
    const search = dialog.getByRole("searchbox")
    await expect(search).toBeFocused()
    await dialog.screenshot({ path: info.outputPath("general.png") })
    await search.fill(ko ? "에이전트" : "agents")
    const agents = dialog.getByRole("button", { name: ko ? "에이전트" : "Agents", exact: true })
    await expect(agents).toBeVisible()
    await search.press("Enter")
    await expect(agents).toHaveAttribute("aria-current", "page")
    const action = dialog.getByRole("button", {
      name: ko ? "에이전트 정의 확인" : "Check agent definitions",
      exact: true,
    })
    await expect(action).toBeDisabled()
    await expect(dialog.getByText(ko ? /신뢰한 폴더/ : /trusted folder/)).toBeVisible()
    await expect(
      dialog.getByRole("button", { name: ko ? "닫기" : "Close", exact: true }),
    ).toBeInViewport({ ratio: 1 })
    await dialog.screenshot({ path: info.outputPath("agents-disconnected.png") })
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
