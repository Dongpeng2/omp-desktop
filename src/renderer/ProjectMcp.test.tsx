// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import { ProjectMcp } from "./ProjectMcp"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
const counts = { stdio: 1, http: 2, sse: 3, invalid: 4, disabled: 1 }

test("R12-AC5·7 직접 확인한 작업 위치의 전송 방식과 확인 필요, 사용 안 함 부분집합만 표시한다", async () => {
  const inspectMcp = vi.fn().mockResolvedValue({ ok: true, data: counts })
  vi.stubGlobal("desktop", { files: { inspectMcp } })
  const user = userEvent.setup()
  render(<ProjectMcp ko target={target} project="sample" worktree />)
  expect(screen.getByRole("heading").textContent).toContain("sample · Worktree")
  expect(screen.getByText(/\.omp\/mcp\.json/)).toBeTruthy()
  expect(screen.getByText(/전역 설정/)).toBeTruthy()
  expect(screen.getByText(/등록·연결 여부는 확인하지 않습니다/)).toBeTruthy()
  expect(inspectMcp).not.toHaveBeenCalled()
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "선언 확인" }))
  await user.keyboard("{Enter}")
  expect(inspectMcp.mock.calls).toEqual([[target]])
  const result = screen.getByRole("status").textContent
  expect(result).toContain("stdio 1 · HTTP 2 · SSE 3 · 확인 필요 4")
  expect(result).toContain("전송 방식별 건수 중 사용 안 함 1")
})

test("R12-AC7 재확인 중에는 중복 요청과 이전 결과를 막고 실패 시 원문 없이 다시 시도한다", async () => {
  const pending = Promise.withResolvers<unknown>()
  const inspectMcp = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: counts })
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(Error("detail-not-for-display"))
    .mockResolvedValueOnce({ ok: true, data: { ...counts, stdio: 5 } })
  vi.stubGlobal("desktop", { files: { inspectMcp } })
  const user = userEvent.setup()
  render(<ProjectMcp ko={false} target={target} project="sample" worktree={false} />)
  const button = screen.getByRole("button", { name: "Inspect declarations" })
  await user.click(button)
  expect(screen.getByRole("status").textContent).toContain("Needs review 4")
  await user.click(button)
  expect(screen.getByRole("status").textContent).toBe("Inspecting declarations…")
  expect(document.body.textContent).not.toContain("stdio 1")
  await user.keyboard("{Enter}")
  expect(inspectMcp).toHaveBeenCalledTimes(2)
  await act(async () => {
    pending.resolve({ ok: false, error: { code: "invalid", messageKey: "hidden-key" } })
  })
  expect(screen.getByRole("alert").textContent).toContain("Invalid file format.")
  expect(screen.queryByRole("status")).toBeNull()
  expect(document.body.textContent).not.toMatch(/hidden-key|stdio 1/)
  await user.click(button)
  expect(screen.getByRole("alert").textContent).toContain("Could not read")
  expect(document.body.textContent).not.toContain("detail-not-for-display")
  await user.click(button)
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByRole("status").textContent).toContain("stdio 5")
})

test("R12-AC5 파일 없음, 빈 목록, 확인 필요한 선언만 있는 파일을 구분한다", async () => {
  const empty = { stdio: 0, http: 0, sse: 0, invalid: 0, disabled: 0 }
  const inspectMcp = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: null })
    .mockResolvedValueOnce({ ok: true, data: empty })
    .mockResolvedValueOnce({ ok: true, data: { ...empty, invalid: 2 } })
  vi.stubGlobal("desktop", { files: { inspectMcp } })
  const user = userEvent.setup()
  render(<ProjectMcp ko target={target} project="sample" worktree={false} />)
  const button = screen.getByRole("button", { name: "선언 확인" })
  await user.click(button)
  expect(screen.getByRole("status").textContent).toBe(".omp/mcp.json 파일이 없습니다.")
  await user.click(button)
  expect(screen.getByRole("status").textContent).toBe("서버 선언이 없습니다.")
  await user.click(button)
  expect(screen.getByRole("status").textContent).toContain("확인 필요 2")
})

test("R12-AC5 신뢰한 작업 위치가 없으면 조회 대신 프로젝트 열기를 안내한다", async () => {
  const inspectMcp = vi.fn()
  vi.stubGlobal("desktop", { files: { inspectMcp } })
  const user = userEvent.setup()
  render(<ProjectMcp ko={false} worktree={false} />)
  expect(screen.getByText(/Open a trusted project/)).toBeTruthy()
  const button = screen.getByRole("button", { name: "Inspect declarations" })
  expect(button.matches(":disabled")).toBe(true)
  await user.click(button)
  expect(inspectMcp).not.toHaveBeenCalled()
  expect(screen.queryByRole("status")).toBeNull()
})
