import { createHash } from "node:crypto"
import { createReadStream, existsSync } from "node:fs"
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { answer, field, prompt } from "../e2e/consent"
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
  const updates = page.getByRole("button", { name: "OMP 업데이트 사용 가능", exact: true })
  await expect(updates).toHaveCount(0)
  const dialog = page.getByRole("dialog")
  const content = dialog.getByRole("region", { name: "설정 내용" })
  const click = (name: string) => content.getByRole("button", { name, exact: true }).click()
  const managed = join(home, "omp", version, "omp.exe")
  const review = async (action: "설치" | "업데이트") => {
    const replacing = action === "업데이트"
    await click(action)
    const panel = await prompt(app, `OMP를 ${action}할까요?`)
    await expect(field(panel, "출처")).toHaveText("can1357/oh-my-pi · GitHub Releases")
    await expect(field(panel, "설치 방식")).toHaveText(replacing ? "기존 설치본" : "관리형 설치본")
    await expect(field(panel, "현재 버전")).toHaveText("19.5.1")
    await expect(field(panel, "대상 버전")).toHaveText(version)
    if (!replacing) expect(await field(panel, "현재 경로").textContent()).toBe(path)
    expect(await field(panel, "대상 경로").textContent()).toBe(replacing ? path : managed)
    expect(await field(panel, "SHA-256").textContent()).toBe(expected)
    await expect(field(panel, "파일 크기")).toHaveText(/^[1-9]\d{0,2}(,\d{3})+ 바이트$/)
    await expect(panel.getByRole("alertdialog")).toContainText(
      replacing
        ? "이전 파일을 보관하고 선택한 경로의 실행 파일만 교체합니다."
        : "기존 설치본과 설정을 덮어쓰지 않고 별도로 설치합니다.",
    )
    await expect(panel.getByRole("alertdialog")).toContainText(
      "승인하면 열려 있는 세션의 연결을 끊고",
    )
    await expect(panel.getByRole("alertdialog")).toContainText("서명과 무결성, RPC-UI 연결")
    return panel
  }
  await page.getByRole("button", { name: "OMP 준비" }).click()
  await expect(dialog).toContainText("19.5.1")
  await click("연결 확인")
  const connect = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
  expect(await field(connect, "대상 경로").textContent()).toBe(path)
  expect(await field(connect, "SHA-256").textContent()).toBe(original)
  await answer(connect, "연결")
  await expect(dialog).toContainText("RPC-UI v2")
  await page.keyboard.press("Escape")
  await expect(updates).toBeVisible({ timeout: 30_000 })
  await page.screenshot({ path: info.outputPath("omp-notice.png") })
  await updates.click()
  await expect(
    dialog.getByRole("heading", {
      name: `업데이트 대상: 기존 설치본 · OMP ${version}`,
      exact: true,
    }),
  ).toBeVisible()
  const cancelled = await review("업데이트")
  const size = await field(cancelled, "파일 크기").textContent()
  expect(existsSync(join(home, "omp"))).toBe(false)
  await answer(cancelled, "업데이트", false)
  await expect(dialog).toContainText("취소했습니다")
  expect(await digest(path)).toBe(original)
  expect(existsSync(join(home, "omp"))).toBe(false)
  await click("관리형 설치 확인")
  await expect(
    dialog.getByRole("heading", { name: `설치 대상: 관리형 설치본 · OMP ${version}`, exact: true }),
  ).toBeVisible()
  const install = await review("설치")
  expect(await field(install, "파일 크기").textContent()).toBe(size)
  expect(existsSync(join(home, "omp"))).toBe(false)
  await answer(install, "설치")
  await expect(dialog).toContainText(`현재 선택: 관리형 설치본 · OMP ${version}`, {
    timeout: 300_000,
  })
  await expect(dialog).toContainText("RPC-UI v2")
  expect(await digest(path)).toBe(original)
  const target = await digest(managed)
  expect(target).toBe(expected)
  expect(size).toBe(`${(await stat(managed)).size.toLocaleString("ko-KR")} 바이트`)
  await click("연결 확인")
  const reconnect = await prompt(app, "이 설치본으로 OMP에 연결할까요?")
  await expect(field(reconnect, "현재 버전")).toHaveText(version)
  await expect(field(reconnect, "대상 버전")).toHaveText("19.5.1")
  expect(await field(reconnect, "현재 경로").textContent()).toBe(managed)
  expect(await field(reconnect, "대상 경로").textContent()).toBe(path)
  await answer(reconnect, "연결")
  await expect(dialog).toContainText(/현재 선택: 기존 설치본 · OMP 19\.5\.1/)
  await click("업데이트 확인")
  await expect(
    dialog.getByRole("heading", {
      name: `업데이트 대상: 기존 설치본 · OMP ${version}`,
      exact: true,
    }),
  ).toBeVisible()
  const update = await review("업데이트")
  expect(await field(update, "파일 크기").textContent()).toBe(size)
  await answer(update, "업데이트")
  await expect(dialog).toContainText(`현재 선택: 기존 설치본 · OMP ${version}`, { timeout: 90_000 })
  await expect(updates).toHaveCount(0)
  await expect(dialog).toContainText("RPC-UI v2")
  expect(await digest(path)).toBe(target)
  const backups = (await readdir(dir)).filter((x) => x.endsWith(".bak.exe"))
  expect(backups).toHaveLength(1)
  expect(await digest(join(dir, backups[0] ?? ""))).toBe(original)
  expect(await readFile(config, "utf8")).toBe(settings)
  await page.screenshot({ path: info.outputPath("updated.png") })
})
