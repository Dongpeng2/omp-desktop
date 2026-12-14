import { generateKeyPairSync, randomBytes } from "node:crypto"
import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { installer } from "./installer.mjs"
import { bundle, wrapper } from "./package.mjs"

// Test identities are intentionally not reusable across invocations or production installations.
const root = await mkdtemp(join(await realpath(tmpdir()), "ship-"))
const scope = `OMPDesktop-Test-${randomBytes(16).toString("hex")}`
const { privateKey } = generateKeyPairSync("ed25519")
const { privateKey: inventoryKey, publicKey: inventoryPublicKey } = generateKeyPairSync("rsa", {
  modulusLength: 3072,
})
const versions = process.argv.slice(2)
if (!versions.length) throw new Error("Specify test versions")
for (const version of versions) {
  const output = join(root, version)
  await mkdir(output)
  const options = {
    testRoot: root,
    scope,
    version,
    channel: version.includes("-beta.") ? "beta" : "stable",
    output,
    target: "Portable",
    privateKey,
    inventoryKey,
  }
  const directory = await bundle({ ...options, directory: resolve("out") })
  const portable = await wrapper({ ...options, directory })
  const installed = await wrapper({ ...options, directory, target: "Installed" })
  const setup = await installer({
    file: installed.path,
    output,
    version,
    scope,
    testRoot: root,
    makensis: process.env.MAKENSIS,
    inventoryPublicKey,
  })
  console.log(JSON.stringify({ root, scope, version, portable, installed, setup }))
}
