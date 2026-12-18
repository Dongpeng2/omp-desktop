// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import type { GitDiff, GitListing } from "../shared/changes"
import { ChangesPanel } from "./ChangesPanel"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const link = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  generation: crypto.randomUUID(),
}
const clean = { branch: "topic", revision: crypto.randomUUID(), files: [] }
function ok<T>(data: T) {
  return { requestId: crypto.randomUUID(), ok: true as const, data }
}
function setup(data: GitListing) {
  type Api = Window["desktop"]["changes"]
  const changes = {
    list: vi.fn<Api["list"]>().mockResolvedValue(ok(data)),
    branches: vi.fn<Api["branches"]>(),
    diff: vi.fn<Api["diff"]>(),
    preview: vi.fn<Api["preview"]>(),
  }
  const checkpoint = { list: vi.fn().mockResolvedValue(ok({ items: [], interruptions: [] })) }
  vi.stubGlobal("desktop", { changes, checkpoint })
  return changes
}
function button(name: string | RegExp) {
  return screen.getByRole("button", { name })
}

test("R09-AC4 브랜치 접기와 변경 목록 갱신 뒤 늦은 답을 버리고 거절과 빈 목록을 구별한다", async () => {
  const api = setup(clean)
  const user = userEvent.setup()
  render(<ChangesPanel ko link={link} />)
  await user.click(button("Git 변경"))
  const open = await screen.findByRole("button", { name: "로컬 브랜치" })
  expect(api.branches).not.toHaveBeenCalled()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.branches>>>()
  api.branches
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(ok({ detached: true, items: [] }))
  await user.click(open)
  expect(api.branches).toHaveBeenCalledExactlyOnceWith({ link, revision: clean.revision })
  await user.keyboard("{Escape}")
  expect(document.activeElement).toBe(open)
  await user.click(open)
  expect((await screen.findByRole("alert")).textContent).toContain("연결이 끊겼습니다")
  await act(async () =>
    pending.resolve(
      ok({ detached: false, items: [{ name: "old", position: "other", unborn: false }] }),
    ),
  )
  expect(screen.queryByText("old")).toBeNull()
  await user.click(button("새로 고침"))
  await user.click(await screen.findByRole("button", { name: "로컬 브랜치" }))
  expect(await screen.findByText("로컬 브랜치가 없습니다.")).toBeTruthy()
  expect(screen.getByText("분리된 HEAD")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})

test("R09-AC1 기본 체크포인트를 유지하고 직접 연 Git 조회에서만 로컬 폴더와 변경 없음을 구별한다", async () => {
  const api = setup({ local: true })
  const user = userEvent.setup()
  render(<ChangesPanel ko link={link} />)
  expect(await screen.findByText(/이 세션에 체크포인트가 없습니다/)).toBeTruthy()
  expect(api.list).not.toHaveBeenCalled()
  button("Git 변경").focus()
  await user.keyboard("{Enter}")
  expect(await screen.findByText(/Git 저장소가 아닙니다/)).toBeTruthy()
  expect(api.list).toHaveBeenCalledExactlyOnceWith({ link })
  const pending = Promise.withResolvers<GitListing>()
  api.list.mockReturnValueOnce(pending.promise.then(ok))
  fireEvent.click(button("새로 고침"))
  expect(screen.getByRole("status").textContent).toContain("조회 중")
  expect(screen.queryByText(/저장소가 아닙니다/)).toBeNull()
  pending.resolve(clean)
  expect(await screen.findByText(/변경 사항이 없습니다/)).toBeTruthy()
  expect(screen.getByText("topic")).toBeTruthy()
  fireEvent.click(button("체크포인트"))
  expect(await screen.findByRole("combobox", { name: "기록 범위" })).toBeTruthy()
  expect(api.list).toHaveBeenCalledTimes(2)
})

const mixed = {
  id: crypto.randomUUID(),
  path: "src/view.ts",
  staged: "modified",
  unstaged: "modified",
} as const
const diff: GitDiff = {
  comparisonId: crypto.randomUUID(),
  before: { text: "first\r\nold\r\n", mode: "100644" },
  after: { text: "first\r\n<img src=x>", mode: "100644" },
  blocks: [{ id: crypto.randomUUID(), before: { at: 1, count: 1 }, after: { at: 1, count: 1 } }],
}

test("R08-AC2 Git 줄 번호로 키보드 한 줄 또는 같은 쪽의 선택만 넘기고 문맥·반대쪽·미리보기를 섞지 않는다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  const blockId = crypto.randomUUID()
  api.diff.mockResolvedValueOnce(
    ok({
      ...diff,
      after: { text: "first\r\nnew\r\nnext", mode: "100644" },
      blocks: [{ id: blockId, before: { at: 1, count: 1 }, after: { at: 1, count: 2 } }],
    }),
  )
  const onComment = vi.fn()
  const user = userEvent.setup()
  render(<ChangesPanel ko={false} link={link} onComment={onComment} />)
  await user.click(button("Git changes"))
  await user.click(button("Staged: src/view.ts"))
  const added = button("Comment on added line 2")
  added.focus()
  await user.keyboard("{ArrowDown}{Enter}")
  const source = {
    kind: "git",
    path: mixed.path,
    revision: clean.revision,
    id: mixed.id,
    side: "staged",
    comparisonId: diff.comparisonId,
    blockId,
    version: "after",
    page: 0,
  }
  expect(document.activeElement).toBe(button("Comment on added line 3"))
  expect(onComment).toHaveBeenCalledExactlyOnceWith({
    source,
    range: {
      start: 10,
      end: 14,
      expected: "next",
      startLine: 3,
      startColumn: 1,
      endLine: 3,
      endColumn: 5,
    },
  })
  const choose = (from: string, to: string) => {
    const range = document.createRange()
    range.setStart(screen.getByText(from).firstChild as Text, 1)
    range.setEnd(screen.getByText(to).firstChild as Text, 2)
    const selected = document.getSelection()
    selected?.removeAllRanges()
    selected?.addRange(range)
    fireEvent.click(added)
  }
  choose("new", "next")
  expect(onComment).toHaveBeenLastCalledWith({
    source,
    range: {
      start: 7,
      end: 12,
      expected: "ew\nne",
      startLine: 2,
      startColumn: 2,
      endLine: 3,
      endColumn: 3,
    },
  })
  choose("old", "new")
  choose("first", "new")
  expect(onComment).toHaveBeenCalledTimes(2)
  expect(screen.getByRole("alert").textContent).toContain("one side")
  expect(api.preview).not.toHaveBeenCalled()
})
test("R09-AC1 같은 파일의 스테이징과 미스테이징을 각각 열어 원문과 줄 번호, 마지막 개행을 대조한다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  api.diff.mockResolvedValueOnce(ok(diff)).mockResolvedValueOnce(
    ok({
      ...diff,
      before: diff.after,
      after: { text: "first\r\nsaved\n", mode: "100644" as const },
    }),
  )
  const user = userEvent.setup()
  render(<ChangesPanel ko={false} link={link} />)
  await user.click(button("Git changes"))
  const staged = button("Staged: src/view.ts")
  staged.focus()
  await user.keyboard("{Enter}")
  expect(api.diff).toHaveBeenCalledExactlyOnceWith({
    link,
    revision: clean.revision,
    id: mixed.id,
    side: "staged",
  })
  expect(screen.getByText("old")).toBeTruthy()
  expect(screen.getByText("<img src=x>")).toBeTruthy()
  expect(screen.getByText(/After.*no final newline/i)).toBeTruthy()
  expect(screen.getByText(/Before.*CRLF/)).toBeTruthy()
  expect(screen.getByText("@@ -2,1 +2,1 @@")).toBeTruthy()
  expect(screen.getByText("−")).toBeTruthy()
  expect(screen.getByText("+")).toBeTruthy()
  expect(document.activeElement).toBe(button("Back to files"))
  await user.keyboard("{Escape}")
  expect(document.activeElement).toBe(button("Staged: src/view.ts"))
  await user.click(button("Unstaged: src/view.ts"))
  expect(api.diff).toHaveBeenLastCalledWith({
    link,
    revision: clean.revision,
    id: mixed.id,
    side: "unstaged",
  })
  expect(screen.getByText("saved")).toBeTruthy()
  expect(screen.getByText(/After.*LF/)).toBeTruthy()
  expect(screen.queryByText("old")).toBeNull()
  expect(api.list).toHaveBeenCalledTimes(1)
})

test("R09-AC1 긴 목록 끝의 미추적 파일에서 긴 블록을 다음 쪽으로 읽고 같은 목록 위치로 돌아간다", async () => {
  const files = Array.from({ length: 101 }, (_, index) => ({
    id: crypto.randomUUID(),
    path: `file-${index}.txt`,
    untracked: true as const,
  }))
  const api = setup({ ...clean, files })
  api.diff.mockResolvedValue(
    ok<GitDiff>({
      comparisonId: crypto.randomUUID(),
      before: null,
      after: { text: files.map((_, i) => `line-${i + 1}\n`).join(""), mode: "100644" },
      blocks: [
        { id: crypto.randomUUID(), before: { at: 0, count: 0 }, after: { at: 0, count: 101 } },
      ],
    }),
  )
  render(<ChangesPanel ko link={link} />)
  fireEvent.click(button("Git 변경"))
  expect(await screen.findByText("file-0.txt")).toBeTruthy()
  expect(screen.queryByText("file-100.txt")).toBeNull()
  fireEvent.click(button("다음 파일"))
  fireEvent.click(button("미추적: file-100.txt"))
  expect(await screen.findByText("line-1")).toBeTruthy()
  expect(screen.getByText("@@ -0,0 +1,101 @@")).toBeTruthy()
  expect(screen.queryByText("line-101")).toBeNull()
  fireEvent.click(button("다음 줄"))
  expect(screen.getByText("line-101")).toBeTruthy()
  expect(screen.getByText("101")).toBeTruthy()
  expect(screen.queryByText("line-1")).toBeNull()
  fireEvent.click(button("파일 목록"))
  expect(document.activeElement).toBe(button("미추적: file-100.txt"))
  expect(api.diff).toHaveBeenCalledExactlyOnceWith({
    link,
    revision: clean.revision,
    id: files[100]?.id,
    side: "untracked",
  })
})

test("R09-AC1 비교 불가 경로와 충돌은 열지 않고 다른 파일의 모드만 변경, 빈 파일 삭제를 구별한다", async () => {
  const api = setup({
    ...clean,
    files: [
      { id: crypto.randomUUID(), path: "merge.ts", blocked: "conflict" },
      { id: crypto.randomUUID(), path: "large.bin", blocked: "unsupported" },
      { id: crypto.randomUUID(), path: "run.sh", staged: "mode" },
      { id: crypto.randomUUID(), path: "empty.txt", unstaged: "deleted" },
    ],
  })
  api.diff
    .mockResolvedValueOnce(
      ok<GitDiff>({
        comparisonId: crypto.randomUUID(),
        before: { mode: "100644", text: "echo hi\n" },
        after: { mode: "100755", text: "echo hi\n" },
        blocks: [],
      }),
    )
    .mockResolvedValueOnce(
      ok<GitDiff>({
        comparisonId: crypto.randomUUID(),
        before: { mode: "100644", text: "" },
        after: null,
        blocks: [],
      }),
    )
  const user = userEvent.setup()
  render(<ChangesPanel ko link={link} />)
  await user.click(button("Git 변경"))
  expect(screen.getByText("merge.ts")).toBeTruthy()
  expect(screen.getByText("large.bin")).toBeTruthy()
  expect(screen.getByText(/충돌/)).toBeTruthy()
  expect(screen.getByText(/바이너리/)).toBeTruthy()
  expect(screen.queryByRole("button", { name: /merge.ts|large.bin/ })).toBeNull()
  await user.click(button("스테이징: run.sh"))
  expect(screen.getByText("100644")).toBeTruthy()
  expect(screen.getByText("100755")).toBeTruthy()
  expect(screen.getByText(/모드만 변경/)).toBeTruthy()
  await user.click(button("파일 목록"))
  await user.click(button("미스테이징: empty.txt"))
  expect(screen.getByText(/이전.*빈 파일/)).toBeTruthy()
  expect(screen.getByText(/이후.*파일 없음/)).toBeTruthy()
  expect(screen.queryByText(/마지막 줄바꿈 없음/)).toBeNull()
})

test("R09-AC1 취소한 비교는 무시하고 만료된 기준은 새로 조회해야 하며 실패를 변경 없음으로 보이지 않는다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  const late = Promise.withResolvers<GitDiff>()
  const stale = {
    requestId: crypto.randomUUID(),
    ok: false as const,
    error: { code: "stale" as const, messageKey: "stale", retryable: true },
  }
  api.diff.mockReturnValueOnce(late.promise.then(ok)).mockResolvedValueOnce(stale)
  const user = userEvent.setup()
  render(<ChangesPanel ko={false} link={link} />)
  await user.click(button("Git changes"))
  await user.click(button("Staged: src/view.ts"))
  expect(screen.getByRole("status").textContent).toContain("Comparing")
  await user.click(button("Back to files"))
  await user.click(button("Unstaged: src/view.ts"))
  await act(async () => late.resolve(diff))
  expect(screen.getByRole("alert").textContent).toMatch(/out of date.*Refresh/)
  expect(screen.queryByText("old")).toBeNull()
  expect(screen.queryByText("src/view.ts")).toBeNull()
  api.list.mockResolvedValueOnce({ ...stale, error: { ...stale.error, code: "unsupported" } })
  await user.click(button("Refresh"))
  expect(screen.getByRole("alert").textContent).toMatch(/repository.*not supported/i)
  expect(screen.queryByText(/No changes/)).toBeNull()
  api.list.mockRejectedValueOnce(Error("internal error"))
  await user.click(button("Refresh"))
  expect(screen.getByRole("alert").textContent).toMatch(/connection/i)
  expect(screen.queryByText(/internal error/)).toBeNull()
})

test("R09-AC1 중간 줄바꿈만 바뀐 블록과 떨어진 두 번째 블록의 위치와 문맥을 구별한다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  api.diff.mockResolvedValue(
    ok<GitDiff>({
      comparisonId: crypto.randomUUID(),
      before: { mode: "100644", text: "unchanged\nsame\r\nbetween\nlast\n" },
      after: { mode: "100644", text: "unchanged\nsame\nbetween\nend\nlast\n" },
      blocks: [
        { id: crypto.randomUUID(), before: { at: 1, count: 1 }, after: { at: 1, count: 1 } },
        { id: crypto.randomUUID(), before: { at: 3, count: 0 }, after: { at: 3, count: 1 } },
      ],
    }),
  )
  const user = userEvent.setup()
  render(<ChangesPanel ko={false} link={link} />)
  await user.click(button("Git changes"))
  await user.click(button("Staged: src/view.ts"))
  expect(screen.getByText("CRLF")).toBeTruthy()
  expect(screen.getByText("LF")).toBeTruthy()
  expect(screen.getByText("unchanged")).toBeTruthy()
  expect(screen.getByText("between")).toBeTruthy()
  expect(screen.getByText("@@ -3,0 +4,1 @@")).toBeTruthy()
  expect(screen.getByText("end")).toBeTruthy()
  expect(screen.getByText("last")).toBeTruthy()
})

test("R09-AC1 선택한 결과를 표시할 수 없으면 원문 비교가 아닌 선택을 줄이도록 안내한다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  api.diff.mockResolvedValue(ok(diff))
  api.preview.mockResolvedValue({
    requestId: crypto.randomUUID(),
    ok: false,
    error: { code: "unsupported", messageKey: "unsupported", retryable: false },
  })
  const user = userEvent.setup()
  render(<ChangesPanel ko link={link} />)
  await user.click(button("Git 변경"))
  await user.click(button("미스테이징: src/view.ts"))
  await user.click(button("스테이징 미리보기 · 파일 전체"))
  expect(screen.getByRole("alert").textContent).toContain("더 적은 변경 묶음")
  expect(screen.getByRole("alert").textContent).not.toContain("원문을 비교")
})
test.each(["size", "lines"] as const)(
  "R09-AC1 결과 한도(%s)를 삭제로 보이지 않고 새 비교로 안내한다",
  async (limit) => {
    const api = setup({ ...clean, files: [mixed] })
    api.diff.mockResolvedValue(ok(diff))
    api.preview.mockResolvedValue(ok({ limit }))
    const user = userEvent.setup()
    render(<ChangesPanel ko link={link} />)
    await user.click(button("Git 변경"))
    await user.click(button("미스테이징: src/view.ts"))
    await user.click(button("스테이징 미리보기 · 파일 전체"))
    const alert = screen.getByRole("alert")
    expect(alert.textContent).toContain(limit === "size" ? "1 MiB" : "50,000줄")
    expect(alert.textContent).toContain("더 적은 변경 묶음")
    expect(screen.queryByRole("button", { name: /미리보기/ })).toBeNull()
    await user.keyboard("{Escape}")
    await user.click(button("미스테이징: src/view.ts"))
    expect(api.diff).toHaveBeenCalledTimes(2)
    expect(api.preview).toHaveBeenCalledTimes(1)
  },
)
test("R09-AC1 선택한 변경만 되돌린 인덱스 결과에서 나머지 스테이징과 파일 목록 포커스를 보존한다", async () => {
  const api = setup({ ...clean, files: [mixed] })
  const first = crypto.randomUUID()
  const last = crypto.randomUUID()
  api.diff.mockResolvedValue(
    ok<GitDiff>({
      ...diff,
      before: { text: "old\ncommon\nstart\n", mode: "100644" },
      after: { text: "new\ncommon\nfinish\n", mode: "100644" },
      blocks: [
        { id: first, before: { at: 0, count: 1 }, after: { at: 0, count: 1 } },
        { id: last, before: { at: 2, count: 1 }, after: { at: 2, count: 1 } },
      ],
    }),
  )
  api.preview.mockResolvedValue(
    ok({
      path: mixed.path,
      action: "unstage" as const,
      selection: [first],
      result: { text: "old\ncommon\nfinish\n", mode: "100644" as const },
    }),
  )
  const user = userEvent.setup()
  render(<ChangesPanel ko={false} link={link} />)
  await user.click(button("Git changes"))
  const entry = button("Staged: src/view.ts")
  await user.click(entry)
  const box = screen.getByRole("checkbox", { name: /-1,1 .*1,1/ })
  box.focus()
  await user.keyboard(" ")
  await user.click(button("Preview Unstage · 1 of 2"))
  expect(api.preview).toHaveBeenCalledExactlyOnceWith({
    link,
    revision: clean.revision,
    id: mixed.id,
    side: "staged",
    comparisonId: diff.comparisonId,
    action: "unstage",
    selection: [first],
  })
  expect(screen.getByRole("heading", { name: "Index after Unstage" })).toBe(document.activeElement)
  expect(screen.getByText("finish")).toBeTruthy()
  expect(screen.getByText("old")).toBeTruthy()
  expect(screen.queryByText("new")).toBeNull()
  expect(screen.queryByText("start")).toBeNull()
  expect(screen.getByText(/Unselected changes stay staged/)).toBeTruthy()
  expect(screen.queryByRole("checkbox")).toBeNull()
  await user.keyboard("{Escape}")
  expect(document.activeElement).toBe(entry)
})

test.each([true, false])(
  "R09-AC1 비어 있는 결과와 인덱스 삭제를 구별한다 (삭제: %s)",
  async (deleted) => {
    const file = {
      id: mixed.id,
      path: mixed.path,
      unstaged: deleted ? ("deleted" as const) : ("modified" as const),
    }
    const api = setup({ ...clean, files: [file] })
    const result = deleted ? null : { text: "", mode: "100644" as const }
    api.diff.mockResolvedValue(
      ok({
        ...diff,
        after: result,
        blocks: [
          { id: crypto.randomUUID(), before: { at: 0, count: 2 }, after: { at: 0, count: 0 } },
        ],
      }),
    )
    api.preview.mockResolvedValue(
      ok({ path: mixed.path, result, action: "stage" as const, selection: "all" as const }),
    )
    const user = userEvent.setup()
    render(<ChangesPanel ko link={link} />)
    await user.click(button("Git 변경"))
    await user.click(button("미스테이징: src/view.ts"))
    await user.click(button("스테이징 미리보기 · 파일 전체"))
    expect(screen.getByText(deleted ? "인덱스에서 삭제" : "빈 파일")).toBeTruthy()
    expect(screen.queryByText(deleted ? "빈 파일" : "인덱스에서 삭제")).toBeNull()
  },
)
