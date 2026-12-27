import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PANEL_DIVIDER, PanelResizeHandle } from '../../components/ui/panel-resize-handle'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

const DEFAULT_WIDTH = 280
const MIN_WIDTH = 200
const MAX_WIDTH = 480
/** What the open note or list keeps beside the tree. */
const BODY_MIN = 480
/** A layout preference of this browser, kept across logout (sessionResidue's keep-list). */
const STORAGE_KEY = 'rainver:notes-tree-width'

function readWidth(): number | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    return typeof saved === 'number' && Number.isFinite(saved) ? saved : null
  } catch { return null }
}

/**
 * The notes tree's docked column and its divider. The shown width is the
 * remembered one clamped to the room there is now, so a narrow window or the
 * assistant shrinks the column without forgetting the preference. It owns the
 * width, so dragging does not render the tree or the editor again. notes.css
 * decides when the column gives way to the compact folder strip.
 */
export function NotesTreePane({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  const { t } = useAppTranslation()
  const pane = useRef<HTMLElement>(null)
  const [preferred, setPreferred] = useState(readWidth)
  const [room, setRoom] = useState(MAX_WIDTH)
  useLayoutEffect(() => {
    const frame = pane.current?.parentElement
    if (!frame || typeof ResizeObserver === 'undefined') return
    const assistant = frame.querySelector<HTMLElement>(':scope > .notes-assistant')
    const measure = () => {
      if (frame.clientWidth > 0) setRoom(frame.clientWidth - (assistant?.offsetWidth ?? 0) - BODY_MIN)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    if (assistant) observer.observe(assistant)
    return () => observer.disconnect()
  }, [])
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(room)))
  const width = Math.max(MIN_WIDTH, Math.min(max, preferred ?? DEFAULT_WIDTH))
  const change = (next: number | null) => {
    setPreferred(next)
    try {
      if (next === null) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch { /* Storage is optional. */ }
  }
  return <aside ref={pane} id="notes-tree" aria-label="Notes organization" style={{ width }}
    className={cn('shrink-0 bg-card/40', hidden ? 'hidden' : 'hidden md:flex')}>
    <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-2">{children}</div>
    <PanelResizeHandle label={t('knowledge_ui.tree.resize')} hint={t('knowledge_ui.tree.resize_hint')} controls="notes-tree"
      width={width} min={MIN_WIDTH} max={max} side="left" onChange={change} onReset={() => change(null)} className={PANEL_DIVIDER} />
  </aside>
}
