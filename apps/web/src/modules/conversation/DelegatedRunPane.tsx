import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, X } from 'lucide-react'
import type { Run, RunTurn } from '../../types/api'
import { Conversation, ConversationContent, ConversationScrollButton, ConversationWorkOpen } from '../../components/ai-elements/conversation'
import { Button } from '../../components/ui/button'
import { PANEL_DIVIDER, PanelResizeHandle } from '../../components/ui/panel-resize-handle'
import { useAppTranslation } from '../../i18n'
import { ConversationUserText } from './ConversationDraftEditor'
import { DelegatedStateLabel } from './DelegationCard'
import { delegatedState } from './delegations'

const PANE_MIN = 320
const PANE_MAX = 960
/** What the conversation beside the pane keeps for its text and composer. */
const CONVERSATION_MIN = 420
const DEFAULT_SHARE = 0.45
const STORAGE_KEY = 'rainver:delegated-pane-width'

function storedWidth(): number | null {
  try {
    const value = Number(localStorage.getItem(STORAGE_KEY))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch { return null }
}

/**
 * Whether the pane stands beside the conversation or covers it, by the room
 * the conversation itself has here rather than by the window, and the width
 * the person dragged it to, remembered in this browser.
 */
export function useDelegatedPaneLayout() {
  const [frame, setFrame] = useState<HTMLElement | null>(null)
  const [frameWidth, setFrameWidth] = useState(0)
  const [preferred, setPreferred] = useState(storedWidth)
  useLayoutEffect(() => {
    if (!frame || typeof ResizeObserver === 'undefined') return
    const measure = () => setFrameWidth(frame.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [frame])
  const max = Math.max(PANE_MIN, Math.min(PANE_MAX, frameWidth - CONVERSATION_MIN - 1))
  const setWidth = useCallback((value: number | null) => {
    setPreferred(value)
    try {
      if (value === null) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, String(value))
    } catch { /* Storage is optional. */ }
  }, [])
  return {
    frameRef: setFrame,
    beside: frameWidth >= PANE_MIN + CONVERSATION_MIN + 1,
    width: Math.max(PANE_MIN, Math.min(max, preferred ?? Math.round(frameWidth * DEFAULT_SHARE))),
    min: PANE_MIN, max, setWidth,
  }
}

/** One delegated Agent's whole process, to read and to stop; the conversation keeps the only composer. */
export function DelegatedRunPane({ run, turn, name, delegatedBy, layout, onClose, children }: {
  run: Run
  turn?: RunTurn
  name: string
  delegatedBy?: string
  layout: ReturnType<typeof useDelegatedPaneLayout>
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useAppTranslation()
  const close = useRef<HTMLButtonElement>(null)
  const { beside } = layout
  // Covering the conversation takes its place, so focus comes along; beside it, focus stays on the row.
  useEffect(() => { if (!beside) close.current?.focus({ preventScroll: true }) }, [beside, run.id])
  const task = run.instruction ?? run.prompt
  return <>
    {beside && <PanelResizeHandle side="right" label={t('conversation_ui.delegation.resize')} controls="delegated-run-pane"
      width={layout.width} min={layout.min} max={layout.max} onChange={layout.setWidth} onReset={() => layout.setWidth(null)} className={PANEL_DIVIDER} />}
    <aside id="delegated-run-pane" data-testid="delegated-run-pane" data-layout={beside ? 'beside' : 'cover'}
      aria-label={t('conversation_ui.delegation.pane', { name })}
      style={beside ? { width: layout.width } : undefined}
      onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); onClose() } }}
      className={beside ? 'flex min-h-0 shrink-0 flex-col bg-card' : 'absolute inset-0 z-20 flex min-h-0 flex-col bg-card'}>
      <header className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        {!beside && <Button ref={close} type="button" size="sm" variant="ghost" className="-ml-2 max-md:min-h-11" onClick={onClose}>
          <ArrowLeft className="size-4" />{t('conversation_ui.delegation.back')}
        </Button>}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{name}</p>
          {delegatedBy && <p className="truncate text-[11px] text-muted-foreground">{t('conversation_ui.surface.delegated_by', { name: delegatedBy })}</p>}
        </div>
        <DelegatedStateLabel state={delegatedState(run, turn)} />
        {beside && <Button ref={close} type="button" size="icon-sm" variant="ghost" aria-label={t('conversation_ui.delegation.close')} onClick={onClose}>
          <X className="size-4" />
        </Button>}
      </header>
      <ConversationWorkOpen.Provider value>
        <Conversation key={run.id} className="min-h-0 flex-1" initial="instant" aria-label={t('conversation_ui.delegation.pane', { name })}
          data-conversation-transcript={undefined}>
          <ConversationContent scrollClassName="overscroll-y-contain" data-conversation-content={undefined} className="gap-3 px-3 py-3">
            {task && <div className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2">
              <p className="mb-1 text-[11px] font-medium text-muted-foreground">{t('conversation_ui.delegation.task')}</p>
              <ConversationUserText text={task} />
            </div>}
            {children}
          </ConversationContent>
          <ConversationScrollButton className="absolute bottom-3 left-1/2 -translate-x-1/2" />
        </Conversation>
      </ConversationWorkOpen.Provider>
    </aside>
  </>
}
