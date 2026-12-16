// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import { Catalog } from "./Catalog"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function setup(ko = true) {
  const catalog = vi.fn()
  vi.stubGlobal("desktop", { runtime: { catalog } })
  render(<Catalog ko={ko} />)
  return { user: userEvent.setup(), catalog }
}

const button = (name: string) => screen.getByRole("button", { name })

test("R11-AC5 기록 기준 예상은 프로젝트를 우선하고 미확인 출처나 양쪽 미지정은 추측하지 않는다", async () => {
  const a = { provider: "local", id: "alpha" }
  const b = { provider: "local", id: "beta", thinking: "low" }
  const recordedRoles = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      global: { default: a, smol: "unset", slow: "unknown", plan: a, advisor: b },
      project: { default: "unset", smol: "unset", slow: b, plan: b, advisor: "unknown" },
    },
  })
  vi.stubGlobal("desktop", { runtime: { recordedRoles } })
  render(
    <Catalog
      ko
      session={{
        projectId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        generation: crypto.randomUUID(),
      }}
    />,
  )
  await userEvent.click(button("역할 설정 확인"))
  const expected = await screen.findAllByRole("cell", { description: "기록 기준 예상" })
  expect(expected.map((cell) => cell.textContent)).toEqual(["local/alpha", "local/beta:low"])
  expect(expected[1]?.closest("tr")?.textContent).toContain("Plan")
  const overridden = screen.getByRole("cell", { name: "local/alpha 프로젝트 값 우선" })
  expect(overridden.closest("tr")?.textContent).toContain("Plan")
  expect(screen.getByText(/연결 정책: 계획 모드 자동 시작 안 함/).textContent).toContain(
    "Advisor 꺼짐",
  )
})

test("R11-AC5 기록된 설정은 현재 연결에서만 명시적으로 조회하고 세대가 바뀌면 이전 값을 지운다", async () => {
  const key = {
    projectId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
  }
  const smol = { provider: "local", id: "trusted", thinking: "low" }
  const empty = {
    default: "unset",
    smol: "unset",
    slow: "unset",
    plan: "unset",
    advisor: "unknown",
  }
  const recordedRoles = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      data: {
        global: { ...empty, smol, slow: smol, plan: "unavailable" },
        project: { ...empty, slow: "unavailable" },
      },
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "conflict", messageKey: "private-sentinel" },
    })
  const catalog = vi.fn()
  vi.stubGlobal("desktop", { runtime: { recordedRoles, catalog } })
  const view = render(<Catalog ko session={key} />)
  const user = userEvent.setup()
  expect(recordedRoles).not.toHaveBeenCalled()
  await user.click(button("역할 설정 확인"))
  expect(recordedRoles).toHaveBeenCalledWith(key)
  expect(catalog).not.toHaveBeenCalled()
  const table = await screen.findByRole("table", { name: "기록된 설정" })
  expect(table.textContent).toContain("local/trusted:low")
  expect(table.textContent).toContain("확인 필요")
  expect(screen.getAllByRole("cell", { name: "사용 불가" })).toHaveLength(2)
  expect(screen.getAllByRole("cell", { description: "기록 기준 예상" })).toHaveLength(1)
  expect(screen.queryByText("프로젝트 값 우선")).toBeNull()
  expect(table.textContent).not.toMatch(/병합|활성 모델/)
  const next = { ...key, generation: crypto.randomUUID() }
  view.rerender(<Catalog ko session={next} />)
  expect(screen.queryByText("local/trusted:low")).toBeNull()
  expect(screen.queryByRole("table")).toBeNull()
  await user.click(button("역할 설정 확인"))
  expect(recordedRoles).toHaveBeenLastCalledWith(next)
  expect((await screen.findByRole("alert")).textContent).toContain("다시 연결")
  expect(document.body.textContent).not.toContain("private-sentinel")
  view.rerender(<Catalog ko />)
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByRole("button", { name: "역할 설정 확인" })).toBeNull()
})

test("R11-AC5 사용 불가인 역할에만 다시 지정할 위치와 재연결을 안내하고 목록 조회와 구별한다", async () => {
  const key = {
    projectId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
  }
  const layer = {
    default: "unset",
    smol: "unset",
    slow: "unknown",
    plan: "unset",
    advisor: "unset",
  }
  const response = {
    ok: true,
    data: { global: { ...layer, smol: "unavailable" }, project: { ...layer, plan: "unavailable" } },
  }
  const late = Promise.withResolvers<typeof response>()
  const recordedRoles = vi
    .fn()
    .mockResolvedValueOnce(response)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ ok: true, data: { global: layer, project: layer } })
  const catalog = vi.fn().mockResolvedValue({ ok: true, data: { models: [], providers: [] } })
  vi.stubGlobal("desktop", { runtime: { recordedRoles, catalog } })
  const user = userEvent.setup()
  const view = render(<Catalog ko session={key} />)
  await user.click(button("역할 설정 확인"))
  const table = screen.getByRole("table", { description: /같은 범위.*다시 연결/ })
  expect(within(table).getAllByRole("cell", { name: "사용 불가" })).toHaveLength(2)
  expect(screen.getByText(/대화 모델을 바꿔도/)).toBeTruthy()
  expect(catalog).not.toHaveBeenCalled()
  await user.click(button("목록 조회"))
  expect(recordedRoles).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/같은 범위/)).toBeTruthy()
  view.rerender(<Catalog ko={false} session={key} />)
  expect(screen.getByRole("table", { description: /same role and scope.*Reconnect/ })).toBeTruthy()
  await user.click(button("Check role settings"))
  expect(screen.queryByText(/same role and scope/)).toBeNull()
  view.rerender(<Catalog ko={false} session={{ ...key, generation: crypto.randomUUID() }} />)
  await user.click(button("Check role settings"))
  await act(async () => late.resolve(response))
  expect(screen.getAllByRole("cell", { name: "Check setting" })).toHaveLength(2)
  expect(screen.queryByText(/same role and scope/)).toBeNull()
  expect(screen.queryByRole("cell", { name: "Unavailable" })).toBeNull()
})
test("R11-AC1 확장 제외 범위를 확인한 뒤 조회하고, 미선택 설치본을 확인한 후 빈 목록을 다시 조회한다", async () => {
  const { user, catalog } = setup()
  expect(screen.getByText(/확장 제외/)).toBeTruthy()
  expect(catalog).not.toHaveBeenCalled()
  catalog.mockResolvedValueOnce({ ok: false, error: { code: "notFound", messageKey: "private" } })
  await user.click(button("목록 조회"))
  expect(screen.getByRole("alert").textContent).toMatch(/OMP 설치본을 먼저 선택/)
  expect(screen.queryByText(/모델 후보가 없습니다|private/)).toBeNull()
  catalog.mockResolvedValueOnce({ ok: true, data: { providers: [], models: [] } })
  await user.click(button("다시 시도"))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("사용 가능한 모델 후보가 없습니다.")).toBeTruthy()
  expect(screen.getByText("로그인 제공자가 없습니다.")).toBeTruthy()
  expect(screen.queryByText(/인증 방식을 보고하지/)).toBeNull()
})

const profiles = {
  providers: [
    { id: "one", name: "로컬 하나", available: true, authenticated: false },
    { id: "other", name: "다른 제공자", available: false, authenticated: true },
  ],
  models: [
    {
      provider: "one",
      id: "alpha",
      name: "같은 이름",
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 4096,
    },
    { provider: "two", id: "alpha", name: "같은 이름", reasoning: false },
  ],
}

test("R11-AC1 이름과 출처가 같아도 로그인 항목을 합치거나 방식을 추정하지 않는다", async () => {
  const { user, catalog } = setup(false)
  const label = "Sign-in method: not reported by this OMP version."
  const provider = { id: "service", name: "Service", available: true, authenticated: true }
  catalog
    .mockResolvedValueOnce({
      ok: true,
      data: {
        providers: [provider, { ...provider, id: "service-device", name: "Service (device)" }],
        models: [],
      },
    })
    .mockResolvedValueOnce({ ok: true, data: { providers: [], models: profiles.models } })
    .mockResolvedValueOnce({ ok: false, error: { code: "timeout" } })
  await user.click(button("Load catalog"))
  expect(screen.getAllByText(label, { exact: false })).toHaveLength(1)
  const primary = screen.getByText("service").closest("li")
  const device = screen.getByText("service-device").closest("li")
  expect(primary).not.toBe(device)
  expect(primary?.querySelector("h3")?.textContent).toBe("Service")
  expect(device?.querySelector("h3")?.textContent).toBe("Service (device)")
  for (const row of [primary, device]) {
    expect(row?.textContent).toContain("Login offered")
    expect(row?.textContent).toContain("Auth source reported (unverified)")
    expect(row?.textContent).not.toMatch(/OAuth|API key|Device code|saved/i)
  }
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Filter by status" }),
    "Auth source reported",
  )
  expect(screen.getByText("Providers: 2")).toBeTruthy()
  await user.click(button("Refresh"))
  expect(screen.queryByText(label, { exact: false })).toBeNull()
  const filter = screen.getByRole("combobox", { name: "Filter by status" })
  expect(screen.getByDisplayValue("Auth source reported")).toBe(filter)
  expect(screen.getByText("No matches for this search and filter.")).toBeTruthy()
  await user.selectOptions(filter, "Auth status not reported")
  expect(screen.getByText("two").closest("li")?.textContent).toContain(
    "Not in login list · Auth status not reported",
  )
  await user.click(button("Refresh"))
  expect(screen.getByRole("alert").textContent).toMatch(/timed out/i)
  expect(screen.queryByText(label, { exact: false })).toBeNull()
})
test("R11-AC4 직접 연 모델의 입력 형식·미보고 한도·정확히 일치한 역할만 확인한다", async () => {
  const key = {
    projectId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    generation: crypto.randomUUID(),
  }
  const first = { provider: "studio", id: "large" }
  const other = { provider: "elsewhere", id: "large" }
  const catalog = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      providers: [],
      models: [
        { ...first, name: "Large", reasoning: false, input: ["text", "image", "audio"] },
        { ...other, name: "Large", reasoning: true },
      ],
    },
  })
  const unknown = {
    default: "unset",
    smol: "unset",
    slow: "unset",
    plan: "unset",
    advisor: "unset",
  }
  const recordedRoles = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      global: { ...unknown, default: first, slow: other, plan: "unknown" },
      project: { ...unknown, smol: first, advisor: "unavailable" },
    },
  })
  vi.stubGlobal("desktop", { runtime: { catalog, recordedRoles } })
  const user = userEvent.setup()
  const view = render(<Catalog ko session={key} />)
  await user.click(button("목록 조회"))
  expect(screen.queryByText(/입력:|컨텍스트 미보고/)).toBeNull()
  await user.click(screen.getByText("studio/large"))
  const entry = screen.getByText("studio/large").closest("li")
  await screen.findByText("입력: 텍스트, 이미지, 오디오")
  expect(entry?.textContent).toContain("컨텍스트 미보고")
  expect(entry?.textContent).toContain("최대 출력 미보고")
  expect(entry?.textContent).toContain("역할 미조회")
  expect(recordedRoles).not.toHaveBeenCalled()
  await user.click(button("역할 설정 확인"))
  expect(entry?.textContent).toContain("전역: Default · 확인 불가: Plan")
  expect(entry?.textContent).toContain("프로젝트: Smol · 확인 불가: Advisor")
  expect(entry?.textContent).not.toMatch(/Slow|elsewhere/)
  await user.click(button("새로고침"))
  expect(screen.queryByText(/입력:|컨텍스트 미보고/)).toBeNull()
  const otherList = screen.getByRole("list", { name: "elsewhere 모델 후보" })
  await user.click(within(otherList).getByText("elsewhere/large"))
  await within(otherList).findByText("입력: 미보고")
  expect(otherList.textContent).toContain("전역: Slow · 확인 불가: Plan")
  view.rerender(<Catalog ko session={{ ...key, generation: crypto.randomUUID() }} />)
  expect(screen.queryByText("elsewhere/large")).toBeNull()
  expect(screen.queryByText(/전역: Slow/)).toBeNull()
})

test("R11-AC1 로그인 노출과 출처 보고, 로그인 목록에 없는 모델 후보를 독립적으로 표시한다", async () => {
  const { user, catalog } = setup()
  catalog.mockResolvedValueOnce({ ok: true, data: profiles })
  await user.click(button("목록 조회"))
  expect(screen.getByText(/인증 유효성이나 연결은 검사하지 않습니다/)).toBeTruthy()
  expect(screen.getAllByText(/이 버전의 OMP는 인증 방식을 보고하지 않습니다/)).toHaveLength(1)
  await user.click(screen.getByText("one/alpha"))
  await screen.findByText("추론 지원")
  const local = screen.getByText("로컬 하나").closest("li")?.textContent
  expect(local).toContain("로그인 제공")
  expect(local).toContain("보고된 인증 출처 없음")
  expect(local).toContain("one/alpha")
  expect(local).toContain("추론 지원")
  expect(local).toContain("컨텍스트 128,000")
  expect(local).toContain("최대 출력 4,096")
  const unavailable = screen.getByText("다른 제공자").closest("li")?.textContent
  expect(unavailable).toContain("로그인 불가")
  expect(unavailable).toContain("인증 출처 있음 (미검증)")
  expect(unavailable).toContain("모델 후보 없음")
  expect(screen.getByText("two").closest("li")?.textContent).toContain("인증 상태 보고 없음")
  expect(screen.getByText("two/alpha")).toBeTruthy()
  expect(screen.getAllByText("같은 이름")).toHaveLength(2)
})

test("R11-AC1 제공자명·모델명·전체 식별자 검색과 상태 필터가 같은 이름의 후보를 구분한다", async () => {
  const { user, catalog } = setup()
  catalog.mockResolvedValueOnce({
    ok: true,
    data: {
      ...profiles,
      models: [
        ...profiles.models,
        { provider: "one", id: "beta", name: "대조군", reasoning: false },
      ],
    },
  })
  await user.click(button("목록 조회"))
  const search = screen.getByRole("searchbox", { name: "제공자·모델 검색" })
  const filter = screen.getByRole("combobox", { name: "상태 필터" })
  await user.type(search, "로컬")
  expect(screen.getByText("one/beta")).toBeTruthy()
  expect(screen.queryByText("two/alpha")).toBeNull()
  await user.clear(search)
  await user.type(search, "ONE/ALPHA")
  expect(screen.getByText("one/alpha")).toBeTruthy()
  expect(screen.queryByText("two/alpha")).toBeNull()
  expect(screen.queryByText("one/beta")).toBeNull()
  await user.clear(search)
  await user.type(search, "같은")
  await user.selectOptions(filter, "보고된 인증 출처 없음")
  expect(screen.getByText("one/alpha")).toBeTruthy()
  expect(screen.queryByText("two/alpha")).toBeNull()
  await user.selectOptions(filter, "로그인 불가")
  expect(screen.getByText("검색 조건에 맞는 항목이 없습니다.")).toBeTruthy()
  expect(screen.queryByText("사용 가능한 모델 후보가 없습니다.")).toBeNull()
  await user.clear(search)
  expect(screen.getByText("다른 제공자")).toBeTruthy()
  expect(screen.queryByText("로컬 하나")).toBeNull()
})

test("R11-AC1 인증 상태 보고 없음 필터는 출처 없음과 구분하고 해당 제공자의 모델 수와 상세만 남긴다", async () => {
  const { user, catalog } = setup()
  const request = Promise.withResolvers<unknown>()
  catalog.mockReturnValueOnce(request.promise)
  await user.click(button("목록 조회"))
  expect(button("조회 중…").matches(":disabled")).toBe(true)
  request.resolve({ ok: true, data: profiles })
  const refresh = await screen.findByRole("button", { name: "새로고침" })
  expect(document.activeElement).toBe(refresh)
  await user.tab()
  expect(document.activeElement).toBe(screen.getByRole("searchbox"))
  await user.tab()
  const filter = screen.getByRole("combobox", { name: "상태 필터" })
  expect(document.activeElement).toBe(filter)
  await user.selectOptions(filter, "인증 상태 보고 없음")
  const summary = screen.getByRole("status").textContent
  expect(summary).toContain("제공자 1개")
  expect(summary).toContain("모델 후보 1개")
  expect(screen.getByRole("list", { name: "two 모델 후보" }).textContent).toContain("two/alpha")
  expect(screen.queryByText("로컬 하나")).toBeNull()
  expect(screen.queryByText("다른 제공자")).toBeNull()
})

test("R11-AC1 새로고침 대기·시간 초과 시 이전 모델을 숨기고 재조회 결과로 교체한다", async () => {
  const { user, catalog } = setup(false)
  const refresh = Promise.withResolvers<unknown>()
  catalog
    .mockResolvedValueOnce({ ok: true, data: profiles })
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValueOnce({ ok: true, data: { providers: profiles.providers, models: [] } })
  await user.click(button("Load catalog"))
  const search = screen.getByRole("searchbox", { name: "Search providers and models" })
  await user.type(search, "one")
  expect(screen.getByText("one/alpha")).toBeTruthy()
  await user.click(button("Refresh"))
  expect(button("Loading…").matches(":disabled")).toBe(true)
  expect(screen.getByRole("status").textContent).toMatch(/loading providers/i)
  expect(screen.queryByText("one/alpha")).toBeNull()
  refresh.resolve({ ok: false, error: { code: "timeout", messageKey: "private" } })
  expect((await screen.findByRole("alert")).textContent).toMatch(/timed out/i)
  expect(screen.queryByRole("status")).toBeNull()
  expect(screen.queryByText(/one\/alpha|No available model candidates|private/)).toBeNull()
  await user.click(button("Retry"))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("No available model candidates.")).toBeTruthy()
  expect(screen.getByDisplayValue("one")).toBeTruthy()
  expect(screen.getByText("로컬 하나")).toBeTruthy()
  expect(screen.queryByText("다른 제공자")).toBeNull()
})
