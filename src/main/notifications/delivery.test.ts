import { expect, test } from "vitest"
import { delivery } from "./delivery"
import { registered } from "./shortcut"

const versions = "C:\\Local\\Programs\\OMPDesktop\\versions"
const target = versions + "\\1.0.0-beta.1\\OMP-Desktop-1.0.0-beta.1-Installed-x64.exe"
const link = { target, appUserModelId: "OMPDesktop.Installed", args: "" }
test("R07-AC3 Windows 등록은 설치형 대상과 버전 폴더·실행 인수·앱 ID가 모두 일치할 때만 유효하다", () => {
  expect(registered(versions, link)).toBe(true)
  for (const change of [
    { appUserModelId: "OMPDesktop.Portable" },
    { args: "--inspect" },
    { target: target.replace("Local", "Other") },
    { target: target.replace("beta.1", "beta.2") },
    { target: target.replace("Installed", "Portable") },
    { target: target + ":data" },
    { target: target.replace("versions", "versions\\..\\versions") },
  ])
    expect(registered(versions, { ...link, ...change })).toBe(false)
})
const item = {
  kind: "question" as const,
  sessionId: "5840fd96-21b6-42a9-942e-5e56791585c0",
  title: "미공개 작업",
  project: "비공개 폴더",
}
test("R07-AC3 전면 중복과 끈 알림은 보내지 않으며 다른 창 알림에는 출처 별칭과 종류만 실린다", () => {
  expect(delivery(item, { desktop: true, sound: true }, true, true)).toBeUndefined()
  expect(delivery(item, { desktop: false, sound: true }, false, true)).toBeUndefined()
  const muted = delivery(item, { desktop: true, sound: false }, false, true)
  expect(muted?.silent).toBe(true)
  expect(muted?.title).toContain("질문")
  expect(muted?.body).toContain("5840fd96")
  expect(JSON.stringify(muted)).not.toMatch(/미공개 작업|비공개 폴더|5e567915/)
  expect(
    delivery({ ...item, kind: "error" }, { desktop: true, sound: true }, false, false),
  ).toMatchObject({ silent: false, title: expect.stringMatching(/error/i) })
})
