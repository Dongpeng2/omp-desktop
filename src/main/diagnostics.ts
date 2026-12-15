import { execFile } from "node:child_process"
import { cpus } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { ErrorCode } from "../shared/ipc"
import { type Area, type Report, reportSchema } from "../shared/runtime"
import { DesktopError } from "./ipc"
import { readJson, replaceIfUnchanged } from "./preferences"

const run = promisify(execFile)

// 모든 PID에 걸쳐 한 번만 기다린다. CPU 시간과 경과 시간은 모두 TimeSpan의 100ns 단위다.
const script = `
$ErrorActionPreference = 'Stop'
$samples = foreach ($id in $env:DESKTOP_PIDS.Split(',')) {
  try {
    $p = [Diagnostics.Process]::GetProcessById([int]$id)
    @{ process=$p; start=$p.TotalProcessorTime.Ticks; timer=[Diagnostics.Stopwatch]::StartNew() }
  } catch {}
}
[Threading.Thread]::Sleep(250)
foreach ($s in $samples) {
  try {
    $p = $s.process
    $ticks = $p.TotalProcessorTime.Ticks - $s.start
    $elapsed = $s.timer.Elapsed.Ticks
    $bytes = $p.WorkingSet64
    if (!$p.HasExited) { [Console]::WriteLine("$($p.Id) $ticks $elapsed $bytes") }
  } catch {}
}`

type Processes = Map<number, Report["processes"][number]>

function ownedProcesses(pids: number[], samples?: Processes) {
  const owned: Processes = new Map()
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff)
      owned.set(pid, samples?.get(pid) ?? { pid })
  }
  return owned
}

async function measure(owned: Processes) {
  const SystemRoot = process.env.SystemRoot
  if (!owned.size || process.platform !== "win32" || !SystemRoot || !/^[a-z]:\\/i.test(SystemRoot))
    return
  const cwd = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0")
  const result = await run(
    join(cwd, "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      cwd,
      env: {
        SystemRoot,
        PSModulePath: join(cwd, "Modules"),
        DESKTOP_PIDS: Array.from(owned.keys()).join(","),
      },
      shell: false,
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 64 * 1024,
    },
  ).catch(() => undefined)
  if (!result) return
  const count = cpus().length
  for (const [, pid, ticks, elapsed, bytes] of result.stdout.matchAll(
    /^(\d+) (\d+) (\d+) (\d+)$/gm,
  )) {
    const entry = owned.get(Number(pid))
    if (!entry) continue
    const cpu = (100 * Number(ticks)) / Number(elapsed) / count
    if (Number.isFinite(cpu)) entry.cpu = Math.min(100, cpu)
    const memory = Number(bytes)
    if (Number.isSafeInteger(memory)) entry.memoryBytes = memory
  }
}

const limit = 20
const history = reportSchema.shape.errors
  .max(limit)
  .refine((entries) => entries.every(({ at }) => Number.isFinite(new Date(at).getTime())))

export class Diagnostics {
  private readonly path: string
  private original?: string
  private errors: Report["errors"] = []
  private readOnly = false

  constructor(userData: string) {
    this.path = join(userData, "diagnostics.json")
    try {
      const original = readJson(this.path)
      if (original !== undefined) this.errors = history.parse(JSON.parse(original))
      this.original = original
    } catch {
      this.storageFailure()
    }
  }

  private append(entry: Report["errors"][number]) {
    this.errors.unshift(entry)
    if (this.errors.length > limit) this.errors.pop()
  }

  private storageFailure() {
    this.readOnly = true
    this.append({ code: "io", area: "storage", at: Date.now() })
  }

  record(code: ErrorCode, area: Area) {
    const entry = history.element.safeParse({ code, area, at: Date.now() })
    if (!entry.success) return
    this.append(entry.data)
    if (this.readOnly) return
    const json = JSON.stringify(this.errors)
    try {
      if (replaceIfUnchanged(this.path, this.original, json)) this.original = json
      else this.storageFailure()
    } catch {
      this.storageFailure()
    }
  }

  async report(
    appVersion: string,
    read: () => {
      runtime: { version?: string; protocol?: number; state: Report["state"] }
      pids: number[]
    },
  ): Promise<Report> {
    const samples = ownedProcesses(read().pids)
    await measure(samples)
    const { runtime, pids } = read()
    const omp = reportSchema.shape.omp.safeParse(runtime.version).data
    const protocol = reportSchema.shape.protocol.safeParse(runtime.protocol).data
    const report = reportSchema.safeParse({
      desktop: appVersion,
      ...(omp && { omp }),
      ...(protocol && { protocol }),
      state: runtime.state,
      processes: Array.from(ownedProcesses(pids, samples).values()),
      errors: this.errors,
    })
    if (!report.success) throw new DesktopError("invalid")
    return report.data
  }
}
