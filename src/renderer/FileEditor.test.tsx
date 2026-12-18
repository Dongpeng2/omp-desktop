// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CodeSelection, DocumentView } from "../shared/files"
import { FileEditor } from "./FileEditor"

const target = { projectId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }
const entry = { path: "notes/문서.md", directory: false, line: 2, column: 4, text: "한글" }
const text = "# 제목\r\n여기 한글\n"
const opened: DocumentView = {
  handle: crypto.randomUUID(),
  relativePath: entry.path,
  revision: 10,
  original: text,
  edited: text,
  current: text,
  bom: true,
  currentBom: true,
  dirty: false,
  conflict: false,
}
const key = { ...target, handle: opened.handle, revision: opened.revision }
const ok = <T,>(data: T) => ({ ok: true, data })
const failure = { ok: false, error: { code: "io" } }

beforeEach(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
})

async function open(onComment?: (selection: CodeSelection) => void, view = opened) {
  const files = {
    read: vi.fn().mockResolvedValue(ok(view)),
    draft: vi.fn(),
    save: vi.fn(),
    close: vi.fn().mockResolvedValue(ok(true)),
    discard: vi.fn().mockResolvedValue(ok(true)),
  }
  vi.stubGlobal("desktop", { files })
  const onClose = vi.fn()
  render(
    <StrictMode>
      <FileEditor
        ko
        target={target}
        entry={{ ...entry, path: view.relativePath }}
        onClose={onClose}
        onComment={onComment}
      />
    </StrictMode>,
  )
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "파일 내용" })
  return { files, onClose, input }
}

test("R08-AC1 열기 보류 중 자동으로 다시 읽지 않고 사용자가 원할 때 같은 문서를 연다", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: { code: "busy" } })
    .mockResolvedValue(ok(opened))
  vi.stubGlobal("desktop", { files: { read } })
  render(<FileEditor ko target={target} entry={entry} onClose={vi.fn()} />)
  expect((await screen.findByRole("alert")).textContent).toContain(
    "다른 작업이 끝난 뒤 다시 시도하세요.",
  )
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }))
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "파일 내용" })
  expect(input.value).toBe("# 제목\n여기 한글\n")
  expect(screen.queryByRole("alert")).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenLastCalledWith({ ...target, path: entry.path, inspectionId: undefined })
})

test("R12-AC4·R08-AC1 프로젝트 Skill 원본 비교에서 편집·선택을 유지하고 불러온 본문과 대조한다", async () => {
  const original = "# 제목\r\n여기 한글\r<img src=x> [링크](https://example.invalid)\n"
  const { files, input } = await open(undefined, {
    ...opened,
    relativePath: ".agents/skills/guide/SKILL.md",
    original,
    current: original,
    edited: "# 제목\n여기 한글\n새 문장\n",
    dirty: true,
  })
  const compare = screen.getByRole<HTMLButtonElement>("button", { name: "원본 비교" })
  expect(screen.queryByRole("button", { name: "Skill 형식 확인" })).toBeNull()
  fireEvent.compositionStart(input)
  expect(compare.disabled).toBe(true)
  fireEvent.compositionEnd(input)
  input.setSelectionRange(5, 10)
  compare.focus()
  fireEvent.click(compare)
  expect(document.activeElement).toBe(compare)
  expect(compare.getAttribute("aria-pressed")).toBe("true")
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("여기 한글")
  const source = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "불러온 원본" })
  expect(source.readOnly).toBe(true)
  expect(source.value).toBe("# 제목\n여기 한글\n<img src=x> [링크](https://example.invalid)\n")
  expect(document.querySelector("img,a,script,[src],[href]")).toBeNull()
  expect(screen.getByText("처음 다른 줄: 3")).toBeTruthy()
  expect(files.read).toHaveBeenCalledOnce()
  expect(files.draft).not.toHaveBeenCalled()
  files.draft.mockResolvedValueOnce(ok(11))
  input.focus()
  fireEvent.change(input, { target: { value: source.value } })
  expect(screen.getByText("본문 동일")).toBeTruthy()
  expect(document.activeElement).toBe(input)
  expect(files.draft).toHaveBeenCalledExactlyOnceWith({ ...key, text: source.value })
  fireEvent.click(screen.getByRole("button", { name: "미리 보기" }))
  await act(() => vi.dynamicImportSettled())
  expect(screen.queryByRole("textbox", { name: "불러온 원본" })).toBeNull()
  expect(await screen.findByRole("heading", { name: "제목" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "원문" }))
  expect(input.value).toBe(source.value)
  expect(files.save).not.toHaveBeenCalled()
})

test("R12-AC4·R08-AC3 프로젝트 Skill 원본 비교는 저장 후 갱신하고 충돌 시 디스크와 비교하며 초점을 유지한다", async () => {
  const skill = { ...opened, relativePath: ".agents/skills/guide/SKILL.md" }
  const { files, input } = await open(undefined, skill)
  fireEvent.click(screen.getByRole("button", { name: "원본 비교" }))
  const source = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "불러온 원본" })
  const saved = { ...skill, original: "", current: "", edited: "", revision: 12 }
  files.draft.mockResolvedValueOnce(ok(11)).mockResolvedValueOnce(ok(13))
  files.save.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(
    ok({
      ...saved,
      edited: "다음 입력",
      current: "외부 변경",
      revision: 13,
      dirty: true,
      conflict: true,
    }),
  )
  fireEvent.change(input, { target: { value: "" } })
  expect(screen.getByText("처음 다른 줄: 1")).toBeTruthy()
  fireEvent.keyDown(input, { key: "s", ctrlKey: true })
  await screen.findByText("저장했습니다.")
  expect(source.value).toBe("")
  expect(screen.getByText("본문 동일")).toBeTruthy()
  fireEvent.change(input, { target: { value: "다음 입력" } })
  source.focus()
  fireEvent.keyDown(source, { key: "s", ctrlKey: true })
  await screen.findByText("외부 변경")
  expect(screen.queryByRole("button", { name: "원본 비교" })).toBeNull()
  expect(screen.queryByRole("textbox", { name: "불러온 원본" })).toBeNull()
  expect(input.value).toBe("다음 입력")
  expect(document.activeElement).toBe(input)
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "저장" }).disabled).toBe(true)
})

test("R12-AC4 하위 프로젝트의 동명 문서에는 프로젝트 Skill 원본 비교를 제공하지 않는다", async () => {
  await open(undefined, { ...opened, relativePath: "other/.agents/skills/guide/SKILL.md" })
  expect(screen.queryByRole("button", { name: "원본 비교" })).toBeNull()
})

test("R12-AC4 확인한 프로젝트 Skill의 검사 결과는 현재 편집본에만 남고 검사가 저장하지 않는다", async () => {
  const path = ".agents/skills/guide/SKILL.md"
  const original = "---\nname: first/second\n---\n문서"
  const files = {
    read: vi.fn().mockResolvedValue(
      ok({
        ...opened,
        relativePath: path,
        original,
        edited: original,
        current: original,
        bom: false,
        currentBom: false,
      }),
    ),
    draft: vi.fn().mockResolvedValue(ok(11)),
    save: vi.fn(),
  }
  vi.stubGlobal("desktop", { files })
  render(
    <FileEditor
      ko
      target={target}
      entry={{ path, directory: false }}
      inspectionId={crypto.randomUUID()}
      onClose={vi.fn()}
    />,
  )
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "파일 내용" })
  const check = screen.getByRole<HTMLButtonElement>("button", { name: "Skill 형식 확인" })
  fireEvent.click(check)
  expect(screen.getByRole("alert").textContent).toContain("경로 구분자")
  expect(input.value).toBe(original)
  expect(files.draft).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "원본 비교" }))
  expect(screen.getByRole("alert").textContent).toContain("경로 구분자")
  fireEvent.compositionStart(input)
  expect(check.disabled).toBe(true)
  expect(screen.queryByRole("alert")).toBeNull()
  fireEvent.compositionEnd(input)
  fireEvent.change(input, { target: { value: "" } })
  await waitFor(() => expect(files.draft).toHaveBeenCalledOnce())
  fireEvent.click(check)
  expect(screen.getByRole("alert").textContent).toContain("비어 있습니다")
  expect(files.save).not.toHaveBeenCalled()
})

function cancel() {
  const event = new Event("cancel", { cancelable: true })
  fireEvent(screen.getByRole("dialog"), event)
  expect(event.defaultPrevented).toBe(true)
}

test("R08-AC2 원문에서 선택한 범위와 현재 편집본만 넘기고 조합·미리 보기에서는 막는다", async () => {
  const onComment = vi.fn()
  const { files, input } = await open(onComment)
  const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "선택에 의견 달기" })
  input.focus()
  input.setSelectionRange(6, 10, "backward")
  fireEvent.select(input)
  fireEvent.click(button())
  expect(onComment).toHaveBeenCalledExactlyOnceWith({
    source: { kind: "editor", path: entry.path, revision: 10, handle: opened.handle },
    range: {
      start: 6,
      end: 10,
      expected: "기 한글",
      startLine: 2,
      startColumn: 2,
      endLine: 2,
      endColumn: 6,
    },
  })
  expect(files.draft).not.toHaveBeenCalled()
  expect(files.save).not.toHaveBeenCalled()
  fireEvent.compositionStart(input)
  expect(button().disabled).toBe(true)
  fireEvent.compositionEnd(input)
  const storing = Promise.withResolvers<unknown>()
  files.draft.mockReturnValueOnce(storing.promise)
  fireEvent.change(input, { target: { value: "새 줄\n다음" } })
  input.setSelectionRange(4, 6)
  fireEvent.select(input)
  expect(button().disabled).toBe(true)
  await act(async () => storing.resolve(ok(11)))
  fireEvent.click(button())
  expect(onComment).toHaveBeenLastCalledWith({
    source: { kind: "editor", path: entry.path, revision: 11, handle: opened.handle },
    range: {
      start: 4,
      end: 6,
      expected: "다음",
      startLine: 2,
      startColumn: 1,
      endLine: 2,
      endColumn: 3,
    },
  })
  fireEvent.click(screen.getByRole("button", { name: "미리 보기" }))
  expect(screen.queryByRole("button", { name: "선택에 의견 달기" })).toBeNull()
})
test("R08-AC1 검색 일치만 선택하고 조합·암호화 실패 때 닫지 않으며 최신 revision을 반납한 뒤에만 닫는다", async () => {
  const { files, input, onClose } = await open()
  expect(files.read).toHaveBeenCalledTimes(1)
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("한글")
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: "한" } })
  cancel()
  expect(files.close).not.toHaveBeenCalled()
  const first = Promise.withResolvers<unknown>()
  files.draft.mockReturnValueOnce(first.promise).mockResolvedValueOnce(failure)
  fireEvent.compositionEnd(input)
  fireEvent.change(input, { target: { value: "한글\n" } })
  cancel()
  await act(async () => first.resolve(ok(11)))
  expect(files.draft).toHaveBeenLastCalledWith({ ...key, revision: 11, text: "한글\n" })
  expect(screen.getByRole("alert").textContent).toContain("암호화")
  expect(files.close).not.toHaveBeenCalled()
  expect(input.value).toBe("한글\n")
  files.draft.mockResolvedValueOnce(ok(12))
  const closing = Promise.withResolvers<unknown>()
  files.close.mockReturnValueOnce(closing.promise)
  fireEvent.click(screen.getByRole("button", { name: "닫기" }))
  await waitFor(() => expect(files.close).toHaveBeenCalledWith({ ...key, revision: 12 }))
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => closing.resolve(ok(true)))
  expect(onClose).toHaveBeenCalledTimes(1)
})

test("R08-AC3 저장한 버전 뒤의 입력을 지우지 않고 충돌한 디스크와 비교하며 폐기 성공 후에만 나간다", async () => {
  const { files, input, onClose } = await open()
  const saving = Promise.withResolvers<unknown>()
  files.draft.mockResolvedValueOnce(ok(11)).mockResolvedValueOnce(ok(13))
  files.save.mockReturnValueOnce(saving.promise)
  fireEvent.change(input, { target: { value: "첫 입력\n" } })
  fireEvent.keyDown(input, { key: "s", ctrlKey: true })
  await waitFor(() => expect(files.save).toHaveBeenCalledWith({ ...key, revision: 11 }))
  fireEvent.change(input, { target: { value: "다음 입력\n" } })
  cancel()
  expect(files.close).not.toHaveBeenCalled()
  await act(async () => saving.resolve(ok({ ...opened, edited: "첫 입력\r\n", revision: 12 })))
  expect(input.value).toBe("다음 입력\n")
  expect(files.draft).toHaveBeenLastCalledWith({ ...key, revision: 12, text: "다음 입력\n" })
  files.save.mockResolvedValueOnce(
    ok({
      ...opened,
      edited: "다음 입력\n",
      current: "외부 변경",
      revision: 13,
      dirty: true,
      conflict: true,
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "저장" }))
  expect(await screen.findByText("외부 변경")).toBeTruthy()
  expect(input.value).toBe("다음 입력\n")
  const discard = screen.getByRole("button", { name: "변경 사항 폐기" })
  const discarding = Promise.withResolvers<unknown>()
  files.discard.mockReturnValueOnce(discarding.promise)
  fireEvent.click(discard)
  cancel()
  await act(async () => discarding.resolve({ ok: false, error: { code: "cancelled" } }))
  expect(onClose).not.toHaveBeenCalled()
  expect(input.value).toBe("다음 입력\n")
  fireEvent.click(discard)
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  expect(files.discard).toHaveBeenLastCalledWith({ ...key, revision: 13 })
  expect(files.close).not.toHaveBeenCalled()
})

test("R08-AC1 편집본 미리 보기에 링크·이미지·HTML을 실행하지 않으며 원문으로 돌아가도 편집을 유지한다", async () => {
  const { files, input } = await open()
  const draft =
    "# 한글\n![로고](https://example.invalid/image) [주소](https://example.invalid)\n<img src=x>"
  files.draft.mockResolvedValueOnce(ok(11))
  fireEvent.change(input, { target: { value: draft } })
  fireEvent.click(screen.getByRole("button", { name: "미리 보기" }))
  await act(() => vi.dynamicImportSettled())
  expect(await screen.findByRole("heading", { name: "한글" })).toBeTruthy()
  expect(document.querySelector("img,a,script,[src],[href]")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "원문" }))
  expect(input.value).toBe(draft)
})

test("R08-AC3 마지막 입력 이벤트 전 닫아도 실제 본문을 암호화하고 반납 실패 시 그대로 재시도한다", async () => {
  const { files, input, onClose } = await open()
  const next = "마지막 입력\n"
  input.value = next
  files.draft.mockResolvedValueOnce(ok(11))
  files.close.mockRejectedValueOnce(new Error("disconnected"))
  cancel()
  await screen.findByRole("alert")
  expect(files.draft).toHaveBeenCalledWith({ ...key, text: next })
  expect(input.value).toBe(next)
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }))
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  expect(files.close).toHaveBeenLastCalledWith({ ...key, revision: 11 })
})
