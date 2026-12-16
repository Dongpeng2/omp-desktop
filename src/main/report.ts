import { randomUUID } from "node:crypto"
import { app, type BrowserWindow, clipboard } from "electron"
import type { ErrorCode } from "../shared/ipc"
import type { Report } from "../shared/runtime"
import { diagnosticsApi, managementReason, type RuntimeStatus } from "../shared/runtime-api"
import type { Diagnostics } from "./diagnostics"
import { saveText } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import type { Runtime } from "./runtime"

function format(
  data: Report,
  ko: boolean,
  management: NonNullable<RuntimeStatus["current"]>["management"],
) {
  const unknown = ko ? "확인 불가" : "Unknown"
  const actions: Record<ErrorCode, string> = {
    invalid: ko ? "입력과 파일 형식을 확인하세요." : "Check input and file format.",
    profile: ko ? "OMP 프로필과 환경 설정을 확인하세요." : "Check the OMP profile and environment.",
    denied: ko ? "신뢰 상태와 접근 권한을 확인하세요." : "Check trust and access permissions.",
    notFound: ko ? "원본을 다시 선택하세요." : "Select the original again.",
    busy: ko ? "진행 중인 작업이 끝난 뒤 다시 시도하세요." : "Retry when the task finishes.",
    conflict: ko
      ? "외부 변경을 비교하거나 새 이름을 선택하세요."
      : "Compare external changes or choose a new name.",
    stale: ko ? "최신 상태를 다시 확인하세요." : "Refresh the current state.",
    unsupported: ko
      ? "서명과 호환 버전을 확인하세요."
      : "Check the signature and compatible versions.",
    cancelled: ko ? "취소됨" : "Cancelled",
    timeout: ko ? "연결과 실행 상태를 확인하세요." : "Check connection and process state.",
    disconnected: ko
      ? "작업 상태를 확인한 뒤 다시 연결하세요."
      : "Check work status before reconnecting.",
    io: ko
      ? "원본을 보존하고 파일·연결·저장 권한을 확인하세요."
      : "Keep the original and check files, connection and write access.",
  }
  const causes: Record<ErrorCode, string> = {
    invalid: ko ? "잘못된 입력 또는 형식" : "Invalid input or format",
    profile: ko ? "프로필 확인 실패" : "Profile check failed",
    denied: ko ? "접근 거부" : "Access denied",
    notFound: ko ? "원본을 찾을 수 없음" : "Original not found",
    busy: ko ? "사용 중" : "In use",
    conflict: ko ? "변경 내용 충돌" : "Conflicting changes",
    stale: ko ? "이전 상태" : "Outdated state",
    unsupported: ko ? "지원되지 않는 형식 또는 버전" : "Unsupported format or version",
    cancelled: ko ? "작업 취소" : "Action cancelled",
    timeout: ko ? "응답 시간 초과" : "Timed out",
    disconnected: ko ? "연결 끊김" : "Connection lost",
    io: ko ? "읽기 또는 쓰기 실패" : "Read or write failure",
  }
  const areas = {
    runtime: "OMP",
    project: ko ? "프로젝트" : "Project",
    storage: ko ? "저장소" : "Storage",
    settings: ko ? "설정" : "Settings",
    chat: ko ? "대화" : "Chat",
  }
  const states = {
    checking: ko ? "검사 중" : "Checking",
    ready: ko ? "연결 검증됨" : "Connection verified",
    management: managementReason(management, ko),
    missing: ko ? "미설치" : "Not installed",
    failed: ko ? "연결 실패" : "Connection failed",
    disconnected: ko ? "미연결" : "Disconnected",
    incompatible: ko ? "비호환" : "Incompatible",
    profile: causes.profile,
  }
  return [
    `OMP Desktop ${data.desktop}`,
    `OMP ${data.omp ?? unknown} · RPC-UI ${data.protocol ? `v${data.protocol}` : unknown} · ${states[data.state]}`,
    "",
    ko ? "Desktop에서 실행 중인 OMP" : "OMP processes owned by Desktop",
    ...data.processes.map(
      (p) =>
        `PID ${p.pid} · CPU ${p.cpu === undefined ? unknown : `${p.cpu.toFixed(2)}%`} · RAM ${p.memoryBytes === undefined ? unknown : `${(p.memoryBytes / 1048576).toFixed(1)} MiB`}`,
    ),
    ...(data.processes.length ? [] : [ko ? "실행 중인 프로세스 없음" : "No running processes"]),
    "",
    ko ? "최근 오류와 조치 (UTC)" : "Recent errors and actions (UTC)",
    ...data.errors.map(({ at, area, code }) => {
      const utc = new Date(at).toISOString().slice(0, 19).replace("T", " ")
      return `${utc} · ${areas[area]} · ${causes[code]} (${code})\n${actions[code]}`
    }),
    ...(data.errors.length ? [] : [ko ? "기록된 오류 없음" : "No recorded errors"]),
  ].join("\n")
}

export function bindReports(
  handle: ReturnType<typeof bindWindow>,
  win: BrowserWindow,
  diagnostics: Diagnostics,
  runtime: Runtime,
  korean: () => boolean,
) {
  let preview: { reportId: string; report: string } | undefined
  handle(diagnosticsApi, async (input) => {
    if (input.action === "view") {
      let management: NonNullable<RuntimeStatus["current"]>["management"]
      const report = await diagnostics.report(app.getVersion(), () => {
        const { current, state } = runtime.status
        management = current?.management
        return {
          runtime: { version: current?.version, protocol: current?.protocol, state },
          processes: runtime.reportProcesses,
        }
      })
      preview = { reportId: randomUUID(), report: format(report, korean(), management) }
      return { ...preview, saved: false }
    }
    const snapshot = preview
    if (!snapshot || snapshot.reportId !== input.reportId) throw new DesktopError("stale")
    if (input.action === "copy") await clipboard.writeText(snapshot.report)
    else await saveText(win, "omp-desktop-diagnostics.txt", snapshot.report)
    return { ...snapshot, saved: true }
  })
}
