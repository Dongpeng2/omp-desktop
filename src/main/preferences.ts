import { randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute } from "node:path"
import { defaults, type Settings, settingsSchema } from "../shared/settings"

export function readJson(path: string) {
  let file: Stats
  try {
    file = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  if (!file.isFile() || file.size > 64 * 1024) throw new Error("Invalid preferences file")

  const fd = openSync(path, "r")
  try {
    // 검사 후 파일이 늘어나더라도 읽는 크기를 제한한다.
    const buffer = Buffer.allocUnsafe(file.size + 1)
    if (readSync(fd, buffer) !== file.size) throw new Error("Preferences changed during read")
    return buffer.toString("utf8", 0, file.size)
  } finally {
    closeSync(fd)
  }
}

export class Preferences {
  private settings = defaults
  private original: string | undefined
  private revision = 0
  private readOnly = false

  constructor(
    private readonly path: string,
    private readonly channelChanged?: (channel: Settings["updateChannel"]) => void,
  ) {
    if (!isAbsolute(path)) throw new TypeError("Expected an absolute preferences path")
    try {
      this.original = readJson(path)
      if (this.original !== undefined)
        this.settings = settingsSchema.parse(JSON.parse(this.original))
    } catch {
      this.readOnly = true
    }
  }

  get current() {
    return {
      settings: structuredClone(this.settings),
      revision: this.revision,
      readOnly: this.readOnly,
    }
  }

  update(
    revision: number,
    patch: Partial<Omit<Settings, "schemaVersion">>,
  ): "stale" | "io" | "invalid" | "conflict" | undefined {
    if (this.readOnly) return "io"
    if (revision !== this.revision) return "stale"
    if (
      !patch ||
      typeof patch !== "object" ||
      Array.isArray(patch) ||
      Object.hasOwn(patch, "schemaVersion")
    ) {
      return "invalid"
    }
    const next = settingsSchema.safeParse({ ...this.settings, ...patch })
    if (!next.success) {
      return next.error.issues.every(
        (issue) => issue.code === "custom" && issue.path[0] === "shortcuts",
      )
        ? "conflict"
        : "invalid"
    }
    const json = JSON.stringify(next.data)
    try {
      if (!replaceIfUnchanged(this.path, this.original, json)) {
        this.readOnly = true
        return "conflict"
      }
    } catch {
      this.readOnly = true
      return "io"
    }
    const previous = this.settings.updateChannel
    this.original = json
    this.settings = next.data
    this.revision++
    if (previous !== next.data.updateChannel) this.channelChanged?.(next.data.updateChannel)
  }
}

export function replaceIfUnchanged(path: string, original: string | undefined, json: string) {
  const temp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temp, "wx", 0o600)
  let replaced = false
  try {
    try {
      writeFileSync(fd, json)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (readJson(temp) !== json) throw new Error("Preferences verification failed")
    if (readJson(path) !== original) return false
    renameSync(temp, path)
    replaced = true
    return true
  } finally {
    if (!replaced) unlinkSync(temp)
  }
}
