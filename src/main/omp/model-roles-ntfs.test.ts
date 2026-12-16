import { spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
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
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { isDeepStrictEqual } from "node:util"
import { expect, onTestFinished, test } from "vitest"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { type Mutation, mutate, type Phase } from "../protection/mutation"
import { objectHelper } from "../protection/object-helper.fixture"
import { modelRoleCandidate, readRecordedRoles } from "./model-roles"
import { readProfile } from "./profile"

const alpha = { provider: "local", id: "alpha" }
const beta = { provider: "local", id: "beta" }
const models = [
  { ...alpha, name: "같은 이름", reasoning: false },
  { ...beta, name: "같은 이름", reasoning: true },
  { ...beta, provider: "other", name: "같은 이름", reasoning: true },
]
const original = "modelRoles:\n  plan: local/alpha\n"
const expectedPlan = Buffer.from("modelRoles:\n  plan: local/beta:low\n")

function file(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return { identity: `${dev}:${ino}`, bytes: readFileSync(path) }
}

// 소유자와 DACL은 같은 관찰 프로세스 안에서만 비교하고 참·거짓만 전달한다.
const observer = `
$ErrorActionPreference = 'Stop'
$file = $env:TARGET
$kind = $env:CASE
$sid = [Security.Principal.SecurityIdentifier]
$acl = [IO.File]::GetAccessControl($file)
if ($kind -eq 'hidden') {
  [IO.File]::SetAttributes($file, [IO.File]::GetAttributes($file) -bor [IO.FileAttributes]::Hidden)
}
if ($kind -eq 'explicit') {
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($acl.GetOwner($sid), 'ReadAttributes', 'Allow')
  $acl.AddAccessRule($rule)
  [IO.File]::SetAccessControl($file, $acl)
}
if ($kind -eq 'protected') {
  $acl.SetAccessRuleProtection($true, $true)
  [IO.File]::SetAccessControl($file, $acl)
}
$before = [IO.File]::GetAccessControl($file)
$hidden = [IO.File]::GetAttributes($file).HasFlag([IO.FileAttributes]::Hidden)
$explicit = $before.GetAccessRules($true, $false, $sid).Count -gt 0
[Console]::WriteLine(($hidden -eq ($kind -eq 'hidden')) -and
  ($explicit -eq ($kind -in 'explicit','protected')) -and
  ($before.AreAccessRulesProtected -eq ($kind -eq 'protected')))
if ([Console]::ReadLine() -ne 'check') { exit 1 }
$after = [IO.File]::GetAccessControl($file)
[Console]::WriteLine($before.GetOwner($sid).Equals($after.GetOwner($sid)))
[Console]::WriteLine($before.GetSecurityDescriptorSddlForm('Access') -ceq $after.GetSecurityDescriptorSddlForm('Access'))
[Console]::WriteLine($hidden -eq [IO.File]::GetAttributes($file).HasFlag([IO.FileAttributes]::Hidden))
`

async function observe(
  dir: string,
  target: string,
  kind: "plain" | "hidden" | "explicit" | "protected",
  attempt: () => Promise<void>,
) {
  const windows = process.env.SystemRoot as string
  const started = performance.now()
  const child = spawn(
    join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", observer],
    {
      cwd: dir,
      env: {
        SystemRoot: windows,
        WINDIR: windows,
        USERPROFILE: dir,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        HOMEDRIVE: "",
        HOMEPATH: "",
        TEMP: dir,
        TMP: dir,
        TARGET: target,
        CASE: kind,
      },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      timeout: 10_000,
    },
  )
  const closed = Promise.withResolvers<void>()
  let failed = false
  child.once("error", () => {
    failed = true
  })
  child.stdin.once("error", () => {
    failed = true
  })
  child.once("close", () => closed.resolve())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  function fail(label: string, cause: string): never {
    throw new Error(`NTFS ${label}: ${cause} (${Math.round(performance.now() - started)}ms)`)
  }
  async function check(label: string) {
    const line = await lines.next()
    if (line.done) {
      await closed.promise
      if (child.killed) fail(label, "기한 초과")
      if (failed || child.exitCode !== 0 || child.signalCode) fail(label, "응답 없이 비정상 종료")
      fail(label, "응답 없음")
    }
    if (line.value !== "True") fail(label, line.value === "False" ? "불일치" : "응답 형식 오류")
  }
  try {
    await check("시험 조건")
    await attempt()
    child.stdin.write("check\n")
    for (const label of ["소유자", "DACL", "숨김 속성"]) await check(label)
    await closed.promise
    if (child.killed) fail("종료", "기한 초과")
    if (failed || child.exitCode !== 0 || child.signalCode) fail("종료", "비정상 종료")
  } finally {
    child.stdin.end()
    await closed.promise
  }
}

function isolated() {
  const work: Promise<void>[] = []
  function temporary(prefix: string) {
    const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix))
    onTestFinished(async () => {
      // 시간 제한 뒤에도 관찰자와 파일 교체가 끝나기 전에는 어느 경로도 지우지 않는다.
      await Promise.allSettled(work)
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    })
    return dir
  }
  function checkSecurity(
    target: string,
    kind: "plain" | "hidden" | "explicit" | "protected",
    attempt: () => Promise<void>,
  ) {
    const observing = observe(temporary("desktop-observer-"), target, kind, attempt)
    work.push(observing)
    return observing
  }
  const base = temporary("desktop-roles-")
  const home = join(base, "합성 홈")
  const cwd = join(base, "합성 작업")
  const env = { HOME: home, USERPROFILE: home }
  const global = join(home, ".omp", "agent")
  const project = join(cwd, ".omp")
  mkdirSync(global, { recursive: true })
  mkdirSync(project, { recursive: true })
  const globalFile = join(global, "config.yml")
  const projectFile = join(project, "config.yml")
  writeFileSync(globalFile, original)
  writeFileSync(projectFile, original)

  const session = { scope: "project" as "global" | "project", choice: { models: [...models] } }
  const profile = () => readProfile(cwd, env)
  const read = (fingerprint: string) =>
    readRecordedRoles(cwd, fingerprint, session.choice.models, env)

  function review() {
    const { scope, choice } = session
    const catalog = structuredClone(choice.models)
    const { fingerprint, chatSafe } = profile()
    const recorded = read(fingerprint)
    if (!chatSafe || !existsSync(globalFile) || !existsSync(projectFile))
      throw new DesktopError("unsupported")
    const layers = { global: file(globalFile), project: file(projectFile) }
    const previous = layers[scope]
    if (previous.bytes.at(-1) !== 10) throw new DesktopError("unsupported")
    const bytes = modelRoleCandidate(
      { global: { configYml: layers.global.bytes }, project: { configYml: layers.project.bytes } },
      scope,
      "plan",
      { ...beta, thinking: "low" },
      choice.models,
    )
    const root = inspectRoot(scope === "project" ? cwd : home)
    const parent = inspectRoot(scope === "project" ? project : global)
    const other = scope === "project" ? layers.global : layers.project
    const owners = [
      root,
      parent,
      inspectRoot(scope === "project" ? home : cwd),
      inspectRoot(scope === "project" ? global : project),
    ]
    const request: Mutation = {
      kind: "write",
      id: randomUUID(),
      root: root.displayPath,
      rootIdentity: root.identity,
      parentIdentity: parent.identity,
      relativePath: scope === "project" ? ".omp/config.yml" : ".omp/agent/config.yml",
      previous: { identity: previous.identity, sha256: hash("sha256", previous.bytes) },
      next: { bytes, sha256: hash("sha256", bytes) },
    }
    const phases: Phase[] = []
    function verifyAuthority() {
      if (
        session.choice !== choice ||
        session.scope !== scope ||
        !isDeepStrictEqual(choice.models, catalog)
      )
        throw new DesktopError("stale")
      for (const { displayPath, identity } of owners) {
        if (inspectRoot(displayPath).identity !== identity) throw new DesktopError("conflict")
      }
    }
    async function publish(during?: (phase: Phase) => void) {
      read(fingerprint)
      verifyAuthority()
      for (const dir of [global, project]) {
        if (readdirSync(dir).some((name) => /^\.omp-desktop-.*\.(stage|held)$/i.test(name)))
          throw new DesktopError("conflict")
      }
      await mutate(objectHelper, request, async (phase) => {
        phases.push(phase)
        during?.(phase)
        // T10이 대상을 독점하는 동안 전체 프로필은 열 수 없다. 반대 층만 별도 대조한다.
        verifyAuthority()
        const current = file(scope === "project" ? globalFile : projectFile)
        if (other.identity !== current.identity || !other.bytes.equals(current.bytes))
          throw new DesktopError("conflict")
      })
    }
    return { recorded, fingerprint, publish, phases, request }
  }
  return {
    home,
    cwd,
    global,
    project,
    globalFile,
    projectFile,
    review,
    profile,
    read,
    session,
    checkSecurity,
  }
}

test("R11-AC5 관찰자가 대상 없이 종료하면 불일치로 오인하거나 교체하지 않는다", async () => {
  const { globalFile, projectFile, checkSecurity } = isolated()
  const before = file(projectFile)
  rmSync(globalFile)
  let attempted = false
  await expect(
    checkSecurity(globalFile, "plain", async () => {
      attempted = true
    }),
  ).rejects.toThrow(/^NTFS 시험 조건: 응답 없이 비정상 종료 \(\d+ms\)$/)
  expect(attempted).toBe(false)
  expect(existsSync(globalFile)).toBe(false)
  expect(file(projectFile)).toStrictEqual(before)
})

test.each(["global", "project"] as const)(
  "R11-AC5 %s의 Plan 값만 교체하면 이전 지문은 만료되고 새 기록은 두 층에서 일치한다",
  { timeout: 15_000 },
  async (scope) => {
    const {
      global,
      project,
      globalFile,
      projectFile,
      review,
      profile,
      read,
      session,
      checkSecurity,
    } = isolated()
    session.scope = scope
    const target = scope === "global" ? globalFile : projectFile
    const other = scope === "global" ? projectFile : globalFile
    const prefix = "\uFEFF# 한글 𐐀\r\nmodelRoles: # 유지\r\n  custom: local/alpha\r\n  'plan':  \""
    const suffix =
      '" # 유지\r\n  default: other/beta\r\n  slow: local/alpha\r\n  smol: local/beta\r\n  advisor: local/alpha\r\n'
    writeFileSync(target, `${prefix}local/alpha${suffix}`)
    const before = file(target)
    const untouched = file(other)
    const { recorded, fingerprint, publish, phases } = review()
    expect(recorded.global.plan).toStrictEqual(alpha)
    expect(recorded.project.plan).toStrictEqual(alpha)
    expect(recorded[scope].default).toStrictEqual({ provider: "other", id: "beta" })
    await checkSecurity(target, "plain", publish)
    expect(phases).toStrictEqual(["ready", "prepared", "detached", "published"])
    const after = file(target)
    expect(after.identity).not.toBe(before.identity)
    expect(after.bytes).toStrictEqual(Buffer.from(`${prefix}local/beta:low${suffix}`))
    expect(file(other)).toStrictEqual(untouched)
    expect(readdirSync(global)).toStrictEqual(["config.yml"])
    expect(readdirSync(project)).toStrictEqual(["config.yml"])
    expect(() => read(fingerprint)).toThrow(/^conflict$/)
    const current = profile().fingerprint
    expect(current).not.toBe(fingerprint)
    expect(read(current)).toStrictEqual({
      ...recorded,
      [scope]: { ...recorded[scope], plan: { ...beta, thinking: "low" } },
    })
  },
)

test.each([
  ["끝 줄바꿈 없음", original.trimEnd()],
  ["역할 맵 없음", "modelRoleStorage: project\n"],
  ["flow 맵", "modelRoles: {plan: local/alpha}\n"],
  ["인증 설정", `auth: {}\n${original}`],
])("R11-AC5 %s 원본은 변경하지 않는다", (_, text) => {
  const { review, projectFile, globalFile } = isolated()
  writeFileSync(projectFile, text)
  const before = [file(globalFile), file(projectFile)]
  expect(review).toThrow(/^unsupported$/)
  expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
})

test("R11-AC5 설정 파일이 없으면 새로 만들지 않는다", () => {
  const { review, projectFile, globalFile } = isolated()
  rmSync(projectFile)
  const before = file(globalFile)
  expect(review).toThrow(/^unsupported$/)
  expect(existsSync(projectFile)).toBe(false)
  expect(file(globalFile)).toStrictEqual(before)
})

test.each(["config.yaml", "settings.json", "하드링크", "정션"])(
  "R11-AC5 검토 뒤 %s 추가 시 연결 대상과 기존 설정을 모두 보존한다",
  async (kind) => {
    const { global, project, globalFile, projectFile, review } = isolated()
    const { publish, phases } = review()
    const before = [file(globalFile), file(projectFile)]
    const path = join(global, kind)
    if (kind === "정션") {
      renameSync(project, `${project}-old`)
      symlinkSync(`${project}-old`, project, "junction")
    } else if (kind === "하드링크") linkSync(projectFile, path)
    else writeFileSync(path, "{}")
    const unsupported = kind === "config.yaml" || kind === "settings.json"
    await expect(publish()).rejects.toMatchObject({ code: unsupported ? "unsupported" : "denied" })
    expect(phases).toStrictEqual([])
    expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
    if (unsupported) expect(readFileSync(path, "utf8")).toBe("{}")
    if (kind === "하드링크") expect(file(path)).toStrictEqual(before[1])
  },
)

test.each(["ADS", "읽기 전용", "hidden", "explicit", "protected"] as const)(
  "R11-AC5 지문은 같아도 %s 대상은 T10이 준비 전에 거부하고 소유자와 DACL을 보존한다",
  async (kind) => {
    const { globalFile, projectFile, project, review, profile, checkSecurity } = isolated()
    const { publish, phases, fingerprint } = review()
    const before = [file(globalFile), file(projectFile)]
    const stream = `${projectFile}:synthetic`
    if (kind === "ADS") writeFileSync(stream, "보존")
    if (kind === "읽기 전용") chmodSync(projectFile, 0o444)
    const metadata = kind === "ADS" || kind === "읽기 전용" ? "plain" : kind
    await checkSecurity(projectFile, metadata, async () => {
      expect(profile().fingerprint).toBe(fingerprint)
      await expect(publish()).rejects.toMatchObject({ code: "unsupported" })
    })
    expect(phases).toStrictEqual([])
    expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
    expect(readdirSync(project)).toStrictEqual(["config.yml"])
    if (kind === "ADS") expect(readFileSync(stream, "utf8")).toBe("보존")
    if (kind === "읽기 전용") expect(lstatSync(projectFile).mode & 0o222).toBe(0)
  },
)

test.each(["파일 ID", "SHA", "볼륨 ID"])(
  "R11-AC5 마지막 검토와 T10 인수 사이 %s 충돌을 거부한다",
  async (kind) => {
    const { globalFile, projectFile, project, review } = isolated()
    const { request } = review()
    const originalFile = file(projectFile)
    if (kind === "파일 ID") {
      renameSync(projectFile, `${projectFile}-old`)
      writeFileSync(projectFile, originalFile.bytes)
    } else if (kind === "SHA") {
      writeFileSync(projectFile, original.replace("alpha", "gamma"))
    } else {
      const { dev, ino } = lstatSync(project, { bigint: true })
      request.parentIdentity = `${dev ^ 1n}:${ino}`
    }
    const current = file(projectFile)
    const untouched = file(globalFile)
    const phases: Phase[] = []
    await expect(
      mutate(objectHelper, request, async (phase) => {
        phases.push(phase)
      }),
    ).rejects.toMatchObject({ code: kind === "볼륨 ID" ? "invalid" : "conflict" })
    expect(phases).toStrictEqual([])
    expect(file(projectFile)).toStrictEqual(current)
    expect(file(globalFile)).toStrictEqual(untouched)
    if (kind === "파일 ID") expect(file(`${projectFile}-old`)).toStrictEqual(originalFile)
    expect(readdirSync(project).some((name) => name.startsWith(".omp-desktop-"))).toBe(false)
  },
)

test.each(["파일 ID", "본문", "목록"])(
  "R11-AC5 T10 준비 중 다른 층의 %s 변경은 원본 분리 전에 거부한다",
  async (kind) => {
    const { globalFile, projectFile, project, session, review } = isolated()
    const { publish, phases, request } = review()
    const before = file(projectFile)
    let current = file(globalFile)
    await expect(
      publish((phase) => {
        if (phase !== "prepared") return
        if (kind === "목록") session.choice = { models: [] }
        if (kind === "파일 ID") {
          renameSync(globalFile, `${globalFile}-old`)
          writeFileSync(globalFile, current.bytes)
        }
        if (kind === "본문") writeFileSync(globalFile, `${original}# 경쟁\n`)
        current = file(globalFile)
      }),
    ).rejects.toMatchObject({ code: kind === "목록" ? "stale" : "conflict" })
    expect(phases).toStrictEqual(["ready", "prepared"])
    expect(file(projectFile)).toStrictEqual(before)
    expect(file(globalFile)).toStrictEqual(current)
    expect(readFileSync(join(project, `.omp-desktop-${request.id}.stage`))).toStrictEqual(
      expectedPlan,
    )
  },
)

test("R11-AC5 원본 분리 직후 경쟁 파일을 덮지 않지만 원본은 held에 남아 복구가 필요하다", async () => {
  const { globalFile, projectFile, project, review } = isolated()
  const { publish, phases, request } = review()
  const before = file(projectFile)
  const untouched = file(globalFile)
  let competing: typeof before | undefined
  await expect(
    publish((phase) => {
      if (phase !== "detached") return
      writeFileSync(projectFile, `${original}# 경쟁\n`, { flag: "wx" })
      competing = file(projectFile)
    }),
  ).rejects.toMatchObject({ code: "conflict" })
  expect(phases).toStrictEqual(["ready", "prepared", "detached"])
  expect(file(projectFile)).toStrictEqual(competing)
  expect(file(globalFile)).toStrictEqual(untouched)
  expect(file(join(project, `.omp-desktop-${request.id}.held`))).toStrictEqual(before)
  expect(readFileSync(join(project, `.omp-desktop-${request.id}.stage`))).toStrictEqual(
    expectedPlan,
  )
})

test.each(["detached", "published"] as const)(
  "R11-AC5 %s 단계의 뒤늦은 거부는 원본 경로를 복원하지 않는다",
  async (stop) => {
    const { globalFile, projectFile, project, review } = isolated()
    const { publish, phases, request } = review()
    const before = file(projectFile)
    const competing = Buffer.from(`${original}# 경쟁\n`)
    await expect(
      publish((phase) => {
        if (phase === stop) writeFileSync(globalFile, competing)
      }),
    ).rejects.toMatchObject({ code: "conflict" })
    expect(phases.at(-1)).toBe(stop)
    expect(readFileSync(globalFile)).toStrictEqual(competing)
    expect(file(join(project, `.omp-desktop-${request.id}.held`))).toStrictEqual(before)
    const stage = join(project, `.omp-desktop-${request.id}.stage`)
    expect(existsSync(projectFile)).toBe(stop === "published")
    expect(existsSync(stage)).toBe(stop === "detached")
    const candidate = file(stop === "published" ? projectFile : stage)
    expect(candidate.identity).not.toBe(before.identity)
    expect(candidate.bytes).toStrictEqual(expectedPlan)
  },
)

test("R11-AC5 같은 선택 객체에서 모델이 빠져도 이전 후보를 쓰지 않는다", async () => {
  const { review, globalFile, projectFile, session } = isolated()
  const { publish, phases } = review()
  session.choice.models.splice(1, 1)
  const before = [file(globalFile), file(projectFile)]
  await expect(publish()).rejects.toMatchObject({ code: "stale" })
  expect(phases).toStrictEqual([])
  expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
})

test("R11-AC5 다른 층이 검토 후 바뀌면 양쪽 원본을 유지하고 준비도 하지 않는다", async () => {
  const { review, globalFile, projectFile } = isolated()
  const { publish, phases } = review()
  writeFileSync(globalFile, `${original}# 다른 작성자\n`)
  const before = [file(globalFile), file(projectFile)]
  await expect(publish()).rejects.toMatchObject({ code: "conflict" })
  expect(phases).toStrictEqual([])
  expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
})

test.each(["목록", "범위", "홈", "작업 위치", "전역 폴더", "stage", "held"])(
  "R11-AC5 검토 후 %s 변경을 지문만으로 승인하지 않는다",
  async (kind) => {
    const { home, cwd, global, project, globalFile, projectFile, session, review, profile } =
      isolated()
    const { publish, phases, fingerprint } = review()
    const residue = join(
      kind === "stage" ? global : project,
      `.omp-desktop-${randomUUID()}.${kind}`,
    )
    if (kind === "목록") session.choice = { models: models.slice(0, 1) }
    if (kind === "범위") session.scope = "global"
    if (kind === "stage" || kind === "held") writeFileSync(residue, "기존 보존본")
    if (kind === "홈" || kind === "작업 위치" || kind === "전역 폴더") {
      const dir = kind === "홈" ? home : kind === "작업 위치" ? cwd : global
      const name = dir === global ? "config.yml" : ".omp"
      renameSync(dir, `${dir}-old`)
      mkdirSync(dir)
      renameSync(join(`${dir}-old`, name), join(dir, name))
    }
    const before = [file(globalFile), file(projectFile)]
    const expected = kind === "목록" || kind === "범위" ? "stale" : "conflict"
    await expect(publish()).rejects.toMatchObject({ code: expected })
    expect(phases).toStrictEqual([])
    expect([file(globalFile), file(projectFile)]).toStrictEqual(before)
    if (kind === "stage" || kind === "held")
      expect(readFileSync(residue, "utf8")).toBe("기존 보존본")
    expect(profile().fingerprint).toBe(fingerprint)
  },
)
