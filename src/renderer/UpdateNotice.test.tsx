// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test, vi } from "vitest"
import type { UpdateSnapshot } from "../shared/updates"
import { UpdateNotice } from "./UpdateNotice"

afterEach(cleanup)

const both: UpdateSnapshot = {
  revision: 1,
  desktop: {
    state: "available",
    target: "Portable",
    channel: "beta",
    current: "1.0.0-beta.1",
    offer: { id: crypto.randomUUID(), version: "1.0.0", channel: "stable", notes: "", size: 324 },
  },
  omp: {
    state: "available",
    offer: {
      id: crypto.randomUUID(),
      version: "19.6.1",
      current: "19.6.0",
      source: "existing",
      notes: "",
      size: 128,
    },
  },
}

test("R17-AC2 실패·미선택·최신은 자리를 차지하지 않고 한 제품이면 바로 그 제안만 연다", async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const current = { ...both.desktop, state: "current" as const, offer: undefined }
  const { rerender } = render(
    <UpdateNotice
      ko
      status={{ ...both, desktop: current, omp: { state: "failed" } }}
      open={open}
    />,
  )
  expect(screen.queryByRole("button")).toBeNull()
  rerender(<UpdateNotice ko status={{ ...both, desktop: current }} open={open} />)
  await user.tab()
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "OMP 업데이트 사용 가능" }),
  )
  await user.keyboard("{Enter}")
  expect(open).toHaveBeenCalledWith("runtime", both.omp.offer?.id)
  rerender(
    <UpdateNotice ko={false} status={{ ...both, omp: { state: "unselected" } }} open={open} />,
  )
  await user.click(screen.getByRole("button", { name: "OMP Desktop update available" }))
  expect(open).toHaveBeenLastCalledWith("updates", both.desktop.offer?.id)
})

test("R17-AC2 두 제품은 한 버튼에 모이고 표시 중인 한쪽의 제안이 사라지면 남은 쪽만 연다", async () => {
  const open = vi.fn()
  const user = userEvent.setup()
  const { rerender } = render(<UpdateNotice ko status={both} open={open} />)
  const updates = screen.getByRole("button", { name: "OMP Desktop 및 OMP 업데이트 사용 가능" })
  expect(screen.getAllByRole("button")).toHaveLength(1)
  await user.click(updates)
  expect(open).not.toHaveBeenCalled()
  expect(screen.getByText("1.0.0-beta.1 → 1.0.0")).toBeTruthy()
  expect(screen.getByText("19.6.0 → 19.6.1")).toBeTruthy()
  rerender(
    <UpdateNotice ko status={{ ...both, revision: 2, omp: { state: "failed" } }} open={open} />,
  )
  expect(screen.queryByText("19.6.0 → 19.6.1")).toBeNull()
  await user.click(screen.getByRole("button", { name: "OMP Desktop 업데이트 사용 가능" }))
  expect(open).toHaveBeenCalledExactlyOnceWith("updates", both.desktop.offer?.id)
})
