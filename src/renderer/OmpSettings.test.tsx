// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import OmpSettings from "./OmpSettings"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const v0 = { ok: true, data: { version: "19.6.0" } }
const v1 = { ok: true, data: { version: "19.6.1" } }
const first = crypto.randomUUID()
const second = crypto.randomUUID()
function setup(settingsSource = vi.fn().mockResolvedValue(v0)) {
  vi.stubGlobal("desktop", { runtime: { settingsSource } })
  const ui = (candidateId: string) => <OmpSettings ko candidateId={candidateId} />
  const { rerender } = render(ui(first))
  return { user: userEvent.setup(), change: (id: string) => rerender(ui(id)), settingsSource }
}
const searchbox = () => screen.findByRole("searchbox", { name: "OMP 설정 검색" })

test("R11-AC6 선택 변경 시 이전 응답과 닫은 목록을 재사용하지 않는다", async () => {
  const previous = Promise.withResolvers<typeof v0>()
  const { change, settingsSource } = setup(
    vi
      .fn()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(v1)
      .mockRejectedValueOnce(Error("unavailable")),
  )
  expect(screen.getByRole("status").textContent).toContain("확인 중")
  change(second)
  const query = await searchbox()
  fireEvent.change(query, { target: { value: "out.enabled" } })
  await act(async () => previous.resolve(v0))
  expect(screen.getByText("일치하는 항목이 없습니다.")).toBeTruthy()
  expect(screen.queryByText("out.enabled")).toBeNull()
  change(first)
  expect(screen.queryByRole("searchbox")).toBeNull()
  expect((await screen.findByRole("alert")).textContent).not.toContain("unavailable")
  expect(settingsSource.mock.calls).toEqual([
    [{ candidateId: first }],
    [{ candidateId: second }],
    [{ candidateId: first }],
  ])
})

test("R11-AC6 실패와 미지원은 현재 값 또는 검색 결과로 표시하지 않고 재확인한다", async () => {
  const { user } = setup(
    vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "unsupported" } })
      .mockResolvedValueOnce({ ok: false, error: { code: "busy" } })
      .mockResolvedValueOnce(v0),
  )
  expect((await screen.findByRole("alert")).textContent).toContain("지원하지 않는 설치본")
  expect(screen.queryByRole("listitem")).toBeNull()
  await user.click(screen.getByRole("button", { name: "다시 확인" }))
  expect((await screen.findByRole("alert")).textContent).toContain("확인할 수 없습니다")
  expect(screen.queryByRole("searchbox")).toBeNull()
  await user.click(screen.getByRole("button", { name: "다시 확인" }))
  fireEvent.change(await searchbox(), { target: { value: "out.enabled" } })
  expect(screen.getByText("out.enabled")).toBeTruthy()
})

test("R11-AC6 정적 메뉴는 확인되지 않은 조건·실시간 선택지·비밀값과 Windows에 없는 항목을 구별한다", async () => {
  const { user, settingsSource } = setup()
  const input = await searchbox()
  const lookup = (term: string) => fireEvent.change(input, { target: { value: term } })
  lookup("테마")
  await user.click(screen.getByText("theme.dark"))
  expect(await screen.findByText("실행 중에 선택지가 정해집니다.")).toBeTruthy()
  lookup("advisor.maxNotesPerUpdate")
  const conditional = screen.getByText("advisor.maxNotesPerUpdate")
  const group = conditional.closest("li")
  if (!group) throw Error("목록에서 찾을 수 없습니다.")
  expect(within(group).getByText("표시 조건 미확인")).toBeTruthy()
  lookup("spelling.autocomplete")
  await user.click(screen.getByText("spelling.autocomplete"))
  expect(await screen.findByText(/N-gram/)).toBeTruthy()
  expect(screen.queryByText(/apple/i)).toBeNull()
  lookup("live.apiKey")
  await user.click(screen.getByText("live.apiKey"))
  expect(screen.getByText("실시간 음성 대화 서버 API 키")).toBeTruthy()
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(screen.queryByText(/저장됨|미지정|설정됨|저장 안 됨/)).toBeNull()
  lookup("Long (1h+)")
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  expect(screen.queryByText(/Short \(5m\)/)).toBeNull()
  await user.click(screen.getByText("providers.cacheRetention"))
  expect(await screen.findByText(/Short \(5m\)/)).toBeTruthy()
  expect(screen.queryByRole("button", { name: /저장|수정|적용|초기화/ })).toBeNull()
  expect(settingsSource.mock.calls).toEqual([[{ candidateId: first }]])
})
