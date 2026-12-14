import { mkdir, rename } from "node:fs/promises"
import { join } from "node:path"
import { chooseFolder } from "../omp/actions"
import { answer, field, prompt } from "./consent"
import { expect, test } from "./desktop"

test("R02-AC5 신뢰 확인 중 같은 경로의 폴더가 바뀌면 승인해도 등록하지 않는다", async ({
  home,
  launch,
}) => {
  const folder = join(home, `한글  project-${"long-".repeat(15)}`)
  await mkdir(folder)
  const app = await launch("en")
  const page = await app.firstWindow()
  await chooseFolder(app, folder)
  await page.getByRole("button", { name: "Add folder", exact: true }).click()
  const panel = await prompt(app, "Trust this folder?")
  expect(await field(panel, "Project path").textContent()).toBe(folder)
  await expect(panel.locator("p")).toContainText("Their access is not confined to this folder.")
  await rename(folder, join(home, "original"))
  await mkdir(folder)
  await answer(panel, "Trust folder")
  await expect(page.getByRole("alert")).toContainText(
    "The project changed. Select the folder again.",
  )
  const result = await page.evaluate(() => window.desktop.project.list())
  expect(result.ok && result.data.projects).toEqual([])
})

test("R02-AC5·6 취소·승인·권한 연결 실패·재시작·폴더 교체와 철회 시 신뢰 분리", async ({
  home,
  launch,
}, info) => {
  const folder = join(home, "trial-project")
  await mkdir(folder)
  let app = await launch()
  let page = await app.firstWindow()
  await chooseFolder(app, folder)
  const add = page.getByRole("button", { name: "폴더 추가", exact: true })
  await add.click({ timeout: 2500 })
  const trust = await prompt(app, "이 폴더를 신뢰할까요?")
  expect(await field(trust, "프로젝트 경로").textContent()).toBe(folder)
  for (const scope of [
    "설정",
    "확장",
    "MCP",
    "도구",
    "명령",
    "Git 훅",
    "사용자 권한",
    "이 폴더에만 한정되지 않습니다",
  ]) {
    await expect(trust.locator("p")).toContainText(scope)
  }
  await answer(trust, "폴더 신뢰", false)
  await expect(add).toBeEnabled()
  await expect(page.getByRole("navigation")).not.toContainText("trial-project")
  await add.click()
  const retry = await prompt(app, "이 폴더를 신뢰할까요?")
  await expect(field(retry, "프로젝트 경로")).toHaveText(folder)
  await answer(retry, "폴더 신뢰")
  await expect(page.getByRole("combobox", { name: "프로젝트 권한" })).toHaveValue("always-ask")
  await expect(page.getByRole("navigation")).toContainText("trial-project")
  await page.screenshot({ path: info.outputPath("trusted.png") })
  await page.getByRole("combobox", { name: "프로젝트 권한" }).selectOption("write")
  const permission = await prompt(app, "이 프로젝트의 OMP 권한을 변경할까요?")
  await expect(field(permission, "프로젝트 경로")).toHaveText(folder)
  await expect(field(permission, "현재 모드")).toHaveText("always-ask")
  await expect(field(permission, "변경 후 모드")).toHaveText("write")
  await expect(field(permission, "선택한 옵션")).toHaveText("쓰기 자동 승인")
  for (const risk of [
    "읽기와 쓰기는 자동 승인",
    "새 연결",
    "명령 실행",
    "도구",
    "기억한 승인",
    "예외",
    "운영체제 수준의 격리",
  ]) {
    await expect(permission.locator("p")).toContainText(risk)
  }
  await answer(permission, "변경 후 연결")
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
  await chooseFolder(app, folder)
  await page.getByRole("button", { name: "폴더 추가", exact: true }).click()
  const replacement = await prompt(app, "이 폴더를 신뢰할까요?")
  await expect(field(replacement, "프로젝트 경로")).toHaveText(folder)
  await answer(replacement, "폴더 신뢰")
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const reply = await window.desktop.project.list()
        return reply.ok ? reply.data.selectedProjectId : undefined
      }),
    )
    .not.toBe(first)
  await page.getByRole("button", { name: "신뢰 철회" }).click()
  const revoke = await prompt(app, "프로젝트 신뢰를 철회할까요?")
  await expect(field(revoke, "프로젝트 경로")).toHaveText(folder)
  for (const effect of ["실행을 차단", "always-ask", "세션과 파일은 유지"]) {
    await expect(revoke.locator("p")).toContainText(effect)
  }
  await answer(revoke, "철회")
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const reply = await window.desktop.project.list()
        return reply.ok && reply.data.projects.some((p) => p.trusted)
      }),
    )
    .toBe(false)
  await expect(page.getByRole("navigation")).toContainText("신뢰 필요")
})
