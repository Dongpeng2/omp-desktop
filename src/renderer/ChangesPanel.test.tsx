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
    diff: vi.fn<Api["diff"]>(),
  }
  const checkpoint = { list: vi.fn().mockResolvedValue(ok({ items: [], interruptions: [] })) }
  vi.stubGlobal("desktop", { changes, checkpoint })
  return changes
}
function button(name: string | RegExp) {
  return screen.getByRole("button", { name })
}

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
