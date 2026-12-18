import { execFileSync } from "node:child_process"
import { hash } from "node:crypto"
import { once } from "node:events"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { isDeepStrictEqual } from "node:util"
import { afterAll, assert, beforeAll, beforeEach, describe, expect, test } from "vitest"
import { type Helper, startHelper } from "../protection/mutation"
import { DefinitionReview, readDefinitions } from "./definition-summary"

// 합성 NTFS 관측 실험 전용. Node가 확인한 기본 스트림이 같아도 안전한 원본이라는 뜻이 아니다.
const source = "---\nname: drylab\ndescription: fixture\ntools: []\n---\n본문\n"
let home: string
let project: string
let user: string
let target: string

beforeEach(() => {
  home = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-definitions-"))
  project = join(home, "workspace", ".omp", "agents")
  user = join(home, ".omp", "agent", "agents")
  target = join(project, "drylab.md")
  mkdirSync(project, { recursive: true })
  mkdirSync(user, { recursive: true })
  writeFileSync(target, source)
  writeFileSync(join(user, "another.md"), source.replace("fixture", "other"))
  return () => rmSync(home, { recursive: true, force: true })
})

function metadata(stat: BigIntStats) {
  const { dev, ino, size, mtimeNs, nlink } = stat
  return { dev, ino, size, mtimeNs, nlink }
}

function entries() {
  const list = []
  let total = 0n
  for (const [scope, dir] of [project, user].entries()) {
    for (let part = dir; part !== home; part = dirname(part)) {
      const stat = lstatSync(part)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return
    }
    if (realpathSync.native(dir) !== dir) return
    const names = readdirSync(dir)
    if (list.length + names.length > 256) return
    const seen = new Set<string>()
    for (const name of names.sort()) {
      const folded = name.toLowerCase()
      if (!name.endsWith(".md") || seen.has(folded)) return
      seen.add(folded)
      const path = join(dir, name)
      const stat = lstatSync(path, { bigint: true })
      total += stat.size
      if (stat.size > 1024n * 1024n || total > 4n * 1024n * 1024n) return
      if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || realpathSync.native(path) !== path)
        return
      list.push({ scope, name, ...metadata(stat) })
    }
  }
  return list
}

function observe(duringRead?: () => void) {
  const before = entries()
  if (!before) return
  const observed = []
  for (const { scope, name, ...expected } of before) {
    const fd = openSync(join(scope === 0 ? project : user, name), "r")
    try {
      const start = fstatSync(fd, { bigint: true })
      if (!isDeepStrictEqual(metadata(start), expected)) return
      const bytes = Buffer.alloc(Number(expected.size))
      if (readSync(fd, bytes) !== bytes.length) return
      if (duringRead) {
        duringRead()
        duringRead = undefined
      }
      const end = fstatSync(fd, { bigint: true })
      if (start.ctimeNs !== end.ctimeNs || !isDeepStrictEqual(metadata(end), expected)) return
      observed.push({ scope, name, ...expected, sha256: hash("sha256", bytes) })
    } finally {
      closeSync(fd)
    }
  }
  if (isDeepStrictEqual(before, entries())) return observed
}

test.runIf(process.platform === "win32")(
  "R06-AC5 기본 스트림의 두 번 관측만으로는 별도 NTFS 스트림을 구분할 수 없다",
  () => {
    const stream = `${target}:extra`
    const modified = new Date("2025-01-01T00:00:00Z")
    utimesSync(target, modified, modified)
    expect(lstatSync(stream, { throwIfNoEntry: false })).toBeUndefined()
    const before = observe()
    expect(before).toHaveLength(2)
    writeFileSync(stream, "side data")
    utimesSync(target, modified, modified)
    expect(readFileSync(stream, "utf8")).toBe("side data")
    expect(observe()).toEqual(before)
  },
)

test("R06-AC5 열린 원본 교체·내용 변경·다른 범위에 동명 문서 추가는 이전 관측과 구별된다", () => {
  expect(observe()).toHaveLength(2)
  expect(
    observe(() => writeFileSync(target, `${source.replace("fixture", "updated!")}\n`)),
  ).toBeUndefined()
  const modified = new Date("2025-02-01T00:00:00Z")
  expect(observe(() => utimesSync(target, modified, modified))).toBeUndefined()
  const original = readFileSync(target)
  expect(
    observe(() => {
      renameSync(target, join(home, "old.md"))
      writeFileSync(target, original)
      utimesSync(target, modified, modified)
    }),
  ).toBeUndefined()
  expect(observe(() => writeFileSync(join(user, "aaa.md"), source))).toBeUndefined()
  expect(observe(() => writeFileSync(join(project, "aaa.md"), source))).toBeUndefined()
})

test("R06-AC5 목록 밖 하드링크는 연결 수로, 상위 정션은 원본 경로에서 구분한다", () => {
  const alias = join(home, "copy.md")
  linkSync(target, alias)
  expect(readdirSync(project)).toEqual(["drylab.md"])
  expect(lstatSync(target).nlink).toBe(2)
  expect(observe()).toBeUndefined()
  rmSync(alias)
  expect(observe()).toHaveLength(2)
  const original = join(home, "original")
  const workspace = join(home, "workspace")
  renameSync(workspace, original)
  symlinkSync(original, workspace, "junction")
  expect(lstatSync(target).isFile()).toBe(true)
  expect(observe()).toBeUndefined()
})

test.runIf(process.platform === "win32")(
  "R06-AC5 8.3 별칭도 목록·링크 수·정식 경로에서 원래 이름 한 개로 관측된다",
  ({ skip }) => {
    const original = join(project, "definitionlong.md")
    const alias = join(project, "DEFINI~1.MD")
    writeFileSync(original, source)
    const stat = lstatSync(alias, { bigint: true, throwIfNoEntry: false })
    if (!stat) return skip("이 시험 볼륨에서 DEFINI~1.MD가 생성되지 않음")
    expect(stat.ino).toBe(lstatSync(original, { bigint: true }).ino)
    expect(stat.nlink).toBe(1n)
    expect(realpathSync.native(alias)).toBe(original)
    expect(readdirSync(project).sort()).toEqual(["definitionlong.md", "drylab.md"])
    expect(observe()).toHaveLength(3)
  },
)

test("R06-AC5 두 폴더 중 한 곳에 비문서나 하위 폴더가 있으면 일부 목록만 쓰지 않는다", () => {
  const extra = join(user, "extra.txt")
  writeFileSync(extra, source)
  expect(observe()).toBeUndefined()
  rmSync(extra)
  mkdirSync(join(project, "nested.md"))
  expect(observe()).toBeUndefined()
})

test("R06-AC5 한 문서 1MiB·합계 4MiB·두 폴더 합계 256개를 넘으면 읽기 전에 거절한다", () => {
  const limit = 1024 * 1024
  truncateSync(target, limit + 1)
  expect(observe()).toBeUndefined()
  truncateSync(target, limit)
  const docs = ["a.md", "b.md", "c.md"].map((name) => join(user, name))
  for (const file of docs) {
    writeFileSync(file, source)
    truncateSync(file, limit)
  }
  expect(observe()).toBeUndefined()
  for (const file of docs) truncateSync(file, 0)
  for (let i = 0; i < 252; i++) writeFileSync(join(project, `${i}.md`), source)
  expect(observe()).toBeUndefined()
})

describe.runIf(process.platform === "win32" && process.arch === "x64")(
  "R06-AC5 합성 NTFS 핸들",
  () => {
    let base: string
    let helper: Helper
    beforeAll(() => {
      base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-definitions-probe-"))
      const bin = join(base, "helper")
      const sha256 = execFileSync(process.execPath, ["scripts/build-mutation.mjs", bin], {
        encoding: "utf8",
        windowsHide: true,
      }).trim()
      helper = { path: join(bin, "mutation.exe"), sha256 }
    })
    afterAll(() => {
      if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    })

    function identity(path: string) {
      const { dev, ino } = lstatSync(path, { bigint: true })
      return `${dev}:${ino}`
    }

    function selection() {
      const cwd = dirname(dirname(project))
      return { displayPath: cwd, identity: identity(cwd), connection: "current-profile" }
    }

    function summaries(current = selection, extra: NodeJS.ProcessEnv = {}) {
      return new DefinitionReview(() =>
        readDefinitions(helper, current, { HOME: home, USERPROFILE: home, ...extra }),
      ).list()
    }

    function definitions(current = selection) {
      return new DefinitionReview(() =>
        readDefinitions(helper, current, { HOME: home, USERPROFILE: home }),
      )
    }

    test("R06-AC5 삭제 전 영향은 직접 본 프로젝트 정의만 동의 후 대조하고 한 값만 돌려준다", async () => {
      const review = definitions()
      const [row, other] = await review.list()
      assert(row && other)
      const seen: string[] = []
      const allow = async (scope: string, name: string) => {
        seen.push(scope + ":" + name)
      }
      await expect(review.deletionImpact(row.id, allow)).rejects.toMatchObject({ code: "conflict" })
      await review.body(other.id, allow)
      await expect(review.deletionImpact(other.id, allow)).rejects.toMatchObject({
        code: "conflict",
      })
      expect(seen).toEqual(["user:drylab"])
      await review.body(row.id, allow)
      await expect(review.deletionImpact(row.id, allow)).resolves.toEqual({ userSameName: true })
      expect(seen).toEqual(["user:drylab", "project:drylab", "project:drylab"])
      const peer = join(user, "another.md")
      writeFileSync(peer, source.replace("drylab", "peer"))
      const [current] = await review.list()
      assert(current)
      await review.body(current.id, allow)
      await expect(review.deletionImpact(current.id, allow)).resolves.toEqual({
        userSameName: false,
      })
      await expect(
        review.deletionImpact(current.id, async () => {
          writeFileSync(peer, source)
        }),
      ).rejects.toMatchObject({ code: "conflict" })
      expect(readFileSync(target, "utf8")).toBe(source)
      writeFileSync(target, source.replace("tools: []\n", ""))
      const [implicit] = await review.list()
      assert(implicit)
      await review.body(implicit.id, allow)
      const count = seen.length
      await expect(review.deletionImpact(implicit.id, allow)).rejects.toMatchObject({
        code: "conflict",
      })
      expect(seen).toHaveLength(count)
    })

    test("R06-AC5 제안은 같은 목록에서 직접 연 항목만 다시 확인하며 유효하지 않은 변경도 목록을 지우지 않는다", async () => {
      const review = definitions()
      const [row, another] = await review.list()
      assert(row && another)
      const seen: string[] = []
      const allow = async (scope: string, name: string) => {
        seen.push(scope + ":" + name)
      }
      const change = { id: row.id, body: "교정\nnext" }
      await expect(review.compare(change, allow)).rejects.toMatchObject({ code: "conflict" })
      expect(seen).toEqual([])
      await review.body(row.id, allow)
      await expect(review.compare({ ...change, id: another.id }, allow)).rejects.toMatchObject({
        code: "conflict",
      })
      await expect(review.compare({ ...change, body: "본문\n" }, allow)).rejects.toMatchObject({
        code: "invalid",
      })
      await expect(review.compare(change, allow)).resolves.toEqual({
        body: { startLine: 6, removed: "본문\n", added: "교정\nnext\n" },
      })
      expect(seen).toEqual(Array(3).fill("project:drylab"))
      expect(readFileSync(target, "utf8")).toBe(source)
      await review.list()
      await expect(review.compare(change, allow)).rejects.toMatchObject({ code: "conflict" })
      expect(seen).toHaveLength(3)
    })
    test("R06-AC5 동의한 이름과 범위의 본문만 원본 확인 뒤에 열고 목록 갱신 때 이전 ID를 폐기한다", async () => {
      const review = definitions()
      const [row, userRow] = await review.list()
      assert(row && userRow)
      const seen: string[] = []
      const allow = async (scope: string, name: string) => {
        seen.push(scope + ":" + name)
      }
      await expect(review.body(row.id, allow)).resolves.toEqual({
        body: "본문\n",
        editableBody: true,
        editableDescription: true,
      })
      expect(seen).toEqual(["project:drylab"])
      expect(JSON.stringify([row, userRow])).not.toContain("본문")
      await review.list()
      await expect(review.body(row.id, allow)).rejects.toMatchObject({ code: "conflict" })
      expect(seen).toHaveLength(1)
    })
    test.each(["동명", "다른 범위", "동일 내용 교체", "시각", "연결", "철회", "닫기", "새 목록"])(
      "R06-AC5 본문 확인 중 %s 변경은 이전 본문으로 끝내지 않는다",
      async (change) => {
        let selected = selection()
        const review = definitions(() => selected)
        const [row] = await review.list()
        assert(row)
        const changed = async () => {
          switch (change) {
            case "동명":
              writeFileSync(join(project, "peer.md"), source)
              break
            case "다른 범위":
              writeFileSync(join(user, "another.md"), source)
              break
            case "동일 내용 교체":
              renameSync(target, join(home, "original.md"))
              writeFileSync(target, source)
              break
            case "시각":
              utimesSync(target, 1, 1)
              break
            case "연결":
              selected = { ...selected, connection: "new-generation" }
              break
            case "철회":
              selected = { ...selected, identity: "0:1" }
              break
            case "닫기":
              review.close()
              break
            case "새 목록":
              await review.list()
              break
          }
        }
        await expect(review.body(row.id, changed)).rejects.toMatchObject({ code: "conflict" })
        await expect(
          review.body(row.id, async () => {
            throw Error("old consent")
          }),
        ).rejects.toMatchObject({ code: "conflict" })
      },
    )
    test("R06-AC5 취소·동의 요청 겹침·조회 실패는 늦은 응답이나 이전 확인을 허용하지 않는다", async () => {
      const review = definitions()
      const [row] = await review.list()
      assert(row)
      const cancel = Object.assign(new Error("cancelled"), { code: "cancelled" })
      await expect(
        review.body(row.id, async () => {
          throw cancel
        }),
      ).rejects.toBe(cancel)
      const approval = Promise.withResolvers<void>()
      const pending = review.body(row.id, () => approval.promise)
      await expect(review.body(row.id, async () => {})).rejects.toMatchObject({ code: "busy" })
      writeFileSync(target + ":other", "변경")
      await expect(review.list()).rejects.toMatchObject({ code: "unsupported" })
      approval.resolve()
      await expect(pending).rejects.toMatchObject({ code: "conflict" })
      rmSync(target + ":other")
      await expect(review.body(row.id, async () => {})).rejects.toMatchObject({ code: "conflict" })
    })
    test("R06-AC5 비교 동의를 취소하거나 확인 도중 다른 범위가 바뀌면 결과를 만들지 않는다", async () => {
      let reads = 0
      const review = new DefinitionReview(() => {
        reads++
        return readDefinitions(helper, selection, { HOME: home, USERPROFILE: home })
      })
      const [row] = await review.list()
      assert(row)
      await review.body(row.id, async () => {})
      const proposal = { id: row.id, description: "설명 제안" }
      const cancel = Object.assign(new Error("cancelled"), { code: "cancelled" })
      await expect(
        review.compare(proposal, async () => {
          throw cancel
        }),
      ).rejects.toBe(cancel)
      expect(reads).toBe(2)
      const consent = Promise.withResolvers<void>()
      const updated = review.compare(proposal, () => consent.promise)
      await expect(review.body(row.id, async () => {})).rejects.toMatchObject({ code: "busy" })
      const peer = join(user, "another.md")
      const original = lstatSync(peer)
      utimesSync(peer, original.atime, 1)
      utimesSync(peer, original.atime, original.mtime)
      consent.resolve()
      await expect(updated).rejects.toMatchObject({ code: "conflict" })
      await expect(
        review.compare(proposal, async () => {
          throw Error("stale consent")
        }),
      ).rejects.toMatchObject({ code: "conflict" })
      expect(reads).toBe(3)
      expect(readFileSync(target, "utf8")).toBe(source)
    })
    test("두 정의 폴더가 모두 없으면 만들지 않고 빈 목록을 반환한다", async () => {
      rmSync(dirname(project), { recursive: true })
      rmSync(user, { recursive: true })
      expect(await summaries()).toEqual([])
      expect(lstatSync(dirname(project), { throwIfNoEntry: false })).toBeUndefined()
      expect(lstatSync(user, { throwIfNoEntry: false })).toBeUndefined()
    })

    test.each([
      ["project", "fixture", () => user],
      ["user", "other", () => project],
      ["user", "other", () => dirname(project)],
    ] as const)("%s 단일 범위도 원래 범위로 검증한다 (%#)", async (scope, description, absent) => {
      rmSync(absent(), { recursive: true })
      expect(await summaries()).toEqual([
        {
          id: expect.any(String),
          scope,
          name: "drylab",
          description,
          declaresEmptyTools: true,
          status: "listed",
        },
      ])
      expect(lstatSync(absent(), { throwIfNoEntry: false })).toBeUndefined()
      const file = scope === "project" ? target : join(user, "another.md")
      writeFileSync(`${file}:extra`, "별도 내용")
      await expect(summaries()).rejects.toMatchObject({ code: "unsupported" })
    })

    test.each([
      ["D1 직전", 2],
      ["READ", 3],
      ["GO 이후", 4],
    ] as const)("%s에 없던 정의 폴더가 생기면 결과를 폐기한다", async (_, at) => {
      rmSync(user, { recursive: true })
      let calls = 0
      await expect(
        summaries(() => {
          if (++calls === at) mkdirSync(user)
          return selection()
        }),
      ).rejects.toMatchObject({ code: "conflict" })
    })

    test("한 범위 확인 중 같은 연결 객체의 연결 값이 바뀌어도 결과를 폐기한다", async () => {
      rmSync(project, { recursive: true })
      const selected = selection()
      const pending = summaries(() => selected)
      selected.connection = "another-profile"
      await expect(pending).rejects.toMatchObject({ code: "conflict" })
    })

    test("정의 폴더가 없어도 프로필 부모의 부재와 두 범위의 중복은 거절한다", async () => {
      rmSync(project, { recursive: true })
      rmSync(dirname(user), { recursive: true })
      await expect(summaries()).rejects.toMatchObject({ code: "io", message: "io" })
      await expect(
        summaries(selection, { PI_CODING_AGENT_DIR: dirname(project) }),
      ).rejects.toMatchObject({ code: "denied", message: "denied" })
    })

    test("정의 폴더가 없는 범위의 부모가 교체돼도 이전 확인을 쓰지 않는다", async () => {
      rmSync(project, { recursive: true })
      const pending = summaries()
      renameSync(dirname(project), join(home, "old-parent"))
      mkdirSync(dirname(project))
      await expect(pending).rejects.toMatchObject({ code: "conflict" })
    })

    test("한 범위만 있어도 도우미 검증 거부를 빈 목록으로 숨기지 않는다", async () => {
      rmSync(user, { recursive: true })
      const untrusted = { ...helper, sha256: "0".repeat(64) }
      await expect(
        new DefinitionReview(() =>
          readDefinitions(untrusted, selection, { HOME: home, USERPROFILE: home }),
        ).list(),
      ).rejects.toMatchObject({ code: "denied", message: "denied" })
    })

    test("정의 폴더 자리에 파일이나 정션이 있으면 다른 범위나 경로를 반환하지 않는다", async () => {
      rmSync(project, { recursive: true })
      writeFileSync(project, source)
      await expect(summaries()).rejects.toMatchObject({ code: "denied", message: "denied" })
      rmSync(project)
      symlinkSync(user, project, "junction")
      await expect(summaries()).rejects.toMatchObject({ code: "denied", message: "denied" })
    })

    test("한쪽만 있어도 다른 철자의 폴더와 외부 하드링크를 거절한다", async () => {
      rmSync(user, { recursive: true })
      const alias = join(dirname(project), "AGENTS")
      renameSync(project, alias)
      await expect(summaries()).rejects.toMatchObject({ code: "denied" })
      renameSync(alias, project)
      linkSync(target, join(home, "copy.md"))
      await expect(summaries()).rejects.toMatchObject({ code: "unsupported" })
    })

    test("선택한 프로필의 두 위치에서 이름·요약과 범위별 가림만 제공하고 매번 새 ID를 쓴다", async () => {
      const list = await summaries()
      expect(list).toEqual([
        {
          id: expect.any(String),
          scope: "project",
          name: "drylab",
          description: "fixture",
          declaresEmptyTools: true,
          status: "shadows",
        },
        {
          id: expect.any(String),
          scope: "user",
          name: "drylab",
          description: "other",
          declaresEmptyTools: true,
          status: "shadowed",
        },
      ])
      const ids = [...list, ...(await summaries())].map((item) => item.id)
      expect(new Set(ids).size).toBe(4)
      for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
      writeFileSync(target, "---\nname: odd\n---\n개인 본문")
      expect(await summaries()).toEqual([
        { id: expect.any(String), scope: "project", status: "malformed", fallbackPossible: true },
        {
          id: expect.any(String),
          scope: "user",
          name: "drylab",
          description: "other",
          declaresEmptyTools: true,
          status: "uncertain",
        },
      ])
    })

    test("지원하지 않는 연결·바뀐 작업 위치·권한 회수·별도 스트림을 부분 성공으로 표시하지 않는다", async () => {
      await expect(summaries(selection, { PI_CONFIG_FILES: "override" })).rejects.toMatchObject({
        code: "unsupported",
      })
      await expect(
        summaries(() => ({ ...selection(), identity: identity(user) })),
      ).rejects.toMatchObject({ code: "conflict" })
      let count = 0
      await expect(
        summaries(() => ({ ...selection(), connection: String(++count) })),
      ).rejects.toMatchObject({ code: "conflict" })
      writeFileSync(target + ":other", "별도 내용")
      await expect(summaries()).rejects.toMatchObject({ code: "unsupported" })
    })
    async function probe(scenario?: "case" | "identity" | string[] | (() => void)) {
      const root = scenario === "case" ? join(dirname(project), "AGENTS") : project
      const request = Array.isArray(scenario)
        ? scenario
        : [
            "D1",
            Buffer.from(root).toString("base64"),
            identity(scenario === "identity" ? home : project),
            Buffer.from(user).toString("base64"),
            identity(user),
          ]
      const { child: proc, verifyStarted } = startHelper(helper, identity(project))
      const closed = once(proc, "close")
      // 외부 프로세스가 응답 없이 핸들을 계속 점유할 때만 종료한다.
      const timer = setTimeout(() => proc.kill(), 3500)
      const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
      let stderrBytes = 0
      proc.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length
      })
      try {
        verifyStarted()
        proc.stdin.write(`${request.join(" ")}\n`)
        if (typeof scenario === "function") {
          expect((await lines.next()).value).toBe("READ")
          scenario()
          proc.stdin.write("GO\n")
        }
        const line = await lines.next()
        assert(!line.done)
        expect(line.value).toMatch(
          /^(OK [a-f0-9]{64}|ERROR (invalid|unsupported|conflict|io|denied))$/,
        )
        const success = line.value.startsWith("OK ")
        if (success) expect((await lines.next()).value).toBe("DONE")
        expect((await lines.next()).done).toBe(true)
        expect(await closed).toEqual([success ? 0 : 1, null])
        expect(stderrBytes).toBe(0)
        expect(proc.stderr.readableLength).toBe(0)
        return line.value
      } finally {
        clearTimeout(timer)
        if (proc.exitCode === null && proc.signalCode === null) proc.kill()
        await closed
      }
    }

    test("두 범위의 정식 이름·정체·크기·내용 다이제스트가 기본 스트림 관측과 일치한다", async () => {
      writeFileSync(join(project, "definitionlong.md"), "다른 문서")
      const files = observe()
      expect(files).toHaveLength(3)
      assert(files)
      const rows = files.map(
        ({ scope, name, dev, ino, size, sha256 }) =>
          `${scope}\t${name}\t${dev}:${ino}\t${size}\t${sha256}\n`,
      )
      const result = await probe(() => expect(observe()).toEqual(files))
      expect(result).toBe(`OK ${hash("sha256", rows.join(""))}`)
    })

    test("기본 스트림 관측이 같아도 별도 스트림은 거절한다", async () => {
      const modified = new Date("2025-01-01T00:00:00Z")
      utimesSync(target, modified, modified)
      const before = observe()
      expect(before).toHaveLength(2)
      writeFileSync(`${target}:extra`, "side data")
      utimesSync(target, modified, modified)
      expect(observe()).toEqual(before)
      expect(await probe()).toBe("ERROR unsupported")
    })

    test("두 폴더의 파일을 동시에 고정하고 다른 범위에 들어온 동명 문서를 감지한다", async () => {
      const result = await probe(() => {
        expect(() => renameSync(target, join(home, "moved.md"))).toThrow()
        expect(() => writeFileSync(target, "changed")).toThrow()
        expect(() => writeFileSync(join(user, "another.md"), "changed")).toThrow()
        writeFileSync(join(user, "aaa.md"), source)
      })
      expect(result).toBe("ERROR conflict")
      expect(readFileSync(target, "utf8")).toBe(source)
    })

    test("두 번째 목록에 없는 외부 하드링크도 열린 핸들에서 다시 확인한다", async () => {
      expect(await probe(() => linkSync(target, join(home, "copy.md")))).toBe("ERROR unsupported")
    })

    test.each([
      ["하위 폴더", () => mkdirSync(join(project, "nested.md"))],
      ["비문서", () => writeFileSync(join(user, "hidden.txt"), source)],
      ["문서 1MiB 초과", () => truncateSync(target, 1024 * 1024 + 1)],
      [
        "총 4MiB 초과",
        () => {
          for (let i = 0; i < 4; i++) {
            const path = join(user, `${i}.md`)
            writeFileSync(path, source)
            truncateSync(path, 1024 * 1024)
          }
        },
      ],
      [
        "총 256개 초과",
        () => {
          for (let i = 0; i < 255; i++) writeFileSync(join(project, `${i}.md`), source)
        },
      ],
    ] as const)("%s이면 읽기 전 거절한다", async (_, prepare) => {
      prepare()
      expect(await probe()).toBe("ERROR unsupported")
    })

    test("D1은 단일 위치도 실제 정체만 받고 불완전하거나 중복된 범위를 거절한다", async () => {
      const path = Buffer.from(project).toString("base64")
      const id = identity(project)
      expect(await probe(["D1", path, "-"])).toBe("ERROR invalid")
      expect(await probe(["D1", path, identity(user)])).toBe("ERROR conflict")
      expect(await probe(["D1", path, id, path])).toBe("ERROR invalid")
      expect(await probe(["D1", path, id, path, "-"])).toBe("ERROR invalid")
      expect(await probe(["D1", path, id, path, id])).toBe("ERROR conflict")
    })

    test("루트의 다른 철자와 다른 정체를 구별한다", async () => {
      expect(await probe("case")).toBe("ERROR denied")
      expect(await probe("identity")).toBe("ERROR conflict")
    })
  },
)
