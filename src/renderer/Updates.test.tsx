// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import type { DesktopUpdate } from "../shared/updates"
import { SettingsDialog } from "./SettingsDialog"
import { Updates } from "./Updates"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const unselected: DesktopUpdate = {
  state: "unselected",
  current: "1.0.0-beta.1",
  target: "Portable",
  channel: "stable",
}

function setup(status = unselected, ko = true) {
  const api = {
    check: vi.fn(),
    accounts: vi.fn(),
    select: vi.fn(),
    login: vi.fn(),
    issue: vi.fn(),
    disconnect: vi.fn(),
    update: vi.fn(),
  }
  vi.stubGlobal("desktop", {
    desktopUpdate: api,
    files: { retained: async () => ({ ok: true, data: { items: [] } }) },
  })
  const props = { ko, status, channel: status.channel, readOnly: false, onChannel: vi.fn() }
  const view = render(<Updates {...props} />)
  return { user: userEvent.setup(), api, props, rerender: view.rerender }
}

const button = (name: string) => screen.getByRole("button", { name })

test("R08-AC3 읽기 실패와 빈 목록을 구분하고 변경된 항목을 이름만으로 처리하지 않는다", async () => {
  const user = userEvent.setup()
  const key = { draftId: "b4a22679-c1d9-42dc-af64-67c49825b9d4", revision: 1 }
  const item = {
    ...key,
    relativePath: "old\u202etxt.md",
    project: "Sample",
    updatedAt: 7,
    retired: true,
  }
  const retained = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: { code: "io" } })
    .mockResolvedValueOnce({ ok: true, data: { items: [item] } })
    .mockResolvedValue({ ok: true, data: { items: [{ ...item, revision: 2 }] } })
  const review = vi.fn().mockResolvedValue({ ok: false, error: { code: "stale" } })
  vi.stubGlobal("desktop", { files: { retained, review }, desktopUpdate: {} })
  render(<Updates ko status={unselected} readOnly={false} channel="stable" onChannel={vi.fn()} />)
  expect((await screen.findByRole("alert")).textContent).toContain("편집본을 확인하지 못했습니다")
  await user.click(button("다시 시도"))
  const name = "편집본 확인: old\\u202etxt.md"
  await user.click(await screen.findByRole("button", { name }))
  expect(await screen.findByText(/항목이 바뀌었거나/)).toBeTruthy()
  expect(review).toHaveBeenCalledWith(key)
  expect(review).toHaveBeenCalledTimes(1)
  expect(button(name)).toBeTruthy()
})

test("R17-AC2 계정 미선택은 최신이 아니다. 외부 요청 없이 채널을 바꾸고 저장 불가 시 저장된 채널을 유지한다", async () => {
  const { user, api, props, rerender } = setup()
  expect(
    screen.getByRole("heading", { name: /OMP Desktop.*1\.0\.0-beta\.1.*Portable/ }),
  ).toBeTruthy()
  expect(screen.getByText(/계정.*선택하세요/)).toBeTruthy()
  expect(screen.queryByText(/최신/)).toBeNull()
  const channel = screen.getByRole("combobox", { name: "업데이트 채널" })
  await user.selectOptions(channel, "Beta")
  expect(props.onChannel).toHaveBeenCalledWith("beta")
  rerender(<Updates {...props} channel="beta" readOnly />)
  expect(channel.matches(":disabled")).toBe(true)
  expect(screen.getByRole("option", { name: "Stable", selected: true })).toBeTruthy()
  for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled()
})

test("R17-AC1 GitHub CLI 계정을 직접 찾아 고른다. 접근 거절·해제 취소는 기존 계정을 유지한다", async () => {
  const { user, api } = setup({
    ...unselected,
    state: "credentials",
    account: { source: "gh", login: "old-test" },
  })
  expect(screen.getByText(/old-test/)).toBeTruthy()
  expect(screen.getByText(/만료.*다시/)).toBeTruthy()
  const lookup = Promise.withResolvers<{ ok: true; data: string[] }>()
  api.accounts.mockReturnValue(lookup.promise)
  await user.click(button("GitHub CLI 계정 찾기"))
  expect(button("GitHub CLI 계정 찾기").matches(":disabled")).toBe(true)
  lookup.resolve({ ok: true, data: ["first-test", "second-test"] })
  const select = await screen.findByRole("button", { name: /second-test/ })
  expect(api.select).not.toHaveBeenCalled()
  api.select.mockResolvedValue({ ok: false, error: { code: "denied" } })
  await user.click(select)
  expect(api.select).toHaveBeenCalledWith({ login: "second-test" })
  expect(screen.getByRole("alert").textContent).toMatch(/읽기 권한/)
  expect(screen.getByText(/old-test/)).toBeTruthy()
  expect(api.login).not.toHaveBeenCalled()
  expect(api.issue).not.toHaveBeenCalled()
  api.disconnect.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("연결 해제"))
  expect(api.disconnect).toHaveBeenCalledWith()
  expect(screen.getByText(/취소했습니다/)).toBeTruthy()
  expect(screen.getByText(/old-test/)).toBeTruthy()
})

test("R17-AC1 개발 실행에서도 소유자 로그인·발급은 각각 직접 요청하며 일반 화면에는 비밀 입력이 없다", async () => {
  const { user, api } = setup({ ...unselected, target: undefined }, false)
  expect(screen.getByText(/Installed.*Portable.*check/i)).toBeTruthy()
  expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull()
  api.accounts.mockResolvedValue({ ok: true, data: [] })
  await user.click(button("Find GitHub CLI accounts"))
  expect(screen.getByText(/No accounts/)).toBeTruthy()
  expect(api.login).not.toHaveBeenCalled()
  expect(api.issue).not.toHaveBeenCalled()
  expect(screen.getByText(/fine-grained.*Contents.*read.only/i)).toBeTruthy()
  api.login.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("Connect with token"))
  expect(api.login).toHaveBeenCalledWith()
  expect(document.querySelector("input,textarea,a")).toBeNull()
  expect(screen.getByText(/Cancelled/)).toBeTruthy()
  expect(api.issue).not.toHaveBeenCalled()
  api.issue.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("Create token on GitHub"))
  expect(api.issue).toHaveBeenCalledWith()
  expect(api.login).toHaveBeenCalledTimes(1)
  expect(api.check).not.toHaveBeenCalled()
})

const available: DesktopUpdate = {
  ...unselected,
  state: "available",
  channel: "beta",
  checkedAt: Date.UTC(2026, 2, 12, 9, 30),
  account: { source: "gh", login: "test-owner" },
  offer: {
    id: "f4299128-b7cb-4c30-b66f-9b218e108185",
    version: "1.0.0",
    channel: "stable",
    size: 12345678,
    notes: `[Fix](https://example.org) ![remote](https://example.org/icon.png)\n\n${"Changelog ".repeat(120)}\n\nLast line.`,
  },
}

test("R17-AC2 수동 확인 후 Beta에서 정식판도 검토한다. 변경 내역은 비활성이고 제안 ID만 검토 요청으로 보낸다", async () => {
  const { user, api, props, rerender } = setup(
    { ...available, state: "failed", offer: undefined },
    false,
  )
  expect(screen.getByText(/check failed.*retry/i)).toBeTruthy()
  expect(screen.queryByText(/up to date/i)).toBeNull()
  api.check.mockResolvedValue({ ok: true, data: {} })
  await user.click(button("Check for updates"))
  expect(api.check).toHaveBeenCalledWith()
  rerender(<Updates {...props} status={available} />)
  expect(screen.getByRole("heading", { name: /1\.0\.0.*Stable/ })).toBeTruthy()
  expect(screen.getByText(/GitHub Releases.*Dongpeng2\/omp-desktop.*12,345,678 bytes/)).toBeTruthy()
  expect(screen.getByText(/restart.*Desktop/i)).toBeTruthy()
  expect(screen.getByText(/separate folder.*current executable/i)).toBeTruthy()
  expect(screen.queryByText("Last line.")).toBeNull()
  await user.click(button("Show all"))
  expect(screen.getByText("Last line.")).toBeTruthy()
  expect(screen.queryByRole("link")).toBeNull()
  expect(screen.queryByRole("img")).toBeNull()
  expect(api.update).not.toHaveBeenCalled()
  api.update.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("Review Desktop update"))
  expect(api.update).toHaveBeenCalledWith({ releaseId: available.offer?.id })
  expect(screen.getByText(/Cancelled/)).toBeTruthy()
  expect(api.update).toHaveBeenCalledTimes(1)
})

test("R17-AC2 실패한 수동 확인이 이전 최신 결과를 그대로 보여 주지 않는다", async () => {
  const { user, api, props, rerender } = setup({ ...available, state: "current", offer: undefined })
  expect(screen.getByText(/최신 버전/)).toBeTruthy()
  api.check.mockRejectedValue(new Error("internal"))
  await user.click(button("업데이트 확인"))
  expect(screen.queryByText(/최신 버전|internal/)).toBeNull()
  expect(screen.getByText(/확인 실패.*다시/)).toBeTruthy()
  api.check.mockResolvedValue({ ok: true, data: {} })
  await user.click(button("업데이트 확인"))
  rerender(<Updates {...props} status={available} />)
  expect(button("Desktop 업데이트 검토").matches(":enabled")).toBe(true)
  rerender(<Updates {...props} status={available} channel="stable" />)
  expect(screen.queryByRole("button", { name: "Desktop 업데이트 검토" })).toBeNull()
  expect(screen.getByText(/확인하고 있습니다/)).toBeTruthy()
})

test("R17-AC4 설치 보류 후 새 제안이 왔을 때만 다시 검토한다", async () => {
  const { api, user, props, rerender } = setup(available)
  api.update.mockResolvedValue({ ok: false, error: { code: "busy" } })
  await user.click(button("Desktop 업데이트 검토"))
  expect(screen.getByRole("status").textContent).toContain("보류")
  expect(screen.queryByRole("button", { name: "Desktop 업데이트 검토" })).toBeNull()
  if (!available.offer) throw new Error("missing test offer")
  const next = {
    ...available,
    state: "deferred" as const,
    checkedAt: 123456,
    offer: { ...available.offer, id: crypto.randomUUID() },
  }
  rerender(<Updates {...props} status={next} />)
  expect(api.update).toHaveBeenCalledTimes(1)
  api.update.mockResolvedValue({ ok: false, error: { code: "cancelled" } })
  await user.click(button("Desktop 업데이트 검토"))
  expect(api.update).toHaveBeenLastCalledWith({ releaseId: next.offer.id })
  expect(button("Desktop 업데이트 검토").matches(":disabled")).toBe(false)
  expect(api.update).toHaveBeenCalledTimes(2)
})
test("R17-AC3 서명 확인이 실패하면 이전 제안을 다시 실행하지 않고 차단 이유를 표시한다", async () => {
  const { api, user, props, rerender } = setup(available)
  api.update.mockResolvedValue({ ok: false, error: { code: "unsupported" } })
  await user.click(button("Desktop 업데이트 검토"))
  expect(screen.getByText(/서명.*설치할 수 없습니다/)).toBeTruthy()
  expect(screen.getByText(/파일 무결성/)).toBeTruthy()
  for (const state of [
    "unverified",
    "denied",
    "deferred",
    "downloading",
    "changed",
    "interrupted",
  ] as const) {
    rerender(<Updates {...props} status={{ ...available, state, checkedAt: 123456 }} />)
    expect(screen.queryByRole("button", { name: "Desktop 업데이트 검토" })).toBeNull()
    expect(screen.queryByText(/최신 버전/)).toBeNull()
    expect(screen.getByRole("status").textContent).toContain(
      {
        unverified: "서명",
        denied: "읽기 권한",
        deferred: "보류",
        downloading: "다운로드",
        changed: "대상이 변경",
        interrupted: "진행하지 못했습니다",
      }[state],
    )
  }
  expect(api.update).toHaveBeenCalledTimes(1)
})

test("R01-AC5 업데이트 분류 이름은 OMP의 검색어보다 우선하고 채널·계정으로도 찾는다", async () => {
  const user = userEvent.setup()
  const select = vi.fn()
  // jsdom은 dialog의 기본 열기·닫기를 구현하지 않는다.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
  try {
    render(
      <SettingsDialog ko page="settings" onSelect={select} onClose={vi.fn()}>
        {null}
      </SettingsDialog>,
    )
    const search = screen.getByRole("searchbox")
    for (const word of ["업데이트", "Beta", "GitHub", "채널"]) {
      await user.type(search, `${word}{Enter}`)
      expect(select).toHaveBeenLastCalledWith("updates")
      select.mockClear()
    }
    await user.type(search, "OMP 준비{Enter}")
    expect(select).toHaveBeenLastCalledWith("runtime")
  } finally {
    cleanup()
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
  }
})
