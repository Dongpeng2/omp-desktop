import { createHash } from "node:crypto"
import {
  appendFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { scan } from "./scan"

const id = "01a27352-1f4b-7245-8276-3584ef03447e"
const timestamp = "2026-12-14T06:51:31.531Z"
const activation = {
  type: "custom",
  customType: "session_activation",
  id: "start",
  parentId: null,
  timestamp,
}
const assistant = {
  type: "message",
  id: "reply",
  parentId: "start",
  timestamp,
  message: {
    role: "assistant",
    provider: "vllm",
    model: "alpha",
    stopReason: "aborted",
    usage: { input: 440, output: 25, cacheRead: 10, cacheWrite: 0, totalTokens: 475 },
    content: "비공개",
  },
}

function line(row: object) {
  return `${JSON.stringify(row)}\n`
}

function slot(title: string) {
  const row = JSON.stringify({ type: "title", v: 1, title, updatedAt: timestamp, pad: "" })
  return `${row.slice(0, -2)}${" ".repeat(255 - Buffer.byteLength(row))}"}\n`
}

function fixture(rows: string, fields = {}) {
  const agent = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-scan-"))
  onTestFinished(() => rmSync(agent, { recursive: true, force: true }))
  const store = join(agent, "sessions", "-tmp-작업")
  mkdirSync(store, { recursive: true })
  const cwd = join(agent, "작업")
  mkdirSync(cwd)
  const file = join(store, `${id}.jsonl`)
  const header = line({ type: "session", version: 3, id, timestamp, cwd, ...fields })
  writeFileSync(file, slot("") + header + rows)
  const { dev, ino } = lstatSync(file, { bigint: true })
  const storeKey = JSON.stringify({
    file,
    parent: inspectRoot(store).identity,
    identity: `${dev}:${ino}`,
  })
  const saved = { storeKey, ompSessionId: id, title: "" }
  return { agent, cwd, file, header, saved }
}

function digest(raw: string) {
  return createHash("sha256").update(raw).digest("hex")
}

const current = () => {}

test("R07-AC2 모든 가지의 물리 순서와 LF 포함 원본을 증명하고 본문은 남기지 않는다", async () => {
  const start = line(activation)
  const reply = ` ${line(assistant)}`
  const exit = line({ ...activation, customType: "session_exit", id: "end", parentId: "start" })
  const { saved, cwd, agent, header } = fixture(start + reply + exit)
  const result = await scan(saved, cwd, agent, undefined, current)
  const raw = header + start + reply + exit
  expect(result.cursor).toEqual({
    offset: 256 + Buffer.byteLength(raw),
    hash: digest(`${saved.storeKey}\0${raw}`),
  })
  expect(result.entries).toEqual([
    { identity: digest("start"), rowHash: digest(start), activation: true },
    {
      identity: digest("reply"),
      rowHash: digest(reply),
      measurement: expect.objectContaining({
        rowHash: digest(reply),
        input: 440,
        output: 25,
        outcome: "aborted",
      }),
    },
    { identity: digest("end"), rowHash: digest(exit) },
  ])
  expect(JSON.stringify(result)).not.toMatch(/비공개|작업|reply|session_activation/)
})

test("R07-AC2 확인한 제목 슬롯만 제외하고 기존 LF 경계까지 같은 원본의 재조회·추가만 허용한다", async () => {
  const start = line(activation)
  const { saved, cwd, agent, file, header } = fixture(start)
  const before = await scan(saved, cwd, agent, undefined, current)
  const previous = Object.freeze(before.cursor)
  const renamed = { ...saved, title: "새 이름" }
  const body = slot(renamed.title) + header + start
  writeFileSync(file, body)
  await expect(scan(saved, cwd, agent, previous, current)).rejects.toMatchObject({
    code: "conflict",
  })
  expect(await scan(renamed, cwd, agent, previous, current)).toEqual(before)
  const reply = line(assistant)
  writeFileSync(file, body + reply)
  const next = await scan(renamed, cwd, agent, previous, current)
  expect(next.entries[0]).toEqual(before.entries[0])
  expect(next.entries[1]?.measurement?.input).toBe(440)
  expect(next.cursor.offset).toBe(previous.offset + Buffer.byteLength(reply))
  for (const cursor of [
    { ...previous, hash: "0".repeat(64) },
    { ...previous, offset: 256 },
    { ...previous, offset: previous.offset - 1 },
    { ...previous, offset: previous.offset + 1 },
    { ...previous, offset: Number.NaN },
  ]) {
    await expect(scan(renamed, cwd, agent, cursor, current)).rejects.toMatchObject({
      code: "conflict",
    })
  }
  for (const changed of [
    slot(renamed.title) + header.replace(".531Z", ".532Z") + start,
    body.replace("session_activation", "session_activatioN"),
    slot(renamed.title) + header,
    body + reply.trimEnd(),
  ]) {
    writeFileSync(file, changed)
    await expect(scan(renamed, cwd, agent, previous, current)).rejects.toMatchObject({
      code: "conflict",
    })
  }
})

test("R07-AC2 fork 헤더의 부모 세션 ID만 반환하고 불명확한 계보는 거절한다", async () => {
  const parentSession = "01a27352-1f4b-7245-8276-3584ef03447f"
  const fork = {
    parentSession,
    forkTrigger: "fork",
    forkBaseline: { own: 0.002548, subagents: 0 },
    providerPromptCacheKey: "private",
  }
  const { saved, cwd, agent } = fixture(line(activation), fork)
  const result = await scan(saved, cwd, agent, undefined, current)
  expect(result.parentSession).toBe(parentSession)
  expect(JSON.stringify(result)).not.toContain("private")
  for (const fields of [
    { parentSession },
    { forkTrigger: "fork" },
    { forkBaseline: fork.forkBaseline },
    { ...fork, parentSession: id },
    { ...fork, parentSession: `file/${parentSession}` },
    { ...fork, parentSession: "not-id" },
    { ...fork, forkTrigger: "task" },
    { ...fork, inheritedThroughEntryId: "start" },
    { parentSessionId: parentSession },
  ]) {
    const child = fixture(line(activation), fields)
    await expect(
      scan(child.saved, child.cwd, child.agent, undefined, current),
    ).rejects.toMatchObject({ code: "conflict" })
  }
})

test("R07-AC2 여러 청크를 읽다가 취소·만료되면 I/O 오류로 바꾸거나 일부 결과를 반환하지 않는다", async () => {
  const entries = Array.from({ length: 64 }, (_, i) =>
    line({ ...activation, id: String(i), data: "나".repeat(1024) }),
  )
  const { saved, cwd, agent } = fixture(entries.join(""))
  for (const reason of ["cancelled", "timeout"] as const) {
    const failure = new DesktopError(reason)
    let budget = 32
    await expect(
      scan(saved, cwd, agent, undefined, () => {
        if (--budget <= 0) throw failure
      }),
    ).rejects.toBe(failure)
  }
})

test("R07-AC2 짧은 행도 32,768개를 넘으면 부분 결과 없이 중단한다", async () => {
  const rows = Array.from({ length: 32_769 }, (_, i) =>
    line({ ...activation, id: String(i) }),
  ).join("")
  const { saved, cwd, agent } = fixture(rows)
  await expect(
    scan(saved, cwd, agent, undefined, current).then((result) => result.entries.length),
  ).rejects.toMatchObject({ code: "unsupported" })
})

test("R07-AC2 중복·잘못된 계보와 해시로 구별할 수 없는 ID, 손상·미지원 행은 승인하지 않는다", async () => {
  const { saved, cwd, agent, file, header } = fixture(line(activation))
  const before = await scan(saved, cwd, agent, undefined, current)
  const next = { ...activation, id: "next", parentId: "start" }
  for (const [suffix, code] of [
    [line(activation), "conflict"],
    [line({ ...next, parentId: "later" }), "conflict"],
    [line({ ...next, type: "session_activation" }), "unsupported"],
    [line({ ...next, type: "session_exit" }), "unsupported"],
    [line({ ...next, type: "future" }), "unsupported"],
    [line({ ...next, id: "\ud800" }), "conflict"],
    [line({ ...next, customType: null }), "conflict"],
    [line({ ...next, timestamp: "1" }), "conflict"],
    [line({ ...assistant, message: { ...assistant.message, usage: { input: -1 } } }), "invalid"],
    [Buffer.from([0xff, 0x0a]), "conflict"],
  ] as const) {
    writeFileSync(file, slot("") + header + line(activation))
    appendFileSync(file, suffix)
    await expect(scan(saved, cwd, agent, before.cursor, current)).rejects.toMatchObject({ code })
  }
})

test("R07-AC2 원본에 기록된 지원하지 않는 실행본 버전의 사용량은 확정하지 않는다", async () => {
  const { saved, cwd, agent, file } = fixture(
    line(activation) + line({ ...assistant, runtime: { version: "19.6.1" } }),
  )
  const { cursor } = await scan(saved, cwd, agent, undefined, current)
  appendFileSync(file, line({ ...assistant, id: "future", runtime: { version: "20.0.0" } }))
  await expect(scan(saved, cwd, agent, cursor, current)).rejects.toMatchObject({
    code: "unsupported",
  })
})

test("R07-AC2 같은 경로와 같은 내용이어도 소유 위치·정체·링크 수가 다르면 확정하지 않는다", async () => {
  const { saved, cwd, agent, file, header } = fixture("")
  const { cursor } = await scan(saved, cwd, agent, undefined, current)
  await expect(scan(saved, cwd, cwd, cursor, current)).rejects.toMatchObject({ code: "denied" })
  await expect(scan(saved, agent, agent, cursor, current)).rejects.toMatchObject({
    code: "conflict",
  })
  const other = join(agent, "other.jsonl")
  linkSync(file, other)
  await expect(scan(saved, cwd, agent, cursor, current)).rejects.toMatchObject({ code: "conflict" })
  rmSync(other)
  renameSync(file, other)
  writeFileSync(file, slot("") + header)
  await expect(scan(saved, cwd, agent, cursor, current)).rejects.toMatchObject({ code: "conflict" })
})

test("R07-AC2 읽는 중 바뀐 원본과 상한을 넘는 파일·행은 확정하지 않는다", async () => {
  const rows = Array.from({ length: 64 }, (_, i) => line({ ...activation, id: String(i) })).join("")
  const { saved, cwd, agent, file } = fixture(rows)
  let budget = 32
  await expect(
    scan(saved, cwd, agent, undefined, () => {
      if (--budget === 0) appendFileSync(file, line(activation))
    }),
  ).rejects.toMatchObject({ code: "conflict" })
  for (const size of [9, 65]) {
    truncateSync(file, size * 1024 * 1024)
    await expect(scan(saved, cwd, agent, undefined, current)).rejects.toMatchObject({
      code: "unsupported",
    })
  }
})
