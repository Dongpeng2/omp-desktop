import { mkdir, rename } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "./desktop"

test("R02-AC5 취소·승인·재시작·폴더 교체와 철회 시 신뢰 분리", async ({ home, launch }, info) => {
  const folder = join(home, "trial-project")
  await mkdir(folder)
  let app = await launch()
  let page = await app.firstWindow()
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    dialog.showMessageBox = async (_window, options?: Electron.MessageBoxOptions) => {
      Reflect.set(globalThis, "trustPrompt", options?.detail)
      return { response: 0, checkboxChecked: false }
    }
  }, folder)
  const add = page.getByRole("button", { name: "폴더 추가", exact: true })
  await add.click({ timeout: 2500 })
  await expect
    .poll(() => app.evaluate(() => Reflect.get(globalThis, "trustPrompt")))
    .toContain(folder)
  const prompt = await app.evaluate(() => Reflect.get(globalThis, "trustPrompt"))
  for (const scope of ["설정", "확장", "MCP", "명령"]) expect(prompt).toContain(scope)
  await expect(page.getByRole("navigation")).not.toContainText("trial-project")
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await add.click()
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  await expect(page.getByRole("navigation")).toContainText("trial-project")
  await page.screenshot({ path: info.outputPath("trusted.png") })
  await page.getByRole("combobox", { name: "프로젝트 권한" }).selectOption("write")
  await expect(page.getByRole("alert")).toContainText("연결")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  const report = await page.evaluate(() => window.desktop.app.diagnostics({ action: "view" }))
  expect(report.ok && report.data.report).toContain("미설치")
  const first = await page.evaluate(async () => {
    const reply = await window.desktop.project.list()
    return reply.ok ? reply.data.selectedProjectId : undefined
  })
  expect(first).toBeTruthy()
  app = await launch()
  page = await app.firstWindow()
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  await rename(folder, join(home, "old-project"))
  await mkdir(folder)
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  }, folder)
  await page.getByRole("button", { name: "폴더 추가", exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const reply = await window.desktop.project.list()
        return reply.ok ? reply.data.selectedProjectId : undefined
      }),
    )
    .not.toBe(first)
  await page.getByRole("button", { name: "신뢰 철회" }).click()
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const reply = await window.desktop.project.list()
        return reply.ok && reply.data.projects.some((p) => p.trusted)
      }),
    )
    .toBe(false)
})
