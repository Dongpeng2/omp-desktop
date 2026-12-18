import { type RefObject, useCallback, useEffect, useEffectEvent, useRef, useState } from "react"
import { type Receipt, receipt } from "../shared/chat"
import { type ErrorCode, errorCode } from "../shared/ipc"
import type { NoticeDisplay } from "../shared/notifications"
import type { Edit, Folder, Scope, Session, Snapshot, Workspace } from "../shared/session"
import type { ToolState } from "../shared/tools"
import type { ProjectControls } from "./ProjectControls"

type Api = Window["desktop"]["session"]
type Result<T> = { ok: true; data: T } | { ok: false; error: { code: ErrorCode } }
export async function value<T>(response: Promise<Result<T>>) {
  const reply = await response
  if (!reply.ok) throw new Error(reply.error.code)
  return reply.data
}
export function failure(reason: unknown): ErrorCode {
  return (reason instanceof Error && errorCode.safeParse(reason.message).data) || "disconnected"
}

export const explanations: Record<ErrorCode, [string, string]> = {
  profile: [
    "OMP 프로필과 환경 설정을 확인한 뒤 다시 여세요.",
    "Check the OMP profile and environment, then reopen.",
  ],
  notFound: [
    "세션 원본이나 작업 폴더를 찾을 수 없습니다. 위치를 확인한 뒤 다시 여세요.",
    "Session original or working folder not found. Check its location and reopen.",
  ],
  unsupported: [
    "안전하게 열 수 없는 OMP 구성입니다. 설정·프로필·원본 형식과 설치본을 확인하세요.",
    "Cannot open this configuration safely. Check OMP settings, profile, original format and version.",
  ],
  conflict: [
    "원본·작업 위치가 바뀌었거나 복구할 자료가 있습니다. 기존 항목은 유지됩니다.",
    "The original or workspace changed, or recovery is pending. The existing entry is preserved.",
  ],
  stale: [
    "목록이나 작업 위치가 변경되었습니다. 대상을 확인하고 다시 시도하세요.",
    "The list or workspace changed. Check your selection and retry.",
  ],
  invalid: [
    "저장할 수 없는 값입니다. 이름은 짧게 입력하고 브랜치 규칙을 확인하세요.",
    "Invalid value. Try a shorter name or check the branch name.",
  ],
  busy: [
    "다른 OMP에서 점유 중이거나 작업·복구가 끝나지 않았습니다. 해제한 뒤 다시 시도하세요.",
    "Another OMP holds the session or work or recovery is pending. Retry after release.",
  ],
  disconnected: [
    "연결이 끊겼습니다. OMP 연결을 확인한 뒤 세션을 다시 여세요.",
    "Connection lost. Check OMP and reopen the session.",
  ],
  denied: [
    "신뢰 상태와 작업 위치의 접근 권한을 확인하세요.",
    "Check trust and workspace permissions.",
  ],
  timeout: [
    "응답이 지연되었습니다. 원본과 진행 상태를 확인한 뒤 다시 시도하세요.",
    "No reply. Check the original and task state before retrying.",
  ],
  io: [
    "열기 또는 저장을 확인하지 못했습니다. 원본과 저장 권한을 확인하세요.",
    "Could not verify opening or saving. Check the original and permissions.",
  ],
  cancelled: ["취소했습니다.", "Cancelled."],
}

function scope({ projectId, workspaceId, sessionId }: Scope): Scope {
  return { projectId, workspaceId, sessionId }
}
export function useSessions(
  ko: boolean,
  projects: ProjectControls,
  flush: RefObject<((final?: boolean) => Promise<unknown>) | null>,
  paletteOpen: boolean,
) {
  const api = window.desktop.session
  const { current, selection } = projects
  const [filter, setFilter] = useState<{ folder: Folder; query: string }>({
    folder: "active",
    query: "",
  })
  const [items, setItems] = useState<Session[]>([])
  const [listed, setListed] = useState<typeof filter>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [selectionEpoch, setSelectionEpoch] = useState(0)
  const [lost, setLost] = useState<string>()
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const [problem, setProblem] = useState<ErrorCode>()
  const active =
    snapshot &&
    current?.trusted &&
    snapshot.session.projectId === current.projectId &&
    selection.selectedSessionId === snapshot.session.sessionId
      ? snapshot
      : undefined
  const workspace = active?.workspace ?? current
  const projectId = current?.trusted ? current.projectId : undefined
  const workspaceId = workspace?.workspaceId
  const [location, setLocation] = useState<{
    workspaceId: string
    data: Extract<Awaited<ReturnType<Api["status"]>>, { ok: true }>["data"]
  }>()
  const requested = useRef(0)
  const disconnect = useEffectEvent((generation: string) => {
    if (generation === snapshot?.generation) setLost(generation)
  })
  useEffect(() => api.onDisconnect(({ generation }) => disconnect(generation)), [api])
  useEffect(
    () =>
      window.desktop.chat.onUpdate((event) => {
        if (event.type !== "summary") return
        setItems((current) =>
          current.map((item) =>
            item.sessionId === event.sessionId &&
            item.projectId === event.projectId &&
            item.workspaceId === event.workspaceId
              ? { ...item, state: event.state }
              : item,
          ),
        )
      }),
    [],
  )
  const frozen = useRef<{ id: string; focus: Element | null } | null>(null)
  const handoff = useEffectEvent(async ({ id, release }: { id: string; release: boolean }) => {
    if (release) {
      if (frozen.current?.id !== id) return
      const { focus } = frozen.current
      frozen.current = null
      document.body.inert = false
      if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true })
      return
    }
    let ok = false
    let editor = null
    try {
      if (frozen.current || lock.current || projects.pending) throw new Error("busy")
      const save = flush.current
      frozen.current = { id, focus: document.activeElement }
      const write = save?.(true)
      document.body.inert = true
      editor = write ? receipt.parse(await write) : null
      ok = save === flush.current && frozen.current?.id === id
    } catch (error) {
      setProblem(failure(error))
    }
    await window.desktop.chat.flushed({ id, ok, editor })
  })
  useEffect(() => window.desktop.chat.onFlush((input) => handoff(input)), [])
  const refreshStatus = useCallback(() => {
    if (!projectId || !workspaceId) return
    const sequence = ++requested.current
    setLocation(undefined)
    value(api.status({ projectId, workspaceId })).then(
      (data) => {
        if (sequence === requested.current) setLocation({ workspaceId, data })
      },
      (reason) => {
        if (sequence === requested.current) setProblem(failure(reason))
      },
    )
  }, [api, projectId, workspaceId])
  useEffect(() => {
    refreshStatus()
    return () => {
      requested.current++
    }
  }, [refreshStatus])
  useEffect(() => {
    if (selection.storageReadOnly || !selection.projects.length) return
    let live = true
    value(api.list(filter)).then(
      (next) => {
        if (live) {
          setItems(next)
          setListed(filter)
        }
      },
      (reason) => {
        if (live) setProblem(failure(reason))
      },
    )
    return () => {
      live = false
    }
  }, [api, filter, selection.storageReadOnly, selection.projects.length])

  // 사이드바와 달리 팔레트는 보관·삭제하지 않은 전체 세션을 검색한다.
  const [catalog, setCatalog] = useState<Session[] | null>()
  const complete = listed === filter && filter.folder === "active" && !filter.query.trim()
  const canList = !selection.storageReadOnly && selection.projects.length > 0
  const lookup = paletteOpen && canList && !complete && !pending && !projects.pending
  useEffect(() => {
    if (!lookup) {
      setCatalog(undefined)
      return
    }
    let live = true
    value(api.list({ folder: "active", query: "" })).then(
      (rows) => {
        if (live) setCatalog(rows)
      },
      () => {
        if (live) setCatalog(null)
      },
    )
    return () => {
      live = false
    }
  }, [api, lookup])

  async function run(
    operation: (editor: Receipt | null) => Promise<Snapshot | undefined>,
    mode?: "notice" | "rename",
  ) {
    if (frozen.current || lock.current || projects.pending)
      return mode ? ("busy" as const) : undefined
    lock.current = true
    setPending(true)
    setProblem(undefined)
    try {
      const save = flush.current
      const draft = await save?.(mode === "notice")
      if (mode === "notice" && save !== flush.current) throw new Error("busy")
      const opened = await operation(mode === "notice" && save ? receipt.parse(draft) : null)
      if (opened) {
        setFilter({ folder: "active", query: "" })
        setSnapshot(opened)
        // 같은 연결을 다시 열어도 main의 비교·복구 선택은 새로 시작한다.
        setSelectionEpoch((value) => value + 1)
      }
      await projects.refresh()
    } catch (reason) {
      const code = failure(reason)
      if (mode) return code
      if (code !== "cancelled") setProblem(code)
    } finally {
      lock.current = false
      setFilter((previous) => (previous === filter ? { ...previous } : previous))
      setPending(false)
    }
  }
  function open(s: Scope) {
    return run(() => value(api.open(scope(s))))
  }
  function create({ projectId, workspaceId }: Pick<Workspace, "projectId" | "workspaceId">) {
    return run(() => value(api.create({ projectId, workspaceId })))
  }
  function worktree(
    target: { branch: string } | { intentId: string },
    action: "start" | ((workspaceId: string) => void),
  ) {
    if (!projectId) return
    return run(async () => {
      try {
        const w = await value(api.worktree({ projectId, ...target }))
        if (action !== "start") {
          action(w.workspaceId)
          return
        }
        return await value(api.create({ projectId, workspaceId: w.workspaceId }))
      } finally {
        refreshStatus()
      }
    })
  }
  function edit(e: Edit) {
    return run(
      async () => {
        const { session, opened } = await value(api.edit(e))
        if (snapshot?.session.sessionId === e.sessionId)
          setSnapshot(session?.folder === "active" ? { ...snapshot, session } : undefined)
        return opened
      },
      e.action === "rename" ? "rename" : undefined,
    )
  }
  let paletteItems = !canList ? [] : complete ? items : catalog
  if (paletteOpen && paletteItems?.length) {
    const trusted = new Set(
      selection.projects.filter((project) => project.trusted).map((project) => project.projectId),
    )
    paletteItems = paletteItems.filter(
      (item) => item.folder === "active" && trusted.has(item.projectId),
    )
  }

  const code = problem ?? (active && lost === active.generation ? "disconnected" : undefined)
  return {
    ...filter,
    items,
    paletteItems,
    setQuery: (query: string) => setFilter({ ...filter, query }),
    changeFolder: (folder: Folder) => {
      setProblem(undefined)
      setItems([])
      setFilter({ folder, query: "" })
    },
    active,
    selectionEpoch,
    connected: active !== undefined && active.generation !== lost,
    create,
    worktree,
    follow(id: string, receive: (target: NoticeDisplay) => void) {
      return run(async (editor) => {
        const focus = document.activeElement
        document.body.inert = true
        try {
          const { opened, display } = await value(window.desktop.notifications.open({ id, editor }))
          receive(display)
          return opened
        } finally {
          document.body.inert = false
          if (focus instanceof HTMLElement && focus.isConnected)
            focus.focus({ preventScroll: true })
        }
      }, "notice")
    },
    tools(mode: ToolState["mode"] | null) {
      if (active)
        return run(() =>
          value(api.tools({ ...scope(active.session), generation: active.generation, mode })),
        )
    },
    edit,
    open,
    refreshStatus,
    status: location && location.workspaceId === workspaceId ? location.data : undefined,
    pending: pending || projects.pending,
    warning: code ? explanations[code][ko ? 0 : 1] : undefined,
  }
}
export type SessionControls = ReturnType<typeof useSessions>
