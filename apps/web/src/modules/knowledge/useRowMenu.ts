import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'

/** A row's menu, which the right button opens too and, on a touch screen, holding the finger on the row. */
export function useRowMenu() {
  const [open, onOpenChange] = useState(false)
  const press = useRef<{ timer?: ReturnType<typeof setTimeout>; held: boolean; x: number; y: number }>({ held: false, x: 0, y: 0 })
  const stop = () => clearTimeout(press.current.timer)
  useEffect(() => stop, [])
  return {
    menu: { open, onOpenChange },
    row: {
      onContextMenu: (event: MouseEvent) => { event.preventDefault(); stop(); onOpenChange(true) },
      onPointerDown: (event: PointerEvent) => {
        stop()
        press.current = { held: false, x: event.clientX, y: event.clientY }
        if (event.pointerType === 'touch') press.current.timer = setTimeout(() => { press.current.held = true; onOpenChange(true) }, 500)
      },
      onPointerMove: (event: PointerEvent) => {
        if (Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) stop()
      },
      onPointerUp: () => { stop(); setTimeout(() => { press.current.held = false }, 400) },
      onPointerCancel: stop,
      // The finger that held the row does not also press it.
      onClickCapture: (event: MouseEvent) => {
        if (!press.current.held) return
        press.current.held = false
        event.preventDefault(); event.stopPropagation()
      },
    },
  }
}
