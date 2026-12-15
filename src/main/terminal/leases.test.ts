import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, onTestFinished, test } from "vitest"
import { openDatabase } from "../database"
import { Projects } from "../projects"
import { Leases } from "./leases"

const proof = {
  utilityPid: 41,
  utilityTime: "133845009999999991",
  utilityImage: "0:10000000000000001",
  helperPid: 42,
  helperTime: "133845009999999992",
  helperImage: "1987654321:10000000000000002",
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "desktop-leases-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(dir)
  onTestFinished(() => db.close())
  const root = join(dir, "작업")
  mkdirSync(root)
  const projects = new Projects(db)
  const { workspaceId } = projects.accept(projects.candidate(root).candidateId)
  return { dir, db, workspaceId, leases: new Leases(db) }
}

test("R08-AC4 결합 전 종료된 탭마다 새 Job 이름과 시작 위치·셸이 남는다", () => {
  const { dir, workspaceId, leases } = setup()
  const terminalId = randomUUID()
  const generation = randomUUID()
  const first = leases.open(workspaceId, terminalId, generation, "wsl:Ubuntu-24.04")
  expect(first).toEqual({
    terminalId,
    workspaceId,
    generation,
    shellId: "wsl:Ubuntu-24.04",
    jobKey: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  const second = leases.open(workspaceId, randomUUID(), randomUUID(), "cmd")
  expect(second.jobKey).not.toBe(first.jobKey)
  expect(() => leases.open(workspaceId, terminalId, randomUUID(), "powershell")).toThrow()
  using db = openDatabase(dir)
  const restarted = new Leases(db)
  expect(restarted.pending()).toEqual([first, second])
  restarted.clear(first)
  expect(leases.pending()).toEqual([second])
})

test("R08-AC4 같은 소유자만 한 번 결합하고 정확한 소멸 확인 대상만 해제한다", () => {
  const { leases, workspaceId, dir } = setup()
  const opened = leases.open(workspaceId, randomUUID(), randomUUID(), "git-bash")
  for (const changed of [
    { workspaceId: randomUUID() },
    { terminalId: randomUUID() },
    { generation: randomUUID() },
    { jobKey: "b".repeat(64) },
    { shellId: "cmd" },
  ]) {
    expect(() => leases.bind({ ...opened, ...changed }, proof)).toThrow("stale")
    expect(() => leases.clear({ ...opened, ...changed })).toThrow("stale")
  }
  const bound = leases.bind(opened, proof)
  expect(bound).toEqual({ ...opened, proof })
  using db = openDatabase(dir)
  const restarted = new Leases(db)
  expect(restarted.pending()).toEqual([bound])
  expect(() => restarted.bind(opened, proof)).toThrow("stale")
  expect(() => restarted.clear(opened)).toThrow("stale")
  const wrong = { ...proof, utilityTime: proof.helperTime }
  expect(() => restarted.clear({ ...bound, proof: wrong })).toThrow("stale")
  expect(leases.pending()).toEqual([bound])
  restarted.clear(bound)
  expect(leases.pending()).toEqual([])
  expect(() => leases.clear(bound)).toThrow("stale")
  expect(() => leases.bind(opened, proof)).toThrow("stale")
})

test("R08-AC4 유효하지 않은 탭·셸·프로세스 증거는 기록하거나 복구하지 않는다", () => {
  const { leases, workspaceId, db } = setup()
  const terminalId = randomUUID()
  const generation = randomUUID()
  const upper = "11223344-5566-4788-9900-AABBCCDDEEFF"
  expect(() => leases.open(upper, terminalId, generation, "cmd")).toThrow("invalid")
  expect(() => leases.open(workspaceId, upper, generation, "cmd")).toThrow("invalid")
  expect(() => leases.open(workspaceId, terminalId, upper, "cmd")).toThrow("invalid")
  for (const shell of ["", "other", "CMD", "wsl:", "wsl:-d", "wsl:Ubuntu --exec bash"]) {
    expect(() => leases.open(workspaceId, terminalId, generation, shell)).toThrow("invalid")
  }
  const opened = leases.open(workspaceId, terminalId, generation, "powershell")
  for (const invalid of [
    { helperPid: proof.utilityPid },
    { helperPid: 0 },
    { utilityPid: 2 ** 32 },
    { utilityTime: "0" },
    { utilityTime: "invalid" },
    { helperTime: "18446744073709551616" },
    { helperTime: "1" },
    { helperImage: "1:0" },
    { helperImage: "1:18446744073709551616" },
    { utilityImage: "4294967296:1" },
    { utilityImage: "image.exe" },
    { command: "dir" },
  ]) {
    expect(() => leases.bind(opened, { ...proof, ...invalid })).toThrow("invalid")
  }
  expect(leases.pending()).toEqual([opened])
  const bound = leases.bind(opened, proof)
  for (const damaged of [
    "{}",
    JSON.stringify({ ...proof, helperPid: 0 }),
    `${JSON.stringify(proof)} `,
  ]) {
    db.prepare("UPDATE terminalLeases SET proof = ?").run(damaged)
    expect(() => leases.pending()).toThrow("io")
    expect(() => leases.clear(bound)).toThrow("stale")
  }
  db.prepare("UPDATE terminalLeases SET proof = ?, jobKey = 'broken'").run(JSON.stringify(proof))
  expect(() => leases.pending()).toThrow("io")
})
