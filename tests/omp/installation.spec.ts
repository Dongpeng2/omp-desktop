import { readFile, realpath, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { button, connect, expectConnected } from "./actions"
import { expect, test } from "./chat-fixture"
import { expectedRuntime, expectedVersion } from "./environment"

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
  await expectConnected(dialog)
  await page.screenshot({ path: info.outputPath("connected.png") })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  const next = await (await launch("ko", ompEnv)).firstWindow()
  await expect(next.getByRole("contentinfo")).toContainText(expectedRuntime)
  await expect(
    next.getByRole("contentinfo").getByRole("button", { name: expectedRuntime }),
  ).toHaveAttribute("title", "OMP 준비 · RPC-UI v2")
})

test("R02-AC1·3 / AT02 실제 응답 중 교체를 보류하고 완료 후 거절해도 연결과 설정을 유지한다", async ({
  launch,
  ompEnv,
  agent,
  project,
  chat,
}, info) => {
  const config = join(agent, "config.yml")
  const models = join(agent, "models.yml")
  const saved = await Promise.all([readFile(config), readFile(models)])
  const app = await launch("ko", ompEnv)
  // 실제 릴리스나 실행 파일 대신 제안 메타데이터만 제공한다. 다운로드 시도 자체가 실패다.
  const downloads = await app.evaluateHandle(() => {
    const attempts: string[] = []
    globalThis.fetch = async (url) => {
      if (String(url) !== "https://api.github.com/repos/can1357/oh-my-pi/releases/latest") {
        attempts.push(String(url))
        throw Error("unexpected download")
      }
      return Response.json({
        tag_name: "v19.6.2",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "omp-windows-x64.exe",
            state: "uploaded",
            size: 1000,
            digest: `sha256:${"a".repeat(64)}`,
            browser_download_url:
              "https://github.com/can1357/oh-my-pi/releases/download/v19.6.2/omp-windows-x64.exe",
          },
        ],
      })
    }
    return attempts
  })
  const page = await connect(app, project)
  await button(page, "Local 세션 시작").click()
  const input = page.getByRole("textbox", { name: "메시지", exact: true })
  await input.fill("연결 유지 확인")
  await button(page, "전송").click()
  await expect.poll(() => chat.calls.length).toBe(1)
  chat.chunk(0, "응답 시작")
  const history = page.getByRole("region", { name: "대화 이력" })
  await expect(history).toContainText("응답 시작")
  const dialog = page.getByRole("dialog")
  async function review() {
    await button(page, expectedRuntime).click()
    await button(page, "업데이트 확인").click()
    await expect(dialog).toContainText(`기존 설치본 · OMP ${expectedVersion}`)
    await expect(dialog).toContainText("업데이트 대상: 기존 설치본 · OMP 19.6.2")
    await expect(dialog).toContainText("호환성 미검증")
    await dialog
      .getByRole("region", { name: "설정 내용" })
      .getByRole("button", {
        name: "업데이트",
        exact: true,
      })
      .click()
  }
  await review()
  await expect(dialog.getByRole("alert")).toContainText("사용 중입니다")
  await dialog.screenshot({ path: info.outputPath("deferred.png") })
  await page.keyboard.press("Escape")
  chat.finish(0, " 및 완료")
  await expect(history).toContainText("응답 시작 및 완료")
  await expect(button(page, "전송")).toBeVisible()
  await review()
  const panel = await prompt(app, "OMP를 업데이트할까요?")
  await expect(field(panel, "현재 버전")).toHaveText(expectedVersion)
  await expect(field(panel, "대상 버전")).toHaveText("19.6.2")
  await panel.screenshot({ path: info.outputPath("replacement.png") })
  await answer(panel, "업데이트", false)
  await expect(dialog).toContainText("현재 선택을 유지합니다")
  await page.keyboard.press("Escape")
  await input.fill("거절 후 재사용")
  await button(page, "전송").click()
  await expect.poll(() => chat.calls.length).toBe(2)
  chat.finish(1, "같은 연결에서 완료")
  await expect(history).toContainText("같은 연결에서 완료")
  await expect(button(page, expectedRuntime)).toBeVisible()
  expect(await downloads.jsonValue()).toEqual([])
  expect(await Promise.all([readFile(config), readFile(models)])).toEqual(saved)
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
  await expectConnected(dialog)
  await writeFile(dotenv, "TEST_SETTING=1")
  const next = await (await launch("ko", ompEnv)).firstWindow()
  await button(next, "OMP 준비").click()
  await expect(next.getByRole("dialog")).toContainText("프로필")
  await expect(next.getByRole("dialog")).not.toContainText("연결 검증됨")
  await next.screenshot({ path: info.outputPath("blocked-profile.png") })
})
