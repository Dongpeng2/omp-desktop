import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import type { mutate } from "../protection/mutation"
import { objectHelper } from "../protection/object-helper.fixture"
import { readRecordedRoles } from "./model-roles"
import { reopen, stamp, trial } from "./model-roles-recovery.fixture"
import { readProfile } from "./profile"

const alpha = { provider: "local", id: "alpha" }
const beta = { provider: "local", id: "beta" }
const prefix = "\uFEFFmodelRoles:\r\n  smol: local/alpha\r\n  plan: '"
const suffix = "' # 계획\r\n  custom: local/alpha\r\n  advisor: local/beta\r\n"
const next = Buffer.from(`${prefix}local/beta${suffix}`)
const allowed = { write: true, session: true, observe: true, display: true }
const blocked = { write: false, session: false, observe: false, display: false }

test.each(["accepted", "held-kept"] as const)(
  "R11-AC5 Plan 검토 취소와 거절 뒤 한 프로젝트만 변경하고 재개봉한다: %s",
  async (completion) => {
    const base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-intent-"))
    const root = inspectRoot(base)
    onTestFinished(() => {
      expect(inspectRoot(base)).toStrictEqual(root)
      rmSync(base, { recursive: true, force: true, maxRetries: 3 })
    })
    const fixture = trial(
      base,
      "project",
      objectHelper,
      undefined,
      Buffer.from(`${prefix}local/alpha${suffix}`),
    )
    const { db, cwd, home, models, target, other, held, parent, database, review, stage } = fixture
    const keepOriginal: typeof mutate = async (_, request, advance) => {
      if (!request.next) throw new Error("게시할 역할이 없습니다.")
      writeFileSync(stage, "", { flag: "wx" })
      const identity = stamp(stage)?.identity
      await advance("ready", identity)
      writeFileSync(stage, request.next.bytes)
      await advance("prepared")
      renameSync(target, held)
      await advance("detached")
      renameSync(stage, target)
      await advance("published", identity)
    }
    onTestFinished(() => {
      if (db.isOpen) db.close()
    })
    const sibling = join(base, "다른 작업")
    const folder = join(sibling, ".omp")
    const file = join(folder, "config.yml")
    mkdirSync(folder, { recursive: true })
    writeFileSync(file, "modelRoles:\n  slow: local/beta\n", { flag: "wx" })
    const projects = new Projects(db)
    const { projectId } = projects.accept(projects.candidate(sibling).candidateId)
    const parentId = inspectRoot(folder).identity
    const env = { HOME: home, USERPROFILE: home }
    function read(path: string) {
      return readRecordedRoles(path, readProfile(path, env).fingerprint, models, env)
    }
    const global = { default: "unset", smol: "unset", slow: "unset", plan: alpha, advisor: "unset" }
    const project = { ...global, smol: alpha, advisor: beta }
    const neighbor = { global, project: { ...global, plan: "unset", slow: beta } }
    expect(read(cwd)).toStrictEqual({ global, project })
    expect(read(sibling)).toStrictEqual(neighbor)

    const untouched = [other, file].map(stamp)
    const before = stamp(database)
    function unchanged() {
      expect(stamp(target)).toStrictEqual(fixture.previous)
      expect([other, file].map(stamp)).toStrictEqual(untouched)
      expect(stamp(database)).toStrictEqual(before)
      const ledger = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roleIntents'")
      expect(ledger.get()).toBeUndefined()
      for (const dir of [parent, dirname(other), folder])
        expect(readdirSync(dir)).toStrictEqual(["config.yml"])
    }
    // 취소는 검토한 후보를 버리고 게시를 요청하지 않는 것이다.
    expect(review(beta)).toStrictEqual(next)
    unchanged()
    expect(() => review({ ...beta, thinking: "low" })).toThrow(/^unsupported$/)
    unchanged()

    await fixture.interrupt(
      undefined,
      false,
      undefined,
      completion === "held-kept" ? keepOriginal : undefined,
    )
    db.close()
    expect(reopen(fixture)).toBe(completion)
    const access = completion === "accepted" ? allowed : blocked
    expect(fixture.access()).toStrictEqual(access)
    expect(fixture.access(projectId)).toStrictEqual(access)
    expect(fixture.access(fixture.key.projectId, parentId)).toStrictEqual(access)
    expect(fixture.access(projectId, parentId)).toStrictEqual(allowed)
    expect(read(cwd)).toStrictEqual({ global, project: { ...project, plan: beta } })
    expect(read(sibling)).toStrictEqual(neighbor)
    expect(readFileSync(target)).toStrictEqual(next)
    expect([other, file].map(stamp)).toStrictEqual(untouched)
    expect(stamp(held)).toStrictEqual(completion === "held-kept" ? fixture.previous : null)
    expect(stamp(fixture.stage)).toBeNull()
  },
)
