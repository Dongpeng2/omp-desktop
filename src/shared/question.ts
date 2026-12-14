import { z } from "zod"

// HTML 엔티티를 푼 뒤의 표시 문자열과 전송할 값 모두 검사한다.
function safeText(value: string) {
  if (/[<\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value)) return false
  if (/[\p{Cc}&&[^\n\t]]/v.test(value)) return false
  const normalized = value.normalize("NFKC").toLowerCase()
  if (
    /\b(?:javascript|vbscript|data|file|blob|chrome|shell|mailto)\s*:|https?:\/\/[^\s/]*@/.test(
      normalized,
    )
  )
    return false
  if (/(?:sk[-_]|gh[pousr]_|github_pat_|bearer\s+)[a-z0-9_-]{12,}/.test(normalized)) return false
  const compact = normalized.replace(/[\s._-]/g, "")
  return !/password|passwd|passphrase|passcode|credential|secret|apikey|privatekey|token|authorization|recoverycode|seedphrase|비밀번호|비번|암호|인증번호|인증코드|자격증명|개인키|비밀키|api키|토큰/.test(
    compact,
  )
}

function canonical(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
}

const label = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !!s.trim() && s === s.trim() && safeText(s))
const reserved = new Set(
  [...Object.getOwnPropertyNames(Object.prototype), "prototype", "toJSON"].map(canonical),
)
const base = {
  name: z
    .string()
    .max(80)
    .regex(/^[a-zA-Z가-힣_][a-zA-Z가-힣0-9_-]*$/)
    .refine((name) => !name.startsWith("__") && !reserved.has(canonical(name)) && safeText(name)),
  label,
  required: z.boolean(),
}
const input = { ...base, placeholder: label.optional() }
const length = z.int().min(0).max(4096).optional()
export const textField = z.strictObject({
  ...input,
  kind: z.enum(["text", "textarea", "email", "url"]),
  value: z.string().max(4096).refine(safeText),
  minLength: length,
  maxLength: length,
  rows: z.int().min(1).max(32).optional(),
})
const date = z.iso.date().refine((value) => !value.startsWith("0000"))
export const dateField = z.strictObject({
  ...input,
  kind: z.literal("date"),
  value: z.union([date, z.literal("")]),
  min: date.optional(),
  max: date.optional(),
})
export const numberField = z.strictObject({
  ...input,
  kind: z.literal("number"),
  value: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.union([z.number().positive(), z.literal("any")]).optional(),
})
export const choiceField = z
  .strictObject({
    ...base,
    kind: z.enum(["select", "checkbox", "radio"]),
    multiple: z.boolean(),
    options: z
      .array(z.strictObject({ label, value: label, selected: z.boolean() }))
      .min(1)
      .max(64),
  })
  .refine(({ kind, multiple, options }) => {
    if (kind !== "select" && multiple !== (kind === "checkbox")) return false
    const labels = new Set<string>()
    const values = new Set<string>()
    let selected = 0
    for (const option of options) {
      labels.add(canonical(option.label))
      values.add(canonical(option.value))
      if (option.selected) selected++
    }
    if (!multiple && (selected > 1 || (kind === "select" && !selected))) return false
    return labels.size === options.length && values.size === options.length
  })
export const questionField = z.discriminatedUnion("kind", [
  textField,
  dateField,
  numberField,
  choiceField,
])
export type QuestionField = z.infer<typeof questionField>
const description = z.strictObject({
  kind: z.literal("description"),
  text: z.string().min(1).max(4096).refine(safeText),
})
export const question = z
  .strictObject({
    items: z.array(z.discriminatedUnion("kind", [description, questionField])).max(96),
  })
  .refine(({ items }) => {
    const names = new Set<string>()
    const labels = new Set<string>()
    for (const item of items) {
      if (item.kind === "description") continue
      const name = canonical(item.name)
      const label = canonical(item.label)
      if (names.has(name) || labels.has(label)) return false
      names.add(name)
      labels.add(label)
      if ("options" in item) continue
      if (item.kind === "number" || item.kind === "date") {
        if (item.min !== undefined && item.max !== undefined && item.min > item.max) return false
      } else {
        if (item.kind !== "textarea" && item.rows !== undefined) return false
        if (
          (item.minLength ?? 0) > (item.maxLength ?? 4096) ||
          (item.required && item.maxLength === 0)
        )
          return false
      }
      if (item.value !== undefined && item.value !== "" && !validInput(item, item.value))
        return false
    }
    return names.size > 0 && names.size <= 32
  })
export type Question = z.infer<typeof question>
export type Answer = Record<string, string | string[] | number>

// JSON으로 제출할 십진수의 자릿수를 맞춰, 1.1 - 1처럼 이진 뺄셈이 어긋나는 경우도 검사한다.
function decimal(value: number) {
  const [mantissa = "", exponent] = value.toExponential().split("e")
  const [whole, fraction = ""] = mantissa.split(".")
  return { digits: BigInt(whole + fraction), power: Number(exponent) - fraction.length }
}

function validInput(field: Exclude<QuestionField, { options: unknown }>, value: unknown) {
  if (field.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return false
    if (field.min !== undefined && value < field.min) return false
    if (field.max !== undefined && value > field.max) return false
    if (field.step === undefined || field.step === "any") return true
    if (field.step <= 0) return false
    const amount = decimal(value)
    const start = decimal(field.min ?? field.value ?? 0)
    const step = decimal(field.step)
    const power = Math.min(amount.power, start.power, step.power)
    const scale = (n: typeof amount) => n.digits * 10n ** BigInt(n.power - power)
    return (scale(amount) - scale(start)) % scale(step) === 0n
  }
  if (typeof value !== "string" || value.length > 4096 || !safeText(value)) return false
  if (value === "") return !field.required
  if (!value.trim() || (field.kind !== "textarea" && /[\r\n]/.test(value))) return false
  if (field.kind === "date")
    return (
      date.safeParse(value).success &&
      (!field.min || value >= field.min) &&
      (!field.max || value <= field.max)
    )
  if (value.length < (field.minLength ?? 0) || value.length > (field.maxLength ?? 4096))
    return false
  if (field.kind === "email") return z.regexes.html5Email.test(value)
  if (field.kind === "url") {
    if (!/^https?:\/\/[^\s\\/]/i.test(value) || /[\s\\]/.test(value)) return false
    const url = URL.parse(value)
    return !!url && !url.username && !url.password
  }
  return true
}

export function validAnswer(form: Question, data: unknown): data is Answer {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const prototype = Object.getPrototypeOf(data)
  if (prototype !== Object.prototype && prototype !== null) return false
  let remaining = Reflect.ownKeys(data).length
  let size = 0
  for (const field of form.items) {
    if (field.kind === "description") continue
    const entry = Object.getOwnPropertyDescriptor(data, field.name)
    if (!entry) {
      if (field.required) return false
      continue
    }
    if (!entry.enumerable) return false
    remaining--
    const value: unknown = entry.value
    if (typeof value === "string") size += value.length
    if (!("options" in field)) {
      if (!validInput(field, value)) return false
      continue
    }
    if (field.multiple && field.options.length > 1) {
      if (
        !Array.isArray(value) ||
        (field.required && !value.length) ||
        value.length > field.options.length ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        return false
      const allowed = new Set(field.options.map((option) => option.value))
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i)
        if (
          !item?.enumerable ||
          typeof item.value !== "string" ||
          item.value.length > 512 ||
          !allowed.delete(item.value)
        )
          return false
        size += item.value.length
      }
    } else if (typeof value !== "string" || !field.options.some((option) => option.value === value))
      return false
  }
  return remaining === 0 && size <= 16384
}
