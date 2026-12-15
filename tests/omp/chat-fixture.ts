import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test as desktop } from "./environment"

export { expect } from "./environment"

type Call = {
  model: string
  messages: { role: string; content: unknown }[]
  reasoning_effort?: string
  tools?: unknown
}

type CompletionUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number }

function provider() {
  const prefix = `/${randomUUID()}/v1`
  const calls: Call[] = []
  const replies: ServerResponse[] = []
  const models = [
    { id: "alpha", name: "Alpha", reasoning: false },
    {
      id: "gamma",
      name: "Gamma",
      reasoning: true,
      thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
    },
  ].map((model) => ({
    ...model,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 4096,
    compat: { reasoningDisableMode: "none-effort", supportsReasoningEffort: true },
  }))
  const server = createServer(async (req, res) => {
    if (req.url === `${prefix}/models` && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({ object: "list", data: models.map(({ id }) => ({ id, object: "model" })) }),
      )
      return
    }
    if (req.url !== `${prefix}/chat/completions` || req.method !== "POST") {
      res.writeHead(404).end()
      return
    }
    let body = ""
    for await (const part of req.setEncoding("utf8")) body += part
    calls.push(JSON.parse(body))
    replies.push(res)
  })
  function active(n: number) {
    const res = replies[n],
      call = calls[n]
    if (!res || !call || res.destroyed || res.writableEnded) throw new Error("inactive request")
    return { res, call }
  }
  function chunk(n: number, text: string, stop = false, tools?: object[], usage?: CompletionUsage) {
    const { res, call } = active(n)
    const first = !res.headersSent
    if (first)
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      })
    const delta = {
      ...(first && { role: "assistant" }),
      ...(text && { content: text }),
      ...(tools?.length && { tool_calls: tools }),
    }
    const data = {
      id: `turn-${n}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: call.model,
      usage,
      choices: [{ index: 0, delta, finish_reason: stop ? (tools ? "tool_calls" : "stop") : null }],
    }
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }
  return {
    calls,
    chunk,
    tool(
      n: number,
      name: string,
      args: Record<string, unknown>,
      second?: { name: string; args: Record<string, unknown> },
    ) {
      const { res } = active(n)
      const calls = [{ name, args }, ...(second ? [second] : [])]
      chunk(
        n,
        "",
        false,
        calls.map(({ name, args }, index) => ({
          index,
          id: `tool-${n}-${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      )
      chunk(n, "", true, [])
      res.end("data: [DONE]\n\n")
    },
    finish(n: number, text?: string, usage?: CompletionUsage) {
      if (text) chunk(n, text)
      chunk(n, "", true, undefined, usage)
      active(n).res.end("data: [DONE]\n\n")
    },
    reject(n: number, status: number) {
      const { res } = active(n)
      res.writeHead(status, {
        "Content-Type": "application/json",
        "x-should-retry": "false",
      })
      res.end(
        JSON.stringify({
          error: { type: "invalid_request_error", message: "PRIVATE_RESPONSE_MARKER" },
        }),
      )
    },
    closed(n: number) {
      return replies[n]?.destroyed === true
    },
    async start(agent: string) {
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("loopback required")
      const baseUrl = `http://127.0.0.1:${address.port}${prefix}`
      await writeFile(
        join(agent, "models.yml"),
        JSON.stringify({
          providers: { vllm: { baseUrl, api: "openai-completions", auth: "none", models } },
        }),
      )
      await writeFile(
        join(agent, "config.yml"),
        JSON.stringify({ mcp: { shared: false }, modelRoles: { default: "vllm/alpha" } }),
      )
    },
    async close() {
      const closing = once(server, "close")
      server.close()
      server.closeAllConnections()
      await closing
    },
  }
}

export const test = desktop.extend<{ chat: ReturnType<typeof provider> }>({
  chat: async ({ agent, ompEnv }, use) => {
    if (!ompEnv.PATH) throw new Error("Signed OMP required")
    const chat = provider()
    try {
      await chat.start(agent)
      await use(chat)
    } finally {
      await chat.close()
    }
  },
})

// 파일·도구 시험의 프로젝트는 앱 데이터 보호 영역과 겹치면 안 된다.
export const toolTest = test.extend<{ toolRoot: string }>({
  toolRoot: [
    async ({ browserName }, use) => {
      const dir = await mkdtemp(join(await realpath(tmpdir()), `omp-tools-${browserName}-`))
      try {
        await use(dir)
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 })
      }
    },
    { auto: true },
  ],
})
