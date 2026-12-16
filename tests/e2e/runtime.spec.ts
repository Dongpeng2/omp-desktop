import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "./desktop"

test("R02-AC4 미설치·비호환에서 복구 경로를 제공하고 자동 설치하지 않는다", async ({
  launch,
  home,
}) => {
  const app = await launch()
  const page = await app.firstWindow()
  await page.getByRole("button", { name: "OMP 준비" }).click({ timeout: 3000 })
  await expect(page.getByRole("dialog")).toContainText("설치본을 찾지 못했습니다")
  const invalid = join(home, "other.exe")
  await writeFile(invalid, "not an executable")
  const choice = await app.evaluateHandle(({ dialog }, file) => {
    const calls = { count: 0 }
    dialog.showOpenDialog = async () => {
      calls.count++
      return { canceled: false, filePaths: [file] }
    }
    return calls
  }, invalid)
  await page.getByRole("button", { name: "다른 설치본 선택" }).click()
  const setup = page.getByRole("dialog")
  const checking = setup.getByRole("status").filter({ hasText: "연결 확인…" })
  const rejected = setup.getByRole("alert")
  await expect(checking.or(rejected.filter({ hasText: "서명" }))).toBeVisible()
  // 서명 검사 자체가 30초에 만료돼 같은 오류로 표시되기 전에 실제 거절을 확인한다.
  await expect(rejected).toContainText("서명", { timeout: 20000 })
  expect(await choice.jsonValue()).toEqual({ count: 1 })
  await choice.dispose()
  await expect(page.getByRole("button", { name: "관리형 설치 확인" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "다시 검색" })).toBeEnabled()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).not.toContainText("연결 확인")
})
