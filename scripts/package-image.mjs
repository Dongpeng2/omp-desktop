import { execFile } from "node:child_process"
import { constants, createHash, KeyObject, randomUUID, sign } from "node:crypto"
import { readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const compiler = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`

export async function packageImage(
  directory,
  output,
  { scope, target, version, channel },
  privateKey,
) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !(privateKey instanceof KeyObject) ||
    privateKey.type !== "private" ||
    privateKey.asymmetricKeyType !== "rsa" ||
    privateKey.asymmetricKeyDetails.modulusLength !== 3072 ||
    privateKey.asymmetricKeyDetails.publicExponent !== 65537n ||
    ![scope, target, version, channel].every((s) => typeof s === "string" && s.length <= 96)
  ) {
    throw new Error("Invalid image signing parameters")
  }
  const rel = relative(directory, output)
  if (
    !isAbsolute(directory) ||
    !isAbsolute(output) ||
    !(isAbsolute(rel) || rel.startsWith("..\\")) ||
    (await realpath(directory)) !== directory ||
    (await realpath(output)) !== output ||
    (await readdir(output)).length !== 0
  ) {
    throw new Error("Image requires separate, canonical input and empty output directories")
  }
  const writer = join(output, `ImageWriter-${randomUUID()}.exe`)
  const options = {
    cwd: output,
    env: { SystemRoot: "C:\\Windows", TEMP: output, TMP: output },
    windowsHide: true,
    timeout: 120_000,
  }
  try {
    await run(
      compiler,
      [
        "/nologo",
        "/optimize+",
        "/platform:x64",
        "/r:System.IO.Compression.dll",
        `/out:${writer}`,
        fileURLToPath(new URL("ImageWriter.cs", import.meta.url)),
        fileURLToPath(new URL("../native/package/Image.cs", import.meta.url)),
      ],
      options,
    )
    await run(writer, [directory, output, scope, target, version, channel], options)
  } catch {
    throw new Error("Image creation failed")
  } finally {
    await unlink(writer).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
  }
  const list = await readFile(join(output, "image.list"))
  const [, , , , , , count, total] = list.toString("ascii", 0, list.indexOf(10)).split(" ")
  const signature = sign("sha256", list, {
    key: privateKey,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: 32,
  })
  await writeFile(join(output, "image.sig"), signature, { flag: "wx", flush: true })
  return {
    inventorySha256: createHash("sha256").update(list).digest("hex"),
    total: Number(total),
    count: Number(count),
  }
}
