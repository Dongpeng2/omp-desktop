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
import { inspectRoot } from "../paths"
import { anchor, persisted } from "./transcript"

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

test("R04-AC6 빈 원본에서 전송 전 기준을 잡고 실제 저장된 사용자 입력만 확정한다", async () => {
  const { args, user } = fixture()
  const mark = await anchor(...args)
  expect(mark).not.toContain(args[1])
  expect(await persisted(...args, mark, [prompt])).toEqual([])
  user(prompt.body)
  expect(await persisted(...args, mark, [prompt])).toEqual(["p"])
  const after = await anchor(...args)
  expect(after).not.toContain(prompt.body)
  expect(await persisted(...args, after, [prompt])).toEqual([])
})

test("R04-AC4 프리셋 메타와 사용자 입력의 저장 증거를 섞지 않는다", async () => {
  const { args, user, append } = fixture()
  append({ type: "model_preset", preset: "default" })
  const before = await anchor(...args)
  append({ type: "model_preset", preset: "secondary" })
  expect(await persisted(...args, before, [prompt])).toEqual([])
  user(prompt.body)
  expect(await persisted(...args, before, [prompt])).toEqual([prompt.id])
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
  expect(await persisted(...args, mark, [prompt, steer, follow])).toEqual(["p", "s", "f"])
  expect(await persisted(...args, mark, [prompt, follow, steer])).toEqual([])
  expect(await persisted(...args, mark, [prompt, steer, { ...follow, id: "s" }])).toEqual([])
  expect(await persisted(...args, mark, [prompt, steer])).toEqual([])
  expect(await persisted(...args, mark, [prompt, steer, { ...follow, body: "다른 질문" }])).toEqual(
    [],
  )
  user(follow.body)
  expect(await persisted(...args, mark, [prompt, steer, follow])).toEqual([])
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
    expect(await persisted(...args, mark, [prompt])).toEqual([])
  }
  user(prompt.body, { content: [{ type: "text", text: prompt.body, hidden: true }] })
  append({
    type: "message",
    synthetic: true,
    message: { role: "user", content: prompt.body, attribution: "user" },
  })
  user(prompt.body)
  expect(await persisted(...args, mark, [prompt])).toEqual(["p"])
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
  expect(await persisted(...other.args, mark, [prompt])).toEqual([])
  const prior = readFileSync(file, "utf8")
  writeFileSync(file, prior.replace("이전 질문", "수정 질문"))
  expect(await persisted(...args, mark, [prompt])).toEqual([])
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
  expect(await persisted(...args, mark, [long])).toEqual(["p"])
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
  expect(await persisted(...args, mark, [prompt])).toEqual([])
})

test("R14-AC4 상한을 넘는 원본과 손상된 전송 기준은 확인 불가로 남긴다", async () => {
  const { args, file } = fixture()
  await expect(persisted(...args, "{}", [prompt])).rejects.toMatchObject({ code: "conflict" })
  truncateSync(file, 64 * 1024 * 1024 + 1)
  await expect(anchor(...args)).rejects.toMatchObject({ code: "unsupported" })
})
