import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { SessionSource } from "./original"

const id = "01a27352-1f4b-7245-8276-3584ef03447e"
const free = { held: [], unknown: [] }

const timestamp = "2026-12-14T06:51:31.531Z"
const model = { provider: "vllm", id: "alpha", name: "Alpha" }

function journal(header: object, title = "") {
  const row = JSON.stringify({
    type: "title",
    v: 1,
    title,
    source: "user",
    updatedAt: timestamp,
    pad: "",
  })
  return `${row.slice(0, -2)}${" ".repeat(255 - Buffer.byteLength(row))}"}\n${JSON.stringify(header)}\n`
}

// 격리한 19.6.0의 응답을 재생한다. 식별자·헤더 대조는 실제 임시 파일을 사용한다.
function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-session-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, "작업 Work")
  const agent = join(root, "agent")
  const store = join(agent, "sessions", "-tmp-작업 Work")
  mkdirSync(cwd)
  mkdirSync(store, { recursive: true })
  const file = join(store, `2026-12-14T06-51-31-531Z_${id}.jsonl`)
  const header = { type: "session", version: 3, id, timestamp, cwd }
  const seed = randomUUID()
  const initial = {
    sessionId: seed as string,
    sessionFile: join(store, `${seed}.jsonl`),
    messageCount: 0,
    isSettled: true,
    dumpTools: [],
  }
  const current = {
    ...initial,
    sessionId: id,
    sessionFile: file,
    sessionName: undefined as string | undefined,
    thinkingLevel: "off",
    model: { ...model, headers: { Authorization: "private" } },
    systemPrompt: "private",
  }
  const trace = {
    newSession() {
      writeFileSync(file, journal(header))
    },
    lease: free as unknown,
    switchSession() {
      return { cancelled: false }
    },
    rename(name: string) {
      current.sessionName = name
      writeFileSync(file, journal(header, name))
    },
  }
  const changes: string[] = []
  function start() {
    let first = true
    return new SessionSource(
      {
        async request(type, fields) {
          if (type === "get_state") {
            if (!first) return current
            first = false
            return initial
          }
          if (type === "get_session_lease") {
            expect(fields).toEqual({ sessionIds: [id] })
            return trace.lease
          }
          changes.push(type)
          if (type === "switch_session") {
            expect(fields).toEqual({ sessionPath: file })
            return trace.switchSession()
          }
          if (type === "set_session_name" && typeof fields?.name === "string") {
            trace.rename(fields.name)
            return
          }
          if (type !== "new_session") throw Error(type)
          trace.newSession()
          return { cancelled: false }
        },
      },
      cwd,
      seed,
      agent,
    )
  }
  return { initial, current, trace, start, changes, file, header, root, store }
}

test("R03-AC7 임시 ID가 아니라 실제로 저장된 새 v7 ID와 허용한 모델 필드만 채택한다", async () => {
  const { start } = fixture()
  expect(await start().open()).toEqual({
    ompSessionId: id,
    storeKey: expect.any(String),
    title: "",
    model,
    thinking: "off",
  })
})

test("R03-AC7 자동 재개·이미 저장된 임시 ID에서 새 세션을 만들지 않는다", async () => {
  const { initial, start, changes } = fixture()
  const first = { ...initial }
  for (const patch of [{ sessionId: id }, { messageCount: 1 }]) {
    Object.assign(initial, first, patch)
    await expect(start().open()).rejects.toMatchObject({ code: "conflict" })
  }
  Object.assign(initial, first)
  writeFileSync(initial.sessionFile, "")
  await expect(start().open()).rejects.toMatchObject({ code: "conflict" })
  expect(changes).toEqual([])
})

test("R03-AC7 OMP가 프로필 밖 유사 경로를 보고해도 생성·전환을 요청하지 않는다", async () => {
  const { initial, root, changes, start } = fixture()
  const outside = join(root, "agent-other", "sessions", "-tmp-작업 Work")
  mkdirSync(outside, { recursive: true })
  initial.sessionFile = join(outside, basename(initial.sessionFile))
  await expect(start().open()).rejects.toMatchObject({ code: "denied" })
  expect(changes).toEqual([])
})

test("R03-AC7 새 원본을 저장하지 않았거나 저장소·헤더·제목이 다르면 채택하지 않는다", async () => {
  const { current, trace, start, file, root, header } = fixture()
  trace.newSession = () => {}
  await expect(start().open()).rejects.toMatchObject({ code: "notFound", message: "notFound" })
  writeFileSync(file, journal(header))
  const wrong = join(root, "other.jsonl")
  writeFileSync(wrong, journal(header))
  current.sessionFile = wrong
  await expect(start().open()).rejects.toMatchObject({ code: "conflict" })
  current.sessionFile = file
  for (const body of [
    "",
    journal({ ...header, id: randomUUID() }),
    journal({ ...header, cwd: root }),
    journal({ ...header, additionalDirectories: [root] }),
    journal(header, "다른 제목"),
  ]) {
    writeFileSync(file, body)
    await expect(start().open()).rejects.toMatchObject({ code: "conflict" })
  }
})

test("R03-AC7 외부에서 바뀐 실제 슬롯과 모델을 복원하고 이전 헤더 제목은 무시한다", async () => {
  const { start, file, current, header } = fixture()
  const saved = await start().open()
  current.messageCount = 2
  current.sessionName = "원본 새 이름"
  current.model.name = "Beta"
  writeFileSync(
    file,
    journal({ ...header, title: "이전 이름", metadata: "나".repeat(7000) }, current.sessionName),
  )
  const active = start()
  const reopened = await active.open(saved)
  expect(reopened).toEqual({
    ...saved,
    title: current.sessionName,
    model: { ...model, name: "Beta" },
  })
  current.sessionId = randomUUID()
  await expect(active.verify(reopened)).rejects.toMatchObject({ code: "conflict" })
})

test("R03·14 다시 쓰기가 필요한 세션은 전환 전에 막고 원본을 바꾸지 않는다", async () => {
  const base = { id: "first", parentId: null, timestamp, type: "message" }
  const message = { role: "assistant", content: [] }
  const ok = JSON.stringify({ ...base, message })
  for (const data of [
    ok,
    ok + '\n{"type":',
    JSON.stringify({ ...base, id: undefined, message }) + "\n",
    ok + "\n" + ok + "\n",
    JSON.stringify({ ...base, parentId: "unknown", message }) + "\n",
    JSON.stringify({ ...base, type: "future_entry" }) + "\n",
    JSON.stringify({
      ...base,
      message: {
        ...message,
        provider: "github-copilot",
        providerPayload: { type: "openaiResponsesHistory" },
      },
    }) + "\n",
  ]) {
    const { start, changes, file } = fixture()
    const saved = await start().open()
    appendFileSync(file, data)
    const before = readFileSync(file)
    await expect(start().open(saved)).rejects.toMatchObject({
      code: expect.stringMatching(/^(conflict|unsupported)$/),
    })
    expect(changes).toEqual(["new_session"])
    expect(readFileSync(file)).toEqual(before)
  }
})

test("R03·14 전환 도중 기존 본문이 교체되거나 활성화 외 기록이 붙으면 채택하지 않는다", async () => {
  for (const mode of ["바이트 변경", "부모 불일치", "대화 추가", "정상 재개"]) {
    const { start, file, trace } = fixture()
    const saved = await start().open()
    const first = { type: "model_preset", id: "one", parentId: null, timestamp, preset: "first" }
    appendFileSync(file, JSON.stringify(first) + "\n")
    trace.switchSession = () => {
      if (mode === "바이트 변경")
        writeFileSync(file, readFileSync(file, "utf8").replace('"first"', '"other"'))
      const addition =
        mode === "대화 추가"
          ? { type: "message", message: { role: "user", content: "new" } }
          : { type: "custom", customType: "session_activation" }
      appendFileSync(
        file,
        JSON.stringify({
          id: "two",
          parentId: mode === "부모 불일치" ? null : "one",
          timestamp,
          ...addition,
        }) + "\n",
      )
      return { cancelled: false }
    }
    const opened = start().open(saved)
    if (mode === "정상 재개") expect((await opened).storeKey).toBe(saved.storeKey)
    else await expect(opened).rejects.toMatchObject({ code: "conflict" })
  }
})

test("R03-AC7 점유·누락·교체·하드링크 원본은 OMP에 전환을 요청하지 않는다", async () => {
  const { start, trace, file, header, root, changes } = fixture()
  const saved = await start().open()
  trace.lease = { held: [id], unknown: [] }
  await expect(start().open(saved)).rejects.toMatchObject({ code: "busy" })
  trace.lease = free
  const old = join(root, "old.jsonl")
  renameSync(file, old)
  await expect(start().open(saved)).rejects.toMatchObject({ code: "notFound" })
  writeFileSync(file, journal(header))
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  rmSync(file)
  linkSync(old, file)
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  rmSync(old)
  writeFileSync(file, journal({ ...header, cwd: root }))
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  expect(changes).toEqual(["new_session"])
})

test("R03-AC7 부모만 교체하거나 경로를 정션으로 우회해도 세션을 열지 않는다", async () => {
  const { start, store, file, root, changes } = fixture()
  const saved = await start().open()
  const moved = join(root, "moved")
  renameSync(file, join(root, "hold"))
  renameSync(store, moved)
  mkdirSync(store)
  renameSync(join(root, "hold"), file)
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  renameSync(file, join(moved, basename(file)))
  rmSync(store, { recursive: true })
  symlinkSync(moved, store, "junction")
  await expect(start().open(saved)).rejects.toMatchObject({ code: "denied" })
  expect(changes).toEqual(["new_session"])
})

test("R03-AC7 전환이 취소되거나 다른 ID·파일로 이어지면 기존 세션으로 채택하지 않는다", async () => {
  const { start, current, store, trace, file, header } = fixture()
  const saved = await start().open()
  trace.switchSession = () => ({ cancelled: true })
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  trace.switchSession = () => ({ cancelled: false })
  current.sessionId = randomUUID()
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  current.sessionId = id
  current.sessionFile = join(store, `continuation_${id}.jsonl`)
  writeFileSync(current.sessionFile, journal(header))
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
  current.sessionFile = file
  trace.switchSession = () => {
    renameSync(file, `${file}.old`)
    writeFileSync(file, journal(header))
    return { cancelled: false }
  }
  await expect(start().open(saved)).rejects.toMatchObject({ code: "conflict" })
})

test("R03-AC5 한글·JSON 이스케이프 포함 제목 슬롯을 넘기면 변경 요청 전에 거부한다", async () => {
  const { start, changes } = fixture()
  const source = start()
  const saved = await source.open()
  for (const title of [" \t ", "가".repeat(53), "\\".repeat(80), '"'.repeat(80)]) {
    await expect(source.rename(saved, title)).rejects.toMatchObject({ code: "invalid" })
  }
  expect(changes).toEqual(["new_session"])
  const korean = "가".repeat(52)
  const title = await source.rename(saved, ` \t${korean} \t A   `)
  expect(title).toBe(`${korean} A`)
  const restored = await start().open(saved)
  expect(restored.title).toBe(title)
})

test("R03-AC5 대상 변경은 전송 전에 차단하고 메모리에만 남거나 다른 이름으로 저장되면 실패한다", async () => {
  const { start, changes, current, trace, file, header } = fixture()
  const source = start()
  const saved = await source.open()
  current.sessionId = randomUUID()
  await expect(source.rename(saved, "변경")).rejects.toMatchObject({ code: "conflict" })
  expect(changes).toEqual(["new_session"])
  current.sessionId = id
  trace.rename = (name) => {
    current.sessionName = name
  }
  await expect(source.rename(saved, "변경")).rejects.toMatchObject({ code: "conflict" })
  current.sessionName = undefined
  trace.rename = () => {
    current.sessionName = "다른 이름"
    writeFileSync(file, journal(header, "다른 이름"))
  }
  await expect(source.rename(saved, "변경")).rejects.toMatchObject({ code: "conflict" })
  expect(saved.title).toBe("")
})

test("R03-AC9 원본이 없어도 저장된 ID의 점유만 조회하고 오인·미확인은 거부한다", async () => {
  let lease: unknown = free
  const observer = new SessionSource(
    {
      async request(type, fields) {
        expect({ type, fields }).toEqual({
          type: "get_session_lease",
          fields: { sessionIds: [id] },
        })
        return lease
      },
    },
    "",
    "",
  )
  const saved = { ompSessionId: id, storeKey: "unavailable", title: "" }
  await expect(observer.ensureFree(saved)).resolves.toBeUndefined()
  lease = { held: [id], unknown: [] }
  await expect(observer.ensureFree(saved)).rejects.toMatchObject({ code: "busy" })
  for (lease of [
    { held: [], unknown: [id] },
    { held: [randomUUID()], unknown: [] },
    { held: [] },
    { held: "", unknown: [] },
    null,
  ]) {
    await expect(observer.ensureFree(saved)).rejects.toBeInstanceOf(Error)
  }
  lease = free
  await expect(observer.ensureFree({ ...saved, ompSessionId: "invalid" })).rejects.toMatchObject({
    code: "invalid",
  })
})
