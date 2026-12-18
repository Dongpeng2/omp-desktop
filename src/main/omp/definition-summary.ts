import { createHash, hash, randomUUID } from "node:crypto"
import { closeSync, fstatSync, lstatSync, opendirSync, openSync, readSync } from "node:fs"
import { join } from "node:path"
import type { AgentDefinitionProposal } from "../../shared/agent-definitions"
import { DesktopError } from "../ipc"
import { inspectRoot, type Root } from "../paths"
import { type Helper, startHelper } from "../protection/mutation"
import {
  agentDefinitionBody,
  compareAgentDefinition,
  previewAgentDefinition,
  summarizeAgentDefinitions,
} from "./agent-definitions"
import { readProfile } from "./profile"

type Selection = { displayPath: string; identity: string; connection: string }
type Source = { scope: "project" | "user"; root: Root }

function conflict(): never {
  throw new DesktopError("conflict")
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DesktopError("denied")
  const root = inspectRoot(path)
  if (root.displayPath !== path) throw new DesktopError("denied")
  return root
}

function locations(cwd: string, agent: string) {
  const parent = directory(join(cwd, ".omp"))
  const profile = directory(agent)
  if (!profile) throw new DesktopError("io")
  if (profile.identity === parent?.identity) throw new DesktopError("denied")
  return {
    parent: parent?.identity,
    profile: profile.identity,
    project: parent && directory(join(parent.displayPath, "agents")),
    user: directory(join(agent, "agents")),
  }
}

// D1이 존재하는 디렉터리와 모든 문서를 고정한 동안 기본 스트림만 다시 읽는다.
function observe(roots: Source[]) {
  const digest = createHash("sha256")
  const files: {
    scope: Source["scope"]
    id: string
    bytes: Buffer
    sha256: string
    changed: string
  }[] = []
  let total = 0n
  for (const [index, { root, scope }] of roots.entries()) {
    const dir = opendirSync(root.displayPath)
    const names: string[] = []
    try {
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        if (!item.isFile() || !item.name.endsWith(".md") || files.length + names.length >= 256)
          conflict()
        names.push(item.name)
      }
    } finally {
      dir.closeSync()
    }
    for (const name of names.sort()) {
      const path = join(root.displayPath, name)
      const before = lstatSync(path, { bigint: true })
      total += before.size
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        !before.ino ||
        before.size > 1048576n ||
        total > 4194304n
      )
        conflict()
      const fd = openSync(path, "r")
      try {
        const opened = fstatSync(fd, { bigint: true })
        if (
          opened.dev !== before.dev ||
          opened.ino !== before.ino ||
          opened.ctimeNs !== before.ctimeNs ||
          opened.size !== before.size ||
          opened.nlink !== 1n
        )
          conflict()
        const bytes = Buffer.alloc(Number(opened.size))
        if (
          readSync(fd, bytes) !== bytes.length ||
          fstatSync(fd, { bigint: true }).ctimeNs !== opened.ctimeNs
        )
          conflict()
        const sha256 = hash("sha256", bytes)
        digest.update(`${index}\t${name}\t${opened.dev}:${opened.ino}\t${opened.size}\t${sha256}\n`)
        files.push({ scope, id: randomUUID(), bytes, sha256, changed: String(opened.ctimeNs) })
      } finally {
        closeSync(fd)
      }
    }
  }
  return { files, digest: digest.digest("hex") }
}

async function verified(helper: Helper, roots: Source[], check: () => void) {
  const [first, second] = roots
  if (!first) return { files: [], digest: "" }
  if (first.root.identity === second?.root.identity) throw new DesktopError("denied")
  const request = [
    "D1",
    ...roots.flatMap(({ root }) => [
      Buffer.from(root.displayPath).toString("base64"),
      root.identity,
    ]),
  ].join(" ")
  const { child, verifyStarted } = startHelper(helper, first.root.identity)
  const closed = Promise.withResolvers<number | null>()
  let observed: ReturnType<typeof observe> | undefined
  let failure: unknown
  let response = ""
  const deadline = performance.now() + 5000
  function stop(error?: unknown) {
    failure ??= error instanceof DesktopError ? error : new DesktopError("io")
    child.stdin.destroy()
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill()
  }
  child.once("close", closed.resolve)
  child.on("error", stop)
  child.stdin.on("error", stop)
  child.stdout.on("error", stop)
  child.stderr.on("error", stop)
  child.stderr.on("data", stop)
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure || response.length + chunk.length > 73 || performance.now() >= deadline)
      return stop()
    response += chunk.toString("latin1")
    if (!observed && response === "READ\n") {
      try {
        check()
        observed = observe(roots)
        response = ""
        if (performance.now() >= deadline) return stop()
        child.stdin.write("GO\n")
      } catch (error) {
        stop(error)
      }
    }
  })
  const timer = setTimeout(stop, 5000)
  try {
    verifyStarted()
    check()
    child.stdin.write(request + "\n")
  } catch (error) {
    stop(error)
  }
  const code = await closed.promise
  clearTimeout(timer)
  if (failure) throw failure
  if (performance.now() >= deadline || !child.stdout.readableEnded || !child.stderr.readableEnded)
    throw new DesktopError("io")
  if (code === 1) {
    const reason = /^ERROR (unsupported|denied|conflict|io)\n$/.exec(response)?.[1]
    if (reason) throw new DesktopError(reason as DesktopError["code"])
  }
  if (code !== 0 || !observed) throw new DesktopError("io")
  if (response !== "OK " + observed.digest + "\nDONE\n") conflict()
  return observed
}

// current는 렌더러의 경로가 아니라 main이 권한을 확인한 현재 연결이다.
export async function readDefinitions(
  helper: Helper,
  current: () => Selection,
  env: NodeJS.ProcessEnv = process.env,
) {
  try {
    const { displayPath: cwd, identity, connection } = current()
    const workspace = inspectRoot(cwd)
    if (workspace.displayPath !== cwd || workspace.identity !== identity) conflict()
    const profile = readProfile(cwd, env)
    if (!profile.chatSafe) throw new DesktopError("unsupported")
    const initial = locations(cwd, profile.agent)
    const roots: Source[] = []
    if (initial.project) roots.push({ scope: "project", root: initial.project })
    if (initial.user) roots.push({ scope: "user", root: initial.user })
    function check() {
      const latest = current()
      if (
        latest.connection !== connection ||
        latest.displayPath !== cwd ||
        latest.identity !== identity ||
        inspectRoot(cwd).identity !== identity ||
        readProfile(cwd, env).fingerprint !== profile.fingerprint
      )
        conflict()
      const now = locations(cwd, profile.agent)
      if (
        now.parent !== initial.parent ||
        now.profile !== initial.profile ||
        now.project?.identity !== initial.project?.identity ||
        now.user?.identity !== initial.user?.identity
      )
        conflict()
    }
    const { files, digest } = await verified(helper, roots, check)
    check()
    // Node checks ctime between observations without changing the native wire digest.
    const binding = hash(
      "sha256",
      JSON.stringify([
        connection,
        cwd,
        identity,
        profile.fingerprint,
        initial,
        digest,
        files.map((file) => file.changed),
      ]),
    )
    return { files, binding }
  } catch (error) {
    if (
      error instanceof DesktopError &&
      ["io", "denied", "unsupported", "conflict"].includes(error.code)
    )
      throw error
    throw new DesktopError("io")
  }
}

type Choice = {
  scope: Source["scope"]
  name: string
  sha256: string
  index: number
  opened?: true
  canPreviewRemoval: boolean
}
type Consent = (scope: Choice["scope"], name: string) => Promise<void>

export class DefinitionReview {
  private latest?: { binding: string; choices: Map<string, Choice> }
  private revision = 0
  private opening = false

  constructor(private readonly read: () => ReturnType<typeof readDefinitions>) {}

  close() {
    this.revision++
    this.latest = undefined
  }

  async list() {
    this.close()
    const revision = this.revision
    const { binding, files } = await this.read()
    if (revision !== this.revision) conflict()
    const rows = summarizeAgentDefinitions(files)
    const choices = new Map<string, Choice>()
    for (const [index, row] of rows.entries()) {
      if (row.status !== "listed" && row.status !== "shadows" && row.status !== "shadowed") continue
      const file = files[index]
      if (!file) conflict()
      choices.set(row.id, {
        index,
        scope: row.scope,
        name: row.name,
        sha256: file.sha256,
        canPreviewRemoval: row.scope === "project" && row.declaresEmptyTools,
      })
    }
    this.latest = { binding, choices }
    return rows
  }

  body(id: string, consent: Consent) {
    return this.disclose(id, consent, false, (files, selected, choice) => {
      const result = agentDefinitionBody(files, selected)
      if (!result) conflict()
      choice.opened = true
      return result
    })
  }

  compare({ id, description, body }: AgentDefinitionProposal, consent: Consent) {
    return this.disclose(id, consent, true, (files, selected) => {
      const diff = compareAgentDefinition(files, { ...selected, description, body })
      if (!diff) throw new DesktopError("invalid")
      return diff
    })
  }

  async deletionImpact(id: string, consent: Consent) {
    if (!this.latest?.choices.get(id)?.canPreviewRemoval) conflict()
    return this.disclose(id, consent, true, (files, selected) => {
      const preview = previewAgentDefinition(files, { kind: "delete", ...selected })
      if (!preview) conflict()
      return { userSameName: preview.status === "shadows" }
    })
  }

  private async disclose<T>(
    id: string,
    consent: Consent,
    requireOpen: boolean,
    disclose: (...args: [...Parameters<typeof agentDefinitionBody>, Choice]) => T,
  ) {
    if (this.opening) throw new DesktopError("busy")
    const list = this.latest
    const choice = list?.choices.get(id)
    if (!list || !choice || (requireOpen && !choice.opened)) conflict()
    this.opening = true
    try {
      await consent(choice.scope, choice.name)
      if (this.latest !== list) conflict()
      try {
        const { binding, files } = await this.read()
        if (this.latest !== list || list.binding !== binding) conflict()
        // 다시 읽은 UUID는 같은 순서·내용·범위와 대조한 뒤에만 사용한다.
        const file = files[choice.index]
        if (!file || file.scope !== choice.scope || file.sha256 !== choice.sha256) conflict()
        return disclose(files, { scope: choice.scope, id: file.id, sha256: choice.sha256 }, choice)
      } catch (error) {
        if (error instanceof DesktopError && (error.code === "invalid" || error.code === "busy"))
          throw error
        if (this.latest === list) this.close()
        throw error
      }
    } finally {
      this.opening = false
    }
  }
}
