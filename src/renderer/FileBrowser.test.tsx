// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import type { FileEntry, FilePage } from "../shared/files"
import { FileBrowser } from "./FileBrowser"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Api = Window["desktop"]["files"]
const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
const note = { path: "docs/문서.md", directory: false }
const hit = { ...note, line: 2, column: 4, text: "한글" }
function ok<T>(data: T) {
  return { requestId: crypto.randomUUID(), ok: true as const, data }
}
function page(items: FileEntry[], more?: Partial<FilePage>) {
  return ok({ items, skipped: 0, unsupported: 0, truncated: false, ...more })
}
function setup() {
  const api = {
    pending: vi.fn<Api["pending"]>().mockResolvedValue(ok([])),
    list: vi.fn<Api["list"]>().mockResolvedValue(page([{ path: "docs", directory: true }])),
    search: vi.fn<Api["search"]>().mockResolvedValue(page([hit])),
    cancel: vi.fn<Api["cancel"]>().mockResolvedValue(ok(false)),
  }
  vi.stubGlobal("desktop", { files: api })
  return api
}
function search(value: string) {
  const input = screen.getByRole("searchbox", { name: "파일 이름과 내용 검색" })
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: "Enter" })
  return input
}

test("R08-AC1 취소가 늦어도 마지막 검색만 열고 검색어를 지우면 트리로 돌아간다", async () => {
  const api = setup()
  const late = Promise.withResolvers<Awaited<ReturnType<Api["search"]>>>()
  api.search.mockReturnValueOnce(late.promise)
  const open = vi.fn()
  render(<FileBrowser ko target={target} onOpen={open} epoch={0} />)
  await screen.findByRole("button", { name: "docs" })
  search("이전")
  const input = search("한글")
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith({
    ...target,
    scanId: api.search.mock.calls[0]?.[0].scanId,
  })
  await screen.findByRole("button", { name: /문서.md.*2:4/ })
  await act(async () => late.resolve(page([{ path: "이전.txt", directory: false }])))
  expect(screen.queryByText("이전.txt")).toBeNull()
  expect(screen.queryByRole("button", { name: "docs" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /문서.md.*2:4/ }))
  expect(open).toHaveBeenCalledExactlyOnceWith(hit)
  fireEvent.change(input, { target: { value: "" } })
  expect(await screen.findByRole("button", { name: "docs" })).toBeTruthy()
  expect(screen.queryByText("2:4")).toBeNull()
})

test("R08-AC1 접은 폴더만 취소하고 편집 종료와 작업 위치 변경 시 복구본과 트리를 다시 읽는다", async () => {
  const api = setup()
  const left = Promise.withResolvers<Awaited<ReturnType<Api["list"]>>>()
  const right = Promise.withResolvers<Awaited<ReturnType<Api["list"]>>>()
  const oldDrafts = Promise.withResolvers<Awaited<ReturnType<Api["pending"]>>>()
  api.list
    .mockResolvedValueOnce(
      page([
        { path: "src", directory: true },
        { path: "docs", directory: true },
      ]),
    )
    .mockReturnValueOnce(left.promise)
    .mockReturnValueOnce(right.promise)
  api.pending.mockResolvedValueOnce(ok([note.path])).mockReturnValueOnce(oldDrafts.promise)
  const open = vi.fn()
  const view = render(<FileBrowser ko target={target} onOpen={open} epoch={0} />)
  fireEvent.click(await screen.findByRole("button", { name: /복구.*docs\/문서.md/ }))
  expect(open).toHaveBeenCalledExactlyOnceWith(note)
  const src = screen.getByRole("button", { name: "src" })
  fireEvent.click(src)
  fireEvent.click(screen.getByRole("button", { name: "docs" }))
  fireEvent.click(src)
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith({
    ...target,
    scanId: api.list.mock.calls[1]?.[0].scanId,
  })
  await act(async () => right.resolve(page([note])))
  fireEvent.click(screen.getByRole("button", { name: "문서.md" }))
  expect(open).toHaveBeenCalledTimes(2)
  expect(open).toHaveBeenLastCalledWith(note)
  view.rerender(<FileBrowser ko target={target} onOpen={open} epoch={1} />)
  expect(await screen.findByRole("button", { name: "docs", expanded: false })).toBeTruthy()
  expect(screen.queryByText(note.path)).toBeNull()
  const next = { ...target, workspaceId: crypto.randomUUID() }
  api.list.mockResolvedValueOnce(page([{ path: "다른.md", directory: false }]))
  view.rerender(<FileBrowser ko target={next} onOpen={open} epoch={1} />)
  expect(await screen.findByRole("button", { name: "다른.md" })).toBeTruthy()
  await act(async () => {
    oldDrafts.resolve(ok([note.path]))
    left.resolve(page([{ path: "src/비공개.ts", directory: false }]))
  })
  expect(api.pending.mock.calls.map(([w]) => w)).toEqual([target, target, next])
  expect(screen.queryByText(/문서.md|비공개/)).toBeNull()
})

test("R08-AC1 일부만 읽은 결과의 생략을 표시하고 만료된 다음 페이지는 처음부터 다시 검색한다", async () => {
  const api = setup()
  const next = crypto.randomUUID()
  api.search
    .mockResolvedValueOnce(page([hit], { skipped: 3, unsupported: 2, next, truncated: true }))
    .mockResolvedValueOnce({
      requestId: crypto.randomUUID(),
      ok: false,
      error: { code: "stale", messageKey: "stale", retryable: true },
    })
    .mockResolvedValueOnce(page([{ ...note, path: "docs/한글 문서.md" }]))
  render(<FileBrowser ko target={target} onOpen={vi.fn()} epoch={0} />)
  await screen.findByRole("button", { name: "docs" })
  search("한글")
  await screen.findByRole("button", { name: /2:4/ })
  expect(screen.getByText(/생략 3/)).toBeTruthy()
  expect(screen.getByText(/미지원 2/)).toBeTruthy()
  expect(screen.getByText(/일부만/)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "다음 페이지" }))
  expect(api.search.mock.calls[1]?.[0]).toMatchObject({ ...target, query: "한글", cursor: next })
  expect((await screen.findByRole("alert")).textContent).toMatch(/오래/)
  expect(screen.queryByText("2:4")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }))
  await screen.findByRole("button", { name: /문서.md.*파일 이름/ })
  expect(api.search.mock.calls[2]?.[0].cursor).toBeUndefined()
})

test("R08-AC1 한글 조합 확정은 검색하지 않고 중단 뒤 다음 페이지의 일치 위치를 키보드로 연다", async () => {
  const api = setup()
  const late = Promise.withResolvers<Awaited<ReturnType<Api["search"]>>>()
  const next = crypto.randomUUID()
  const second = { ...hit, column: 9 }
  api.search
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(page([hit], { next, truncated: true }))
    .mockResolvedValueOnce(page([second]))
  const open = vi.fn()
  const user = userEvent.setup()
  render(<FileBrowser ko target={target} onOpen={open} epoch={0} />)
  const input = screen.getByRole("searchbox")
  await user.click(input)
  fireEvent.change(input, { target: { value: "한글" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  expect(api.search).not.toHaveBeenCalled()
  await user.keyboard("{Enter}")
  await user.click(screen.getByRole("button", { name: "중단" }))
  expect(api.cancel).toHaveBeenCalledWith({
    ...target,
    scanId: api.search.mock.calls[0]?.[0].scanId,
  })
  await user.click(screen.getByRole("button", { name: "다시 시도" }))
  await user.click(await screen.findByRole("button", { name: "다음 페이지" }))
  await act(async () => late.resolve(page([])))
  await user.click(input)
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}")
  expect(open).toHaveBeenCalledExactlyOnceWith(second)
  await user.keyboard("{Escape}")
  expect(await screen.findByRole("button", { name: "docs" })).toBeTruthy()
  expect(document.activeElement).toBe(input)
})
