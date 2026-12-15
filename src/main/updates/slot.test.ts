import { hash } from "node:crypto"
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, onTestFinished, test } from "vitest"
import { legacyNotifications } from "../../../tests/fixtures/legacy-notifications"
import { defaults } from "../../shared/settings"
import { openDatabase } from "../database"
import { DraftEncryption } from "../files/draft-encryption"
import { type DraftKey, EditorDrafts } from "../files/drafts"
import { objectHelper } from "../protection/object-helper.fixture"
import { copySlot } from "./slot"
import { idle } from "./startup"

function slots() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-slot-")))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, "원본")
  const target = join(root, "후보")
  mkdirSync(source)
  mkdirSync(target)
  openDatabase(source).close()
  return { source, target, file: join(source, "desktop.sqlite") }
}

function original(path: string) {
  const { ino, mtimeNs } = statSync(path, { bigint: true })
  return { ino, mtimeNs, digest: hash("sha256", readFileSync(path)) }
}

test("R08-AC3·R17-AC4 Local State가 없는 새 데이터 위치에서 확인한 Windows 편집본을 복구한다", async () => {
  const { source, target, file } = slots()
  const prior = {
    isEncryptionAvailable: () => false,
    decryptString: () => {
      throw new Error("no previous profile")
    },
  }
  const disk = openDatabase(source)
  const key = {
    draftId: "d",
    workspaceId: "w",
    rootIdentity: "volume:root",
    relativePath: "한글.md",
    version: "initial",
    revision: 0,
  }
  const body = { original: "원본", edited: "다음 버전에서 열기", bom: true, generation: "test" }
  let stored: DraftKey
  try {
    disk.exec(`INSERT INTO projects(id,rootKey,displayPath,name,sortOrder) VALUES('p','key','root','프로젝트',0);
  INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity) VALUES('w','p','local','key','root','volume:root');`)
    const drafts = new EditorDrafts(disk, new DraftEncryption(prior, () => objectHelper, source))
    await drafts.prepare()
    stored = drafts.save(key, body)
  } finally {
    disk.close()
  }
  const sourceImage = original(file)
  await copySlot(source, target)
  expect(original(file)).toEqual(sourceImage)
  expect(readdirSync(target)).not.toContain("Local State")
  using copy = openDatabase(target)
  const drafts = new EditorDrafts(copy, new DraftEncryption(prior, () => objectHelper, target))
  await drafts.prepare(stored)
  expect(drafts.read(stored)).toEqual(body)
  expect(idle(copy)).toBe(false)
})

test("R17-AC4 구버전의 선택·초안을 보존하고 전환 후보만 변환한다", async () => {
  const { source, target, file } = slots()
  using old = new DatabaseSync(file)
  old.exec(`${legacyNotifications}
    DROP TABLE editorDrafts; DROP TABLE terminalLeases; DROP TABLE toolSessions; DROP TABLE mutations; DROP TABLE requests; DROP TABLE worktreeIntents;
    DROP TABLE usageCursor;
    ALTER TABLE usage DROP COLUMN rowHash;
    ALTER TABLE usage DROP COLUMN costReason;
    ALTER TABLE usage DROP COLUMN outcome;
    ALTER TABLE usage DROP COLUMN api;
    ALTER TABLE usage DROP COLUMN cacheRead;
    ALTER TABLE usage DROP COLUMN cacheWrite;
    PRAGMA user_version=2;
    INSERT INTO projects(id,rootKey,displayPath,name,sortOrder) VALUES('p','key','root','프로젝트',0);
    INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
      VALUES('w','p','local','key','root','volume:file');
    INSERT INTO sessions VALUES('s','w');
    INSERT INTO recovery(sessionId,kind,itemKey,revision,body,updatedAt)
      VALUES('s','composer','draft',2,'초안',100);
    UPDATE appState SET selectedSessionId='s';`)
  old.close()
  const before = original(file)
  await copySlot(source, target)
  using copy = new DatabaseSync(join(target, "desktop.sqlite"), { readOnly: true })
  expect(copy.prepare("PRAGMA user_version").get()?.user_version).toBe(2)
  copy.close()
  using migrated = openDatabase(target)
  expect(migrated.prepare("PRAGMA user_version").get()?.user_version).toBeGreaterThan(2)
  expect(
    migrated
      .prepare("SELECT body FROM appState JOIN recovery ON selectedSessionId=sessionId")
      .get(),
  ).toEqual({ body: "초안" })
  expect(readdirSync(source)).toEqual(["desktop.sqlite"])
  expect(original(file)).toEqual(before)
})

test("R17-AC4 보존된 대화는 옮기고 전달 불명·미소비·다른 복구 작업은 보류한다", async () => {
  const { source, target } = slots()
  using db = openDatabase(source)
  db.exec(`INSERT INTO projects(id,rootKey,displayPath,name,sortOrder) VALUES('p','key','root','프로젝트',0);
 INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity) VALUES('w','p','local','key','root','volume:file');
 INSERT INTO sessions VALUES('s','w'),('t','w');
 INSERT INTO recovery(sessionId,kind,itemKey,revision,body,updatedAt) VALUES('s','composer','input',2,'한글',100),('t','composer','input',4,'두 번째',201);
 INSERT INTO runs VALUES('r','s','aborted',0,10,'cancel');
 INSERT INTO requests VALUES('a','s','r','steer',1,'작업 중','anchor',NULL);
 `)
  expect(idle(db)).toBe(false)
  db.exec("UPDATE requests SET reason='unknown'")
  expect(idle(db)).toBe(false)
  for (const reason of ["removed", "rejected", "returned"]) {
    db.prepare("UPDATE requests SET reason=?").run(reason)
    expect(idle(db)).toBe(true)
  }
  db.exec("UPDATE recovery SET itemKey='misc' WHERE sessionId='t'")
  expect(idle(db)).toBe(false)
  db.exec("UPDATE recovery SET itemKey='input' WHERE sessionId='t'")
  db.close()
  await copySlot(source, target)
  using reopened = openDatabase(target)
  expect(reopened.prepare("SELECT body,revision FROM recovery ORDER BY sessionId").all()).toEqual([
    { body: "한글", revision: 2 },
    { body: "두 번째", revision: 4 },
  ])
  expect(reopened.prepare("SELECT reason,body,kind FROM requests").all()).toEqual([
    { reason: "returned", body: "작업 중", kind: "steer" },
  ])
  expect(idle(reopened)).toBe(true)
})

test("R17-AC4 설정은 바이트 그대로, 이전 백업·인증·실행 환경은 복제하지 않는다", async () => {
  const { source, target } = slots()
  const settings = join(source, "settings.json")
  writeFileSync(settings, `${JSON.stringify({ ...defaults, updateChannel: "beta" }, null, 2)}\r\n`)
  const before = original(settings)
  for (const name of ["desktop-update.bin", "Local State", "diagnostics.json", "Preferences"])
    writeFileSync(join(source, name), "private")
  for (const name of ["desktop-v2-ABC123", "Cache", "omp", ".omp", "Local Storage"]) {
    mkdirSync(join(source, name))
    writeFileSync(join(source, name, "item"), "private")
  }
  await copySlot(source, target)
  expect(readdirSync(target).sort()).toEqual(["desktop.sqlite", "settings.json"])
  expect(original(join(target, "settings.json")).digest).toBe(before.digest)
  expect(original(settings)).toEqual(before)
})

test.each([
  ["잘림", "{"],
  ["신버전", JSON.stringify({ ...defaults, schemaVersion: 2 })],
  ["임의 필드", JSON.stringify({ ...defaults, extra: true })],
  ["중복 필드", `{"theme":"invalid",${JSON.stringify(defaults).slice(1)}`],
  ["용량 초과", JSON.stringify(defaults).padEnd(65537)],
])("R17-AC4 %s 설정은 기본값으로 대체하지 않는다", async (_, content) => {
  const { source, target } = slots()
  const settings = join(source, "settings.json")
  writeFileSync(settings, content)
  const before = original(settings)
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(original(settings)).toEqual(before)
  expect(readdirSync(target)).not.toContain("settings.json")
})

test.each([false, true])("R17-AC4 원본 불변·WAL 커밋 보존 (SHM=%s)", async (shm) => {
  const { source, target, file } = slots()
  const live = join(source, "live")
  mkdirSync(live)
  using db = openDatabase(live)
  db.exec(`PRAGMA journal_mode=WAL; UPDATE appState SET openItems='["wal"]';`)
  for (const suffix of shm ? ["", "-wal", "-shm"] : ["", "-wal"])
    copyFileSync(join(live, `desktop.sqlite${suffix}`), file + suffix)
  db.close()
  rmSync(live, { recursive: true })
  const before = readdirSync(source).map((name) => original(join(source, name)))
  await copySlot(source, target)
  expect(readdirSync(source).map((name) => original(join(source, name)))).toEqual(before)
  expect(readdirSync(target)).toEqual(["desktop.sqlite"])
  using restored = openDatabase(target)
  expect(restored.prepare("SELECT openItems FROM appState").get()?.openItems).toBe('["wal"]')
})

test.each(["-journal", "-shm", "-wal"])("R17-AC4 미확인 %s 차단", async (suffix) => {
  const { source, target, file } = slots()
  const pending = file + suffix
  writeFileSync(pending, "unknown")
  const before = original(pending)
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(original(pending)).toEqual(before)
})

test("R17-AC4 WAL 모드의 정상 종료본도 보조 파일을 만들지 않고 복제한다", async () => {
  const { source, target, file } = slots()
  using db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; UPDATE appState SET openItems='["closed"]';`)
  db.close()
  const before = original(file)
  await copySlot(source, target)
  expect(readdirSync(source)).toEqual(["desktop.sqlite"])
  expect(original(file)).toEqual(before)
  using copy = openDatabase(target)
  expect(copy.prepare("SELECT openItems FROM appState").get()?.openItems).toBe('["closed"]')
})

test("R17-AC4 WAL 마지막 커밋의 손상을 이전 상태로 오인하지 않는다", async () => {
  const { source, target, file } = slots()
  using db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; UPDATE appState SET openItems='["changed"]';`)
  const pending = readFileSync(`${file}-wal`)
  db.close()
  writeFileSync(`${file}-wal`, pending.subarray(0, -1))
  const before = original(`${file}-wal`)
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(original(`${file}-wal`)).toEqual(before)
})

test.each([
  "PRAGMA user_version=999",
  "CREATE TRIGGER reset AFTER INSERT ON projects BEGIN DELETE FROM recovery; END;",
  "PRAGMA foreign_keys=OFF; INSERT INTO sessions VALUES('s','unknown');",
])("R17-AC4 스키마·무결성 오류 차단: %s", async (change) => {
  const { source, target, file } = slots()
  using db = new DatabaseSync(file)
  db.exec(change)
  db.close()
  const before = original(file)
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(original(file)).toEqual(before)
  expect(readdirSync(target)).toEqual([])
})

function checkpoint(source: string) {
  const dir = join(source, "checkpoint-objects")
  mkdirSync(dir)
  function put(bytes: Buffer) {
    const key = hash("sha256", bytes)
    writeFileSync(join(dir, key), bytes)
    return key
  }
  const contents = Buffer.alloc(270000, 7)
  const blob = put(contents)
  const empty = put(Buffer.alloc(0))
  const ref = put(
    Buffer.from(
      JSON.stringify({
        version: 1,
        id: "c",
        runId: "r",
        sessionId: "s",
        projectId: "p",
        workspaceId: "w",
        generation: "g",
        rootIdentity: "1:2",
        tree: {
          files: [
            {
              relativePath: "file",
              parentIdentity: "1:2",
              file: { exists: true, size: contents.length, sha256: blob, identity: "1:3", mode: 0 },
            },
          ],
          directories: [],
          excluded: [],
        },
        index: { git: false },
      }),
    ),
  )
  using db = openDatabase(source)
  db.exec(`INSERT INTO projects(id,rootKey,displayPath,name,sortOrder) VALUES('p','key','root','작업',0);
    INSERT INTO workspaces(id,projectId,kind,rootKey,displayPath,identity)
      VALUES('w','p','local','key','root','1:2');
    INSERT INTO sessions VALUES('s','w');
    INSERT INTO runs(id,sessionId,state,startedAt) VALUES('r','s','completed',1);`)
  db.prepare("INSERT INTO checkpoints VALUES('c','r','completed',1,?)").run(ref)
  return { dir, blob, empty, ref }
}

test("R17-AC4 게시 전 중단된 보호 객체를 기존 슬롯에만 격리하고 확정본을 복사한다", async () => {
  const { source, target } = slots()
  const { blob } = checkpoint(source)
  const dir = join(source, "checkpoint-staging")
  mkdirSync(dir)
  const residue = join(dir, `${blob}.8610ed3c-b9a4-4064-ba8e-0f70fe092358.tmp`)
  writeFileSync(residue, "unfinished")
  await copySlot(source, target)
  expect(readFileSync(residue, "utf8")).toBe("unfinished")
  expect(readdirSync(target)).not.toContain("checkpoint-staging")
  expect(original(join(target, "checkpoint-objects", blob)).digest).toBe(blob)
})

test("R17-AC4 복구 지점의 원본·빈 파일을 후보에 독립 복제한다", async () => {
  const { source, target } = slots()
  const { dir, blob, empty, ref } = checkpoint(source)
  await copySlot(source, target)
  using db = openDatabase(target)
  expect(db.prepare("SELECT sourceRef FROM checkpoints").get()?.sourceRef).toBe(ref)
  const dest = join(target, "checkpoint-objects")
  expect(readdirSync(dest).sort()).toEqual([blob, empty, ref].sort())
  for (const name of [blob, empty, ref]) {
    const copy = original(join(dest, name))
    expect(copy.digest).toBe(name)
    expect(copy.ino).not.toBe(original(join(dir, name)).ino)
  }
})

test.each(["원본 누락", "메타데이터 누락", "해시 불일치", "임시 파일", "하위 폴더", "하드 링크"])(
  "R17-AC4 복구 객체 %s 시 불완전한 사본을 승인하지 않는다",
  async (damage) => {
    const { source, target } = slots()
    const { dir, blob, ref } = checkpoint(source)
    if (damage === "원본 누락") rmSync(join(dir, blob))
    if (damage === "메타데이터 누락") rmSync(join(dir, ref))
    if (damage === "해시 불일치") writeFileSync(join(dir, blob), "tamper")
    if (damage === "임시 파일") writeFileSync(join(dir, "unknown.tmp"), "unfinished")
    if (damage === "하위 폴더") mkdirSync(join(dir, "0".repeat(64)))
    if (damage === "하드 링크") linkSync(join(dir, blob), join(target, "..", "link"))
    const names = readdirSync(dir)
    await expect(copySlot(source, target)).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(names)
  },
)

test("R17-AC4 최초 슬롯만 빈 상태를 허용하며 기존 후보는 덮어쓰지 않는다", async () => {
  const { source, target } = slots()
  await copySlot(undefined, target)
  expect(readdirSync(target)).toEqual([])
  const existing = join(target, "settings.json")
  writeFileSync(existing, "keep")
  await expect(copySlot(undefined, target)).rejects.toThrow()
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(readFileSync(existing, "utf8")).toBe("keep")
})

test("R17-AC4 중첩·정션·비정규 슬롯 경로로 복제하지 않는다", async () => {
  const { source, target } = slots()
  const child = join(source, "child")
  mkdirSync(child)
  const alias = `${source}-alias`
  symlinkSync(source, alias, "junction")
  await expect(copySlot(source, child)).rejects.toThrow()
  await expect(copySlot(alias, target)).rejects.toThrow()
  await expect(copySlot(`${source}\\..\\원본`, target)).rejects.toThrow()
  await expect(copySlot(source, `${target}\\.`)).rejects.toThrow()
  expect(readdirSync(child)).toEqual([])
  expect(readdirSync(target)).toEqual([])
})

test("R17-AC4 다중 링크·외부 객체 디렉터리는 따라가지 않는다", async () => {
  const { source, target, file } = slots()
  const link = `${source}-copy`
  linkSync(file, link)
  await expect(copySlot(source, target)).rejects.toThrow()
  rmSync(link)
  symlinkSync(target, join(source, "checkpoint-objects"), "junction")
  await expect(copySlot(source, target)).rejects.toThrow()
  expect(readdirSync(target)).toEqual([])
})

test.each(["settings.json.tmp", "SETTINGS.JSON", "desktop.sqlite.tmp", "extra.dat"])(
  "R17-AC4 관리 영역의 미확인 항목 %s는 누락 처리하지 않는다",
  async (name) => {
    const { source, target } = slots()
    writeFileSync(join(source, name), JSON.stringify(defaults))
    await expect(copySlot(source, target)).rejects.toThrow()
    expect(readdirSync(target)).toEqual([])
  },
)

test.each(["원본", "후보"])("R17-AC4 복제 도중 %s 설정이 바뀌면 승인하지 않는다", async (which) => {
  const { source, target } = slots()
  const original = JSON.stringify(defaults)
  writeFileSync(join(source, "settings.json"), original)
  const copying = copySlot(source, target)
  const changed = join(which === "원본" ? source : target, "settings.json")
  const other = JSON.stringify({ ...defaults, locale: "en" })
  writeFileSync(changed, other)
  await expect(copying).rejects.toThrow()
  expect(readFileSync(changed, "utf8")).toBe(other)
})
