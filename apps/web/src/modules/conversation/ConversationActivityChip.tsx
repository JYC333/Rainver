import { AlertCircle, CirclePause, Loader2, Square } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { Button } from '../../components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip'

export interface ActivityChipState {
  /** Full name with any ordinal; names the detail, the tag and its Stop. */
  label: string
  /** Visible name, which may truncate. */
  name: string
  /** Visible ordinal for repeated names (`#2`); never truncates. */
  ordinal?: string
  statusLabel: string
  /** Short visible status; empty for ordinary working/waiting, which the icon conveys. */
  shortStatus: string
  needsAttention: boolean
  idle: boolean
  stopping: boolean
  canControl: boolean
  viewOnly: boolean
  error?: string
  notice?: string
}

export function ActivityStatusGlyph({ needsAttention, idle, className }: {
  needsAttention: boolean
  idle: boolean
  className?: string
}) {
  if (needsAttention) return <AlertCircle className={cn('size-3.5 shrink-0 text-warning', className)} aria-hidden="true" />
  if (idle) return <CirclePause className={cn('size-3.5 shrink-0 text-muted-foreground', className)} aria-hidden="true" />
  return <Loader2 className={cn('size-3.5 shrink-0 animate-spin text-primary', className)} aria-hidden="true" />
}

const HOVER_OPEN_MS = 250
const HOVER_CLOSE_MS = 150

/**
 * One active Run in the activity strip: a light tag with its status icon and
 * name, whose detail opens on hover, keyboard or tap, plus an optional
 * one-click Stop for exactly that Run.
 */
export function ConversationActivityChip({ runId, state, onStop }: {
  runId: string
  state: ActivityChipState
  onStop: () => void
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  // True while the detail is shown only because a mouse hovers the tag or its card.
  const hoverOpenRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Whether closing may return focus to the tag: only when the person opened it by
  // click, tap or keyboard. Hover alone must never take focus from, e.g., the composer.
  const restoreFocusRef = useRef(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const clearTimer = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }
  useEffect(() => clearTimer, [])

  const hoverEnter = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    clearTimer()
    if (open) return
    timerRef.current = setTimeout(() => {
      hoverOpenRef.current = true
      restoreFocusRef.current = false
      setOpen(true)
    }, HOVER_OPEN_MS)
  }
  const hoverLeave = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    clearTimer()
    if (!hoverOpenRef.current) return
    timerRef.current = setTimeout(() => {
      hoverOpenRef.current = false
      setOpen(false)
    }, HOVER_CLOSE_MS)
  }

  const detailNameId = useId()
  const stopName = t('conversation_ui.activity.stop_item', { name: state.label })
  // One spoken name: the full label and full status, never the short word as well.
  const chipName = state.statusLabel ? `${state.label} · ${state.statusLabel}` : state.label
  return (
    <li
      data-activity-run-id={runId}
      className={cn(
        'inline-flex h-[var(--activity-row)] min-w-0 max-w-full items-center rounded-md',
        state.needsAttention ? 'bg-warning/10' : 'bg-muted',
      )}
    >
      <Popover open={open} onOpenChange={next => {
        clearTimer()
        hoverOpenRef.current = false
        if (next) restoreFocusRef.current = true
        setOpen(next)
      }}>
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            data-activity-chip=""
            aria-label={chipName}
            className={cn(
              'inline-flex h-full min-w-0 items-center gap-1.5 rounded-md pl-1.5 text-xs text-foreground transition-colors',
              'hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring cursor-pointer',
              state.canControl ? 'pr-1' : 'pr-2',
            )}
            onPointerEnter={hoverEnter}
            onPointerLeave={hoverLeave}
            onClick={event => {
              clearTimer()
              // A click on a hover-opened detail pins it instead of toggling it closed.
              if (open && hoverOpenRef.current) {
                hoverOpenRef.current = false
                restoreFocusRef.current = true
                event.preventDefault()
              }
            }}
          >
            <ActivityStatusGlyph needsAttention={state.needsAttention} idle={state.idle} />
            <span data-activity-name="" className="min-w-0 max-w-[16rem] truncate">{state.name}</span>
            {state.ordinal && <span data-activity-ordinal="" className="-ml-0.5 shrink-0 whitespace-nowrap tabular-nums">{state.ordinal}</span>}
            {state.shortStatus ? (
              // In a narrow strip the icon keeps the state visible; the words stay in the detail and the name.
              <span data-activity-short-status="" className={cn('shrink-0 whitespace-nowrap @max-[360px]:hidden', state.needsAttention ? 'text-warning' : 'text-muted-foreground')}>
                · {state.shortStatus}
              </span>
            ) : null}
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          data-activity-detail=""
          aria-labelledby={detailNameId}
          className="w-auto min-w-[12rem] max-w-[min(22rem,calc(100vw-1.5rem))] space-y-1 p-2.5 text-xs"
          onOpenAutoFocus={event => event.preventDefault()}
          onCloseAutoFocus={event => {
            // Keep focus wherever the person placed it after a hover-only detail, or
            // when it has since moved to another control; otherwise return to the tag.
            const active = document.activeElement
            const movedAway = active && active !== document.body && active !== triggerRef.current
            if (!restoreFocusRef.current || movedAway) event.preventDefault()
            restoreFocusRef.current = false
          }}
          onPointerEnter={event => { if (event.pointerType === 'mouse') clearTimer() }}
          onPointerLeave={hoverLeave}
        >
          <p id={detailNameId} className="break-words font-medium text-foreground [overflow-wrap:anywhere]">{state.label}</p>
          <p className={cn('flex items-start gap-1.5 break-words', state.needsAttention ? 'text-warning' : 'text-muted-foreground')}>
            <ActivityStatusGlyph needsAttention={state.needsAttention} idle={state.idle} className="mt-px" />
            <span className="min-w-0">{state.statusLabel}</span>
          </p>
          {state.viewOnly && <p className="text-muted-foreground">{t('conversation_ui.activity.no_control')}</p>}
          {state.error && <p className="break-words text-destructive">{state.error}</p>}
          {!state.error && state.notice && <p className="break-words text-muted-foreground">{state.notice}</p>}
        </PopoverContent>
      </Popover>
      {state.canControl && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-activity-stop=""
              aria-label={stopName}
              disabled={state.stopping}
              onClick={onStop}
              className="mr-0.5 size-6 shrink-0 rounded-sm text-foreground/70 hover:bg-foreground/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:mr-0 pointer-coarse:ml-1 pointer-coarse:h-full pointer-coarse:w-[44px] pointer-coarse:border-l pointer-coarse:border-border/60"
            >
              {state.stopping
                ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                : <Square className="size-2.5 fill-current" aria-hidden="true" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">{state.stopping ? t('conversation_ui.run.stopping') : stopName}</TooltipContent>
        </Tooltip>
      )}
    </li>
  )
}
