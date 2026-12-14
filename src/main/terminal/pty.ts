import { existsSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { release } from "node:os"
import { basename, join } from "node:path"
import type * as Pty from "node-pty"
import { serve } from "./worker"

const port = process.parentPort
// node-pty 1.1은 useConpty=true여도 빌드 18309 미만에서는 winpty로 전환한다.
const build = Number(/^\d+\.\d+\.(\d+)/.exec(release())?.[1])
if (!port || process.platform !== "win32" || process.arch !== "x64" || !(build >= 18309)) {
  process.exit(1)
}

process.once("uncaughtException", () => process.exit(1))
serve(
  port,
  process.execArgv,
  (file, args, options) => {
    // Job 결합 후 start에서만 앱에 동봉한 모듈을 연다. 전역·작업 폴더 탐색 금지.
    const app = join(__dirname, "../..")
    const packaged = basename(app).toLowerCase() === "app.asar"
    const root = packaged ? join(process.resourcesPath, "pty") : join(app, "node_modules/node-pty")
    const source = realpathSync.native(root)
    // node-pty는 build를 먼저 탐색하고 출력 worker 경로의 node_modules.asar를 바꾼다.
    if (
      (packaged && (app !== join(process.resourcesPath, "app.asar") || source !== root)) ||
      source.includes("node_modules.asar") ||
      existsSync(join(source, "build")) ||
      existsSync(join(source, "lib/build"))
    )
      throw new Error("Invalid PTY runtime path")
    const pty: typeof Pty = createRequire(__filename)(join(source, "lib/index.js"))
    return pty.spawn(file, args, options)
  },
  // node-pty.kill()은 별도 PID 열거·종료를 한다. 이 Job의 회수는 TerminalJob이 맡는다.
  (code) => setImmediate(() => process.exit(code)),
)
