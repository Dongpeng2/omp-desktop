import type { DatabaseSync } from "node:sqlite"
import type { BrowserWindow } from "electron"
import { projectApi, type Selection } from "../shared/runtime-api"
import { choose, confirm } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import type { Projects } from "./projects"
import type { Runtime } from "./runtime"

export function bindProjects(
  handle: ReturnType<typeof bindWindow>,
  win: BrowserWindow,
  db: DatabaseSync | undefined,
  store: Projects | undefined,
  runtime: Runtime,
  korean: () => boolean,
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
    if (!db) throw new DesktopError("io")
    db.prepare("UPDATE appState SET selectedProjectId=?, selectedSessionId=NULL WHERE id=1").run(
      projectId,
    )
    return list()
  }
  async function trust(candidate: NonNullable<typeof pending>) {
    const { candidateId, displayPath, known } = candidate
    const ko = korean()
    try {
      if (!known?.trusted)
        await confirm(
          win,
          ko,
          ko ? "이 폴더를 신뢰할까요?" : "Trust this folder?",
          `${displayPath}\n\n${ko ? "이 폴더의 OMP 설정·확장·MCP 서버·도구·명령과 Git 훅은 사용자 권한으로 실행될 수 있습니다. 실행 범위는 이 폴더에만 한정되지 않습니다. 출처를 아는 폴더만 신뢰하세요." : "OMP settings, extensions, MCP servers, tools, commands and Git hooks in this folder may run with your user permissions. Their access is not confined to this folder. Trust only sources you know."}`,
          ko ? "폴더 신뢰" : "Trust folder",
        )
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
    await confirm(
      win,
      ko,
      ko ? "프로젝트 신뢰를 철회할까요?" : "Revoke project trust?",
      `${project.displayPath}\n\n${ko ? "실행을 차단하고 권한을 always-ask로 되돌립니다. 세션과 파일은 유지합니다." : "Block execution and reset permissions to always-ask. Sessions and files will stay intact."}`,
      ko ? "철회" : "Revoke",
    )
    return runtime.exclusive(async () => {
      await runtime.release(projectId)
      projects().revoke(projectId, revision)
      return list()
    })
  })
  handle(projectApi.permission, ({ projectId, revision, mode }) =>
    runtime.exclusive(async () => {
      const current = projects().require(projectId)
      if (current.revision !== revision) throw new DesktopError("stale")
      const ko = korean()
      await confirm(
        win,
        ko,
        ko ? "이 프로젝트의 OMP 권한을 변경할까요?" : "Change OMP permissions for this project?",
        `${current.displayPath}\n${current.mode} → ${mode}\n\n${ko ? "새 연결에서 적용을 확인합니다. write는 쓰기를, yolo는 명령 실행까지 자동 승인할 수 있습니다. 개별 도구 설정과 기억한 승인에는 예외가 있습니다." : "Verified on a new connection. Write can allow edits and yolo can also run commands automatically. Tool policies and remembered grants may override the mode."}`,
        ko ? "변경 후 연결" : "Change and connect",
      )
      const checked = projects().require(projectId)
      if (checked.revision !== revision) throw new DesktopError("stale")
      await runtime.release(projectId)
      await runtime.verifyMode(checked, mode)
      projects().permission(projectId, revision, mode)
      return list()
    }),
  )
}
