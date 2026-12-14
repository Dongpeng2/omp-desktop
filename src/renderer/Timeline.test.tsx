// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { Timeline } from "./Timeline"

// jsdom has no layout. Supply a 400px viewport and 100px rows, leaving scrolling to TanStack.
beforeEach(() => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100)
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    const content = this.firstElementChild as HTMLElement | null
    return Math.max(this.clientHeight, Number.parseFloat(content?.style.height ?? "") || 0)
  })
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")
  HTMLElement.prototype.scrollTo = function (options?: ScrollToOptions | number) {
    if (typeof options !== "object") return
    this.scrollTop = Math.max(0, Math.min(options.top ?? 0, this.scrollHeight - this.clientHeight))
  }
  return () => {
    if (original) Object.defineProperty(HTMLElement.prototype, "scrollTo", original)
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test("R03-AC8 복원된 한글과 비텍스트 메시지의 순서·중단 표시를 지키고 다른 이력을 섞지 않는다", () => {
  const { rerender } = render(
    <Timeline
      ko
      sessionId="A"
      messages={[
        { role: "user", text: "첫 질문\n**원문**" },
        { role: "tool", text: "" },
        { role: "assistant", text: "일부만 받음", stopped: true },
      ]}
    />,
  )
  const rows = screen.getAllByRole("article")
  expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(["나", "도구", "OMP"])
  expect(rows[0]?.textContent).toContain("첫 질문\n**원문**")
  expect(rows[1]?.textContent).toContain("도구")
  expect(rows[1]?.textContent).toContain("결과 내용을 표시하지 않습니다")
  const stopped = within(screen.getByRole("article", { name: "OMP" }))
  expect(stopped.getByText("중단됨")).toBeTruthy()
  expect(stopped.getByText("일부만 받음")).toBeTruthy()
  rerender(
    <Timeline
      ko={false}
      sessionId="B"
      messages={[{ role: "assistant", text: "", stopped: true }]}
    />,
  )
  expect(screen.getAllByRole("article")).toHaveLength(1)
  expect(screen.getByText("Stopped")).toBeTruthy()
  expect(screen.queryByText("일부만 받음")).toBeNull()
})

test("R03-AC8 도구 이력에서만 빈 결과가 표시되지 않는 이유를 알리고 원문은 유지한다", () => {
  render(
    <Timeline
      ko={false}
      sessionId="A"
      messages={[
        { role: "user", text: "" },
        { role: "tool", text: "" },
        { role: "tool", text: "원문 그대로" },
      ]}
    />,
  )
  const [empty, result] = screen.getAllByRole("article", { name: "Tool" })
  expect(empty?.textContent).toContain("Output is not shown in saved history")
  expect(result?.textContent).toContain("원문 그대로")
  expect(screen.getAllByText(/Output is not shown/)).toHaveLength(1)
})

test("R04-AC5 GFM 본문과 코드만 표시하고 원문 HTML·이미지 로드·링크 이동을 차단한다", () => {
  const { container } = render(
    <Timeline
      ko
      sessionId="A"
      messages={[
        {
          role: "assistant",
          text: [
            "**한글** `인라인` ~~제거~~",
            "",
            "|언어|내용|",
            "|---|---|",
            "|국어|안녕|",
            "",
            "<script>run()</script>",
            "<img src=x onerror=run()>",
            "",
            "[출처](https://example.invalid) [열기](javascript:alert) https://example.invalid ![설명](https://example.invalid/image)",
            "",
            "```unknown",
            "<svg onload=run()>",
            "```",
          ].join("\n"),
        },
      ]}
    />,
  )
  expect(screen.getByRole("cell", { name: "안녕" })).toBeTruthy()
  expect(container.querySelector("strong")?.textContent).toBe("한글")
  expect(container.querySelector("del")?.textContent).toBe("제거")
  expect(Array.from(container.querySelectorAll("code"), (el) => el.textContent)).toEqual([
    "인라인",
    "<svg onload=run()>\n",
  ])
  const body = screen.getByRole("article").textContent
  expect(body).toContain("출처")
  expect(body).toContain("설명")
  expect(body).not.toContain("onerror")
  expect(container.querySelector("a, img, script, [src], [href], [onload], [onerror]")).toBeNull()
})

test("R04-AC5 지원하는 코드 블록만 지연 강조하고 변경된 원문과 빈 줄을 보존한다", async () => {
  const code = 'const 메시지 = "<img src=x>"\n\nconsole.log(메시지)\n'
  const reply = (lang: string, body: string) => (
    <Timeline
      ko
      sessionId="A"
      messages={[
        {
          role: "assistant",
          text: `\`\`\`${lang}\n${body}\`\`\`\n\n\`\`\`constructor\n임의 언어\n\`\`\``,
        },
      ]}
    />
  )
  const { container, rerender } = render(reply("ts", code))
  const blocks = () => Array.from(container.querySelectorAll("pre code"))
  expect(blocks().map((block) => block.textContent)).toEqual([code, "임의 언어\n"])
  await waitFor(() => expect(blocks()[0]?.querySelector("span[style*='color']")).toBeTruthy(), {
    timeout: 3000,
  })
  expect(blocks().map((block) => block.textContent)).toEqual([code, "임의 언어\n"])
  expect(container.querySelector("img")).toBeNull()
  expect(blocks()[1]?.children.length).toBe(0)
  rerender(reply("unknown", "다른 코드\n"))
  expect(blocks()[0]?.textContent).toBe("다른 코드\n")
})

test("R04-AC5 스트리밍을 하나의 진행 중 발화로 갱신하고 복원된 중단 이력만 남긴다", () => {
  const messages = [{ role: "user" as const, text: "질문" }]
  const { rerender } = render(<Timeline ko sessionId="A" messages={messages} stream="" />)
  expect(screen.getByText("응답 중")).toBeTruthy()
  rerender(<Timeline ko sessionId="A" messages={messages} stream="한글 **문" />)
  expect(screen.getByRole("article", { name: "OMP" }).textContent).toContain("한글 **문")
  rerender(<Timeline ko={false} sessionId="A" messages={messages} stream="한글 **문장**" />)
  expect(screen.getAllByRole("article")).toHaveLength(2)
  const reply = screen.getByRole("article", { name: "OMP" })
  expect(reply.getAttribute("aria-busy")).toBe("true")
  expect(within(reply).getByText("Streaming")).toBeTruthy()
  expect(reply.textContent).toContain("한글 문장")
  expect(reply.querySelector("strong")?.textContent).toBe("문장")
  rerender(
    <Timeline
      ko
      sessionId="A"
      messages={[...messages, { role: "assistant", text: "한글", stopped: true }]}
    />,
  )
  const stopped = screen.getByRole("article", { name: "OMP" })
  expect(stopped.textContent).toContain("중단됨")
  expect(stopped.textContent).not.toContain("문장")
  expect(stopped.getAttribute("aria-busy")).not.toBe("true")
})

test("R16-AC4 1만 건에서 처음·중간·최신으로 이동해도 인접 메시지가 한 번씩 순서대로 보인다", () => {
  const messages = Array.from({ length: 10000 }, (_, i) => ({
    role: "user" as const,
    text: `질문 ${i}`,
  }))
  const { container } = render(<Timeline ko sessionId="A" messages={messages} />)
  expect(container.querySelectorAll("article").length).toBeLessThan(40)
  const viewport = screen.getByRole("region", { name: "대화 이력" })
  fireEvent.scroll(viewport)
  expect(screen.getByText("질문 9999")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "처음으로 이동" }))
  fireEvent.scroll(viewport)
  expect(screen.getByText("질문 0")).toBeTruthy()
  expect(screen.queryByText("질문 9999")).toBeNull()
  fireEvent.scroll(viewport, { target: { scrollTop: viewport.scrollHeight / 2 } })
  const middle = screen.getAllByText(/^질문 \d+$/).map((row) => Number(row.textContent?.slice(3)))
  expect(middle.length).toBeGreaterThanOrEqual(4)
  expect(middle[0]).toBeGreaterThan(4900)
  expect(middle[0]).toBeLessThan(5100)
  expect(middle).toEqual(Array.from(middle, (_, i) => (middle[0] ?? 0) + i))
  fireEvent.click(screen.getByRole("button", { name: "최신으로 이동" }))
  fireEvent.scroll(viewport)
  expect(screen.getByText("질문 9999")).toBeTruthy()
  expect(screen.queryByText("질문 0")).toBeNull()
})

test("R16-AC4 위로 스크롤하면 이전 페이지나 새 응답이 와도 읽던 줄을 유지하고 최신에서는 따라간다", () => {
  const messages = Array.from({ length: 60 }, (_, i) => ({
    role: "user" as const,
    text: `내용 ${i}`,
  }))
  const recent = messages.slice(20)
  const { rerender } = render(<Timeline ko={false} sessionId="A" messages={recent} />)
  const viewport = screen.getByRole("region", { name: "Conversation history" })
  fireEvent.scroll(viewport)
  fireEvent.scroll(viewport, { target: { scrollTop: 1208 } })
  const before = screen.getAllByText(/^내용 /).map((row) => row.textContent)
  expect(before).toContain("내용 32")
  rerender(<Timeline ko={false} sessionId="A" messages={messages} />)
  fireEvent.scroll(viewport)
  expect(screen.getAllByText(/^내용 /).map((row) => row.textContent)).toEqual(before)
  expect(viewport.scrollTop).toBe(3208)
  rerender(<Timeline ko={false} sessionId="A" messages={messages} stream="새 응답" />)
  fireEvent.scroll(viewport)
  expect(viewport.scrollTop).toBe(3208)
  expect(screen.queryByText("새 응답")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }))
  fireEvent.scroll(viewport)
  expect(screen.getByText("새 응답")).toBeTruthy()
  const updated = [
    ...messages,
    { role: "assistant" as const, text: "받은 응답" },
    { role: "user" as const, text: "다음 질문" },
  ]
  rerender(<Timeline ko={false} sessionId="A" messages={updated} stream="답변 시작" />)
  fireEvent.scroll(viewport)
  expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight)
  expect(screen.getByText("답변 시작")).toBeTruthy()
})
