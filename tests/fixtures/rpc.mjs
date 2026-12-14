import { createInterface } from "node:readline"

const scenario = process.argv[2]
function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

const ready = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
}
if (scenario === "v1") ready.supportedProtocolVersions = [1]
if (scenario === "unsupported") ready.protocolVersion = 3
if (scenario === "limit") ready.maxReassembledFrameBytes = 8388608
if (scenario === "premature") send({ type: "message_update" })
if (scenario !== "silent") send(ready)

let answer
let delayed
let answered = 0
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type: command, message, protocolVersion, value } = JSON.parse(line)
  const result = { type: "response", command, id, success: true }
  switch (command) {
    case "negotiate_protocol":
      if (scenario === "stall-negotiation") send({ type: "notice", source: "startup" })
      else if (scenario === "reject") send({ ...result, success: false, error: "private detail" })
      else if (scenario === "downgrade") send({ ...result, data: { protocolVersion: 1 } })
      else if (scenario === "wrong-handshake")
        send({ ...result, id: "?", data: { protocolVersion } })
      else send({ ...result, data: { protocolVersion } })
      if (scenario === "stall-write") {
        process.stdin.pause()
        setTimeout(() => process.exit(1), 60000)
      }
      break
    case "host_tool_result": {
      const { result, isError } = JSON.parse(line)
      if (
        scenario !== "host" ||
        id !== (answered === 0 ? "h1" : "h2") ||
        isError !== (answered === 1) ||
        typeof result !== "object" ||
        result.content?.length !== 1 ||
        result.content[0].type !== "text" ||
        result.content[0].text !== (answered === 0 ? "파일\n원문" : "denied")
      )
        process.exit(2)
      answered++
      break
    }
    case "extension_ui_response":
      answer = { id, value }
      break
    case "prompt":
      delayed = { ...result, data: { length: message.length, answer } }
      break
    case "get_state":
      if (scenario === "host") {
        send({ ...result, data: { pending: 2 - answered } })
        break
      }
      if (scenario === "id") {
        send({ ...result, id: "?" })
        break
      }
      if (scenario === "command") {
        send({ ...result, command: "abort" })
        break
      }
      if (scenario === "malformed") {
        process.stdout.write('{"type":"event","text":"')
        process.stdout.write(Buffer.from([255]))
        process.stdout.write('"}\n')
        break
      }
      if (scenario === "eof") {
        process.stdout.end(() => process.exit(0))
        break
      }
      if (scenario === "crash") process.exit(2)
      send({ ...result, data: { isSettled: !delayed } })
      if (delayed) send(delayed)
      delayed = undefined
      break
    case "get_messages_page":
      send({ ...result, success: false, error: "private detail", code: message })
      break
    case "abort":
      send(result)
      send(result)
      break
  }
}
if (scenario === "stall-close") setTimeout(() => process.exit(1), 60000)
if (scenario === "truncated") process.stdout.write('{"type":"message_end"')
else send({ type: "session_settled" })
if (scenario === "nonzero") process.exitCode = 1
