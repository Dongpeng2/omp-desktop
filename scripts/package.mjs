import { execFile } from "node:child_process"
import { constants, createHash, createPublicKey, createSign, KeyObject, sign } from "node:crypto"
import { createReadStream } from "node:fs"
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { buildOwner } from "./build-owner.mjs"
import { packageImage } from "./package-image.mjs"
import { terminalPayload } from "./terminal-payload.mjs"

const require = createRequire(import.meta.url)
const production = "OMPDesktop"

function identity(scope, version) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Windows x64 required")
  if (
    typeof scope !== "string" ||
    (scope !== production && !/^OMPDesktop-Test-[a-f0-9]{32}$/.test(scope))
  )
    throw new Error("Invalid build scope")
  const match =
    typeof version === "string"
      ? /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version)
      : null
  if (!match?.slice(1).every((n) => Number.isSafeInteger(Number(n ?? 0))))
    throw new Error("Invalid release version")
  return match[4] === undefined ? "stable" : "beta"
}

async function folder(path) {
  if (
    typeof path !== "string" ||
    !/^[a-z]:\\[^:]+$/i.test(path) ||
    resolve(path) !== path ||
    !(await lstat(path)).isDirectory() ||
    (await realpath(path)) !== path
  )
    throw new Error("Expected a canonical local directory")
}

async function paths(directory, output) {
  await folder(directory)
  await folder(output)
  if ((output + sep).toLowerCase().startsWith((directory + sep).toLowerCase()))
    throw new Error("Build output cannot be part of the input")
}

async function x64(file) {
  const handle = await open(file, "r")
  try {
    const bytes = Buffer.alloc(64)
    if (
      (await handle.read(bytes)).bytesRead !== 64 ||
      bytes.readUInt16LE() !== 0x5a4d ||
      (await handle.read(bytes, 0, 6, bytes.readUInt32LE(60))).bytesRead !== 6 ||
      bytes.readUInt32LE() !== 0x4550 ||
      bytes.readUInt16LE(4) !== 0x8664
    )
      throw new Error("Expected an x64 executable")
  } finally {
    await handle.close()
  }
}

async function stageApp(directory, projectDir) {
  const paths = [dirname(directory), dirname(import.meta.dirname)].flatMap((root) => [
    root,
    JSON.stringify(root).slice(1, -1),
    root.replaceAll("\\", "/"),
    pathToFileURL(root).href,
  ])
  async function stage(from, to) {
    await mkdir(to)
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (from === directory && !["main", "preload", "renderer"].includes(entry.name)) continue
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
      if (from === join(directory, "main") && entry.name === "protection") continue
      const source = join(from, entry.name)
      const target = join(to, entry.name)
      if (entry.isDirectory()) {
        await stage(source, target)
      } else {
        if (!entry.isFile() || (await lstat(source)).nlink !== 1)
          throw new Error("Invalid app file")
        if (!/\.(?:js|cjs|mjs|css|html|png|svg|webp|ico)$/.test(entry.name)) continue
        const content = await readFile(source)
        if (paths.some((path) => content.includes(path)))
          throw new Error("Embedded development path")
        await writeFile(target, content, { flag: "wx" })
      }
    }
  }
  await stage(directory, join(projectDir, "out"))
}

function delivery({ scope, testRoot, inventoryKey, privateKey }, owner) {
  const pem = (key) => createPublicKey(key).export({ type: "spki", format: "pem" })
  return {
    scope,
    testRoot: testRoot ?? null,
    inventory: pem(inventoryKey),
    key: pem(privateKey),
    owner,
  }
}

export async function bundle(options) {
  const { directory, scope, version, output } = options
  identity(scope, version)
  await paths(directory, output)
  const electronDist = join(dirname(require.resolve("electron/package.json")), "dist")
  const electronVersion = "45.7.0"
  if (
    require("electron-builder/package.json").version !== "26.18.0" ||
    require("electron/package.json").version !== electronVersion ||
    (await readFile(join(electronDist, "version"), "utf8")) !== electronVersion
  )
    throw new Error("Unexpected Electron toolchain")
  await x64(join(electronDist, "electron.exe"))
  const { Arch, Packager, Platform } = require("electron-builder")
  const projectDir = await mkdtemp(join(output, ".bundle-"))
  try {
    await stageApp(directory, projectDir)
    await validate(options)
    const binding = await buildOwner(projectDir)
    const owner = createHash("sha256")
      .update(await readFile(binding))
      .digest("hex")
    const manifest = {
      delivery: delivery(options, owner),
      name: scope.toLowerCase(),
      productName: "OMP Desktop",
      version,
      main: "out/main/index.js",
    }
    await writeFile(join(projectDir, "package.json"), JSON.stringify(manifest), { flag: "wx" })
    const packager = new Packager({
      projectDir,
      targets: Platform.WINDOWS.createTarget(["dir"], Arch.x64),
      config: {
        appId: `com.dongpeng2.${scope}`,
        electronDist,
        electronVersion,
        electronLanguages: ["ko", "en-US"],
        publish: null,
        win: {
          signExecutable: false,
          signAndEditExecutable: false,
          requestedExecutionLevel: "asInvoker",
        },
        // false는 재빌드와 node_modules 수집을 모두 건너뛴다.
        beforeBuild: async () => false,
        files: ["package.json", "out/**/*"],
        asar: { smartUnpack: false },
        electronFuses: {
          runAsNode: false,
          enableNodeOptionsEnvironmentVariable: false,
          enableNodeCliInspectArguments: false,
          enableEmbeddedAsarIntegrityValidation: true,
          onlyLoadAppFromAsar: true,
        },
      },
    })
    const timer = setTimeout(() => packager.cancellationToken.cancel(), 120_000)
    let build
    try {
      build = await packager.build()
    } finally {
      clearTimeout(timer)
    }
    if (packager.cancellationToken.cancelled) throw new Error("Electron packaging timed out")
    const staged = join(build.outDir, "win-unpacked")
    await unlink(join(staged, "resources/default_app.asar"))
    await unlink(join(staged, "version"))
    await rename(binding, join(staged, "resources/owner.node"))
    const helper = join(directory, "main/protection/mutation.exe")
    if ((await realpath(helper)) !== helper || (await lstat(helper)).nlink !== 1)
      throw new Error("Invalid mutation helper")
    await x64(helper)
    const protection = join(staged, "resources/protection")
    await mkdir(protection)
    await writeFile(join(protection, "mutation.exe"), await readFile(helper), { flag: "wx" })
    await terminalPayload(directory, join(staged, "resources"))
    const result = join(output, "win-unpacked")
    await rename(staged, result)
    return result
  } finally {
    await rm(projectDir, { recursive: true, force: true })
  }
}

async function validate({
  scope,
  target,
  version,
  channel,
  privateKey,
  inventoryKey,
  testRoot,
  output,
}) {
  if (identity(scope, version) !== channel || (target !== "Installed" && target !== "Portable"))
    throw new Error("Invalid release target or channel")
  if (
    !(privateKey instanceof KeyObject) ||
    privateKey.type !== "private" ||
    privateKey.asymmetricKeyType !== "ed25519" ||
    !(inventoryKey instanceof KeyObject) ||
    inventoryKey.type !== "private" ||
    inventoryKey.asymmetricKeyType !== "rsa" ||
    inventoryKey.asymmetricKeyDetails.modulusLength !== 3072 ||
    inventoryKey.asymmetricKeyDetails.publicExponent !== 65537n
  )
    throw new Error("Invalid signing keys")
  if ((scope === production) !== (testRoot === undefined)) throw new Error("Invalid test scope")
  if (scope !== production) await folder(testRoot)
  await folder(output)
}

function buildSource({ scope, target, version, channel, testRoot, inventoryKey, privateKey }) {
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" })
  const { n } = createPublicKey(inventoryKey).export({ format: "jwk" })
  return `namespace OmpDesktop {
    internal static class Build {
      internal const string Scope = "${scope}";
      internal const string Target = "${target}";
      internal const string Version = "${version}";
      internal const string Channel = "${channel}";
      internal const string TestRoot = ${JSON.stringify(testRoot ?? null)};
      internal static readonly byte[] Modulus = new byte[] { ${Buffer.from(n, "base64url").join(",")} };
      internal const string ReleaseKey = ${JSON.stringify(publicKey)};
    }
  }`
}

export async function wrapper({ ...options }) {
  const { directory, output, scope, version, target, channel, inventoryKey } = options
  await validate(options)
  await paths(directory, output)
  await x64(join(directory, "OMP Desktop.exe"))
  const builder = createRequire(require.resolve("electron-builder"))
  const asar = createRequire(builder.resolve("app-builder-lib"))("@electron/asar")
  const archive = join(directory, "resources/app.asar")
  const metadata = JSON.parse(asar.extractFile(archive, "package.json"))
  asar.uncache(archive)
  if (
    metadata.name !== scope.toLowerCase() ||
    metadata.version !== version ||
    metadata.main !== "out/main/index.js" ||
    JSON.stringify(metadata.delivery) !==
      JSON.stringify(
        delivery(
          options,
          createHash("sha256")
            .update(await readFile(join(directory, "resources/owner.node")))
            .digest("hex"),
        ),
      )
  )
    throw new Error("Application identity mismatch")

  const work = await mkdtemp(join(output, ".wrapper-"))
  try {
    const { inventorySha256 } = await packageImage(
      directory,
      work,
      { scope, target, version, channel },
      inventoryKey,
    )
    await writeFile(join(work, "Build.cs"), buildSource(options), { flag: "wx" })
    const native = join(import.meta.dirname, "../native/package")
    const sources = (await readdir(native)).filter((name) => name.endsWith(".cs")).sort()
    const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
    await promisify(execFile)(
      compiler,
      [
        "/nologo",
        "/optimize+",
        "/platform:x64",
        "/target:winexe",
        `/win32icon:${join(native, "../mark.ico")}`,
        "/codepage:65001",
        "/r:System.IO.Compression.dll",
        "/r:System.IO.Compression.FileSystem.dll",
        "/r:System.Security.dll",
        "/r:System.Core.dll",
        "/resource:image.zip,image.zip",
        "/resource:image.list,image.list",
        "/resource:image.sig,image.sig",
        "/out:launcher.exe",
        "Build.cs",
        ...sources.map((source) => join(native, source)),
      ],
      {
        cwd: work,
        env: { SystemRoot: "C:\\Windows", TEMP: work, TMP: work },
        windowsHide: true,
        timeout: 120_000,
      },
    )
    return await seal(join(work, "launcher.exe"), inventorySha256, options)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export async function seal(file, inventorySha256, options) {
  const { scope, target, version, channel, output, inventoryKey, privateKey } = options
  await validate(options)
  if (typeof inventorySha256 !== "string" || !/^[0-9a-f]{64}$/.test(inventorySha256))
    throw new Error("Invalid inventory digest")
  await x64(file)
  const name = `OMP-Desktop-${version}-${target}-x64.exe`
  const path = join(output, name)
  const signature = `${path}.sig.json`
  const line = `\nOMP-LAUNCHER-1 ${scope} ${target} ${version} ${inventorySha256}\n`
  const metadata = Buffer.alloc(line.length + 4)
  metadata.write(line, "ascii")
  metadata.writeUInt32LE(line.length, line.length)

  const signer = createSign("sha256")
  const hash = createHash("sha256")
  const exe = await open(path, "wx")
  let envelope
  let size = metadata.length + 384
  let success = false
  try {
    envelope = await open(signature, "wx")
    for await (const chunk of createReadStream(file)) {
      size += chunk.length
      if (size > 1024 ** 3) throw new Error("Wrapper too large")
      signer.update(chunk)
      hash.update(chunk)
      await exe.writeFile(chunk)
    }
    signer.update(metadata)
    const proof = signer.sign({
      key: inventoryKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    })
    await exe.writeFile(metadata)
    await exe.writeFile(proof)
    await exe.sync()
    const sha256 = hash.update(metadata).update(proof).digest("hex")
    const payload = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        repositoryId: 1495813601,
        version,
        channel,
        target,
        platform: "win32-x64",
        name,
        size,
        sha256,
        inventorySha256,
      }),
    )
    await envelope.writeFile(
      JSON.stringify({
        payload: payload.toString("base64"),
        signature: sign(null, payload, privateKey).toString("base64"),
      }),
    )
    await envelope.sync()
    success = true
    return { path, signature, sha256, inventorySha256, size }
  } finally {
    await Promise.all([exe.close(), envelope?.close()])
    if (!success) {
      await unlink(path)
      if (envelope) await unlink(signature)
    }
  }
}
