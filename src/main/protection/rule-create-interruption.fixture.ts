import { strict as assert } from "node:assert"
import { ChildProcess, spawn } from "node:child_process"
import { subscribe } from "node:diagnostics_channel"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { openDatabase } from "../database"
import { RulePreview } from "../omp/project-rules"
import { inspectRoot } from "../paths"
import { Objects } from "./objects"

const [, , base, path, sha256, projectId, workspaceId, victim, stop] = process.argv
assert(base && path && sha256 && projectId && workspaceId)
const data = join(base, "data")
const db = openDatabase(data)
const root = inspectRoot(join(base, "work"))
const helper = { path, sha256 }
const target = { projectId, workspaceId }
const objects = new Objects(data, helper)
const preview = new RulePreview(
  () => ({
    ...target,
    db,
    root,
    repository: root,
    sessionId: null,
    generation: "creating",
    helper,
    objects,
    assertAccess() {
      assert(db.isOpen)
    },
  }),
  () => "ko",
)
const { reviewId } = await preview.inspect(target)
const { planId, files } = await preview.compare({ ...target, reviewId, keys: ["tdd"] })
const document = "AGENTS.md"

// 이 프로세스에서 pending 이후에 직접 시작한 쓰기 도우미의 핸들만 보유한다.
let writer: ChildProcess | undefined
const responses: string[] = []
subscribe("child_process", (event) => {
  assert(event && typeof event === "object" && "process" in event)
  const child = event.process
  assert(child instanceof ChildProcess)
  child.once("spawn", () => {
    if (
      child.spawnfile !== path ||
      !db.prepare("SELECT 1 FROM mutations WHERE state='pending'").get()
    )
      return
    assert(!writer)
    writer = child
    child.stdout?.on("data", (chunk: Buffer) => responses.push(chunk.toString("ascii")))
  })
})

// 부모가 죽어도 제3의 프로세스가 도우미 입력의 쓰기 끝을 보유한다.
// 도우미 출력이 닫힐 때까지 입력을 끝내지 않는다.
const witness = `
process.stdin.on("data", () => process.exit(1))
process.stdin.on("end", () => process.stderr.write("helper-closed\\n"))
process.stderr.write("held\\n")
setTimeout(() => process.exit(1), 5000).unref()`

// TEMP 관찰자는 상태를 쓰지 않는다. 선택한 응답 뒤 DATA/GO만 실제 파이프에 보류한다.
const commits: string[] = []
db.function("observe", (phase) => {
  if (phase === stop) {
    assert(writer?.stdin)
    writer.stdin.cork()
  }
  queueMicrotask(() => {
    using reader = new DatabaseSync(join(data, "desktop.sqlite"), { readOnly: true })
    const row = reader.prepare("SELECT * FROM mutations").get()
    assert(row && typeof phase === "string")
    assert.equal(row.state, phase)
    commits.push(phase)
    if (phase !== stop) return
    const child = writer
    assert(child?.stdout && child.stdin)
    const { stdin, stdout } = child
    setImmediate(() => {
      assert(stdin.writableCorked && stdin.writableLength > 0)
      console.log(JSON.stringify({ commits, responses: responses.join(""), row }))
      if (victim === "parent") {
        // Windows에서 부모와 함께 종료되지 않도록 입력 보유자만 분리한다.
        spawn(process.execPath, ["-e", witness], {
          windowsHide: true,
          detached: true,
          stdio: [stdout, stdin, 1],
        })
      } else {
        process.once("message", (message) => {
          assert.equal(message, "kill")
          assert(child.kill())
        })
        child.once("close", (code, signal) => console.log(JSON.stringify([code, signal])))
      }
    })
  })
  return null
})
db.exec(`CREATE TEMP TRIGGER started AFTER INSERT ON mutations BEGIN SELECT observe(new.state); END;
  CREATE TEMP TRIGGER advanced AFTER UPDATE OF state ON mutations BEGIN SELECT observe(new.state); END;`)

const result = await preview.create(
  { ...target, reviewId, planId, document },
  async (_ctx, name, text) => {
    assert.equal(name, document)
    assert.deepEqual(files, [{ name, kind: "create", suggestion: text }])
    console.log(JSON.stringify({ reviewId, planId, text }))
  },
  () => assert(db.isOpen),
)
console.log(result.status)
db.close()
