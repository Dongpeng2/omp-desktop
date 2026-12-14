import { createHash, hash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, join, sep } from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { settingsSchema } from "../../shared/settings"
import { validate } from "../database"
import { within } from "../paths"
import { readJson } from "../preferences"

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid data slot")
}

const database = "desktop.sqlite"
const settings = "settings.json"
const wal = `${database}-wal`
const shared = `${database}-shm`
const objects = "checkpoint-objects"
const allowed: Record<string, true> = {
  [database]: true,
  [wal]: true,
  [shared]: true,
  [settings]: true,
  [objects]: true,
  "checkpoint-staging": true,
  // 이전 단일 프로필에 함께 있던 자료. 이름만 분류하고 실제 내용은 열지 않는다.
  "desktop-update.bin": true,
  "diagnostics.json": true,
  omp: true,
  ".omp": true,
  backups: true,
  sources: true,
  "Local State": true,
  Preferences: true,
  Cache: true,
  "Code Cache": true,
  GPUCache: true,
  DawnGraphiteCache: true,
  DawnWebGPUCache: true,
  Dictionaries: true,
  Network: true,
  "Session Storage": true,
  "Local Storage": true,
  "Shared Dictionary": true,
  SharedStorage: true,
  "SharedStorage-wal": true,
  WebStorage: true,
  IndexedDB: true,
  "Service Worker": true,
  blob_storage: true,
  Crashpad: true,
  logs: true,
}

type Image = { path: string; stat: BigIntStats; sha: string }

// 전제: 런처가 양쪽 루트를 고정하고 NTFS·재분석 속성·대체 스트림도 전후 검사한다.
function directory(path: string, expected?: BigIntStats) {
  check(/^[A-Z]:\\./.test(path) && path.isWellFormed())
  check(within(path.slice(0, 3), path.slice(3)) === path)
  const stat = lstatSync(path, { bigint: true })
  check(stat.isDirectory() && stat.ino)
  if (expected) check(expected.dev === stat.dev && expected.ino === stat.ino)
  return stat
}

function inventory(dir: string, names: Set<string> | Map<string, Image>) {
  const actual = readdirSync(dir)
  check(actual.length === names.size && actual.every((name) => names.has(name)))
}

function regular(path: string) {
  const stat = lstatSync(path, { bigint: true })
  check(stat.isFile() && stat.ino && stat.nlink === 1n && realpathSync.native(path) === path)
  return stat
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  check(
    a.dev === b.dev &&
      a.ino === b.ino &&
      a.nlink === b.nlink &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.birthtimeNs === b.birthtimeNs &&
      a.ctimeNs === b.ctimeNs &&
      a.mtimeNs === b.mtimeNs,
  )
}

function digest(path: string, stat: BigIntStats, buffer: Buffer, output?: number) {
  unchanged(stat, regular(path))
  const fd = openSync(path, "r")
  try {
    unchanged(stat, fstatSync(fd, { bigint: true }))
    const sha = createHash("sha256")
    const size = Number(stat.size)
    check(Number.isSafeInteger(size))
    let left = size
    while (left) {
      const count = readSync(fd, buffer, 0, Math.min(left, buffer.length), null)
      check(count > 0)
      const chunk = buffer.subarray(0, count)
      sha.update(chunk)
      if (output !== undefined) writeFileSync(output, chunk)
      left -= count
    }
    unchanged(stat, fstatSync(fd, { bigint: true }))
    unchanged(stat, regular(path))
    return sha.digest("hex")
  } finally {
    closeSync(fd)
  }
}

function preferences(path: string, sha: string) {
  const json = readJson(path)
  check(json && hash("sha256", json) === sha && settingsSchema.safeParse(JSON.parse(json)).success)
  // JSON.parse가 덮어쓴 중복 키에 검증되지 않은 값이 남아 있으면 원문을 복사할 수 없다.
  using parser = new DatabaseSync(":memory:")
  const duplicate = parser.prepare(
    "SELECT 1 FROM json_tree(?) GROUP BY parent,key HAVING count(*)>1",
  )
  check(!duplicate.get(json))
}

function image(path: string, buffer: Buffer): Image {
  const stat = regular(path)
  return { path, stat, sha: digest(path, stat, buffer) }
}

function transfer({ path, stat, sha }: Image, target: string, buffer: Buffer): Image {
  const fd = openSync(target, "wx+", 0o600)
  let written: BigIntStats
  try {
    const created = fstatSync(fd, { bigint: true })
    unchanged(created, regular(target))
    check(digest(path, stat, buffer, fd) === sha)
    fsyncSync(fd)
    written = fstatSync(fd, { bigint: true })
    check(written.ino === created.ino && written.dev === created.dev && written.size === stat.size)
  } finally {
    closeSync(fd)
  }
  const result = image(target, buffer)
  check(result.stat.ino === written.ino && result.stat.dev === written.dev && result.sha === sha)
  return result
}

// SQLite의 읽기 전용 연결도 WAL 인덱스를 쓰므로 임시 사본에서만 재구성한다.
function stageWal(target: string, main: Image, log: Image | undefined, buffer: Buffer) {
  const dir = mkdtempSync(join(target, "desktop-recovery-"))
  const parent = directory(dir)
  const copy = transfer(main, join(dir, database), buffer)
  const journal = join(dir, wal)
  const index = join(dir, shared)
  const pending = log && transfer(log, journal, buffer)
  if (!pending) writeFileSync(journal, "", { flag: "wx", mode: 0o600 })
  writeFileSync(index, "", { flag: "wx", mode: 0o600 })
  const owned = [copy.path, journal, index].map((path) => ({ path, stat: regular(path) }))
  return {
    path: copy.path,
    name: basename(dir),
    remove() {
      directory(dir, parent)
      inventory(dir, new Set([database, wal, shared]))
      check(digest(copy.path, copy.stat, buffer) === copy.sha)
      if (pending) check(digest(journal, pending.stat, buffer) === pending.sha)
      else check(regular(journal).size === 0n)
      for (const { path, stat } of owned) {
        const current = regular(path)
        check(current.dev === stat.dev && current.ino === stat.ino)
        unlinkSync(path)
      }
      rmdirSync(dir)
    },
  }
}

// 현재 슬롯에서 참조하는 내용만 확인한다. 프로젝트·Git·OMP 쪽 경로는 열지 않는다.
function references(db: DatabaseSync, entries: Map<string, Image>) {
  function metadata(ref: unknown) {
    check(typeof ref === "string")
    const entry = entries.get(ref)
    check(entry && entry.stat.size > 0n && entry.stat.size <= 0x7fffffffn)
    unchanged(entry.stat, regular(entry.path))
    const fd = openSync(entry.path, "r")
    try {
      unchanged(entry.stat, fstatSync(fd, { bigint: true }))
      const bytes = readFileSync(fd)
      check(hash("sha256", bytes) === ref)
      const value: unknown = JSON.parse(bytes.toString("utf8"))
      check(bytes.equals(Buffer.from(JSON.stringify(value))))
      return value
    } finally {
      closeSync(fd)
    }
  }

  const file = z
    .discriminatedUnion("exists", [
      z.object({ exists: z.literal(false) }),
      z.object({
        exists: z.literal(true),
        sha256: z.string(),
        size: z.int().nonnegative(),
      }),
    ])
    .refine((f) => !f.exists || entries.get(f.sha256)?.stat.size === BigInt(f.size))
  const index = z.discriminatedUnion("git", [
    z.object({ git: z.literal(false) }),
    z.object({
      git: z.literal(true),
      index: file,
      entries: z.array(
        z
          .object({ mode: z.string(), blob: z.string().optional() })
          .refine(({ mode, blob }) => (mode === "160000" ? !blob : !!blob && entries.has(blob))),
      ),
    }),
  ])
  const manifest = z.object({
    version: z.literal(1),
    id: z.string(),
    runId: z.string(),
    tree: z.object({ files: z.array(z.object({ file })) }),
    index,
  })
  for (const row of db.prepare("SELECT id, runId, state, sourceRef FROM checkpoints").iterate()) {
    if (row.sourceRef === null && row.state === "failed") continue
    const saved = manifest.parse(metadata(row.sourceRef))
    check(saved.id === row.id && saved.runId === row.runId)
  }
  const files = db.prepare(`SELECT beforeRef AS ref FROM changes
    UNION SELECT afterRef FROM changes WHERE afterRef IS NOT NULL
    UNION SELECT preRef FROM restoreItems`)
  for (const row of files.iterate()) file.parse(metadata(row.ref))
  const indexes = db.prepare(`SELECT indexBefore AS ref FROM changes
    UNION SELECT indexAfter FROM changes WHERE indexAfter IS NOT NULL`)
  for (const row of indexes.iterate()) index.parse(metadata(row.ref))
}

async function copyDatabase(
  source: string,
  target: { path: string; directory: BigIntStats; names: Set<string> },
  log: Image | undefined,
  entries: Map<string, Image>,
  buffer: Buffer,
) {
  using db = new DatabaseSync(source, { readOnly: true })
  db.exec("PRAGMA trusted_schema=OFF")
  if (log) {
    // SQLite는 손상되거나 미커밋된 끝부분을 조용히 생략할 수 있다.
    const frames = db.prepare("PRAGMA wal_checkpoint(NOOP)").get()?.log
    const size = db.prepare("PRAGMA page_size").get()?.page_size
    check(typeof frames === "number" && frames > 0 && typeof size === "number")
    check(log.stat.size === 32n + BigInt(frames) * BigInt(size + 24))
  }
  db.exec("BEGIN")
  const revision = validate(db)
  references(db, entries)
  const pages = db.prepare("PRAGMA page_count").get()?.page_count
  check(typeof pages === "number" && pages > 0 && pages <= 0x7fffffff)
  const path = join(target.path, database)
  const fd = openSync(path, "wx+", 0o600)
  try {
    const created = fstatSync(fd, { bigint: true })
    unchanged(created, regular(path))
    check((await backup(db, path, { rate: pages })) === pages)
    fsyncSync(fd)
    directory(target.path, target.directory)
    inventory(target.path, target.names)
    const result = image(path, buffer)
    check(result.stat.ino === created.ino && result.stat.dev === created.dev)
    // 새 후보의 WAL 모드는 마지막 연결을 닫을 때 자체 보조 파일까지 정리한다.
    using copy = new DatabaseSync(path)
    copy.exec("PRAGMA trusted_schema=OFF")
    check(validate(copy) === revision)
    copy.close()
    return result
  } finally {
    closeSync(fd)
  }
}

export async function copySlot(source: string | undefined, target: string): Promise<void> {
  const destination = directory(target)
  check(!readdirSync(target).length)
  if (source === undefined) return
  const origin = directory(source)
  const from = source.toLowerCase() + sep
  const to = target.toLowerCase() + sep
  check(!from.startsWith(to) && !to.startsWith(from))
  check(origin.dev !== destination.dev || origin.ino !== destination.ino)
  const names = new Set(readdirSync(source))
  check(names.has(database))
  for (const name of names)
    check(Object.hasOwn(allowed, name) || /^desktop-v[1-9]\d*-[a-zA-Z0-9]{6}$/.test(name))
  const expected = new Set([database])
  const buffer = Buffer.allocUnsafe(256 * 1024)
  const main = image(join(source, database), buffer)
  const fd = openSync(main.path, "r")
  try {
    unchanged(main.stat, fstatSync(fd, { bigint: true }))
    check(readSync(fd, buffer, 0, 20, 0) === 20)
  } finally {
    closeSync(fd)
  }
  const useWal = buffer[18] === 2 && buffer[19] === 2
  check(useWal || (buffer[18] === 1 && buffer[19] === 1))
  const log = names.has(wal) ? image(join(source, wal), buffer) : undefined
  const files = [main]
  if (log) {
    check(useWal && log.stat.size > 32n)
    files.push(log)
  }
  if (names.has(shared)) {
    check(log)
    const index = image(join(source, shared), buffer)
    check(index.stat.size > 0n && index.stat.size % 32768n === 0n)
    files.push(index)
  }
  if (names.has(settings)) {
    const path = join(source, settings)
    check(regular(path).size <= 65536n)
    const json = image(path, buffer)
    preferences(path, json.sha)
    files.push(json)
    const copy = transfer(json, join(target, settings), buffer)
    preferences(copy.path, copy.sha)
    files.push(copy)
    expected.add(settings)
  }
  const entries = new Map<string, Image>()
  const dir = join(source, objects)
  const store = names.has(objects) ? directory(dir) : undefined
  if (store) {
    check(store.dev === origin.dev)
    for (const name of readdirSync(dir)) {
      check(/^[0-9a-f]{64}$/.test(name))
      const entry = image(join(dir, name), buffer)
      check(entry.stat.dev === store.dev && entry.sha === name)
      entries.set(name, entry)
    }
  }
  const stage = useWal ? stageWal(target, main, log, buffer) : undefined
  if (stage) expected.add(stage.name)
  const candidate = { path: target, directory: destination, names: expected }
  files.push(await copyDatabase(stage?.path ?? main.path, candidate, log, entries, buffer))
  directory(source, origin)
  if (store) {
    directory(dir, store)
    inventory(dir, entries)
    const output = join(target, objects)
    mkdirSync(output, { mode: 0o700 })
    const created = directory(output)
    check(created.dev === destination.dev)
    expected.add(objects)
    for (const [name, entry] of entries) transfer(entry, join(output, name), buffer)
    directory(output, created)
    inventory(output, entries)
    directory(dir, store)
    inventory(dir, entries)
  }
  for (const { path, stat, sha } of files) check(digest(path, stat, buffer) === sha)
  directory(source, origin)
  inventory(source, names)
  directory(target, destination)
  if (stage) {
    stage.remove()
    expected.delete(stage.name)
  }
  inventory(target, expected)
}
