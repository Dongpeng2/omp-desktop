import { hash } from "node:crypto"
import type { Consent, ConsentField } from "../../shared/consent"
import type { TodoPhases } from "../../shared/todo"
import type { ToolRequest } from "../../shared/tools"

type FileRequest = Extract<ToolRequest, { kind: "read" | "write" }>
export function fileReview(
  ko: boolean,
  fields: ConsentField[],
  request: FileRequest,
  remember: boolean,
): Consent {
  fields.push({ label: ko ? "파일" : "File", value: request.path, code: true })
  if (request.kind === "read")
    return {
      title: ko ? "이 파일을 모델에 보낼까요?" : "Send this file to the model?",
      fields: [...fields, { label: "SHA-256", value: request.hash, code: true }],
      notice: remember
        ? ko
          ? "이 연결에서 같은 파일과 내용만 기억합니다. 언제든지 대화에서 철회할 수 있습니다."
          : "Remember this exact file and content in this connection only. Revoke it from the chat."
        : ko
          ? "이번에만 파일 전체를 보냅니다."
          : "Send the entire file once.",
      action: remember
        ? ko
          ? "허용하고 기억"
          : "Allow and remember"
        : ko
          ? "한 번 허용"
          : "Allow once",
    }
  const { before, after } = request
  const text = (body: string | null) =>
    body === null
      ? ko
        ? "파일 없음"
        : "No file"
      : body === ""
        ? ko
          ? "빈 파일"
          : "Empty file"
        : body
  const proof = (label: string, body: string | null) => {
    fields.push({ label, value: text(body), code: true, multiline: true })
    if (body !== null)
      fields.push({ label: `${label} · SHA-256`, value: hash("sha256", body), code: true })
  }
  proof(ko ? "변경 전" : "Before", before)
  proof(ko ? "변경 후" : "After", after)
  return {
    title: ko ? "이 파일 변경을 적용할까요?" : "Apply this file change?",
    fields,
    notice: ko
      ? "이 작업은 디스크에 바로 반영됩니다. 승인 이후 대상이 바뀌면 변경하지 않습니다."
      : "This updates the file on disk. If the target changes, the update will stop.",
    action:
      before === null
        ? ko
          ? "파일 만들기"
          : "Create file"
        : after === null
          ? ko
            ? "파일 삭제"
            : "Delete file"
          : ko
            ? "덮어쓰기"
            : "Replace file",
    destructive: before !== null,
  }
}

export function planReview(
  ko: boolean,
  fields: ConsentField[],
  text: string,
  previous: TodoPhases,
): Consent {
  if (previous.length)
    fields.push({
      label: ko ? "교체할 기존 할 일" : "Tasks to replace",
      multiline: true,
      value: previous
        .map((p) => [p.name, ...p.tasks.map((t) => t.content)].join("\n"))
        .join("\n\n"),
    })
  fields.push({
    label: ko ? "보낼 요청" : "Request to send",
    value: text,
    code: true,
    multiline: true,
  })
  return {
    title: ko ? "이 계획으로 구현을 시작할까요?" : "Start implementing this plan?",
    fields,
    notice: ko
      ? "이 단계로 할 일을 교체하고 구현 도구를 켭니다. 작업 폴더와 Git 인덱스를 암호화 없이 이 기기에 보관합니다. 파일 변경에는 기존 프로젝트 권한이 적용됩니다."
      : "Replace tasks with these steps and enable implementation tools. Workspace files and the Git index will be kept unencrypted on this device. Project permissions still apply.",
    action: ko ? "구현 시작" : "Start implementation",
  }
}
