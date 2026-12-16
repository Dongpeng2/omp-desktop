import type { ElectronApplication, Locator, Page } from "playwright"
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

// 승인 전 확인·취소와 구분한다. 기동, 상태 요청, 종료에는 각자의 RPC 기한이 있다.
export async function expectConnected(dialog: Locator) {
  const started = performance.now()
  const elapsed = () => performance.now() - started
  const status = dialog.getByRole("status")
  const checking = status.filter({ hasText: /^연결 확인…$/ })
  const connected = status.filter({ hasText: /^연결 검증됨 · RPC-UI v2$/ })
  await expect(checking.or(connected)).toBeVisible({ timeout: 5000 })
  expect(elapsed()).toBeLessThan(5000)
  const remaining = () => Math.max(1, 45_000 - elapsed())
  await expect(dialog.getByRole("button", { name: "다시 검색", exact: true })).toBeEnabled({
    timeout: remaining(),
  })
  expect(await dialog.getByRole("alert").count()).toBe(0)
  expect(await checking.count()).toBe(0)
  await expect(connected).toBeVisible({ timeout: remaining() })
  expect(elapsed()).toBeLessThan(45_000)
}

export async function connect(app: ElectronApplication, folder: string) {
  const page = await app.firstWindow()
  await chooseFolder(app, folder)
  await button(page, "OMP 준비").click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "연결 확인", exact: true }).click()
  await answer(await prompt(app, "이 설치본으로 OMP에 연결할까요?"), "연결")
  await expectConnected(dialog)
  await page.keyboard.press("Escape")
  await button(page, "폴더 열기").click()
  await answer(await prompt(app, "이 폴더를 신뢰할까요?"), "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  return page
}
