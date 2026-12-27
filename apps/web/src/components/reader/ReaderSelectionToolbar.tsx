import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Bookmark, Copy, Highlighter, MessageSquare, NotebookPen, Quote } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { SelectionRect } from '../../components/editor/ReadOnlyTiptapReader'
import { useReaderShortcuts } from './readerShortcuts'
import type { ReaderAnnotationType } from './readerModel'

interface ReaderSelectionToolbarProps {
  selectionRect: SelectionRect | null
  pending: boolean
  onAction: (type: ReaderAnnotationType) => void
  onPressChange?: (pressed: boolean) => void
  /** Copies the selected text as shown (no annotation is made). */
  onCopy?: () => void
  onSaveExcerpt?: () => void
}

const ACTIONS: { type: ReaderAnnotationType; label: string; Icon: typeof Highlighter }[] = [
  { type: 'highlight', label: 'reading.actionHighlight', Icon: Highlighter },
  { type: 'comment', label: 'reading.actionComment', Icon: MessageSquare },
  { type: 'excerpt', label: 'reading.actionExcerpt', Icon: Quote },
  { type: 'bookmark', label: 'reading.actionBookmark', Icon: Bookmark },
]

/** Its five buttons, with a sixth on request. On a coarse pointer each is 44px (index.css). */
const toolbarWidth = (coarse: boolean, extraAction: boolean) => coarse ? 5 * 44 + 16 + (extraAction ? 44 : 0) : 204 + (extraAction ? 36 : 0)
/** One row of buttons with its frame, until the toolbar has been measured. */
const TOOLBAR_HEIGHT = 48
const EDGE_GAP = 8

export const coarsePointer = () => window.matchMedia?.('(pointer: coarse)').matches === true

function hasUsableRect(rect: SelectionRect | null): rect is SelectionRect {
  return rect != null && (rect.width > 0 || rect.height > 0)
}

/** The visible part of the page: the visual viewport when the browser has one (zoom, soft keyboard). */
function visibleBounds() {
  const viewport = window.visualViewport
  return viewport
    ? { top: viewport.offsetTop, left: viewport.offsetLeft, width: viewport.width, height: viewport.height }
    : { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight }
}

/**
 * Beside the selection without covering it, clamped to the visible viewport.
 * Touch browsers draw their own copy menu above a selection, so on a coarse
 * pointer the toolbar prefers the space below. Null means no position keeps
 * the selection uncovered; the toolbar then docks instead.
 */
export function floatingToolbarStyle(rect: SelectionRect, width: number, bounds = visibleBounds(), preferBelow = coarsePointer(), height = TOOLBAR_HEIGHT): CSSProperties | null {
  const minTop = bounds.top + EDGE_GAP
  const maxTop = bounds.top + bounds.height - height - EDGE_GAP
  const above = rect.top - height - EDGE_GAP
  const below = rect.bottom + EDGE_GAP
  const fitsAbove = above >= minTop
  const fitsBelow = below <= maxTop
  const top = preferBelow ? (fitsBelow ? below : fitsAbove ? above : null) : (fitsAbove ? above : fitsBelow ? below : null)
  if (top === null) return null
  const center = rect.left + rect.width / 2
  const minLeft = bounds.left + EDGE_GAP
  const maxLeft = Math.max(minLeft, bounds.left + bounds.width - width - EDGE_GAP)
  const left = Math.min(Math.max(center - width / 2, minLeft), maxLeft)
  return { top, left }
}

/** What a reader offers for the selected text: beside it, or docked at the bottom while its place is unknown or no place is free. */
export function SelectionToolbar({ rect, width, onPressChange, children }: {
  rect: SelectionRect | null
  /** Its width as far as it is known before it is shown. */
  width: number
  /** True while a pointer is pressed on the toolbar, so a collapsing browser selection is not taken as "cleared". */
  onPressChange?: (pressed: boolean) => void
  children: ReactNode
}) {
  const { t } = useAppTranslation()
  const own = useRef<HTMLDivElement>(null), [size, setSize] = useState<{ width: number; height: number } | null>(null)
  // A note takes several lines, and no two languages take as many. Measured before it is painted.
  useLayoutEffect(() => {
    const { offsetWidth, offsetHeight } = own.current!
    if (offsetHeight && (size?.width !== offsetWidth || size.height !== offsetHeight)) setSize({ width: offsetWidth, height: offsetHeight })
  })
  const style = hasUsableRect(rect) ? floatingToolbarStyle(rect, size?.width ?? width, undefined, undefined, size?.height) : null
  const onKeyDown = (event: KeyboardEvent) => {
    const buttons = [...own.current!.querySelectorAll<HTMLButtonElement>('button:enabled')], at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const to = event.key === 'ArrowRight' ? (at + 1) % buttons.length : event.key === 'ArrowLeft' ? (at - 1 + buttons.length) % buttons.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : null
    if (at < 0 || to === null) return
    event.preventDefault(); buttons[to]!.focus()
  }
  useEffect(() => {
    if (!onPressChange) return
    // Release after the click that follows the press has run.
    const release = () => window.setTimeout(() => onPressChange(false), 0)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return () => {
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
      onPressChange(false)
    }
  }, [onPressChange])
  return <div ref={own} role="toolbar" aria-label={t('reading.annotateSelection')}
    className={cn('reader-selection-toolbar', style ? 'reader-selection-toolbar-floating' : 'reader-selection-toolbar-docked')}
    style={style ?? undefined} onKeyDown={onKeyDown}
    // Keep the browser selection alive while clicking toolbar buttons.
    onMouseDown={event => event.preventDefault()} onPointerDown={() => onPressChange?.(true)}>{children}</div>
}

export function ReaderSelectionToolbar({
  selectionRect,
  pending,
  onAction,
  onPressChange,
  onCopy,
  onSaveExcerpt,
}: ReaderSelectionToolbarProps) {
  const { t } = useAppTranslation()
  const { hint } = useReaderShortcuts()
  return (
    <SelectionToolbar rect={selectionRect} width={toolbarWidth(coarsePointer(), Boolean(onSaveExcerpt))} onPressChange={onPressChange}>
      {ACTIONS.map(({ type, label, Icon }) => (
        <Button
          key={type}
          variant="ghost"
          size="icon"
          className="size-9"
          disabled={pending}
          aria-label={t(label)}
          title={type === 'highlight' || type === 'comment' ? hint(t(label), type) : t(label)}
          onClick={() => onAction(type)}
        >
          <Icon className="size-4" />
        </Button>
      ))}
      {onSaveExcerpt && <Button variant="ghost" size="icon" className="size-9" disabled={pending}
        aria-label={t('knowledge_ui.inline_link.save_reader_excerpt')} title={t('knowledge_ui.inline_link.save_reader_excerpt')}
        onClick={onSaveExcerpt}><NotebookPen className="size-4" /></Button>}
      {onCopy && <Button variant="ghost" size="icon" className="size-9" aria-label={t('reading.copyQuote')} title={t('reading.copyQuote')} onClick={onCopy}>
        <Copy className="size-4" />
      </Button>}
    </SelectionToolbar>
  )
}
