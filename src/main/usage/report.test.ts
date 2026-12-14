import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { Projects } from "../projects"
import { SessionIndex } from "../session-index"
import { report } from "./report"

const timestamp = "2026-12-14T06:51:31.531Z"
function line(row: object) {
  return `${JSON.stringify({ timestamp, ...row })}\n`
}
const start = line({ type: "custom", customType: "session_activation", id: "a", parentId: null })
function reply(id: string, parentId: string, input: number, provider = "vllm") {
  return line({
    id,
    type: "message",
    parentId,
    message: {
      role: "assistant",
      model: "alpha",
      provider,
      stopReason: "stop",
      usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: input + 10 },
      content: "PRIVATE BODY",
    },
  })
}
function fixture() {
  const agent = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-meter-"))
  const store = join(agent, "sessions", "-project"),
    cwd = join(agent, "project")
  mkdirSync(store, { recursive: true })
  mkdirSync(cwd)
  const db = openDatabase(agent)
  onTestFinished(() => {
    db.close()
    rmSync(agent, { recursive: true, force: true })
  })
  const projects = new Projects(db),
    index = new SessionIndex(db)
  const project = projects.accept(projects.candidate(cwd).candidateId)
  function add(body: string, parentSession?: string) {
    const ompSessionId = randomUUID(),
      file = join(store, `${ompSessionId}.jsonl`)
    const header = line({
      type: "session",
      version: 3,
      cwd,
      id: ompSessionId,
      ...(parentSession ? { parentSession, forkTrigger: "fork" } : {}),
    })
    const slot = JSON.stringify({ type: "title", v: 1, title: "", updatedAt: timestamp, pad: "" })
    writeFileSync(
      file,
      `${slot.slice(0, -2) + " ".repeat(255 - Buffer.byteLength(slot))}"}\n${header}${body}`,
    )
    const { dev, ino } = lstatSync(file, { bigint: true }),
      storeKey = JSON.stringify({
        file,
        parent: inspectRoot(store).identity,
        identity: `${dev}:${ino}`,
      })
    const session = index.add(project.projectId, project.workspaceId, {
      storeKey,
      ompSessionId,
      title: "",
    })
    return { ompSessionId, file, session }
  }
  const load = (check = () => {}) => report(db, agent, new Set(["vllm"]), check)
  return { projects, project, db, add, load }
}

test("R07-AC2 같은 원본 중복 조회·fork 상속 제외와 신뢰 철회 시 캐시 차단", async () => {
  const { add, load, project, projects } = fixture()
  const common = start + reply("one", "a", 100)
  const parent = add(common)
  const marker = line({
    type: "custom",
    customType: "session_activation",
    id: "fork",
    parentId: "one",
  })
  const child = add(common + marker + reply("two", "fork", 25, "unverified"), parent.ompSessionId)
  appendFileSync(parent.file, reply("later", "one", 40))
  const first = await load(),
    again = await load()
  expect(first.totals.all).toMatchObject({ count: 3, input: 165, output: 30, cost: null })
  expect(again.totals).toEqual(first.totals)
  expect(again.totals.sessions).toContainEqual(
    expect.objectContaining({ sessionId: child.session.sessionId, count: 1, input: 25 }),
  )
  expect(again.totals.providers).toContainEqual(
    expect.objectContaining({ provider: null, count: 1, input: 25 }),
  )
  expect(JSON.stringify(again)).not.toMatch(/unverified|PRIVATE|.jsonl|sourceKey|rowHash/)
  projects.revoke(project.projectId, project.revision)
  expect(await load()).toMatchObject({ sources: [], totals: { all: { count: 0, input: null } } })
})
test("R07-AC2 끊긴 마지막 행·실종된 부모가 있어도 다른 세션을 합산하고 직전 값과 시각을 보존한다", async () => {
  const { add, load } = fixture(),
    { file, session } = add(start + reply("one", "a", 100))
  const saved = await load()
  appendFileSync(file, "{")
  const orphan = add(start + reply("other", "a", 1000), randomUUID())
  add(start + reply("real", "a", 200))
  const next = await load()
  expect(next.sources).toContainEqual(
    expect.objectContaining({
      sessionId: session.sessionId,
      stale: true,
      readAt: saved.sources[0]?.readAt,
    }),
  )
  expect(next.sources).toContainEqual(
    expect.objectContaining({ sessionId: orphan.session.sessionId, stale: true, readAt: null }),
  )
  expect(next.totals.all).toMatchObject({ count: 2, input: 300, output: 20 })
})
test("R07-AC2 조회 중 연결 세대가 바뀌면 해당 세션의 일부 원본을 확정하지 않는다", async () => {
  const { add, load, db } = fixture()
  add(start + reply("one", "a", 100))
  let invalid = false
  const reading = load(() => {
    if (invalid) throw new DesktopError("stale")
  })
  invalid = true
  await expect(reading).rejects.toMatchObject({ code: "stale" })
  expect(db.prepare("SELECT * FROM usageCursor").get()).toBeUndefined()
})
