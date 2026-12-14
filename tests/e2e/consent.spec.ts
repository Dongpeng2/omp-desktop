import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { ElectronApplication } from "playwright"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

async function picker(app: ElectronApplication, path: string) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, path)
}

test("R02-AC5 실제 소유 창의 신뢰 대상과 취소 기본값, 명시적 승인", async ({ launch, home }) => {
  const folder = join(home, "한글 & Trial", "e\u0301".repeat(24))
  await mkdir(folder, { recursive: true })
  const app = await launch()
  const page = await app.firstWindow()
  await picker(app, folder)
  const open = page.getByRole("button", { name: "폴더 열기", exact: true })
  await open.click()
  const panel = await prompt(app, "이 폴더를 신뢰할까요?")
  const cancel = panel.getByRole("button", { name: "취소" })
  const allow = panel.getByRole("button", { name: "폴더 신뢰" })
  await expect(cancel).toBeFocused()
  await expect(allow).toBeDisabled()
  await expect(field(panel, "프로젝트 경로")).toHaveText(folder)
  await expect(panel.getByRole("alertdialog")).toContainText("MCP")
  const closed = panel.waitForEvent("close")
  await Promise.race([panel.keyboard.down("Enter"), closed])
  await closed
  await expect(open).toBeEnabled()
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveCount(0)
  // 설치 준비처럼 닫기를 거부한 창에서도 새 승인을 받을 수 있어야 한다.
  const owner = await app.browserWindow(page)
  await owner.evaluate((win) => {
    win.prependOnceListener("close", (event: Electron.Event) => event.preventDefault())
    win.close()
  })
  expect(await owner.evaluate((win) => win.isVisible())).toBe(true)
  await owner.evaluate((win) => win.close())
  await expect.poll(() => owner.evaluate((win) => win.isVisible())).toBe(false)
  await app.evaluate(({ app }) => {
    app.emit("second-instance", {}, [], "", {})
  })
  await expect.poll(() => owner.evaluate((win) => win.isVisible())).toBe(true)
  await owner.dispose()
  await open.click()
  const second = await prompt(app)
  await answer(second, "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
})

test("R02-AC5 승인창이 일반 브리지를 노출하지 않고 중복 요청·재로드·자식 종료 시 허가하지 않는다", async ({
  launch,
  home,
}) => {
  const app = await launch()
  const page = await app.firstWindow()
  const folder = join(home, "원본")
  await mkdir(folder)
  await picker(app, folder)
  const open = page.getByRole("button", { name: "폴더 열기", exact: true })
  await open.click()
  const panel = await prompt(app)
  expect(
    await panel.evaluate(() => ["desktop", "require", "process"].some((key) => key in window)),
  ).toBe(false)
  const win = await app.browserWindow(panel)
  expect(
    await win.evaluate((child) => {
      const wc = child.webContents
      const caller = child.getParentWindow()?.webContents
      return (
        wc.session !== caller?.session &&
        !wc.session.isPersistent() &&
        wc.getOSProcessId() !== caller?.getOSProcessId()
      )
    }),
  ).toBe(true)
  expect(await page.evaluate(() => window.desktop.project.pick())).toMatchObject({
    ok: false,
    error: { code: "busy" },
  })
  await expect(panel.getByRole("button", { name: "폴더 신뢰" })).toBeEnabled()
  const interrupted = panel.waitForEvent("close")
  await win.evaluate((child) => child.destroy())
  await interrupted
  await expect(open).toBeEnabled()
  await open.click()
  const next = await prompt(app)
  const closed = next.waitForEvent("close")
  await page.reload()
  await closed
  await expect(open).toBeEnabled()
  const projects = await page.evaluate(() => window.desktop.project.list())
  expect(projects).toMatchObject({ ok: true, data: { projects: [] } })
})

test("R02-AC5 키보드 순환·Esc 취소와 새 조작으로만 승인", async ({ launch, home }) => {
  const app = await launch("en")
  const page = await app.firstWindow()
  const path = join(home, "important")
  await mkdir(path)
  await picker(app, path)
  const add = page.getByRole("button", { name: "Add folder", exact: true })
  await add.click()
  const panel = await prompt(app, "Trust this folder?")
  await expect(panel.getByRole("button", { name: "Cancel" })).toBeFocused()
  const allow = panel.getByRole("button", { name: "Trust folder" })
  await expect(allow).toBeEnabled()
  await panel.keyboard.press("Tab")
  await expect(allow).toBeFocused()
  await panel.keyboard.press("Tab")
  await expect(panel.getByRole("button", { name: "Close" })).toBeFocused()
  await panel.keyboard.press("Shift+Tab")
  await expect(allow).toBeFocused()
  const closed = panel.waitForEvent("close")
  await Promise.race([panel.keyboard.down("Escape"), closed])
  await closed
  await expect(add).toBeEnabled()
  await add.click()
  const next = await prompt(app)
  const action = next.getByRole("button", { name: "Trust folder" })
  await expect(action).toBeEnabled()
  await next.keyboard.press("Tab")
  await expect(action).toBeFocused()
  const accepted = next.waitForEvent("close")
  await Promise.race([next.keyboard.down("Space"), accepted])
  await accepted
  await expect(page.getByRole("navigation").getByText("important", { exact: true })).toBeVisible()
})
