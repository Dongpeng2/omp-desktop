import { expect } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"

export async function prompt(app: ElectronApplication, title?: string | RegExp) {
  const main = await app.firstWindow()
  try {
    await expect.poll(() => app.windows().length, { timeout: 10000 }).toBe(2)
  } catch (error) {
    // 판정 뒤 한 번만 관찰한다. 제목·경로·본문과 진단 조회 자체의 오류는 기록하지 않는다.
    try {
      const state = { pages: app.windows().length, closed: main.isClosed() }
      const reads = [
        app.evaluate(({ BrowserWindow }) => {
          const all = BrowserWindow.getAllWindows()
          return {
            native: all.length,
            modal: all.filter((w) => w.isModal()).length,
            visible: all.filter((w) => w.isVisible()).length,
            minimized: all.some((w) => w.isMinimized()),
            focused: all.some((w) => w.isFocused()),
            disabled: all.some((w) => !w.isModal() && !w.isEnabled()),
          }
        }),
        main
          .locator(
            ".term-tabs [role=tab]:visible, .term-head select:disabled:visible, [role=alert]:visible, .term-status[role=status]:visible",
          )
          .evaluateAll((items) => ({
            tabs: items.filter((e) => e.matches("[role=tab]")).length,
            shellDisabled: items.some((e) => e.matches("select:disabled")),
            alerts: items.filter((e) => e.matches("[role=alert]")).length,
            status: items.some((e) => e.matches("[role=status]")),
          })),
      ].map((read) => read.then((result) => Object.assign(state, result)))
      const limit = Promise.withResolvers<void>()
      const timer = setTimeout(limit.resolve, 250)
      await Promise.race([Promise.allSettled(reads), limit.promise])
      clearTimeout(timer)
      console.error("확인창 대기 실패", state)
    } catch {
      // 관찰 실패로 원래의 확인창 오류를 가리지 않는다.
    }
    throw error
  }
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

// 별도 창을 띄우지 않고, 현재 확인창의 문서만 실제로 초점을 잃게 한다.
export async function leaveDocument(app: ElectronApplication, panel: Page) {
  const win = await app.browserWindow(panel)
  try {
    await app.evaluate(async ({ WebContentsView }, owner) => {
      const view = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      owner.contentView.addChildView(view)
      owner.once("closed", () => {
        if (!view.webContents.isDestroyed()) view.webContents.close()
      })
      view.setBounds({ x: 0, y: 0, width: 1, height: 1 })
      await view.webContents.loadURL("about:blank")
      view.webContents.focus()
    }, win)
  } finally {
    await win.dispose()
  }
}

export function field(panel: Page, label: string) {
  return panel
    .locator("dl > div")
    .filter({ has: panel.getByText(label, { exact: true }) })
    .locator("dd")
}

export async function answer(
  panel: Page,
  action: string,
  accept = true,
  beforeClick?: () => Promise<void>,
) {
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
    await beforeClick?.()
  }
  const closed = panel.waitForEvent("close")
  await Promise.race([(accept ? approve : cancel).click(), closed])
  await closed
}
