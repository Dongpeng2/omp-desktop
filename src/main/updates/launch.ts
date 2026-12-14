import { createHash, randomUUID } from "node:crypto"
import { read, readFileSync, readSync, writeSync } from "node:fs"
import { lstat, readdir, statfs } from "node:fs/promises"
import { createRequire } from "node:module"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { app } from "electron"
import { DesktopError } from "../ipc"
import { type NoticeOwner, notificationRoute } from "../notifications/shortcut"
import type { Distribution } from "./desktop"
import { authorizeBoot, checkFree, type Delivery, type Owner } from "./startup"

function line() {
  const bytes = Buffer.allocUnsafe(512)
  for (let index = 0; index < bytes.length; index++) {
    if (readSync(0, bytes, index, 1, null) !== 1) break
    const next = bytes[index] ?? 0
    if (next === 10) return bytes.toString("ascii", 0, index)
    if (next < 32 || next > 126) break
  }
  throw new DesktopError("disconnected")
}

async function exchange(message: string) {
  send(message)
  const buffer = Buffer.allocUnsafe(128)
  const receive = promisify(read)
  for (let size = 0; size < buffer.length; ) {
    const { bytesRead } = await receive(0, buffer, size, buffer.length - size, null)
    if (!bytesRead) break
    size += bytesRead
    if (buffer[size - 1] === 10) return buffer.toString("ascii", 0, size - 1)
  }
  throw new DesktopError("disconnected")
}

function send(message: string) {
  const bytes = Buffer.from(`${message}\n`, "ascii")
  if (writeSync(1, bytes) !== bytes.length) throw new DesktopError("disconnected")
}

async function liveSize(directory: string) {
  let size = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isFile()) size += (await lstat(path)).size
    else if (entry.isDirectory() && entry.name === "checkpoint-objects") {
      for (const name of await readdir(path)) size += (await lstat(join(path, name))).size
    } else if (!entry.isDirectory()) throw new DesktopError("denied")
  }
  return size
}

// Called before app.ready or any child process. The native owner clears inheritable pipe flags.
export function launch() {
  const { delivery } = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8")) as {
    delivery: Delivery & { owner: string; key: string }
  }
  const modulePath = join(process.resourcesPath, "owner.node")
  if (createHash("sha256").update(readFileSync(modulePath)).digest("hex") !== delivery.owner)
    throw new DesktopError("denied")
  const owner: Owner & NoticeOwner & { mainWindow: (handle: Buffer, attach: boolean) => boolean } =
    createRequire(__filename)(modulePath)
  const profile = app.commandLine.getSwitchValue("user-data-dir")
  const boot = authorizeBoot({ owner, delivery, version: app.getVersion(), profile, line: line() })
  app.setPath("userData", profile)
  app.setPath("sessionData", profile)
  app.setAppUserModelId(`${delivery.scope}.${boot.target}`)
  const { root, token, target, data } = boot
  const downloads = join(root, "downloads")
  let restart = false
  function distribution(
    requireIdle: () => void,
    reserve: () => Promise<() => void>,
    close: () => void,
  ): Distribution {
    return {
      target,
      requireIdle,
      async prepare() {
        const name = `${randomUUID()}.download`
        const reply = await exchange(`PREPARE ${token} ${name}`)
        const [action, owner, volume, number, extra] = reply.split(" ")
        if (
          action !== "PREPARED" ||
          owner !== token ||
          !volume ||
          !number ||
          extra !== undefined ||
          !/^\d{1,10}$/.test(volume) ||
          !/^[1-9]\d{0,19}$/.test(number)
        )
          throw new DesktopError("io")
        return { path: join(downloads, name), dev: BigInt(volume), ino: BigInt(number) }
      },
      async drop(path) {
        if ((await exchange(`DROP ${token} ${basename(path)}`)) !== `DROPPED ${token}`)
          throw new DesktopError("io")
      },
      recovered: boot.mode === "recovered",
      key: delivery.key,
      destination: ({ version, binary }) => join(root, "versions", version, binary.name),
      async capacity(size) {
        const stat = await statfs(downloads)
        const available = stat.bavail * stat.bsize
        return { available, required: checkFree(size, await liveSize(data), available) }
      },
      async activate(release, identity, file, signal) {
        const cancel = await reserve()
        try {
          if (signal.aborted || file !== join(downloads, basename(file)))
            throw new DesktopError("cancelled")
          const reply = await exchange(
            `APPLY ${token} ${release.version} ${identity.sha256} ${identity.inventorySha256} ${basename(file)}`,
          )
          if (reply !== `STAGED ${token}`) throw new DesktopError("io")
          if (signal.aborted) throw new DesktopError("cancelled")
          restart = true
          close()
        } catch (error) {
          restart = false
          cancel()
          throw error
        }
      },
    }
  }
  return {
    ...boot,
    profile,
    mainWindow: owner.mainWindow,
    notificationRoute: notificationRoute(boot, delivery, owner),
    distribution,
    ready: () => send(`READY ${token}`),
    finish: () => send(`${restart ? "RESTART" : "CLOSE"} ${token}`),
  }
}
