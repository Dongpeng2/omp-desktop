import { expect } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"

export async function typeShell(app: ElectronApplication, page: Page, text: string) {
  // Playwright는 뒤에 있는 창도 문서에 초점이 있는 것처럼 모사한다. 호스트는 이 입력을 거절한다.
  await page.bringToFront()
  const owner = await app.browserWindow(page)
  try {
    await expect.poll(() => owner.evaluate((win) => win.isFocused())).toBe(true)
  } finally {
    await owner.dispose()
  }
  const input = page.getByRole("tabpanel").locator("textarea.xterm-helper-textarea")
  await expect(input).toBeFocused()
  await page.keyboard.type(text)
}
