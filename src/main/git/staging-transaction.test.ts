import { execFileSync, spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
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
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { deflateSync, inflateSync } from "node:zlib"
import { afterAll, beforeAll, expect, test } from "vitest"
import { directory, file, read } from "../protection/git-index"
import { candidate } from "./candidate"
import { directGit } from "./candidate-oracle.fixture"
import { gitCommand, run } from "./command"
import { decodeRawIndex } from "./flags"
import { confirmIndexIntent, indexIntent } from "./index-intent"

let base: string
beforeAll(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), "omp-loose-probe-"))
  const output = join(base, "probe")
  execFileSync(process.execPath, ["scripts/build-mutation.mjs", output, "--index-probe"], {
    windowsHide: true,
  })
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 3 })
})

function git(root: string) {
  const stat = file(directGit)
  expect(stat.size).toBe(4383048n)
  expect(realpathSync.native(directGit)).toBe(directGit)
  expect(hash("sha256", read(directGit, stat))).toBe(
    "1a0043555d254618f2d56c936c3d9a1fbfb878bc878416a133c346bc7835eda9",
  )
  const { args, options } = gitCommand(root)
  args.push("--no-replace-objects", "-c", "gc.auto=0", "-c", "maintenance.auto=false")
  args.push(`--git-dir=${join(root, ".git")}`, `--work-tree=${root}`)
  const env = { ...options.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root }
  return { executable: directGit, args, options: { ...options, env } }
}

function snapshot(path: string) {
  const stat = file(path)
  const bytes = read(path, stat)
  return {
    identity: `${stat.dev}:${stat.ino}`,
    mtime: String(stat.mtimeNs / 100n + 116444736000000000n),
    sha256: hash("sha256", bytes),
    bytes,
  }
}

type Format = "sha1" | "sha256"
const work = Buffer.from("선택한 변경\n")
const old = Buffer.from("blob 4\0old\n")
const raw = Buffer.concat([Buffer.from(`blob ${work.length}\0`), work])
function object(root: string, oid: string) {
  return join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2))
}

async function fixture(format: Format, reuse: boolean, freshen = false) {
  const root = mkdtempSync(join(base, "root-"))
  const admin = join(root, ".git")
  const index = join(admin, "index")
  const path = join(root, "edit")
  const previous = hash(format, old)
  const target = object(root, hash(format, raw))
  const fan = dirname(target)
  mkdirSync(fan, { recursive: true })
  if (reuse && !freshen) writeFileSync(target, deflateSync(raw, { level: 0 }), { flag: "wx" })
  mkdirSync(join(admin, "refs"), { recursive: true })
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n", { flag: "wx" })
  writeFileSync(
    join(admin, "config"),
    `[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=${format}\n`,
  )
  if (freshen) {
    const actual = await run(git(root), ["hash-object", "-w", "--no-filters", "--stdin"], work)
    expect(actual.toString().trim()).toBe(hash(format, raw))
    const oldTime = Math.floor(Date.now() / 1000) - 21 * 86400
    utimesSync(target, oldTime, oldTime)
    expect(lstatSync(target).mode & 0o777).toBe(0o444)
  }
  mkdirSync(dirname(object(root, previous)), { recursive: true })
  writeFileSync(object(root, previous), deflateSync(old), { flag: "wx" })
  writeFileSync(path, work)
  writeFileSync(join(root, "keep"), old.subarray(7))
  const entries = `100644 ${previous}\tedit\0` + `100755 ${previous}\tkeep\0`
  await run(git(root), ["update-index", "-z", "--index-info"], entries)
  const source = snapshot(path)
  const keep = snapshot(join(root, "keep"))
  const config = snapshot(join(admin, "config"))
  const head = snapshot(join(admin, "HEAD"))
  const before = snapshot(index)
  const next = candidate({
    format,
    original: before.bytes,
    path: "edit",
    desired: { mode: "100644", bytes: source.bytes },
  })
  const oid = next.oid
  if (!oid || oid !== hash(format, raw)) throw new Error("객체 불일치")
  const chain: string[] = []
  for (let p = root; dirname(p) !== p; p = dirname(p)) chain.unshift(directory(p))
  const encoded = Buffer.from(root).toString("base64")
  const objectRow = {
    id: randomUUID(),
    o1Token: randomUUID(),
    format,
    oid,
    admin: directory(admin),
    objects: directory(dirname(fan)),
    fan: directory(fan),
  }
  const approved = {
    id: randomUUID(),
    action: "stage",
    rootIdentity: directory(root),
    adminIdentity: objectRow.admin,
    scopeSha256: hash("sha256", JSON.stringify([source.identity, source.sha256, objectRow])),
    originalIdentity: before.identity,
    originalSha256: before.sha256,
    candidateSha256: hash("sha256", next.bytes),
    mtime: before.mtime,
  }
  const current = { ...approved, kind: "ordinary", status: "approved" }
  const proposal = indexIntent(approved, current)
  if (!proposal) throw new Error("승인 불일치")
  const location = [encoded, chain.join(","), objectRow.admin]
  const o1 = [
    "O1",
    objectRow.o1Token,
    ...location,
    objectRow.objects,
    objectRow.fan,
    oid,
    work.length,
  ]
  const i1 = [
    "I1",
    approved.id,
    ...location,
    Buffer.from("edit").toString("base64"),
    approved.rootIdentity,
    source.identity,
    source.sha256,
    before.identity,
    before.sha256,
    before.mtime,
    approved.candidateSha256,
    next.bytes.length,
  ]
  const checkScope = () =>
    directory(root) === approved.rootIdentity &&
    directory(admin) === objectRow.admin &&
    directory(dirname(fan)) === objectRow.objects &&
    directory(fan) === objectRow.fan &&
    isDeepStrictEqual(snapshot(path), source) &&
    isDeepStrictEqual(snapshot(join(root, "keep")), keep) &&
    isDeepStrictEqual(snapshot(join(admin, "config")), config) &&
    isDeepStrictEqual(snapshot(join(admin, "HEAD")), head) &&
    readdirSync(join(admin, "refs")).length === 0
  const db = join(base, `${objectRow.id}.db`)
  const temp = join(fan, `.omp-${objectRow.o1Token}.tmp`)
  const verifyCopy = async () => {
    const copy = mkdtempSync(join(base, "copy-"))
    const metadata = join(copy, ".git")
    mkdirSync(join(metadata, "refs"), { recursive: true })
    for (const name of ["HEAD", "config", "index"])
      copyFileSync(join(admin, name), join(metadata, name))
    for (const id of [previous, oid]) {
      const dest = object(copy, id)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(object(root, id), dest)
      expect(snapshot(dest).identity).not.toBe(snapshot(object(root, id)).identity)
    }
    const copied = snapshot(join(metadata, "index"))
    expect(copied.identity).not.toBe(snapshot(index).identity)
    expect(copied.bytes).toEqual(next.bytes)
    const kept = decodeRawIndex(before.bytes, format).raw[1]
    expect(decodeRawIndex(copied.bytes, format).raw[1]).toEqual(kept)
    const entries = await run(git(copy), ["ls-files", "-s", "-z"])
    expect(entries.toString()).toBe(`100644 ${oid} 0\tedit\0` + `100755 ${previous} 0\tkeep\0`)
    expect(await run(git(copy), ["cat-file", "blob", oid])).toEqual(source.bytes)
  }
  return {
    root,
    db,
    objectRow,
    source,
    before,
    index,
    next,
    current,
    proposal,
    target,
    temp,
    checkScope,
    verifyCopy,
    o1: o1.join(" "),
    i1: i1.join(" "),
  }
}

// 두 도우미의 실제 부모가 각 SQLite 커밋을 마친 뒤에만 다음 입력을 기다린다.
const owner = `
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"
import { bindIndexLock } from ${JSON.stringify(new URL("./index-intent.ts", import.meta.url).href)}
const lines = createInterface({input: process.stdin})[Symbol.asyncIterator]()
async function take() {
  const line = await lines.next()
  assert(!line.done)
  return line.value
}
const { db, objectRow, current, proposal, o1, i1, source, next, previous, fault } = JSON.parse(await take())
const journal = new DatabaseSync(db)
journal.exec(\`PRAGMA synchronous=FULL;
  CREATE TABLE objects(id TEXT PRIMARY KEY, oid TEXT, token TEXT UNIQUE, data TEXT, UNIQUE(id,oid)) STRICT;
  CREATE TABLE intentions(id TEXT PRIMARY KEY, objectId TEXT, oid TEXT, data TEXT,
    FOREIGN KEY(objectId,oid) REFERENCES objects(id,oid)) STRICT\`)
const original = JSON.stringify(previous ? {...objectRow,previous,proposal} : objectRow)
journal.prepare("INSERT INTO objects VALUES(?,?,?,?)").run(objectRow.id,objectRow.oid,objectRow.o1Token,original)
async function barrier(message) {
  console.log(message)
  assert.equal(await take(), "GO")
}
async function send(command, body, injection) {
  const response = []
  const child = spawn(process.argv[1],[],{
    stdio:["pipe","pipe","inherit"],windowsHide:true,
    env:{...process.env,INDEX_PROBE_FAULT:injection}
  })
  const closed = once(child,"close")
  child.stdin.write(command+"\\n")
  for await (const line of createInterface({input:child.stdout})) {
    if (line === "READY") child.stdin.write(body)
    else if (line.startsWith("READY ")) {
      const bound = bindIndexLock(proposal,current,line.slice(6))
      assert(bound)
      const result = journal.prepare("UPDATE intentions SET data=? WHERE id=? AND data=?")
        .run(JSON.stringify(bound),bound.id,JSON.stringify(proposal))
      assert.equal(result.changes,1)
      await barrier(line)
      child.stdin.write("DATA\\n")
      child.stdin.write(injection === "receiving" ? body.subarray(0,body.length >> 1) : body)
    } else if (line === "PREPARED" || line === "INDEXED") {
      await barrier(line)
      child.stdin.write("GO\\n")
    } else {
      response.push(line)
      console.log(line)
    }
  }
  const [code,signal] = await closed
  if (code === 91) await barrier("EXIT 91")
  if (code === 1 && injection === "after-index") {
    assert.deepEqual(response,["ERROR unverified"])
    console.log("UNVERIFIED")
  } else assert.equal(code,0)
  assert.equal(signal,null)
  return response
}
await barrier("OBJECT")
const observed = await send(o1,Buffer.from(source,"base64"),fault.startsWith("O1-") ? fault.slice(3) : undefined)
await barrier("VERIFIED")
let command = i1
let record = original
if (previous) {
  const { identity,sha256,mtime,configId,configSha256 } = previous
  assert.deepEqual(observed,["REUSED "+identity,"DONE"])
  const head = [i1.slice(3),objectRow.objects,objectRow.fan,objectRow.oid,Buffer.from(source,"base64").length,identity,sha256,configId,configSha256,"REUSED"].join(" ")
  const reply = await send("O1F "+head+" "+mtime)
  assert.equal(reply.length,2)
  assert.equal(reply[1],"DONE")
  assert.match(reply[0],/^FRESHENED [1-9][0-9]{0,18}$/)
  const freshened = reply[0].split(" ")[1]
  assert(BigInt(freshened)>BigInt(mtime))
  await barrier("RECEIVED")
  record = JSON.stringify({...objectRow,previous,proposal,freshened})
  const result = journal.prepare("UPDATE objects SET data=? WHERE id=? AND data=?").run(record,objectRow.id,original)
  assert.equal(result.changes,1)
  await barrier("RECORDED")
  command = "I1F "+head+" "+freshened
}
const armed = journal.prepare("INSERT INTO intentions SELECT ?,id,oid,? FROM objects WHERE id=? AND oid=? AND data=?")
  .run(proposal.id,JSON.stringify(proposal),objectRow.id,objectRow.oid,record)
if (armed.changes === 1) {
  await barrier("INDEX")
  await send(command,Buffer.from(next,"base64"),fault.startsWith("I1-") ? fault.slice(3) : fault==="after-index"?fault:undefined)
} else console.log("UNVERIFIED")
journal.close()
process.exit(0)
`

function reopen(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const record = db.prepare("SELECT data FROM objects").get()
    const linked = db.prepare("SELECT * FROM intentions").get()
    return {
      objectRow: JSON.parse(String(record?.data)),
      saved: linked && JSON.parse(String(linked.data)),
      objectId: linked?.objectId,
      oid: linked?.oid,
    }
  } finally {
    db.close()
  }
}

function present(target: string, temp: string) {
  if (lstatSync(temp, { throwIfNoEntry: false })) return false
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 + 65536) return false
  const decoded = inflateSync(snapshot(target).bytes, {
    maxOutputLength: raw.length,
    rejectGarbageAfterEnd: true,
  })
  return decoded.equals(raw)
}

function recover(hasObject: boolean, index: string) {
  if (!hasObject) return "unverified"
  if (index === "candidate") return "applied"
  return index === "original" ? "not-applied" : "unverified"
}

function launchOwner() {
  const parent = spawn(
    process.execPath,
    ["--input-type=module", "-e", owner, join(base, "probe", "mutation.exe")],
    {
      cwd: base,
      timeout: 5000,
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base },
    },
  )
  const closed = once(parent, "close")
  const lines = createInterface({ input: parent.stdout })[Symbol.asyncIterator]()
  const readLine = async () => (await lines.next()).value
  const go = () => parent.stdin.write("GO\n")
  return { parent, closed, readLine, go }
}

async function exercise(fault: string, format: Format = "sha1", reuse = false) {
  const sample = await fixture(format, reuse)
  const { db, objectRow, proposal, current, source, next, o1, i1, target, temp, before, index } =
    sample
  const { parent, closed, readLine, go } = launchOwner()
  const lock = `${index}.lock`
  const residue = fault.startsWith("O1-")
  const denied = fault === "missing" || fault === "changed"
  const intact = () => sample.checkScope() && present(target, temp)
  let started = false
  let bound: string | null = null
  const success = fault === "success"
  const applied = success || fault === "I1-renamed"
  const existing = reuse && snapshot(target)
  try {
    const request = {
      db,
      objectRow,
      current,
      proposal,
      o1,
      i1,
      fault,
      source: source.bytes.toString("base64"),
      next: next.bytes.toString("base64"),
    }
    parent.stdin.write(`${JSON.stringify(request)}\n`)
    expect(await readLine()).toBe("OBJECT")
    expect(reopen(db).objectRow).toStrictEqual(objectRow)
    go()
    if (!residue) {
      const response = await readLine()
      expect(response).toBe(`${reuse ? "REUSED" : "CREATED"} ${snapshot(target).identity}`)
      expect(await readLine()).toBe("DONE")
      expect(await readLine()).toBe("VERIFIED")
      expect(intact()).toBe(true)
      const published = snapshot(target)
      if (existing) expect(published).toStrictEqual(existing)
      go()
      expect(await readLine()).toBe("INDEX")
      expect(reopen(db)).toStrictEqual({
        objectRow,
        saved: proposal,
        objectId: objectRow.id,
        oid: objectRow.oid,
      })
      if (fault === "missing") renameSync(target, `${target}.held`)
      if (fault === "changed") writeFileSync(target, deflateSync(old))
      if (intact() && isDeepStrictEqual(snapshot(target), published) && fault !== "between") {
        go()
        started = true
      }
    }
    expect(started).toBe(success || fault.startsWith("I1-"))
    if (started && fault !== "I1-created") {
      const ready = await readLine()
      if (!ready?.startsWith("READY ")) throw new Error(`잠금 준비 실패: ${ready}`)
      bound = ready.slice(6)
      expect(reopen(db).saved).toStrictEqual({ ...proposal, lockIdentity: bound })
      go()
      if (fault !== "I1-receiving") {
        expect(await readLine()).toBe("PREPARED")
        if (fault !== "I1-prepared") go()
      }
    }
    if (success) {
      expect(await readLine()).toBe(`PUBLISHED ${bound}`)
      expect(await readLine()).toBe("DONE")
      expect(await closed).toEqual([0, null])
    } else {
      if (residue || (started && fault !== "I1-prepared")) expect(await readLine()).toBe("EXIT 91")
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
    }
    const reopened = reopen(db)
    expect(reopened.objectRow).toStrictEqual(objectRow)
    expect(reopened.saved).toEqual(residue ? undefined : { ...proposal, lockIdentity: bound })
    expect(sample.checkScope()).toBe(true)
    const actual = snapshot(index)
    const remaining = lstatSync(lock, { throwIfNoEntry: false }) ? snapshot(lock) : null
    const { bytes, mtime, identity } = actual
    const status = confirmIndexIntent(reopened.saved, current, {
      bytes,
      mtime,
      identity,
      lockIdentity: remaining?.identity ?? null,
    })
    expect(recover(intact(), status.index)).toBe(
      residue || denied ? "unverified" : applied ? "applied" : "not-applied",
    )
    if (applied) {
      expect(identity).toBe(bound)
      expect(bytes).toEqual(next.bytes)
      expect(mtime).toBe(before.mtime)
      await sample.verifyCopy()
      expect(sample.checkScope()).toBe(true)
    } else expect(actual).toStrictEqual(before)
    if (!started || applied) expect(remaining).toBeNull()
    else {
      expect(status.lock).toBe("unverified")
      if (bound) expect(remaining?.identity).toBe(bound)
      const length =
        fault === "I1-created"
          ? 0
          : fault === "I1-receiving"
            ? next.bytes.length >> 1
            : next.bytes.length
      expect(remaining?.bytes).toEqual(next.bytes.subarray(0, length))
      if (fault === "I1-prepared") expect(remaining?.mtime).toBe(before.mtime)
    }
    if (residue) {
      const stat = lstatSync(temp, { bigint: true })
      if (fault === "O1-created") {
        expect(stat.nlink).toBe(1n)
        expect(stat.size).toBe(0n)
        expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined()
      } else {
        expect(stat.nlink).toBe(2n)
        expect(lstatSync(target, { bigint: true }).ino).toBe(stat.ino)
        expect(inflateSync(readFileSync(temp), { maxOutputLength: raw.length })).toEqual(raw)
      }
    }
    if (denied) {
      const missing = fault === "missing"
      const retained = missing ? `${target}.held` : target
      expect(inflateSync(readFileSync(retained), { maxOutputLength: raw.length })).toEqual(
        missing ? raw : old,
      )
    }
  } finally {
    if (!parent.signalCode && parent.exitCode === null) parent.kill()
    await closed
  }
}

test.each(["missing", "changed"])("I1 직전 객체 %s 상태이면 실행 전에 차단한다", async (fault) => {
  await exercise(fault)
})

test.each(["O1-created", "O1-linked"])("부모 종료: %s 잔류는 미상으로 보존한다", async (fault) => {
  await exercise(fault)
})

test("부모 종료: O1과 I1 사이에는 객체를 보존하고 원본이면 미적용이다", async () => {
  await exercise("between")
})

test.each(["created", "receiving", "prepared", "renamed"])(
  "부모 종료: I1 %s 뒤 재개봉하고 실제 잠금과 인덱스를 판정한다",
  async (fault) => {
    await exercise(`I1-${fault}`)
  },
)

test.each([
  ["sha1", false],
  ["sha256", true],
] as const)("연결 검증: %s 재사용 %s 게시 사본을 Git과 대조한다", async (format, reuse) => {
  await exercise("success", format, reuse)
})

async function exerciseFresh(format: Format, stop: string) {
  const sample = await fixture(format, true, true)
  const { root, db, objectRow, current, proposal, o1, i1, source, next, target, before, index } =
    sample
  const config = snapshot(join(root, ".git", "config"))
  const old = snapshot(target)
  const previous = {
    identity: old.identity,
    sha256: old.sha256,
    mtime: old.mtime,
    configId: config.identity,
    configSha256: config.sha256,
  }
  const expected = { ...objectRow, previous, proposal }
  const { parent, readLine, go, closed } = launchOwner()
  const lock = index + ".lock"
  async function prune() {
    expect(dirname(root)).toBe(base)
    expect(readdirSync(join(root, ".git", "refs"))).toEqual([])
    expect(sample.checkScope()).toBe(true)
    const listed = await run(git(root), ["prune", "--expire=2.weeks.ago", "-v"])
    expect(listed.toString()).toBe("")
  }
  try {
    parent.stdin.write(
      JSON.stringify({
        db,
        objectRow,
        current,
        proposal,
        o1,
        i1,
        previous,
        fault: stop,
        source: source.bytes.toString("base64"),
        next: next.bytes.toString("base64"),
      }) + "\n",
    )
    expect(await readLine()).toBe("OBJECT")
    expect(reopen(db).objectRow).toEqual(expected)
    go()
    expect(await readLine()).toBe("REUSED " + old.identity)
    expect(await readLine()).toBe("DONE")
    expect(await readLine()).toBe("VERIFIED")
    expect(snapshot(target)).toStrictEqual(old)
    go()
    expect(await readLine()).toBe("PREPARED")
    expect(snapshot(index)).toStrictEqual(before)
    expect(reopen(db).saved).toBeUndefined()
    go()
    expect(await readLine()).toBe("FRESHENED " + snapshot(target).mtime)
    expect(await readLine()).toBe("DONE")
    expect(await readLine()).toBe("RECEIVED")
    const fresh = snapshot(target)
    expect(BigInt(fresh.mtime)).toBeGreaterThan(BigInt(old.mtime))
    expect(fresh).toStrictEqual({ ...old, mtime: fresh.mtime })
    expect(reopen(db).objectRow).toStrictEqual(expected)
    const stored = { ...expected, freshened: fresh.mtime }
    if (stop !== "received") {
      go()
      expect(await readLine()).toBe("RECORDED")
      expect(reopen(db).objectRow).toStrictEqual(stored)
      expect(reopen(db).saved).toBeUndefined()
    }
    if (stop === "received" || stop === "recorded") {
      expect(parent.kill()).toBe(true)
      expect(await closed).toEqual([null, "SIGTERM"])
      const rows = reopen(db)
      expect(rows.objectRow).toStrictEqual(stop === "recorded" ? stored : expected)
      expect(rows.saved).toBeUndefined()
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(target)).toStrictEqual(fresh)
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      return
    }
    if (stop === "lost") {
      const writer = new DatabaseSync(db)
      try {
        expect(
          writer
            .prepare("UPDATE objects SET data=? WHERE id=?")
            .run(JSON.stringify(expected), objectRow.id).changes,
        ).toBe(1)
      } finally {
        writer.close()
      }
      go()
      expect(await readLine()).toBe("UNVERIFIED")
      expect(await closed).toEqual([0, null])
      expect(reopen(db).saved).toBeUndefined()
      expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
      expect(snapshot(index)).toStrictEqual(before)
      expect(snapshot(target)).toStrictEqual(fresh)
      return
    }
    go()
    expect(await readLine()).toBe("INDEX")
    expect(reopen(db)).toEqual({
      objectRow: stored,
      saved: proposal,
      objectId: objectRow.id,
      oid: objectRow.oid,
    })
    go()
    const ready = await readLine()
    if (!ready?.startsWith("READY ")) throw new Error("잠금 준비 실패: " + ready)
    const id = ready.slice(6)
    const bound = { ...proposal, lockIdentity: id }
    expect(reopen(db).saved).toStrictEqual(bound)
    go()
    expect(await readLine()).toBe("PREPARED")
    if (stop === "success") await prune()
    expect(snapshot(target)).toStrictEqual(fresh)
    go()
    const held = target + ".held"
    if (stop === "after-index") {
      expect(await readLine()).toBe("INDEXED")
      renameSync(target, held)
      go()
      expect(await readLine()).toBe("ERROR unverified")
      expect(await readLine()).toBe("UNVERIFIED")
    } else {
      expect(await readLine()).toBe("PUBLISHED " + id)
      expect(await readLine()).toBe("DONE")
    }
    expect(await closed).toEqual([0, null])
    const published = snapshot(index)
    expect(published.identity).toBe(id)
    expect(published.bytes).toEqual(next.bytes)
    expect(published.mtime).toBe(before.mtime)
    expect(lstatSync(lock, { throwIfNoEntry: false })).toBeUndefined()
    const rows = reopen(db)
    expect(rows.saved).toStrictEqual(bound)
    expect(rows.objectRow).toStrictEqual(stored)
    const result = confirmIndexIntent(rows.saved, current, {
      identity: id,
      bytes: published.bytes,
      mtime: published.mtime,
      lockIdentity: null,
    })
    expect(result.index).toBe("candidate")
    expect(recover(present(target, sample.temp), result.index)).toBe(
      stop === "after-index" ? "unverified" : "applied",
    )
    if (stop === "after-index") {
      expect(snapshot(held)).toStrictEqual(fresh)
      return
    }
    await prune()
    expect(snapshot(target)).toStrictEqual(fresh)
    expect(await run(git(root), ["cat-file", "blob", objectRow.oid])).toEqual(work)
    await sample.verifyCopy()
  } finally {
    if (!parent.signalCode && parent.exitCode === null) parent.kill()
    await closed
    expect(sample.checkScope()).toBe(true)
  }
}

for (const format of ["sha1", "sha256"] as const) {
  test.each(["received", "recorded", "lost", "after-index", "success"])(
    "I1F " + format + " %s: 보관 시각 영수증과 인덱스 게시를 구별하고 일반 정리와 대조한다",
    async (stop) => {
      await exerciseFresh(format, stop)
    },
  )
}
