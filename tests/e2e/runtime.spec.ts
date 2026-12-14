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
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, invalid)
  await page.getByRole("button", { name: "다른 설치본 선택" }).click()
  await expect(page.getByRole("alert")).toContainText("서명")
  await expect(page.getByRole("button", { name: "관리형 설치 확인" })).toBeEnabled()
  await expect(page.getByRole("button", { name: "다시 검색" })).toBeEnabled()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).not.toContainText("연결 확인")
})
