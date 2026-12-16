import { execFileSync, spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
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
  watch,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { createInterface } from "node:readline"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

let base: string
let helper: string
let afterRename: string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-publish-"))
  const output = join(base, "bin")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output], { windowsHide: true })
  helper = join(output, "mutation.exe")
  const fault = join(base, "fault")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", fault, "--fault-rename"], {
    windowsHide: true,
  })
  afterRename = join(fault, "mutation.exe")
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 4 })
})

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}

const bytes = Buffer.from("ff00efbbbf0d0a", "hex")
const other = Buffer.alloc(bytes.length, 42)

const altered = ["objects", "staging", "file", "protected", "mixed"] as const
type Inheritance = "legacy" | (typeof altered)[number]

// 격리한 시험 폴더만 사용한다. 권한은 생성할 때 지정하고, 섞인 형식에는
// 전용 임시 부모에서 자동 상속받은 자식을 그대로 이동해 쓴다.
function prepareInheritance() {
  const kinds: Inheritance[] = ["legacy", ...altered]
  const script = `$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function New-Private([string]$path,[string]$policy) {
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetSecurityDescriptorSddlForm($policy)
  [void][IO.Directory]::CreateDirectory($path,$acl)
}
function Assert-Access($acl,$expected) {
  $section=[Security.AccessControl.AccessControlSections]::Access
  $actual=$acl.GetSecurityDescriptorSddlForm($section)
  $policy=[Security.AccessControl.RawSecurityDescriptor]::new($expected)
  if($actual -cne $policy.GetSddlForm($section)) {
    $flags=[Security.AccessControl.RawSecurityDescriptor]::new($actual).ControlFlags
    throw "ACL mismatch: $kind ($flags)"
  }
}
$private='D:P(A;OICI;FA;;;'+$sid+')'
foreach($kind in $env:CASES.Split(',')) {
  $data=[IO.Path]::Combine($env:FIXTURE_ROOT,$kind,'사용자 자료')
  New-Private $data $private
  Assert-Access ([IO.Directory]::GetAccessControl($data)) $private
  $objects=$data+'\\checkpoint-objects'
  $staging=$data+'\\checkpoint-staging'
  $extra='D:(A;OICI;FA;;;'+$sid+')(A;OICI;FR;;;SY)'
  $extraAcl='D:(A;OICI;FR;;;SY)(A;OICIID;FA;;;'+$sid+')'
  switch($kind){
    'objects' {
      New-Private $objects $extra
      Assert-Access ([IO.Directory]::GetAccessControl($objects)) $extraAcl
    }
    'staging' {
      New-Private $staging $extra
      Assert-Access ([IO.Directory]::GetAccessControl($staging)) $extraAcl
    }
    'protected' {
      New-Private $objects $private
      Assert-Access ([IO.Directory]::GetAccessControl($objects)) $private
    }
    'mixed' {
      $modern=$data+'-auto'
      New-Private $modern $private
      $acl=[IO.Directory]::GetAccessControl($modern)
      $acl.SetAccessRuleProtection($true,$true)
      [IO.Directory]::SetAccessControl($modern,$acl)
      [void][IO.Directory]::CreateDirectory($modern+'\\sub')
      [IO.Directory]::Move($modern+'\\sub',$objects)
      Assert-Access ([IO.Directory]::GetAccessControl($objects)) ('D:AI(A;OICIID;FA;;;'+$sid+')')
    }
    'file' {
      [void][IO.Directory]::CreateDirectory($staging)
      Assert-Access ([IO.Directory]::GetAccessControl($staging)) ('D:(A;OICIID;FA;;;'+$sid+')')
      $acl=[Security.AccessControl.FileSecurity]::new()
      $acl.SetSecurityDescriptorSddlForm('D:(A;;FA;;;'+$sid+')(A;;FR;;;SY)')
      [IO.File]::Create($staging+'\\test',4096,[IO.FileOptions]::None,$acl).Dispose()
      Assert-Access ([IO.File]::GetAccessControl($staging+'\\test')) ('D:(A;;FR;;;SY)(A;ID;FA;;;'+$sid+')')
    }
  }
  Write-Output $kind
}`
  const ready = execFileSync(
    join(
      process.env.SystemRoot as string,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    ["-NonInteractive", "-NoProfile", "-Command", script],
    {
      cwd: base,
      env: { SystemRoot: process.env.SystemRoot, FIXTURE_ROOT: base, CASES: kinds.join(",") },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    },
  )
  expect(ready.trim().split(/\r?\n/)).toEqual(kinds)
}

function fixture(payload = bytes, rights?: Inheritance) {
  const root = rights ? join(base, rights) : mkdtempSync(join(base, "보호-"))
  const data = join(root, "사용자 자료")
  const staging = join(data, "checkpoint-staging")
  const objects = join(data, "checkpoint-objects")

  mkdirSync(staging, { recursive: true })
  mkdirSync(objects, { recursive: true })
  let parent = data.slice(0, 3)
  const chain = data
    .slice(3)
    .split(sep)
    .map((part) => {
      parent = join(parent, part)
      return identity(parent)
    })
  const prefix = [
    "P1",
    Buffer.from(data).toString("base64"),
    chain.join(","),
    identity(staging),
    identity(objects),
  ]
  const digest = hash("sha256", payload)
  const dest = join(objects, digest)
  function prepare(size = payload.length) {
    const uuid = randomUUID()
    const file = join(staging, `${digest}.${uuid}.tmp`)
    if (rights === "file") renameSync(join(staging, "test"), file)
    writeFileSync(file, payload, { flag: rights === "file" ? "r+" : "wx", flush: true })
    const id = identity(file)
    return { file, id, command: [...prefix, uuid, digest, size, id].join(" ") }
  }
  function intact(file: string, id: string) {
    expect(identity(file)).toBe(id)
    expect(lstatSync(file).nlink).toBe(1)
    expect(hash("sha256", readFileSync(file))).toBe(digest)
  }
  return { root, data, staging, objects, digest, dest, prepare, intact }
}

// 부모만 강제 종료한다. 상위 프로세스가 입력을 유지하므로 EOF로는 통과할 수 없다.
const owner = `require("node:child_process").spawn(process.argv[1],[],{stdio:"inherit",windowsHide:true})`
const grandparent = `
const parent = require("node:child_process").spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{
  stdio:["inherit","pipe","inherit"],windowsHide:true
})
parent.stdout.pipe(process.stdout)
process.once("message",()=>parent.kill())
parent.once("close",(_code,signal)=>process.exit(signal==="SIGTERM"?0:1))
`

type Session = { read: () => Promise<string>; send: (line: string) => void; stop: () => void }
async function run(
  body: (session: Session) => Promise<void>,
  exit: 0 | 1 | "helper" | "parent" | "EOF" = 0,
  executable = helper,
) {
  const options = {
    cwd: base,
    windowsHide: true,
    timeout: 3500,
    env: { SystemRoot: process.env.SystemRoot },
  }
  const child =
    exit === "parent"
      ? spawn(process.execPath, ["-e", grandparent, owner, executable], {
          ...options,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        })
      : spawn(executable, [], options)
  const closed = once(child, "close")
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) throw new Error("테스트 파이프 연결 실패")
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]()
  let error = ""
  stderr.on("data", (chunk) => {
    error += chunk
  })
  try {
    await once(child, "spawn")
    await body({
      read: async () => {
        const line = await lines.next()
        if (line.done) throw new Error("응답 전 종료")
        return line.value
      },
      send: (line) => stdin.write(`${line}\n`),
      stop: () => {
        if (exit === "parent") child.send("kill")
        else if (exit === "helper") expect(child.kill()).toBe(true)
        else stdin.end()
      },
    })
    expect((await lines.next()).done).toBe(true)
    const code = exit === "EOF" ? 1 : exit === "parent" ? 0 : exit
    expect(await closed).toEqual(exit === "helper" ? [null, "SIGTERM"] : [code, null])
    expect(error).toBe("")
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  }
}

async function publish({ send, read }: Session, expected: string) {
  send("GO")
  expect(await read()).toBe(`PUBLISHED ${expected}`)
  send("GO")
  expect(await read()).toBe("OK")
}

async function quit({ send, read }: Session) {
  send("QUIT")
  expect(await read()).toBe("DONE")
}

test.each([
  ["helper", "staged"],
  ["helper", "READY"],
  ["parent", "READY"],
  ["EOF", "READY"],
  ["helper", "rename"],
  ["parent", "rename"],
  ["helper", "PUBLISHED"],
  ["parent", "PUBLISHED"],
  ["EOF", "PUBLISHED"],
] as const)("%s 종료(%s) 후 임시본을 버리지 않고 같은 내용을 다시 보호한다", async (exit, step) => {
  const renamed = step === "rename" || step === "PUBLISHED"
  const { staging, objects, digest, dest, prepare, intact } = fixture(
    step === "rename" ? Buffer.alloc(16 * 1024 * 1024, bytes) : bytes,
  )
  const first = prepare()
  await run(
    async ({ read, send, stop }) => {
      if (step === "staged") return stop()
      send(first.command)
      expect(await read()).toBe("READY")
      if (step === "rename") {
        // 이름 변경 직후 멈춘 시험판에서 디스크 알림까지 확인한 뒤 재검증 전에 끝낸다.
        const watcher = watch(objects)
        try {
          const changed = once(watcher, "change", { signal: AbortSignal.timeout(3000) })
          send("GO")
          expect(await read()).toBe("RENAMED")
          expect(await changed).toEqual(["rename", digest])
          stop()
        } finally {
          watcher.close()
        }
        return
      }
      if (step === "PUBLISHED") {
        send("GO")
        expect(await read()).toBe(`PUBLISHED ${first.id}`)
      }
      stop()
      if (exit === "EOF") expect(await read()).toBe("ERROR io")
    },
    exit,
    step === "rename" ? afterRename : helper,
  )
  const remaining = renamed ? [] : [basename(first.file)]
  expect(readdirSync(staging)).toEqual(remaining)
  expect(readdirSync(objects)).toEqual(renamed ? [digest] : [])
  intact(renamed ? dest : first.file, first.id)

  const fresh = prepare()
  const winner = renamed ? first.id : fresh.id
  await run(async (session) => {
    session.send(fresh.command)
    expect(await session.read()).toBe("READY")
    await publish(session, winner)
    await quit(session)
  })
  expect(readdirSync(objects)).toEqual([digest])
  expect(readdirSync(staging)).toEqual(remaining)
  intact(dest, winner)
  if (!renamed) intact(first.file, first.id)
})

test("두 도우미가 같은 해시를 동시에 준비해도 먼저 게시한 단일 객체를 재사용한다", async () => {
  const { staging, objects, digest, dest, prepare, intact } = fixture()
  const first = prepare()
  const second = prepare()
  await run(async (a) => {
    a.send(first.command)
    expect(await a.read()).toBe("READY")
    await run(async (b) => {
      b.send(second.command)
      expect(await b.read()).toBe("READY")
      const receipts = await Promise.all(
        [a, b].map(async ({ send, read }) => {
          send("GO")
          const status = await read()
          expect([`PUBLISHED ${first.id}`, `PUBLISHED ${second.id}`]).toContain(status)
          send("GO")
          expect(await read()).toBe("OK")
          return status
        }),
      )
      const winner = identity(dest)
      expect(receipts).toEqual([`PUBLISHED ${winner}`, `PUBLISHED ${winner}`])
      intact(dest, winner)
      await quit(b)
    })
    await quit(a)
  })
  expect(readdirSync(staging)).toEqual([])
  expect(readdirSync(objects)).toEqual([digest])
})

test("승인 사이에는 양쪽 부모와 파일을 고정하고 OK 직후에는 잠금을 해제한다", async () => {
  const { root, data, staging, objects, dest, prepare, intact } = fixture()
  const { file, id, command } = prepare()
  await run(async ({ read, send }) => {
    send(command)
    expect(await read()).toBe("READY")
    for (const path of [root, data, staging, objects, file]) {
      expect(() => renameSync(path, `${path}-moved`)).toThrow()
    }
    expect(() => writeFileSync(file, other)).toThrow()
    send("GO")
    expect(await read()).toBe(`PUBLISHED ${id}`)
    expect(() => writeFileSync(dest, other)).toThrow()
    expect(() => renameSync(staging, `${staging}-moved`)).toThrow()
    send("GO")
    expect(await read()).toBe("OK")
    intact(dest, id)
    renameSync(root, `${root}-moved`)
    send("QUIT")
    expect(await read()).toBe("DONE")
  })
})

const rejected = /^ERROR (conflict|unsupported|denied)$/
async function rejectBeforeReady(command: string) {
  await run(async ({ read, send }) => {
    send(command)
    expect(await read()).toMatch(rejected)
  }, 1)
}

function tamper(path: string, kind: string) {
  if (kind === "ADS") writeFileSync(`${path}:Zone.Identifier`, "zone")
  if (kind === "ACL")
    execFileSync(
      join(process.env.SystemRoot as string, "System32", "icacls.exe"),
      [path, "/inheritance:d"],
      { cwd: base, windowsHide: true },
    )
  if (kind === "hardlink") linkSync(path, `${path}-alias`)
}

describe("실제 상속 권한으로 게시", () => {
  beforeAll(prepareInheritance, 35000)

  test("기존 방식으로 권한을 상속한 폴더의 파일도 단일 객체로 게시한다", async () => {
    const { dest, prepare, intact } = fixture(bytes, "legacy")
    const first = prepare()
    await run(async (session) => {
      session.send(first.command)
      expect(await session.read()).toBe("READY")
      await publish(session, first.id)
      await quit(session)
    })
    intact(dest, first.id)
  }, 20000)

  test.each(altered)(
    "기존 상속에 다른 권한을 섞으면(%s) 원본을 남기고 거절한다",
    async (kind) => {
      const { objects, prepare, intact } = fixture(bytes, kind)
      const next = prepare()
      await rejectBeforeReady(next.command)
      expect(readdirSync(objects)).toEqual([])
      intact(next.file, next.id)
    },
    20000,
  )
})
function preserved(path: string, kind: string, id: string) {
  expect(identity(path)).toBe(id)
  expect(readFileSync(path)).toEqual(kind === "hash" ? other : bytes)
  if (kind === "ADS") expect(readFileSync(`${path}:Zone.Identifier`, "utf8")).toBe("zone")
  if (kind === "hardlink") {
    expect(lstatSync(path).nlink).toBe(2)
    expect(identity(`${path}-alias`)).toBe(id)
  }
}

test.each(["identity", "hash", "size", "hardlink", "ADS", "ACL", "junction"])(
  "준비 파일의 %s 불일치 시 승인 전에 멈추고 기존 자료를 보존한다",
  async (kind) => {
    const { objects, prepare, intact } = fixture()
    const { file, command, id } = prepare(kind === "size" ? bytes.length + 1 : bytes.length)
    const saved = `${file}-saved`
    if (kind === "identity" || kind === "junction") {
      renameSync(file, saved)
      if (kind === "identity") writeFileSync(file, bytes, { flag: "wx" })
      else symlinkSync(objects, file, "junction")
    } else if (kind === "hash") writeFileSync(file, other)
    else tamper(file, kind)
    const current = identity(file)
    await rejectBeforeReady(command)
    expect(readdirSync(objects)).toEqual([])
    if (kind === "identity" || kind === "junction") intact(saved, id)
    if (kind === "junction") {
      expect(identity(file)).toBe(current)
      expect(lstatSync(file).isSymbolicLink()).toBe(true)
    } else preserved(file, kind, current)
  },
)

test.each(["staging", "objects", "root"] as const)(
  "%s 폴더만 바뀌고 준비 파일의 정체가 같아도 거절한다",
  async (name) => {
    const state = fixture()
    const { file, command, id } = state.prepare()
    const path = state[name]
    const moved = `${path}-moved`
    renameSync(path, moved)
    mkdirSync(path)
    if (name === "staging") renameSync(join(moved, basename(file)), file)
    if (name === "root") renameSync(join(moved, basename(state.data)), state.data)
    await rejectBeforeReady(command)
    expect(readdirSync(state.objects)).toEqual([])
    state.intact(file, id)
  },
)

test.each(["staging", "objects", "data"] as const)(
  "%s 경로가 같은 정체를 가리키는 정션으로 바뀌면 거절한다",
  async (name) => {
    const state = fixture()
    const { file, command, id } = state.prepare()
    const path = state[name]
    renameSync(path, `${path}-moved`)
    symlinkSync(`${path}-moved`, path, "junction")
    await rejectBeforeReady(command)
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(readdirSync(state.objects)).toEqual([])
    state.intact(file, id)
  },
)

test.each(["hash", "directory", "junction", "hardlink", "ADS", "ACL"])(
  "승인 직전 %s 선점 시 기존 이름과 준비 파일을 모두 보존한다",
  async (kind) => {
    const { root, objects, digest, dest, prepare, intact } = fixture()
    const { file, id, command } = prepare()
    const outside = join(root, "외부")
    let occupant = ""
    await run(async ({ read, send }) => {
      send(command)
      expect(await read()).toBe("READY")
      if (kind === "directory") mkdirSync(dest)
      else if (kind === "junction") {
        mkdirSync(outside)
        writeFileSync(join(outside, "원본"), other)
        symlinkSync(outside, dest, "junction")
      } else {
        writeFileSync(dest, kind === "hash" ? other : bytes, { flag: "wx" })
        tamper(dest, kind)
      }
      occupant = identity(dest)
      send("GO")
      expect(await read()).toMatch(rejected)
    }, 1)
    intact(file, id)
    expect(identity(dest)).toBe(occupant)
    if (kind === "directory") expect(readdirSync(dest)).toEqual([])
    else if (kind === "junction") {
      expect(lstatSync(dest).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(outside, "원본"))).toEqual(other)
    } else preserved(dest, kind, occupant)
    const names = kind === "hardlink" ? [digest, `${digest}-alias`] : [digest]
    expect(readdirSync(objects).sort()).toEqual(names)
  },
)

test.each(["READY", "PUBLISHED"])("%s 이후 생긴 추가 링크를 재검사하고 중단한다", async (step) => {
  const { objects, staging, dest, prepare } = fixture()
  const { command, file, id } = prepare()
  const path = step === "READY" ? file : dest
  await run(async ({ send, read }) => {
    send(command)
    expect(await read()).toBe("READY")
    if (step === "PUBLISHED") {
      send("GO")
      expect(await read()).toBe(`PUBLISHED ${id}`)
    }
    tamper(path, "hardlink")
    send("GO")
    expect(await read()).toMatch(rejected)
  }, 1)
  preserved(path, "hardlink", id)
  expect(readdirSync(step === "READY" ? objects : staging)).toEqual([])
})

test("첫 승인에 다음 승인까지 미리 보내면 게시하지 않는다", async () => {
  const { objects, prepare, intact } = fixture()
  const { command, file, id } = prepare()
  await run(async ({ read, send }) => {
    send(command)
    expect(await read()).toBe("READY")
    send("GO\nGO")
    expect(await read()).toBe("ERROR invalid")
  }, 1)
  intact(file, id)
  expect(readdirSync(objects)).toEqual([])
})
