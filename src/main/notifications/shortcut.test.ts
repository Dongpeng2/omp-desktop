import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { beforeAll, describe, expect, test } from "vitest"
import { installedTarget, notificationRoute, registered } from "./shortcut"

test("설치 루트와 버전이 모두 정규 형식이어야 한다", () => {
  const root = "C:\\Local\\Programs\\OMPDesktop\\versions"
  function valid(versions: string, version: string) {
    return registered(versions, {
      target: `${versions}\\${version}\\OMP-Desktop-${version}-Installed-x64.exe`,
      appUserModelId: "OMPDesktop.Installed",
      args: "",
    })
  }
  expect(valid(root, "2.3.4")).toBe(true)
  for (const version of ["1.0", "1.2.3-alpha.1", "1.0.0-beta.a", `${"1".repeat(93)}.0.0`]) {
    expect(valid(root, version)).toBe(false)
  }
  for (const path of [
    "C:versions",
    "\\\\host\\versions",
    "C:\\%APPDATA%\\versions",
    "C:\\..\\versions",
    "C:\\versions:ads",
  ]) {
    expect(valid(path, "2.3.4")).toBe(false)
  }
})

// Only Shortcut.Create is linked. Return its stream; never persist or open a .lnk.
const fixture = `using System;
using OmpDesktop;
class Fixture {
  [STAThread] static void Main(string[] args) {
    using (var stream = Shortcut.Create(args[0], "OMPDesktop.Installed"))
      stream.CopyTo(Console.OpenStandardOutput());
  }
}`

describe.runIf(process.platform === "win32")("R07-AC3 · 설치 프로그램의 바로가기", () => {
  let versions: string
  let target: string
  let bytes: Buffer

  beforeAll(() => {
    const root = resolve(import.meta.dirname, "../../..")
    if (!/^[a-z]:\\/i.test(root) || realpathSync.native(root) !== root)
      throw new Error("local fixture only")
    const dir = mkdtempSync(join(root, "shortcut-"))
    try {
      const SystemRoot = process.env.SystemRoot as string
      const options = {
        env: { SystemRoot, TEMP: dir, TMP: dir },
        windowsHide: true,
        timeout: 10_000,
      }
      const helper = join(dir, "Fixture.exe")
      const source = join(dir, "Fixture.cs")
      writeFileSync(source, fixture)
      execFileSync(
        join(SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        [
          "/nologo",
          "/noconfig",
          "/platform:x64",
          "/define:FIXTURE",
          `/out:${helper}`,
          source,
          join(root, "native/installer/Shortcut.cs"),
        ],
        options,
      )
      versions = join(dir, "Local", "Programs", "OMPDesktop", "versions")
      target = join(versions, "1.0.0-beta.1", "OMP-Desktop-1.0.0-beta.1-Installed-x64.exe")
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, "", { flag: "wx" })
      bytes = execFileSync(helper, [target], options)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("일반 배포본에서만 알리며 바로가기와 실행 파일이 중간에 바뀌면 중단한다", () => {
    let shortcut: Buffer | undefined = bytes
    let launch = true
    let reads = 0
    const owner = {
      local: dirname(dirname(dirname(versions))),
      shortcut() {
        reads++
        return shortcut
      },
      installedLauncher(version: string) {
        return launch && version === "1.0.0-beta.1"
      },
    }
    const packaged = { scope: "OMPDesktop", testRoot: null }
    const live = { mode: "live", target: "Installed" }
    for (const mode of ["recovered", "check"])
      expect(notificationRoute({ ...live, mode }, packaged, owner)).toBeUndefined()
    expect(notificationRoute(live, { ...packaged, testRoot: "trial" }, owner)).toBeUndefined()
    expect(notificationRoute(live, { ...packaged, scope: "test" }, owner)).toBeUndefined()
    expect(notificationRoute({ ...live, target: "Portable" }, packaged, owner)).toBe("Portable")
    const verify = notificationRoute(live, packaged, owner)
    expect(reads).toBe(0)
    if (typeof verify !== "function") throw new Error("installed check required")
    expect(verify()).toBe(true)
    launch = false
    expect(verify()).toBe(false)
    launch = true
    shortcut = bytes.subarray(0, -1)
    expect(verify()).toBe(false)
    shortcut = undefined
    expect(verify()).toBe(false)
    expect(reads).toBe(4)
  })
  test("처음 설치한 버전의 로컬 실행 파일을 정확히 읽는다", () => {
    expect(installedTarget(bytes, versions)).toBe(target)
  })

  test("로컬 경로와 IDList의 드라이브·파일명·작업 폴더가 다르면 거절한다", () => {
    const info = 78 + bytes.readUInt16LE(76)
    const work = info + bytes.readUInt32LE(info)
    for (const index of [
      bytes.indexOf(":\\") - 1,
      bytes.indexOf(Buffer.from("OMP-Desktop-", "utf16le")),
      work + 2,
    ]) {
      const changed = Buffer.from(bytes)
      changed.writeUInt8(0x3f, index)
      expect(installedTarget(changed, versions)).toBeUndefined()
    }
  })

  test("긴 이름만 설치본이고 기본 이름은 다른 실행 파일인 IDList를 거절한다", () => {
    const info = 78 + bytes.readUInt16LE(76)
    let item = 78
    while (item + bytes.readUInt16LE(item) < info - 2) item += bytes.readUInt16LE(item)
    const extension = item + bytes.readUInt16LE(info - 4)
    const alias = Buffer.from("WRONGX~1.EXE\0\0")
    const changed = Buffer.concat([bytes.subarray(0, item + 14), alias, bytes.subarray(extension)])
    const change = changed.length - bytes.length
    changed.writeUInt16LE(bytes.readUInt16LE(76) + change, 76)
    changed.writeUInt16LE(bytes.readUInt16LE(item) + change, item)
    changed.writeUInt16LE(14 + alias.length, info + change - 4)
    expect(installedTarget(changed, versions)).toBeUndefined()
  })

  test("인수·IDList 단독·네트워크·환경 변수·알 수 없는 링크는 사용하지 않는다", () => {
    const info = 78 + bytes.readUInt16LE(76)
    const work = info + bytes.readUInt32LE(info)
    const extra = work + 2 + bytes.readUInt16LE(work) * 2
    for (const [offset, value] of [
      [20, 0x93 | 0x20], // HasArguments
      [20, 0x93 | 0x200], // HasExpString
      [20, 0x93 & ~2], // IDList without LinkInfo
      [20, 0x93 | 0x100], // ForceNoLinkInfo
      [info + 8, 3], // CommonNetworkRelativeLinkAndPathSuffix
      [info + 20, 45], // network offset even with flags cleared
      [info + 32, 4], // remote drive
      [extra + 4, 0xa0000001], // EnvironmentVariableDataBlock
      [extra + 4, 0xa000000c], // VistaAndAboveIDListDataBlock
      [extra + 4, 0xffffffff],
      [64, 1], // unexpected hotkey
    ] as const) {
      const changed = Buffer.from(bytes)
      changed.writeUInt32LE(value, offset)
      expect(installedTarget(changed, versions), `offset ${offset}`).toBeUndefined()
    }
  })

  test("UNC·다른 버전·잘못된 앱 ID와 같은 값의 다른 속성은 거절한다", () => {
    const info = 78 + bytes.readUInt16LE(76)
    const local = info + bytes.readUInt32LE(info + 16)
    const id = bytes.indexOf(Buffer.from("OMPDesktop.Installed", "utf16le"))
    for (const [offset, value] of [
      [local, "\\\\host\\"],
      [local + versions.length + 1, "1.0.0-rc.123"],
      [bytes.indexOf("OMP-Desktop-", local), "OMP-Desktop-1.0.0-beta.2"],
      [id, "X"],
      [id - 13, "\x06"], // pid 6 with the correct text
      [id - 8, "\x1e"], // VT_LPSTR
      [id - 29, "\0"], // wrong property set
    ] as const) {
      const changed = Buffer.from(bytes)
      changed.write(value, offset)
      expect(installedTarget(changed, versions)).toBeUndefined()
    }
  })

  test("잘림·경계 초과·끝 표식 뒤의 추가 데이터는 거절한다", () => {
    const info = 78 + bytes.readUInt16LE(76)
    for (const offset of [76, 78, info, info + 16, info + 28]) {
      const changed = Buffer.from(bytes)
      changed.writeUInt32LE(0xffffffff, offset)
      expect(installedTarget(changed, versions)).toBeUndefined()
    }
    for (const size of [0, 77, info, info + 44, bytes.length - 1]) {
      expect(installedTarget(bytes.subarray(0, size), versions)).toBeUndefined()
    }
    for (const size of [1, 65_537 - bytes.length]) {
      expect(installedTarget(Buffer.concat([bytes, Buffer.alloc(size)]), versions)).toBeUndefined()
    }
  })
})
