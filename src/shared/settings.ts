import { z } from "zod"

const shortcut = z.string().regex(/^Ctrl\+(?:Shift\+)?(?:Alt\+)?[A-Z0-9,`]$/)
export const shortcutsSchema = z
  .strictObject({
    palette: shortcut,
    settings: shortcut,
    sidebar: shortcut,
    tools: shortcut,
    terminal: shortcut,
  })
  .refine((bindings) => {
    const values = Object.values(bindings)
    return new Set(values).size === values.length
  })
export type Action = keyof z.infer<typeof shortcutsSchema>

export const layoutSchema = z.strictObject({
  left: z.boolean(),
  right: z.boolean(),
  terminal: z.boolean(),
  leftWidth: z.int().min(200).max(640),
  rightWidth: z.int().min(300).max(960),
  terminalHeight: z.int().min(120).max(960),
  tab: z.enum(["changes", "files", "agents", "todo"]),
  bounds: z
    .strictObject({
      x: z.int(),
      y: z.int(),
      width: z.int().positive(),
      height: z.int().positive(),
    })
    .optional(),
})
export type Layout = z.infer<typeof layoutSchema>

export const settingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  locale: z.enum(["auto", "ko", "en"]),
  theme: z.enum(["system", "light", "dark"]),
  layout: layoutSchema,
  shortcuts: shortcutsSchema,
  notifications: z.strictObject({ desktop: z.boolean(), sound: z.boolean() }),
  updateChannel: z.enum(["stable", "beta"]),
})
export type Settings = z.infer<typeof settingsSchema>
export const defaults: Settings = {
  schemaVersion: 1,
  locale: "auto",
  theme: "system",
  layout: {
    left: true,
    right: false,
    terminal: false,
    leftWidth: 272,
    rightWidth: 446,
    terminalHeight: 240,
    tab: "changes",
  },
  shortcuts: {
    palette: "Ctrl+K",
    settings: "Ctrl+,",
    sidebar: "Ctrl+B",
    tools: "Ctrl+Shift+B",
    terminal: "Ctrl+`",
  },
  notifications: { desktop: true, sound: false },
  updateChannel: "stable",
}
