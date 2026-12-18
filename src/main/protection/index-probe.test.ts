import { execFileSync, spawn, spawnSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { afterAll, beforeAll, expect, test } from "vitest"
import { compileWitness } from "./ntfs-witness.fixture"

let base: string
let helper: string
let observer: ReturnType<typeof compileWitness>
const windows = process.env.SystemRoot as string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-index-probe-"))
  const output = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output, "--index-probe"], {
    windowsHide: true,
  })
  helper = join(output, "mutation.exe")
})
beforeAll(() => {
  observer = compileWitness(base, "IndexShareReader")
}, 35000)
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

test.each([
  ["--index-probe", "--fault-rename"],
  ["--fault-rename", "--index-probe"],
  ["--index-probe-extra"],
])("탐침 빌드는 조합하거나 변형한 옵션을 거부한다: %s", (...flags) => {
  const output = join(base, "rejected")
  const result = spawnSync(process.execPath, ["scripts/build-mutation.mjs", output, ...flags], {
    windowsHide: true,
    encoding: "utf8",
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("Unknown build option")
  expect(readdirSync(base)).not.toContain("rejected")
})

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}
const stamp = 1700000000
const original = Buffer.alloc(64, 3)
const next = Buffer.alloc(8192, 7)
const work = Buffer.from("작업 파일\r\n")

// 실제 Git 저장소나 후보 생성기 없이 I1의 불투명한 바이트 교체만 관찰한다.
function fixture() {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  mkdirSync(admin)
  const index = join(admin, "index")
  const path = join(root, "file")
  writeFileSync(index, original)
  writeFileSync(path, work)
  utimesSync(index, stamp, stamp)
  utimesSync(path, stamp, stamp)
  const mtime = lstatSync(index, { bigint: true }).mtimeNs
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(identity(p))
  const command = [
    "I1",
    randomUUID(),
    Buffer.from(root).toString("base64"),
    chain.join(","),
    identity(admin),
    Buffer.from("file").toString("base64"),
    identity(root),
    identity(path),
    hash("sha256", work),
    identity(index),
    hash("sha256", original),
    String(mtime / 100n + 116444736000000000n),
    hash("sha256", next),
    next.length,
  ].join(" ")
  return { command, admin, index, lock: `${index}.lock`, path, mtime }
}

// 부모 종료와 EOF를 구분하도록 상위 프로세스가 입력을 계속 연다.
const owner = `require("node:child_process").spawn(process.argv[1],[],{stdio:"inherit",windowsHide:true})`
const grandparent = `
const parent = require("node:child_process").spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{
  stdio:["inherit","pipe","inherit"],windowsHide:true
})
parent.stdout.pipe(process.stdout)
process.once("message",()=>parent.kill())
parent.once("close",(_code,signal)=>process.exit(signal==="SIGTERM"?0:1))
`

type Session = {
  read: () => Promise<string>
  send: (data: string | Buffer) => void
  stop: () => void
}
async function run(
  command: string,
  body: (session: Session) => Promise<void>,
  exit: number | "parent" | "helper" = 1,
  fault?: string,
) {
  const options = {
    cwd: base,
    windowsHide: true,
    timeout: 3500,
    env: { SystemRoot: windows, INDEX_PROBE_FAULT: fault },
  }
  const child =
    exit === "parent"
      ? spawn(process.execPath, ["-e", grandparent, owner, helper], {
          ...options,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        })
      : spawn(helper, [], options)
  const closed = once(child, "close")
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) throw new Error("테스트 파이프 연결 실패")
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]()
  let error = ""
  stderr.on("data", (chunk) => {
    error += chunk
  })
  try {
    stdin.write(`${command}\n`)
    await body({
      read: async () => {
        const line = await lines.next()
        if (line.done) throw new Error("응답 전 종료")
        return line.value
      },
      send: (data) => stdin.write(data),
      stop: () => {
        if (exit === "parent") child.send("kill")
        else if (exit === "helper") expect(child.kill()).toBe(true)
        else stdin.end()
      },
    })
    expect((await lines.next()).done).toBe(true)
    expect(await closed).toEqual(
      exit === "helper" ? [null, "SIGTERM"] : [exit === "parent" ? 0 : exit, null],
    )
    expect(error).toBe("")
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}

test("I1 탐침: 전송 해시가 틀리면 직접 만든 잠금만 정리한다", async () => {
  const { command, admin, index, path } = fixture()
  await run(command, async ({ read, send }) => {
    expect(await read()).toMatch(/^READY [0-9]+:[0-9]+$/)
    send("DATA\n")
    send(Buffer.alloc(next.length, 8))
    expect(await read()).toBe("ERROR conflict")
  })
  expect(readFileSync(index)).toEqual(original)
  expect(readFileSync(path)).toEqual(work)
  expect(readdirSync(admin)).toEqual(["index"])
})

async function prepare({ read, send }: Session) {
  const ready = await read()
  expect(ready).toMatch(/^READY [0-9]+:[0-9]+$/)
  send("DATA\n")
  send(next)
  expect(await read()).toBe("PREPARED")
  return ready.slice(6)
}

test("I1 탐침: 전송 중 EOF는 소유가 확인된 미완성 잠금만 정리한다", async () => {
  const { command, admin, index, path } = fixture()
  await run(command, async ({ read, send, stop }) => {
    expect(await read()).toMatch(/^READY [0-9]+:[0-9]+$/)
    send("DATA\n")
    send(next.subarray(0, 256))
    stop()
    expect(await read()).toBe("ERROR io")
  })
  expect(readFileSync(index)).toEqual(original)
  expect(readFileSync(path)).toEqual(work)
  expect(readdirSync(admin)).toEqual(["index"])
})

test.each(["index", "file", ".git", "같은 크기·시각의 다른 내용"])(
  "I1 탐침: 미리보기 후 %s 교체를 이전 정체로 승인하지 않는다",
  async (target) => {
    const { command, admin, index, path, mtime } = fixture()
    const changed = target === "같은 크기·시각의 다른 내용"
    const bytes = changed ? Buffer.alloc(original.length, 9) : original
    const file = target === ".git" ? admin : target === "file" ? path : index
    const before = identity(file)
    if (target === ".git") {
      renameSync(admin, `${admin}.before`)
      mkdirSync(admin)
      renameSync(join(`${admin}.before`, "index"), index)
    } else {
      if (!changed) renameSync(file, `${file}.before`)
      writeFileSync(file, target === "file" ? work : bytes)
      utimesSync(file, stamp, stamp)
    }
    const after = identity(file)
    expect(before === after).toBe(changed)
    expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
    await run(command, async ({ read }) => expect(await read()).toBe("ERROR conflict"))
    expect(identity(file)).toBe(after)
    expect(readFileSync(index)).toEqual(bytes)
    expect(readFileSync(path)).toEqual(work)
    expect(readdirSync(admin)).not.toContain("index.lock")
  },
)

test("I1 탐침: 식별자가 다른 동시 요청은 준비 중인 소유자의 잠금을 건드리지 않는다", async () => {
  const { command, index, path, admin, mtime } = fixture()
  let id = ""
  await run(
    command,
    async (session) => {
      id = await prepare(session)
      const rival = command.replace(/^I1 \S+/, `I1 ${randomUUID()}`)
      await run(rival, async ({ read }) => expect(await read()).toBe("ERROR conflict"))
      session.send("GO\n")
      expect(await session.read()).toBe(`PUBLISHED ${id}`)
      expect(await session.read()).toBe("DONE")
    },
    0,
  )
  expect(identity(index)).toBe(id)
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(index).equals(next)).toBe(true)
  expect(readFileSync(path)).toEqual(work)
  expect(readdirSync(admin)).toEqual(["index"])
})

test("I1 탐침: 삭제를 공유하지 않는 독자가 있으면 교체를 거부하고 자기 잠금만 정리한다", async () => {
  const { command, index, path, admin } = fixture()
  const before = identity(index)
  const started = performance.now()
  let phase = "open"
  const reader = spawn(observer.helper, [], {
    ...observer.options,
    timeout: 4000,
    env: { ...observer.options.env, INDEX_FILE: index },
  })
  const closed = once(reader, "close")
  try {
    const lines = createInterface({ input: reader.stdout })[Symbol.asyncIterator]()
    expect((await lines.next()).value).toBe(String(original.length))
    phase = "prepare"
    await run(command, async (session) => {
      await prepare(session)
      phase = "publish"
      session.send("GO\n")
      expect(await session.read()).toBe("ERROR denied")
    })
    phase = "verify"
    expect(identity(index)).toBe(before)
    expect(readFileSync(index)).toEqual(original)
    expect(readFileSync(path)).toEqual(work)
    expect(readdirSync(admin)).toEqual(["index"])
    phase = "close"
  } finally {
    reader.stdin.end()
    const exit = await closed
    expect
      .soft(exit, `IndexShareReader ${phase} ${Math.ceil(performance.now() - started)}ms`)
      .toEqual([0, null])
  }
})

test.each(["created", "receiving", "PREPARED", "parent", "deadline"] as const)(
  "I1 탐침: %s 중단 뒤 원본과 미확인 잠금을 보존하고 재시도를 막는다",
  async (step) => {
    const { command, index, path, lock, mtime } = fixture()
    const before = identity(index)
    const exit =
      step === "created" || step === "receiving" ? 91 : step === "parent" ? "parent" : "helper"
    const partial = next.subarray(0, next.length / 2)
    let id = ""
    await run(
      command,
      async (session) => {
        if (step === "created") return
        if (step === "receiving") {
          const ready = await session.read()
          expect(ready).toMatch(/^READY [0-9]+:[0-9]+$/)
          id = ready.slice(6)
          session.send("DATA\n")
          session.send(partial)
          return
        }
        id = await prepare(session)
        if (step === "deadline") await once(AbortSignal.timeout(25), "abort")
        session.stop()
      },
      exit,
      step,
    )
    expect(identity(index)).toBe(before)
    expect(readFileSync(index)).toEqual(original)
    expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
    expect(readFileSync(path)).toEqual(work)
    const remaining = identity(lock)
    if (step !== "created") expect(remaining).toBe(id)
    const bytes = step === "created" ? Buffer.alloc(0) : step === "receiving" ? partial : next
    expect(readFileSync(lock).equals(bytes)).toBe(true)
    await run(command, async ({ read }) => expect(await read()).toBe("ERROR conflict"))
    expect(identity(lock)).toBe(remaining)
    expect(readFileSync(lock).equals(bytes)).toBe(true)
    expect(identity(index)).toBe(before)
    expect(readFileSync(index)).toEqual(original)
  },
)

test.each(["sequencer", ".git"])(
  "I1 탐침: PREPARED 뒤 %s 출현 시 경계까지 다시 확인한 잠금만 정리한다",
  async (marker) => {
    const { command, admin, index, path, lock } = fixture()
    let id = ""
    await run(command, async (session) => {
      id = await prepare(session)
      mkdirSync(join(admin, marker))
      session.send("GO\n")
      expect(await session.read()).toBe("ERROR conflict")
    })
    expect(readFileSync(index)).toEqual(original)
    expect(readFileSync(path)).toEqual(work)
    expect(lstatSync(join(admin, marker)).isDirectory()).toBe(true)
    if (marker === ".git") {
      expect(identity(lock)).toBe(id)
      expect(readFileSync(lock).equals(next)).toBe(true)
    } else {
      expect(readdirSync(admin)).not.toContain("index.lock")
    }
  },
)

test("I1 탐침: 정리 직전에 하드링크가 추가되면 두 이름과 잠금 원문을 모두 보존한다", async () => {
  const { command, index, path, lock, mtime } = fixture()
  let id = ""
  await run(
    command,
    async (session) => {
      id = await prepare(session)
      session.send("NO\n")
      expect(await session.read()).toBe("ERROR unsupported")
    },
    1,
    "link-before-cleanup",
  )
  expect(readFileSync(index)).toEqual(original)
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(path)).toEqual(work)
  expect(identity(lock)).toBe(id)
  expect(identity(`${lock}.peer`)).toBe(id)
  expect(lstatSync(lock).nlink).toBe(2)
  expect(readFileSync(lock).equals(next)).toBe(true)
})

test("I1 탐침: 중단된 잠금과 내용·시각이 같은 새 소유자도 정리하지 않는다", async () => {
  const { command, index, lock, mtime } = fixture()
  let id = ""
  await run(
    command,
    async (session) => {
      id = await prepare(session)
      session.stop()
    },
    "helper",
  )
  expect(identity(lock)).toBe(id)
  renameSync(lock, `${lock}.before`)
  writeFileSync(lock, next, { flag: "wx" })
  utimesSync(lock, stamp, stamp)
  const other = identity(lock)
  expect(other).not.toBe(id)
  expect(lstatSync(`${lock}.before`, { bigint: true }).mtimeNs).toBe(mtime)
  expect(lstatSync(lock, { bigint: true }).mtimeNs).toBe(mtime)
  await run(command, async ({ read }) => expect(await read()).toBe("ERROR conflict"))
  expect(identity(lock)).toBe(other)
  expect(readFileSync(lock).equals(next)).toBe(true)
  expect(readFileSync(index)).toEqual(original)
})

test.each(["renamed", "post-rename-error"] as const)(
  "I1 탐침: %s 뒤 성공 응답이 없어도 게시한 파일은 정리하지 않는다",
  async (step) => {
    const { command, admin, index, path, mtime } = fixture()
    let id = ""
    await run(
      command,
      async (session) => {
        id = await prepare(session)
        session.send("GO\n")
        if (step === "post-rename-error") expect(await session.read()).toBe("ERROR io")
      },
      step === "renamed" ? 91 : 1,
      step,
    )
    expect(identity(index)).toBe(id)
    expect(readFileSync(index).equals(next)).toBe(true)
    expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
    expect(readFileSync(path)).toEqual(work)
    expect(readdirSync(admin)).toEqual(["index"])
  },
)
