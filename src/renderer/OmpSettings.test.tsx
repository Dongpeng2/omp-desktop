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

test("R11-AC7 메뉴 밖 숫자는 실제 값이나 확인 필요 상태로 표시하지 않는다", async () => {
  const id = "tui.maxFps"
  vi.stubGlobal("desktop", {
    runtime: {
      settingsSource: vi.fn().mockResolvedValue(v1),
      settingRecord: vi.fn().mockResolvedValue({
        ok: true,
        data: { id, global: 1, project: "outside" },
      }),
    },
  })
  const user = userEvent.setup()
  const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
  render(<OmpSettings ko candidateId={first} target={target} />)
  fireEvent.change(await searchbox(), { target: { value: id } })
  await user.click(screen.getByText(id))
  await user.click(screen.getByRole("button", { name: "이 항목의 기록 확인" }))
  const records = await screen.findByRole("group", { name: "config.yml 기록" })
  expect(records.textContent).toBe("전역15 fps프로젝트메뉴 밖 숫자")
})

test("R11-AC7 한 항목은 명시한 뒤에만 열고 다시 확인·필터·위치 변경과 오래된 응답을 구분한다", async () => {
  const id = "tui.autoGraph"
  const success = { ok: true, data: { id, global: 3, project: "unknown" } }
  const late = Promise.withResolvers<unknown>()
  const other = Promise.withResolvers<unknown>()
  const settingRecord = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ ok: true, data: { id, global: 4, project: "unknown" } })
    .mockResolvedValueOnce({ ok: true, data: { ...success.data, id: "tui.titleSpinner" } })
    .mockReturnValueOnce(other.promise)
    .mockResolvedValue(success)
  vi.stubGlobal("desktop", {
    runtime: { settingsSource: vi.fn().mockResolvedValue(v0), settingRecord },
  })
  const user = userEvent.setup()
  const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
  const { rerender } = render(<OmpSettings ko candidateId={first} target={target} />)
  const input = await searchbox()
  const filter = (value: string) => fireEvent.change(input, { target: { value } })
  filter(id)
  await user.click(screen.getByText(id))
  const read = () => screen.findByRole("button", { name: "이 항목의 기록 확인" })
  const shown = () => screen.queryByRole("group", { name: "config.yml 기록" })
  const again = () => screen.getByRole("button", { name: "이 항목 다시 확인" })
  expect(settingRecord).not.toHaveBeenCalled()
  await user.click(await read())
  expect(shown()?.textContent).toBe("전역Off프로젝트확인 필요")
  expect(settingRecord.mock.calls).toEqual([[{ ...target, candidateId: first, id }]])
  await user.click(again())
  expect(shown()).toBeNull()
  filter("tui.autoG")
  await act(async () => late.resolve(success))
  expect(shown()).toBeNull()
  await user.click(await read())
  expect(screen.getByRole("alert").textContent).not.toContain("unknown")
  await user.click(again())
  expect(screen.getByRole("alert").textContent).not.toContain("tui.titleSpinner")
  await user.click(again())
  rerender(
    <OmpSettings ko candidateId={first} target={{ ...target, workspaceId: crypto.randomUUID() }} />,
  )
  await act(async () => other.resolve(success))
  expect(shown()).toBeNull()
  await user.click(await read())
  expect(shown()?.textContent).toContain("전역Off")
  await user.click(screen.getByText(id))
  expect(shown()).toBeNull()
  await user.click(screen.getByText(id))
  await read()
  expect(shown()).toBeNull()
  rerender(<OmpSettings ko candidateId={first} />)
  expect(screen.queryByRole("button", { name: "이 항목의 기록 확인" })).toBeNull()
})

test("R11-AC7 표와 개별 기록을 번갈아 요청하면 이전 응답이 새 실패나 결과를 덮지 않는다", async () => {
  const id = "tui.autoGraph"
  const item = { ok: true, data: { id, global: 3, project: "absent" } }
  const oldItem = Promise.withResolvers<typeof item>()
  const oldTable = Promise.withResolvers<unknown>()
  const settingRecord = vi.fn().mockReturnValueOnce(oldItem.promise).mockResolvedValue(item)
  const recordedSettings = vi
    .fn()
    .mockRejectedValueOnce(Error("unavailable"))
    .mockReturnValueOnce(oldTable.promise)
  vi.stubGlobal("desktop", {
    runtime: { settingsSource: vi.fn().mockResolvedValue(v0), settingRecord, recordedSettings },
  })
  const user = userEvent.setup()
  const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
  render(<OmpSettings ko candidateId={first} target={target} />)
  fireEvent.change(await searchbox(), { target: { value: id } })
  await user.click(screen.getByText(id))
  const readItem = () => screen.findByRole("button", { name: "이 항목의 기록 확인" })
  await user.click(await readItem())
  await user.click(screen.getByRole("button", { name: "저장된 값 확인" }))
  await screen.findByRole("alert")
  await act(async () => oldItem.resolve(item))
  expect(screen.queryByRole("group", { name: "config.yml 기록" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "다시 확인" }))
  const button = await readItem()
  await user.click(button)
  await act(async () => oldTable.resolve({ ok: false }))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByRole("group", { name: "config.yml 기록" }).textContent).toBe(
    "전역Off프로젝트파일 없음",
  )
  expect(document.activeElement).toBe(button)
})

test("R11-AC7 신뢰한 작업 위치에서 요청한 네 설정의 기록만 읽고 다시 확인하는 동안 이전 표를 지운다", async () => {
  const next = Promise.withResolvers<unknown>()
  const data = {
    global: {
      colorBlindMode: true,
      "tui.scrollbar": false,
      "model.loopGuard.checkAssistantContent": "unknown",
      symbolPreset: "nerd",
    },
    project: {
      colorBlindMode: "unset",
      "tui.scrollbar": true,
      "model.loopGuard.checkAssistantContent": "unset",
      symbolPreset: "ascii",
    },
  }
  const recordedSettings = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data })
    .mockReturnValueOnce(next.promise)
  const settingsSource = vi.fn().mockResolvedValue(v0)
  vi.stubGlobal("desktop", { runtime: { settingsSource, recordedSettings } })
  const user = userEvent.setup()
  const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
  const { rerender } = render(<OmpSettings ko candidateId={first} />)
  await searchbox()
  expect(screen.queryByRole("button", { name: "저장된 값 확인" })).toBeNull()
  rerender(<OmpSettings ko candidateId={first} target={target} />)
  const open = await screen.findByRole("button", { name: "저장된 값 확인" })
  expect(recordedSettings).not.toHaveBeenCalled()
  await user.click(open)
  const table = await screen.findByRole("table", { name: "저장된 설정 기록" })
  expect(recordedSettings.mock.calls).toEqual([[{ candidateId: first, ...target }]])
  const headers = within(table)
    .getAllByRole("columnheader")
    .map((h) => h.textContent)
  expect(headers).toEqual(["항목", "전역 config.yml 기록", "프로젝트 config.yml 기록"])
  const rows = within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    )
  expect(rows).toEqual([
    ["켬", "미지정"],
    ["끔", "켬"],
    ["확인 필요", "미지정"],
    ["Nerd Font", "ASCII"],
  ])
  const refresh = screen.getByRole("button", { name: "다시 확인" })
  await user.click(refresh)
  expect(screen.queryByRole("table")).toBeNull()
  await act(async () =>
    next.resolve({ ok: false, error: { code: "conflict", messageKey: "unreviewed text" } }),
  )
  const error = await screen.findByRole("alert")
  expect(error.textContent).toContain("다시 확인")
  expect(error.textContent).not.toContain("unreviewed text")
  expect(screen.queryByRole("table")).toBeNull()
})

test("R11-AC7 전역을 바꾸지 않고 비교하며 검색 후에는 늦게 도착한 후보를 보이지 않는다", async () => {
  const late = Promise.withResolvers<unknown>()
  const id = "colorBlindMode"
  const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
  const saved = {
    colorBlindMode: true,
    "tui.scrollbar": "unknown",
    "model.loopGuard.checkAssistantContent": "absent",
    symbolPreset: "ascii",
  }
  const runtime = {
    settingsSource: vi.fn().mockResolvedValue(v0),
    recordedSettings: vi.fn().mockResolvedValue({
      ok: true,
      data: { global: saved, project: { ...saved, colorBlindMode: "unknown" } },
    }),
    previewSetting: vi.fn().mockReturnValueOnce(late.promise),
  }
  vi.stubGlobal("desktop", { runtime })
  const user = userEvent.setup()
  render(<OmpSettings ko candidateId={first} target={target} />)
  await user.click(await screen.findByRole("button", { name: "저장된 값 확인" }))
  const open = screen.getAllByRole("button", { name: /전역 변경 비교/ })
  expect(open).toHaveLength(2)
  await user.click(screen.getByRole("button", { name: /기호 프리셋.*전역 변경 비교/ }))
  expect(screen.getByRole("button", { name: "Nerd Font" })).toBeTruthy()
  await user.click(screen.getByRole("button", { name: /색각 이상.*전역 변경 비교/ }))
  expect(screen.queryByRole("button", { name: "Nerd Font" })).toBeNull()
  expect(screen.getByText(/프로젝트 기록이 우선할 수 있습니다/)).toBeTruthy()
  expect(runtime.previewSetting).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "해제" }))
  expect(runtime.previewSetting).toHaveBeenCalledWith({
    candidateId: first,
    ...target,
    id,
    value: null,
  })
  await user.type(screen.getByRole("searchbox"), "scrollbar")
  await act(async () =>
    late.resolve({
      ok: true,
      data: { id, before: true, after: "unset", changed: true, project: true },
    }),
  )
  expect(screen.queryByRole("table")).toBeNull()
  expect(screen.queryByText(/켬 → 미지정/)).toBeNull()
})

test("R11-AC7 위치나 설치본이 달라지면 이전 기록과 지연 응답을 버리고 닫기 뒤 값도 보관하지 않는다", async () => {
  const old = Promise.withResolvers<unknown>()
  const empty = {
    colorBlindMode: "absent",
    "tui.scrollbar": "absent",
    "model.loopGuard.checkAssistantContent": "absent",
    symbolPreset: "absent",
  }
  const data = { global: empty, project: empty }
  const recordedSettings = vi
    .fn()
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue({ ok: true, data })
  vi.stubGlobal("desktop", {
    runtime: { settingsSource: vi.fn().mockResolvedValue(v0), recordedSettings },
  })
  const user = userEvent.setup()
  const projectId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID()
  const view = (candidateId: string, id: string) => (
    <OmpSettings ko={false} candidateId={candidateId} target={{ projectId, workspaceId: id }} />
  )
  const { rerender } = render(view(first, crypto.randomUUID()))
  const inspect = async () =>
    user.click(await screen.findByRole("button", { name: "Check saved values" }))
  await inspect()
  rerender(view(first, workspaceId))
  await act(async () => old.resolve({ ok: true, data }))
  expect(screen.queryByRole("table")).toBeNull()
  await inspect()
  expect(within(await screen.findByRole("table")).getAllByText("No file")).toHaveLength(8)
  await user.click(screen.getByRole("button", { name: "Hide records" }))
  expect(screen.queryByRole("table")).toBeNull()
  await inspect()
  await screen.findByRole("table")
  rerender(view(second, workspaceId))
  expect(screen.queryByRole("table")).toBeNull()
  expect(recordedSettings).toHaveBeenCalledTimes(3)
})
