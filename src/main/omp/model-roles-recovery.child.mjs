import { hash } from "node:crypto"
import { subscribe } from "node:diagnostics_channel"
import { once } from "node:events"
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { basename, dirname, join } from "node:path"

const [identity, phase, helper, sha256, scope, proof] = process.argv.slice(2)
const base = process.cwd()
const home = join(base, "합성 홈")
const cwd = join(base, "합성 작업")
const database = join(base, scope === "global" ? "intent.sqlite" : "desktop.sqlite")
const { dev, ino } = lstatSync(base, { bigint: true })
if (
  !/^desktop-intent-[a-zA-Z0-9]{6}$/.test(basename(base)) ||
  realpathSync.native(base) !== base ||
  identity !== `${dev}:${ino}` ||
  process.env.TEMP !== base ||
  process.env.USERPROFILE !== home ||
  process.env.HOME !== home
)
  throw new Error("합성 폴더가 아님")

if (!/^desktop-protection-[a-zA-Z0-9]{6}$/.test(helper) || !/^[a-f0-9]{64}$/.test(sha256))
  throw new Error("합성 시험 조건 불일치")
const compiled = join(dirname(base), helper, "recovery.mjs")
const file = lstatSync(compiled, { bigint: true })
if (!file.isFile() || file.nlink !== 1n || realpathSync.native(compiled) !== compiled)
  throw new Error("복구 시험 모듈 정체 불일치")
const fd = openSync(compiled, "r")
let source
try {
  const opened = fstatSync(fd, { bigint: true })
  const identity = `${opened.dev}:${opened.ino}:${opened.size}:`
  if (
    opened.dev !== file.dev ||
    opened.ino !== file.ino ||
    opened.nlink !== 1n ||
    !proof?.startsWith(identity)
  )
    throw new Error("복구 시험 모듈 교체")
  source = readFileSync(fd)
  const after = lstatSync(compiled, { bigint: true })
  if (
    after.dev !== opened.dev ||
    after.ino !== opened.ino ||
    after.nlink !== 1n ||
    after.ctimeNs !== opened.ctimeNs ||
    proof !== identity + hash("sha256", source)
  )
    throw new Error("복구 시험 모듈 불일치")
} finally {
  closeSync(fd)
}

// 외부 의존성은 원본 URL 기준으로 해석하고 검증한 바이트만 실행한다.
const entry = new URL("./model-roles-recovery.fixture.ts", import.meta.url).href
// 이 Node 과정에서는 Electron API를 하나라도 사용하면 실패해야 한다.
const electron = import.meta.resolve("electron")
registerHooks({
  load(url, context, next) {
    if (url !== entry) return next(url, context)
    return { shortCircuit: true, format: "module", source }
  },
  resolve(id, context, next) {
    if (id !== "electron" && id !== electron) return next(id, context)
    return {
      shortCircuit: true,
      url: "data:text/javascript,export let app,BrowserWindow,dialog,ipcMain,safeStorage,screen,session",
    }
  },
})
if (phase === "reopen")
  subscribe("child_process", () => {
    throw new Error("재시작 판정 중 실행 금지")
  })
const fixture = await import(entry)
if (phase === "reopen") {
  console.log(fixture.reopen({ database, home, cwd }))
} else {
  if (!["pending", "ready", "prepared", "detached", "published", "done"].includes(phase))
    throw new Error("합성 시험 조건 불일치")
  const path = join(dirname(base), helper, "helper", "mutation.exe")
  if (scope !== "project" && scope !== "global") throw new Error("합성 시험 범위 불일치")
  const trial = fixture.trial(base, scope, { path, sha256 }, async (reached) => {
    console.log(reached)
    process.stdin.resume()
    await once(process.stdin, "end")
    throw new Error("강제 종료 없이 계속 진행할 수 없음")
  })
  await trial.interrupt(phase)
}
