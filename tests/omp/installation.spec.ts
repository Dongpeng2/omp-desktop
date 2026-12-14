import { realpath, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button } from "./actions"
import { expect, expectedRuntime, expectedVersion, test } from "./environment"

test("R02-AC1 서명된 기존 설치본으로 실제 RPC-UI를 확인하고 선택을 복원한다", async ({
  launch,
  ompEnv,
}, info) => {
  const app = await launch("ko", ompEnv)
  const page = await app.firstWindow()
  await page.getByRole("button", { name: "OMP 준비" }).click({ timeout: 3000 })
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText(`기존 설치본 · OMP ${expectedVersion}`)
  const exe = await realpath(join(ompEnv.PATH?.split(";")[0] ?? "", "omp.exe"))
  await button(page, "연결 확인").click()
  const panel = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
  await expect(field(panel, "출처")).toHaveText("서명된 로컬 실행 파일")
  await expect(field(panel, "설치 방식")).toHaveText("기존 설치본")
  await expect(field(panel, "현재 버전")).toHaveText("선택 안 함")
  await expect(field(panel, "대상 버전")).toHaveText(expectedVersion)
  expect(await field(panel, "대상 경로").textContent()).toBe(exe)
  await expect(field(panel, "SHA-256")).toHaveText(/^[a-f0-9]{64}$/)
  await expect(panel.getByRole("alertdialog")).toContainText("기존 OMP 설정과 인증을 사용합니다.")
  await answer(panel, "연결", false)
  await expect(dialog).toContainText("취소했습니다.")
  await expect(dialog).not.toContainText("RPC-UI v2")
  await button(page, "연결 확인").click()
  await answer(await prompt(app), "연결")
  await expect(dialog).toContainText("RPC-UI v2")
  await page.screenshot({ path: info.outputPath("connected.png") })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  const next = await (await launch("ko", ompEnv)).firstWindow()
  await expect(next.getByRole("contentinfo")).toContainText(expectedRuntime)
  await expect(
    next.getByRole("contentinfo").getByRole("button", { name: expectedRuntime }),
  ).toHaveAttribute("title", "OMP 준비 · RPC-UI v2")
})

test("R02-AC4 직접 선택과 재시작에서 서명 실패와 프로필 차단을 구별한다", async ({
  launch,
  ompEnv,
  agent,
}, info) => {
  const dotenv = join(agent, ".env")
  await writeFile(dotenv, "TEST_SETTING=1")
  const app = await launch("ko", ompEnv)
  const page = await app.firstWindow()
  await button(page, "OMP 준비").click()
  const dialog = page.getByRole("dialog")
  await button(page, "연결 확인").click()
  await answer(await prompt(app), "연결")
  const error = dialog.getByRole("alert")
  await expect(error).toContainText("프로필")
  await expect(error).not.toContainText("서명")
  await unlink(dotenv)
  await button(page, "연결 확인").click()
  await answer(await prompt(app), "연결")
  await expect(dialog).toContainText("RPC-UI v2")
  await writeFile(dotenv, "TEST_SETTING=1")
  const next = await (await launch("ko", ompEnv)).firstWindow()
  await button(next, "OMP 준비").click()
  await expect(next.getByRole("dialog")).toContainText("프로필")
  await expect(next.getByRole("dialog")).not.toContainText("연결 검증됨")
  await next.screenshot({ path: info.outputPath("blocked-profile.png") })
})
