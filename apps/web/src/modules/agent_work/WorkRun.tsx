import { useEffect, useState } from 'react'
import { StatusBadge } from '../../components/ui/badge'
import { runsApi } from '../../api/client'
import type { RunTurn } from '../../types/api'
import { ConversationTurn } from '../conversation/ConversationTurn'
import { ConversationRunControls } from '../conversation/ConversationRunControls'
import { useConversationScope } from '../conversation/ConversationScope'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { useSpace } from '../../contexts/SpaceContext'
import { useRunAccess, useShownRun, useShownRuns } from '../runs/shownRuns'
import { RunPluginDataPanel } from '../runs/RunPluginDataPanel'
import { WorkOptions } from '../runs/WorkOptions'
import { WorkOutputs } from '../runs/WorkOutputs'
import { failureKind } from './useAgentWorkList'
import { formatWorkDuration } from './formatWorkDuration'

/** A line that stands where the result would. */
const ALONE = 'border-t border-border px-3 py-2'

type WorkRunProps = {
  runId: string; revision: object
  /** The Turn read for this very revision is on the screen. An earlier one kept there meanwhile is not reported again. */
  onTurn: (runId: string, turn: RunTurn) => void
  /** The current read failed, so nothing of this result is on the screen. */
  onUnavailable: () => void
  onDecision: (runId: string, authorizationIds: string[]) => void
  onChanged: () => void
}

/**
 * The current result of a work without a reply conversation: its Turn, existing controls and outputs. The Run is the
 * page's (`ShownRuns`), so its state here follows a command, a poll of its controls or its own read at once. The Turn,
 * which is what confirms a result as read, is the one read for the revision and may arrive later. A Run or Turn this
 * viewer is refused takes the whole result with it, and nothing read under another access is shown.
 */
export function WorkRun(props: WorkRunProps) {
  const access = useRunAccess(useShownRuns(useConversationScope()), props.runId)
  return access ? <ReadableWorkRun {...props} access={access} /> : <Unavailable kind="denied" className={ALONE} onShown={props.onUnavailable} />
}

function Unavailable({ kind, className, onShown }: { kind: string; className?: string; onShown: () => void }) {
  const { t } = useAppTranslation()
  useEffect(() => { onShown() }, [onShown])
  return <p role="alert" className={cn('text-xs text-destructive', className)}>{t(`agent_work.${kind}`)}</p>
}

function ReadableWorkRun({ runId, access, revision, onTurn, onUnavailable, onDecision, onChanged }: WorkRunProps & { /** The page's present access to the Run; the Turn shown is one read under it. */ access: AbortSignal }) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const { userId } = useSpace()
  const runs = useShownRuns(scope)
  const run = useShownRun(runs, runId)
  /** The Turn last read, or why it could not be; that of an earlier revision stays until the next one is answered. */
  const [read, setRead] = useState<{ access: AbortSignal; revision: object; turn: RunTurn | null; error: string | null } | null>(null)
  const data = read?.access === access ? read : null
  useEffect(() => {
    let active = true
    const landed = (turn: RunTurn | null, error: string | null) => { if (active && !access.aborted && !scope.signal?.aborted) setRead({ access, revision, turn, error }) }
    // One failed read is enough: the other's answer does not make this revision's result whole.
    const failed = (cause: unknown) => { landed(null, failureKind(cause)); active = false }
    void runs.read(runId, scope).catch(failed)
    void runs.ask(runId, scope, within => runsApi.turn(runId, within), turn => landed(turn, null)).catch(failed)
    return () => { active = false }
  }, [runId, access, revision, scope, runs])
  const error = data?.error
  const turn = data?.turn
  const shown = run && data?.revision === revision ? turn : null
  useEffect(() => { if (shown) onTurn(runId, shown) }, [shown, onTurn, runId])
  if (error && !run) return <Unavailable kind={error} className={ALONE} onShown={onUnavailable} />
  if (!run) return <p role="status" className={cn('text-xs text-muted-foreground', ALONE)}>{t('agent_work.loading')}</p>
  const duration = run.started_at ? (Date.parse(run.ended_at ?? run.updated_at) - Date.parse(run.started_at)) / 1000 : null
  return <section className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><StatusBadge status={run.status} label={t(`agent_work.status.${run.status}`)} /><span>{formatDateTime(run.started_at)}{duration !== null && <> · {t('agent_work.duration', { value: formatWorkDuration(Math.max(0, duration)) })}</>}</span></p>
    {turn ? <ConversationTurn turn={turn} />
      : error ? <Unavailable kind={error} onShown={onUnavailable} />
      : <p role="status" className="text-xs text-muted-foreground">{t('agent_work.loading')}</p>}
    <ConversationRunControls runId={runId} run={run} projectId={run.project_id} onChanged={onChanged} onDecisionDisplayed={onDecision} />
    {turn && <>
      <WorkOutputs runId={runId} refresh={run.status} />
      <RunPluginDataPanel run={run} currentUserId={userId} />
      <WorkOptions run={run} />
    </>}
  </section>
}
