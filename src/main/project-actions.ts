import type { DatabaseSync } from "node:sqlite"
import type { BrowserWindow } from "electron"
import type { ApprovalMode } from "../shared/runtime"
import { projectApi, type Selection } from "../shared/runtime-api"
import { choose, confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import type { Projects } from "./projects"
import type { Runtime } from "./runtime"
import type { Sessions } from "./sessions"
import type { Terminals } from "./terminal/terminals"

function projectPath(path: string, ko: boolean) {
  return { label: ko ? "프로젝트 경로" : "Project path", value: path, code: true }
}

function selectedOption(mode: ApprovalMode, ko: boolean) {
  switch (mode) {
    case "always-ask":
      return {
        name: ko ? "쓰기·실행 전 확인" : "Ask before writes and execution",
        description: ko
          ? "읽기는 자동 승인하고 쓰기와 명령 실행은 먼저 확인합니다."
          : "OMP allows reads and asks before writes and commands.",
      }
    case "always-ask-cached":
      return {
        name: ko ? "파일 접근도 확인하고 기억" : "Ask and remember file access",
        description: ko
          ? "쓰기·명령 실행 외에 아직 승인하지 않은 파일 읽기도 확인합니다. 파일·폴더 승인은 선택에 따라 이 세션에서만 또는 이후 세션에도 기억할 수 있습니다."
          : "OMP asks before writes, commands and reads of unapproved files. You can remember file or folder approvals for this session or across sessions.",
      }
    case "write":
      return {
        name: ko ? "쓰기 자동 승인" : "Auto-approve writes",
        description: ko
          ? "읽기와 쓰기는 자동 승인하고 명령 실행은 먼저 확인합니다."
          : "OMP allows reads and writes and asks before running commands.",
      }
    case "yolo":
      return {
        name: ko ? "실행까지 자동 승인" : "Auto-approve writes and execution",
        description: ko
          ? "읽기·쓰기·명령 실행을 별도 확인 없이 허용할 수 있습니다."
          : "OMP can read, write and run commands without asking.",
      }
  }
}

export function bindProjects(
  handle: ReturnType<typeof bindWindow>,
  win: BrowserWindow,
  db: DatabaseSync | undefined,
  store: Projects | undefined,
  runtime: Runtime,
  korean: () => boolean,
  sessions: Sessions | undefined,
  terminals?: Terminals,
) {
  let pending: ReturnType<Projects["candidate"]> | undefined
  function projects() {
    if (!store || !db || win.isDestroyed()) throw new DesktopError("io")
    return store
  }
  function list(): Selection {
    if (!store || !db) return { projects: [], storageReadOnly: true }
    const rows = store.list()
    const state = db
      .prepare("SELECT selectedProjectId,selectedSessionId FROM appState WHERE id=1")
      .get()
    return {
      projects: rows,
      selectedProjectId: rows.find((row) => row.projectId === state?.selectedProjectId)?.projectId,
      selectedSessionId:
        typeof state?.selectedSessionId === "string" ? state.selectedSessionId : undefined,
      storageReadOnly: false,
    }
  }
  function select(projectId: string) {
    sessions?.requireFilesClosed()
    if (!db) throw new DesktopError("io")
    db.prepare("UPDATE appState SET selectedProjectId=?, selectedSessionId=NULL WHERE id=1").run(
      projectId,
    )
    sessions?.deselect()
    return list()
  }
  async function trust(candidate: NonNullable<typeof pending>) {
    const { candidateId, displayPath, known } = candidate
    const ko = korean()
    try {
      if (!known?.trusted)
        await confirm(win, ko, {
          title: ko ? "이 폴더를 신뢰할까요?" : "Trust this folder?",
          fields: [projectPath(displayPath, ko)],
          notice: ko
            ? "이 폴더의 OMP 설정·확장·MCP 서버·도구·명령과 Git 훅은 사용자 권한으로 실행될 수 있습니다. 실행 범위는 이 폴더에만 한정되지 않습니다. 출처를 아는 폴더만 신뢰하세요."
            : "OMP settings, extensions, MCP servers, tools, commands and Git hooks in this folder may run with your user permissions. Their access is not confined to this folder. Trust only sources you know.",
          action: ko ? "폴더 신뢰" : "Trust folder",
        })
      sessions?.requireFilesClosed()
      return select(projects().accept(candidateId).projectId)
    } finally {
      store?.cancel(candidateId)
    }
  }
  handle(projectApi.list, list)
  handle(projectApi.pick, async () => {
    const path = await choose(win, "directory")
    if (pending) store?.cancel(pending.candidateId)
    pending = projects().candidate(path)
    return { candidateId: pending.candidateId, displayPath: pending.displayPath }
  })
  handle(projectApi.trust, ({ candidateId, decision }) => {
    const candidate = pending
    if (!candidate || candidate.candidateId !== candidateId) throw new DesktopError("stale")
    pending = undefined
    if (!decision) {
      projects().cancel(candidateId)
      return list()
    }
    return trust(candidate)
  })
  handle(projectApi.select, ({ projectId }) => {
    const project = projects()
      .list()
      .find((p) => p.projectId === projectId)
    if (!project) throw new DesktopError("notFound")
    if (!project.trusted) return trust(projects().candidate(project.displayPath))
    return select(projects().require(projectId).projectId)
  })
  handle(projectApi.revoke, async ({ projectId, revision }) => {
    const project = projects()
      .list()
      .find((p) => p.projectId === projectId)
    if (!project || project.revision !== revision) throw new DesktopError("stale")
    const ko = korean()
    if (!sessions) throw new DesktopError("io")
    sessions.requireFilesClosed()
    return runtime.exclusive(async () => {
      await sessions.revoke(projectId, async (running, recovered) => {
        await confirm(win, ko, {
          title: ko ? "프로젝트 신뢰를 철회할까요?" : "Revoke project trust?",
          fields: [
            projectPath(project.displayPath, ko),
            ...running.map((name) => ({
              label: ko ? "중단할 세션" : "Session to stop",
              value: name,
            })),
            ...(recovered
              ? [
                  {
                    label: ko ? "회수한 대기 입력" : "Recovered queued inputs",
                    value: String(recovered),
                  },
                ]
              : []),
          ],
          notice:
            (running.length || recovered
              ? ko
                ? "진행 중인 작업을 중단합니다. 취소해도 회수한 입력은 다시 보내지 않습니다. "
                : "Stops active work. Recovered input stays out of the queue even if you cancel. "
              : "") +
            (ko
              ? "실행을 차단하고 권한을 always-ask로 되돌립니다. 세션과 파일은 유지합니다."
              : "Block execution and reset permissions to always-ask. Sessions and files will stay intact."),
          action: ko ? "철회" : "Revoke",
        })
        await terminals?.shutdown(projectId)
      })
      projects().revoke(projectId, revision)
      return list()
    })
  })
  handle(projectApi.permission, ({ projectId, revision, mode }) =>
    runtime.exclusive(async () => {
      const current = projects().require(projectId)
      if (current.revision !== revision) throw new DesktopError("stale")
      sessions?.requireIdle(projectId)
      const ko = korean()
      const option = selectedOption(mode, ko)
      await confirm(win, ko, {
        title: ko
          ? "이 프로젝트의 OMP 권한을 변경할까요?"
          : "Change OMP permissions for this project?",
        fields: [
          projectPath(current.displayPath, ko),
          { label: ko ? "현재 모드" : "Current mode", value: current.mode, code: true },
          { label: ko ? "변경 후 모드" : "New mode", value: mode, code: true },
          { label: ko ? "선택한 옵션" : "Selected option", value: option.name },
        ],
        notice: ko
          ? `${option.description} 선택한 모드로 새 연결을 확인합니다. write는 쓰기를, yolo는 명령 실행까지 자동 승인할 수 있습니다. 개별 도구 설정과 기억한 승인에는 예외가 있습니다. 운영체제 수준의 격리는 제공하지 않습니다.`
          : `${option.description} We’ll verify a new connection with this mode. The write mode can allow edits and yolo can also run commands automatically. Tool policies and remembered grants may override the mode. It is not an OS sandbox.`,
        action: ko ? "변경 후 연결" : "Change and connect",
      })
      const checked = projects().require(projectId)
      if (checked.revision !== revision) throw new DesktopError("stale")
      await runtime.release(projectId)
      await runtime.verifyMode(checked, mode)
      projects().permission(projectId, revision, mode)
      return list()
    }),
  )
}
