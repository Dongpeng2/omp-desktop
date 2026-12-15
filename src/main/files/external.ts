import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { type BigIntStats, lstatSync, realpathSync } from "node:fs"
import { type FileHandle, open } from "node:fs/promises"
import { basename, join } from "node:path"
import { DesktopError } from "../ipc"
import { within } from "../paths"

function identity(stat: BigIntStats) {
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) throw new DesktopError("denied")
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function regular(path: string) {
  if (process.platform !== "win32") throw new DesktopError("unsupported")
  if (!/^[A-Z]:\\/i.test(path) || !path.isWellFormed()) throw new DesktopError("invalid")
  if (within(path.slice(0, 3), path.slice(3)) !== path) throw new DesktopError("denied")
  return identity(lstatSync(path, { bigint: true }))
}

function failure(error: unknown): never {
  if (error instanceof DesktopError) throw error
  throw new DesktopError("io")
}

export type Editor = { path: string; identity: string; sha256: string }

const commandHost =
  /^(?:cmd|powershell(?:_ise)?|pwsh|wsl|(?:git-)?bash|sh|zsh|mintty|wt|conhost|cscript|wscript|mshta|explorer|rundll32|regsvr32|msiexec|node|pythonw?[\d.]*|pyw?|javaw?|perl|rubyw?|electron)\.exe$/i

// Only a Windows GUI application, never a console host, DLL or shortcut.
async function requireApplication(handle: FileHandle, size: bigint) {
  const header = Buffer.allocUnsafe(96)
  if ((await handle.read(header, 0, 64, 0)).bytesRead !== 64 || header.readUInt16LE(0) !== 0x5a4d)
    throw new DesktopError("unsupported")
  const offset = header.readUInt32LE(0x3c)
  if (
    offset < 64 ||
    (await handle.read(header, 0, header.length, offset)).bytesRead !== header.length ||
    header.readUInt32LE(0) !== 0x4550
  )
    throw new DesktopError("unsupported")
  const machine = header.readUInt16LE(4)
  const sections = header.readUInt16LE(6)
  const optional = header.readUInt16LE(20)
  const flags = header.readUInt16LE(22)
  const magic = header.readUInt16LE(24)
  const subsystem = header.readUInt16LE(24 + 68)
  if (
    ![0x14c, 0x8664, 0xaa64].includes(machine) ||
    magic !== (machine === 0x14c ? 0x10b : 0x20b) ||
    optional < (magic === 0x10b ? 96 : 112) ||
    !sections ||
    sections > 96 ||
    offset + 24 + optional + sections * 40 > size ||
    (flags & 0x2002) !== 0x0002 ||
    subsystem !== 2
  )
    throw new DesktopError("unsupported")
}

async function inspect(path: string, approved?: Editor) {
  if (!/\.exe$/i.test(path) || commandHost.test(basename(path)))
    throw new DesktopError("unsupported")
  const expected = regular(path)
  if (approved && approved.identity !== expected) throw new DesktopError("stale")
  await using handle = await open(path, "r")
  const stat = await handle.stat({ bigint: true })
  if (identity(stat) !== expected) throw new DesktopError("stale")
  await requireApplication(handle, stat.size)
  const hash = createHash("sha256")
  const bytes = handle.createReadStream({ autoClose: false, start: 0, end: Number(stat.size) - 1 })
  for await (const chunk of bytes) hash.update(chunk)
  const sha256 = hash.digest("hex")
  if (
    (approved && approved.sha256 !== sha256) ||
    identity(await handle.stat({ bigint: true })) !== expected ||
    regular(path) !== expected
  )
    throw new DesktopError("stale")
  return { path, identity: expected, sha256 }
}

export function inspectEditor(path: string) {
  return inspect(path).catch(failure)
}

export async function openEditor(editor: Editor, file: string, check: () => void): Promise<void> {
  try {
    const target = regular(file)
    const current = await inspect(editor.path, editor)
    const root = realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot")
    const cwd = join(root, "System32")
    const { USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP } = process.env
    const env = {
      SystemRoot: root,
      WINDIR: root,
      PATH: cwd,
      NoDefaultCurrentDirectoryInExePath: "1",
      NODE_V8_COVERAGE: undefined, // Otherwise Node copies it into even an explicit env.
      USERPROFILE,
      APPDATA,
      LOCALAPPDATA,
      TEMP,
      TMP,
    }
    check()
    if (regular(file) !== target || regular(current.path) !== current.identity)
      throw new DesktopError("stale")
    const child = spawn(current.path, [file], {
      cwd,
      env,
      shell: false,
      stdio: "ignore",
    })
    await once(child, "spawn")
    child.unref()
  } catch (error) {
    failure(error)
  }
}
