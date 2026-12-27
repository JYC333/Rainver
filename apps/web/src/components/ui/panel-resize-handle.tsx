import { useRef } from 'react'
import { cn } from '../../lib/utils'

interface Props {
  label: string
  width: number
  min: number
  max: number
  /** The right-hand panel grows when the handle moves left. */
  side: 'left' | 'right'
  onChange: (width: number) => void
  /** Enter collapses the panel the handle sizes (the window-splitter pattern). */
  onToggle?: () => void
  /** Double-click restores the default width; so does Enter on a handle that collapses nothing. */
  onReset?: () => void
  /** How to use the handle, shown on hover. */
  hint?: string
  /** The panel this handle sizes. */
  controls?: string
  className?: string
}

/** A 1px divider between two panes with a wider grab area. */
export const PANEL_DIVIDER = "relative z-10 w-px shrink-0 bg-border outline-none transition-colors before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-[''] hover:bg-primary/60 focus-visible:bg-primary focus-visible:ring-2 focus-visible:ring-ring"

/**
 * One native pointer/keyboard separator between two docked panels: drag, or
 * Arrow keys (16px), Home/End for the bounds and Enter for `onToggle`.
 * Shared by the Reader panels, the Agent Work list and the Project notes tree.
 */
export function PanelResizeHandle({ label, width, min, max, side, onChange, onToggle, onReset, hint, controls, className }: Props) {
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null)
  const direction = side === 'right' ? -1 : 1
  const change = (value: number) => onChange(Math.round(Math.max(min, Math.min(max, value))))
  return <div role="separator" aria-label={label} aria-orientation="vertical" aria-controls={controls}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0} title={hint}
    className={cn('panel-resize', className)}
    onKeyDown={event => {
      if (event.key === 'Home') change(min)
      else if (event.key === 'End') change(max)
      else if (event.key === 'ArrowLeft') change(width - 16 * direction)
      else if (event.key === 'ArrowRight') change(width + 16 * direction)
      else if (event.key === 'Enter' && (onToggle ?? onReset)) (onToggle ?? onReset)?.()
      else return
      event.preventDefault(); event.stopPropagation()
    }}
    onDoubleClick={onReset}
    onPointerDown={event => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.focus()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { pointer: event.pointerId, x: event.clientX, width }
    }}
    onPointerMove={event => {
      const start = drag.current
      if (start?.pointer === event.pointerId) change(start.width + (event.clientX - start.x) * direction)
    }}
    onPointerUp={event => {
      if (drag.current?.pointer !== event.pointerId) return
      drag.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    }}
    onPointerCancel={() => { drag.current = null }}
    onLostPointerCapture={() => { drag.current = null }} />
}
