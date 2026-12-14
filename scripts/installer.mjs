import { execFile } from "node:child_process"
import { constants, createHash, createVerify } from "node:crypto"
import { createReadStream, constants as flags } from "node:fs"
import { copyFile, lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises"
import { basename, join, normalize, parse } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
const source = join(import.meta.dirname, "../native/installer")
const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"

async function checkPath(path, directory) {
  if (
    typeof path !== "string" ||
    !/^[A-Za-z]:\\/.test(path) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}:"<>|*?]|[. ](?:\\|$)/u.test(path.slice(3)) ||
    path !== normalize(path) ||
    path === parse(path).root ||
    (await realpath(path)) !== path
  ) {
    throw Error("unsafe installer path")
  }
  const stat = await lstat(path)
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw Error("unsafe installer file")
  }
}

async function verifyLauncher(path, { scope, version, inventoryPublicKey: key }) {
  if (
    key?.type !== "public" ||
    key.asymmetricKeyType !== "rsa" ||
    key.asymmetricKeyDetails.modulusLength !== 3072 ||
    key.asymmetricKeyDetails.publicExponent !== 65537n
  ) {
    throw Error("installer public key")
  }
  const input = await open(path, "r")
  try {
    const { size } = await input.stat()
    const prefix = `\nOMP-LAUNCHER-1 ${scope} Installed ${version} `
    const length = prefix.length + 65
    const end = size - 384
    if (end <= length + 4 + 64 || size > 2 ** 30) throw Error("launcher size")
    const tail = Buffer.alloc(length + 4 + 384)
    await input.read(tail, 0, tail.length, size - tail.length)
    if (
      tail.readUInt32LE(length) !== length ||
      tail.toString("latin1", 0, prefix.length) !== prefix ||
      !/^[0-9a-f]{64}\n$/.test(tail.toString("latin1", prefix.length, length))
    ) {
      throw Error("launcher identity")
    }
    const header = Buffer.alloc(4096)
    const { bytesRead } = await input.read(header, 0, header.length, 0)
    const pe = header.readUInt32LE(60)
    if (
      header.readUInt16LE() !== 0x5a4d ||
      pe < 64 ||
      pe + 26 > bytesRead ||
      header.readUInt32LE(pe) !== 0x4550 ||
      header.readUInt16LE(pe + 4) !== 0x8664 ||
      header.readUInt16LE(pe + 24) !== 0x20b
    ) {
      throw Error("launcher platform")
    }
    const hash = createHash("sha256")
    const verify = createVerify("sha256")
    const stream = input.createReadStream({ start: 0, end: end - 1, autoClose: false })
    for await (const chunk of stream) {
      hash.update(chunk)
      verify.update(chunk)
    }
    const signature = tail.subarray(-384)
    if (
      !verify.verify({ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature)
    ) {
      throw Error("launcher signature")
    }
    return hash.update(signature).digest("hex")
  } finally {
    await input.close()
  }
}

export async function installer(options) {
  const { file, output, version, scope, testRoot, makensis } = options
  const test = typeof scope === "string" && /^OMPDesktop-Test-[0-9a-f]{32}$/.test(scope)
  const match =
    typeof version === "string"
      ? /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version)
      : null
  if (
    !match?.slice(1).every((part) => Number.isSafeInteger(Number(part ?? 0))) ||
    (test ? typeof testRoot !== "string" : scope !== "OMPDesktop" || testRoot !== undefined) ||
    basename(file) !== `OMP-Desktop-${version}-Installed-x64.exe`
  ) {
    throw Error("installer identity")
  }
  await checkPath(file, false)
  await checkPath(output, true)
  if (test) await checkPath(testRoot, true)
  const path = join(output, `OMP-Desktop-${version}-Setup-x64.exe`)
  const existing = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (existing) throw Object.assign(Error("installer already exists"), { code: "EEXIST" })
  const work = await mkdtemp(join(output, ".setup-"))
  try {
    const wrapper = join(work, "launcher.exe")
    await copyFile(file, wrapper, flags.COPYFILE_EXCL)
    const hash = await verifyLauncher(wrapper, options)
    const compiler = normalize(makensis)
    await checkPath(compiler, false)
    const build = `namespace OmpDesktop {
      internal static class Setup {
        internal const string Scope = "${scope}", Version = "${version}", Digest = "${hash}";
        internal static readonly string TestRoot = ${test ? `@"${testRoot}"` : "null"};
      }
    }`
    await writeFile(join(work, "Setup.cs"), build, { flag: "wx" })
    const args = [
      "/nologo",
      "/optimize+",
      "/target:winexe",
      "/platform:x64",
      "/codepage:65001",
      "/warnaserror+",
      ...(test ? ["/define:FIXTURE"] : []),
      "Setup.cs",
      join(source, "Files.cs"),
      join(source, "Registration.cs"),
    ]
    const child = {
      cwd: work,
      windowsHide: true,
      timeout: 120000,
      env: { SystemRoot: process.env.SystemRoot, TEMP: work, TMP: work },
    }
    await run(csc, ["/out:remove.exe", "/define:REMOVE", ...args], child)
    await run(
      csc,
      ["/out:install.exe", "/resource:launcher.exe,launcher", ...args, join(source, "Shortcut.cs")],
      child,
    )
    const helpers = []
    for (const mode of ["install", "remove"]) {
      const hash = createHash("sha256")
      for await (const chunk of createReadStream(join(work, `${mode}.exe`))) hash.update(chunk)
      helpers.push(`/D${mode}Digest=${hash.digest("hex")}`)
    }
    await run(
      compiler,
      [
        "/NOCONFIG",
        "/INPUTCHARSET",
        "UTF8",
        "/NOCD",
        "/V2",
        `/DSCOPE=${scope}`,
        `/DVERSION=${version}`,
        ...helpers,
        ...(test ? [`/DTESTROOT=${testRoot.replaceAll("$", "$$$$")}`] : []),
        join(source, "Setup.nsi"),
      ],
      child,
    )
    await copyFile(join(work, "setup.exe"), path, flags.COPYFILE_EXCL)
    const result = await open(path, "r+")
    try {
      await result.sync()
    } finally {
      await result.close()
    }
    return path
  } finally {
    await rm(work, { recursive: true })
  }
}
