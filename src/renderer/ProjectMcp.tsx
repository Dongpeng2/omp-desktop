import { useState } from "react"
import type { FileTarget, McpCounts } from "../shared/files"
import type { ErrorCode } from "../shared/ipc"
import { explanations, failure, value } from "./useSessions"

function inspectionError(code: ErrorCode, ko: boolean) {
  switch (code) {
    case "invalid":
      return ko
        ? "파일 형식이 올바르지 않습니다. UTF-8 JSON 구조를 확인한 뒤 다시 시도하세요."
        : "Invalid file format. Check the UTF-8 JSON structure and try again."
    case "unsupported":
      return ko
        ? "지원 범위를 벗어났습니다. 파일 크기가 256 KiB 이하인지 확인하세요."
        : "Unsupported file. Check that the file is no larger than 256 KiB."
    case "profile":
    case "denied":
      return explanations[code][ko ? 0 : 1]
    case "conflict":
    case "stale":
      return ko
        ? "파일이나 작업 위치가 바뀌었습니다. 대상을 확인한 뒤 다시 시도하세요."
        : "The file or workspace changed. Check the target and try again."
    case "busy":
      return ko
        ? "이미 확인 중입니다. 잠시 후 다시 시도하세요."
        : "An inspection is in progress. Try again shortly."
    default:
      return ko
        ? "파일을 읽지 못했습니다. 파일 접근 권한을 확인한 뒤 다시 시도하세요."
        : "Could not read the file. Check file permissions and try again."
  }
}

function summary(result: McpCounts | null | "checking", ko: boolean) {
  if (result === "checking") return ko ? "선언 확인 중…" : "Inspecting declarations…"
  if (result === null) return ko ? ".omp/mcp.json 파일이 없습니다." : "No .omp/mcp.json file."
  const { stdio, http, sse, invalid, disabled } = result
  if (stdio + http + sse + invalid === 0) {
    return ko ? "서버 선언이 없습니다." : "No server declarations."
  }
  return (
    <>
      <p>
        stdio {stdio} · HTTP {http} · SSE {sse} · {ko ? "확인 필요" : "Needs review"} {invalid}
      </p>
      <p className="hint mt-1">
        {ko ? "전송 방식별 건수 중 사용 안 함 " : "Marked disabled within transport counts: "}
        {disabled}
      </p>
    </>
  )
}

export function ProjectMcp({
  ko,
  target,
  project,
  worktree,
}: {
  ko: boolean
  target?: FileTarget
  project?: string
  worktree: boolean
}) {
  const [result, setResult] = useState<McpCounts | null | "checking" | ErrorCode>()
  const title = ko ? "현재 프로젝트" : "Current project"
  const busy = result === "checking"
  async function inspect() {
    if (!target || busy) return
    setResult("checking")
    try {
      setResult(await value(window.desktop.files.inspectMcp(target)))
    } catch (reason) {
      setResult(failure(reason))
    }
  }
  return (
    <section className="min-w-0 wrap-anywhere break-keep" aria-label={title}>
      <div className="actions justify-between">
        <h2>
          <bdi>{project ?? title}</bdi>
          {(project || target) && (worktree ? " · Worktree" : " · Local")}
        </h2>
        <button
          type="button"
          className={result === undefined ? "primary" : "secondary"}
          disabled={!target}
          aria-disabled={busy || !target}
          onClick={inspect}
        >
          {ko ? "선언 확인" : "Inspect declarations"}
        </button>
      </div>
      <p className="hint mt-1">
        {!target
          ? ko
            ? "신뢰한 프로젝트를 열어 주세요."
            : "Open a trusted project first."
          : ko
            ? ".omp/mcp.json만 읽습니다. 전역 설정에 따라 실제 적용은 다를 수 있습니다. 등록·연결 여부는 확인하지 않습니다."
            : "Only .omp/mcp.json is read. Global settings may affect what applies. Registration and connection are not checked."}
      </p>
      {typeof result === "string" && !busy ? (
        <p className="feedback mt-3" role="alert">
          {inspectionError(result, ko)}
        </p>
      ) : result !== undefined ? (
        <div className="mt-3" role="status">
          {summary(result, ko)}
        </div>
      ) : null}
    </section>
  )
}
