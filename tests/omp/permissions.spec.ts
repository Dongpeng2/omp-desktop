import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "./environment"

test("R02-AC5·6 미신뢰 시작 훅을 실행하지 않고 승인한 프로젝트만 실제 모드로 연결한다", async ({
  launch,
  workspace,
  ompEnv,
  agent,
}) => {
  const hook = join(workspace, ".omp", "extensions")
  const marker = join(workspace, "startup.txt")
  await mkdir(hook, { recursive: true })
  await writeFile(
    join(hook, "startup.ts"),
    `import {writeFileSync} from 'node:fs'
export default function(pi){pi.on('session_start',()=>{writeFileSync('startup.txt',process.argv[process.argv.indexOf('--approval-mode')+1])})}`,
  )
  const config = join(agent, "config.yml")
  const prior = await readFile(config, "utf8")
  const app = await launch("ko", ompEnv)
  const page = await app.firstWindow()
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  }, workspace)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  await button("OMP 준비").click()
  await button("연결 확인").click()
  await expect(page.getByRole("dialog")).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await button("폴더 추가").click()
  await expect(button("폴더 추가")).toBeEnabled()
  await expect(page.getByRole("navigation")).not.toContainText("workspace")
  expect(existsSync(marker)).toBe(false)
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await button("폴더 추가").click()
  const mode = page.getByRole("combobox", { name: "프로젝트 권한" })
  await expect(mode).toHaveValue("always-ask")
  for (const next of ["write", "always-ask-cached", "yolo", "always-ask"]) {
    await mode.selectOption(next)
    await expect(mode).toBeEnabled()
    await expect(mode).toHaveValue(next)
    expect(await readFile(marker, "utf8")).toBe(next)
  }
  expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(prior))
})
