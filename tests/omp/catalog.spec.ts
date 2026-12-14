import { randomUUID } from "node:crypto"
import { readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, prompt } from "../e2e/consent"
import { button, chooseFolder, connect } from "./actions"
import { expect, test } from "./environment"

test("R11-AC1 로그인 후보와 실제 사용 가능한 로컬 모델을 분리해 조회한다", async ({
  launch,
  workspace,
  ompEnv,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await connect(app, workspace)
  await button(page, "설정").click()
  await button(page, "제공자·모델").click({ timeout: 3000 })
  const dialog = page.getByRole("dialog")
  await button(page, "목록 조회").click()
  await expect(dialog).toContainText("openai-codex")
  await expect(dialog).toContainText("Alpha")
  await page.screenshot({ path: info.outputPath("catalog.png") })
})

test("R11-AC1 기본 모델이 없어도 관리 전용으로 열고 설정과 전송 차단을 유지한다", async ({
  launch,
  agent,
  workspace,
  ompEnv,
}) => {
  const config = join(agent, "config.yml")
  const original = JSON.stringify({ mcp: { shared: false } })
  await writeFile(config, original)
  await unlink(join(agent, "models.yml"))
  const app = await launch("ko", { ...ompEnv, OPENAI_BASE_URL: "http://127.0.0.1:1/v1" })
  const page = await app.firstWindow()
  await button(page, "OMP 준비").click()
  await button(page, "연결 확인").click()
  await answer(await prompt(app), "연결")
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText("관리 전용 · 기본 모델을 확인할 수 없습니다.", {
    timeout: 12000,
  })
  await button(page, "제공자·모델").click()
  await button(page, "목록 조회").click()
  await expect(dialog).toContainText("사용 가능한 모델 후보가 없습니다.")
  await expect(dialog).toContainText("openai-codex")
  await page.keyboard.press("Escape")
  await chooseFolder(app, workspace)
  await button(page, "폴더 열기").click()
  await answer(await prompt(app), "폴더 신뢰")
  await expect(button(page, "Local 세션 시작")).toBeDisabled()
  expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(original))
})

test("R11-AC1 역할과 모델 파일이 없어도 후보가 있으면 관리 연결을 대화 연결로 쓰지 않는다", async ({
  launch,
  agent,
  workspace,
  ompEnv,
}) => {
  const config = join(agent, "config.yml")
  const original = JSON.stringify({ mcp: { shared: false } })
  await writeFile(config, original)
  await unlink(join(agent, "models.yml"))
  const app = await launch("ko", {
    ...ompEnv,
    OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    OPENAI_API_KEY: `local-test-${randomUUID()}`,
  })
  const page = await connect(app, workspace)
  await expect(button(page, "Local 세션 시작")).toBeEnabled()
  expect(JSON.parse(await readFile(config, "utf8"))).toEqual(JSON.parse(original))
})
