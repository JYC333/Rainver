import { AlertTriangle, Ban, CheckCircle2, ChevronRight, CircleAlert, Clock, Loader2, Users } from 'lucide-react'
import type { RunTurn } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { useAttentionViewing } from '../agent_work/AgentAttentionProvider'
import { delegatedLine, delegatedState, isSettledDelegation, plainLine, type DelegatedRun, type DelegatedState } from './delegations'

const ICONS: Record<DelegatedState, typeof Clock> = {
  queued: Clock, working: Loader2, waiting: Clock, attention: CircleAlert, stopping: Loader2,
  done: CheckCircle2, failed: AlertTriangle, stopped: Ban,
}
const TONES: Partial<Record<DelegatedState, string>> = { attention: 'text-warning', done: 'text-success', failed: 'text-destructive', working: 'text-primary' }

/** A delegated Agent's state, in words beside its icon. */
export function DelegatedStateLabel({ state, className }: { state: DelegatedState; className?: string }) {
  const { t } = useAppTranslation()
  const Icon = ICONS[state]
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground', className)}>
      <Icon aria-hidden className={cn('size-3.5 shrink-0', TONES[state], (state === 'working' || state === 'stopping') && 'animate-spin motion-reduce:animate-none')} />
      {t(`conversation_ui.delegation.state.${state}`)}
    </span>
  )
}

export interface DelegationRow {
  run: DelegatedRun
  turn?: RunTurn
  name: string
  /** The saved reply, when there is one. */
  reply?: string
  failure?: { error_code?: string | null; detail?: string | null }
}

/**
 * The work one turn handed to other Agents, kept where it was handed over: a
 * row each, with its state and conclusion. A row opens that Agent's whole
 * process beside the conversation. Once everything ended the rows close up.
 */
export function DelegationCard({ delegator, rows, openRunId, onOpen, sessionId, spaceId }: {
  delegator?: string
  rows: readonly DelegationRow[]
  openRunId?: string | null
  onOpen: (runId: string) => void
  sessionId: string | null
  spaceId?: string
}) {
  const { t } = useAppTranslation()
  // The row tells how the work ended, so an ended turn without a reply has been seen here.
  useAttentionViewing(spaceId, sessionId, {
    ready: true,
    results: rows.flatMap(row => row.turn?.result_version ? [{ run_id: row.run.id, ...row.turn.result_version }] : []),
  })
  const states = rows.map(row => delegatedState(row.run, row.turn))
  const ended = states.filter(isSettledDelegation).length
  const settled = ended === rows.length
  const failed = states.filter(state => state === 'failed').length
  return (
    <section data-testid="delegation-card" data-settled={settled || undefined}
      aria-label={t('conversation_ui.delegation.title', { name: delegator ?? t('conversation_ui.surface.agent'), count: rows.length })}
      className="w-full min-w-0 max-w-3xl overflow-hidden rounded-lg border border-border bg-card">
      <header className={cn('flex min-w-0 items-center gap-2 border-b border-border bg-muted/30 px-3 text-xs text-muted-foreground', settled ? 'py-1' : 'py-1.5')}>
        <Users aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate font-medium">
          {t('conversation_ui.delegation.title', { name: delegator ?? t('conversation_ui.surface.agent'), count: rows.length })}
        </span>
        <span className="ml-auto shrink-0" role="status">
          {settled ? t(failed ? 'conversation_ui.delegation.ended_failed' : 'conversation_ui.delegation.ended', { count: failed })
            : t('conversation_ui.delegation.progress', { ended, total: rows.length })}
        </span>
      </header>
      <ul className="divide-y divide-border">
        {rows.map((row, index) => {
          const state = states[index]!
          const task = plainLine(row.run.instruction ?? row.run.prompt)
          const line = delegatedLine(t, row.run, row.turn, row.reply, row.failure)
          const open = openRunId === row.run.id
          return (
            <li key={row.run.id}>
              <button type="button" data-delegated-run={row.run.id} data-state={state} aria-pressed={open}
                aria-label={t('conversation_ui.delegation.open', { name: row.name })}
                aria-describedby={`delegated-${row.run.id}`}
                onClick={() => onOpen(row.run.id)}
                className={cn('flex w-full min-w-0 items-center gap-2 px-3 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11',
                  settled ? 'py-1.5' : 'py-2', open && 'bg-accent/50')}>
                <span id={`delegated-${row.run.id}`} className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="max-w-[45%] shrink-0 truncate text-sm font-medium text-foreground">{row.name}</span>
                    <DelegatedStateLabel state={state} />
                    {settled && line && <span className="min-w-0 truncate text-xs text-muted-foreground max-md:hidden">{line}</span>}
                  </span>
                  {!settled && task && <span className="block truncate text-xs text-muted-foreground">{task}</span>}
                  {line && <span className={cn('block truncate text-xs', settled && 'md:hidden', state === 'failed' ? 'text-destructive' : 'text-foreground/80')}>{line}</span>}
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
