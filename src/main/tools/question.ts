import { type Token, Tokenizer } from "parse5"
import { type Question, type QuestionField, question } from "../../shared/question"
import { DesktopError } from "../ipc"

function unsupported(): never {
  throw new DesktopError("unsupported")
}

interface Element {
  tag: string
  attrs: Record<string, string | undefined>
  children: (Element | string)[]
}

// DOM 복구로 누락되거나 다른 부모로 이동한 필드가 없도록 원래 토큰의 짝만 허용한다.
function tokenize(html: string) {
  if (html.length > 65536) unsupported()
  const root: Element = { tag: "", attrs: {}, children: [] }
  const stack = [root]
  const ids = new Set<string>()
  let count = 0
  function text({ chars }: Token.CharacterToken) {
    stack.at(-1)?.children.push(chars)
  }
  new Tokenizer(
    {},
    {
      onStartTag({ tagName: tag, attrs, selfClosing }) {
        const empty = tag === "input" || tag === "br"
        if (++count > 512 || stack.length > 12 || (selfClosing && !empty)) unsupported()
        const node: Element = {
          tag,
          attrs: Object.fromEntries(attrs.map(({ name, value }) => [name, value])),
          children: [],
        }
        const { id } = node.attrs
        if (id !== undefined) {
          if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(id) || ids.has(id)) unsupported()
          ids.add(id)
        }
        stack.at(-1)?.children.push(node)
        if (!empty) stack.push(node)
      },
      onEndTag({ tagName, attrs, selfClosing }) {
        const node = stack.pop()
        if (!node || node.tag !== tagName || attrs.length || selfClosing) unsupported()
        if (/^(b|i|strong|em|span|code|mark)$/.test(tagName)) {
          const parent = stack.at(-1) ?? unsupported()
          attributes(node)
          if (
            ["textarea", "option", "select", ""].includes(parent.tag) ||
            node.children.some((child) => typeof child !== "string")
          )
            unsupported()
          parent.children[parent.children.length - 1] = node.children.join("")
        }
      },
      onCharacter: text,
      onWhitespaceCharacter: text,
      onNullCharacter: unsupported,
      onComment: unsupported,
      onDoctype: unsupported,
      onParseError: unsupported,
      onEof() {
        if (stack.length !== 1) unsupported()
      },
    },
  ).write(html, true)
  return root
}

function attributes(node: Element, ...allowed: string[]) {
  for (const [name, value] of Object.entries(node.attrs)) {
    if (!allowed.includes(name)) unsupported()
    if (
      ["required", "checked", "selected", "multiple"].includes(name) &&
      value &&
      value.toLowerCase() !== name
    )
      unsupported()
  }
  return node.attrs
}

function elements(node: Element) {
  const result: Element[] = []
  let text = ""
  function flush() {
    if (/[^\t\n ]/.test(text)) {
      if (node.tag !== "form" && node.tag !== "fieldset") unsupported()
      result.push({ tag: "p", attrs: {}, children: [text] })
    }
    text = ""
  }
  for (const child of node.children) {
    if (typeof child === "string") text += child
    else {
      flush()
      result.push(child)
    }
  }
  flush()
  return result
}

function caption(node: Element) {
  const text = node.children.filter((child) => typeof child === "string").join("")
  if (/\p{Default_Ignorable_Code_Point}/u.test(text)) unsupported()
  return text.replace(/[\t\n ]+/g, " ").trim()
}

function numeric(value: string | undefined) {
  if (value === undefined) return
  if (!/^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) unsupported()
  return Number(value)
}

function field(node: Element, label?: string): QuestionField {
  const name = node.attrs.name ?? unsupported()
  const base = { name, label: label ?? name, required: node.attrs.required !== undefined }
  const common = ["name", "id", "required"]
  const { placeholder, min, max, minlength, maxlength } = node.attrs
  if (node.tag === "input" || node.tag === "textarea") {
    const kind = node.tag === "textarea" ? "textarea" : (node.attrs.type?.toLowerCase() ?? "text")
    if (kind === "radio" || kind === "checkbox") {
      const { checked, value } = attributes(node, ...common, "type", "value", "checked")
      return {
        ...base,
        kind,
        label: name,
        multiple: kind === "checkbox",
        options: [
          { label: label ?? value ?? name, value: value ?? "on", selected: checked !== undefined },
        ],
      }
    }
    common.push("placeholder")
    if (node.tag === "input") common.push("type", "value")
    if (kind === "number" || kind === "date") {
      if (kind === "number") common.push("step")
      const { value, step } = attributes(node, ...common, "min", "max")
      if (kind === "date") return { ...base, kind, placeholder, value: value ?? "", min, max }
      return {
        ...base,
        kind,
        placeholder,
        value: numeric(value),
        min: numeric(min),
        max: numeric(max),
        step: step === "any" ? step : numeric(step),
      }
    }
    common.push("minlength", "maxlength")
    const text = {
      ...base,
      placeholder,
      minLength: numeric(minlength),
      maxLength: numeric(maxlength),
    }
    if (node.tag === "textarea") {
      const { rows } = attributes(node, ...common, "rows")
      if (node.children.some((child) => typeof child !== "string")) unsupported()
      return {
        ...text,
        kind: "textarea",
        value: node.children.join("").replace(/^\n/, ""),
        rows: numeric(rows),
      }
    }
    if (kind !== "text" && kind !== "email" && kind !== "url") unsupported()
    return { ...text, kind, value: attributes(node, ...common).value ?? "" }
  }
  if (node.tag !== "select") unsupported()
  const multiple = attributes(node, ...common, "multiple").multiple !== undefined
  const options = elements(node).map((option) => {
    if (option.tag !== "option" || option.children.some((child) => typeof child !== "string"))
      unsupported()
    const { value, selected } = attributes(option, "value", "selected")
    const label = caption(option)
    return { label, value: value ?? label, selected: selected !== undefined }
  })
  if (!multiple && options[0] && !options.some((option) => option.selected))
    options[0].selected = true
  return { ...base, kind: "select", multiple, options }
}

function section(parent: Element, items: Question["items"]) {
  let previous: QuestionField | undefined
  const nodes = elements(parent)
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index] ?? unsupported()
    if (node.tag === "br") {
      attributes(node)
      continue
    }
    if (node.tag === "fieldset") {
      if (parent.tag !== "form") unsupported()
      attributes(node)
      section(node, items)
      previous = undefined
      continue
    }
    if (node.tag === "legend" || /^(p|h[1-6])$/.test(node.tag)) {
      if (node.tag === "legend" && (parent.tag !== "fieldset" || index !== 0)) unsupported()
      attributes(node)
      if (node.children.some((child) => typeof child !== "string")) unsupported()
      items.push({ kind: "description", text: caption(node) })
      previous = undefined
      continue
    }
    let control = node
    let label: string | undefined
    if (node.tag === "label") {
      const target = attributes(node, "for").for
      const [wrapped, extra] = node.children.filter((child) => typeof child !== "string")
      if (extra || (!wrapped && !target)) unsupported()
      control = wrapped ?? nodes[++index] ?? unsupported()
      if (target !== undefined && control.attrs.id !== target) unsupported()
      label = caption(node)
    } else {
      const after = nodes[index + 1]
      if (node.attrs.id && after?.tag === "label" && after.attrs.for === node.attrs.id) {
        attributes(after, "for")
        if (after.children.some((child) => typeof child !== "string")) unsupported()
        label = caption(after)
        index++
      }
    }
    const next = field(control, label)
    if (
      (next.kind === "radio" || next.kind === "checkbox") &&
      previous?.kind === next.kind &&
      previous.name === next.name
    ) {
      previous.options.push(...next.options)
      previous.required ||= next.required
    } else {
      items.push(next)
      previous = next
    }
  }
}

export function parseQuestion(html: string): Question {
  const [form, extra] = elements(tokenize(html))
  if (form?.tag !== "form" || extra) unsupported()
  attributes(form)
  const items: Question["items"] = []
  section(form, items)
  return question.safeParse({ items }).data ?? unsupported()
}
