import { createHash, hash } from "node:crypto"
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

// 시스템 ConPTY만 사용한다. console-list는 사용하지 않는 node-pty.kill() 전용이다.
const runtime = [
  "LICENSE",
  "lib/eventEmitter2.js",
  "lib/index.js",
  "lib/shared/conout.js",
  "lib/terminal.js",
  "lib/utils.js",
  "lib/windowsConoutConnection.js",
  "lib/windowsPtyAgent.js",
  "lib/windowsTerminal.js",
  "lib/worker/conoutSocketWorker.js",
  "prebuilds/win32-x64/conpty.node",
]

async function folder(path) {
  if (
    !/^[a-z]:\\[^:]+$/i.test(path) ||
    !(await lstat(path)).isDirectory() ||
    (await realpath(path)) !== path
  )
    throw new Error("Expected a canonical local directory")
}

function x64(bytes, dll) {
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0
  if (
    pe < 64 ||
    pe + 26 > bytes.length ||
    bytes.readUInt16LE() !== 0x5a4d ||
    bytes.readUInt32LE(pe) !== 0x4550 ||
    bytes.readUInt16LE(pe + 4) !== 0x8664 ||
    (bytes.readUInt16LE(pe + 22) & 0x2002) !== (dll ? 0x2002 : 2) ||
    bytes.readUInt16LE(pe + 24) !== 0x20b
  )
    throw new Error("Expected a Windows x64 image")
}

export async function terminalPayload(directory, resources) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows x64 required")
  await folder(directory)
  await folder(resources)
  const terminal = join(directory, "main/terminal")
  await folder(terminal)
  const helper = join(terminal, "terminal-job.exe")
  const info = await lstat(helper)
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (await realpath(helper)) !== helper ||
    (await readdir(terminal)).length !== 1
  )
    throw new Error("Invalid terminal helper")
  const bytes = await readFile(helper)
  x64(bytes, false)

  // pnpm의 저장소 링크는 입력에서만 허용한다. 확인한 바로 그 바이트를 새 파일로 쓴다.
  const manifest = await realpath(createRequire(import.meta.url).resolve("node-pty/package.json"))
  const source = dirname(manifest)
  await folder(source)
  const pkg = JSON.parse(await readFile(manifest, "utf8"))
  if (pkg.name !== "node-pty" || pkg.version !== "1.1.0") throw new Error("Unexpected node-pty")
  const digest = createHash("sha256")
  const files = new Map()
  for (const name of runtime) {
    const path = join(source, name)
    if (!(await lstat(path)).isFile() || (await realpath(path)) !== path)
      throw new Error("Invalid node-pty input")
    const content = await readFile(path)
    if (name.endsWith(".node")) x64(content, true)
    digest.update(name).update("\0").update(hash("sha256", content))
    files.set(name, content)
  }
  if (digest.digest("hex") !== "751c06a689fd2d10ba57e238a9616be1cd722e460c7ff2107a61aefae0d092d8")
    throw new Error("Invalid node-pty runtime digest")

  const pty = join(resources, "pty")
  await mkdir(pty)
  await mkdir(join(resources, "terminal"))
  await writeFile(join(resources, "terminal/terminal-job.exe"), bytes, { flag: "wx" })
  for (const [name, content] of files) {
    const path = join(pty, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, { flag: "wx" })
  }
}
