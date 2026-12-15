import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { constants, createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto"
import { createReadStream } from "node:fs"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { bundle, seal, wrapper } from "../package.mjs"

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" }
const builder = createRequire(import.meta.resolve("electron-builder"))
const dependency = createRequire(builder.resolve("app-builder-lib"))

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "omp 조립-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, "out")
  const output = join(root, "artifacts")
  await mkdir(directory)
  await mkdir(output)
  const scope = `OMPDesktop-Test-${randomBytes(16).toString("hex")}`
  return { directory, output, scope, version: "1.2.3-beta.4", testRoot: root }
}

test("R17-AC1 지정한 앱 파일만 검증된 ASAR에서 읽는다", windows, async (t) => {
  const options = await fixture(t)
  const { directory, output, version } = options
  // 앱 대신 해시를 반환하는 진입점과 실제 PTY worker만 임시 폴더에 조립한다.
  const { build } = await import("vite")
  const { resolveConfig } = await import("electron-vite")
  // 임시 출력이 다른 드라이브여도 빌더의 소스 주석에는 프로젝트 기준 경로만 허용한다.
  const index = join(import.meta.dirname, "entry-hashes.ts")
  const { config } = await resolveConfig(
    {
      envFile: false,
      logLevel: "silent",
      build: { outDir: directory, rolldownOptions: { input: { index } } },
    },
    "build",
    "production",
  )
  await build(config.main)
  const worker = await readFile(join(directory, "main/pty.js"))
  const { sha256, mutationHash } = createRequire(import.meta.url)(join(directory, "main/index.js"))
  assert.equal(hash(await readFile(join(directory, "main/terminal/terminal-job.exe"))), sha256)
  await writeFile(join(directory, "main/index.js.map"), "private source map")
  const protection = join(directory, "main/protection")
  assert.equal(hash(await readFile(join(protection, "mutation.exe"))), mutationHash)
  await writeFile(join(protection, "unexpected.config"), "do not ship")
  await writeFile(join(directory, ".env"), "not app data")
  await mkdir(join(directory, "node_modules"))
  await writeFile(join(directory, "node_modules/unused.js"), "not bundled")
  const privateKey = generateKeyPairSync("ed25519").privateKey
  const inventoryKey = generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey
  const result = await bundle({
    ...options,
    inventoryKey,
    privateKey,
    channel: "beta",
    target: "Portable",
  })
  assert.equal(result, join(output, "win-unpacked"))
  const resources = join(result, "resources")
  assert.deepEqual((await readdir(resources)).sort(), [
    "app.asar",
    "owner.node",
    "protection",
    "pty",
    "terminal",
  ])
  assert.equal(hash(await readFile(join(resources, "terminal/terminal-job.exe"))), sha256)
  const pty = createRequire(import.meta.url)(join(resources, "pty/lib/index.js"))
  assert.equal(typeof pty.spawn, "function")
  const published = join(result, "resources/protection")
  assert.deepEqual(await readdir(published), ["mutation.exe"])
  assert.equal(hash(await readFile(join(published, "mutation.exe"))), mutationHash)
  const asar = dependency("@electron/asar")
  const archive = join(result, "resources/app.asar")
  const files = asar.listPackage(archive).map((name) => name.replaceAll("\\", "/"))
  assert.deepEqual(files.sort(), [
    "/out",
    "/out/main",
    "/out/main/index.js",
    "/out/main/pty.js",
    "/package.json",
  ])
  assert.deepEqual(
    asar.extractFile(archive, join("out", "main", "index.js")),
    await readFile(join(directory, "main/index.js")),
  )
  assert.deepEqual(asar.extractFile(archive, join("out", "main", "pty.js")), worker)
  const manifest = JSON.parse(asar.extractFile(archive, "package.json"))
  assert.equal(manifest.version, version)
  assert.equal(manifest.main, "out/main/index.js")
  assert.equal(manifest.dependencies, undefined)
  const owner = await readFile(join(result, "resources/owner.node"))
  assert.equal(manifest.delivery.owner, createHash("sha256").update(owner).digest("hex"))
  assert.equal(manifest.delivery.scope, options.scope)
  assert.equal(manifest.delivery.testRoot, options.testRoot)
  assert.doesNotMatch(JSON.stringify(manifest), /PRIVATE KEY/)
  await assert.rejects(
    wrapper({
      ...options,
      directory: result,
      output: options.directory,
      target: "Portable",
      channel: "beta",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      inventoryKey,
    }),
    /identity|overlap/i,
  )
  const { FuseV1Options: fuse, getCurrentFuseWire } = dependency("@electron/fuses")
  const exe = join(result, "OMP Desktop.exe")
  const wire = await getCurrentFuseWire(exe)
  assert.equal(wire[fuse.RunAsNode], 48)
  assert.equal(wire[fuse.EnableNodeOptionsEnvironmentVariable], 48)
  assert.equal(wire[fuse.EnableNodeCliInspectArguments], 48)
  assert.equal(wire[fuse.EnableEmbeddedAsarIntegrityValidation], 49)
  assert.equal(wire[fuse.OnlyLoadAppFromAsar], 49)
  const digest = createHash("sha256").update(asar.getRawHeader(archive).headerString).digest("hex")
  let tail = ""
  for await (const chunk of createReadStream(exe, { encoding: "latin1" })) {
    if ((tail + chunk).includes(digest)) return
    tail = chunk.slice(-digest.length)
  }
  assert.fail("실행 파일에 ASAR 무결성 값이 없습니다")
})

async function unsigned(root) {
  const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
  const source = join(root, "Example.cs")
  const file = join(root, "unsigned.exe")
  await writeFile(source, "class Example { static int Main() { return 0; } }")
  await promisify(execFile)(
    compiler,
    ["/nologo", "/target:winexe", "/platform:x64", `/out:${file}`, source],
    { cwd: root, env: { SystemRoot: "C:\\Windows", TEMP: root, TMP: root }, timeout: 10_000 },
  )
  return file
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")

test("R17-AC3 PE·인벤토리와 최종 배포 목록에 각각 서명한다", windows, async (t) => {
  const options = await fixture(t)
  const { scope, version, output, testRoot } = options
  const file = await unsigned(testRoot)
  const release = generateKeyPairSync("ed25519")
  const inventory = generateKeyPairSync("rsa", { modulusLength: 3072 })
  const inventorySha256 = hash("fixture inventory")
  const signed = {
    ...options,
    target: "Portable",
    channel: "beta",
    privateKey: release.privateKey,
    inventoryKey: inventory.privateKey,
  }
  const result = await seal(file, inventorySha256, signed)
  const name = "OMP-Desktop-1.2.3-beta.4-Portable-x64.exe"
  const path = join(output, name)
  const signature = `${path}.sig.json`
  const bytes = await readFile(path)
  const size = bytes.length
  const sha256 = hash(bytes)
  assert.deepEqual(result, { path, signature, inventorySha256, sha256, size })
  const metadata = `\nOMP-LAUNCHER-1 ${scope} Portable ${version} ${inventorySha256}\n`
  const trailer = size - 388
  assert.equal(bytes.readUInt32LE(trailer), metadata.length)
  assert.equal(bytes.toString("ascii", trailer - metadata.length, trailer), metadata)
  assert.deepEqual(bytes.subarray(0, trailer - metadata.length), await readFile(file))
  const key = { key: inventory.publicKey, saltLength: 32, padding: constants.RSA_PKCS1_PSS_PADDING }
  const authentic = () => verify("sha256", bytes.subarray(0, -384), key, bytes.subarray(-384))
  assert.ok(authentic())
  bytes[2] ^= 1
  assert.equal(authentic(), false)
  const payload = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      repositoryId: 1495813601,
      version,
      channel: "beta",
      target: "Portable",
      platform: "win32-x64",
      name,
      size,
      sha256,
      inventorySha256,
    }),
  )
  const json = await readFile(signature, "utf8")
  const proof = Buffer.from(JSON.parse(json).signature, "base64")
  assert.ok(verify(null, payload, release.publicKey, proof))
  assert.equal(
    json,
    JSON.stringify({ payload: payload.toString("base64"), signature: proof.toString("base64") }),
  )
  await assert.rejects(seal(file, inventorySha256, signed))
  assert.equal(hash(await readFile(path)), sha256)
  assert.equal(await readFile(signature, "utf8"), json)
})

test("R17-AC3 개발용 절대 경로가 든 앱은 패키징하지 않는다", windows, async (t) => {
  const options = await fixture(t)
  await mkdir(join(options.directory, "main"))
  const local = JSON.stringify(join(options.testRoot, "src", "index.ts"))
  await writeFile(join(options.directory, "main/index.js"), `module.exports = ${local}`)
  await assert.rejects(bundle(options), /development path/)
  assert.deepEqual(await readdir(options.output), [])
})

test("R17-AC3 빌드 신원·버전·키가 틀리면 서명하지 않는다", windows, async (t) => {
  const fixtureOptions = await fixture(t)
  const { directory, output, testRoot } = fixtureOptions
  const signing = generateKeyPairSync("ed25519")
  const options = {
    ...fixtureOptions,
    version: "1.2.3",
    channel: "stable",
    target: "Installed",
    privateKey: signing.privateKey,
    inventoryKey: generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey,
  }
  const exe = await unsigned(testRoot)
  await rename(exe, join(directory, "OMP Desktop.exe"))
  const resources = join(directory, "resources")
  const app = join(testRoot, "app")
  await mkdir(resources)
  await mkdir(app)
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name: "ompdesktop", version: "1.2.3" }),
  )
  await dependency("@electron/asar").createPackage(app, join(resources, "app.asar"))
  for (const invalid of [
    { privateKey: undefined },
    { privateKey: signing.publicKey },
    { inventoryKey: signing.privateKey },
    { target: "Setup" },
    { scope: "OMPDesktop" },
    { scope: "OMPDesktop-Test" },
    { testRoot: undefined },
    { version: "1.2.3-beta.1" },
    { version: "1.02.3" },
    { version: "1.2.3-rc.0" },
    { version: "1.2.3/other" },
    { channel: "beta" },
    { directory: output },
    { output: directory },
  ]) {
    await assert.rejects(wrapper({ ...options, ...invalid }), /Invalid|cannot be part/)
  }
  await assert.rejects(wrapper(options), /identity/)
  assert.deepEqual(await readdir(output), [])
})
