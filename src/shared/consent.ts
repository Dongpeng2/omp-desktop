import type { Settings } from "./settings"

export type ConsentField = { label: string; value: string; code?: boolean }
export type Consent = {
  title: string
  fields: ConsentField[]
  notice?: string
  action: string
  destructive?: boolean
}
export type ConsentPrompt = Consent & { id: string; ko: boolean; theme: Settings["theme"] }
export const consentDelay = 750
