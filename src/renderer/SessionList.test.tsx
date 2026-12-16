// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { ErrorCode } from "../shared/ipc"
import type { Edit, Session } from "../shared/session"
import { useProjects } from "./ProjectControls"
import { SessionList } from "./SessionList"
import { useSessions } from "./useSessions"

afterEach(cleanup)

const entry = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  revision: 3,
}
const session: Session = {
  ...entry,
  title: "한글 제목",
  pinned: false,
  state: "idle",
  folder: "active",
  kind: "local",
}

test("R01-AC5 닫은 검색의 늦은 응답과 조회 실패는 다음 팔레트의 결과가 되지 않는다", async () => {
  const revoked = crypto.randomUUID()
  const disconnected = crypto.randomUUID()
  const result = (data: Session[]) => ({ ok: true, data })
  const first = Promise.withResolvers<ReturnType<typeof result>>()
  const next = Promise.withResolvers<ReturnType<typeof result>>()
  const list = vi.fn().mockResolvedValue(result([]))
  vi.stubGlobal("desktop", {
    project: {
      list: async () => ({
        ok: true,
        data: {
          projects: [
            { projectId: entry.projectId, trusted: true },
            { projectId: revoked, trusted: false },
          ],
          storageReadOnly: false,
        },
      }),
    },
    session: { list, onDisconnect: vi.fn() },
    chat: { onUpdate: vi.fn(), onFlush: vi.fn() },
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const flush = { current: null }
  const view = renderHook((opened) => useSessions(true, useProjects(true, flush), flush, opened), {
    initialProps: false,
  })
  await waitFor(() => expect(view.result.current.pending).toBe(false))
  await act(async () => view.result.current.setQuery("필터"))
  list
    .mockResolvedValueOnce(first.promise)
    .mockResolvedValueOnce({ ok: false, error: { code: "io" } })
    .mockResolvedValueOnce(next.promise)
  view.rerender(true)
  view.rerender(false)
  view.rerender(true)
  await waitFor(() => expect(view.result.current.paletteItems).toBeNull())
  view.rerender(false)
  view.rerender(true)
  await act(async () => first.resolve(result([{ ...session, title: "이전 창" }])))
  expect(view.result.current.paletteItems).toBeUndefined()
  await act(async () =>
    next.resolve(
      result([
        session,
        { ...session, sessionId: crypto.randomUUID(), projectId: revoked },
        { ...session, sessionId: crypto.randomUUID(), projectId: disconnected },
      ]),
    ),
  )
  expect(view.result.current.paletteItems).toEqual([session])
  expect(view.result.current.items).toEqual([])
  expect(view.result.current.query).toBe("필터")
})

function list(items: Session[], ko = true) {
  const open = vi.fn<(s: Session) => void>()
  const edit = vi.fn<(e: Edit) => Promise<ErrorCode | undefined>>().mockResolvedValue(undefined)
  const props = { items, ko, open, edit, selectedId: session.sessionId, pending: false }
  const { rerender } = render(<SessionList {...props} />)
  return {
    user: userEvent.setup(),
    open,
    edit,
    update: (next: Partial<typeof props>) => rerender(<SessionList {...props} {...next} />),
  }
}

test("R03-AC4 세션별 상태와 현재 선택을 구분하고, 제목 없는 세션도 키보드로 연다", async () => {
  const states: [Session["state"], string][] = [
    ["running", "실행 중"],
    ["approval", "승인 대기"],
    ["question", "답변 대기"],
    ["completed", "완료"],
    ["aborted", "중단"],
    ["error", "오류"],
    ["unknown", "상태 확인 불가"],
  ]
  const others = states.map(([state]) => ({
    ...session,
    sessionId: crypto.randomUUID(),
    state,
    title: "",
  }))
  const { user, open, update } = list([session, ...others])
  expect(screen.getByRole("button", { name: session.title, current: true })).toBeTruthy()
  for (const [, label] of states) {
    expect(
      screen.getByRole("button", { name: "새 세션", description: new RegExp(label) }),
    ).toBeTruthy()
  }
  screen.getByRole("button", { name: "새 세션", description: /승인 대기/ }).focus()
  await user.keyboard("{Enter}")
  expect(open).toHaveBeenCalledWith(others[1])
  update({ ko: false, pending: true })
  await user.click(screen.getByRole("button", { name: "New session", description: /Running/ }))
  expect(open).toHaveBeenCalledTimes(1)
})

test("R03-AC5 같은 제목인 두 세션의 고정 그룹·메뉴·변경 대상은 ID로 구분한다", async () => {
  const pinned = {
    ...session,
    sessionId: crypto.randomUUID(),
    pinned: true,
    kind: "worktree" as const,
  }
  const { user, edit, update } = list([session, pinned])
  const [first, second] = screen.getAllByRole("list")
  expect(first).toBe(screen.getByRole("list", { name: "고정" }))
  expect(second).toBe(screen.getByRole("list", { name: "세션" }))
  const menu = `${session.title} 메뉴`
  const toggle = within(screen.getByRole("list", { name: "세션" })).getByRole("button", {
    name: menu,
    description: /Local/,
  })
  toggle.focus()
  await user.keyboard("{ArrowDown}")
  expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0])
  await user.keyboard("{Escape}")
  expect(document.activeElement).toBe(toggle)
  expect(screen.queryByRole("menu")).toBeNull()
  await user.click(toggle)
  await user.click(screen.getByRole("menuitem", { name: "고정" }))
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, action: "pin", pinned: true })
  update({ ko: false })
  await user.click(
    within(screen.getByRole("list", { name: "Pinned" })).getByRole("button", {
      name: `${session.title} menu`,
      description: /Worktree/,
    }),
  )
  await user.click(screen.getByRole("menuitem", { name: "Unpin" }))
  expect(edit).toHaveBeenLastCalledWith({
    ...entry,
    sessionId: pinned.sessionId,
    action: "pin",
    pinned: false,
  })
})

test("R03-AC5 이름 편집은 한글 조합 Enter와 취소를 무시하고 확인된 제목만 표시한다", async () => {
  const { user, edit, update } = list([session])
  const toggle = screen.getByRole("button", { name: `${session.title} 메뉴` })
  toggle.focus()
  await user.keyboard("{Enter}{ArrowDown}")
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "고정" }))
  await user.keyboard("{ArrowUp}{Enter}")
  const input = screen.getByRole("textbox", { name: "세션 이름" })
  expect(document.activeElement).toBe(input)
  await user.keyboard("새 이름")
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  expect(edit).not.toHaveBeenCalled()
  await user.keyboard("{Enter}")
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, action: "rename", title: "새 이름" })
  expect(document.activeElement).toBe(toggle)
  update({ pending: true })
  await user.click(toggle)
  expect(screen.queryByRole("menu")).toBeNull()
  update({ pending: false })
  await user.click(toggle)
  await user.click(screen.getByRole("menuitem", { name: "이름 변경" }))
  expect(screen.getByDisplayValue(session.title)).toBe(document.activeElement)
  await user.keyboard("  {Enter}{Escape}")
  expect(edit).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(toggle)
  update({ items: [{ ...session, revision: 4, title: "새 이름" }] })
  expect(screen.getByRole("button", { name: "새 이름", current: true })).toBeTruthy()
})

test("R03-AC5 저장할 수 없는 긴 이름은 이전 제목과 편집값을 유지하고 같은 자리에서 수정한다", async () => {
  const { user, edit } = list([session])
  await user.click(screen.getByRole("button", { name: `${session.title} 메뉴` }))
  await user.click(screen.getByRole("menuitem", { name: "이름 변경" }))
  const input = screen.getByRole("textbox", { name: "세션 이름" })
  edit.mockResolvedValueOnce("invalid")
  const tooLong = "한".repeat(150)
  fireEvent.change(input, { target: { value: tooLong } })
  await user.click(screen.getByRole("button", { name: "저장" }))
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, title: tooLong, action: "rename" })
  expect(screen.getByRole("button", { name: session.title, current: true })).toBeTruthy()
  expect(screen.getByDisplayValue(tooLong)).toBe(document.activeElement)
  expect(screen.getByRole("alert").textContent).toContain("짧게")
  expect(screen.getByRole("textbox", { description: /짧게/ })).toBe(input)
  const title = "새 이름"
  fireEvent.change(input, { target: { value: title } })
  expect(screen.queryByRole("alert")).toBeNull()
  await user.keyboard("{Enter}")
  expect(edit).toHaveBeenLastCalledWith({ ...entry, title, action: "rename" })
  expect(screen.queryByRole("textbox")).toBeNull()
})

test("R03-AC5 저장 오류와 편집값은 다른 세션으로 이동할 때 남지 않는다", async () => {
  const next = { ...session, title: "다른 작업", sessionId: crypto.randomUUID() }
  const { user, edit, open } = list([session, next])
  edit.mockResolvedValueOnce("busy")
  await user.click(screen.getByRole("button", { name: `${session.title} 메뉴` }))
  await user.click(screen.getByRole("menuitem", { name: "이름 변경" }))
  await user.keyboard("변경 시도{Enter}")
  expect(screen.getByRole("alert").textContent).toContain("점유")
  await user.click(screen.getByRole("button", { name: next.title }))
  expect(open).toHaveBeenCalledExactlyOnceWith(next)
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByRole("textbox")).toBeNull()
})

test("R03-AC6 보관함 세션은 열기 대신 같은 ID와 최신 버전으로 복원하거나 삭제한다", async () => {
  const { user, edit, update, open } = list([session])
  const menu = `${session.title} 메뉴`
  await user.click(screen.getByRole("button", { name: menu }))
  await user.click(screen.getByRole("menuitem", { name: "보관" }))
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, action: "archive" })
  update({ items: [{ ...session, revision: 4, folder: "archived", pinned: true }] })
  const archived = within(screen.getByRole("list", { name: "보관함" }))
  expect(archived.queryByRole("button", { name: session.title })).toBeNull()
  const toggle = archived.getByRole("button", { name: menu })
  await user.click(toggle)
  expect(archived.getAllByRole("menuitem").map((choice) => choice.textContent)).toEqual([
    "복원",
    "삭제",
  ])
  await user.keyboard("{Enter}")
  expect(edit).toHaveBeenLastCalledWith({ ...entry, revision: 4, action: "restore" })
  expect(open).not.toHaveBeenCalled()
  await user.keyboard("{ArrowUp}{Enter}")
  expect(edit).toHaveBeenLastCalledWith({ ...entry, revision: 4, action: "delete" })
})

test("R03-AC6 메뉴를 열고 작업이 시작되면 실행·승인·답변 대기 중에는 보관과 삭제를 막는다", async () => {
  const { user, edit, update } = list([session], false)
  await user.click(screen.getByRole("button", { name: `${session.title} menu` }))
  for (const state of ["running", "approval", "question"] as const) {
    update({ items: [{ ...session, state }] })
    await user.click(
      screen.getByRole("menuitem", { name: "Archive", description: /session is idle/ }),
    )
    expect(edit).not.toHaveBeenCalled()
    await user.click(screen.getByRole("menuitem", { name: "Delete" }))
    expect(edit).not.toHaveBeenCalled()
  }
  update({ items: [{ ...session, state: "completed" }] })
  await user.click(screen.getByRole("menuitem", { name: "Delete" }))
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, action: "delete" })
})

test("R03-AC9 휴지통의 대상만 영구 삭제를 요청하고 취소 시에도 복원할 수 있다", async () => {
  const deleted = { ...session, folder: "deleted" as const }
  const other = { ...deleted, sessionId: crypto.randomUUID(), revision: 2 }
  const { user, edit, update } = list([deleted, other])
  const trash = within(screen.getByRole("list", { name: "휴지통" }))
  const toggle = trash.getByRole("button", {
    name: `${session.title} 메뉴`,
    description: new RegExp(entry.sessionId.slice(0, 8)),
  })
  await user.click(toggle)
  expect(trash.getAllByRole("menuitem").map((choice) => choice.textContent)).toEqual([
    "복원",
    "영구 삭제",
  ])
  update({ items: [other, deleted] })
  await user.keyboard("{End}{Enter}")
  expect(edit).toHaveBeenCalledExactlyOnceWith({ ...entry, action: "purge" })
  expect(document.activeElement).toBe(toggle)
  update({ items: [other, deleted], ko: false })
  await user.click(toggle)
  await user.click(screen.getByRole("menuitem", { name: "Restore" }))
  expect(edit).toHaveBeenLastCalledWith({ ...entry, action: "restore" })
  update({ items: [other] })
  expect(screen.getAllByRole("listitem")).toHaveLength(1)
  expect(toggle.isConnected).toBe(false)
})
