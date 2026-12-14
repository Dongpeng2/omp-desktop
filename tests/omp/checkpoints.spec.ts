import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { button, connect } from "./actions"
import { expect, test } from "./environment"

for (const denied of [false, true]) {
  test(
    denied
      ? "R10-AC1 앱 데이터 안에 있는 작업 위치는 보호 경계 중첩으로 거부한다"
      : "R10-AC1·2 연결한 실제 세션의 변경 패널을 키보드로 다시 확인한다",
    async ({ launch, workspace, ompEnv }, info) => {
      test.setTimeout(125000)
      const safe = denied
        ? undefined
        : await mkdtemp(join(await realpath(tmpdir()), "omp-restore-work-"))
      try {
        const app = await launch("ko", ompEnv)
        const page = await connect(app, safe ?? workspace)
        await button(page, "Local 세션 시작").click()
        await expect(page.getByRole("main")).toContainText("vllm/alpha")
        const tools = button(page, "오른쪽 패널")
        if ((await tools.getAttribute("aria-pressed")) === "false") await tools.click()
        await page.getByRole("tab", { name: "변경 사항" }).click()
        const panel = page.getByRole("tabpanel", { name: "변경 사항" })
        await page.screenshot({ path: info.outputPath("checkpoints-opening.png") })
        if (denied) {
          await expect(panel.getByRole("alert")).toContainText("작업 폴더 접근 권한")
          await expect(panel.getByRole("button", { name: "복원", exact: true })).toHaveCount(0)
          await page.screenshot({ path: info.outputPath("checkpoints-overlap.png") })
          return
        }
        await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
        await expect(panel.getByRole("button", { name: "새로 고침" })).toBeEnabled()
        await panel.getByRole("button", { name: "새로 고침" }).press("Enter")
        await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
        await page.screenshot({ path: info.outputPath("checkpoints-empty.png") })
        const mode = panel.getByRole("combobox", { name: "기록 범위" })
        await mode.selectOption("workspace")
        await expect(panel).toContainText("확인할 작업이 없습니다.")
        await page.screenshot({ path: info.outputPath("checkpoints-workspace.png") })
        await mode.selectOption("session")
        await expect(panel).toContainText("이 세션에 체크포인트가 없습니다.")
        await app.close()
      } finally {
        if (safe) await rm(safe, { recursive: true, force: true, maxRetries: 5 })
      }
    },
  )
}
