import { constants, createHash, generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { authorizeBoot, checkFree, idle } from "./startup"

const scope = `OMPDesktop-Test-${"5".repeat(32)}`
const version = "1.2.3-beta.1"
const inventory = "ab".repeat(32)
const nonce = "31".repeat(16)
const slot = "23".repeat(16)
const keys = generateKeyPairSync("rsa", { modulusLength: 3072 })
function folder() {
  const root = mkdtempSync(join(tmpdir(), "source-"))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  return root
}
function fixture() {
  const testRoot = folder()
  const path = join(testRoot, `OMP-Desktop-${version}-Portable-x64.exe`)
  const record = Buffer.from(`\nOMP-LAUNCHER-1 ${scope} Portable ${version} ${inventory}\n`)
  const length = Buffer.alloc(4)
  length.writeUInt32LE(record.length)
  const body = Buffer.concat([Buffer.from("MZ"), record, length])
  const sig = sign("sha256", body, {
    key: keys.privateKey,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: 32,
  })
  const binary = Buffer.concat([body, sig])
  writeFileSync(path, binary)
  const digest = createHash("sha256").update(binary).digest("hex")
  const root = join(testRoot, scope, "Portable")
  const owner = {
    pid: 87,
    path,
    own: join(root, "runtime", `${version}-${inventory}`, "OMP Desktop.exe"),
    local: testRoot,
  }
  const delivery = {
    scope,
    testRoot,
    inventory: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
  }
  const line = `BOOT ${nonce} 87 live Portable ${inventory} ${digest} ${slot} -`
  return { owner, version, delivery, line, profile: join(root, "profile"), root, binary }
}

test("R17-AC3 서명된 실제 부모도 PID·형식·경로·프로필·실행 내역이 일치할 때만 연다", () => {
  const f = fixture()
  const boot = authorizeBoot(f)
  expect(boot.data).toBe(join(f.root, "data", slot))
  expect(boot.source).toBeUndefined()
  for (const line of [
    f.line.replace(" 87 ", " 88 "),
    f.line.replace("Portable", "Installed"),
    f.line.replace(inventory, "3".repeat(64)),
    f.line.replace(" live ", " check "),
    `${f.line} stale`,
    f.line.replace(slot, ".."),
  ])
    expect(() => authorizeBoot({ ...f, line })).toThrow()
  expect(() => authorizeBoot({ ...f, profile: join(f.root, "data") })).toThrow()
  expect(() => authorizeBoot({ ...f, owner: { ...f.owner, own: f.owner.path } })).toThrow()
  expect(() =>
    authorizeBoot({ ...f, delivery: { ...f.delivery, scope: "OMPDesktop", testRoot: null } }),
  ).toThrow()
  f.binary[0] = 66
  writeFileSync(f.owner.path, f.binary)
  const forged = f.line.replace(
    / [0-9a-f]{64} [0-9a-f]{32} -$/,
    ` ${createHash("sha256").update(f.binary).digest("hex")} ${slot} -`,
  )
  expect(() => authorizeBoot({ ...f, line: forged })).toThrow()
})

test("R17-AC4 후보 점검은 둘로 나뉜 슬롯과 임시 Chromium 프로필만 쓴다", () => {
  const f = fixture()
  const candidate = {
    ...f,
    profile: join(f.root, "probes", slot),
    line: f.line.replace(" live ", " check ").replace(/ -$/, ` ${nonce}`),
  }
  const state = authorizeBoot(candidate)
  expect(state.source).toBe(join(f.root, "data", nonce))
  expect(state.data).toBe(join(f.root, "data", slot))
  expect(() => authorizeBoot({ ...candidate, profile: f.profile })).toThrow()
  expect(() =>
    authorizeBoot({ ...candidate, line: candidate.line.replaceAll(nonce, slot) }),
  ).toThrow()
})

test("R17-AC4 종료 보류는 저장 중인 작업과 복구 초안을 놓치지 않는다", () => {
  const home = folder()
  using db = openDatabase(home)
  expect(idle(db)).toBe(true)
  db.exec("BEGIN IMMEDIATE")
  expect(idle(db)).toBe(false)
  db.exec("ROLLBACK")
  db.exec("PRAGMA foreign_keys=OFF; INSERT INTO recovery VALUES('s','editor','f',1,NULL,'text',0)")
  expect(idle(db)).toBe(false)
  db.exec("DELETE FROM recovery; INSERT INTO runs VALUES('r','s','running',0,NULL,NULL)")
  expect(idle(db)).toBe(false)
  db.exec("UPDATE runs SET endedAt=1,state='completed'")
  expect(idle(db)).toBe(true)
  db.exec(`INSERT INTO mutations(id,sessionId,workspaceId,kind,generation,ordinal,relativePath,rootIdentity,
    parentIdentity,indexRef,preRef,expectedRef,intent,stagedName,detachedName,state,createdAt)
    VALUES ('op',NULL,'w','editor-save','g',0,'file','root','parent','index','before','after','{}','stage','held','detached',3)`)
  expect(idle(db)).toBe(false)
  db.exec("UPDATE mutations SET state='cancelled'")
  db.exec("INSERT INTO terminalLeases VALUES('t','w','g','job','cmd','opening',NULL)")
  expect(idle(db)).toBe(false)
  db.exec("UPDATE terminalLeases SET state='bound',proof='{}'")
  expect(idle(db)).toBe(false)
  db.exec("DELETE FROM terminalLeases")
  expect(idle(db)).toBe(true)
  const required = checkFree(128, 1024, Number.MAX_SAFE_INTEGER)
  expect(() => checkFree(128, 1024, required - 1)).toThrow()
  expect(checkFree(128, 1024, required)).toBe(required)
})
