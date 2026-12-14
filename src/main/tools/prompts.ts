import { types } from "node:util"
import { type Answer, type Question, validAnswer } from "../../shared/question"
import { DesktopError } from "../ipc"
import { parseQuestion } from "./question"

export class Prompts {
  private readonly interactions = new Map<string, Question | null>()
  private reserved: string | undefined
  private closed = false

  reserve(id: string): void {
    if (this.closed) throw new DesktopError("stale")
    this.reserved = undefined
    if (
      typeof id !== "string" ||
      !id.length ||
      id.length > 256 ||
      /[\s\p{C}\p{Default_Ignorable_Code_Point}]/u.test(id)
    )
      throw new DesktopError("invalid")
    const duplicate = this.interactions.has(id)
    // 거절·중복된 요청도 같은 실행 안에서 다른 역할로 재사용할 수 없다.
    this.interactions.set(id, null)
    if (duplicate) throw new DesktopError("stale")
    this.reserved = id
  }

  open(frame: unknown): { id: string; question: Question } {
    const id = this.reserved
    this.reserved = undefined
    if (
      !frame ||
      typeof frame !== "object" ||
      types.isProxy(frame) ||
      Object.getPrototypeOf(frame) !== Object.prototype ||
      Reflect.ownKeys(frame).length !== 4
    )
      throw new DesktopError("unsupported")
    const field = (key: string): unknown => {
      const entry = Object.getOwnPropertyDescriptor(frame, key)
      return entry?.enumerable ? entry.value : undefined
    }
    const html = field("html")
    const requestId = field("id")
    if (
      field("type") !== "extension_ui_request" ||
      field("method") !== "form" ||
      typeof requestId !== "string" ||
      typeof html !== "string"
    )
      throw new DesktopError("unsupported")
    if (id !== requestId) throw new DesktopError("stale")
    const question = parseQuestion(html)
    this.interactions.set(id, question)
    return { id, question: structuredClone(question) }
  }

  answer(
    id: string,
    data: unknown,
  ):
    | { type: "extension_ui_response"; id: string; data: Answer }
    | { type: "extension_ui_response"; id: string; cancelled: true } {
    const question = this.interactions.get(id)
    if (!question) throw new DesktopError("stale")
    if (data === null) {
      this.interactions.set(id, null)
      return { type: "extension_ui_response", id, cancelled: true }
    }
    if (typeof data !== "object" || types.isProxy(data)) throw new DesktopError("invalid")
    for (const item of question.items) {
      if ("name" in item && types.isProxy(Object.getOwnPropertyDescriptor(data, item.name)?.value))
        throw new DesktopError("invalid")
    }
    if (!validAnswer(question, data)) throw new DesktopError("invalid")
    const snapshot = structuredClone(data)
    this.interactions.set(id, null)
    return { type: "extension_ui_response", id, data: snapshot }
  }

  cancel(targetId: string): void {
    if (this.closed) return
    if (this.reserved === targetId) this.reserved = undefined
    this.interactions.set(targetId, null)
  }

  close(): void {
    this.closed = true
    this.reserved = undefined
    this.interactions.clear()
  }
}
