import { expect, test } from "./environment"

test("R02-AC1 서명된 기존 설치본으로 실제 RPC-UI를 확인하고 선택을 복원한다", async ({
  launch,
  ompEnv,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await app.firstWindow()
  await page.getByRole("button", { name: "OMP 준비" }).click({ timeout: 3000 })
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText("19.6.0")
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await dialog.getByRole("button", { name: "연결 확인", exact: true }).click()
  await expect(dialog).toContainText("RPC-UI v2")
  await page.screenshot({ path: info.outputPath("connected.png") })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).toContainText("19.6.0")
  const next = await (await launch("ko", ompEnv)).firstWindow()
  await expect(next.getByRole("contentinfo")).toContainText("19.6.0")
})
