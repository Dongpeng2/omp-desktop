import { basename, dirname, join } from "node:path"
import { updateSnapshot } from "../../shared/updates"

export type NoticeOwner = {
  local: string
  shortcut: () => Buffer | undefined
  installedLauncher: (version: string) => boolean
}

export function notificationRoute(
  boot: { mode: string; target: string },
  delivery: { scope: string; testRoot: string | null },
  owner: NoticeOwner,
) {
  if (boot.mode !== "live" || delivery.scope !== "OMPDesktop" || delivery.testRoot !== null) return
  if (boot.target === "Portable") return "Portable" as const
  if (boot.target !== "Installed") return
  const versions = join(owner.local, "Programs", "OMPDesktop", "versions")
  return () => {
    const bytes = owner.shortcut()
    const target = bytes && installedTarget(bytes, versions)
    return !!target && owner.installedLauncher(basename(dirname(target)))
  }
}

export function registered(
  versions: string,
  { target, appUserModelId, args }: { target: string; appUserModelId: string; args: string },
): boolean {
  if (appUserModelId !== "OMPDesktop.Installed" || args !== "") return false
  if (!/^[a-z]:\\/i.test(versions) || !target.startsWith(`${versions}\\`)) return false
  if (
    versions
      .slice(3)
      .split("\\")
      .some(
        (name) =>
          !name ||
          /[^ -~]|[<>:"/%|?*]|[ .]$/.test(name) ||
          /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name),
      )
  )
    return false
  const version = target.slice(versions.length + 1, target.lastIndexOf("\\"))
  return (
    updateSnapshot.shape.desktop.shape.current.safeParse(version).success &&
    target === `${versions}\\${version}\\OMP-Desktop-${version}-Installed-x64.exe`
  )
}

// Only the layout written by Shortcut.Create. No Shell resolution or alternate paths.
// ShellLinkHeader + CLSID + IDList | LinkInfo | WorkingDir | IsUnicode (no arguments).
const header = Buffer.from("4c0000000114020000000000c00000000000004693000000", "hex")
const tracker = Buffer.from("60000000030000a05800000000000000", "hex")
// PropertyStoreDataBlock: SPS1, AppUserModel fmtid, pid 5, VT_LPWSTR, 21 code units.
const property = Buffer.from(
  "9e000000090000a0590000003153505355284c9f799f394ba8d0e1d42de1d5f3" +
    "3d00000005000000001f00000015000000",
  "hex",
)
// String terminator/padding and storage end, then the shell's pid 104 VT_CLSID.
const metadata = Buffer.from(
  "00000000000000003900000031535053b1166d44ad8d7048a748402ea43d788c1d000000680000000048000000",
  "hex",
)
const terminators = Buffer.alloc(12) // storage, property store, ExtraData

// This PC, then a drive item. A network/virtual IDList can disagree with LinkInfo.
const computer = Buffer.from("14001f50e04fd020ea3a6910a2d808002b30309d19002f", "hex")

function matchesPrimary(primary: string, name: string): boolean {
  if (!primary.endsWith("\0")) return false
  const short = primary.slice(0, primary.endsWith("\0\0") ? -2 : -1)
  if (short === name) return true
  // Only the ordinary 8.3 form; never guess a hashed alias.
  const dot = name.lastIndexOf(".")
  const stem = dot < 0 ? name : name.slice(0, dot)
  const ext = dot < 0 ? "" : name.slice(dot, dot + 4)
  const prefix = stem.replace(/[. ]/g, "").slice(0, 6).toUpperCase()
  return short === `${prefix}~1${ext.toUpperCase()}`
}

function matchesList(list: Buffer, target: string): boolean {
  if (!list.subarray(0, computer.length).equals(computer)) return false
  if (list.toString("latin1", 23, 26) !== target.slice(0, 3) || list.subarray(26, 45).some(Boolean))
    return false

  // Accept only local filesystem items with one v9 BEEF0004 long-name extension.
  let item = 45
  const names = target.slice(3).split("\\")
  for (const [index, name] of names.entries()) {
    if (item + 68 > list.length || list[item + 2] !== (index === names.length - 1 ? 0x32 : 0x31))
      return false
    const end = item + list.readUInt16LE(item)
    if (end < item + 68 || end > list.length) return false
    const ext = item + list.readUInt16LE(end - 2)
    if (
      ext < item + 16 ||
      ext + 46 + name.length * 2 + 4 !== end ||
      list.readUInt16LE(ext) !== end - ext ||
      list.readUInt16LE(ext + 2) !== 9 ||
      list.readUInt32LE(ext + 4) !== 0xbeef0004 ||
      list.readUInt16LE(ext + 16) !== 46 ||
      list.toString("utf16le", ext + 46, end - 4) !== name ||
      list.readUInt16LE(end - 4) !== 0
    )
      return false
    if (!matchesPrimary(list.toString("latin1", item + 14, ext), name)) return false
    item = end
  }
  return item + 2 === list.length && list.readUInt16LE(item) === 0
}

export function installedTarget(bytes: Buffer, versions: string): string | undefined {
  if (
    bytes.length > 65_536 ||
    bytes.length < 78 ||
    !bytes.subarray(0, header.length).equals(header)
  )
    return
  // Default icon, normal show command, no hotkey and zeroed reserved fields.
  if (
    bytes.readUInt32LE(56) !== 0 ||
    bytes.readUInt32LE(60) !== 1 ||
    bytes.subarray(64, 76).some(Boolean)
  )
    return
  const info = 78 + bytes.readUInt16LE(76)
  if (info + 45 > bytes.length) return
  const size = bytes.readUInt32LE(info)
  const local = bytes.readUInt32LE(info + 16)
  const work = info + size
  // LinkInfo: one fixed drive VolumeID, local path, empty CommonPathSuffix.
  if (
    bytes.readUInt32LE(info + 4) !== 28 ||
    bytes.readUInt32LE(info + 8) !== 1 ||
    bytes.readUInt32LE(info + 12) !== 28 ||
    bytes.readUInt32LE(info + 20) !== 0 ||
    bytes.readUInt32LE(info + 24) !== size - 1 ||
    bytes.readUInt32LE(info + 28) !== local - 28 ||
    bytes.readUInt32LE(info + 32) !== 3 ||
    bytes.readUInt32LE(info + 40) !== 16 ||
    local < 45 ||
    local + 2 >= size ||
    work + 2 > bytes.length ||
    bytes[info + local - 1] !== 0 ||
    bytes.readUInt16LE(work - 2) !== 0
  )
    return
  const target = bytes.toString("latin1", info + local, work - 2)
  const extra = work + 2 + bytes.readUInt16LE(work) * 2
  if (bytes.toString("utf16le", work + 2, extra) !== target.slice(0, target.lastIndexOf("\\")))
    return
  const store = extra + 96
  const id = store + property.length
  const end = id + 40
  if (
    !bytes.subarray(extra, extra + tracker.length).equals(tracker) ||
    !bytes.subarray(store, id).equals(property) ||
    !bytes.subarray(end, end + metadata.length).equals(metadata) ||
    !bytes.subarray(end + metadata.length + 16).equals(terminators)
  )
    return
  const appUserModelId = bytes.toString("utf16le", id, end)
  if (!registered(versions, { target, appUserModelId, args: "" })) return
  return matchesList(bytes.subarray(78, info), target) ? target : undefined
}
