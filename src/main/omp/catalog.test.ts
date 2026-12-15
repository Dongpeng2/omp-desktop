import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { readCatalog } from "./catalog"
import { Rpc } from "./rpc"

// OMP 19.6.0의 두 조회 응답을 실제 RPC 프레임으로 재생한다.
async function query(providers: unknown, models: unknown) {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-catalog-"))
  const data = { get_login_providers: { providers }, get_available_models: { models } }
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const replies = JSON.parse(process.argv[1]);
    console.log(JSON.stringify({type:'ready', protocolVersion:1, supportedProtocolVersions:[1], maxFrameBytes:1048576}));
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {type: command, id} = JSON.parse(line);
      const data = replies[command];
      console.log(JSON.stringify({type:'response', command, id, success:!!data, data, error:'private detail'}));
    });`,
      JSON.stringify(data),
    ],
    {
      cwd,
      env: { SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    },
  )
  try {
    const rpc = await Rpc.connect(child, () => {})
    try {
      return await readCatalog(rpc)
    } finally {
      await rpc.close()
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test("R11-AC1·R11-AC4 모델 제공자와 입력 형식만 남기고 계정·접속·요금은 제외한다", async () => {
  const catalog = await query(
    [{ id: "vllm", name: "vLLM", available: true, authenticated: false, credential: "private" }],
    [
      {
        provider: "localone",
        id: "alpha",
        name: "알파",
        reasoning: false,
        input: ["text", "image", "audio"],
        contextWindow: 128000,
        maxTokens: 4096,
        baseUrl: "http://127.0.0.1:1",
        headers: { Authorization: "private" },
        accountAccess: { private: true },
        cursorPrice: 5,
        isOAuth: true,
        compat: { private: true },
        cost: { input: 1, output: 2 },
        error: "private detail",
      },
      { provider: "localtwo", id: "alpha", name: "알파", reasoning: true, apiKey: "private" },
    ],
  )
  expect(catalog).toStrictEqual({
    providers: [{ id: "vllm", name: "vLLM", available: true, authenticated: false }],
    models: [
      {
        provider: "localone",
        id: "alpha",
        name: "알파",
        reasoning: false,
        input: ["text", "image", "audio"],
        contextWindow: 128000,
        maxTokens: 4096,
      },
      { provider: "localtwo", id: "alpha", name: "알파", reasoning: true },
    ],
  })
})

const alpha = { provider: "local", id: "a", name: "Alpha", reasoning: false }

test("R11-AC4 한도가 null이어도 모델과 다른 후보의 보고값을 보존한다", async () => {
  const models = [
    { ...alpha, contextWindow: null, maxTokens: null },
    { provider: "local", id: "b", name: "Beta", reasoning: true, maxTokens: 4096 },
  ]
  await expect(query([], models)).resolves.toStrictEqual({ providers: [], models })
})

test.each([
  [[{ id: "vllm", name: "vLLM", available: true, authenticated: "private" }], []],
  [[], [{ ...alpha, maxTokens: -4 }]],
  [[], [{ ...alpha, contextWindow: 0 }]],
  [[], [{ ...alpha, input: ["text", "private"] }]],
  [[], [{ ...alpha, input: null }]],
  [[], undefined],
])(
  "R11-AC1·R11-AC4 잘못된 형식은 빈 목록이나 원문이 아닌 조회 실패로 알린다 (%#)",
  async (providers, models) => {
    await expect(query(providers, models)).rejects.toMatchObject({
      code: "unsupported",
      message: "unsupported",
    })
  },
)
