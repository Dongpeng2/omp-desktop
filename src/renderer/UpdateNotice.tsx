import { ChevronRight, Download } from "lucide-react"
import { useId, useRef } from "react"
import type { UpdateSnapshot } from "../shared/updates"
import "./update-notice.css"

export function UpdateNotice({
  ko,
  status,
  open,
}: {
  ko: boolean
  status: UpdateSnapshot
  open: (page: "runtime" | "updates", id: string) => void
}) {
  const id = useId()
  const picker = useRef<HTMLFieldSetElement>(null)
  const desktop = status.desktop.offer
  const omp = status.omp.offer
  if (!desktop && !omp) return null
  const both = !!desktop && !!omp
  const product = both
    ? ko
      ? "OMP Desktop 및 OMP"
      : "OMP Desktop and OMP"
    : desktop
      ? "OMP Desktop"
      : "OMP"
  const label = ko
    ? `${product} 업데이트 사용 가능`
    : `${product} ${both ? "updates" : "update"} available`
  function review(page: "runtime" | "updates", offerId: string) {
    picker.current?.hidePopover?.()
    open(page, offerId)
  }
  return (
    <>
      <button
        className="icon-button update-notice"
        type="button"
        aria-label={label}
        title={label}
        popoverTarget={both ? id : undefined}
        onClick={() => {
          if (both) return
          if (desktop) review("updates", desktop.id)
          else if (omp) review("runtime", omp.id)
        }}
      >
        <Download aria-hidden="true" />
      </button>
      {desktop && omp && (
        <fieldset id={id} ref={picker} popover="auto" className="update-choice" aria-label={label}>
          <button type="button" onClick={() => review("updates", desktop.id)}>
            <span>
              <strong>OMP Desktop</strong> ·{" "}
              {status.desktop.target === "Portable" ? "Portable" : ko ? "설치형" : "Installed"}
              <span>
                {status.desktop.current} → {desktop.version}
              </span>
            </span>
            <ChevronRight aria-hidden="true" />
          </button>
          <button type="button" onClick={() => review("runtime", omp.id)}>
            <span>
              <strong>OMP</strong> ·{" "}
              {omp.source === "managed"
                ? ko
                  ? "관리형 설치본"
                  : "Managed"
                : ko
                  ? "기존 설치본"
                  : "Existing installation"}
              <span>
                {omp.current} → {omp.version}
              </span>
            </span>
            <ChevronRight aria-hidden="true" />
          </button>
        </fieldset>
      )}
    </>
  )
}
