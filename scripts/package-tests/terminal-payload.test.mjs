import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { hash } from "node:crypto"
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { terminalPayload } from "../terminal-payload.mjs"

const run = promisify(execFile)
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" }

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp 터미널-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, "out")
  const resources = join(root, "resources")
  const terminal = join(directory, "main/terminal")
  await mkdir(join(directory, "main"), { recursive: true })
  await mkdir(resources)
  const options = {
    cwd: root,
    windowsHide: true,
    timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root },
  }
  const { stdout } = await run(
    process.execPath,
    [join(import.meta.dirname, "../build-terminal-job.mjs"), terminal],
    options,
  )
  return { directory, resources, terminal, options, sha256: stdout }
}

test("R17-AC1 TerminalJob과 x64 ConPTY 실행 파일만 동봉한다", windows, async (t) => {
  const { directory, resources, sha256, options } = await fixture(t)
  await terminalPayload(directory, resources)
  const files = []
  for (const name of await readdir(resources, { recursive: true })) {
    const path = join(resources, name)
    const info = await lstat(path)
    assert.equal(await realpath(path), path)
    if (info.isDirectory()) continue
    assert.ok(info.isFile() && info.nlink === 1)
    files.push(name.replaceAll("\\", "/"))
  }
  assert.deepEqual(files.sort(), [
    "pty/LICENSE",
    "pty/lib/eventEmitter2.js",
    "pty/lib/index.js",
    "pty/lib/shared/conout.js",
    "pty/lib/terminal.js",
    "pty/lib/utils.js",
    "pty/lib/windowsConoutConnection.js",
    "pty/lib/windowsPtyAgent.js",
    "pty/lib/windowsTerminal.js",
    "pty/lib/worker/conoutSocketWorker.js",
    "pty/prebuilds/win32-x64/conpty.node",
    "terminal/terminal-job.exe",
  ])
  const helper = await readFile(join(resources, "terminal/terminal-job.exe"))
  assert.equal(hash("sha256", helper), sha256)

  // .node 잠금은 시험 프로세스 안에서만 유지한다. 셸 대신 임시 파이프로 실제 출력 worker를 거친다.
  const probe = String.raw`
    const assert = require('node:assert/strict')
    const { join } = require('node:path')
    const net = require('node:net')
    const lib = process.argv[1]
    assert.equal(typeof require(join(lib, 'index.js')).spawn, 'function')
    const { loadNativeModule } = require(join(lib, 'utils.js'))
    const native = loadNativeModule('conpty').module
    for (const method of ['startProcess', 'connect', 'resize']) assert.equal(typeof native[method], 'function')
    for (const name of ['pty', 'conpty_console_list']) assert.throws(() => loadNativeModule(name))
    const { ConoutConnection } = require(join(lib, 'windowsConoutConnection.js'))
    const pipe = '\\\\.\\pipe\\omp-' + require('node:crypto').randomUUID()
    net.createServer(socket => socket.write('PTY')).listen(pipe, () => {
      const output = new ConoutConnection(pipe, false)
      output.onReady(() => {
        const socket = new net.Socket()
        let text = ''
        socket.on('data', data => {
          text += data
          assert.ok('PTY'.startsWith(text))
          if (text === 'PTY') process.exit(0)
        })
        output.connectSocket(socket)
      })
    })`
  await run(process.execPath, ["-e", probe, join(resources, "pty/lib")], options)
})

test("R17-AC3 다른 아키텍처·링크·추가 파일·덮어쓰기를 거부한다", windows, async (t) => {
  const { directory, resources, terminal } = await fixture(t)
  const helper = join(terminal, "terminal-job.exe")
  const image = await readFile(helper)
  const machine = image.readUInt32LE(60) + 4
  const reject = async () => {
    await assert.rejects(terminalPayload(directory, resources))
    assert.deepEqual(await readdir(resources), [])
  }

  image.writeUInt16LE(0xaa64, machine)
  await writeFile(helper, image)
  await reject()
  image.writeUInt16LE(0x8664, machine)
  await writeFile(helper, image)
  const alias = join(directory, "alias")
  await link(helper, alias)
  await reject()
  await unlink(alias)
  await rename(terminal, alias)
  await symlink(alias, terminal, "junction")
  await reject()
  await unlink(terminal)
  await rename(alias, terminal)
  const extra = join(terminal, "extra.dll")
  await writeFile(extra, "extra")
  await reject()
  await unlink(extra)

  await symlink(resources, alias, "junction")
  await assert.rejects(terminalPayload(directory, alias))
  assert.deepEqual(await readdir(resources), [])
  await mkdir(join(resources, "pty"))
  const existing = join(resources, "pty/LICENSE")
  await writeFile(existing, "existing")
  await assert.rejects(terminalPayload(directory, resources))
  assert.equal(await readFile(existing, "utf8"), "existing")
})

test("R17-AC3 PTY 버전 위장과 출력 worker 변조를 거부한다", windows, async (t) => {
  const { directory, resources } = await fixture(t)
  // 실제 의존성 저장소 대신 임시 복사본에서 배포 도구의 모듈 경계를 시험한다.
  const script = join(directory, "terminal-payload.mjs")
  const modules = join(directory, "node_modules")
  const source = join(modules, "node-pty")
  await copyFile(join(import.meta.dirname, "../terminal-payload.mjs"), script)
  await mkdir(modules)
  await terminalPayload(directory, resources)
  await rename(join(resources, "pty"), source)
  await rm(join(resources, "terminal"), { recursive: true })
  const isolated = await import(pathToFileURL(script).href)
  for (const [name, version] of [
    ["node-pty", "1.1.1"],
    ["another-pty", "1.1.0"],
    ["node-pty", "1.1.0"],
  ]) {
    await writeFile(join(source, "package.json"), JSON.stringify({ name, version }))
    if (name === "node-pty" && version === "1.1.0") {
      await writeFile(join(source, "lib/worker/conoutSocketWorker.js"), "changed")
    }
    await assert.rejects(isolated.terminalPayload(directory, resources))
    assert.deepEqual(await readdir(resources), [])
  }
})
