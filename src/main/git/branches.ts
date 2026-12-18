import { isUtf8 } from "node:buffer"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { GitBranches } from "../../shared/changes"
import { DesktopError } from "../ipc"
import { directory, file, plumbing, present, read, stamp } from "../protection/git-index"
import type { capture } from "./capture"
import { run } from "./command"
import { branchRef, headRef, scanPacked, tip } from "./head"

type Snapshot = Awaited<ReturnType<typeof capture>>
const prefix = "refs/heads/"
function requireValid(ok: boolean): asserts ok {
  if (!ok) throw new DesktopError("unsupported")
}

// 등록된 HEAD만 읽는다. gitdir이 가리키는 다른 작업 폴더로 이동하지 않는다.
function inventory({ location: { common, admin }, format }: Snapshot) {
  const evidence = new Map<string, string>()
  function bytes(path: string, max: number) {
    const stat = file(path)
    requireValid(stat.size <= max)
    evidence.set(path, stamp(stat))
    return read(path, stat)
  }
  function names(path: string) {
    evidence.set(path, directory(path))
    return readdirSync(path)
  }
  const packedPath = join(common, "packed-refs")
  const packed = present(packedPath) ? bytes(packedPath, 4 * 1024 * 1024) : undefined
  const refs = new Map<string, string>()
  const trees = join(common, "worktrees")
  const admins = [common]
  if (present(trees)) {
    const entries = names(trees)
    requireValid(entries.length <= 1000)
    for (const child of entries) admins.push(join(trees, child))
  }
  requireValid(admins.includes(admin))
  const positions = new Map<string, "current" | "other">()
  for (const path of admins) {
    if (
      names(path).some((key) =>
        /^(?:locked|rebase-apply|rebase-merge|BISECT_START|REBASE_HEAD|sequencer|.*\.lock)$/i.test(
          key,
        ),
      )
    )
      throw new DesktopError("conflict")
    const target = headRef(bytes(join(path, "HEAD"), 4096), format)
    if ("ref" in target) {
      requireValid(!positions.has(target.ref))
      positions.set(target.ref, path === admin ? "current" : "other")
    }
  }
  // packed-refs는 한 번만 검증한다. 같은 이름의 일반 참조가 압축본보다 우선한다.
  if (packed)
    scanPacked(packed, format, (name, oid) => {
      if (name.startsWith(prefix)) refs.set(branchRef(name), oid)
    })
  const heads = join(common, "refs", "heads")
  function collect(path: string, parent: string) {
    for (const part of names(path)) {
      const child = join(path, part)
      const ref = parent + part
      if (present(child)?.isDirectory()) collect(child, `${ref}/`)
      else {
        const value = tip(ref, bytes(child, 65), undefined, format)
        requireValid(value !== undefined)
        refs.set(ref, value)
      }
    }
  }
  if (present(heads)) collect(heads, prefix)
  const all = new Set([...positions.keys(), ...refs.keys()])
  requireValid(
    all.size <= 1000 && new Set(Array.from(all, (name) => name.toUpperCase())).size === all.size,
  )
  return { evidence, refs, positions, all }
}

export async function localBranches(path: string, snapshot: Snapshot): Promise<GitBranches> {
  const before = inventory(snapshot)
  snapshot.originals()
  const raw = await run(plumbing(path, snapshot.location), [
    "for-each-ref",
    "--format=%(refname)%00%(symref)%00%(objectname)",
    prefix,
  ])
  requireValid(isUtf8(raw))
  const seen = new Set<string>()
  for (const row of raw.toString().split("\n")) {
    if (!row) continue
    const [ref, symbolic, oid] = row.split("\0")
    requireValid(!!ref && !symbolic && !!oid && !seen.has(ref) && before.refs.get(ref) === oid)
    seen.add(ref)
  }
  requireValid(seen.size === before.refs.size)
  if (!isDeepStrictEqual(before, inventory(snapshot))) throw new DesktopError("conflict")
  const rank = { current: 0, other: 1, none: 2 }
  const items = Array.from(before.all, (ref) => ({
    name: ref.slice(prefix.length),
    position: before.positions.get(ref) ?? ("none" as const),
    unborn: !before.refs.has(ref),
  }))
  items.sort((a, b) => rank[a.position] - rank[b.position] || a.name.localeCompare(b.name))
  return { detached: !snapshot.ref, items }
}
