// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import type { Changes, RecoveryList, RecoverySession, Restored } from "../shared/recovery"
import { CheckpointPanel } from "./CheckpointPanel"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const link: RecoverySession = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  generation: crypto.randomUUID(),
}
const source: RecoveryList["items"][number] = {
  id: crypto.randomUUID(),
  kind: "checkpoint",
  createdAt: Date.UTC(2026, 6, 15, 12),
  files: 2,
  interrupted: true,
}
function ok<T>(data: T) {
  return { requestId: crypto.randomUUID(), ok: true as const, data }
}
function setup(data: RecoveryList = { items: [source], interruptions: [] }) {
  type Api = Window["desktop"]["checkpoint"]
  const checkpoint = {
    list: vi.fn<Api["list"]>().mockResolvedValue(ok(data)),
    preview: vi.fn<Api["preview"]>(),
    restore: vi.fn<Api["restore"]>(),
    acknowledge: vi.fn<Api["acknowledge"]>(),
  }
  vi.stubGlobal("desktop", { checkpoint })
  return checkpoint
}

test("R10-AC3 다른 작업의 미결 경로를 드러내지 않고 작업 위치 복구로 안내한다", async () => {
  const api = setup({ items: [source], interruptions: [], workspaceBlocked: true })
  const { rerender } = render(<CheckpointPanel ko link={link} turnEnd={0} />)
  const point = await screen.findByRole("button", { name: /체크포인트.*파일 2개/ })
  rerender(<CheckpointPanel ko link={link} turnEnd={1} />)
  expect(api.list).toHaveBeenCalledTimes(1)
  expect(point.matches(":disabled")).toBe(true)
  expect(screen.getByText(/작업 위치 복구에서 먼저/)).toBeTruthy()
})

test("R10-AC1 현재 작업의 중단 시각과 파일 수를 구분하고 새로 고치면 실제 빈 목록을 보인다", async () => {
  const api = setup()
  render(<CheckpointPanel ko link={link} />)
  expect(
    await screen.findByRole("button", { name: /체크포인트.*2026.*파일 2개.*중단/ }),
  ).toBeTruthy()
  expect(api.list).toHaveBeenCalledExactlyOnceWith(link)
  api.list.mockResolvedValue(ok({ items: [], interruptions: [] }))
  fireEvent.click(screen.getByRole("button", { name: "새로 고침" }))
  expect(await screen.findByText(/체크포인트가 없습니다/)).toBeTruthy()
  expect(api.preview).not.toHaveBeenCalled()
  expect(api.acknowledge).not.toHaveBeenCalled()
  expect(api.restore).not.toHaveBeenCalled()
})

const before = { size: 4, sha256: "1".repeat(64) }
const after = { size: 4, sha256: "2".repeat(64) }
const current = { size: 8, sha256: "3".repeat(64) }
const block = {
  id: crypto.randomUUID(),
  beforeLine: 1,
  afterLine: 1,
  before: "old\n",
  after: "new\n",
}
const file = {
  path: "src/main.ts",
  before,
  after,
  current: after,
  binary: false,
  id: crypto.randomUUID(),
  blocks: [block],
}
const comparison = {
  previewId: crypto.randomUUID(),
  undo: false,
  indexChanged: false,
  excluded: [],
  conflicts: [],
  changes: [file],
} satisfies Changes

test("R10-AC1 작업 종료 시 일반 목록만 갱신하고 이전 자동 응답을 새 연결에 표시하지 않는다", async () => {
  const api = setup({ items: [], interruptions: [] })
  const { rerender } = render(<CheckpointPanel ko link={link} turnEnd={0} />)
  await screen.findByText(/체크포인트가 없습니다/)
  api.list.mockResolvedValueOnce(ok({ items: [source], interruptions: [] }))
  rerender(<CheckpointPanel ko link={link} turnEnd={1} />)
  await screen.findByRole("button", { name: /체크포인트.*파일 2개/ })
  const late = Promise.withResolvers<RecoveryList>()
  api.list.mockReturnValueOnce(late.promise.then(ok))
  rerender(<CheckpointPanel ko link={link} turnEnd={2} />)
  expect(api.list).toHaveBeenCalledTimes(3)
  expect(screen.getByRole("status").textContent).toBe("불러오는 중…")
  const next = { ...link, generation: crypto.randomUUID() }
  rerender(<CheckpointPanel ko link={next} turnEnd={2} />)
  await screen.findByText(/체크포인트가 없습니다/)
  await act(async () => late.resolve({ items: [source], interruptions: [] }))
  expect(screen.queryByRole("button", { name: /체크포인트.*파일 2개/ })).toBeNull()
})

test("R10-AC1 변경 전후와 현재를 비교하고 생성·삭제·제외 경로와 인덱스 차이를 구별한다", async () => {
  const api = setup()
  api.preview.mockResolvedValue(
    ok({
      ...comparison,
      indexChanged: true,
      excluded: [{ path: "nested/.git", reason: "git" as const }],
      changes: [
        { ...file, current, beforeText: "old\n", afterText: "new\n", currentText: "<script>" },
        {
          path: "new.txt",
          before: null,
          after: { ...after, size: 0 },
          current: { ...after, size: 0 },
          binary: false,
          blocks: [],
        },
        { path: "gone.bin", before, after: null, current: null, binary: true, blocks: [] },
      ],
    }),
  )
  render(<CheckpointPanel ko link={link} />)
  fireEvent.click(await screen.findByRole("button", { name: /체크포인트/ }))
  expect(await screen.findByText(file.path)).toBeTruthy()
  expect(api.preview).toHaveBeenCalledExactlyOnceWith({ ...link, sourceId: source.id })
  expect(screen.getByText(/인덱스.*변경.*유지/)).toBeTruthy()
  expect(screen.getByText("생성")).toBeTruthy()
  expect(screen.getByText("삭제")).toBeTruthy()
  expect(screen.getByText(/바이너리/)).toBeTruthy()
  expect(screen.getAllByText("빈 파일")).toHaveLength(2)
  expect(screen.getAllByText("파일 없음")).toHaveLength(3)
  expect(screen.getByText("old")).toBeTruthy()
  expect(screen.getByText("new")).toBeTruthy()
  fireEvent.click(screen.getByText(/보호 제외/))
  expect(await screen.findByText("nested/.git")).toBeTruthy()
  expect(screen.getByText("Git 관리 영역")).toBeTruthy()
  fireEvent.click(screen.getAllByText("현재")[0] as HTMLElement)
  expect(await screen.findByText("<script>")).toBeTruthy()
  expect(screen.getByText(current.sha256)).toBeTruthy()
  expect(api.restore).not.toHaveBeenCalled()
})

test("R10-AC2 파일과 그 블록은 배타 선택하며 충돌 없는 다른 파일의 블록만 한 번 검토한다", async () => {
  const api = setup()
  const user = userEvent.setup()
  const { id: _fileId, ...partial } = file
  const { id: _blockId, ...conflict } = block
  const second = { ...block, beforeLine: 6, afterLine: 7, id: crypto.randomUUID() }
  api.preview.mockResolvedValue(
    ok({
      ...comparison,
      conflicts: ["shared.txt"],
      changes: [file, { ...partial, path: "shared.txt", current, blocks: [conflict, second] }],
    }),
  )
  const confirm = Promise.withResolvers<Restored>()
  api.restore.mockReturnValue(confirm.promise.then(ok))
  const { rerender } = render(<CheckpointPanel ko={false} link={link} turnEnd={0} />)
  await user.click(await screen.findByRole("button", { name: /Checkpoint/ }))
  rerender(<CheckpointPanel ko={false} link={link} turnEnd={1} />)
  expect(await screen.findByText(/Conflict/)).toBeTruthy()
  expect(screen.getByText(/Comparison only/)).toBeTruthy()
  const review = screen.getByRole("button", { name: "Review restore" })
  expect(review.matches(":disabled")).toBe(true)
  const whole = screen.getByRole("checkbox", { name: /Whole file.*main.ts/ })
  const first = screen.getByRole("checkbox", { name: /Block 1.*main.ts/ })
  const eligible = screen.getByRole("checkbox", { name: /Block 2.*shared.txt/ })
  expect(screen.getAllByRole("checkbox")).toHaveLength(3)
  await user.click(whole)
  await user.click(first)
  expect(whole.matches(":checked")).toBe(false)
  await user.click(whole)
  expect(first.matches(":checked")).toBe(false)
  eligible.focus()
  await user.keyboard(" ")
  expect(api.restore).not.toHaveBeenCalled()
  await user.dblClick(review)
  rerender(<CheckpointPanel ko={false} link={link} turnEnd={2} />)
  expect(api.list).toHaveBeenCalledTimes(1)
  expect(api.restore).toHaveBeenCalledExactlyOnceWith({
    ...link,
    previewId: comparison.previewId,
    changeIds: [file.id, second.id],
  })
  expect(review.matches(":disabled")).toBe(true)
  expect(eligible.matches(":disabled")).toBe(true)
  expect(screen.getByRole("button", { name: "Compare again" }).matches(":disabled")).toBe(true)
  api.list.mockResolvedValue(
    ok({ items: [{ ...source, id: crypto.randomUUID(), kind: "undo" }], interruptions: [] }),
  )
  confirm.resolve({ applied: ["src/main.ts"], skipped: ["shared.txt"], conflicts: ["other.txt"] })
  expect(await screen.findByRole("button", { name: /Undo restore/ })).toBeTruthy()
  api.list.mockResolvedValueOnce({
    requestId: crypto.randomUUID(),
    ok: false,
    error: { code: "busy", messageKey: "busy", retryable: true },
  })
  rerender(<CheckpointPanel ko={false} link={link} turnEnd={3} />)
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /Undo restore/ }).matches(":disabled")).toBe(false),
  )
  expect(screen.getByText(/Applied/)).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  api.list.mockResolvedValueOnce(ok({ items: [], interruptions: [] }))
  rerender(<CheckpointPanel ko={false} link={link} turnEnd={4} />)
  await screen.findByText("No checkpoints in this session.")
  expect(screen.getByText(/Applied/)).toBeTruthy()
  expect(screen.getByText(/Skipped/)).toBeTruthy()
  expect(screen.getByText("src/main.ts")).toBeTruthy()
  expect(screen.getByText("shared.txt")).toBeTruthy()
  expect(screen.getByText("other.txt")).toBeTruthy()
})

test("R10-AC3 복원 취소도 매번 새 비교를 요구하고 승인 취소·충돌 후에는 이전 선택을 재사용하지 않는다", async () => {
  const api = setup({ items: [{ ...source, kind: "undo" }], interruptions: [] })
  const user = userEvent.setup()
  const undo = { ...comparison, undo: true }
  const fresh = {
    ...undo,
    previewId: crypto.randomUUID(),
    changes: [{ ...file, id: crypto.randomUUID() }],
  }
  api.preview.mockResolvedValueOnce(ok(undo)).mockResolvedValueOnce(ok(fresh))
  for (const code of ["cancelled", "stale"] as const) {
    api.restore.mockResolvedValueOnce({
      requestId: crypto.randomUUID(),
      ok: false,
      error: { code, messageKey: "private", retryable: true },
    })
  }
  const { rerender } = render(<CheckpointPanel ko link={link} turnEnd={0} />)
  await user.click(await screen.findByRole("button", { name: /복원 취소/ }))
  const whole = () => screen.findByRole("checkbox", { name: /파일 전체/ })
  const review = () => screen.getByRole("button", { name: "복원 취소 검토" })
  await user.click(await whole())
  await user.click(review())
  expect((await screen.findByRole("status")).textContent).toMatch(/취소.*다시 비교/)
  expect(review().matches(":disabled")).toBe(true)
  await user.click(screen.getByRole("button", { name: "다시 비교" }))
  expect((await whole()).matches(":checked")).toBe(false)
  expect(review().matches(":disabled")).toBe(true)
  await user.click(await whole())
  await user.click(review())
  expect(api.restore).toHaveBeenLastCalledWith({
    ...link,
    previewId: fresh.previewId,
    changeIds: [fresh.changes[0]?.id],
  })
  expect((await screen.findByRole("alert")).textContent).toMatch(/다시 비교/)
  rerender(<CheckpointPanel ko link={link} turnEnd={1} />)
  expect(api.list).toHaveBeenCalledTimes(1)
  expect(screen.getByText("비교 시점")).toBeTruthy()
  expect(screen.queryByText("현재")).toBeNull()
  expect(screen.getByText(file.path)).toBeTruthy()
  expect(screen.queryByText("private")).toBeNull()
  expect(review().matches(":disabled")).toBe(true)
  await user.click(screen.getByRole("button", { name: "취소" }))
  await screen.findByRole("button", { name: /복원 취소/ })
  expect(api.restore).toHaveBeenCalledTimes(2)
})

test("R10-AC4 중단된 경로별 상태를 보여 주고 확인 가능한 현재본만 검토한 후 새 상태를 조회한다", async () => {
  const item = {
    id: crypto.randomUUID(),
    path: "pending.txt",
    before,
    current: before,
    expected: after,
    unknownResidue: false,
  }
  const api = setup({
    items: [source],
    interruptions: [
      { ...item, state: "before" },
      { ...item, state: "after", id: crypto.randomUUID(), path: "done.txt", current: after },
      {
        ...item,
        state: "conflict",
        id: crypto.randomUUID(),
        path: "unsafe.txt",
        current,
        unknownResidue: true,
      },
      { ...item, state: "detached", id: crypto.randomUUID(), path: "absent.txt", current: null },
    ],
  })
  const user = userEvent.setup()
  render(<CheckpointPanel ko link={link} />)
  expect(await screen.findByText("미적용")).toBeTruthy()
  expect(screen.getByText("적용됨")).toBeTruthy()
  expect(screen.getByText("충돌")).toBeTruthy()
  expect(screen.getByText("원본 분리 중")).toBeTruthy()
  expect(screen.getByText(/소유.*확인.*삭제하지/)).toBeTruthy()
  expect(screen.getAllByRole("button", { name: /현재 상태 검토/ })).toHaveLength(2)
  expect(screen.getByRole("button", { name: /체크포인트/ }).matches(":disabled")).toBe(true)
  expect(api.acknowledge).not.toHaveBeenCalled()
  api.acknowledge.mockResolvedValue(ok(null))
  api.list.mockResolvedValue(ok({ items: [source], interruptions: [] }))
  await user.click(screen.getByRole("button", { name: /현재 상태 검토.*pending.txt/ }))
  expect(api.acknowledge).toHaveBeenCalledExactlyOnceWith({ ...link, id: item.id })
  expect((await screen.findByRole("button", { name: /체크포인트/ })).matches(":disabled")).toBe(
    false,
  )
  expect(screen.queryByText("원본 분리 중")).toBeNull()
  expect(api.restore).not.toHaveBeenCalled()
})

test("R10-AC2 키보드로 비교를 취소하면 선택한 작업으로 돌아가고 늦은 응답을 버린다", async () => {
  const user = userEvent.setup()
  const api = setup()
  const late = Promise.withResolvers<Changes>()
  api.preview.mockReturnValue(late.promise.then(ok))
  render(<CheckpointPanel ko={false} link={link} />)
  const open = () => screen.findByRole("button", { name: /Checkpoint/ })
  ;(await open()).focus()
  await user.keyboard("{Enter}")
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }))
  await user.keyboard("{Escape}")
  expect(document.activeElement).toBe(await open())
  await act(async () => late.resolve(comparison))
  expect(screen.queryByText(file.path)).toBeNull()
  expect(api.restore).not.toHaveBeenCalled()
})

test("R10-AC3 세션과 연결 세대 변경 뒤에는 이전 응답과 복원 결과가 새 목록을 덮지 않는다", async () => {
  const api = setup()
  const late = Promise.withResolvers<Restored>()
  api.preview.mockResolvedValue(ok(comparison))
  api.restore.mockReturnValue(late.promise.then(ok))
  const { rerender } = render(<CheckpointPanel ko link={link} />)
  fireEvent.click(await screen.findByRole("button", { name: /체크포인트/ }))
  fireEvent.click(await screen.findByRole("checkbox", { name: /파일 전체/ }))
  fireEvent.click(screen.getByRole("button", { name: "복원 검토" }))
  const next = { ...link, generation: crypto.randomUUID() }
  const slowList = Promise.withResolvers<RecoveryList>()
  api.list.mockReturnValueOnce(slowList.promise.then(ok))
  rerender(<CheckpointPanel ko link={next} />)
  expect(screen.queryByText(file.path)).toBeNull()
  expect(api.list).toHaveBeenLastCalledWith(next)
  const other = { ...next, sessionId: crypto.randomUUID() }
  api.list.mockResolvedValue(ok({ items: [], interruptions: [] }))
  rerender(<CheckpointPanel ko link={other} />)
  await screen.findByText(/체크포인트가 없습니다/)
  await act(async () => {
    late.resolve({ applied: ["old.txt"], skipped: [], conflicts: [] })
    slowList.resolve({ items: [source], interruptions: [] })
  })
  expect(api.list).toHaveBeenCalledTimes(3)
  expect(screen.queryByText("old.txt")).toBeNull()
  expect(screen.getByText(/체크포인트가 없습니다/)).toBeTruthy()
})

test("R10-AC4 검증된 분리본만 복귀를 요청하고 승인 중 충돌하면 재비교 전에는 차단한다", async () => {
  const detached: RecoveryList["interruptions"][number] = {
    id: crypto.randomUUID(),
    path: "held.txt",
    state: "detached",
    before,
    current: null,
    expected: after,
    unknownResidue: false,
  }
  const api = setup({
    items: [],
    interruptions: [
      detached,
      { ...detached, id: crypto.randomUUID(), path: "unknown.txt", unknownResidue: true },
    ],
  })
  const user = userEvent.setup()
  api.acknowledge
    .mockResolvedValueOnce({
      requestId: crypto.randomUUID(),
      ok: false,
      error: { code: "conflict", messageKey: "conflict", retryable: true },
    })
    .mockResolvedValueOnce(ok(null))
  const { rerender } = render(<CheckpointPanel ko link={link} turnEnd={0} />)
  const restore = await screen.findByRole("button", { name: /분리한 원본 되돌리기/ })
  rerender(<CheckpointPanel ko link={link} turnEnd={1} />)
  expect(api.list).toHaveBeenCalledTimes(1)
  expect(screen.getByText("기존 경로가 비어 있을 때만 복귀합니다.")).toBeTruthy()
  expect(api.acknowledge).not.toHaveBeenCalled()
  await user.click(restore)
  expect(api.acknowledge).toHaveBeenCalledExactlyOnceWith({ ...link, id: detached.id })
  expect((await screen.findByRole("alert")).textContent).toMatch(/충돌.*다시 비교/)
  expect(restore.matches(":disabled")).toBe(true)
  await user.click(screen.getByRole("button", { name: "새로 고침" }))
  api.list.mockResolvedValue(ok({ items: [], interruptions: [] }))
  await user.click(await screen.findByRole("button", { name: /분리한 원본 되돌리기.*held.txt/ }))
  expect(await screen.findByText("분리한 원본을 되돌렸습니다.")).toBeTruthy()
  expect(api.restore).not.toHaveBeenCalled()
})
