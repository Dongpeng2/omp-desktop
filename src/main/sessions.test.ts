import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from "electron"
import { expect, onTestFinished, test, vi } from "vitest"
import { recordedRolesApi } from "../shared/catalog"
import { changesApi } from "../shared/changes"
import { chatApi } from "../shared/chat"
import { filesApi } from "../shared/files"
import { sessionApi } from "../shared/session"
import { openDatabase } from "./database"
import * as dialogs from "./dialogs"
import { gitCommand } from "./git/command"
import { bindWindow, DesktopError } from "./ipc"
import { readProfile } from "./omp/profile"
import type { Rpc } from "./omp/rpc"
import { Projects } from "./projects"
import { Requests } from "./requests"
import { Runtime } from "./runtime"
import { Sessions } from "./sessions"
import { OmpUpdates } from "./updates/omp"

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

async function connected(models = [model]) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-roles-"))
  const data = join(home, "data")
  mkdirSync(data)
  const db = openDatabase(data)
  const env = process.env
  onTestFinished(() => {
    process.env = env
    vi.mocked(ipcMain.handle).mockClear()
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
  const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: () => false })
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: sender,
  }) as unknown as BrowserWindow
  const runtime = new Runtime(win, db, data, () => true, new OmpUpdates(vi.fn()))
  const sessions = new Sessions(win, db, projects, runtime, () => true, data)
  const log = vi.fn()
  sessions.bind(bindWindow(win, mainFrame.url, log))
  const invoke = (name: string, input: unknown) => {
    const handle = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === name)?.[1]
    if (!handle) throw new Error(`Missing handler: ${name}`)
    const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent
    return handle(event, { requestId: randomUUID(), input })
  }

  // 새 연결과 대화 선택기 준비까지 합성 응답을 재생한다. 이후 조회는 RPC를 쓰면 안 된다.
  let sessionId = ""
  const request = vi.fn(async (command: string) => {
    if (command === "new_session") {
      sessionId = randomUUID()
      const slot = JSON.stringify({ type: "title", v: 1, title: "", updatedAt: "", pad: "" })
      const header = JSON.stringify({ type: "session", version: 3, id: sessionId, cwd })
      writeFileSync(join(store, `${sessionId}.jsonl`), `${slot.padEnd(255)}\n${header}\n`)
      return { cancelled: false }
    }
    if (command === "get_state")
      return {
        sessionId,
        sessionFile: join(store, `${sessionId}.jsonl`),
        messageCount: 0,
        model: { ...model, api: "openai-completions" },
        thinkingLevels: ["low"],
        dumpTools: [],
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
    if (command === "get_messages_page") return { messages: [], totalMessages: 0 }
    if (command === "set_interrupt_mode") return
    if (command === "get_available_models") return { models }
    if (command === "get_available_thinking_levels") return { levels: ["low"] }
    throw new Error(command)
  })
  const { agent, fingerprint } = readProfile(cwd)
  function verify() {
    if (readProfile(cwd).fingerprint !== fingerprint) throw new DesktopError("conflict")
  }
  const check = vi.fn(verify)
  const start = vi.spyOn(runtime, "startSession").mockImplementation(async (_path, _, seed) => {
    sessionId = seed
    return {
      agent,
      fingerprint,
      rpc: { request, close: vi.fn() } as unknown as Rpc,
      chat: { check, paths: [] },
    }
  })
  const opened = sessionApi.create.response.parse(
    await invoke(sessionApi.create.channel, { projectId, workspaceId }),
  )
  if (!opened.ok) throw new Error(opened.error.code)
  const key = {
    projectId,
    workspaceId,
    sessionId: opened.data.session.sessionId,
    generation: opened.data.generation,
  }
  const view = chatApi.view.response.parse(await invoke(chatApi.view.channel, key))
  if (!view.ok || !view.data.options) throw new Error("missing choices")
  request.mockClear()
  start.mockClear()
  check.mockClear()
  return {
    invoke,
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
  expect(sessions.recordedSettings(target)).toStrictEqual(expected)
  expect(() => sessions.recordedSettings({ ...target, workspaceId: randomUUID() })).toThrow("stale")
  db.exec("UPDATE appState SET selectedSessionId=NULL")
  expect(sessions.recordedSettings(target)).toStrictEqual(expected)
  db.exec("UPDATE appState SET selectedProjectId=NULL")
  expect(() => sessions.recordedSettings(target)).toThrow("stale")
  expect(readFileSync(file, "utf8")).toBe(original)
  expect(readdirSync(dirname(file))).toEqual(before)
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
