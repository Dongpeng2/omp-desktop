import { randomUUID } from "node:crypto"
import { app, type BrowserWindow, clipboard } from "electron"
import type { ErrorCode } from "../shared/ipc"
import type { Report } from "../shared/runtime"
import { diagnosticsApi } from "../shared/runtime-api"
import type { Diagnostics } from "./diagnostics"
import { saveText } from "./dialogs"
import { type bindWindow, DesktopError } from "./ipc"
import type { Runtime } from "./runtime"

function format(data: Report, ko: boolean) {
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
  const areas = {
    runtime: "OMP",
    project: ko ? "프로젝트" : "Project",
    storage: ko ? "저장소" : "Storage",
    settings: ko ? "설정" : "Settings",
    chat: ko ? "대화" : "Chat",
  }
  const states = {
    checking: "검사 중",
    ready: "연결 검증됨",
    management: "관리 전용",
    missing: "미설치",
    failed: "연결 실패",
    disconnected: "미연결",
    incompatible: "비호환",
    profile: "프로필 확인 실패",
  }
  return [
    `OMP Desktop ${data.desktop}`,
    `OMP ${data.omp ?? unknown} · RPC-UI ${data.protocol ? `v${data.protocol}` : unknown} · ${ko ? states[data.state] : data.state}`,
    "",
    ko ? "Desktop에서 실행 중인 OMP" : "OMP processes owned by Desktop",
    ...data.processes.map(
      (p) =>
        `PID ${p.pid} · CPU ${p.cpu === undefined ? unknown : `${p.cpu.toFixed(2)}%`} · RAM ${p.memoryBytes === undefined ? unknown : `${(p.memoryBytes / 1048576).toFixed(1)} MiB`}`,
    ),
    ...(data.processes.length ? [] : [ko ? "실행 중인 프로세스 없음" : "No running processes"]),
    "",
    ko ? "최근 오류와 조치 (UTC)" : "Recent errors and actions (UTC)",
    ...data.errors.map(
      (e) => `${new Date(e.at).toISOString()} · ${areas[e.area]} · ${e.code}\n${actions[e.code]}`,
    ),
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
      const { current, state } = runtime.status
      const report = await diagnostics.report(
        app.getVersion(),
        { version: current?.version, protocol: current?.protocol, state },
        runtime.pids,
      )
      const owned = runtime.pids
      report.processes = report.processes.filter((p) => owned.includes(p.pid))
      preview = { reportId: randomUUID(), report: format(report, korean()) }
      return { ...preview, saved: false }
    }
    const snapshot = preview
    if (!snapshot || snapshot.reportId !== input.reportId) throw new DesktopError("stale")
    if (input.action === "copy") await clipboard.writeText(snapshot.report)
    else await saveText(win, "omp-desktop-diagnostics.txt", snapshot.report)
    return { ...snapshot, saved: true }
  })
}
