import { execFileSync } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import { DraftEncryption } from "../files/draft-encryption"
import { DesktopError } from "../ipc"
import { inspectRoot } from "../paths"
import { type Mutation, mutate, startHelper } from "./mutation"

const windows = process.platform === "win32" && process.arch === "x64"

function request(root: string, relativePath: string): Mutation {
  const rootIdentity = inspectRoot(root).identity
  const bytes = Buffer.from([0, 10, 13, 255])
  return {
    kind: "write",
    id: randomUUID(),
    root,
    rootIdentity,
    parentIdentity: rootIdentity,
    relativePath,
    previous: null,
    next: { bytes, sha256: hash("sha256", bytes) },
  }
}

// 실제 파이프에서 거절·오류를 내는 시험 상대. 대상 파일을 열거나 변경하지 않는다.
const peer = (reattach: string) => `using System;
using System.Text;
class Peer {
  static int Main() {
    var input = new System.IO.StreamReader(Console.OpenStandardInput(), Encoding.GetEncoding(28591));
    string line = input.ReadLine();
    if (line.StartsWith("K1 OPEN ")) {
      string data = line.Substring(8);
      int scenario = Convert.FromBase64String(data)[0];
      string raw = Convert.ToBase64String(new byte[scenario == 1 ? 31 : 32]);
      if (scenario == 2) data = "AAAA";
      if (scenario == 3) Console.Error.Write("denied");
      if (scenario == 4) raw = new string('A', 1500);
      if (scenario == 5) raw += "!";
      if (scenario == 6) { input.ReadLine(); return 1; }
      Console.Write("KEY " + data + " " + raw + "\\n");
      if (scenario == 8) Console.Write("EXTRA\\n");
      return scenario == 7 ? 1 : 0;
    }
    if (line == "${reattach}") {
      Console.Write("READY -\\n");
      if (input.ReadLine() != "DATA") return 2;
      Console.Write("PREPARED\\n");
      if (input.ReadLine() != "GO") return 2;
      Console.Write("DONE\\n");
      return 0;
    }
    string[] m = line.Split(' ');
    if (m.Length != 11 || m[0] != "M1" || m[1] != "write" || m[7] != "-" || m[8] != "-" || m[10] != "4") return 2;
    if (Environment.GetEnvironmentVariable("COMPlus_DesktopProbe") != null) return 2;
    if (Environment.GetEnvironmentVariable("USERPROFILE") == "fixture") return 2;
    string name = Encoding.UTF8.GetString(Convert.FromBase64String(m[4]));
    if (name == "refuse") { Console.Write("ERROR conflict\\n"); return 1; }
    string id = m[5].Split(':')[0] + ":321";
    if (name == "overlong") { Console.Write(new string('x', 43)); input.ReadLine(); return 1; }
    if (name == "early") { Console.Write("PREPARED\\n"); return 1; }
    if (name == "alias") id = m[5];
    Console.Write("READY " + id + "\\n");
    if (input.ReadLine() != "DATA" || input.Read() != 0 || input.Read() != 10 || input.Read() != 13 || input.Read() != 255) return 2;
    Console.Write("PREPARED\\n");
    if (input.ReadLine() != "GO") return 2;
    Console.Write("DETACHED\\n");
    if (input.ReadLine() != "GO") return 2;
    Console.Write("PUBLISHED " + id + (name == "mismatch" ? "1" : "") + "\\n");
    if (input.ReadLine() != "GO") return 2;
    Console.Write(name == "extra" ? "DONE\\nX" : "DONE\\n");
    return name == "nonzero" ? 1 : 0;
  }
}`

describe.runIf(windows)("R10-AC3 · M1 거절", () => {
  let dir: string
  let root: string
  let reattach: Mutation
  let helper: { path: string; sha256: string }
  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-m1-")))
    root = join(dir, "작업 위치")
    const bin = join(dir, "도우미")
    mkdirSync(root)
    mkdirSync(bin)
    const path = join(bin, "mutation.exe")
    const SystemRoot = process.env.SystemRoot as string
    const parent = join(root, "하위")
    mkdirSync(parent)
    const input = request(root, "하위/원본")
    const parentIdentity = inspectRoot(parent).identity
    const held = join(parent, `.omp-desktop-${input.id}.held`)
    writeFileSync(held, "분리한 원본")
    const { dev, ino } = lstatSync(held, { bigint: true })
    const previous = { identity: `${dev}:${ino}`, sha256: hash("sha256", "분리한 원본") }
    reattach = { ...input, kind: "reattach", parentIdentity, previous, next: null }
    const target = Buffer.from("하위/원본").toString("base64")
    const base = Buffer.from(root).toString("base64")
    const line = `M1 reattach ${input.id} ${base} ${target} ${input.rootIdentity} ${parentIdentity} ${previous.identity} ${previous.sha256} - 0`
    writeFileSync(join(dir, "peer.cs"), peer(line))
    execFileSync(
      join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      ["/nologo", "/noconfig", "/platform:x64", `/out:${path}`, "peer.cs"],
      { cwd: dir, env: { SystemRoot, TEMP: dir, TMP: dir }, windowsHide: true, timeout: 10_000 },
    )
    helper = { path, sha256: hash("sha256", readFileSync(path)) }
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("R08-AC3 긴 응답·진단 출력·변조·과소 키·비정상 종료를 받아도 새 키로 열지 않는다", async () => {
    const prior = {
      isEncryptionAvailable: () => false,
      decryptString: () => {
        throw new Error("no legacy")
      },
    }
    for (const scenario of [1, 2, 3, 4, 5, 7, 8]) {
      const storage = new DraftEncryption(prior, () => helper, root)
      const header = Buffer.concat([Buffer.from("OMPDRAFT\x02"), Buffer.from([0, 1, scenario])])
      await expect(storage.prepare(header, false)).rejects.toThrow("disconnected")
      expect(() => storage.encryptString("보호할 글")).toThrow("disconnected")
    }
  })
  test("R08-AC3 멈춘 Windows 보호 도우미는 기한에 회수하고 편집본을 확인하지 않는다", async () => {
    const storage = new DraftEncryption(
      {
        isEncryptionAvailable: () => false,
        decryptString: () => {
          throw new Error("no legacy")
        },
      },
      () => helper,
      root,
    )
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const response = expect(
        storage.prepare(
          Buffer.concat([Buffer.from("OMPDRAFT\x02"), Buffer.from([0, 1, 6])]),
          false,
        ),
      ).rejects.toThrow("disconnected")
      vi.advanceTimersByTime(5000)
      await response
      expect(() => storage.encryptString("미확인")).toThrow("disconnected")
    } finally {
      vi.useRealTimers()
    }
  })

  test("R10-AC4 · 분리한 원본 복귀는 같은 의도·대상·원본 참조로 본문 없이 두 번 승인한다", async () => {
    const advance = vi.fn(async () => {})
    await mutate(helper, reattach, advance)
    expect(advance.mock.calls).toEqual([
      ["ready", undefined],
      ["prepared", undefined],
    ])
  })

  test("R10-AC4 · 원본 근거가 없거나 새 본문·예약 이름이 섞인 복귀는 승인하지 않는다", async () => {
    const advance = vi.fn(async () => {})
    const prefix = `하위/.omp-desktop-${reattach.id}`
    for (const patch of [
      { previous: null },
      { next: request(root, "추가").next },
      { relativePath: `${prefix}.stage` },
      { relativePath: `${prefix}.HELD` },
      { relativePath: "하위/../원본" },
      { relativePath: "하위/원본:stream" },
      { relativePath: undefined },
      { root: null },
    ]) {
      const input = { ...reattach, ...patch } as Mutation
      await expect(mutate(helper, input, advance)).rejects.toMatchObject({ code: "invalid" })
    }
    expect(advance).not.toHaveBeenCalled()
  })

  test("R10-AC4 · 대상 점유·다른 부모·분리본 부재와 같은 내용의 다른 파일도 복귀를 막는다", async () => {
    const target = join(root, "하위", "외부본")
    writeFileSync(target, "외부 편집")
    const elsewhere = { relativePath: "원본", parentIdentity: reattach.rootIdentity }
    const other = join(root, `.omp-desktop-${reattach.id}.held`)
    writeFileSync(other, "분리한 원본")
    const advance = vi.fn(async () => {})
    for (const patch of [
      { relativePath: "하위/외부본" },
      { parentIdentity: reattach.rootIdentity },
      { id: randomUUID() },
      elsewhere,
    ]) {
      await expect(mutate(helper, { ...reattach, ...patch }, advance)).rejects.toMatchObject({
        code: "conflict",
      })
    }
    linkSync(other, join(root, "별칭"))
    await expect(mutate(helper, { ...reattach, ...elsewhere }, advance)).rejects.toMatchObject({
      code: "denied",
    })
    expect(advance).not.toHaveBeenCalled()
    expect(readFileSync(target, "utf8")).toBe("외부 편집")
    expect(readFileSync(other, "utf8")).toBe("분리한 원본")
  })

  test("격리된 도우미가 보고한 충돌은 진행 없이 호출자에게 전달한다", async () => {
    vi.stubEnv("COMPlus_DesktopProbe", "fixture")
    vi.stubEnv("USERPROFILE", "fixture")
    try {
      const advance = vi.fn(async () => {})
      await expect(mutate(helper, request(root, "refuse"), advance)).rejects.toMatchObject({
        code: "conflict",
      })
      expect(advance).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test("응답 크기·순서·정체·종료를 따로 검증하고 불일치 단계는 승인하지 않는다", async () => {
    for (const [name, count] of [
      ["overlong", 0],
      ["early", 0],
      ["alias", 0],
      ["mismatch", 3],
      ["extra", 4],
      ["nonzero", 4],
    ] as const) {
      const advance = vi.fn(async () => {})
      await expect(mutate(helper, request(root, name), advance)).rejects.toMatchObject({
        code: "io",
      })
      expect(advance).toHaveBeenCalledTimes(count)
    }
  })

  test("도우미를 검증한 뒤 기한이 지났으면 시작하지 않는다", async () => {
    const parent = inspectRoot(root).identity
    const deadline = performance.now()
    const start = async (candidate: typeof helper) => {
      const { child } = startHelper(candidate, parent, deadline)
      const closed = once(child, "close")
      child.kill()
      await closed
    }
    await expect(start({ ...helper, sha256: "0".repeat(64) })).rejects.toMatchObject({
      code: "denied",
    })
    await expect(start(helper)).rejects.toMatchObject({ code: "timeout" })
  })
  test("동기식 승인 검사가 기한을 넘기면 예약 타이머가 실행되기 전에도 게시를 허가하지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["performance"] })
    const steps: string[] = []
    try {
      await expect(
        mutate(helper, request(root, "지연"), async (phase) => {
          steps.push(phase)
          if (phase === "detached") vi.advanceTimersByTime(60_001)
        }),
      ).rejects.toMatchObject({ code: "io" })
    } finally {
      vi.useRealTimers()
    }
    expect(steps).toEqual(["ready", "prepared", "detached"])
  })

  test("작업 루트가 도우미 설치본을 포함해도 그 폴더에는 쓰지 않는다", async () => {
    const input = request(dir, "도우미/mutation.exe.config")
    input.parentIdentity = inspectRoot(join(dir, "도우미")).identity
    const advance = vi.fn(async () => {})
    await expect(mutate(helper, input, advance)).rejects.toMatchObject({ code: "denied" })
    expect(advance).not.toHaveBeenCalled()
  })

  test("변조·설정 파일·링크가 있는 도우미는 승인 요청 없이 차단한다", async () => {
    const advance = vi.fn(async () => {})
    const input = request(root, "refuse")
    const blocked = (path: string) =>
      expect(mutate({ ...helper, path }, input, advance)).rejects.toMatchObject({ code: "denied" })
    const other = join(dir, "복사")
    mkdirSync(other)
    const copy = join(other, "mutation.exe")
    writeFileSync(copy, Buffer.concat([readFileSync(helper.path), Buffer.from([1])]))
    await blocked(copy)
    writeFileSync(copy, readFileSync(helper.path))
    const alias = join(dir, "바로가기")
    symlinkSync(other, alias, "junction")
    await blocked(join(alias, "mutation.exe"))
    writeFileSync(`${copy}.config`, "<configuration/>")
    await blocked(copy)
    rmSync(`${copy}.config`)
    linkSync(copy, join(dir, "alias.exe"))
    await blocked(copy)
    expect(advance).not.toHaveBeenCalled()
  })

  test("다른 의도 정리·예약명 쓰기·명령 경계 이탈·잘못된 원본 참조는 준비 전에 거절한다", async () => {
    const valid = request(root, "새 문서")
    const reserved = `.omp-desktop-${valid.id}.held`
    const clean = {
      kind: "clean" as const,
      previous: {
        identity: `${valid.rootIdentity.split(":")[0]}:12`,
        sha256: hash("sha256", "original"),
      },
      next: null,
    }
    const advance = vi.fn(async () => {})
    for (const patch of [
      { ...clean, relativePath: "원본" },
      { ...clean, relativePath: reserved, id: randomUUID() },
      { relativePath: reserved },
      { relativePath: ".git/index" },
      { relativePath: "../문서" },
      { relativePath: "문서:alias" },
      { relativePath: "문서\ud800" },
      { relativePath: "\ufeff문서" },
      { relativePath: "a".repeat(32768) },
      { id: `${valid.id}\nGO` },
      { parentIdentity: "01:2" },
      { next: { bytes: Buffer.alloc(0), sha256: "a".repeat(64) } },
      { previous: { identity: "1:1", sha256: `${"a".repeat(64)}\nGO` } },
      { next: null },
    ]) {
      await expect(mutate(helper, { ...valid, ...patch }, advance)).rejects.toMatchObject({
        code: "invalid",
      })
    }
    expect(advance).not.toHaveBeenCalled()
  })
  test("게시 전에 준비 정체와 원시 바이트를 확인하고 각 단계별로 허가를 받는다", async () => {
    const input = request(root, "한글")
    const id = `${input.rootIdentity.split(":")[0]}:321`
    const steps: string[] = []
    await mutate(helper, input, async (phase, identity) => {
      await setImmediate()
      steps.push(`${phase} ${identity ?? "-"}`)
    })
    expect(steps).toEqual([`ready ${id}`, "prepared -", "detached -", `published ${id}`])
  })
})

describe.runIf(windows)("R10-AC4 · NTFS 게시", () => {
  let dir: string
  let root: string
  let helper: { path: string; sha256: string }

  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-publish-")))
    root = join(dir, "작업 위치")
    mkdirSync(root)
    const bin = join(dir, "도우미")
    const sha256 = execFileSync(process.execPath, ["scripts/build-mutation.mjs", bin], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    })
    helper = { path: join(bin, "mutation.exe"), sha256 }
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("게시 기록 실패 시 원본을 남기고 확인한 분리본만 별도 정리한다", async () => {
    const create = request(root, "한글-e\u0301-𐐷")
    const path = join(root, create.relativePath)
    function snapshot() {
      const { dev, ino } = lstatSync(path, { bigint: true })
      return { identity: `${dev}:${ino}`, sha256: hash("sha256", readFileSync(path)) }
    }
    const steps: string[] = []
    await mutate(helper, create, async (phase, id) => {
      if (id) steps.push(`${phase}:${id}`)
    })
    const previous = snapshot()
    expect(readFileSync(path)).toEqual(create.next?.bytes)
    expect(steps).toEqual([`ready:${previous.identity}`, `published:${previous.identity}`])

    const id = randomUUID()
    const bytes = Buffer.alloc(0)
    await expect(
      mutate(
        helper,
        { ...create, id, previous, next: { bytes, sha256: hash("sha256", bytes) } },
        async (phase) => {
          if (phase === "published") throw new DesktopError("stale")
        },
      ),
    ).rejects.toMatchObject({ code: "stale" })
    const held = `.omp-desktop-${id}.held`
    expect(readFileSync(join(root, held))).toEqual(create.next?.bytes)
    expect(readFileSync(path)).toEqual(bytes)

    const clean: Mutation = {
      ...create,
      kind: "clean",
      id,
      relativePath: held,
      previous,
      next: null,
    }
    const phases: string[] = []
    await mutate(helper, clean, async (phase) => {
      phases.push(phase)
    })
    expect(phases).toEqual(["ready", "prepared"])
    expect(existsSync(join(root, held))).toBe(false)
    expect(readFileSync(path)).toEqual(bytes)
    await mutate(
      helper,
      { ...create, id: randomUUID(), previous: snapshot(), next: null },
      async () => {},
    )
    expect(existsSync(path)).toBe(false)
  })

  test("준비 뒤 승인이 멈추면 자식을 회수하고 대상과 준비본을 유지한다", async () => {
    const input = request(root, "중단")
    const target = join(root, input.relativePath)
    writeFileSync(target, "기존")
    const { dev, ino } = lstatSync(target, { bigint: true })
    input.previous = { identity: `${dev}:${ino}`, sha256: hash("sha256", "기존") }
    const suspended = Promise.withResolvers<void>()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await expect(
        mutate(helper, input, async (phase) => {
          if (phase === "prepared") {
            vi.advanceTimersByTime(60_001)
            await suspended.promise
          }
        }),
      ).rejects.toMatchObject({ code: "io" })
    } finally {
      suspended.resolve()
      vi.useRealTimers()
    }
    expect(readFileSync(target, "utf8")).toBe("기존")
    expect(readFileSync(join(root, `.omp-desktop-${input.id}.stage`))).toEqual(input.next?.bytes)
  })

  test("준비 상태를 기록하는 동안 원래 요청 바이트가 바뀌면 그 내용을 디스크에 보내지 않는다", async () => {
    const input = request(root, "변경")
    const steps: string[] = []
    await expect(
      mutate(helper, input, async (phase) => {
        steps.push(phase)
        if (phase === "ready") input.next?.bytes.fill(1)
      }),
    ).rejects.toMatchObject({ code: "conflict" })
    expect(steps).toEqual(["ready"])
    expect(existsSync(join(root, input.relativePath))).toBe(false)
    expect(readFileSync(join(root, `.omp-desktop-${input.id}.stage`))).toEqual(Buffer.alloc(0))
  })
})
