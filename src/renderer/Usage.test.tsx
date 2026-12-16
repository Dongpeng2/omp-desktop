// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { Snapshot } from "../shared/session"
import { UsageDialog } from "./Usage"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test("R07-AC2 이름과 짧은 ID가 같은 세션의 이전 합계를 확인 필요 목록과 맞춰 본다", async () => {
  const dialog = HTMLDialogElement.prototype
  const old = Object.getOwnPropertyDescriptors(dialog)
  Object.assign(dialog, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
  onTestFinished(() => {
    cleanup()
    for (const name of ["showModal", "close"] as const) {
      if (old[name]) Object.defineProperty(dialog, name, old[name])
      else Reflect.deleteProperty(dialog, name)
    }
  })
  const sessions = ["aaaa1111-2222-4333-8444-555555555551", "aaaa1111-2222-4333-8444-555555555552"]
  const projects = ["C:\\shared\\desk", "D:\\shared\\desk"].map((displayPath) => ({
    projectId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    name: "desk",
    displayPath,
    trusted: true,
    revision: 1,
    mode: "always-ask" as const,
  }))
  const { projectId, workspaceId, displayPath } = projects[0]!
  const active: Snapshot = {
    generation: crypto.randomUUID(),
    draft: { body: "", revision: 0 },
    history: { messages: [], totalMessages: 0 },
    workspace: { projectId, workspaceId, kind: "local", displayPath },
    session: {
      projectId,
      workspaceId,
      sessionId: sessions[0]!,
      title: "작업",
      kind: "local",
      folder: "active",
      pinned: false,
      revision: 1,
      state: "idle",
    },
  }
  const sources = projects.map(({ projectId }, i) => ({
    projectId,
    sessionId: sessions[i]!,
    title: "작업",
    readAt: i ? null : 1000,
    stale: true,
  }))
  const all = {
    count: 1,
    input: 11,
    output: 3,
    total: 14,
    cost: null,
    currency: null,
    unknownCosts: 1,
    cacheRead: null,
    cacheWrite: null,
    incomplete: 0,
    aborted: 0,
    failed: 0,
  }
  const totals = {
    all,
    providers: [],
    sessions: [{ ...all, sessionId: sessions[0] }],
    projects: [{ ...all, projectId }],
  }
  vi.stubGlobal("desktop", {
    usage: { report: async () => ({ ok: true, data: { sources, totals } }) },
  })
  const user = userEvent.setup()
  const report = (items: typeof projects) => (
    <UsageDialog active={active} ko connected projects={items} onClose={vi.fn()} />
  )
  const { rerender } = render(report(projects))
  const detail = (await screen.findByText("확인 필요 · 2개 세션")).parentElement!
  const [saved, missing] = within(detail).getAllByText(/오래됨|미확인/)
  expect(saved?.textContent).toContain(sessions[0])
  expect(missing?.textContent).toContain(sessions[1])
  await user.click(screen.getByRole("button", { name: "세션" }))
  expect(screen.getByRole("row", { name: new RegExp(sessions[0]!) }).textContent).toContain("14")
  expect(screen.queryByRole("row", { name: new RegExp(sessions[1]!) })).toBeNull()
  await user.click(screen.getByRole("button", { name: "프로젝트" }))
  expect(screen.getByRole("rowheader", { name: displayPath })).toBeDefined()
  expect(screen.queryByRole("rowheader", { name: projects[1]!.displayPath })).toBeNull()
  const peer = { ...projects[1]!, displayPath: "D:\\beta\\desk" }
  rerender(report([projects[0]!, peer]))
  expect(screen.getByRole("rowheader", { name: "desk · shared" })).toBeDefined()
  for (const [parent, realName] of [
    ["shared", "desk · shared"],
    ["shared", "desk ·  shared"],
    ["A  B", "desk · A B"],
  ] as const) {
    const first = { ...projects[0]!, displayPath: "C:\\" + parent + "\\desk" }
    const literal = {
      ...peer,
      projectId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      name: realName,
      displayPath: "D:\\beta\\" + realName,
    }
    rerender(report([first, peer, literal]))
    expect(
      screen.getByRole("rowheader", { name: first.displayPath.replace(/ +/g, " ") }),
    ).toBeDefined()
  }
  rerender(report([projects[0]!, { ...projects[1]!, trusted: false }]))
  expect(screen.getByRole("rowheader", { name: "desk" })).toBeDefined()
  expect(screen.queryByText(displayPath)).toBeNull()
})
