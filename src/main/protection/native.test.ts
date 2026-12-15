import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { watch } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { afterAll, beforeAll, expect, test } from "vitest"

let base: string
let helper: string
let interrupted: string
let indexProbe: string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-native-"))
  const output = join(base, "bin")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output], { windowsHide: true })
  helper = join(output, "mutation.exe")
  const fault = join(base, "after-rename")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", fault, "--fault-rename"], {
    windowsHide: true,
  })
  interrupted = join(fault, "mutation.exe")
  const probe = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", probe, "--index-probe"], {
    windowsHide: true,
  })
  indexProbe = join(probe, "mutation.exe")
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}
const encode = (s: string) => Buffer.from(s).toString("base64")
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex")
const bytes = Buffer.from("ff00efbbbf0d0a", "hex")

const original = Buffer.from("한글\r\n원본\n")
function fixture(existing = false) {
  const root = mkdtempSync(join(base, "한글 경로-"))
  const parent = join(root, "안쪽")
  mkdirSync(parent)
  const file = "예시-\u{10437}-e\u0301.txt"
  const path = join(parent, file)
  const id = randomUUID()
  const stage = join(parent, `.omp-desktop-${id}.stage`)
  const command = [
    "M1",
    "write",
    id,
    encode(root),
    encode(`안쪽/${file}`),
    identity(root),
    identity(parent),
    "-",
    "-",
    hash(bytes),
    String(bytes.length),
  ]
  const held = join(parent, `.omp-desktop-${id}.held`)
  if (existing) {
    writeFileSync(path, original)
    command.splice(7, 2, identity(path), hash(original))
  }
  return { path, stage, held, command, parent, root, file }
}

// A surviving grandparent holds stdin open even after killing the helper's immediate owner.
// It exits only when the inherited helper stdout closes, not on the owner's exit event.
const owner = `require("node:child_process").spawn(process.argv[1],[],{stdio:"inherit",windowsHide:true})`
const grandparent = `
const parent = require("node:child_process").spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{
  stdio:["inherit","pipe","inherit"],windowsHide:true
})
parent.stdout.pipe(process.stdout)
process.once("message",()=>parent.kill())
parent.once("close",(_code,signal)=>process.exit(signal==="SIGTERM"?0:1))
`

async function run(
  command: string[],
  body: (
    read: () => Promise<string>,
    send: (data: string | Buffer) => void,
    stop: () => void,
  ) => Promise<void>,
  exit: 0 | 1 | "parent" | "helper" = 0,
  binary = helper,
) {
  const options = {
    cwd: base,
    windowsHide: true,
    timeout: 3500,
    env: { SystemRoot: process.env.SystemRoot },
  }
  const proc =
    exit === "parent"
      ? spawn(process.execPath, ["-e", grandparent, owner, binary], {
          ...options,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        })
      : spawn(binary, [], options)
  const closed = once(proc, "close")
  const { stdin, stdout, stderr } = proc
  if (!stdin || !stdout || !stderr) throw new Error("테스트 파이프 연결 실패")
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]()
  const send = (data: string | Buffer) => {
    stdin.write(data)
  }
  let error = ""
  stderr.on("data", (chunk) => {
    error += chunk
  })
  try {
    send(`${command.join(" ")}\n`)
    await body(
      async () => {
        const line = await lines.next()
        if (line.done) throw new Error("응답 전 종료")
        return line.value
      },
      send,
      () => {
        if (exit === "parent") proc.send("kill")
        else if (exit === "helper") proc.kill()
        else stdin.end()
      },
    )
    expect((await lines.next()).done).toBe(true)
    expect(await closed).toEqual(
      exit === "helper" ? [null, "SIGTERM"] : [exit === "parent" ? 0 : exit, null],
    )
    expect(error).toBe("")
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
    await closed
  }
}

test.each([0, bytes.length, 131073])(
  "한글·분해형·보충 문자 이름으로 %i바이트와 준비한 정체를 게시한다",
  async (size) => {
    const { path, stage, command } = fixture()
    const payload = Buffer.alloc(size, bytes)
    command.splice(9, 2, hash(payload), String(size))
    let ready = ""
    await run(command, async (read, send) => {
      ready = await read()
      expect(ready).toMatch(/^READY [0-9]+:[0-9]+$/)
      send("DATA\n")
      if (size) send(payload)
      expect(await read()).toBe("PREPARED")
      send("GO\n")
      expect(await read()).toBe("DETACHED")
      send("GO\n")
      expect(await read()).toBe(ready.replace("READY", "PUBLISHED"))
      send("GO\n")
      expect(await read()).toBe("DONE")
    })
    expect(ready).toBe(`READY ${identity(path)}`)
    expect(readFileSync(path).equals(payload)).toBe(true)
    expect(() => lstatSync(stage)).toThrow(expect.objectContaining({ code: "ENOENT" }))
  },
)

function indexFixture() {
  const { root, parent, path, file } = fixture(true)
  const admin = join(root, ".git")
  mkdirSync(admin)
  const index = join(admin, "index")
  const lock = index + ".lock"
  const current = Buffer.alloc(256, 3)
  const next = Buffer.alloc(8193, 7)
  writeFileSync(index, current)
  const mtime = lstatSync(index, { bigint: true }).mtimeNs
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(identity(p))
  const command = [
    "I1",
    randomUUID(),
    encode(root),
    chain.join(","),
    identity(admin),
    encode("안쪽/" + file),
    identity(parent),
    identity(path),
    hash(original),
    identity(index),
    hash(current),
    String(mtime / 100n + 116444736000000000n),
    hash(next),
    String(next.length),
  ]
  return { command, root, admin, index, lock, current, mtime, next, path }
}

test("제품 도우미는 유효한 I1 요청도 잠금을 만들지 않고 거부한다", async () => {
  const { command, admin, index, lock, current, mtime, path } = indexFixture()
  const before = readdirSync(admin)
  const id = identity(index)
  await run(command, async (read) => expect(await read()).toBe("ERROR invalid"), 1)
  expect(existsSync(lock)).toBe(false)
  expect(readdirSync(admin)).toEqual(before)
  expect(identity(index)).toBe(id)
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(index)).toEqual(current)
  expect(readFileSync(path)).toEqual(original)
})

test("인덱스의 원래 수정 시각을 유지하고 잠금으로 확인한 파일만 한 번에 게시한다", async () => {
  const { index, lock, current, mtime, next, command, path } = indexFixture()
  let ready = ""
  await run(
    command,
    async (read, send) => {
      ready = await read()
      expect(ready).toMatch(/^READY [0-9]+:[0-9]+$/)
      expect(lstatSync(lock).size).toBe(0)
      expect(readFileSync(index)).toEqual(current)
      expect(() => writeFileSync(path, "outside")).toThrow()
      send("DATA\n")
      send(next)
      expect(await read()).toBe("PREPARED")
      expect(readFileSync(index)).toEqual(current)
      expect(() => writeFileSync(index, "outside")).toThrow()
      expect(() => renameSync(lock, lock + ".other")).toThrow()
      send("GO\n")
      expect(await read()).toBe(ready.replace("READY", "PUBLISHED"))
      expect(await read()).toBe("DONE")
    },
    0,
    indexProbe,
  )
  expect(ready).toBe("READY " + identity(index))
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(index)).toEqual(next)
  expect(readFileSync(path)).toEqual(original)
  expect(existsSync(lock)).toBe(false)
})
test.each([
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "sequencer",
  "rebase-apply",
  "rebase-merge",
  "BISECT_LOG",
  "reftable",
])("확인 뒤 저장소 작업 %s이 시작되면 원본을 유지하고 자기 잠금만 정리한다", async (marker) => {
  const { command, admin, current, index, lock, next, mtime, path } = indexFixture()
  await run(
    command,
    async (read, send) => {
      expect(await read()).toMatch(/^READY /)
      send("DATA\n")
      send(next)
      expect(await read()).toBe("PREPARED")
      writeFileSync(join(admin, marker), "진행 중")
      send("GO\n")
      expect(await read()).toBe("ERROR conflict")
    },
    1,
    indexProbe,
  )
  expect(readFileSync(index).equals(current)).toBe(true)
  expect(identity(index)).toBe(command[9])
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(path)).toEqual(original)
  expect(readFileSync(join(admin, marker), "utf8")).toBe("진행 중")
  expect(existsSync(lock)).toBe(false)
})

test("게시 허용 전 pipe EOF는 원본을 유지하고 확인한 자기 잠금만 정리한다", async () => {
  const { command, current, index, lock, next, mtime, path } = indexFixture()
  await run(
    command,
    async (read, send, stop) => {
      expect(await read()).toMatch(/^READY [0-9]+:[0-9]+$/)
      send("DATA\n")
      send(next)
      expect(await read()).toBe("PREPARED")
      stop()
      expect(await read()).toBe("ERROR io")
    },
    1,
    indexProbe,
  )
  expect(readFileSync(index).equals(current)).toBe(true)
  expect(identity(index)).toBe(command[9])
  expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
  expect(readFileSync(path)).toEqual(original)
  expect(existsSync(lock)).toBe(false)
})

test.each(["parent", "helper"] as const)(
  "게시 허용 전 %s 중단 시 후보를 원본으로 오인하지 않는다",
  async (kind) => {
    const { command, current, index, lock, next, mtime, path } = indexFixture()
    let ready = ""
    await run(
      command,
      async (read, send, stop) => {
        ready = await read()
        expect(ready).toMatch(/^READY /)
        send("DATA\n")
        send(next)
        expect(await read()).toBe("PREPARED")
        stop()
      },
      kind,
      indexProbe,
    )
    expect(readFileSync(index).equals(current)).toBe(true)
    expect(identity(index)).toBe(command[9])
    expect(lstatSync(index, { bigint: true }).mtimeNs).toBe(mtime)
    expect(readFileSync(path)).toEqual(original)
    expect(readFileSync(lock).equals(next)).toBe(true)
    expect(ready).toBe("READY " + identity(lock))
  },
)

test.each(["외부 잠금", "부모 변경", "원본 변경", "작업 파일 변경", "시각 변경"])(
  "%s이면 교체하거나 미상 잠금을 치우지 않는다",
  async (reason) => {
    const { command, current, index, lock, path } = indexFixture()
    const external = Buffer.from("외부 작업")
    if (reason === "외부 잠금") writeFileSync(lock, external)
    const foreign = reason === "외부 잠금" ? identity(lock) : null
    if (reason === "부모 변경") command[4] = identity(base)
    if (reason === "원본 변경") command[10] = hash(external)
    if (reason === "작업 파일 변경") writeFileSync(path, external)
    if (reason === "시각 변경") command[11] = "1"
    await run(command, async (read) => expect(await read()).toBe("ERROR conflict"), 1, indexProbe)
    expect(readFileSync(index).equals(current)).toBe(true)
    if (reason === "외부 잠금") {
      expect(readFileSync(lock)).toEqual(external)
      expect(identity(lock)).toBe(foreign)
    } else expect(existsSync(lock)).toBe(false)
  },
)
test("원본과 부모를 잠근 채 원본 분리·준비본 게시·원본 정리 승인을 각각 기다린다", async () => {
  const { path, parent, stage, held, command } = fixture(true)
  await run(command, async (read, send) => {
    const ready = await read()
    expect(ready).toMatch(/^READY [0-9]+:[0-9]+$/)
    expect(() => writeFileSync(path, "outside")).toThrow()
    expect(() => renameSync(parent, `${parent}-moved`)).toThrow()
    send("DATA\n")
    send(bytes)
    expect(await read()).toBe("PREPARED")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(held)).toBe(false)
    send("GO\n")
    expect(await read()).toBe("DETACHED")
    expect(existsSync(path)).toBe(false)
    expect(existsSync(held)).toBe(true)
    send("GO\n")
    expect(await read()).toBe(ready.replace("READY", "PUBLISHED"))
    expect(existsSync(held)).toBe(true)
    expect(existsSync(stage)).toBe(false)
    send("GO\n")
    expect(await read()).toBe("DONE")
  })
  expect(existsSync(held)).toBe(false)
  expect(readFileSync(path)).toEqual(bytes)
  expect(identity(path)).not.toBe(command[7])
})

test.each(["parent", "helper", "EOF"] as const)(
  "%s 중단 시 승인한 단계까지만 반영하고 중간본을 남긴다",
  async (source) => {
    for (const step of ["ready", "prepared", "detached", "published"]) {
      const { path, stage, held, command } = fixture(true)
      await run(
        command,
        async (read, send, stop) => {
          const ready = await read()
          expect(ready).toMatch(/^READY /)
          if (step !== "ready") {
            send("DATA\n")
            send(bytes)
            expect(await read()).toBe("PREPARED")
          }
          if (step === "detached" || step === "published") {
            send("GO\n")
            expect(await read()).toBe("DETACHED")
          }
          if (step === "published") {
            send("GO\n")
            expect(await read()).toBe(ready.replace("READY", "PUBLISHED"))
          }
          stop()
          if (source === "EOF") expect(await read()).toBe("ERROR io")
        },
        source === "EOF" ? 1 : source,
      )
      if (step === "detached") expect(existsSync(path)).toBe(false)
      else expect(readFileSync(path)).toEqual(step === "published" ? bytes : original)
      if (step === "published") expect(existsSync(stage)).toBe(false)
      else expect(readFileSync(stage)).toEqual(step === "ready" ? Buffer.alloc(0) : bytes)
      if (step === "detached" || step === "published") expect(readFileSync(held)).toEqual(original)
      else expect(existsSync(held)).toBe(false)
    }
  },
)

test.each(["stage", "held", "target"])(
  "%s 이름을 외부에서 선점해도 열거나 덮어쓰지 않는다",
  async (name) => {
    const { path, stage, held, command } = fixture(true)
    const external = name === "target" ? path : name === "stage" ? stage : held
    if (name === "stage") writeFileSync(external, "external", { flag: "wx" })
    await run(
      command,
      async (read, send) => {
        if (name !== "stage") {
          expect(await read()).toMatch(/^READY /)
          send("DATA\n")
          send(bytes)
          expect(await read()).toBe("PREPARED")
          if (name === "target") {
            send("GO\n")
            expect(await read()).toBe("DETACHED")
          }
          writeFileSync(external, "external", { flag: "wx" })
          send("GO\n")
        }
        expect(await read()).toBe("ERROR conflict")
      },
      1,
    )
    expect(readFileSync(external, "utf8")).toBe("external")
    expect(readFileSync(name === "target" ? held : path)).toEqual(original)
    if (name !== "stage") expect(readFileSync(stage)).toEqual(bytes)
  },
)

test("분리 직후 추가된 하드링크가 보이면 새 이름을 게시하거나 잔여물을 정리하지 않는다", async () => {
  const { path, stage, held, command } = fixture(true)
  await run(
    command,
    async (read, send) => {
      expect(await read()).toMatch(/^READY /)
      send("DATA\n")
      send(bytes)
      expect(await read()).toBe("PREPARED")
      send("GO\n")
      expect(await read()).toBe("DETACHED")
      linkSync(held, `${held}-alias`)
      send("GO\n")
      expect(await read()).toBe("ERROR unsupported")
    },
    1,
  )
  expect(existsSync(path)).toBe(false)
  expect(readFileSync(`${held}-alias`)).toEqual(original)
  expect(readFileSync(held)).toEqual(original)
  expect(readFileSync(stage)).toEqual(bytes)
})

test("정체가 같은 부모라도 정션 경로는 따라가지 않는다", async () => {
  const { root, parent, path, stage, command } = fixture(true)
  const outside = join(base, randomUUID())
  renameSync(parent, outside)
  symlinkSync(outside, join(root, "안쪽"), "junction")
  await run(
    command,
    async (read) => {
      expect(await read()).toBe("ERROR unsupported")
    },
    1,
  )
  expect(readFileSync(join(outside, basename(path)))).toEqual(original)
  expect(existsSync(join(outside, basename(stage)))).toBe(false)
})

test("같은 바이트의 대체 파일과 같은 정체의 다른 바이트를 각각 거절한다", async () => {
  const { path, stage, command } = fixture(true)
  writeFileSync(path, "edited")
  await run(
    command,
    async (read) => {
      expect(await read()).toBe("ERROR conflict")
    },
    1,
  )
  renameSync(path, `${path}-edited`)
  writeFileSync(path, original)
  await run(
    command,
    async (read) => {
      expect(await read()).toBe("ERROR conflict")
    },
    1,
  )
  expect(existsSync(stage)).toBe(false)
  expect(readFileSync(`${path}-edited`, "utf8")).toBe("edited")
  expect(readFileSync(path)).toEqual(original)
})

test.each(["wrong hash", "early GO", "wrong DATA"])(
  "%s 프로토콜 오류가 있으면 분리하지 않는다",
  async (kind) => {
    const { path, command, held } = fixture(true)
    await run(
      command,
      async (read, send) => {
        expect(await read()).toMatch(/^READY /)
        if (kind === "wrong DATA") send("GO\n")
        else if (kind === "early GO")
          send(Buffer.concat([Buffer.from("DATA\n"), bytes, Buffer.from("GO\n")]))
        else send(Buffer.concat([Buffer.from("DATA\n"), Buffer.alloc(bytes.length)]))
        expect(await read()).toBe(kind === "wrong hash" ? "ERROR conflict" : "ERROR invalid")
      },
      1,
    )
    expect(readFileSync(path)).toEqual(original)
    expect(existsSync(held)).toBe(false)
  },
)

test("경로 별칭·장치·예약 이름과 잘못된 UTF-8을 거절한다", async () => {
  const { path, stage, file, command } = fixture(true)
  for (const relative of [
    encode(`안쪽/${file.replace(".txt", ".TXT")}`),
    encode("안쪽/CON.txt"),
    encode("안쪽/../doc"),
    encode("안쪽/.git/config"),
    encode(`안쪽/${basename(stage)}`),
    encode(`안쪽/${file}:data`),
    encode("\ufeffdoc"),
    "/w==",
  ]) {
    command[4] = relative
    await run(
      command,
      async (read) => {
        expect(await read()).toMatch(/^ERROR (denied|invalid)$/)
      },
      1,
    )
  }
  expect(readFileSync(path)).toEqual(original)
  expect(existsSync(stage)).toBe(false)
})

test("준비 핸들에 추가된 하드링크로 새 바이트가 노출되기 전에 중단한다", async () => {
  const { path, stage, command } = fixture(true)
  await run(
    command,
    async (read, send) => {
      expect(await read()).toMatch(/^READY /)
      linkSync(stage, `${stage}-alias`)
      send(Buffer.concat([Buffer.from("DATA\n"), bytes]))
      expect(await read()).toBe("ERROR unsupported")
    },
    1,
  )
  expect(readFileSync(`${stage}-alias`)).toEqual(Buffer.alloc(0))
  expect(readFileSync(path)).toEqual(original)
})

test("분리 직전 상위 폴더가 다른 저장소가 되면 기존 이름을 유지한다", async () => {
  const { path, parent, stage, held, command } = fixture(true)
  await run(
    command,
    async (read, send) => {
      expect(await read()).toMatch(/^READY /)
      send("DATA\n")
      send(bytes)
      expect(await read()).toBe("PREPARED")
      mkdirSync(join(parent, ".git"))
      send("GO\n")
      expect(await read()).toBe("ERROR conflict")
    },
    1,
  )
  expect(readFileSync(path)).toEqual(original)
  expect(readFileSync(stage)).toEqual(bytes)
  expect(existsSync(held)).toBe(false)
})

test.each(["ADS", "ACL", "readonly", "hardlink"])(
  "%s 메타데이터를 잃을 수 있으면 준비 파일도 만들지 않는다",
  async (kind) => {
    const { path, stage, held, command } = fixture(true)
    if (kind === "ADS") writeFileSync(`${path}:Zone.Identifier`, "zone")
    if (kind === "ACL")
      execFileSync(
        join(process.env.SystemRoot as string, "System32", "icacls.exe"),
        [path, "/inheritance:d"],
        { cwd: base, windowsHide: true },
      )
    if (kind === "readonly") chmodSync(path, 0o444)
    if (kind === "hardlink") linkSync(path, `${path}-alias`)
    await run(
      command,
      async (read) => {
        expect(await read()).toBe("ERROR unsupported")
      },
      1,
    )
    expect(readFileSync(path)).toEqual(original)
    if (kind === "ADS") expect(readFileSync(`${path}:Zone.Identifier`, "utf8")).toBe("zone")
    expect(existsSync(stage)).toBe(false)
    expect(existsSync(held)).toBe(false)
  },
)

test("삭제는 비어 있는 바이트와 구분하며 마지막 승인까지 분리본을 보존한다", async () => {
  const { path, stage, held, command } = fixture(true)
  command.splice(9, 2, "-", "0")
  await run(command, async (read, send) => {
    expect(await read()).toBe("READY -")
    send("DATA\n")
    expect(await read()).toBe("PREPARED")
    send("GO\n")
    expect(await read()).toBe("DETACHED")
    send("GO\n")
    expect(await read()).toBe("PUBLISHED -")
    expect(existsSync(held)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(stage)).toBe(false)
    send("GO\n")
    expect(await read()).toBe("DONE")
  })
  expect(existsSync(held)).toBe(false)
})

function detached(contents = original) {
  const state = fixture()
  writeFileSync(state.held, contents)
  state.command[1] = "reattach"
  state.command.splice(7, 4, identity(state.held), hash(contents), "-", "0")
  return state
}

async function prepareReturn(read: () => Promise<string>, send: (line: string) => void) {
  expect(await read()).toBe("READY -")
  send("DATA\n")
  expect(await read()).toBe("PREPARED")
}

async function rejectReturn(command: string[], code: string) {
  await run(
    command,
    async (read) => {
      expect(await read()).toBe(`ERROR ${code}`)
    },
    1,
  )
}

test.each(["교체", "삭제"])(
  "%s 중 분리된 원본은 복귀 승인 후에만 원래 이름으로 돌아오고 준비본은 건드리지 않는다",
  async (intent) => {
    const { path, stage, held, command } = fixture(true)
    if (intent === "삭제") command.splice(9, 2, "-", "0")
    await run(
      command,
      async (read, send, stop) => {
        const ready = await read()
        if (intent === "교체") expect(ready).toMatch(/^READY \d+:\d+$/)
        else expect(ready).toBe("READY -")
        send("DATA\n")
        if (intent === "교체") send(bytes)
        expect(await read()).toBe("PREPARED")
        send("GO\n")
        expect(await read()).toBe("DETACHED")
        stop()
      },
      intent === "교체" ? "helper" : "parent",
    )
    const staged = intent === "교체" ? identity(stage) : null
    command[1] = "reattach"
    command.splice(9, 2, "-", "0")
    await run(command, async (read, send) => {
      await prepareReturn(read, send)
      expect(existsSync(path)).toBe(false)
      expect(() => writeFileSync(held, "outside")).toThrow()
      send("GO\n")
      expect(await read()).toBe("DONE")
    })
    await rejectReturn(command, "conflict")
    expect(identity(path)).toBe(command[7])
    expect(readFileSync(path)).toEqual(original)
    expect(existsSync(held)).toBe(false)
    if (staged) {
      expect(identity(stage)).toBe(staged)
      expect(readFileSync(stage)).toEqual(bytes)
    } else expect(existsSync(stage)).toBe(false)
  },
)

test("복귀 의도·부모·원본 정체·바이트가 다르면 승인 요청 전에 거부한다", async () => {
  const { path, held, command, parent } = detached()
  const other = join(parent, "other")
  writeFileSync(other, original)
  await rejectReturn(command.with(2, randomUUID()), "conflict")
  await rejectReturn(command.with(6, identity(other)), "conflict")
  await rejectReturn(command.with(7, identity(other)), "conflict")
  writeFileSync(held, bytes)
  await rejectReturn(command, "conflict")
  expect(identity(held)).toBe(command[7])
  expect(readFileSync(held)).toEqual(bytes)
  expect(readFileSync(other)).toEqual(original)
  expect(existsSync(path)).toBe(false)
})

test("원본 없는 복귀·새 바이트·예약된 복귀 이름을 거부한다", async () => {
  const { path, stage, held, command } = detached()
  await rejectReturn(command.with(7, "-").with(8, "-"), "invalid")
  await rejectReturn(command.with(9, hash(Buffer.alloc(0))), "invalid")
  await rejectReturn(command.with(10, "1"), "invalid")
  await rejectReturn(command.with(4, encode(`안쪽/${basename(stage)}`)), "denied")
  expect(existsSync(path)).toBe(false)
  expect(existsSync(stage)).toBe(false)
  expect(readFileSync(held)).toEqual(original)
})

test.each(["선점", "승인 직전 선점", "하드링크", "추가 데이터"])(
  "복귀 시 %s 경합 또는 오류가 있으면 원본과 외부본을 그대로 보존한다",
  async (collision) => {
    const { path, held, command } = detached()
    const alias = `${held}-alias`
    if (collision === "선점") writeFileSync(path, bytes)
    await run(
      command,
      async (read, send) => {
        if (collision !== "선점") {
          await prepareReturn(read, send)
          if (collision === "승인 직전 선점") writeFileSync(path, bytes, { flag: "wx" })
          if (collision === "하드링크") linkSync(held, alias)
          send(collision === "추가 데이터" ? "GO\nextra" : "GO\n")
        }
        if (collision === "하드링크") expect(await read()).toBe("ERROR unsupported")
        else if (collision === "추가 데이터") expect(await read()).toBe("ERROR invalid")
        else expect(await read()).toBe("ERROR conflict")
      },
      1,
    )
    expect(identity(held)).toBe(command[7])
    expect(readFileSync(held)).toEqual(original)
    if (collision.endsWith("선점")) expect(readFileSync(path)).toEqual(bytes)
    else expect(existsSync(path)).toBe(false)
    if (collision === "하드링크") expect(readFileSync(alias)).toEqual(original)
  },
)

test.each(["parent", "helper"] as const)(
  "복귀 승인 전에는 중복 요청을 거부하고 %s 종료 시 분리본을 남긴다",
  async (source) => {
    const { command, path, held } = detached()
    await run(
      command,
      async (read, send, stop) => {
        await prepareReturn(read, send)
        await rejectReturn(command, "conflict")
        stop()
      },
      source,
    )
    expect(existsSync(path)).toBe(false)
    expect(identity(held)).toBe(command[7])
    expect(readFileSync(held)).toEqual(original)
  },
)

async function returned(parent: string, file: string) {
  for await (const event of watch(parent, { signal: AbortSignal.timeout(3000) })) {
    if (event.filename === file) return
  }
  throw new Error("복귀 전 감시 종료")
}

test.each(["parent", "helper", "hardlink"] as const)(
  "복귀 이름 변경 직후 %s 중단·경합 시 원본을 되돌려 놓고 준비본을 보존한다",
  async (source) => {
    // 이름 변경을 직접 관찰하고, 도우미가 검증을 끝내기 전에 해당 지점에서 중단한다.
    const { command, parent, file, path, held, stage } = detached(
      Buffer.alloc(16 * 1024 * 1024, bytes),
    )
    writeFileSync(stage, bytes)
    const alias = `${path}-alias`
    await run(
      command,
      async (read, send, stop) => {
        await prepareReturn(read, send)
        const renamed = returned(parent, file)
        send("GO\n")
        await renamed
        expect(await read()).toBe("RENAMED")
        if (source !== "hardlink") return stop()
        linkSync(path, alias)
        send("GO\n")
        expect(await read()).toBe("ERROR unsupported")
      },
      source === "hardlink" ? 1 : source,
      interrupted,
    )
    expect(existsSync(held)).toBe(false)
    expect(identity(path)).toBe(command[7])
    expect(hash(readFileSync(path))).toBe(command[8])
    if (source === "hardlink") expect(identity(alias)).toBe(command[7])
    expect(readFileSync(stage)).toEqual(bytes)
  },
)

test("중단 후 정확한 의도와 원본의 정체·내용을 확인한 분리본만 정리한다", async () => {
  const { path, held, command } = fixture(true)
  command[1] = "clean"
  command.splice(9, 2, "-", "0")
  await run(
    command,
    async (read) => {
      expect(await read()).toBe("ERROR denied")
    },
    1,
  )
  renameSync(path, held)
  command[4] = encode(`안쪽/${basename(held)}`)
  const wrong = [...command]
  wrong[2] = randomUUID()
  await run(
    wrong,
    async (read) => {
      expect(await read()).toBe("ERROR denied")
    },
    1,
  )
  writeFileSync(held, "edited")
  await run(
    command,
    async (read) => {
      expect(await read()).toBe("ERROR conflict")
    },
    1,
  )
  expect(readFileSync(held, "utf8")).toBe("edited")
  writeFileSync(held, original)
  await run(command, async (read, send) => {
    expect(await read()).toBe("READY -")
    send("DATA\n")
    expect(await read()).toBe("PREPARED")
    expect(existsSync(held)).toBe(true)
    send("GO\n")
    expect(await read()).toBe("DONE")
  })
  expect(existsSync(held)).toBe(false)
})
