// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StrictMode, useState } from "react"
import { afterEach, expect, test, vi } from "vitest"
import type { Offer, RuntimeStatus } from "../shared/runtime-api"
import { RuntimeSetup } from "./RuntimeSetup"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const missing: RuntimeStatus = { state: "missing", candidates: [] }
const existing = {
  source: "existing",
  path: "C:\\Tools\\omp.exe",
  version: "19.6.0",
  candidateId: "eed77a4d-3332-438f-b79c-d3d3d024a8db",
} as const
const ready: RuntimeStatus = {
  state: "ready",
  candidates: [existing],
  current: { ...existing, protocol: 2 },
}

function View({ initial, ko }: { initial: RuntimeStatus; ko: boolean }) {
  const [status, setStatus] = useState(initial)
  return <RuntimeSetup ko={ko} status={status} onStatus={setStatus} />
}

function setup(initial: RuntimeStatus, ko = true) {
  const runtime = { inspect: vi.fn(), select: vi.fn(), check: vi.fn(), install: vi.fn() }
  vi.stubGlobal("desktop", { runtime })
  render(<View initial={initial} ko={ko} />)
  return { user: userEvent.setup(), runtime }
}

const button = (name: string) => screen.getByRole("button", { name })

test("R02-AC4 파일 선택 취소를 연결 검사 결과로 표시하지 않는다", async () => {
  const { runtime, user } = setup(missing)
  runtime.select.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("다른 설치본 선택"))
  const status = screen.getByText(/취소했습니다/).closest("[role=status]")
  expect(status?.textContent).toBe("취소했습니다.")
  expect(button("다른 설치본 선택").matches(":enabled")).toBe(true)
})

test("R02-AC4 미설치에서 직접 선택한 파일의 서명 검사 실패를 알리고 다시 검색한다", async () => {
  const { runtime, user } = setup(missing)
  expect(screen.getByText(/설치본을 찾지 못했습니다/)).toBeTruthy()
  expect(runtime.inspect).not.toHaveBeenCalled()
  runtime.select.mockResolvedValue({ ok: false, error: { code: "unsupported" } })
  await user.click(button("다른 설치본 선택"))
  expect(runtime.select).toHaveBeenCalledWith({})
  expect(screen.getByRole("alert").textContent).toMatch(/연결 확인.*서명/)
  expect(button("관리형 설치 확인").matches(":enabled")).toBe(true)
  runtime.inspect.mockResolvedValue({ ok: true, data: ready })
  await user.click(button("다시 검색"))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText(/RPC-UI v2/)).toBeTruthy()
  expect(runtime.install).not.toHaveBeenCalled()
})

test("R02-AC1 서명·버전이 확인된 후보만 선택하고 RPC-UI 검사 후에만 연결 검증을 표시한다", async () => {
  const unsafe = {
    candidateId: "f89e9155-34b2-47bb-b1f4-97c7ed869592",
    path: "C:\\bin\\omp.cmd",
    source: "existing",
  } as const
  const { runtime, user } = setup({ state: "disconnected", candidates: [unsafe, existing] })
  expect(screen.getByText(unsafe.path)).toBeTruthy()
  expect(screen.getByText(/서명 또는 버전 미확인.*선택 불가/)).toBeTruthy()
  expect(screen.getByText(/서명.*확인됨.*RPC-UI 호환성 미확인/)).toBeTruthy()
  expect(screen.getByText(existing.path)).toBeTruthy()
  expect(screen.getByText(/19\.6\.0/)).toBeTruthy()
  expect(screen.queryByText(/연결 검증됨/)).toBeNull()
  runtime.select.mockResolvedValue({ ok: true, data: ready })
  await user.tab()
  expect(document.activeElement).toBe(button("연결 확인"))
  await user.keyboard("{Enter}")
  expect(runtime.select).toHaveBeenCalledWith({ candidateId: existing.candidateId })
  expect(screen.getByText(/연결 검증됨.*RPC-UI v2/)).toBeTruthy()
  expect(screen.getByText(/현재 선택.*기존 설치본.*19\.6\.0/)).toBeTruthy()
})

test("R02-AC1 관리 전용은 현재 선택에서만 재연결하고 중복 후보를 보이지 않는다", async () => {
  const { runtime, user } = setup({
    state: "management",
    candidates: [existing],
    current: { ...existing, protocol: 2, management: "noModels" },
  })
  expect(screen.getByText(existing.path)).toBeTruthy()
  expect(screen.getByText("관리 전용 · 사용할 수 있는 모델 후보가 없습니다.")).toBeTruthy()
  expect(screen.getByText(/대화를 전송하지 않습니다/)).toBeTruthy()
  expect(screen.queryByText(/호환성 미확인|연결 검증됨/)).toBeNull()
  runtime.select.mockResolvedValue({ ok: true, data: ready })
  await user.tab()
  expect(document.activeElement).toBe(button("연결 확인"))
  await user.keyboard("{Enter}")
  expect(runtime.select).toHaveBeenCalledWith({ candidateId: existing.candidateId })
  expect(screen.getByText(/연결 검증됨.*RPC-UI v2/)).toBeTruthy()
  expect(screen.queryByText(/관리 전용/)).toBeNull()
})

const release: Offer = {
  releaseId: "bab39deb-4d22-4900-842b-0a66161a1cdb",
  target: "managed",
  path: "C:\\Desktop\\managed\\19.10.0\\omp.exe",
  version: "19.10.0",
  size: 12345678,
  notes: "RPC-UI 안정성 개선",
}

test("R02-AC2 관리형 배포 정보를 보고 취소하거나 승인 후 새 설치본의 연결 결과를 확인한다", async () => {
  const { runtime, user } = setup(ready)
  runtime.check.mockResolvedValue({ ok: true, data: release })
  await user.click(button("관리형 설치 확인"))
  expect(runtime.check).toHaveBeenCalledWith({ target: "managed" })
  expect(screen.getByText(/can1357\/oh-my-pi/)).toBeTruthy()
  expect(screen.getByText(existing.path)).toBeTruthy()
  expect(screen.getByText(release.path)).toBeTruthy()
  expect(screen.getByText(/관리형.*19\.10\.0/)).toBeTruthy()
  expect(screen.getByText(/12,345,678 바이트/)).toBeTruthy()
  expect(screen.getByText(release.notes)).toBeTruthy()
  expect(screen.getByText(/호환성 미검증/)).toBeTruthy()
  await user.click(button("취소"))
  expect(runtime.install).not.toHaveBeenCalled()
  expect(screen.queryByText(release.path)).toBeNull()
  expect(screen.getByText(existing.path)).toBeTruthy()

  const current = {
    ...existing,
    source: "managed",
    path: release.path,
    version: release.version,
    protocol: 2,
  }
  const response = Promise.withResolvers<unknown>()
  runtime.install.mockReturnValue(response.promise)
  await user.click(button("관리형 설치 확인"))
  expect(screen.getByText(/다음 창에서 승인하면/)).toBeTruthy()
  await user.click(button("설치"))
  expect(runtime.install).toHaveBeenCalledWith({ releaseId: release.releaseId })
  expect(screen.queryByText(/다음 창에서 승인하면/)).toBeNull()
  expect(screen.getByText(release.path)).toBeTruthy()
  response.resolve({ ok: true, data: { state: "ready", current, candidates: [current] } })
  expect(await screen.findByText(/현재 선택.*관리형 설치본.*19\.10\.0/)).toBeTruthy()
  expect(screen.getByText(/연결 검증됨.*RPC-UI v2/)).toBeTruthy()
})

test("R02-AC2 변경 사항을 읽고 전체 원문을 열어도 외부 링크·이미지·HTML을 활성화하지 않는다", async () => {
  const { runtime, user } = setup(ready, false)
  const notes = [
    "## Fixes",
    "- Improved `RPC-UI`",
    "[details](https://example.org) ![remote](https://example.org/a.png)",
    "<button>Approve now</button>",
    "```js\nalert(1)\n```",
    "A long paragraph. ".repeat(50),
    "### Last section",
    "End of notes.",
  ].join("\n\n")
  runtime.check.mockResolvedValue({ ok: true, data: { ...release, notes } })
  await user.click(button("Check managed installation"))
  expect(screen.getByRole("heading", { name: "Fixes" })).toBeTruthy()
  expect(screen.getByText("RPC-UI")).toBeTruthy()
  await user.click(button("Show all"))
  expect(screen.getByRole("heading", { name: "Last section" })).toBeTruthy()
  expect(screen.getByText("End of notes.")).toBeTruthy()
  expect(screen.queryByRole("link")).toBeNull()
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.queryByRole("button", { name: "Approve now" })).toBeNull()
  await user.click(button("View source"))
  expect(screen.getByText(/End of notes\./).textContent).toBe(notes)
  expect(screen.queryByRole("link")).toBeNull()
  expect(screen.queryByRole("img")).toBeNull()
  expect(screen.queryByRole("button", { name: "Approve now" })).toBeNull()
  await user.click(button("Cancel"))
  expect(document.activeElement).toBe(button("Check managed installation"))
  expect(runtime.install).not.toHaveBeenCalled()
})

test("R02-AC2 긴 릴리스 노트 요약에 잘린 Markdown 링크가 남지 않는다", async () => {
  const { runtime, user } = setup(ready)
  const notes = `- ${"설치 변경 ".repeat(36)}[#42](https://example.org/${"x".repeat(90)})\n\n## 다음 항목`
  runtime.check.mockResolvedValue({ ok: true, data: { ...release, notes } })
  await user.click(button("관리형 설치 확인"))
  expect(screen.queryByText(/https:\/\//)).toBeNull()
  expect(screen.getByText(/#42/)).toBeTruthy()
  expect(screen.queryByRole("link")).toBeNull()
  await user.click(button("전체 보기"))
  expect(screen.getByRole("heading", { name: "다음 항목" })).toBeTruthy()
})

test("R02-AC2 한 줄짜리 긴 내용도 전체 보기를 열기 전에는 끝까지 렌더링하지 않는다", async () => {
  const { runtime, user } = setup(ready)
  const notes = `## 변경 내용\n\n${"긴 항목 ".repeat(900)}마지막 문장`
  runtime.check.mockResolvedValue({ ok: true, data: { ...release, notes } })
  await user.click(button("관리형 설치 확인"))
  expect(screen.getByRole("heading", { name: "변경 내용" })).toBeTruthy()
  expect(screen.queryByText(/마지막 문장/)).toBeNull()
  await user.click(button("전체 보기"))
  expect(screen.getByText(/마지막 문장/)).toBeTruthy()
})

test("R02-AC2 승인 대기·실패 중 설치 대상을 유지하고 새 확인 없이 설치를 반복하지 않는다", async () => {
  const { runtime, user } = setup(ready)
  runtime.check.mockResolvedValue({ ok: true, data: release })
  const request = Promise.withResolvers<{ ok: false; error: { code: "io" } }>()
  runtime.install.mockReturnValue(request.promise)
  await user.click(button("관리형 설치 확인"))
  await user.click(button("설치"))
  expect(screen.getByText("설치…")).toBeTruthy()
  expect(screen.getByText(release.path)).toBeTruthy()
  expect(screen.getByText(existing.path)).toBeTruthy()
  expect(screen.queryByRole("button", { name: "설치" })).toBeNull()
  request.resolve({ ok: false, error: { code: "io" } })
  expect((await screen.findByRole("alert")).textContent).toMatch(/설치.*네트워크.*다시 시도/)
  expect(screen.getByText(release.path)).toBeTruthy()
  expect(screen.getByText(/현재 선택.*19\.6\.0/)).toBeTruthy()
  expect(screen.queryByRole("button", { name: "설치" })).toBeNull()
  expect(button("관리형 설치 확인").matches(":enabled")).toBe(true)
  expect(runtime.install).toHaveBeenCalledTimes(1)
})

test("R02-AC3 알림으로 열면 한 번만 재조회해 검토로 이동하고 취소 뒤에 자동으로 다시 열지 않는다", async () => {
  const user = userEvent.setup()
  const noticeId = "4966e25f-d561-45cf-a4df-7222f0324b23"
  const request = Promise.withResolvers<{ ok: true; data: Offer }>()
  const runtime = { check: vi.fn().mockReturnValue(request.promise), install: vi.fn() }
  vi.stubGlobal("desktop", { runtime })
  const view = (
    <StrictMode>
      <RuntimeSetup ko status={ready} onStatus={vi.fn()} noticeId={noticeId} />
    </StrictMode>
  )
  const first = render(view)
  expect(runtime.check).toHaveBeenCalledWith({ target: "update", noticeId })
  first.unmount()
  const second = render(view)
  request.resolve({ ok: true, data: { ...release, target: "update", path: existing.path } })
  expect(await screen.findByRole("heading", { name: /업데이트 대상.*19\.10\.0/ })).toBe(
    document.activeElement,
  )
  await user.click(button("취소"))
  second.rerender(view)
  expect(runtime.check).toHaveBeenCalledTimes(1)
  expect(runtime.install).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(button("업데이트 확인"))
})

test("R02-AC3 자동 확인 실패와 만료된 알림은 최신이 아니며 수동 재확인이 가능하다", async () => {
  const user = userEvent.setup()
  const runtime = {
    check: vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "stale" } })
      .mockResolvedValueOnce({
        ok: true,
        data: { ...release, target: "update", path: existing.path },
      }),
    install: vi.fn(),
  }
  vi.stubGlobal("desktop", { runtime })
  const props = { ko: false, status: ready, onStatus: vi.fn() }
  const view = render(
    <RuntimeSetup {...props} updates={{ state: "failed", checkedAt: Date.now() }} />,
  )
  expect(screen.getByText(/Automatic.*failed.*retry/i)).toBeTruthy()
  expect(screen.queryByText(/up to date/i)).toBeNull()
  expect(runtime.check).not.toHaveBeenCalled()
  const id = "cc38d266-41ab-4622-a863-b50a18dcf4f4"
  const updates = {
    state: "available",
    offer: { id, current: existing.version, source: existing.source, ...release },
  } as const
  view.rerender(<RuntimeSetup {...props} updates={updates} />)
  expect(screen.getByText(/Automatic.*19\.10\.0/)).toBeTruthy()
  view.rerender(<RuntimeSetup {...props} updates={updates} noticeId={id} />)
  expect((await screen.findByRole("alert")).textContent).toMatch(/expired.*check/i)
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull()
  await user.click(button("Check for updates"))
  expect(runtime.check).toHaveBeenLastCalledWith({ target: "update" })
  expect(screen.getByRole("heading", { name: /Update target.*19\.10\.0/ })).toBeTruthy()
  expect(runtime.install).not.toHaveBeenCalled()
})

test("R02-AC3 기존 설치본 갱신은 같은 경로를 보여 주고 작업 중이거나 거절하면 기존 연결을 보존한다", async () => {
  const { runtime, user } = setup(ready)
  const update = { ...release, target: "update", path: existing.path }
  runtime.check.mockResolvedValue({ ok: true, data: update })
  runtime.install
    .mockResolvedValueOnce({ ok: false, error: { code: "busy" } })
    .mockResolvedValueOnce({ ok: false, error: { code: "cancelled" } })
    .mockResolvedValueOnce({
      ok: true,
      data: {
        state: "ready",
        current: { ...existing, version: release.version, protocol: 2 },
        candidates: [],
      },
    })
  await user.click(button("업데이트 확인"))
  expect(runtime.check).toHaveBeenCalledWith({ target: "update" })
  expect(screen.getByText(/현재 선택.*19\.6\.0/)).toBeTruthy()
  expect(screen.getByText(/업데이트 대상.*기존 설치본.*19\.10\.0/)).toBeTruthy()
  expect(runtime.install).not.toHaveBeenCalled()
  await user.click(button("업데이트"))
  expect(screen.getByRole("alert").textContent).toMatch(/업데이트.*작업.*다시 시도/)
  await user.click(button("업데이트 확인"))
  await user.click(button("업데이트"))
  expect(screen.getByText(/취소했습니다/)).toBeTruthy()
  expect(screen.getByText(/현재 선택.*19\.6\.0/)).toBeTruthy()
  await user.click(button("업데이트 확인"))
  await user.click(button("업데이트"))
  expect(screen.getByText(/현재 선택.*19\.10\.0/)).toBeTruthy()
  expect(screen.getByText(/RPC-UI v2/)).toBeTruthy()
})

test.each(["19.6.0", "19.5.99"])(
  "R02-AC3 최신 버전 %s이 현재와 같거나 낮으면 교체를 제안하지 않는다",
  async (version) => {
    const { runtime, user } = setup(ready, false)
    runtime.check.mockResolvedValue({
      ok: true,
      data: { ...release, version, target: "update", path: existing.path },
    })
    await user.click(button("Check for updates"))
    expect(screen.getByText(/No newer version/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull()
    expect(runtime.install).not.toHaveBeenCalled()
    expect(screen.getByText(/Current selection.*19\.6\.0/)).toBeTruthy()
  },
)

test("R02-AC3 관리형은 현재 버전이면 안내만, 새 버전이면 별도 경로만 허용한다", async () => {
  const current = {
    ...existing,
    source: "managed",
    path: "C:\\Desktop\\managed\\19.6.0\\omp.exe",
    protocol: 2,
  } as const
  const { runtime, user } = setup({ state: "ready", candidates: [current], current })
  const update = { ...release, target: "update" }
  runtime.check
    .mockResolvedValueOnce({
      ok: true,
      data: { ...update, path: current.path, version: current.version },
    })
    .mockResolvedValueOnce({ ok: true, data: { ...update, path: current.path } })
    .mockResolvedValueOnce({ ok: true, data: update })
  await user.click(button("업데이트 확인"))
  expect(screen.getByText(/새 버전이 없습니다/)).toBeTruthy()
  await user.click(button("업데이트 확인"))
  expect(screen.getByRole("alert").textContent).toMatch(/대상/)
  expect(screen.queryByRole("button", { name: "업데이트" })).toBeNull()
  await user.click(button("업데이트 확인"))
  expect(screen.getByText(/업데이트 대상.*관리형 설치본.*19\.10\.0/)).toBeTruthy()
  expect(screen.getByText(release.path)).toBeTruthy()
  await user.click(button("취소"))
  expect(screen.getByText(current.path)).toBeTruthy()
  expect(runtime.install).not.toHaveBeenCalled()
})

test("R02-AC4 재시작과 직접 재시도에서 단일 프로필 오류와 복구 방법을 안내한다", async () => {
  const { runtime, user } = setup({ state: "profile", candidates: [existing] }, false)
  const alert = () => screen.getByRole("alert").textContent
  expect(alert()).toMatch(/profile.*\.env.*reconnect/)
  expect(alert()).not.toMatch(/signature/i)
  runtime.select
    .mockResolvedValueOnce({ ok: false, error: { code: "profile" } })
    .mockResolvedValueOnce({ ok: true, data: ready })
  await user.click(button("Check connection"))
  expect(alert()).toMatch(/Check connection.*profile.*\.env.*reconnect/)
  await user.click(button("Check connection"))
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText(/Connection verified.*RPC-UI v2/)).toBeTruthy()
})

test("R02-AC4 연결이 끊기면 OMP 설정 확인을 안내하고 같은 서명된 설치본으로 재시도할 수 있다", async () => {
  const { runtime, user } = setup({ state: "disconnected", candidates: [existing] })
  runtime.select
    .mockResolvedValueOnce({ ok: false, error: { code: "disconnected" } })
    .mockResolvedValueOnce({ ok: true, data: ready })
  await user.click(button("연결 확인"))
  const alert = screen.getByRole("alert").textContent
  expect(alert).toContain("인증")
  expect(alert).toContain("제공자")
  expect(alert).toContain("모델")
  expect(alert).not.toContain("비호환")
  expect(screen.queryByText(/연결 검증됨/)).toBeNull()
  await user.click(button("연결 확인"))
  expect(screen.getByText(/연결 검증됨.*RPC-UI v2/)).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})
