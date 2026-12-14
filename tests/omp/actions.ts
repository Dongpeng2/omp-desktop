import type { ElectronApplication, Page } from "playwright"
import { expect } from "./environment"

export async function dialogs(app: ElectronApplication, folder: string, accept = true) {
  await app.evaluate(
    ({ dialog }, input) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.folder] })
      dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
        Reflect.set(globalThis, "confirmation", options?.detail)
        return { response: input.accept ? 1 : 0, checkboxChecked: false }
      }
    },
    { folder, accept },
  )
}

export function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true })
}

export async function connect(app: ElectronApplication, folder: string) {
  const page = await app.firstWindow()
  await dialogs(app, folder)
  await button(page, "OMP 준비").click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "연결 확인", exact: true }).click()
  await expect(dialog).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await button(page, "폴더 열기").click()
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  return page
}
