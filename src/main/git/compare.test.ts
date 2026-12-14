import {
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { compare, type Launcher } from "./compare"
import type { Version } from "./comparison"

function session() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-compare-")))
  onTestFinished(() => rmdirSync(root))
  return root
}

const git: Launcher = (cwd) => ({
  executable:
    process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git",
  args: [
    "--no-optional-locks",
    "--no-lazy-fetch",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "credential.helper=",
    "-c",
    "submodule.recurse=false",
  ],
  options: {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: 5000,
    env: {
      SystemRoot: process.env.SystemRoot,
      GIT_CEILING_DIRECTORIES: dirname(cwd),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "",
      GCM_INTERACTIVE: "never",
      LC_ALL: "C",
    },
  },
})

function file(text: string, mode: "100644" | "100755" = "100644"): NonNullable<Version> {
  return { bytes: Buffer.from(text), mode }
}

it("keeps CRLF and a missing final newline when selecting a real Git edit", async () => {
  const root = session()
  const result = await compare(root, file("a\r\n한글\r\nc"), file("A\r\n한글\r\nC"), git)
  expect(result.blocks).toHaveLength(2)
  const last = result.blocks.at(-1)
  if (!last) throw new Error("Missing final edit")
  expect(result.consume(result.revision, [last.id])).toEqual(file("a\r\n한글\r\nC"))
  expect(readdirSync(root)).toEqual([])
})

it("keeps overlapping disk edits out of a crossing Stage and Unstage with the original CRLF boundaries", async () => {
  const root = session()
  const lines = Array.from({ length: 40 }, (_, i) => `원문 ${i + 1}`)
  const version = (input: string[]) => file(input.join("\r\n"))
  const head = version(lines)
  const staged = lines.with(1, "기존 선택").with(13, "해제할 내용")
  const disk = version(
    staged.with(1, "디스크 재수정").with(39, "마지막 수정").toSpliced(25, 0, "추가"),
  )
  const stage = await compare(root, version(staged), disk, git)
  expect(stage.blocks).toHaveLength(3)
  const expected = [
    (s: string[]) => s.with(1, "디스크 재수정"),
    (s: string[]) => s.toSpliced(25, 0, "추가"),
    (s: string[]) => s.with(-1, "마지막 수정"),
  ]
  for (let mask = 1; mask < 8; mask++) {
    const ids = stage.blocks.filter((_, i) => mask & (1 << i)).map((b) => b.id)
    const next = expected.reduce((s, update, i) => (mask & (1 << i) ? update(s) : s), staged)
    expect(stage.select(stage.revision, ids, "stage")).toEqual(version(next))
  }
  const last = stage.blocks[2]
  if (!last) throw new Error("missing last edit")
  const next = stage.consume(stage.revision, [last.id], "stage")
  const undo = await compare(root, head, next, git)
  expect(undo.blocks).toHaveLength(3)
  const changed = [1, 13, 39]
  for (let mask = 1; mask < 8; mask++) {
    const ids = undo.blocks.filter((_, i) => mask & (1 << i)).map((b) => b.id)
    const kept = staged.with(39, "마지막 수정")
    for (const [index, line] of changed.entries())
      if (mask & (1 << index)) kept[line] = `원문 ${line + 1}`
    expect(undo.select(undo.revision, ids, "unstage")).toEqual(version(kept))
  }
  const middle = undo.blocks[1]
  if (!middle) throw new Error("missing middle edit")
  expect(undo.consume(undo.revision, [middle.id], "unstage")).toEqual(
    version(lines.with(1, "기존 선택").with(39, "마지막 수정")),
  )
  expect(readdirSync(root)).toEqual([])
})
it("rejects a third comparison without disturbing either active comparison", async () => {
  const root = session()
  const start = () => compare(root, file("same"), file("same", "100755"), git)
  const results = await Promise.allSettled([start(), start(), start()])
  expect(results).toMatchObject([
    { status: "fulfilled" },
    { status: "fulfilled" },
    { status: "rejected", reason: { code: "busy" } },
  ])
  const next = await start()
  expect(next.blocks).toEqual([])
  expect(next.consume(next.revision, "all")).toEqual(file("same", "100755"))
  expect(readdirSync(root)).toEqual([])
})

it("rejects oversized and non-text input before passing any bytes to Git", async () => {
  const root = session()
  let launched = false
  for (const invalid of ["x".repeat(1024 * 1024 + 1), "\n".repeat(50_001), "\0"]) {
    await expect(
      compare(root, null, file(invalid), (cwd) => {
        launched = true
        return git(cwd)
      }),
    ).rejects.toMatchObject({ code: "unsupported" })
  }
  expect(launched).toBe(false)
  expect(readdirSync(root)).toEqual([])
})

it("never removes a substituted file or leaves its own other copy behind", async () => {
  const root = session()
  const original = join(root, "a")
  writeFileSync(original, "keep", { flag: "wx" })
  let work = ""
  try {
    await expect(
      compare(root, file("first"), file("second"), (cwd) => {
        work = cwd
        unlinkSync(join(cwd, "a"))
        linkSync(original, join(cwd, "a"))
        return git(cwd)
      }),
    ).rejects.toMatchObject({ code: "unsupported" })
    expect(readFileSync(original, "utf8")).toBe("keep")
    expect(readFileSync(join(work, "a"), "utf8")).toBe("keep")
    expect(readdirSync(work)).toEqual(["a"])
  } finally {
    if (work && existsSync(work)) {
      for (const name of ["a", "b"]) {
        const path = join(work, name)
        if (existsSync(path)) unlinkSync(path)
      }
      rmdirSync(work)
    }
    unlinkSync(original)
  }
})

it("rejects inherited Git configuration instead of executing with an ambient environment", async () => {
  const root = session()
  await expect(
    compare(root, file("a"), file("b"), (cwd) => {
      const command = git(cwd)
      command.options.env = { ...command.options.env, GIT_CONFIG_COUNT: "0" }
      return command
    }),
  ).rejects.toMatchObject({ code: "unsupported" })
  expect(readdirSync(root)).toEqual([])
})

it.each(["", "한글\r\n마지막"])(
  "distinguishes addition and deletion from empty text: %j",
  async (text) => {
    const root = session()
    const entry = file(text)
    const addition = await compare(root, null, entry, git)
    const deletion = await compare(root, entry, null, git)
    expect(addition.blocks).toHaveLength(text ? 1 : 0)
    expect(deletion.blocks).toHaveLength(text ? 1 : 0)
    expect(addition.consume(addition.revision, "all")).toEqual(entry)
    expect(
      deletion.consume(deletion.revision, text ? deletion.blocks.map(({ id }) => id) : "all"),
    ).toBeNull()
    expect(readdirSync(root)).toEqual([])
  },
)

it.each(["timeout", "overflow", "missing", "fatal"])(
  "rejects %s without partial output or private details",
  async (failure) => {
    const root = session()
    const input = failure === "timeout" ? "a long line of text\n".repeat(50_000) : "old"
    const action = compare(root, file(input), file("new"), (cwd) => {
      const command = git(cwd)
      if (failure === "timeout") command.options.timeout = 1
      if (failure === "overflow") command.options.maxBuffer = 16
      if (failure === "missing") command.executable = join(cwd, "missing.exe")
      if (failure === "fatal") command.args.push("-c", "=private-marker")
      return command
    })
    await expect(action).rejects.toMatchObject({ code: "unsupported", message: "unsupported" })
    for (const key of ["path", "stdout", "stderr", "cmd", "cause"]) {
      await expect(action).rejects.not.toHaveProperty(key)
    }
    expect(readdirSync(root)).toEqual([])
  },
)

it.each([".git", ".gitattributes"])("does not compare inside a session with %s", async (name) => {
  const root = session()
  const marker = join(root, name)
  writeFileSync(marker, "keep", { flag: "wx" })
  try {
    await expect(compare(root, file("old"), file("new"), git)).rejects.toMatchObject({
      code: "unsupported",
    })
    expect(readFileSync(marker, "utf8")).toBe("keep")
    expect(readdirSync(root)).toEqual([name])
  } finally {
    unlinkSync(marker)
  }
})

it("preserves unexpected Git home configuration and refuses to use it", async () => {
  const root = session()
  let work = ""
  try {
    await expect(
      compare(root, file("old"), file("new"), (cwd) => {
        work = cwd
        writeFileSync(join(work, "home", ".gitconfig"), "[diff]\n\talgorithm = patience\n", {
          flag: "wx",
        })
        return git(cwd)
      }),
    ).rejects.toMatchObject({ code: "unsupported" })
    expect(readdirSync(work)).toEqual(["home"])
    expect(readdirSync(join(work, "home"))).toEqual([".gitconfig"])
  } finally {
    if (work && existsSync(work)) {
      unlinkSync(join(work, "home", ".gitconfig"))
      rmdirSync(join(work, "home"))
      rmdirSync(work)
    }
  }
})
