import type { Settings } from "./settings"

export type ConsentField = {
  label: string
  value: string
  code?: boolean | "terminal-input"
  multiline?: true
}
export type Consent = {
  title: string
  fields: ConsentField[]
  notice?: string
  action: string
  destructive?: boolean
  draftReview?: { text?: string }
  draftDiscard?: true
}
export type ConsentPrompt = Consent & {
  id: string
  ko: boolean
  theme: Settings["theme"]
  login?: boolean
}
export function validToken(value: string): boolean {
  return typeof value === "string" && /^github_pat_[A-Za-z0-9_]{20,240}$/.test(value)
}
export const consentDelay = 750
