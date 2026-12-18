import { mkdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { chatPolicy } from "../../src/main/omp/chat-policy"
import { assertUnchanged, identify } from "../../src/main/omp/install"
import { readProfile } from "../../src/main/omp/profile"
import { checkRestricted, guardFrame, restricted } from "../../src/main/omp/restricted"
import { Rpc } from "../../src/main/omp/rpc"
import { settingsSource } from "../../src/main/omp/settings-catalog"
import { desktopOptions } from "../e2e/desktop"
import { expect, test } from "./chat-fixture"
import { expectedVersion } from "./environment"

const listing = z.object({
  commands: z.array(
    z.object({
      name: z.string().min(1),
      source: z.enum(["builtin", "skill", "extension", "custom", "mcp_prompt", "file"]),
    }),
  ),
})

type Commands = z.infer<typeof listing>["commands"]
const probe = test.extend<{ observe: () => Promise<Commands> }>({
  observe: async ({ folders, home, agent, workspace, ompEnv, chat }, use) => {
    const path = process.env.OMP_TEST_EXE
    if (!path || join(ompEnv.PATH?.split(";")[0] ?? "", "omp.exe") !== path)
      throw Error("전용 설치본이 필요합니다.")
    const exe = await identify(home, path)
    if (exe.version !== expectedVersion || !settingsSource(exe))
      throw Error("검증한 서명본과 일치하지 않습니다.")
    const { env } = desktopOptions(home, "ko", ompEnv)
    const profile = readProfile(workspace, env)
    if (profile.agent !== agent || !profile.chatSafe || profile.defaultModel !== "vllm/alpha")
      throw Error("격리한 루프백 프로필이 아닙니다.")
    const policy = chatPolicy(home)
    let stopping = false
    function check() {
      if (stopping) throw Error("명령 목록 시험이 끝났습니다.")
      assertUnchanged(exe)
      policy.check()
      if (readProfile(workspace, env).fingerprint !== profile.fingerprint)
        throw Error("시험 프로필이 바뀌었습니다.")
    }

    async function read() {
      check()
      const rpc = await Rpc.start(
        exe.path,
        workspace,
        "always-ask",
        (frame) => guardFrame(frame, false),
        { env, args: [...restricted, "--no-session", ...policy.args] },
      )
      try {
        check()
        expect(rpc.protocol).toBe(2)
        await checkRestricted(rpc)
        check()
        const result = listing.safeParse(await rpc.request("get_available_commands"))
        if (!result.success) throw Error("명령 목록 응답을 확인할 수 없습니다.")
        check()
        await rpc.close()
        expect(chat.calls).toHaveLength(0)
        return result.data.commands
      } catch (error) {
        await rpc.terminate()
        throw error
      }
    }

    // 본문 만료 중에도 기동·종료를 인계받고 그 뒤에만 임시 홈을 해제한다.
    let pending: Promise<Commands> | undefined
    folders.inUse = true
    try {
      await use(async () => {
        pending = read()
        try {
          return await pending
        } finally {
          pending = undefined
        }
      })
    } finally {
      stopping = true
      await pending
      folders.inUse = false
    }
  },
})

probe(
  "R04-AC3 제한 연결의 명령 목록에서 파일과 내장을 구별하고 삭제 뒤 다시 조회한다",
  async ({ agent, observe }) => {
    const name = "desktop-probe"
    const commands = join(agent, "commands")
    const file = join(commands, `${name}.md`)
    const skill = join(agent, "skills", "inactive-probe")
    await mkdir(commands, { recursive: true })
    await mkdir(skill, { recursive: true })
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: inactive-probe\ndescription: Test\n---\nTest\n",
    )
    await writeFile(file, "목록 확인용 문서입니다.\n")

    const before = await observe()
    expect(before.filter((item) => item.name === name)).toEqual([{ name, source: "file" }])
    const builtin = before.find((item) => item.source === "builtin")
    expect(builtin).toBeDefined()
    await unlink(file)
    const after = await observe()
    expect(after.some((item) => item.name === name)).toBe(false)
    expect(after).toContainEqual(builtin)
    for (const list of [before, after]) {
      expect(
        list.some((item) => item.source === "skill" || item.name === "skill:inactive-probe"),
      ).toBe(false)
    }
  },
)
