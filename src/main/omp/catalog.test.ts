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

test("R11-AC1 로그인 제공자와 다른 모델 제공자도 보존하고 인증·주소·오류 세부값은 제외한다", async () => {
  const catalog = await query(
    [{ id: "vllm", name: "vLLM", available: true, authenticated: false, credential: "private" }],
    [
      {
        provider: "localone",
        id: "alpha",
        name: "알파",
        reasoning: false,
        contextWindow: 128000,
        maxTokens: 4096,
        baseUrl: "http://127.0.0.1:1",
        headers: { Authorization: "private" },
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
        contextWindow: 128000,
        maxTokens: 4096,
      },
      { provider: "localtwo", id: "alpha", name: "알파", reasoning: true },
    ],
  })
})

test.each([
  [[{ id: "vllm", name: "vLLM", available: true, authenticated: "private" }], []],
  [[], [{ provider: "local", id: "a", name: "Alpha", reasoning: false, maxTokens: -4 }]],
  [[], undefined],
])(
  "R11-AC1 잘못된 형식은 빈 목록이나 원문이 아닌 조회 실패로 알린다 (%#)",
  async (providers, models) => {
    await expect(query(providers, models)).rejects.toMatchObject({
      code: "unsupported",
      message: "unsupported",
    })
  },
)
