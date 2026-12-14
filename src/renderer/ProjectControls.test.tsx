// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StrictMode } from "react"
import { afterEach, expect, test, vi } from "vitest"
import type { ErrorCode } from "../shared/ipc"
import type { Project } from "../shared/runtime"
import type { Selection } from "../shared/runtime-api"
import { ProjectList, ProjectPermission, useProjects } from "./ProjectControls"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const first: Project = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  revision: 3,
  name: "alpha",
  displayPath: "C:\\work\\alpha",
  trusted: true,
  mode: "write",
}
const second: Project = {
  projectId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  revision: 1,
  name: "beta",
  displayPath: "C:\\work\\beta",
  trusted: true,
  mode: "always-ask",
}

function success<T>(data: T) {
  return { ok: true as const, requestId: crypto.randomUUID(), data }
}
function failure(code: ErrorCode) {
  return {
    ok: false as const,
    requestId: crypto.randomUUID(),
    error: { code, messageKey: code, retryable: false },
  }
}
function selection(current: Project, ...others: Project[]) {
  return success<Selection>({
    projects: [current, ...others],
    selectedProjectId: current.projectId,
    storageReadOnly: false,
  })
}

type Bridge = Window["desktop"]["project"]
function setup() {
  const project = {
    list: vi.fn<Bridge["list"]>().mockResolvedValue(selection(first)),
    pick: vi.fn<Bridge["pick"]>(),
    trust: vi.fn<Bridge["trust"]>(),
    select: vi.fn<Bridge["select"]>(),
    revoke: vi.fn<Bridge["revoke"]>(),
    permission: vi.fn<Bridge["permission"]>(),
  }
  vi.stubGlobal("desktop", { project })
  return { user: userEvent.setup(), project }
}

function View({ ko = true }: { ko?: boolean }) {
  const projects = useProjects(ko, { current: null })
  return (
    <>
      <ProjectList ko={ko} projects={projects} />
      <ProjectPermission ko={ko} projects={projects} />
      {projects.error && <p role="alert">{projects.error}</p>}
    </>
  )
}

test("R02-AC5 폴더 선택·신뢰 취소는 이전 프로젝트를 유지하고 승인된 결과로만 전환한다", async () => {
  const { user, project } = setup()
  const candidateId = crypto.randomUUID()
  project.pick
    .mockResolvedValueOnce(failure("cancelled"))
    .mockResolvedValue(success({ candidateId, displayPath: second.displayPath }))
  project.trust
    .mockResolvedValueOnce(failure("cancelled"))
    .mockResolvedValue(selection(second, first))
  render(
    <StrictMode>
      <View />
    </StrictMode>,
  )
  const current = await screen.findByRole("button", { name: "alpha", current: true })
  expect(project.list).toHaveBeenCalledTimes(1)
  expect(screen.getByRole("heading", { name: "프로젝트", level: 2 })).toBeTruthy()
  const add = screen.getByRole("button", { name: "폴더 추가" })
  expect(add.title).toBe("폴더 추가")
  await user.tab()
  expect(document.activeElement).toBe(add)
  await user.tab()
  expect(document.activeElement).toBe(current)
  await user.tab({ shift: true })
  await user.keyboard("{Enter}")
  expect(project.trust).not.toHaveBeenCalled()
  await user.click(add)
  expect(project.trust).toHaveBeenCalledWith({ candidateId, decision: true })
  expect(current.getAttribute("aria-current")).toBe("true")
  expect(screen.queryByRole("button", { name: "beta" })).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
  await user.click(add)
  expect(screen.getByRole("button", { name: "beta", current: true }).title).toBe(second.displayPath)
})

test("R02-AC5 신뢰를 철회하면 다시 선택해 승인하기 전까지 실행 권한을 제공하지 않는다", async () => {
  const { user, project } = setup()
  const revoked: Project = { ...first, revision: 4, trusted: false, mode: "always-ask" }
  project.revoke.mockResolvedValue(selection(revoked))
  project.select
    .mockResolvedValueOnce(failure("cancelled"))
    .mockResolvedValue(selection({ ...revoked, revision: 5, trusted: true }))
  render(<View ko={false} />)
  expect(await screen.findByText(first.displayPath)).toBeTruthy()
  expect(screen.getByRole("heading", { name: "Projects", level: 2 })).toBeTruthy()
  expect(screen.getByRole("button", { name: "Add folder" }).title).toBe("Add folder")
  await user.click(screen.getByRole("button", { name: "Revoke trust" }))
  expect(project.revoke).toHaveBeenCalledWith({ projectId: first.projectId, revision: 3 })
  const row = screen.getByRole("button", { name: /alpha.*Trust required/ })
  await user.click(row)
  expect(project.select).toHaveBeenCalledWith({ projectId: first.projectId })
  expect(screen.queryByRole("button", { name: "Revoke trust" })).toBeNull()
  expect(screen.queryByRole("combobox")).toBeNull()
  await user.click(row)
  expect(screen.getByRole("button", { name: "Revoke trust" })).toBeTruthy()
})

test("R02-AC6 해당 프로젝트의 모드와 연결 확인 시점을 표시하고 다른 프로젝트로 옮기지 않는다", async () => {
  const { user, project } = setup()
  const approved: Project = { ...second, mode: "always-ask-cached", revision: 2 }
  project.list.mockResolvedValue(selection(second, first))
  project.permission.mockResolvedValue(selection(approved, first))
  project.select.mockResolvedValue(selection(first, approved))
  render(<View />)
  const mode = await screen.findByRole("combobox", { name: "프로젝트 권한" })
  expect(screen.getByText("always-ask")).toBeTruthy()
  expect(screen.queryByText(/--approval-mode/)).toBeNull()
  expect(screen.getByText(/다음 OMP 연결/)).toBeTruthy()
  expect(screen.getByText(/도구별 설정.*기억한 승인.*예외/)).toBeTruthy()
  expect(screen.getByText(/운영체제.*격리/)).toBeTruthy()
  await user.selectOptions(mode, "always-ask-cached")
  expect(project.permission).toHaveBeenCalledWith({
    projectId: second.projectId,
    revision: 1,
    mode: "always-ask-cached",
  })
  expect(screen.getByRole("option", { selected: true, name: /기억/ })).toBeTruthy()
  expect(screen.getByText("always-ask-cached")).toBeTruthy()
  expect(screen.getByRole("status").textContent).toContain("연결을 확인")
  await user.click(screen.getByRole("button", { name: "alpha" }))
  expect(screen.getByText("write")).toBeTruthy()
  expect(screen.queryByText(/연결을 확인/)).toBeNull()
})

test("R02-AC6 변경 중에는 전환을 막고, 적용에 실패하면 이전 권한과 복구 안내를 표시한다", async () => {
  const { user, project } = setup()
  project.list.mockResolvedValue(selection(first, second))
  const busy = failure("busy")
  const change = Promise.withResolvers<typeof busy>()
  project.permission
    .mockReturnValueOnce(change.promise)
    .mockResolvedValueOnce(failure("unsupported"))
  const view = render(<View />)
  const mode = await screen.findByRole("combobox", { name: "프로젝트 권한" })
  await user.selectOptions(mode, "yolo")
  expect(screen.getByRole("option", { name: "쓰기 자동 승인", selected: true })).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "beta" }))
  await user.click(screen.getByRole("button", { name: "신뢰 철회" }))
  expect(project.select).not.toHaveBeenCalled()
  expect(project.revoke).not.toHaveBeenCalled()
  change.resolve(busy)
  expect((await screen.findByRole("alert")).textContent).toContain("작업이 끝난 뒤")
  view.rerender(<View ko={false} />)
  expect(screen.getByRole("alert").textContent).toContain("finish")
  await user.selectOptions(screen.getByRole("combobox", { name: "Project permissions" }), "yolo")
  expect(screen.getByRole("alert").textContent).toContain("OMP")
  expect(screen.getByText("write")).toBeTruthy()
  expect(screen.getByRole("option", { name: "Auto-approve writes", selected: true })).toBeTruthy()
  expect(screen.queryByText(/Connection verified/)).toBeNull()
  expect(project.list).toHaveBeenCalledTimes(1)
})

test("R02-AC6 재변경 중 IPC가 끊겨도 이전 모드와 새 연결 성공을 혼동시키지 않는다", async () => {
  const { user, project } = setup()
  project.permission
    .mockResolvedValueOnce(selection({ ...first, revision: 4, mode: "always-ask" }))
    .mockRejectedValueOnce(new Error("internal detail"))
  render(<View ko={false} />)
  const mode = await screen.findByRole("combobox", { name: "Project permissions" })
  await user.selectOptions(mode, "always-ask")
  await user.selectOptions(mode, "yolo")
  expect(project.permission).toHaveBeenLastCalledWith({
    projectId: first.projectId,
    revision: 4,
    mode: "yolo",
  })
  expect(screen.getByText("always-ask")).toBeTruthy()
  expect(screen.queryByText(/--approval-mode/)).toBeNull()
  expect(screen.getByRole("alert").textContent).not.toContain("internal detail")
  expect(screen.getByRole("status").textContent).not.toContain("Connection verified")
})
