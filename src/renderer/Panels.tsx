import { type PointerEvent, type ReactNode, useEffect, useState } from "react"
import type { Layout } from "../shared/settings"
import "./panels.css"

type Size = "leftWidth" | "rightWidth" | "terminalHeight"
type Change = (patch: Partial<Layout>) => void

const minLeft = 200
const minRight = 300
const minTerminal = 120
const minCenter = 360
const minComposer = 172

function Panel({
  field,
  size,
  min,
  max,
  overlayHeight,
  hidden,
  label,
  onChange,
  children,
}: {
  field: Size
  overlayHeight?: number
  hidden?: boolean
  size: number
  min: number
  max: number
  label: string
  onChange: Change
  children: ReactNode
}) {
  const bottom = field === "terminalHeight"
  const direction = field === "leftWidth" ? 1 : -1
  const [drag, setDrag] = useState<{ id: number; start: number; value: number } | null>(null)
  const dragging = drag !== null
  useEffect(() => {
    if (!dragging) return
    const stop = () => setDrag(null)
    window.addEventListener("resize", stop)
    window.addEventListener("blur", stop)
    return () => {
      window.removeEventListener("resize", stop)
      window.removeEventListener("blur", stop)
    }
  }, [dragging])
  const value = drag?.value ?? size
  const axis = bottom ? "clientY" : "clientX"
  const clamp = (n: number) => Math.min(max, Math.max(min, Math.round(n)))
  function commit(n: number) {
    const next = clamp(n)
    if (next !== size) onChange({ [field]: next })
  }
  function move(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return
    const next = size + direction * (event[axis] - drag.start)
    if (event.type === "pointerup") {
      setDrag(null)
      commit(next)
    } else {
      setDrag({ ...drag, value: clamp(next) })
    }
  }
  function cancel(event: PointerEvent) {
    if (drag?.id === event.pointerId) setDrag(null)
  }
  return (
    <div
      className={`panels-${field}`}
      hidden={hidden}
      style={bottom ? { height: value } : { width: value, height: overlayHeight }}
    >
      <div className="panels-slot">{children}</div>
      <hr
        className="panels-handle"
        tabIndex={0}
        aria-label={label}
        aria-orientation={bottom ? "horizontal" : "vertical"}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        onPointerDown={(event) => {
          if (drag || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          event.currentTarget.focus()
          setDrag({ id: event.pointerId, start: event[axis], value: size })
        }}
        onPointerMove={move}
        onPointerUp={move}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onBlur={() => setDrag(null)}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return
          const { key } = event
          if (drag) {
            if (key === "Escape") {
              event.currentTarget.releasePointerCapture(drag.id)
              setDrag(null)
              event.preventDefault()
            }
            return
          }
          if (key === (bottom ? "ArrowDown" : "ArrowRight")) commit(size + direction * 8)
          else if (key === (bottom ? "ArrowUp" : "ArrowLeft")) commit(size - direction * 8)
          else if (key === "Home") commit(min)
          else if (key === "End") commit(max)
          else return
          event.preventDefault()
        }}
      />
    </div>
  )
}

export function Panels({
  ko,
  children,
  layout,
  left,
  right,
  terminal,
  onChange,
}: {
  ko: boolean
  layout: Layout
  onChange: Change
  left: ReactNode
  right: ReactNode
  terminal: ReactNode
  children: ReactNode
}) {
  const [{ width, height }, setSize] = useState({
    width: window.innerWidth,
    height: window.innerHeight,
  })
  useEffect(() => {
    const resize = () => setSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener("resize", resize)
    return () => window.removeEventListener("resize", resize)
  }, [])

  const [opened, keep] = useState(layout.terminal)
  useEffect(() => {
    if (layout.terminal) keep(true)
  }, [layout.terminal])
  const space = width - minCenter
  const overlay = layout.right && space < minRight + (layout.left ? minLeft : 0)
  const leftLimit = Math.min(640, space - (layout.right && !overlay ? minRight : 0))
  const leftWidth = layout.left ? Math.min(layout.leftWidth, leftLimit) : 0
  // 겹친 도구와 사이드바의 조절 경계는 서로 떨어뜨린다.
  const sideSpace = overlay ? width - 24 : space
  const rightLimit = Math.min(960, sideSpace - leftWidth)
  const rightWidth = layout.right ? Math.min(layout.rightWidth, rightLimit) : 0

  const verticalSpace = height - 50 - 34 - minComposer
  const overlayHeight = overlay
    ? Math.min(184, verticalSpace - (layout.terminal ? minTerminal : 0))
    : 0
  const terminalLimit = Math.min(960, Math.max(minTerminal, verticalSpace - overlayHeight))

  return (
    <div className="panels" data-overlay={overlay}>
      {layout.left && (
        <Panel
          field="leftWidth"
          size={leftWidth}
          min={minLeft}
          max={Math.min(leftLimit, sideSpace - rightWidth)}
          label={ko ? "왼쪽 패널 너비" : "Left panel width"}
          onChange={onChange}
        >
          {left}
        </Panel>
      )}
      <div className="panels-center" style={{ paddingTop: overlayHeight }}>
        <div className="panels-slot">{children}</div>
        {(opened || layout.terminal) && (
          <Panel
            hidden={!layout.terminal}
            field="terminalHeight"
            size={Math.min(layout.terminalHeight, terminalLimit)}
            min={minTerminal}
            max={terminalLimit}
            label={ko ? "터미널 높이" : "Terminal height"}
            onChange={onChange}
          >
            {terminal}
          </Panel>
        )}
      </div>
      {layout.right && (
        <Panel
          field="rightWidth"
          size={rightWidth}
          min={minRight}
          max={rightLimit}
          overlayHeight={overlayHeight || undefined}
          label={ko ? "오른쪽 패널 너비" : "Right panel width"}
          onChange={onChange}
        >
          {right}
        </Panel>
      )}
    </div>
  )
}
