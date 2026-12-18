const { subscribe } = require("node:diagnostics_channel")
const { appendFileSync, writeFileSync } = require("node:fs")
const { basename, join } = require("node:path")
const { app } = require("electron")

// 주소·인자·요청 본문을 읽어 저장하지 않는다. 격리한 시험 홈에서만 시작한다.
const home = app.commandLine.getSwitchValue("user-data-dir")
const profile = join(home, "profile")
if (
  !basename(home).startsWith("omp-desktop-") ||
  process.env.NODE_ENV !== "test" ||
  home !== process.env.TEMP ||
  process.env.USERPROFILE !== profile ||
  process.env.HOME !== profile ||
  process.env.APPDATA !== join(profile, "roaming") ||
  process.env.LOCALAPPDATA !== join(profile, "local") ||
  process.env.PI_CODING_AGENT_DIR !== join(profile, ".omp", "agent")
)
  throw Error("test home required")
const log = join(home, "network-events.txt")
writeFileSync(log, "start\n", { flag: "wx" })
const record = (event) => appendFileSync(log, `${event}\n`)
subscribe("net.client.socket", () => record("node"))
app.on("session-created", (session) => {
  session.webRequest.onSendHeaders(({ url }) => {
    if (/^(https?|wss?):/.test(url)) record("chromium")
  })
})
app.once("browser-window-created", () => record("window"))
app.once("quit", (_, code) => record(`quit:${code}`))
