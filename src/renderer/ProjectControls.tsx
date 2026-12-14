import { Folder, FolderOpen, FolderPlus } from "lucide-react"
import { Fragment, type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react"
import type { ErrorCode } from "../shared/ipc"
import type { ApprovalMode, Project } from "../shared/runtime"
import type { Selection } from "../shared/runtime-api"
import "./project.css"

export interface ProjectControls {
  selection: Selection
  current: Project | undefined
  pending: boolean
  error?: string
  open: () => void
  select: (projectId: string) => void
  revoke: () => void
  permission: (mode: ApprovalMode) => void
  modeConfirmed: boolean
  refresh: () => Promise<void>
}

function projectError(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "busy":
      return ko ? "작업이 끝난 뒤 다시 시도하세요." : "Wait for the task to finish and try again."
    case "conflict":
    case "stale":
      return ko
        ? "프로젝트가 변경되었습니다. 폴더를 다시 선택하세요."
        : "The project changed. Select the folder again."
    case "profile":
      return ko
        ? "OMP 프로필과 환경 설정을 확인하고 다시 시도하세요."
        : "Check the OMP profile and environment, then retry."
    case "unsupported":
      return ko
        ? "지원하지 않는 작업입니다. OMP 버전과 권한 모드를 확인하세요."
        : "Unsupported operation. Check your OMP version and approval mode."
    case "timeout":
    case "disconnected":
      return ko
        ? "연결을 확인할 수 없습니다. OMP 연결 상태를 확인하고 다시 시도하세요."
        : "Connection not verified. Check the OMP connection and try again."
    case "invalid":
    case "denied":
    case "notFound":
      return ko
        ? "폴더 경로와 접근 권한을 확인한 뒤 다시 선택하세요."
        : "Check the folder path and access permissions, then select it again."
    case "io":
      return ko
        ? "프로젝트를 읽거나 저장할 수 없습니다. 저장 공간과 권한을 확인하세요."
        : "Cannot read or save the project. Check storage and permissions."
    case "cancelled":
      return undefined
  }
}

export function useProjects(
  ko: boolean,
  flush: React.RefObject<(() => Promise<unknown>) | null>,
): ProjectControls {
  const api = window.desktop.project
  const [selection, setSelection] = useState<Selection>({ projects: [], storageReadOnly: false })
  const [pending, setPending] = useState(true)
  const [modeConfirmed, setModeConfirmed] = useState(false)
  const [code, setCode] = useState<ErrorCode>()
  const running = useRef(false)
  const current = selection.projects.find((item) => item.projectId === selection.selectedProjectId)

  async function run(request: typeof api.list, changingMode = false) {
    if (running.current || selection.storageReadOnly) return
    running.current = true
    setPending(true)
    if (changingMode) setModeConfirmed(false)
    setCode(undefined)
    try {
      if (request !== api.list) await flush.current?.()
      const reply = await request()
      if (reply.ok) {
        setSelection(reply.data)
        setModeConfirmed(changingMode)
      } else setCode(reply.error.code)
    } catch {
      setCode("disconnected")
    } finally {
      running.current = false
      setPending(false)
    }
  }

  const load = useEffectEvent(() => run(api.list))
  useEffect(() => {
    void load()
  }, [])

  return {
    selection,
    current,
    pending,
    modeConfirmed,
    error: code && projectError(code, ko),
    refresh: () => run(api.list),
    open: () =>
      run(async () => {
        const result = await api.pick()
        if (!result.ok) return result
        return api.trust({ candidateId: result.data.candidateId, decision: true })
      }),
    select: (projectId: string) => run(() => api.select({ projectId })),
    revoke: () => {
      if (current?.trusted) {
        const { projectId, revision } = current
        void run(() => api.revoke({ projectId, revision }))
      }
    },
    permission: (mode) => {
      if (current?.trusted) {
        const { projectId, revision } = current
        void run(() => api.permission({ projectId, revision, mode }), true)
      }
    },
  }
}

type Props = { ko: boolean; projects: ProjectControls }

export function ProjectList({
  ko,
  projects,
  children,
}: Props & { children?: (item: Project) => ReactNode }) {
  const { selection, pending, select } = projects
  const disabled = pending || selection.storageReadOnly
  const add = ko ? "폴더 추가" : "Add folder"
  return (
    <>
      <div className="flex items-center justify-between">
        <h2 className="hint px-2.5">{ko ? "프로젝트" : "Projects"}</h2>
        <button
          type="button"
          className="icon-button"
          onClick={projects.open}
          disabled={disabled}
          aria-label={add}
          title={add}
        >
          <FolderPlus />
        </button>
      </div>
      {selection.projects.map((item) => {
        const active = item.projectId === selection.selectedProjectId
        return (
          <Fragment key={item.projectId}>
            <button
              type="button"
              title={item.displayPath}
              aria-current={active}
              className="project-row"
              disabled={disabled}
              onClick={() => select(item.projectId)}
            >
              {active ? <FolderOpen /> : <Folder />}
              <bdi className="truncate">{item.name}</bdi>
              {!item.trusted && (
                <span className="project-trust">{ko ? "신뢰 필요" : "Trust required"}</span>
              )}
            </button>
            {children?.(item)}
          </Fragment>
        )
      })}
      {!pending && !selection.projects.length && (
        <p>{ko ? "열린 프로젝트가 없습니다." : "No open projects."}</p>
      )}
    </>
  )
}

export function PermissionOptions({ ko }: { ko: boolean }) {
  return (
    <>
      <option value="always-ask">{ko ? "쓰기·실행 전 확인" : "Ask to write or run"}</option>
      <option value="always-ask-cached">
        {ko ? "파일 접근도 확인하고 기억" : "Ask & remember file access"}
      </option>
      <option value="write">{ko ? "쓰기 자동 승인" : "Auto-approve writes"}</option>
      <option value="yolo">{ko ? "실행까지 자동 승인" : "Auto-approve writes & runs"}</option>
    </>
  )
}

export function ProjectPermission({ ko, projects }: Props) {
  const { current, selection, pending, revoke, permission, modeConfirmed } = projects
  const guidance = useId()
  if (!current) return null
  const disabled = pending || selection.storageReadOnly
  const label = ko ? "프로젝트 권한" : "Project permissions"
  return (
    <div className="grid min-w-0 w-full gap-2 wrap-anywhere">
      <bdi className="hint select-text">{current.displayPath}</bdi>
      {current.trusted ? (
        <>
          <div className="actions project-access mt-2">
            <label className="actions min-w-0">
              <span className="font-semibold">{label}</span>
              <select
                aria-label={label}
                aria-describedby={guidance}
                disabled={disabled}
                className="min-w-0 max-w-full"
                value={current.mode}
                onChange={(event) => permission(event.currentTarget.value as ApprovalMode)}
              >
                <PermissionOptions ko={ko} />
              </select>
            </label>
            <button type="button" disabled={disabled} onClick={revoke}>
              {ko ? "신뢰 철회" : "Revoke trust"}
            </button>
          </div>
          <div id={guidance} className="hint grid gap-1">
            <p role="status">
              {modeConfirmed &&
                (ko
                  ? "변경한 모드로 연결을 확인했습니다. "
                  : "Connection verified with the new mode. ")}
              {ko ? "다음 OMP 연결부터 적용: " : "On the next OMP connection: "}
              <code className="select-text">{current.mode}</code>
            </p>
            <span className="text-(--warning)">
              {ko
                ? "도구별 설정이나 기억한 승인에 따라 예외가 있습니다. 이 모드는 운영체제 수준의 격리를 제공하지 않습니다."
                : "Tool settings and remembered approvals can override this mode. It is not an OS sandbox."}
            </span>
          </div>
        </>
      ) : (
        <p className="text-(--warning)">
          {ko
            ? "프로젝트를 다시 선택해 폴더를 신뢰하세요."
            : "Select the project again to trust this folder."}
        </p>
      )}
    </div>
  )
}
