import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import type { ResultAnchor } from "../notifications/store"
import { inspectRoot } from "../paths"
import { ToolEvidence } from "../tools/evidence"
import { type JournalBoundary, journal, readOriginal } from "./original"
import { anchor, persisted, readResult, verifyPrompt } from "./transcript"

const timestamp = "2026-12-14T06:51:31.531Z"
const prompt = { id: "p", body: "첫 질문", kind: "prompt" } as const

function fixture() {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-transcript-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const agent = join(cwd, "agent")
  const store = join(agent, "sessions", "-test")
  mkdirSync(store, { recursive: true })
  const id = randomUUID()
  const file = join(store, `${id}.jsonl`)
  const slot = JSON.stringify({ type: "title", v: 1, title: "", updatedAt: timestamp, pad: "" })
  const header = JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })
  writeFileSync(file, `${slot.slice(0, -2)}${" ".repeat(255 - slot.length)}"}\n${header}\n`)
  const stat = statSync(file, { bigint: true })
  const storeKey = JSON.stringify({
    file,
    parent: inspectRoot(store).identity,
    identity: `${stat.dev}:${stat.ino}`,
  })
  const args = [{ storeKey, ompSessionId: id, title: "" }, cwd, agent] as const
  let parentId: string | null = null
  function append(fields: object) {
    const id = randomUUID().slice(0, 8)
    appendFileSync(file, `${JSON.stringify({ id, parentId, timestamp, ...fields })}\n`)
    parentId = id
    return id
  }
  function user(body: string, extra: object = {}) {
    return append({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: body }],
        attribution: "user",
        timestamp: 123,
        ...extra,
      },
    })
  }
  return { args, file, append, user }
}

test("R07-AC4 원래 결과만 열고 나중 대화와 이름 변경·숨긴 블록을 구별한다", async () => {
  const { args, append, user, file } = fixture()
  user("지난 대화")
  const mark = await anchor(...args)
  user(prompt.body)
  append({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "이전 답변" },
        { type: "text", text: "x", hidden: true },
      ],
    },
  })
  const result = await persisted(...args, mark, [prompt])
  expect(result.proof).toBeUndefined()
  if (!result.anchor) throw Error("결과 연결 없음")
  const receipt = result.anchor
  const expected = [
    { role: "user", text: prompt.body },
    { role: "assistant", text: "이전 답변" },
  ]
  user(prompt.body)
  append({ type: "message", message: { role: "assistant", content: "최근 답변" } })
  const changed = readFileSync(file)
  const slot = JSON.parse(changed.subarray(0, 255).toString())
  slot.title = "new"
  slot.pad = slot.pad.slice(3)
  changed.write(JSON.stringify(slot), 0, "utf8")
  writeFileSync(file, changed)
  const old = { ...args[0], title: "new" }
  const read = (link: ResultAnchor) => readResult(old, args[1], args[2], link)
  expect(await read(receipt)).toEqual(expected)
  await expect(read({ ...receipt, startOffset: receipt.startOffset + 1 })).rejects.toBeInstanceOf(
    Error,
  )
  await expect(read({ ...receipt, endOffset: receipt.endOffset - 1 })).rejects.toBeInstanceOf(Error)
  writeFileSync(file, changed.toString().replace("이전 답변", "다른 답변"))
  await expect(read(receipt)).rejects.toBeInstanceOf(Error)
  writeFileSync(file, changed)
  append({ type: "message", parentId: null, message: { role: "assistant", content: "분기" } })
  await expect(read(receipt)).rejects.toBeInstanceOf(Error)
})
test("R04-AC6 빈 원본에서 전송 전 기준을 잡고 실제 저장된 사용자 입력만 확정한다", async () => {
  const { args, user } = fixture()
  const mark = await anchor(...args)
  expect(mark).not.toContain(args[1])
  expect((await persisted(...args, mark, [prompt])).ids).toEqual([])
  user(prompt.body)
  expect((await persisted(...args, mark, [prompt])).ids).toEqual(["p"])
  const after = await anchor(...args)
  expect(after).not.toContain(prompt.body)
  expect((await persisted(...args, after, [prompt])).ids).toEqual([])
})

test("R04-AC4 프리셋 메타와 사용자 입력의 저장 증거를 섞지 않는다", async () => {
  const { args, user, append } = fixture()
  append({ type: "model_preset", preset: "default" })
  const before = await anchor(...args)
  append({ type: "model_preset", preset: "secondary" })
  expect((await persisted(...args, before, [prompt])).ids).toEqual([])
  user(prompt.body)
  expect((await persisted(...args, before, [prompt])).ids).toEqual([prompt.id])
})

test("R04-AC7 중복 본문도 소비 순서·steer 표식·횟수와 요청 ID가 일대일일 때만 확정한다", async () => {
  const { args, user, append } = fixture()
  user(prompt.body)
  const mark = await anchor(...args)
  const steer = { id: "s", body: "같은 질문", kind: "steer" } as const
  const follow = { id: "f", body: steer.body, kind: "followUp" } as const
  user(prompt.body)
  append({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "대답" }] },
  })
  append({ type: "custom", customType: "test", data: {} })
  append({ type: "service_tier_change", serviceTier: "default" })
  append({ type: "title_change", title: "이름 변경", source: "user" })
  user(steer.body, { steering: true, timestamp: 125 })
  user(follow.body, { timestamp: 124 })
  expect((await persisted(...args, mark, [prompt, steer, follow])).ids).toEqual(["p", "s", "f"])
  expect((await persisted(...args, mark, [prompt, follow, steer])).ids).toEqual([])
  expect((await persisted(...args, mark, [prompt, steer, { ...follow, id: "s" }])).ids).toEqual([])
  expect((await persisted(...args, mark, [prompt, steer])).ids).toEqual([])
  expect(
    (await persisted(...args, mark, [prompt, steer, { ...follow, body: "다른 질문" }])).ids,
  ).toEqual([])
  user(follow.body)
  expect((await persisted(...args, mark, [prompt, steer, follow])).ids).toEqual([])
})

test("R04-AC6 숨은 행과 합성 사용자·비공개 블록은 같은 문장이어도 저장 증거가 아니다", async () => {
  const { args, user, append } = fixture()
  const mark = await anchor(...args)
  for (const flags of [
    { hidden: true },
    { display: false },
    { synthetic: true },
    { private: true },
    { attribution: "agent" },
  ]) {
    user(prompt.body, flags)
    expect((await persisted(...args, mark, [prompt])).ids).toEqual([])
  }
  user(prompt.body, { content: [{ type: "text", text: prompt.body, hidden: true }] })
  append({
    type: "message",
    synthetic: true,
    message: { role: "user", content: prompt.body, attribution: "user" },
  })
  user(prompt.body)
  expect((await persisted(...args, mark, [prompt])).ids).toEqual(["p"])
})

test("R04-AC6 재전송될 과거 이력의 숨은 이미지·파일·외부 참조도 첫 입력과 큐에서 차단한다", async () => {
  for (const message of [
    { role: "user", hidden: true, content: [{ type: "image", data: "test" }] },
    { role: "assistant", content: [{ type: "file", url: "file:example" }] },
    { role: "fileMention", content: "test" },
    { role: "user", content: "질문", attachments: [{ path: "example" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "질문" },
        { type: "image_url", url: "test" },
      ],
    },
    { role: "toolResult", content: [{ type: "image", data: "test" }] },
  ]) {
    const { args, append } = fixture()
    append({ type: "message", message })
    await expect(anchor(...args)).rejects.toMatchObject({ code: "unsupported" })
  }
})

test("R14-AC4 같은 본문을 추가해도 이전 분기나 중복된 원본 엔트리라면 확정하지 않는다", async () => {
  for (const corrupt of ["branch", "duplicate", "header", "custom_message"]) {
    const { args, user, append } = fixture()
    const first = user("이전 질문")
    append({ type: "message", message: { role: "assistant", content: "이전 답변" } })
    const mark = await anchor(...args)
    user(prompt.body)
    if (corrupt === "branch") append({ type: "custom", parentId: first })
    if (corrupt === "duplicate") append({ type: "custom", id: first })
    if (corrupt === "header") append({ type: "session", version: 3 })
    if (corrupt === "custom_message")
      append({ type: "custom_message", content: [{ type: "image", data: "test" }] })
    await expect(persisted(...args, mark, [prompt])).rejects.toMatchObject({
      code: expect.stringMatching(/^(conflict|unsupported)$/),
    })
    await expect(anchor(...args)).rejects.toMatchObject({
      code: expect.stringMatching(/^(conflict|unsupported)$/),
    })
  }
})

test("R05-AC4 실행 중 대조된 도구 이력만 제목 변경과 도구 해제 후에도 다음 전송에 쓴다", async () => {
  const { args, user, file, append } = fixture()
  const mark = await anchor(...args)
  const live = new ToolEvidence("plan")
  const html = "<form></form>"
  const tool = {
    id: "test",
    name: "ask",
    arguments: { html },
    partialArgs: JSON.stringify({ html }),
    type: "toolCall",
  }
  const identity = { toolCallId: tool.id, toolName: tool.name }
  const result = {
    content: [{ type: "text", text: "result" }],
    details: { answers: [{ name: "key", question: "question", answer: "one" }] },
  }
  const call = { role: "assistant", content: [tool] }
  const reply = { role: "toolResult", ...identity, ...result, isError: false }
  user(prompt.body)
  live.event({ type: "message_end", message: { role: "user", content: prompt.body } })
  live.event({ type: "message_end", message: call })
  live.event({ type: "tool_execution_start", ...identity, args: tool.arguments })
  live.event({ type: "tool_execution_end", ...identity, result, isError: false })
  live.event({ type: "message_end", message: reply })
  append({ type: "custom", customType: "tool_approval_resolved" })
  append({ type: "message", message: call })
  append({ type: "message", message: reply })
  await expect(anchor(...args)).rejects.toMatchObject({ code: "unsupported" })
  const { ids, proof, anchor: receipt } = await persisted(...args, mark, [prompt], live)
  expect(ids).toEqual([prompt.id])
  if (!proof || !receipt) throw Error("증명 누락")
  expect(await readResult(...args, receipt)).toEqual([{ role: "user", text: prompt.body }])
  const next = await anchor(...args, proof)
  const old = readFileSync(file, "utf8")
  for (const bad of [
    old.replace('"one"', '"two"'),
    old.replace('"result"', '"edited"'),
    old.replace('partialArgs":"{', 'partialArgs":" {'),
    old.replace('"toolName":"ask"', '"toolName":"bad"'),
    old.replace('"type":"text","text":"result"', '"type":"image","text":"result"'),
  ]) {
    writeFileSync(file, bad)
    expect(await persisted(...args, mark, [prompt], live)).toEqual({ ids: [] })
    await expect(anchor(...args, proof)).rejects.toBeInstanceOf(Error)
  }
  writeFileSync(file, old)
  user(prompt.body)
  expect(await persisted(...args, next, [prompt])).toEqual({
    ids: [prompt.id],
    proof: undefined,
    anchor: {
      startOffset: proof.offset,
      endOffset: statSync(file).size,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  })
  append({ type: "message", message: call })
  await expect(anchor(...args, proof)).rejects.toMatchObject({ code: "unsupported" })
})

test("R05-AC5 승인한 할 일 한 건만 허용하고 결과에서도 같은 행과 이어진 사용자 입력을 확인한다", async () => {
  const { args, user, append, file } = fixture()
  const start = await anchor(...args)
  user(prompt.body)
  const live = new ToolEvidence("plan")
  live.event({ type: "message_end", message: { role: "user", content: prompt.body } })
  const { proof } = await persisted(...args, start, [prompt], live)
  if (!proof) throw Error("missing proof")
  const mark = await anchor(...args, proof)
  const phases = [{ name: "안내서", tasks: [{ content: "제목", status: "pending" as const }] }]
  const row = {
    type: "custom",
    customType: "user_todo_edit",
    data: { phases },
    runtime: { version: "19.6.0" },
  }
  const verify = () => verifyPrompt(...args, proof, mark, phases)
  await expect(verify()).rejects.toMatchObject({ code: "conflict" })
  append(row)
  const added = readFileSync(file, "utf8")
  const checked = await verify()
  if (!checked) throw Error("인증 누락")
  await expect(verifyPrompt(...args, proof, mark)).rejects.toMatchObject({ code: "conflict" })
  await expect(
    verifyPrompt(...args, { ...proof, hash: "0".repeat(64) }, mark, phases),
  ).rejects.toMatchObject({ code: "conflict" })
  for (const bad of [
    added.replace("제목", "본문"),
    added.replace("첫 질문", "둘 질문"),
    added.replace("user_todo_edit", "user_todo_clear"),
    added.replace('"phases":', '"extra":1,"phases":'),
    added.replace('"customType":', '"hidden":true,"customType":'),
    added.replace('"runtime":', '"runtime2":'),
    added.replace("19.6.0", "19.9.0"),
    added.replace(/"parentId":"[^"]+"/, '"parentId":null'),
  ]) {
    writeFileSync(file, bad)
    await expect(verify()).rejects.toMatchObject({ code: "conflict" })
  }
  writeFileSync(file, added.replace("19.6.0", "19.6.1"))
  expect(await verify()).toMatchObject({ runtime: { version: "19.6.1" } })
  writeFileSync(file, added)
  user(prompt.body)
  const completed = readFileSync(file, "utf8")
  const final = () => persisted(...args, mark, [prompt], live, checked)
  expect((await final()).ids).toEqual([prompt.id])
  await expect(verify()).rejects.toMatchObject({ code: "conflict" })
  for (const invalid of [
    completed.replace("제목", "본문"),
    completed.replace("19.6.0", "19.6.1"),
    completed.replace("user_todo_edit", "other"),
  ]) {
    writeFileSync(file, invalid)
    expect(await final()).toEqual({ ids: [] })
  }
  const fresh = fixture()
  const initial = await anchor(...fresh.args)
  fresh.user(prompt.body)
  fresh.append(row)
  expect(await persisted(...fresh.args, initial, [prompt], live, checked)).toEqual({ ids: [] })
  const altered = fixture()
  const old = await anchor(...altered.args)
  altered.append(row)
  const first = await verifyPrompt(...altered.args, undefined, old, phases)
  altered.append(row)
  await expect(verifyPrompt(...altered.args, undefined, old, phases)).rejects.toMatchObject({
    code: "conflict",
  })
  altered.user(prompt.body)
  expect(await persisted(...altered.args, old, [prompt], live, first)).toEqual({ ids: [] })
  const missing = fixture()
  const zero = await anchor(...missing.args)
  missing.user(prompt.body)
  await expect(verifyPrompt(...missing.args, undefined, zero, phases)).rejects.toMatchObject({
    code: "conflict",
  })
})

test("R14-AC4 송신 직전 위치까지 같은 길이로 바꾼 과거 줄이나 다른 소유 원본을 채택하지 않는다", async () => {
  const { args, file, user } = fixture()
  user("이전 질문")
  user("더 최근 질문")
  const mark = await anchor(...args)
  user(prompt.body)
  const other = fixture()
  other.user("이전 질문")
  other.user("더 최근 질문")
  other.user(prompt.body)
  expect((await persisted(...other.args, mark, [prompt])).ids).toEqual([])
  const prior = readFileSync(file, "utf8")
  writeFileSync(file, prior.replace("이전 질문", "수정 질문"))
  expect((await persisted(...args, mark, [prompt])).ids).toEqual([])
  writeFileSync(file, prior)
  await expect(anchor(args[0], args[1], other.args[2])).rejects.toMatchObject({ code: "denied" })
  renameSync(file, `${file}.old`)
  copyFileSync(`${file}.old`, file)
  await expect(persisted(...args, mark, [prompt])).rejects.toMatchObject({ code: "conflict" })
})

test("R14-AC4 긴 한글이 버퍼를 가로질러도 바이트 기준으로 확인하고 잘린 끝과 손상된 UTF-8은 거부한다", async () => {
  const { args, file, user } = fixture()
  const long = { ...prompt, body: "가나다".repeat(30000) }
  user(long.body)
  const mark = await anchor(...args)
  user(long.body)
  expect((await persisted(...args, mark, [long])).ids).toEqual(["p"])
  truncateSync(file, statSync(file).size - 1)
  await expect(persisted(...args, mark, [long])).rejects.toMatchObject({ code: "conflict" })
  await expect(anchor(...args)).rejects.toMatchObject({ code: "conflict" })
  appendFileSync(file, Buffer.from([10, 0xff, 10]))
  await expect(anchor(...args)).rejects.toMatchObject({ code: "conflict" })
})

test("R14-AC4 화면에 보이는 텍스트만 같고 숨은 본문이 섞인 요청은 확정하지 않는다", async () => {
  const { args, user } = fixture()
  const mark = await anchor(...args)
  user(prompt.body, {
    content: [
      { type: "text", text: "다른 본문", private: true },
      { type: "text", text: prompt.body },
    ],
  })
  expect((await persisted(...args, mark, [prompt])).ids).toEqual([])
})

test("R05-AC4 확인된 제목 슬롯은 바뀌어도 같은 파일의 세션 정보와 원문 경계는 바꿀 수 없다", async () => {
  const { args, file, user } = fixture()
  const scan = async (expected: JournalBoundary | null) => {
    const [src, dir, agent] = args
    let proof: JournalBoundary | undefined
    await readOriginal(src, dir, agent, async (handle, size) => {
      proof = (await journal(handle, size, src.storeKey, undefined, undefined, expected)).proof
    })
    if (!proof) throw new Error("missing verified boundary")
    return proof
  }
  user("질문")
  const proof = await scan(null)
  const before = readFileSync(file, "utf8")
  const updated = before.replace('"title":""', '"title":"A"').replace('  "}\n', ' "}\n')
  writeFileSync(file, updated)
  Object.assign(args[0], { title: "A" })
  expect(await scan(proof)).toEqual(proof)
  user("다음")
  const extended = await scan(proof)
  expect(extended.offset).toBe(statSync(file).size)
  expect(extended.hash).not.toBe(proof.hash)
  for (const offset of [1, 256, proof.offset - 1, extended.offset + 1])
    await expect(scan({ ...proof, offset })).rejects.toMatchObject({ code: "conflict" })
  for (const bad of [
    updated.replace("질문", "대답"),
    updated.replace('"version":3', '"version":4'),
  ]) {
    writeFileSync(file, bad)
    await expect(scan(proof)).rejects.toMatchObject({ code: "conflict" })
  }
})
test("R14-AC4 상한을 넘는 원본과 손상된 전송 기준은 확인 불가로 남긴다", async () => {
  const { args, file } = fixture()
  await expect(persisted(...args, "{}", [prompt])).rejects.toMatchObject({ code: "conflict" })
  truncateSync(file, 64 * 1024 * 1024 + 1)
  await expect(anchor(...args)).rejects.toMatchObject({ code: "unsupported" })
})
