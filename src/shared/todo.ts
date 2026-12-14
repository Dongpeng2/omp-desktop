import { z } from "zod"
import { consentText } from "./consent-text"

const credential =
  /(?:api[_ -]?key|token|password|secret|authorization|비밀번호|토큰)["']?\s*[:=]|\b(?:bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}|AKIA[A-Z0-9]{16})|-----BEGIN [\w ]*PRIVATE KEY-----/i

function text(limit: number) {
  return z
    .string()
    .max(limit, { abort: true })
    .refine((value) => /\S/.test(value) && consentText(value) === value && !credential.test(value))
}

// 큰 RPC 프레임에서 원소별 오류를 만들기 전에 길이부터 거른다.
function list<T extends z.ZodType>(item: T, limit: number) {
  return z
    .custom<z.input<T>[]>((value) => Array.isArray(value) && value.length <= limit)
    .pipe(z.array(item).max(limit))
}

// 19.6.x의 TodoTracker가 details·notes를 버리므로 해당 필드가 있으면 교체하지 않는다.
const task = z.strictObject({
  content: text(1024),
  status: z.enum(["pending", "in_progress", "completed", "abandoned"]),
})
export const todoPhases = list(z.strictObject({ name: text(256), tasks: list(task, 64) }), 32)
export type TodoPhases = z.infer<typeof todoPhases>

export function todoProgress(phases: TodoPhases) {
  let completed = 0
  let total = 0
  let abandoned = 0
  for (const { tasks } of phases) {
    for (const { status } of tasks) {
      if (status === "abandoned") abandoned++
      else total++
      if (status === "completed") completed++
    }
  }
  return total || abandoned ? { completed, total, abandoned } : undefined
}
