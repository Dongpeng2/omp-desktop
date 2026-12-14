import { lstatSync, realpathSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { DesktopError } from "./ipc"

const windows = process.platform === "win32"
const device = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function invalid(part: string) {
  return /[\p{Cc}<>:"|?*]|[. ]$/u.test(part) || device.test(part)
}

function checkAbsolute(path: string) {
  const prefix = windows ? /^(?:[a-z]:[\\/]|[\\/]{2})/i : /^\//
  if (!prefix.test(path) || path.replace(prefix, "").split(/[\\/]/).some(invalid)) {
    throw new DesktopError("invalid")
  }
}

function metadata<T>(read: () => T): T {
  try {
    return read()
  } catch {
    throw new DesktopError("io")
  }
}

export type Root = { displayPath: string; rootKey: string; identity: string }

export function inspectRoot(path: string): Root {
  checkAbsolute(path)
  const displayPath = metadata(() => realpathSync.native(path))
  checkAbsolute(displayPath)
  const stat = metadata(() => lstatSync(displayPath, { bigint: true }))
  if (!stat.isDirectory() || !stat.ino) throw new DesktopError("denied")
  return {
    displayPath,
    rootKey: windows ? displayPath.toLowerCase() : displayPath,
    identity: `${stat.dev}:${stat.ino}`,
  }
}

export function within(root: string, relative: string): string {
  const parts = relative === "" ? [] : relative.split(/[\\/]/)
  if (parts.some((part) => !part || invalid(part))) throw new DesktopError("invalid")
  const { displayPath } = inspectRoot(root)
  if (resolve(root) !== displayPath) throw new DesktopError("denied")
  if (!parts.length) return displayPath
  let path = displayPath
  for (const part of parts) {
    path = join(path, part)
    const stat = metadata(() => lstatSync(path))
    if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1))
      throw new DesktopError("denied")
  }
  const actual = metadata(() => realpathSync.native(path))
  if (!actual.startsWith(join(displayPath, sep))) throw new DesktopError("denied")
  return actual
}
