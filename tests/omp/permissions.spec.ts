import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, chooseFolder } from "./actions"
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
  await button(page, "OMP 준비").click()
  await button(page, "연결 확인").click()
  await answer(await prompt(app), "연결")
  await expect(page.getByRole("dialog")).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await chooseFolder(app, workspace)
  await button(page, "폴더 추가").click()
  const trust = await prompt(app, "이 폴더를 신뢰할까요?")
  await expect(field(trust, "프로젝트 경로")).toHaveText(workspace)
  expect(existsSync(marker)).toBe(false)
  await answer(trust, "폴더 신뢰", false)
  await expect(button(page, "폴더 추가")).toBeEnabled()
  await expect(page.getByRole("navigation")).not.toContainText("workspace")
  expect(existsSync(marker)).toBe(false)
  await button(page, "폴더 추가").click()
  await answer(await prompt(app), "폴더 신뢰")
  const mode = page.getByRole("combobox", { name: "프로젝트 권한" })
  await expect(mode).toHaveValue("always-ask")
  // OMP가 실제로 시작한 인수를 관찰한다. 이를 위해 프로젝트 확장을 실행하지 않는다.
  const launches = await app.evaluateHandle((_, cwd) => {
    const log: string[][] = []
    process
      .getBuiltinModule("node:diagnostics_channel")
      .subscribe("tracing:child_process.spawn:start", (value) => {
        const { process: child, options } = value as {
          process: import("node:child_process").ChildProcess
          options: { cwd?: string }
        }
        if (options.cwd === cwd && child.spawnargs.includes("--approval-mode")) {
          child.once("spawn", () => log.push(child.spawnargs.slice(1)))
        }
      })
    return log
  }, workspace)
  for (const next of ["write", "always-ask-cached", "yolo", "always-ask"]) {
    const current = await mode.inputValue()
    const option = await mode.locator(`option[value="${next}"]`).innerText()
    await mode.selectOption(next)
    const panel = await prompt(app, "이 프로젝트의 OMP 권한을 변경할까요?")
    await expect(field(panel, "프로젝트 경로")).toHaveText(workspace)
    await expect(field(panel, "현재 모드")).toHaveText(current)
    await expect(field(panel, "변경 후 모드")).toHaveText(next)
    await expect(field(panel, "선택한 옵션")).toHaveText(option)
    await expect(panel.getByRole("alertdialog")).toContainText(
      "운영체제 수준의 격리는 제공하지 않습니다.",
    )
    await answer(panel, "변경 후 연결")
    await expect(mode).toBeEnabled()
    await expect(mode).toHaveValue(next)
    expect(existsSync(marker)).toBe(false)
    const started = await launches.evaluate((log) => log.splice(0))
    expect(started).toHaveLength(1)
    expect(started[0]?.slice(0, 4)).toEqual(["--mode", "rpc-ui", "--approval-mode", next])
    expect(started[0]).toEqual(
      expect.arrayContaining([
        "--no-session",
        "--offline",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--config",
      ]),
    )
  }
  expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(prior))
})
