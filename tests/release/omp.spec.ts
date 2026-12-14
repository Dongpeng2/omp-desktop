import { createHash } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "../omp/environment"

async function digest(file: string) {
  const hash = createHash("sha256")
  for await (const part of createReadStream(file)) hash.update(part)
  return hash.digest("hex")
}

test("R02-AC2·3 공식 관리형 설치·기존 경로 업데이트·설정과 이전본 보존", async ({
  launch,
  home,
  agent,
  ompEnv,
}, info) => {
  test.setTimeout(600_000)
  const old = process.env.OMP_OLD_EXE
  if (!old)
    throw new Error(
      "Set OMP_OLD_EXE to the signed Windows 19.5.1 executable. Only a temporary copy is updated.",
    )
  const version = process.env.OMP_TARGET_VERSION
  const expected = process.env.OMP_TARGET_SHA256
  if (!version || !/^\d+\.\d+\.\d+$/.test(version) || !expected || !/^[a-f0-9]{64}$/.test(expected))
    throw new Error("Set OMP_TARGET_VERSION and OMP_TARGET_SHA256 from the verified x64 release.")
  const dir = join(home, "legacy")
  await mkdir(dir)
  const path = join(dir, "omp.exe")
  await copyFile(old, path)
  const original = await digest(path)
  expect(original).toBe("7e95de8455a0b620ec7e4d4ca8eb5328b6c160cdbe00c1d72417788d8bcb9761")
  const config = join(agent, "config.yml")
  const settings = await readFile(config, "utf8")
  const app = await launch("ko", {
    PATH: `${dir};${join(process.env.SystemRoot ?? "C:\\Windows", "system32")}`,
    PI_NO_TITLE: ompEnv.PI_NO_TITLE ?? "1",
  })
  const page = await app.firstWindow()
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  const dialog = page.getByRole("dialog")
  const click = (name: string) => dialog.getByRole("button", { name, exact: true }).click()
  await page.getByRole("button", { name: "OMP 준비" }).click()
  await expect(dialog).toContainText("19.5.1")
  await click("연결 확인")
  await expect(dialog).toContainText("RPC-UI v2")
  await click("업데이트 확인")
  await expect(
    dialog.getByRole("heading", {
      name: `업데이트 대상: 기존 설치본 · OMP ${version}`,
      exact: true,
    }),
  ).toBeVisible()
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  })
  await click("업데이트")
  await expect(dialog).toContainText("취소했습니다")
  expect(await digest(path)).toBe(original)
  expect(existsSync(join(home, "omp"))).toBe(false)
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })
  await click("관리형 설치 확인")
  await expect(
    dialog.getByRole("heading", { name: `설치 대상: 관리형 설치본 · OMP ${version}`, exact: true }),
  ).toBeVisible()
  await click("설치")
  const managed = join(home, "omp", version, "omp.exe")
  await expect(dialog).toContainText(`현재 선택: 관리형 설치본 · OMP ${version}`, {
    timeout: 300_000,
  })
  await expect(dialog).toContainText("RPC-UI v2")
  expect(await digest(path)).toBe(original)
  const target = await digest(managed)
  expect(target).toBe(expected)
  await click("연결 확인")
  await expect(dialog).toContainText(/현재 선택: 기존 설치본 · OMP 19\.5\.1/)
  await click("업데이트 확인")
  await expect(
    dialog.getByRole("heading", {
      name: `업데이트 대상: 기존 설치본 · OMP ${version}`,
      exact: true,
    }),
  ).toBeVisible()
  await click("업데이트")
  await expect(dialog).toContainText(`현재 선택: 기존 설치본 · OMP ${version}`, { timeout: 90_000 })
  await expect(dialog).toContainText("RPC-UI v2")
  expect(await digest(path)).toBe(target)
  const backups = (await readdir(dir)).filter((x) => x.endsWith(".bak.exe"))
  expect(backups).toHaveLength(1)
  expect(await digest(join(dir, backups[0] ?? ""))).toBe(original)
  expect(await readFile(config, "utf8")).toBe(settings)
  await page.screenshot({ path: info.outputPath("updated.png") })
})
