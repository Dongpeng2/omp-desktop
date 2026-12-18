import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { recordedRolesApi } from "../shared/catalog"
import { changesApi } from "../shared/changes"
import { chatApi } from "../shared/chat"
import { filesApi } from "../shared/files"
import type { Operation } from "../shared/ipc"
import { rulesApi } from "../shared/rules"
import { projectApi } from "../shared/runtime-api"
import { sessionApi } from "../shared/session"
import { Chat } from "./chat"
import { openDatabase } from "./database"
import * as dialogs from "./dialogs"
import { gitCommand } from "./git/command"
import { bindWindow, DesktopError } from "./ipc"
import { readProfile } from "./omp/profile"
import type { Rpc } from "./omp/rpc"
import { bindProjects } from "./project-actions"
import { Projects } from "./projects"
import * as mutation from "./protection/mutation"
import { objectHelper } from "./protection/object-helper.fixture"
import { Requests } from "./requests"
import { Runtime } from "./runtime"
import { Sessions } from "./sessions"
import { ask } from "./tools/ask.fixture"
import { OmpUpdates } from "./updates/omp"

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original()
  return { ...fs, open: vi.fn(fs.open) }
})

vi.mock("electron", () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable() {
      throw new Error("역할 조회 중 암호 저장소 접근 금지")
    },
  },
}))

const model = { provider: "vllm", id: "alpha", name: "private-name", reasoning: true }
const channel = "runtime:recorded-roles"

async function connected(models = [model], enter?: Parameters<typeof bindWindow>[3]) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-roles-"))
  const data = join(home, "data")
  mkdirSync(data)
  const db = openDatabase(data)
  const env = process.env
  onTestFinished(() => {
    process.env = env
    vi.mocked(ipcMain.handle).mockClear()
    vi.mocked(open).mockReset()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  process.env = { HOME: home, USERPROFILE: home }
  const cwd = join(home, "작업")
  const store = join(home, ".omp", "agent", "sessions", "workspace")
  mkdirSync(store, { recursive: true })
  mkdirSync(join(cwd, ".omp"), { recursive: true })
  const file = join(cwd, ".omp", "config.yml")
  writeFileSync(
    join(home, ".omp", "agent", "config.yml"),
    "modelRoles: {default: vllm/alpha, custom: private/key}",
  )
  writeFileSync(file, "modelRoles: {default: private/other, slow: vllm/alpha:low}")
  const projects = new Projects(db)
  const project = projects.accept(projects.candidate(cwd).candidateId)
  const { projectId, workspaceId } = project
  const mainFrame = { url: "app://fixture" }
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
    send: vi.fn(),
  })
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: sender,
  }) as unknown as BrowserWindow
  const runtime = new Runtime(win, db, data, () => true, new OmpUpdates(vi.fn()))
  const sessions = new Sessions(win, db, projects, runtime, () => true, data)
  const log = vi.fn()
  const handle = bindWindow(win, mainFrame.url, log, enter)
  sessions.bind(handle)
  bindProjects(handle, win, db, projects, runtime, () => true, sessions)
  const invoke = (name: string, input: unknown) => {
    const handle = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === name)?.[1]
    if (!handle) throw new Error(`Missing handler: ${name}`)
    const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent
    return handle(event, { requestId: randomUUID(), input })
  }

  async function ok<I, O>(op: Operation<I, O>, input: I) {
    const result = op.response.parse(await invoke(op.channel, input))
    if (!result.ok) throw new Error(`${op.channel}: ${result.error.code}`)
    return result.data
  }

  const request = vi.fn()
  const cut: {
    afterHistory?: "state" | "file"
    nextState?: boolean
    delayExit?: boolean
    notify?: () => void
  } = {}
  let latest: Rpc
  let firstFile = ""
  const { agent, fingerprint } = readProfile(cwd)
  function verify() {
    if (readProfile(cwd).fingerprint !== fingerprint) throw new DesktopError("conflict")
  }
  const check = vi.fn(verify)
  const start = vi
    .spyOn(runtime, "startSession")
    .mockImplementation(async (_path, _, seed, onExit, _frame, mode) => {
      let sessionId = seed
      let sessionName = ""
      let messages: unknown[] = []
      let dumpTools: unknown[] = mode ? [ask] : []
      let thinkingLevel: unknown
      let disconnected = false
      let readHistory = false
      const rpc = {
        get disconnected() {
          return disconnected
        },
        close() {
          if (disconnected) return
          disconnected = true
          if (cut.delayExit) cut.notify = () => onExit(rpc)
          else onExit(rpc)
        },
        async request(command: string, input?: Record<string, unknown>) {
          request(command)
          if (disconnected) throw new DesktopError("disconnected")
          if (command === "get_session_lease") return { held: [], unknown: [] }
          if (command === "switch_session") {
            const path = String(input?.sessionPath)
            sessionId = basename(path, ".jsonl")
            const [slot, , message] = readFileSync(path, "utf8").split("\n")
            if (!slot) throw new Error("missing title slot")
            sessionName = JSON.parse(slot).title
            messages = message ? [JSON.parse(message).message] : []
            return { cancelled: false }
          }
          if (command === "new_session") {
            sessionId = randomUUID()
            const path = join(store, `${sessionId}.jsonl`)
            firstFile ||= path
            const slot = JSON.stringify({ type: "title", v: 1, title: "", updatedAt: "", pad: "" })
            const header = JSON.stringify({ type: "session", version: 3, id: sessionId, cwd })
            writeFileSync(path, `${slot.padEnd(255)}\n${header}\n`)
            return { cancelled: false }
          }
          if (command === "set_host_tools") {
            const tools = input?.tools as { name: string; loadMode: string }[]
            dumpTools = [ask, ...tools.map(({ loadMode, ...tool }) => tool)]
            return { toolNames: tools.map((tool) => tool.name) }
          }
          if (command === "get_state") {
            const sessionFile = join(store, `${sessionId}.jsonl`)
            if (cut.nextState || (readHistory && cut.afterHistory === "state")) {
              cut.nextState = false
              queueMicrotask(rpc.close)
            }
            if (readHistory && cut.afterHistory === "file") {
              vi.mocked(open).mockImplementationOnce(async (...args) => {
                const handle = await promises.open(...args)
                if (args[0] === sessionFile) await rpc.close()
                return handle
              })
            }
            readHistory = false
            return {
              sessionId,
              sessionName,
              sessionFile,
              messageCount: messages.length,
              model: { ...model, api: "openai-completions" },
              thinkingLevels: ["low"],
              thinkingLevel,
              configuredThinkingLevel: thinkingLevel,
              dumpTools,
              todoPhases: [],
              goal: null,
              autoCompactionEnabled: false,
              interruptMode: "wait",
              steeringMode: "one-at-a-time",
              followUpMode: "one-at-a-time",
              isSettled: true,
              isStreaming: false,
              isCompacting: false,
              hasPendingAsyncWork: false,
              queuedMessageCount: 0,
              queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
            }
          }
          if (command === "get_messages_page") {
            readHistory = true
            return { messages, totalMessages: messages.length }
          }
          if (command === "set_thinking_level") {
            thinkingLevel = input?.level
            return
          }
          if (command === "prompt") return
          if (command === "set_interrupt_mode") return
          if (command === "get_available_models") return { models }
          if (command === "get_available_thinking_levels") return { levels: ["low"] }
          throw new Error(command)
        },
      } as unknown as Rpc
      latest = rpc
      return { agent, fingerprint, rpc, chat: { check, paths: [] } }
    })
  const where = { projectId, workspaceId }
  const opened = await ok(sessionApi.create, where)
  const scope = { ...where, sessionId: opened.session.sessionId }
  const key = { ...scope, generation: opened.generation }
  const view = chatApi.view.response.parse(await invoke(chatApi.view.channel, key))
  if (!view.ok || !view.data.options) throw new Error("missing choices")
  request.mockClear()
  start.mockClear()
  check.mockClear()
  function cutOnRecovery() {
    let interrupted: Chat["key"] | undefined
    const reopen = Chat.prototype.reopen
    const spy = vi.spyOn(Chat.prototype, "reopen").mockImplementationOnce(async function (
      this: Chat,
      ids,
    ) {
      await reopen.call(this, ids)
      interrupted = this.key
      await latest.close()
    })
    onTestFinished(() => {
      spy.mockRestore()
    })
    return () => {
      if (!interrupted) throw new Error("복구 경계에 도달하지 않음")
      return interrupted
    }
  }
  async function selected(sessionId: string) {
    expect(await ok(projectApi.list, {})).toMatchObject({
      selectedProjectId: projectId,
      selectedSessionId: sessionId,
    })
  }
  return {
    invoke,
    ok,
    where,
    scope,
    opened,
    firstFile,
    selected,
    cut,
    cutOnRecovery,
    key,
    log,
    request,
    start,
    sessions,
    projects,
    project,
    db,
    file,
    check,
    verify,
    cwd,
    sender,
    win,
  }
}

const dropped = { ok: false, error: { code: "disconnected", retryable: true } }
const stale = { ok: false, error: { code: "stale" } }

test.each(["state", "file"] as const)(
  "R03-AC2 원본 확인 중 끊긴 Local을 등록하지 않고 명시적으로 새 대화를 연다 (%s)",
  async (moment) => {
    const { invoke, ok, where, scope, key, cut, cwd, selected } = await connected()
    const draft = await ok(sessionApi.draft, { ...scope, body: "이전 초안", revision: 0 })
    cut.afterHistory = moment
    expect(await invoke(sessionApi.create.channel, where)).toMatchObject(dropped)
    await selected(scope.sessionId)
    expect(await ok(sessionApi.list, { folder: "active", query: "" })).toMatchObject([scope])

    cut.afterHistory = undefined
    const created = await ok(sessionApi.create, where)
    const next = { ...where, sessionId: created.session.sessionId, generation: created.generation }
    expect(next.sessionId).not.toBe(scope.sessionId)
    expect(next.generation).not.toBe(key.generation)
    expect(created).toMatchObject({
      workspace: { ...where, kind: "local", displayPath: cwd },
      draft: { body: "", revision: 0 },
      history: { messages: [], totalMessages: 0 },
    })
    await selected(next.sessionId)
    expect(await ok(sessionApi.list, { folder: "active", query: "" })).toContainEqual(
      created.session,
    )
    expect((await ok(chatApi.view, next)).options?.model).toEqual({ provider: "vllm", id: "alpha" })
    expect(await ok(sessionApi.history, next)).toEqual(created.history)
    expect((await ok(sessionApi.open, scope)).draft).toEqual(draft)
  },
)

test("R03-AC7 사용 중인 세대도 원본 확인 중 끊기면 다시 선택하지 않는다", async () => {
  const { invoke, ok, scope, key, cut, selected } = await connected()
  const draft = await ok(sessionApi.draft, { ...scope, body: "같은 대화", revision: 0 })
  const before = await ok(sessionApi.list, { folder: "active", query: "" })
  cut.afterHistory = "file"
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject(dropped)
  await selected(scope.sessionId)
  expect(await ok(sessionApi.list, { folder: "active", query: "" })).toEqual(before)
  expect(await invoke(chatApi.view.channel, key)).toMatchObject(stale)
  cut.afterHistory = undefined
  const resumed = await ok(sessionApi.open, scope)
  expect(resumed.generation).not.toBe(key.generation)
  expect(resumed.draft).toEqual(draft)
})

test("R03-AC7 종료 알림 전에도 끊긴 세대로 조회하거나 보류 입력을 옮기지 못한다", async () => {
  const { invoke, ok, scope, key, cut, db, selected } = await connected()
  const requests = new Requests(db)
  const id = randomUUID()
  const runId = randomUUID()
  const body = "회수한 원래 입력"
  const saved = await ok(sessionApi.draft, { ...scope, body, revision: 0 })
  requests.prepare(scope, { ...saved, id, runId, kind: "prompt", anchor: "" })
  const blank = requests.ack(scope, id)
  requests.finish(scope, runId, "unknown", [])
  cut.afterHistory = "file"
  cut.delayExit = true
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject(dropped)
  if (!cut.notify) throw new Error("종료 알림이 지연되지 않음")
  const take = { ...key, id, action: "take", revision: blank.revision }
  expect.soft(await invoke(chatApi.view.channel, key)).toMatchObject(stale)
  expect.soft(await invoke(chatApi.resolve.channel, take)).toMatchObject(stale)
  expect(await invoke(sessionApi.tools.channel, { ...key, mode: null })).toMatchObject(stale)
  await selected(scope.sessionId)

  cut.notify()
  cut.afterHistory = undefined
  cut.delayExit = false
  const resumed = await ok(sessionApi.open, scope)
  expect(resumed.draft).toEqual(blank)
  const active = { ...scope, generation: resumed.generation }
  expect((await ok(chatApi.view, active)).chat.held).toEqual([
    { id, runId, kind: "prompt", body, reason: "unknown" },
  ])
  expect(
    (await ok(chatApi.resolve, { ...active, id, action: "take", revision: blank.revision })).draft,
  ).toEqual({ body, revision: blank.revision + 1 })
})

test("R03-AC7 실행 중 재확인에서 끊기면 체크포인트를 정산하고 입력을 다시 연다", async () => {
  const { SystemDrive, SystemRoot } = process.env
  const { ok, invoke, key, scope, sender, cut, db } = await connected()
  Object.assign(process.env, { SystemDrive, SystemRoot })
  vi.stubGlobal("__MUTATION_SHA256__", objectHelper.sha256)
  const start = mutation.startHelper
  const helper = vi
    .spyOn(mutation, "startHelper")
    .mockImplementation((_, parent) => start(objectHelper, parent))
  const confirm = vi.spyOn(dialogs, "confirm").mockResolvedValue(undefined)
  onTestFinished(() => {
    confirm.mockRestore()
    helper.mockRestore()
    vi.unstubAllGlobals()
  })
  const enabled = await ok(sessionApi.tools, { ...key, mode: "implement" })
  const active = { ...scope, generation: enabled.generation }
  await ok(chatApi.view, active)
  const choice = { model: { provider: "vllm", id: "alpha" }, thinking: "low" }
  await ok(chatApi.choose, { ...active, ...choice })
  const body = "구현 실행 중인 입력"
  const draft = await ok(sessionApi.draft, { ...scope, body, revision: 0 })
  const sent = await ok(chatApi.send, {
    ...active,
    ...choice,
    ...draft,
    kind: "prompt",
    mode: "always-ask",
  })
  const point = db.prepare("SELECT state FROM checkpoints WHERE runId=?")
  expect(point.get(sent.runId)).toEqual({ state: "ready" })
  const exit = Promise.withResolvers<void>()
  sender.send.mockImplementation((channel, event) => {
    if (channel === "session:disconnected" && event.generation === active.generation) exit.resolve()
  })
  cut.nextState = true
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject(dropped)
  await exit.promise
  expect(point.get(sent.runId)).toEqual({ state: "interrupted" })
  expect(await invoke(chatApi.view.channel, active)).toMatchObject(stale)
  const resumed = await ok(sessionApi.open, scope)
  expect(resumed.generation).not.toBe(active.generation)
  expect(resumed.draft).toEqual(sent.draft)
  const { chat } = await ok(chatApi.view, { ...scope, generation: resumed.generation })
  expect(chat.held).toMatchObject([{ runId: sent.runId, body, reason: "unknown" }])
})

test.each(["open", "restore"] as const)(
  "R03-AC6·7 복구 중 단절되면 선택과 목록을 유지하고 재시도에서만 원본을 연다 (%s)",
  async (action) => {
    const { invoke, ok, where, scope, key, opened, firstFile, selected, cutOnRecovery } =
      await connected()
    const draft = await ok(sessionApi.draft, { ...scope, body: "대상 초안", revision: 0 })
    const archived = action === "restore"
    if (archived)
      await ok(sessionApi.edit, { ...scope, revision: opened.session.revision, action: "archive" })
    const other = await ok(sessionApi.create, where)
    const previous = { ...where, sessionId: other.session.sessionId }
    const previousDraft = await ok(sessionApi.draft, {
      ...previous,
      body: "선택한 초안",
      revision: 0,
    })
    const list = () => ok(sessionApi.list, { folder: archived ? "archived" : "active", query: "" })
    const before = await list()
    const target = before.find((entry) => entry.sessionId === scope.sessionId)
    if (!target) throw new Error("missing session")

    // 닫힌 원본에만 제목과 이력을 남겨 색인의 조기 갱신과 다른 세션의 재개를 구별한다.
    const [, header] = readFileSync(firstFile, "utf8").split("\n")
    const slot = JSON.stringify({ type: "title", v: 1, title: "Original", updatedAt: "", pad: "" })
    const row = JSON.stringify({
      type: "message",
      id: "a",
      parentId: null,
      timestamp: "2026-12-14T00:00:00Z",
      message: { role: "user", content: "저장된 이력" },
    })
    writeFileSync(firstFile, `${slot.padEnd(255)}\n${header}\n${row}\n`)
    const restore = { ...scope, revision: target.revision, action: "restore" as const }
    const failed = cutOnRecovery()
    const reply = archived
      ? await invoke(sessionApi.edit.channel, restore)
      : await invoke(sessionApi.open.channel, scope)
    expect(reply).toMatchObject(dropped)
    expect(await invoke(chatApi.view.channel, failed())).toMatchObject(stale)
    await selected(previous.sessionId)
    expect(await list()).toEqual(before)

    const resumed = archived
      ? (await ok(sessionApi.edit, restore)).opened
      : await ok(sessionApi.open, scope)
    if (!resumed) throw new Error("missing restored session")
    expect(resumed).toMatchObject({
      workspace: opened.workspace,
      session: { ...scope, folder: "active", title: "Original" },
      model: { provider: "vllm", id: "alpha" },
      draft,
      history: { messages: [{ role: "user", text: "저장된 이력" }], totalMessages: 1 },
    })
    await selected(scope.sessionId)
    expect([key.generation, failed().generation]).not.toContain(resumed.generation)
    expect(await invoke(chatApi.view.channel, key)).toMatchObject(stale)
    const active = { ...scope, generation: resumed.generation }
    expect((await ok(chatApi.view, active)).options).toBeDefined()
    expect(await ok(sessionApi.history, active)).toEqual(resumed.history)
    expect((await ok(sessionApi.open, previous)).draft).toEqual(previousDraft)
  },
)

test("R03-AC7 재연결이 끊겨도 미확인 입력을 순서대로 보관하고 자동 전송하지 않는다", async () => {
  const { ok, invoke, scope, where, db, request, cutOnRecovery } = await connected()
  const requests = new Requests(db)
  const runId = randomUUID()
  const held = []
  let revision = 0
  for (const kind of ["prompt", "steer", "followUp"] as const) {
    const id = randomUUID()
    const body = `전달 미확인 ${kind}`
    const saved = await ok(sessionApi.draft, { ...scope, revision, body })
    requests.prepare(scope, { ...saved, id, runId, kind, anchor: "" })
    revision = requests.ack(scope, id).revision
    held.push({ id, runId, kind, body, reason: "unknown" })
  }
  const draft = await ok(sessionApi.draft, { ...scope, revision, body: "다음 초안" })
  await ok(sessionApi.create, where)
  cutOnRecovery()
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject(dropped)
  expect(requests.held(scope)).toEqual(held)
  const resumed = await ok(sessionApi.open, scope)
  expect(resumed.draft).toEqual(draft)
  const { chat } = await ok(chatApi.view, { ...scope, generation: resumed.generation })
  expect(chat.held).toEqual(held)
  expect(chat.phase).toBe("unknown")
  expect(request).not.toHaveBeenCalledWith("prompt")
})

test("R03-AC7 재연결 중 회수한 입력과 별도 초안을 보존하고 만료한 구현 승인을 되살리지 않는다", async () => {
  const { ok, invoke, key, scope, where, db, request, selected, cutOnRecovery } = await connected()
  const requests = new Requests(db)
  const blank = await ok(sessionApi.draft, { ...scope, body: "", revision: 0 })
  requests.setToolMode(scope, "plan")
  const id = randomUUID()
  const runId = randomUUID()
  const body = "이전에 승인한 입력"
  const proof = requests.approve(
    key,
    {
      id: randomUUID(),
      revision: 1,
      text: body,
      model: { provider: "vllm", id: "alpha" },
      mode: "always-ask",
    },
    id,
    blank.revision,
  )
  requests.prepare(
    scope,
    { id, runId, body, kind: "prompt", anchor: "", revision: proof.draftRevision },
    "implement",
    proof,
  )
  const draft = await ok(sessionApi.draft, {
    ...scope,
    body: "별도 초안",
    revision: proof.draftRevision,
  })
  const other = await ok(sessionApi.create, where)
  const failed = cutOnRecovery()
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject(dropped)
  await selected(other.session.sessionId)
  expect(await invoke(chatApi.view.channel, failed())).toMatchObject(stale)
  const held = [{ id, runId, body, kind: "prompt", reason: "unknown" }]
  expect(requests.held(scope)).toEqual(held)
  expect(() => requests.ack(scope, id, proof)).toThrow("denied")
  expect(requests.ack(scope, id)).toEqual(draft)

  const resumed = await ok(sessionApi.open, scope)
  expect(resumed.draft).toEqual(draft)
  const { chat, options } = await ok(chatApi.view, { ...scope, generation: resumed.generation })
  expect(options).toBeDefined()
  expect(chat).toMatchObject({
    phase: "unknown",
    held,
    tools: { mode: "plan", remembered: false, requests: [] },
  })
  expect(request).not.toHaveBeenCalledWith("prompt")
})

test.each([null, "implement"] as const)(
  "R03-AC7 도구 전환 중 단절되면 재개 후에도 원래 모드와 초안이 남는다 (요청: %s)",
  async (mode) => {
    const { ok, invoke, key, scope, selected, cutOnRecovery } = await connected()
    const confirm = vi.spyOn(dialogs, "confirm").mockResolvedValue(undefined)
    onTestFinished(() => {
      confirm.mockRestore()
    })
    const draft = await ok(sessionApi.draft, { ...scope, body: "전환 전 입력", revision: 0 })
    const prior = mode ? undefined : "implement"
    const current = mode
      ? key
      : {
          ...scope,
          generation: (await ok(sessionApi.tools, { ...key, mode: "implement" })).generation,
        }
    expect((await ok(chatApi.view, current)).chat.tools?.mode).toBe(prior)
    const before = await ok(sessionApi.list, { folder: "active", query: "" })
    const failed = cutOnRecovery()
    expect(await invoke(sessionApi.tools.channel, { ...current, mode })).toMatchObject(dropped)
    await selected(scope.sessionId)
    expect(await ok(sessionApi.list, { folder: "active", query: "" })).toEqual(before)
    for (const old of [current, failed()]) {
      expect(await invoke(chatApi.view.channel, old)).toMatchObject(stale)
      expect(await invoke(sessionApi.tools.channel, { ...old, mode })).toMatchObject(stale)
    }
    const resumed = await ok(sessionApi.open, scope)
    const active = { ...scope, generation: resumed.generation }
    expect(resumed.draft).toEqual(draft)
    expect((await ok(chatApi.view, active)).chat.tools?.mode).toBe(prior)
    const switched = await ok(sessionApi.tools, { ...active, mode })
    expect(switched.generation).not.toBe(active.generation)
    expect(switched.draft).toEqual(draft)
    const view = await ok(chatApi.view, { ...scope, generation: switched.generation })
    expect(view.options).toBeDefined()
    expect(view.chat.tools?.mode).toBe(mode ?? undefined)
  },
)

test.each(["apply", "create"] as const)(
  "R12-AC9 규칙 %s와 전송은 서로 배제하고 승인 전 거절도 비교를 소비한다",
  async (action) => {
    let blocked = false
    const { ok, invoke, key, where, scope, cwd, db } = await connected(undefined, (channel) => {
      if (blocked && channel === rulesApi[action].channel) throw new DesktopError("busy")
      return () => {}
    })
    vi.stubGlobal("__MUTATION_SHA256__", objectHelper.sha256)
    const confirm = vi.spyOn(dialogs, "confirm").mockRejectedValue(new DesktopError("cancelled"))
    onTestFinished(() => {
      vi.unstubAllGlobals()
      confirm.mockRestore()
    })
    const path = join(cwd, "AGENTS.md")
    if (action === "apply") writeFileSync(path, "기존 내용\n")
    const prepare = async () => {
      const { reviewId } = await ok(rulesApi.inspect, where)
      const review = { ...where, reviewId }
      const { planId } = await ok(rulesApi.compare, { ...review, keys: ["tdd"] })
      return { ...review, planId, document: "AGENTS.md" }
    }
    const write = (request: unknown) => invoke(rulesApi[action].channel, request)
    const busy = { ok: false, error: { code: "busy" } }
    const denied = await prepare()
    blocked = true
    expect(await write(denied)).toMatchObject(busy)
    blocked = false
    expect(await write(denied)).toMatchObject(stale)

    const choice = { model: { provider: "vllm", id: "alpha" }, thinking: "low" }
    await ok(chatApi.choose, { ...key, ...choice })
    const draft = await ok(sessionApi.draft, { ...scope, body: "질문", revision: 0 })
    const send = () =>
      invoke(chatApi.send.channel, {
        ...key,
        ...choice,
        ...draft,
        kind: "prompt",
        mode: "always-ask",
      })
    const pending = await prepare()
    blocked = true
    expect(await write({ ...pending, workspaceId: randomUUID() })).toMatchObject(busy)
    expect(await write(denied)).toMatchObject(busy)
    blocked = false
    confirm.mockImplementationOnce(async () => {
      expect(await send()).toMatchObject(busy)
      expect(await write(pending)).toMatchObject(busy)
      throw new DesktopError("cancelled")
    })
    expect(await write(pending)).toMatchObject({ ok: false, error: { code: "cancelled" } })
    expect(await write(pending)).toMatchObject(stale)

    const reading = await prepare()
    const view = ok(chatApi.view, key)
    expect(await write(reading)).toMatchObject(busy)
    await view
    expect(await write(reading)).toMatchObject(stale)

    const queued = await prepare()
    const sent = send()
    expect(await write(queued)).toMatchObject(busy)
    expect(await sent).toMatchObject({ ok: true })
    expect(await write(await prepare())).toMatchObject(busy)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(db.prepare("SELECT 1 FROM mutations").get()).toBeUndefined()
    if (action === "apply") expect(readFileSync(path, "utf8")).toBe("기존 내용\n")
    else expect(existsSync(path)).toBe(false)
  },
)

async function codeEditor() {
  const connection = await connected()
  const { key: link, invoke, cwd } = connection
  const { projectId, workspaceId, sessionId } = link
  const target = { projectId, workspaceId }
  const path = "sample.ts"
  const file = join(cwd, path)
  writeFileSync(file, "앞\r\n가\r나\r\n끝")
  vi.stubGlobal("__MUTATION_SHA256__", "0".repeat(64))
  const confirm = vi.spyOn(dialogs, "confirm").mockResolvedValue(undefined)
  onTestFinished(() => {
    vi.unstubAllGlobals()
    confirm.mockRestore()
  })
  const opened = filesApi.read.response.parse(
    await invoke(filesApi.read.channel, { ...target, path }),
  )
  if (!opened.ok) throw new Error(opened.error.code)
  const { handle, revision } = opened.data
  const scope = { ...target, sessionId }
  const save = (body: string, revision: number) =>
    invoke(sessionApi.draft.channel, { ...scope, body, revision })
  const append = {
    action: "append",
    link,
    operation: randomUUID(),
    revision: 1,
    source: { kind: "editor", path, handle, revision },
    range: {
      start: 2,
      end: 5,
      expected: "가\n나",
      startLine: 2,
      startColumn: 1,
      endLine: 3,
      endColumn: 2,
    },
    comment: "검토해 주세요.",
  }
  expect(await save("기존\r\n입력", 0)).toMatchObject({ ok: true, data: { revision: 1 } })
  const select = (input: unknown) => invoke(filesApi.selection.channel, input)
  const close = () => invoke(filesApi.close.channel, { ...target, handle, revision })
  return { ...connection, file, append, select, save, scope, confirm, close }
}

test("R08-AC2 편집 원문과 기존 입력을 보존해 한 번 승인한 일반 초안만 저장한다", async () => {
  const { append, select, save, confirm, cwd, file, request } = await codeEditor()
  const body = "기존\r\n입력\n\nsample.ts:2:1–3:2\n```\n가\r나\n```\n검토해 주세요."
  const reply = await select(append)
  expect(reply).toMatchObject({
    ok: true,
    data: { status: "appended", attachmentId: expect.any(String), draft: { revision: 2, body } },
  })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(confirm.mock.calls[0]?.[2]).toMatchObject({
    fields: expect.arrayContaining(
      ["새 세션", cwd, "sample.ts:2:1–3:2", body].map((value) =>
        expect.objectContaining({ value }),
      ),
    ),
    notice: expect.stringMatching(/일반 텍스트.*전송하지 않/),
  })
  expect(await save("고친 글", 2)).toMatchObject({ ok: true, data: { revision: 3 } })
  expect(readFileSync(file, "utf8")).toBe("앞\r\n가\r나\r\n끝")
  expect(request).not.toHaveBeenCalled()
})

test("R08-AC2 응답이 누락되면 마지막 시도의 미변경 또는 정확한 저장본만 확인한다", async () => {
  const { append, select, confirm, save, request } = await codeEditor()
  const check = { action: "check", link: append.link, operation: append.operation, revision: 1 }
  confirm.mockRejectedValueOnce(new DesktopError("cancelled"))
  expect(await select(append)).toMatchObject({ ok: false, error: { code: "cancelled" } })
  expect(await select(check)).toMatchObject({ ok: true, data: { status: "unchanged" } })
  expect(await select(append)).toMatchObject({ ok: false })
  const operation = randomUUID()
  const active = { ...check, operation }
  const result = await select({ ...append, operation })
  expect(result).toMatchObject({ ok: true, data: { status: "appended" } })
  expect(await select(active)).toMatchObject({ ok: true, data: result.data })
  for (const invalid of [check, { ...active, revision: 2 }, { ...append, operation, revision: 2 }])
    expect(await select(invalid)).toMatchObject({ ok: false })
  expect(await save("다음 편집", 2)).toMatchObject({ ok: true })
  expect(await select(active)).toMatchObject({ ok: false, error: { code: "conflict" } })
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(request).not.toHaveBeenCalled()
})

test("R08-AC2 승인 중 같은 주소로 다시 탐색하면 원문과 영수증을 모두 폐기한다", async () => {
  const { append, select, save, sender, confirm } = await codeEditor()
  const pending = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  confirm.mockImplementationOnce(() => {
    pending.resolve()
    return answer.promise
  })
  const attempt = select(append)
  const check = { action: "check", operation: append.operation, revision: 1, link: append.link }
  await pending.promise
  for (const input of [append, check])
    expect(await select(input)).toMatchObject({ ok: false, error: { code: "busy" } })
  sender.emit("did-start-navigation")
  answer.resolve()
  expect(await attempt).toMatchObject({ ok: false })
  expect(await select(check)).toMatchObject({ ok: false })
  expect(await select({ ...append, operation: randomUUID() })).toMatchObject({ ok: false })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(await save("그대로", 1)).toMatchObject({ ok: true, data: { revision: 2 } })
})

test("R08-AC2 승인 대기 중 창을 닫으려 하면 늦게 도착한 승인을 무시한다", async () => {
  const { append, select, confirm, win, save } = await codeEditor()
  confirm.mockImplementationOnce(async () => {
    win.emit("close", { defaultPrevented: true })
  })
  expect(await select(append)).toMatchObject({ ok: false, error: { code: "cancelled" } })
  expect(await save("유지", 1)).toMatchObject({ ok: true })
})

test("R08-AC2 같은 주소의 다른 프레임은 이전 확정본을 조회하지 못한다", async () => {
  const { append, select, sender } = await codeEditor()
  expect(await select(append)).toMatchObject({ ok: true })
  sender.mainFrame = { ...sender.mainFrame }
  expect(
    await select({ action: "check", link: append.link, operation: append.operation, revision: 1 }),
  ).toMatchObject({ ok: false, error: { code: "stale" } })
})

test("R08-AC2 같은 세대로 대화를 다시 열면 이전 시도 확인을 거절한다", async () => {
  const { append, select, scope, close, invoke } = await codeEditor()
  expect(await select(append)).toMatchObject({ ok: true })
  expect(await close()).toMatchObject({ ok: true })
  expect(await invoke(sessionApi.open.channel, scope)).toMatchObject({
    ok: true,
    data: { generation: append.link.generation, draft: { revision: 2 } },
  })
  expect(
    await select({ action: "check", link: append.link, operation: append.operation, revision: 1 }),
  ).toMatchObject({ ok: false, error: { code: "stale" } })
})

test("R08-AC2 저장한 입력이 발신 중이거나 보류된 동안 추가를 거절한다", async () => {
  const { append, db, select, confirm, request } = await codeEditor()
  const runs = new Requests(db)
  const runId = randomUUID()
  runs.prepare(append.link, {
    id: randomUUID(),
    runId,
    kind: "prompt",
    anchor: "",
    body: "기존\r\n입력",
    revision: 1,
  })
  expect(await select(append)).toMatchObject({ ok: false, error: { code: "busy" } })
  runs.finish(append.link, runId, "unknown", [])
  expect(await select({ ...append, operation: randomUUID() })).toMatchObject({
    ok: false,
    error: { code: "busy" },
  })
  expect(confirm).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

test("R08-AC2 세대·편집본·표시 위치·입력 문법을 대조한 뒤에만 확인창을 연다", async () => {
  const { append, select, save, confirm } = await codeEditor()
  const { range, source, link } = append
  for (const change of [
    { link: { ...link, generation: randomUUID() } },
    { revision: 0 },
    { source: { ...source, path: "other.ts" } },
    { source: { ...source, revision: source.revision + 1 } },
    { range: { ...range, endLine: 4 } },
    { range: { ...range, startColumn: 2 } },
    { range: { ...range, expected: "가\n다" } },
    { comment: "@other" },
    { comment: "토큰: 합성 예시" },
  ]) {
    expect(await select({ ...append, ...change, operation: randomUUID() })).toMatchObject({
      ok: false,
      error: { code: "comment" in change ? "denied" : "stale" },
    })
  }
  expect(confirm).not.toHaveBeenCalled()
  expect(await save("유지", 1)).toMatchObject({ ok: true })
})

test.each(["원본", "선택", "신뢰", "프로젝트", "입력"])(
  "R08-AC2 승인 중 %s 변경은 이전 초안을 덮어쓰지 않는다",
  async (change) => {
    const { append, select, save, confirm, db, file, sessions, projects, project } =
      await codeEditor()
    confirm.mockImplementationOnce(async () => {
      if (change === "원본") writeFileSync(file, "앞\r\n가\r나\r\n다른 끝")
      if (change === "선택") sessions.deselect()
      if (change === "신뢰") projects.revoke(project.projectId, project.revision)
      if (change === "프로젝트") db.exec("UPDATE projects SET revision=revision+1")
      if (change === "입력") expect(await save("다른 입력", 1)).toMatchObject({ ok: true })
    })
    expect(await select(append)).toMatchObject({ ok: false })
    expect(confirm).toHaveBeenCalledTimes(1)
    if (change !== "신뢰")
      expect(await save("다음", change === "입력" ? 2 : 1)).toMatchObject({ ok: true })
  },
)

test("R08-AC2 저장 직후 같은 버전의 다른 글을 발견하면 성공이나 미변경으로 인정하지 않는다", async () => {
  const { append, select, db, confirm } = await codeEditor()
  db.exec(`CREATE TEMP TRIGGER changed AFTER UPDATE ON recovery WHEN NEW.revision=2 AND NEW.body!='다른 글'
    BEGIN UPDATE recovery SET body='다른 글' WHERE sessionId=NEW.sessionId; END`)
  expect(await select(append)).toMatchObject({ ok: false, error: { code: "io" } })
  expect(
    await select({ action: "check", link: append.link, operation: append.operation, revision: 1 }),
  ).toMatchObject({ ok: false, error: { code: "conflict" } })
  expect(confirm).toHaveBeenCalledTimes(1)
})

async function codeDiff() {
  const editor = await codeEditor()
  const { append, invoke, cwd, file } = editor
  const {
    link,
    source: { path },
  } = append
  expect(await editor.close()).toMatchObject({ ok: true })
  const { executable, args, options } = gitCommand(cwd)
  execFileSync(executable, [...args, "init", "--template=", "-q", "-b", "main"], options)
  writeFileSync(file, "line 1\nline 2\n")
  const list = changesApi.list.response.parse(await invoke(changesApi.list.channel, { link }))
  if (!list.ok) throw new Error(list.error.code)
  if ("local" in list.data) throw new Error("Git 비교 없음")
  const item = list.data.files.find((entry) => entry.path === path)
  if (!item?.untracked) throw new Error("변경 파일 없음")
  const pick = { link, id: item.id, side: "untracked", revision: list.data.revision }
  const diff = changesApi.diff.response.parse(await invoke(changesApi.diff.channel, pick))
  if (!diff.ok) throw new Error(diff.error.code)
  const { comparisonId, blocks } = diff.data
  const source = {
    kind: "git",
    path,
    id: item.id,
    side: pick.side,
    revision: pick.revision,
    comparisonId,
    blockId: blocks[0]?.id,
    version: "after",
    page: 0,
  }
  const range = {
    start: 7,
    end: 13,
    expected: "line 2",
    startLine: 2,
    startColumn: 1,
    endLine: 2,
    endColumn: 7,
  }
  return { ...editor, pick, comparisonId, input: { ...append, source, range } }
}

test("R09-AC4 열린 비교에서 로컬 브랜치를 확인해도 선택한 원문과 승인 대상은 바뀌지 않는다", async () => {
  const { input, select, invoke, pick, confirm, request } = await codeDiff()
  const { link, revision } = pick
  const reply = changesApi.branches.response.parse(
    await invoke(changesApi.branches.channel, { link, revision }),
  )
  expect(reply).toMatchObject({
    ok: true,
    data: { detached: false, items: [{ name: "main", position: "current", unborn: true }] },
  })
  expect(confirm).not.toHaveBeenCalled()
  expect(await select(input)).toMatchObject({
    ok: true,
    data: {
      draft: { body: expect.stringContaining("sample.ts:2:1–2:7 (Worktree, +)\n```\nline 2\n```") },
    },
  })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(request).not.toHaveBeenCalled()
})

test("R08-AC2 Git 비교의 해당 쪽만 인용하고 미리보기와 인덱스를 보존한다", {
  timeout: 10000,
}, async () => {
  const { input, select, invoke, confirm, cwd, file, request, pick, comparisonId } =
    await codeDiff()
  for (const patch of [{ page: 1 }, { version: "before" }, { blockId: randomUUID() }]) {
    expect(
      await select({ ...input, source: { ...input.source, ...patch }, operation: randomUUID() }),
    ).toMatchObject({ ok: false })
  }
  expect(confirm).not.toHaveBeenCalled()
  expect(await select(input)).toMatchObject({
    ok: true,
    data: {
      draft: {
        revision: 2,
        body: "기존\r\n입력\n\nsample.ts:2:1–2:7 (Worktree, +)\n```\nline 2\n```\n검토해 주세요.",
      },
    },
  })
  expect(confirm.mock.calls[0]?.[2].fields).toContainEqual(
    expect.objectContaining({ value: "sample.ts:2:1–2:7 (Worktree, +)" }),
  )
  expect(
    await invoke(changesApi.preview.channel, {
      ...pick,
      comparisonId,
      action: "stage",
      selection: "all",
    }),
  ).toMatchObject({ ok: true, data: { result: { text: "line 1\nline 2\n" } } })
  expect(existsSync(join(cwd, ".git", "index"))).toBe(false)
  expect(readFileSync(file, "utf8")).toBe("line 1\nline 2\n")
  expect(request).not.toHaveBeenCalled()
})

test("R08-AC2 Git 승인 중 선택 바깥의 원문만 바뀌어도 추가하지 않는다", {
  timeout: 10000,
}, async () => {
  const { input, select, confirm, file, save } = await codeDiff()
  confirm.mockImplementationOnce(async () => {
    writeFileSync(file, "line 0\nline 2\n")
  })
  expect(await select(input)).toMatchObject({ ok: false, error: { code: "stale" } })
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(await save("유지", 1)).toMatchObject({ ok: true })
})

test("R11-AC5 현재 연결의 후보와 대조한 두 층만 반환하고 RPC와 새 연결은 사용하지 않는다", async () => {
  const { invoke, key, log, request, start } = await connected()
  const reply = await invoke(channel, key)
  const unset = { smol: "unset", plan: "unset", advisor: "unset" }
  const choice = { provider: "vllm", id: "alpha" }
  expect(reply).toStrictEqual({
    requestId: expect.any(String),
    ok: true,
    data: {
      global: { ...unset, default: choice, slow: "unset" },
      project: { ...unset, default: "unavailable", slow: { ...choice, thinking: "low" } },
    },
  })
  const { global } = reply.data
  for (const extra of [
    { merged: global },
    { global: { ...global, custom: "private" } },
    { global: { ...global, plan: "private/other" } },
    { global: { ...global, plan: { ...choice, name: "private" } } },
    { global: { ...global, plan: { ...choice, thinking: "high" } } },
  ])
    expect(
      recordedRolesApi.response.safeParse({ ...reply, data: { ...reply.data, ...extra } }).success,
    ).toBe(false)
  expect(log).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

test("R11-AC5 폐기된 작업 위치는 연결이 남아 있어도 만료로 거절한다", async () => {
  const { invoke, key, db, request } = await connected()
  db.prepare("UPDATE workspaces SET retiredAt=1 WHERE id=?").run(key.workspaceId)
  expect(await invoke(channel, key)).toMatchObject({ ok: false, error: { code: "stale" } })
  expect(request).not.toHaveBeenCalled()
})

test("R11-AC5 같은 연결의 후보가 비어도 따로 조회하지 않고 두 층 모두 확인 필요로 남긴다", async () => {
  const { invoke, key, request, start } = await connected([])
  const unknown = {
    default: "unknown",
    smol: "unknown",
    slow: "unknown",
    plan: "unknown",
    advisor: "unknown",
  }
  expect(await invoke(channel, key)).toMatchObject({
    ok: true,
    data: { global: unknown, project: unknown },
  })
  expect(request).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

test("R11-AC5 호출자가 경로·지문·후보를 지정하거나 다른 범위·세대를 지정하면 읽지 않는다", async () => {
  const { invoke, key, sessions, request, check, log } = await connected()
  for (const extra of [{ cwd: "private" }, { fingerprint: "private" }, { models: [model] }]) {
    expect(await invoke(channel, { ...key, ...extra })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    })
  }
  for (const name of Object.keys(key)) {
    expect(await invoke(channel, { ...key, [name]: randomUUID() })).toMatchObject({
      ok: false,
      error: { code: "stale" },
    })
  }
  sessions.deselect()
  expect(await invoke(channel, key)).toMatchObject({ ok: false, error: { code: "stale" } })
  expect(check).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  expect(JSON.stringify(log.mock.calls)).not.toContain("private")
})

test("R11-AC5 기존 연결의 신뢰를 철회하면 후보와 원문을 돌려주지 않는다", async () => {
  const { invoke, key, projects, project, request } = await connected()
  projects.revoke(key.projectId, project.revision)
  expect(await invoke(channel, key)).toMatchObject({ ok: false, error: { code: "denied" } })
  expect(request).not.toHaveBeenCalled()
})

test("R11-AC5 프로젝트 설정만 바뀌면 실패 응답과 진단에 원문 대신 충돌 코드만 남긴다", async () => {
  const { invoke, key, file, log, request } = await connected()
  writeFileSync(file, "modelRoles: {default: private/changed}")
  expect(await invoke(channel, key)).toStrictEqual({
    requestId: expect.any(String),
    ok: false,
    error: { code: "conflict", messageKey: "error.conflict", retryable: false },
  })
  expect(log.mock.calls).toEqual([["conflict", channel]])
  expect(request).not.toHaveBeenCalled()
})

test("R11-AC5 마지막 연결 검사 중 선택이 해제되면 읽은 결과를 폐기한다", async () => {
  const { invoke, key, check, sessions, verify } = await connected()
  check.mockImplementationOnce(verify).mockImplementationOnce(() => sessions.deselect())
  expect(await invoke(channel, key)).toMatchObject({ ok: false, error: { code: "stale" } })
})

test("R11-AC7 표의 위치와 신뢰가 유지되는 동안만 전역 변경을 비교한다", async () => {
  const { key, sessions, project, projects, cwd, request, start } = await connected()
  const config = join(dirname(cwd), ".omp", "agent", "config.yml")
  writeFileSync(config, "colorBlindMode: false\nsymbolPreset: nerd\n")
  const { preview } = sessions.recordedSettings(key)
  const change = { id: "colorBlindMode", value: null } as const
  expect(preview(change)).toStrictEqual({
    id: change.id,
    before: false,
    after: "unset",
    changed: true,
    project: "unset",
  })
  writeFileSync(config, "colorBlindMode: false\nsymbolPreset: ascii\n")
  expect(() => preview(change)).toThrow("conflict")
  const latest = sessions.recordedSettings(key)
  projects.revoke(key.projectId, project.revision)
  expect(() => latest.preview(change)).toThrow("denied")
  expect(request).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

test("R11-AC7 열려 있는 세션과 선택한 작업 위치의 파일만 읽고 역할·인증·파일 원문은 보내지 않는다", async () => {
  const { key, sessions, request, start, db, file } = await connected()
  const original =
    "colorBlindMode: false\nsymbolPreset: 'ascii'\nmodelRoles: {default: private/other}\n"
  writeFileSync(file, original)
  const before = readdirSync(dirname(file))
  const target = { projectId: key.projectId, workspaceId: key.workspaceId }
  const unset = {
    colorBlindMode: "unset",
    "tui.scrollbar": "unset",
    "model.loopGuard.checkAssistantContent": "unset",
    symbolPreset: "unset",
  }
  const expected = {
    global: unset,
    project: { ...unset, colorBlindMode: false, symbolPreset: "ascii" },
  }
  expect(sessions.recordedSettings(target).records).toStrictEqual(expected)
  expect(() => sessions.recordedSettings({ ...target, workspaceId: randomUUID() })).toThrow("stale")
  db.exec("UPDATE appState SET selectedSessionId=NULL")
  expect(sessions.recordedSettings(target).records).toStrictEqual(expected)
  db.exec("UPDATE appState SET selectedProjectId=NULL")
  expect(() => sessions.recordedSettings(target)).toThrow("stale")
  expect(readFileSync(file, "utf8")).toBe(original)
  expect(readdirSync(dirname(file))).toEqual(before)
  expect(request).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

test("R11-AC7 한 항목 확인도 현재 위치와 신뢰를 재검사하고 다른 경로의 기록을 반환하지 않는다", async () => {
  const { key, sessions, request, start, db, file, project, projects } = await connected()
  const original =
    "tui:\n  autoGraph: smart\n  vimMode: true\nmodelRoles: {default: private/other}\n"
  writeFileSync(file, original)
  const target = { projectId: key.projectId, workspaceId: key.workspaceId }
  const read = () => sessions.settingRecord(target, "19.6.1", "tui.autoGraph")
  expect(read()).toStrictEqual({ id: "tui.autoGraph", global: "unset", project: 1 })
  expect(() =>
    sessions.settingRecord({ ...target, workspaceId: randomUUID() }, "19.6.1", "tui.autoGraph"),
  ).toThrow("stale")
  db.exec("UPDATE appState SET selectedSessionId=NULL")
  expect(read()).toMatchObject({ project: 1 })
  await expect(
    sessions.revoke(key.projectId, async () => {
      expect(read).toThrow("stale")
      throw new DesktopError("cancelled")
    }),
  ).rejects.toThrow("cancelled")
  projects.revoke(key.projectId, project.revision)
  expect(read).toThrow("denied")
  expect(readFileSync(file, "utf8")).toBe(original)
  expect(request).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

test("R11-AC7 신뢰 철회 중과 확정 뒤에는 저장된 설정을 확인하지 않는다", async () => {
  const { key, sessions, project, projects } = await connected()
  const read = () => sessions.recordedSettings(key)
  await expect(
    sessions.revoke(key.projectId, async () => {
      expect(read).toThrow("stale")
      throw new DesktopError("cancelled")
    }),
  ).rejects.toThrow("cancelled")
  projects.revoke(key.projectId, project.revision)
  expect(read).toThrow("denied")
})

test("R11-AC7 기록 판독 중 신뢰 세대가 바뀌면 이전 결과를 보내지 않는다", async () => {
  const { key, sessions, projects, db } = await connected()
  const requireProject = projects.require.bind(projects)
  const inspect = vi.spyOn(projects, "require").mockImplementationOnce((id) => {
    const previous = requireProject(id)
    db.prepare("UPDATE projects SET revision=revision+1 WHERE id=?").run(id)
    return previous
  })
  try {
    expect(() => sessions.recordedSettings(key)).toThrow("stale")
  } finally {
    inspect.mockRestore()
  }
})

test("R11-AC7 은퇴한 위치에는 연결이 남아 있어도 설정 기록을 반환하지 않는다", async () => {
  const { key, sessions, db } = await connected()
  db.prepare("UPDATE workspaces SET retiredAt=1 WHERE id=?").run(key.workspaceId)
  expect(() => sessions.recordedSettings(key)).toThrow("notFound")
})
