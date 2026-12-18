import { createHash } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
import { expect, expectedRuntime, test, expectedVersion as version } from "../omp/environment"

const source = process.env.OMP_TEST_EXE
const releases: Record<string, string> = {
  "19.6.0": "691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3",
  "19.6.1": "1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107",
}
const sha256 = releases[version]

async function digest(path: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

// ompEnv가 PATH를 검색하기 전에 명시적인 시험 원본을 요구한다.
test.beforeAll(async () => {
  if (!source || !isAbsolute(source) || !sha256 || !process.env.OMP_TEST_VERSION)
    throw new Error("Set OMP_TEST_EXE and OMP_TEST_VERSION for the signed test release")
  expect(await digest(source)).toBe(sha256)
})

test("R02-AC2 빈 홈에서 승인한 관리형 설치본만 게시하고 연결한다", async ({
  launch,
  home,
  agent,
  ompEnv,
}, info) => {
  if (!source || !sha256) throw new Error("Missing signed test release")
  const managed = join(home, "omp", version, "omp.exe")
  const settings = () =>
    Promise.all(["config.yml", "models.yml"].map((name) => readFile(join(agent, name))))
  const before = await settings()
  const size = (await stat(source)).size
  const app = await launch("ko", {
    ...ompEnv,
    PATH: join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
  })
  const transport = await app.evaluateHandle(
    (_, release) => {
      const path = `https://github.com/can1357/oh-my-pi/releases/download/v${release.version}/omp-windows-x64.exe`
      const seen = { downloads: 0, unexpected: 0 }
      globalThis.fetch = async (url) => {
        if (String(url) === "https://api.github.com/repos/can1357/oh-my-pi/releases/latest")
          return Response.json({
            tag_name: `v${release.version}`,
            draft: false,
            prerelease: false,
            assets: [
              {
                name: "omp-windows-x64.exe",
                state: "uploaded",
                size: release.size,
                digest: `sha256:${release.sha256}`,
                browser_download_url: path,
              },
            ],
          })
        if (String(url) !== path || ++seen.downloads !== 1) {
          seen.unexpected++
          throw Error("Unexpected request")
        }
        return new Response(await process.getBuiltinModule("node:fs").openAsBlob(release.source))
      }
      return seen
    },
    { version, size, source, sha256 },
  )
  const page = await app.firstWindow()
  const dialog = page.getByRole("dialog")
  const click = (name: string) =>
    dialog
      .getByRole("region", { name: "설정 내용" })
      .getByRole("button", { name, exact: true })
      .click()
  await page.getByRole("button", { name: "OMP 준비" }).click()
  await expect(dialog).toContainText("설치본을 찾지 못했습니다.")
  await click("관리형 설치 확인")
  await expect(dialog).toContainText(`설치 대상: 관리형 설치본 · OMP ${version}`)
  await expect(dialog).toContainText("호환성 미검증")
  await expect(dialog).toContainText(managed)
  await page.screenshot({ path: info.outputPath("offer.png") })
  const owner = await app.browserWindow(page)
  const ready = await owner.evaluate((win) => ({
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    focused: win.isFocused(),
  }))
  await owner.dispose()
  expect(ready).toEqual({ visible: true, minimized: false, focused: true })
  await click("설치")
  const panel = await prompt(app, "OMP를 설치할까요?")
  await expect(field(panel, "출처")).toHaveText("can1357/oh-my-pi · GitHub Releases")
  await expect(field(panel, "설치 방식")).toHaveText("관리형 설치본")
  await expect(field(panel, "현재 버전")).toHaveText("선택 안 함")
  await expect(field(panel, "대상 버전")).toHaveText(version)
  await expect(field(panel, "대상 경로")).toHaveText(managed)
  await expect(field(panel, "파일 크기")).toHaveText(`${size.toLocaleString("ko-KR")} 바이트`)
  await expect(field(panel, "SHA-256")).toHaveText(sha256)
  await expect(panel.getByRole("alertdialog")).toContainText(
    "기존 설치본과 설정을 덮어쓰지 않고 별도로 설치합니다.",
  )
  await panel.screenshot({ path: info.outputPath("approve.png") })
  expect(await transport.jsonValue()).toEqual({ downloads: 0, unexpected: 0 })
  expect(existsSync(join(home, "omp"))).toBe(false)
  await answer(panel, "설치")
  const status = dialog.getByRole("status")
  const installing = status.filter({ hasText: /^설치…$/ })
  const readyStatus = status.filter({ hasText: /^연결 검증됨 · RPC-UI v2$/ })
  await expect(installing.or(readyStatus)).toBeVisible({ timeout: 5000 })
  await expect(readyStatus).toBeVisible()
  await expect(installing).toHaveCount(0)
  await expect(dialog.getByRole("alert")).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: "다시 검색", exact: true })).toBeEnabled()
  await expect(dialog).toContainText(`현재 선택: 관리형 설치본 · OMP ${version}`)
  await expect(dialog).toContainText(managed)
  await page.screenshot({ path: info.outputPath("selected.png") })
  await page.keyboard.press("Escape")
  await expect(page.getByRole("contentinfo")).toContainText(expectedRuntime)
  expect(await digest(managed)).toBe(sha256)
  expect(await settings()).toEqual(before)
  expect(await transport.jsonValue()).toEqual({ downloads: 1, unexpected: 0 })
  await transport.dispose()
})
