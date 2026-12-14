import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { history } from "./history"
import { Rpc } from "./rpc"

// 실제 Rpc와 JSONL로 통신하며 각 요청에 해당하는 19.6.0 응답만 내보낸다.
async function connect(...pages: { cursor?: string; data?: unknown; code?: string }[]) {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-history-"))
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const pages = JSON.parse(process.argv[1])
    const send = frame => process.stdout.write(JSON.stringify(frame) + "\\n")
    send({type:"ready",protocolVersion:1,supportedProtocolVersions:[1],maxFrameBytes:1048576})
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id,type:command,cursor,limit} = JSON.parse(line)
      const page = pages.shift()
      if (!page || command !== "get_messages_page" || cursor !== page.cursor || !(limit >= 1 && limit <= 256)) process.exit(1)
      const {data,code} = page
      send({type:"response",id,command,success:!code,data,code,error:code && "private detail"})
    })
  `,
      JSON.stringify(pages),
    ],
    {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
    },
  )
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const rpc = await Rpc.connect(child, () => {}, { timeoutMs: 3000 })
  onTestFinished(() => rpc.terminate())
  return rpc
}

test("R03-AC8 재개하면 중단 전 메모리가 아닌 실제로 복원된 사용자 입력만 표시한다", async () => {
  const rpc = await connect({
    data: {
      totalMessages: 1,
      messages: [{ role: "user", content: "질문\n두 번째 줄", timestamp: 42 }],
    },
  })
  expect(await history(rpc)).toStrictEqual({
    totalMessages: 1,
    messages: [{ role: "user", text: "질문\n두 번째 줄" }],
  })
})

const cursor = Buffer.from(
  JSON.stringify({ version: 1, sessionId: "a", leafId: "b", messageCount: 2, offset: 1 }),
).toString("base64url")

test("R03-AC8 받은 커서로 한 페이지만 요청하고 busy·stale은 원문이나 자동 재시도 없이 호출자에게 돌려준다", async () => {
  const rpc = await connect(
    {
      data: {
        totalMessages: 2,
        nextCursor: cursor,
        messages: [{ role: "user", content: "첫 질문" }],
      },
    },
    { cursor, code: "session_busy" },
    { cursor, code: "stale_cursor" },
    { data: { totalMessages: 0, messages: [] } },
  )
  const page = await history(rpc)
  expect(page.nextCursor).toBe(cursor)
  for (const code of ["busy", "stale"])
    await expect(history(rpc, page.nextCursor)).rejects.toMatchObject({ code, message: code })
  expect(await history(rpc)).toStrictEqual({ totalMessages: 0, messages: [] })
})

test("R04-AC5 한글·Markdown은 블록 순서 그대로 보내고 중단된 부분 응답을 완료와 구분한다", async () => {
  const rpc = await connect({
    cursor,
    data: {
      totalMessages: 2,
      messages: [
        {
          role: "assistant",
          stopReason: "aborted",
          errorMessage: "private",
          content: [
            { type: "text", text: "한" },
            { type: "text", text: "글\n```html\n<script>" },
            { type: "text", text: "x()</script>\n```" },
          ],
        },
      ],
    },
  })
  expect(await history(rpc, cursor)).toStrictEqual({
    totalMessages: 2,
    messages: [
      {
        role: "assistant",
        text: "한글\n```html\n<script>x()</script>\n```",
        stopped: true,
      },
    ],
  })
})

test("R03-AC8 대화 원문만 공개하고 숨은 지시·추론·도구 인자와 결과·오류는 노출하지 않는다", async () => {
  const messages = [
    { role: "system", content: "private" },
    { role: "user", attribution: "agent", content: "private" },
    { role: "user", display: false, content: "private" },
    { role: "user", synthetic: true, content: "private" },
    {
      role: "user",
      attribution: "user",
      content: [
        { type: "image", data: "private" },
        { type: "text", text: "사진은?" },
      ],
    },
    { role: "assistant", hidden: true, content: [{ type: "text", text: "private" }] },
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", text: "private", thinking: "private" },
        { type: "text", hidden: true, text: "private" },
        { type: "text", text: "확인 중", textSignature: "private" },
        { type: "toolCall", text: "private", arguments: { path: "private" } },
      ],
    },
    {
      role: "toolResult",
      toolName: "private",
      content: [{ type: "text", text: "private" }],
      details: { form: "private" },
    },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "완료" }] },
    {
      role: "assistant",
      stopReason: "error",
      content: [{ type: "text", text: "private" }],
      errorMessage: "private",
    },
  ]
  const rpc = await connect({ data: { title: "private", messages, totalMessages: 10 } })
  expect(await history(rpc)).toStrictEqual({
    totalMessages: 10,
    messages: [
      { role: "user", text: "사진은?" },
      { role: "assistant", text: "확인 중" },
      { role: "tool", text: "" },
      { role: "assistant", text: "완료" },
    ],
  })
})

test("R03-AC8 수량·커서가 어긋난 페이지를 누적하지 않고 다른 원본의 다음 커서도 거절한다", async () => {
  const one = [{ role: "user", content: "질문" }]
  const wrongSession = Buffer.from(
    JSON.stringify({ version: 1, sessionId: "other", leafId: "b", messageCount: 3, offset: 2 }),
  ).toString("base64url")
  const start = Buffer.from(
    JSON.stringify({ version: 1, sessionId: "a", leafId: "b", messageCount: 3, offset: 1 }),
  ).toString("base64url")
  const pages = [
    { data: { messages: one, totalMessages: 2, nextCursor: "private detail" } },
    { data: { messages: one, totalMessages: 3, nextCursor: cursor } },
    { data: { messages: one, totalMessages: 2 } },
    { data: { messages: one, totalMessages: 0 } },
    { data: { messages: [], totalMessages: 0.5 } },
    { data: { messages: [], totalMessages: 2, nextCursor: cursor } },
    { data: { messages: Array(257).fill(one[0]), totalMessages: 257 } },
    { cursor: start, data: { messages: one, totalMessages: 3, nextCursor: wrongSession } },
    { cursor, data: { messages: one, totalMessages: 2, nextCursor: cursor } },
  ]
  const rpc = await connect(...pages)
  await expect(history(rpc, "private")).rejects.toMatchObject({
    code: "invalid",
    message: "invalid",
  })
  for (const page of pages)
    await expect(history(rpc, page.cursor)).rejects.toMatchObject({
      code: "unsupported",
      message: "unsupported",
    })
})

test("R04-AC5 잘못된 텍스트 블록은 정상 응답의 일부처럼 생략하지 않고 해당 페이지를 거부한다", async () => {
  const rpc = await connect({
    data: {
      totalMessages: 1,
      messages: [
        {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "text", text: "시작" },
            { type: "text", text: { message: "private" } },
            { type: "text", text: "끝" },
          ],
        },
      ],
    },
  })
  await expect(history(rpc)).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
})

test("R03-AC8 비공개 행과 블록은 숨기되 다음 페이지의 실제 위치는 유지한다", async () => {
  const rpc = await connect(
    {
      data: {
        messages: [{ role: "user", private: true, content: "private" }],
        nextCursor: cursor,
        totalMessages: 2,
      },
    },
    {
      cursor,
      data: {
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", private: true, text: "private" }],
            stopReason: "aborted",
          },
        ],
        totalMessages: 2,
      },
    },
  )
  const first = await history(rpc)
  expect(first).toStrictEqual({ messages: [], nextCursor: cursor, totalMessages: 2 })
  expect(await history(rpc, first.nextCursor)).toStrictEqual({
    messages: [{ role: "assistant", text: "", stopped: true }],
    totalMessages: 2,
  })
})
