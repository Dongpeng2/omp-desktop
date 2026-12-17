import { expect } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"

export async function prompt(app: ElectronApplication, title?: string | RegExp) {
  const main = await app.firstWindow()
  await expect.poll(() => app.windows().length, { timeout: 10000 }).toBe(2)
  const panel = app.windows().find((page) => page !== main)
  if (!panel) throw Error("Missing confirmation window")
  const win = await app.browserWindow(panel)
  const parent = await app.browserWindow(main)
  try {
    expect(
      await win.evaluate(
        (child, owner) => child.isModal() && child.getParentWindow() === owner,
        parent,
      ),
    ).toBe(true)
  } finally {
    await win.dispose()
    await parent.dispose()
  }
  await expect(panel.getByRole("alertdialog")).toBeVisible()
  if (title) await expect(panel.getByRole("heading", { level: 1 })).toHaveText(title)
  return panel
}

export function field(panel: Page, label: string) {
  return panel
    .locator("dl > div")
    .filter({ has: panel.getByText(label, { exact: true }) })
    .locator("dd")
}

export async function answer(panel: Page, action: string, accept = true) {
  const approve = panel.getByRole("button", { name: action, exact: true })
  const cancel = panel.getByRole("button", { name: /^(취소|Cancel)$/ })
  await expect(approve).toBeVisible()
  await expect(cancel).toBeVisible()
  if (accept) {
    // 문서가 전면인 것처럼 모사돼도 실제 승인창은 다른 창 뒤에 있을 수 있다.
    await panel.bringToFront()
    // 내용은 네이티브 창이 표시되기 전부터 렌더된다. 초점 초기화보다 먼저 End를 보내지 않는다.
    await expect
      .poll(() => panel.evaluate(() => document.hasFocus() && !document.hidden))
      .toBe(true)
    const details = panel.locator("main")
    if (await details.evaluate((el) => el.scrollHeight > el.clientHeight)) {
      await details.press("End")
      await expect
        .poll(() => details.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
        .toBeLessThanOrEqual(1)
    }
    await expect(approve).toBeEnabled()
  }
  const closed = panel.waitForEvent("close")
  await Promise.race([(accept ? approve : cancel).click(), closed])
  await closed
}
