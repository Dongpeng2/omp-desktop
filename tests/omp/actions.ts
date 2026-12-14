import type { ElectronApplication, Page } from "playwright"
import { answer, prompt } from "../e2e/consent"
import { expect } from "./environment"

export async function chooseFolder(app: ElectronApplication, folder: string) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, folder)
}

export function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true })
}

export async function create(page: Page, name: string) {
  await button(page, "Local 세션 시작").click()
  await expect(page.getByRole("main")).toContainText("vllm/alpha")
  await button(page, "새 세션 메뉴").click()
  await page.getByRole("menuitem", { name: "이름 변경", exact: true }).click()
  const field = page.getByRole("textbox", { name: "세션 이름" })
  await field.fill(name)
  await field.press("Enter")
  await expect(button(page, name)).toHaveAttribute("aria-current", "true")
}

export async function connect(app: ElectronApplication, folder: string) {
  const page = await app.firstWindow()
  await chooseFolder(app, folder)
  await button(page, "OMP 준비").click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "연결 확인", exact: true }).click()
  await answer(await prompt(app, "이 설치본으로 OMP에 연결할까요?"), "연결")
  await expect(dialog).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await button(page, "폴더 열기").click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  return page
}
