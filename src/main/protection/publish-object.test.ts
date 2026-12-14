import { execFileSync, spawn } from "node:child_process"
import { hash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { createInterface } from "node:readline"
import { expect, test } from "vitest"

function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return `${dev}:${ino}`
}

test("R10·R17 첫 게시·같은 내용의 경합·빈 파일을 1링크 객체로만 확정한다", async () => {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "desktop-publish-"))
  try {
    const out = join(base, "도우미"),
      data = join(base, "데이터")
    const staging = join(data, "checkpoint-staging"),
      objects = join(data, "checkpoint-objects")
    mkdirSync(staging, { recursive: true })
    mkdirSync(objects)
    execFileSync(process.execPath, ["scripts/build-mutation.mjs", out], { windowsHide: true })
    let current = data.slice(0, 3)
    const chain = data
      .slice(3)
      .split(sep)
      .map((part) => {
        current = join(current, part)
        return identity(current)
      })
    const child = spawn(join(out, "mutation.exe"), [], {
      windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 4000,
    })
    const closed = once(child, "close")
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const receive = async () => (await lines.next()).value
    try {
      let first = ""
      for (const body of ["한글\n", "한글\n", ""]) {
        const digest = hash("sha256", body),
          id = randomUUID()
        const from = join(staging, `${digest}.${id}.tmp`),
          to = join(objects, digest)
        writeFileSync(from, body, { flag: "wx" })
        const source = identity(from)
        child.stdin.write(
          `${[
            "P1",
            Buffer.from(data).toString("base64"),
            chain.join(","),
            identity(staging),
            identity(objects),
            id,
            digest,
            Buffer.byteLength(body),
            source,
          ].join(" ")}\n`,
        )
        expect(await receive()).toBe("READY")
        child.stdin.write("GO\n")
        const expected = body && first ? first : source
        expect(await receive()).toBe(`PUBLISHED ${expected}`)
        child.stdin.write("GO\n")
        expect(await receive()).toBe("OK")
        expect(identity(to)).toBe(expected)
        expect(lstatSync(to).nlink).toBe(1)
        expect(readFileSync(to, "utf8")).toBe(body)
        expect(readdirSync(staging)).toEqual([])
        if (!first) first = expected
      }
      child.stdin.write("QUIT\n")
      expect(await receive()).toBe("DONE")
      expect(await closed).toEqual([0, null])
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill()
      await closed
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 4 })
  }
})
