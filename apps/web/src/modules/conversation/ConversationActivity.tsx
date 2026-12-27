import { RUN_TERMINAL_STATUS_VALUES } from '@rainver/protocol'
import { Square, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Run, RunTurn } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../../components/ui/tooltip'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'
import { RunQuotaRecoveryControls, runQuotaRecovery } from '../runs/RunQuotaRecoveryControls'
import { useShownRuns } from '../runs/shownRuns'
import { executeRunAction, lasts, runTenure, type RunTenure } from '../runs/useRunActions'
import { queuedRunLabel } from './queuedRunLabel'
import { useConversationScope } from './ConversationScope'
import { scopeIdentity } from './scopeIdentity'
import { ConversationActivityChip } from './ConversationActivityChip'
import { useActivityStripFit, useOverflowBelow } from './useActivityStripFit'

const HARD_TERMINAL_RUN_STATUSES = new Set<string>(RUN_TERMINAL_STATUS_VALUES)

interface ActivityItem {
  run: Run
  turn: RunTurn | undefined
  baseName: string
  /** Visible `#n` for repeated names, kept apart so truncating the name never hides it. */
  ordinal?: string
  displayLabel: string
  statusLabel: string
  shortStatus: string
  stopping: boolean
  quotaRecovery: ReturnType<typeof runQuotaRecovery>
  needsAttention: boolean
  idle: boolean
  canControl: boolean
}

/**
 * The Stop given to a Run last. It locks and is shown for that Run only while its tenure lasts, and an answer is noted
 * only while it is still the one given last: the same Run come back is another's to stop.
 */
interface GivenStop {
  readonly tenure: RunTenure
  /** `accepted` stays locked: what is shown of the Run may not have caught up. */
  readonly phase: 'out' | 'accepted' | 'failed'
  readonly error?: string
  readonly refreshError?: string
}
const NO_STOPS: ReadonlyMap<string, GivenStop> = new Map()
const locks = (stop: GivenStop | undefined) => stop !== undefined && stop.phase !== 'failed' && lasts(stop.tenure)

interface StopAllTarget {
  runId: string
  sessionId: string | null
  label: string
  parentRunId: string | null
  /** From when it was confirmed: one that left since is not stopped, also when it is back. */
  tenure: RunTenure
}

interface StopAllConfirmation {
  scopeKey: string
  targets: StopAllTarget[]
}

/** What became of a Stop All. It is told of the targets that are still there. */
interface BatchOutcome {
  accepted: readonly StopAllTarget[]
  failed: readonly { target: StopAllTarget; reason?: string }[]
  refreshFailed: readonly StopAllTarget[]
}

function hasRunStanding(run: Run, actionUserId?: string): boolean {
  return !actionUserId || run.owner_user_id === actionUserId || run.instructed_by_user_id === actionUserId
}

function belongsToSession(run: Run, sessionId?: string | null): boolean {
  return !sessionId || !run.session_id || run.session_id === sessionId
}

function isRunActiveForActivity(run: Run, turn: RunTurn | undefined, sessionId?: string | null): boolean {
  if (!belongsToSession(run, sessionId)) return false
  if (HARD_TERMINAL_RUN_STATUSES.has(run.status)) return false
  if (turn?.state === 'done' || turn?.state === 'failed') return false
  return true
}

function isStoppableTarget(
  run: Run,
  turn: RunTurn | undefined,
  allowCommands: boolean,
  actionUserId: string | undefined,
  sessionId: string | null | undefined,
  locked: boolean,
): boolean {
  if (!allowCommands) return false
  if (!isRunActiveForActivity(run, turn, sessionId)) return false
  if (!hasRunStanding(run, actionUserId)) return false
  return run.status !== 'cancelling' && !locked
}

function formatTargetList(
  labels: string[],
  locale: string,
  moreLabel: (count: number) => string,
): string {
  const maxVisible = 6
  const parts = labels.length > maxVisible
    ? [...labels.slice(0, maxVisible), moreLabel(labels.length - maxVisible)]
    : labels
  if (parts.length <= 1) return parts[0] ?? ''
  if (typeof Intl !== 'undefined') {
    const ListFormatCtor = (Intl as unknown as {
      ListFormat?: new (locale: string, options: { style: 'long'; type: 'conjunction' }) => { format(list: string[]): string }
    }).ListFormat
    if (typeof ListFormatCtor === 'function') {
      try {
        return new ListFormatCtor(locale, { style: 'long', type: 'conjunction' }).format(parts)
      } catch {
        // Fall through to plain comma separation if the runtime lacks this locale.
      }
    }
  }
  return parts.join(', ')
}

/**
 * Stop parent/coordinator Runs before their delegated children so cancelling a
 * child cannot wake a waiting coordinator that is also part of the confirmed stop.
 */
function orderStopWaves(targets: readonly StopAllTarget[]): StopAllTarget[][] {
  const remaining = new Map(targets.map(target => [target.runId, target]))
  const waves: StopAllTarget[][] = []
  while (remaining.size > 0) {
    const wave: StopAllTarget[] = []
    for (const target of remaining.values()) {
      if (!target.parentRunId || !remaining.has(target.parentRunId)) wave.push(target)
    }
    if (wave.length === 0) {
      waves.push([...remaining.values()])
      break
    }
    waves.push(wave)
    for (const target of wave) remaining.delete(target.runId)
  }
  return waves
}

/** Nothing to say when all went well, or when those it went wrong for are not there any more. */
function describeBatch(outcome: BatchOutcome, locale: string, t: ReturnType<typeof useAppTranslation>['t']): { kind: 'error' | 'status'; message: string } | null {
  const succeeded = outcome.accepted.filter(target => lasts(target.tenure)).length
  const failed = outcome.failed.filter(({ target }) => lasts(target.tenure))
  const refreshFailed = outcome.refreshFailed.filter(target => lasts(target.tenure))
  const names = (targets: readonly StopAllTarget[]) =>
    formatTargetList(targets.map(target => target.label), locale, count => t('conversation_ui.activity.confirm_more', { count }))
  if (failed.length > 0) {
    const said = { failed: failed.length, targets: names(failed.map(({ target }) => target)), reason: failed[0]!.reason }
    return {
      kind: 'error',
      message: succeeded === 0 ? t('conversation_ui.activity.all_stop_failed', said)
        : refreshFailed.length > 0 ? t('conversation_ui.activity.partial_stop_and_refresh_failed', { ...said, succeeded, refreshFailed: refreshFailed.length })
        : t('conversation_ui.activity.partial_stop_failed', { ...said, succeeded }),
    }
  }
  if (refreshFailed.length === 0) return null
  return {
    kind: 'status',
    message: t('conversation_ui.activity.partial_refresh_failed', { succeeded, refreshFailed: refreshFailed.length, targets: names(refreshFailed) }),
  }
}

/** A compact, persistent companion to the chronological Room/Project transcript. */
export function ConversationActivity({ runs, turns, agentName, onChanged, standing, allowCommands = true, sessionId }: {
  runs: Run[]
  turns: Record<string, RunTurn>
  agentName: (runId: string) => string | undefined
  onChanged?: (run: Run) => void
  /** How long a Run is the conversation's (`ConversationWindow.standing`), which a Stop and all that is said of it goes by. */
  standing?: (runId: string) => AbortSignal | null
  allowCommands?: boolean
  sessionId?: string | null
}) {
  const { t, locale } = useAppTranslation()
  const scope = useConversationScope()
  const reportActivity = useLocalActivityReporter()
  const shownRuns = useShownRuns(scope)

  const [confirmState, setConfirmState] = useState<StopAllConfirmation | null>(null)
  const [stops, setStops] = useState(NO_STOPS)
  /** The targets of the Stop All that is out. */
  const [batch, setBatch] = useState<readonly StopAllTarget[] | null>(null)
  const [batchOutcome, setBatchOutcome] = useState<BatchOutcome | null>(null)

  const scopeKey = `${scopeIdentity(scope)}:${sessionId ?? ''}:${allowCommands}`
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  const generationRef = useRef(0)
  const activeControllersRef = useRef<Set<AbortController>>(new Set())
  const stopsRef = useRef(NO_STOPS)
  const batchRef = useRef<readonly StopAllTarget[] | null>(null)
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const allowCommandsRef = useRef(allowCommands)
  allowCommandsRef.current = allowCommands
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const runsRef = useRef(runs)
  runsRef.current = runs
  const turnsRef = useRef(turns)
  turnsRef.current = turns

  // Abort in-flight stops and clear UI state on conversation/space/user/role/permission switch or unmount.
  useEffect(() => {
    setConfirmState(null)
    batchRef.current = null
    setBatch(null)
    stopsRef.current = NO_STOPS
    setStops(NO_STOPS)
    setBatchOutcome(null)
    return () => {
      generationRef.current += 1
      for (const controller of activeControllersRef.current) controller.abort()
      activeControllersRef.current.clear()
      stopsRef.current = NO_STOPS
      batchRef.current = null
    }
  }, [scopeKey, scope.signal])

  const changeStops = useCallback((change: (held: Map<string, GivenStop>) => void) => {
    const next = new Map(stopsRef.current)
    change(next)
    stopsRef.current = next
    setStops(next)
  }, [])
  /** Notes what came of the Stop given under this tenure; without anything, it is as if it had not been given. */
  const settleStop = useCallback((runId: string, tenure: RunTenure, came?: Omit<GivenStop, 'tenure'>) => {
    if (stopsRef.current.get(runId)?.tenure !== tenure) return
    changeStops(held => { if (came) held.set(runId, { ...came, tenure }); else held.delete(runId) })
  }, [changeStops])
  // What is drawn and offered goes by the Stops that still count, from the very render that ends one.
  const liveStops = [...stops.values()].every(stop => lasts(stop.tenure)) ? stops
    : new Map([...stops].filter(([, stop]) => lasts(stop.tenure)))
  useEffect(() => {
    if (liveStops !== stops) changeStops(held => { for (const [id, stop] of held) if (!lasts(stop.tenure)) held.delete(id) })
  })
  const stopAllBusy = batch !== null && batch.some(target => lasts(target.tenure))

  const items = useMemo<ActivityItem[]>(() => {
    const activeRuns = runs.filter(run => isRunActiveForActivity(run, turns[run.id], sessionId))
    const baseNames = activeRuns.map(run => agentName(run.id) ?? t('conversation_ui.surface.agent'))
    const baseCounts = new Map<string, number>()
    for (const name of baseNames) baseCounts.set(name, (baseCounts.get(name) ?? 0) + 1)
    const seenOrdinal = new Map<string, number>()

    return activeRuns.map((run, index) => {
      const baseName = baseNames[index]!
      let displayLabel = baseName
      let ordinal: string | undefined
      if ((baseCounts.get(baseName) ?? 0) > 1) {
        const next = (seenOrdinal.get(baseName) ?? 0) + 1
        seenOrdinal.set(baseName, next)
        displayLabel = t('conversation_ui.activity.item_ordinal', { name: baseName, n: next })
        ordinal = t('conversation_ui.activity.item_ordinal_suffix', { n: next })
      }
      const turn = turns[run.id]
      const quotaRecovery = runQuotaRecovery(run)
      const blocked = turn?.state === 'blocked' || run.status === 'waiting_for_review'
      const needsAttention = Boolean(quotaRecovery)
        || run.status === 'waiting_for_review'
        || turn?.blocked_on === 'authorization'
        || turn?.blocked_on === 'run_decision'
        || turn?.blocked_on === 'quota'
      const idle = blocked || run.status === 'queued' || run.status === 'waiting_for_dependency'
      const stopping = run.status === 'cancelling' || locks(liveStops.get(run.id))
      const statusLabel = stopping ? t('conversation_ui.run.stopping')
        : quotaRecovery ? t(quotaRecovery.turn_busy ? 'conversation_ui.run.quota_turn_busy'
          : quotaRecovery.auto_continue ? 'conversation_ui.run.quota_waiting' : 'conversation_ui.run.quota_paused')
        : turn?.blocked_on === 'quota' ? t('conversation_ui.turn.blocked_quota')
        : run.status === 'queued' ? t(queuedRunLabel(turn))
        : run.status === 'waiting_for_dependency' ? t('conversation_ui.surface.waiting_agents')
        : blocked ? t(turn?.blocked_on === 'authorization' ? 'conversation_ui.turn.blocked_authorization'
          : turn?.blocked_on === 'workspace' ? 'conversation_ui.turn.blocked_workspace' : 'conversation_ui.turn.blocked_decision')
        : t('conversation_ui.turn.working')
      const shortStatus = stopping ? t('conversation_ui.run.stopping')
        : quotaRecovery ? t(quotaRecovery.turn_busy ? 'conversation_ui.activity.short_quota_busy' : 'conversation_ui.activity.short_quota')
        : turn?.blocked_on === 'quota' ? t('conversation_ui.activity.short_quota')
        : turn?.blocked_on === 'authorization' ? t('conversation_ui.activity.short_approval')
        : turn?.blocked_on === 'run_decision' || run.status === 'waiting_for_review' ? t('conversation_ui.activity.short_decision')
        : ''
      const canControl = allowCommands && belongsToSession(run, sessionId) && hasRunStanding(run, scope.actionUserId)
      return { run, turn, baseName, ordinal, displayLabel, statusLabel, shortStatus, stopping, quotaRecovery, needsAttention, idle, canControl }
    })
  }, [runs, turns, sessionId, agentName, t, allowCommands, scope.actionUserId, liveStops])

  const fit = useActivityStripFit()
  const listRef = useRef<HTMLUListElement>(null)
  const noticesRef = useRef<HTMLDivElement>(null)
  const listOverflows = useOverflowBelow(listRef, `${items.length}:${fit.rows}`)
  const batchFeedback = batchOutcome && describeBatch(batchOutcome, locale, t)
  const noticeKey = `${[...liveStops.values()].filter(stop => stop.error || stop.refreshError).length}:${batchFeedback?.message ?? ''}:${items.filter(item => item.quotaRecovery).length}:${fit.maxHeight}`
  const noticesOverflow = useOverflowBelow(noticesRef, noticeKey)

  const itemsById = useMemo(() => new Map(items.map(item => [item.run.id, item])), [items])

  // Close a pending Stop All confirmation once active work collapses to <= 1 item,
  // and clear stale errors and accepted-stop locks when all active work ends.
  useEffect(() => {
    if (items.length <= 1) {
      if (confirmState) setConfirmState(null)
    }
    if (items.length === 0) {
      changeStops(held => { for (const [id, stop] of held) if (stop.phase !== 'out') held.delete(id) })
      setBatchOutcome(null)
    }
  }, [items.length, confirmState, changeStops])

  const controllableItems = useMemo(() => items.filter(item => item.canControl), [items])
  const stoppableItems = useMemo(
    () => items.filter(item => isStoppableTarget(item.run, item.turn, allowCommands, scope.actionUserId, sessionId, locks(liveStops.get(item.run.id)))),
    [items, allowCommands, scope.actionUserId, sessionId, liveStops],
  )
  // Intersect frozen confirmed targets with current eligible state (never adds newly arrived runs).
  const liveConfirmedTargets = !confirmState || confirmState.scopeKey !== scopeKey ? []
    : confirmState.targets.filter(({ runId, tenure }) => {
      const current = itemsById.get(runId)
      return current && lasts(tenure)
        && isStoppableTarget(current.run, current.turn, allowCommands, scope.actionUserId, sessionId, locks(liveStops.get(runId)))
    })

  useEffect(() => {
    if (confirmState && liveConfirmedTargets.length === 0) setConfirmState(null)
  }, [confirmState, liveConfirmedTargets.length])

  const stopOne = useCallback(async (runId: string) => {
    if (scopeRef.current.signal?.aborted) return
    const currentRun = runsRef.current.find(run => run.id === runId)
    const tenure = runTenure(shownRuns, runId, standing)
    if (!currentRun || !tenure) return
    if (!isStoppableTarget(
      currentRun,
      turnsRef.current[runId],
      allowCommandsRef.current,
      scopeRef.current.actionUserId,
      sessionIdRef.current,
      locks(stopsRef.current.get(runId)),
    )) return

    const token = generationRef.current
    const expectedScopeKey = scopeKeyRef.current
    const controller = new AbortController()
    activeControllersRef.current.add(controller)
    const options = { ...scopeRef.current, signal: mergeAbortSignals(scopeRef.current.signal, controller.signal) }
    const isCurrent = () => !options.signal?.aborted && generationRef.current === token && scopeKeyRef.current === expectedScopeKey

    changeStops(held => held.set(runId, { tenure, phase: 'out' }))
    setBatchOutcome(null)

    let came: Omit<GivenStop, 'tenure'> | undefined
    try {
      const { ok, error, refreshError } = await executeRunAction(
        shownRuns,
        runId,
        { kind: 'stop' },
        options,
        isCurrent,
        reportActivity,
        run => onChangedRef.current?.(run),
        tenure,
      )
      if (isCurrent()) came = { phase: ok ? 'accepted' : 'failed', error, refreshError }
    } finally {
      activeControllersRef.current.delete(controller)
      if (generationRef.current === token) settleStop(runId, tenure, came)
      controller.abort()
    }
  }, [changeStops, reportActivity, settleStop, shownRuns, standing])

  const openStopAllConfirm = useCallback(() => {
    if (batchRef.current?.some(target => lasts(target.tenure)) || stoppableItems.length === 0) return
    setConfirmState({
      scopeKey: scopeKeyRef.current,
      targets: stoppableItems.flatMap(item => {
        const tenure = runTenure(shownRuns, item.run.id, standing)
        return tenure ? [{
          runId: item.run.id,
          sessionId: item.run.session_id ?? null,
          label: item.displayLabel,
          parentRunId: item.run.parent_run_id ?? null,
          tenure,
        }] : []
      }),
    })
  }, [shownRuns, standing, stoppableItems])

  const executeConfirmedStopAll = useCallback(async () => {
    const snapshot = confirmState
    setConfirmState(null)
    if (!snapshot || batchRef.current?.some(target => lasts(target.tenure)) || scopeRef.current.signal?.aborted) return
    if (snapshot.scopeKey !== scopeKeyRef.current) return

    const selectLiveTargets = (targets: readonly StopAllTarget[]): StopAllTarget[] => {
      const liveRunsById = new Map(runsRef.current.map(run => [run.id, run]))
      return targets.filter(target => {
        const currentRun = liveRunsById.get(target.runId)
        if (!currentRun || !lasts(target.tenure)) return false
        if (target.sessionId && currentRun.session_id && currentRun.session_id !== target.sessionId) return false
        return isStoppableTarget(
          currentRun,
          turnsRef.current[target.runId],
          allowCommandsRef.current,
          scopeRef.current.actionUserId,
          sessionIdRef.current,
          // This batch's own lock keeps none of its later waves from being sent.
          stopsRef.current.get(target.runId)?.tenure !== target.tenure && locks(stopsRef.current.get(target.runId)),
        )
      })
    }

    // Re-validate each frozen confirmed target against live conversation, permission, and status state.
    const eligible = selectLiveTargets(snapshot.targets)
    if (eligible.length === 0) return

    const token = generationRef.current
    const expectedScopeKey = scopeKeyRef.current
    const controller = new AbortController()
    activeControllersRef.current.add(controller)
    const options = { ...scopeRef.current, signal: mergeAbortSignals(scopeRef.current.signal, controller.signal) }
    const isCurrent = () => !options.signal?.aborted && generationRef.current === token && scopeKeyRef.current === expectedScopeKey

    batchRef.current = eligible
    setBatch(eligible)
    setBatchOutcome(null)
    changeStops(held => { for (const { runId, tenure } of eligible) held.set(runId, { tenure, phase: 'out' }) })

    const came = new Map<StopAllTarget, Omit<GivenStop, 'tenure'>>()
    try {
      for (const wave of orderStopWaves(eligible)) {
        if (!isCurrent()) return
        // Re-validate every wave against live scope, runs, standing, and status right before sending.
        const waveTargets = selectLiveTargets(wave)
        for (const target of wave) if (!waveTargets.includes(target)) settleStop(target.runId, target.tenure)
        const results = await Promise.all(waveTargets.map(async target => ({
          target,
          outcome: await executeRunAction(
            shownRuns,
            target.runId,
            { kind: 'stop' },
            options,
            isCurrent,
            reportActivity,
            run => onChangedRef.current?.(run),
            target.tenure,
          ),
        })))
        if (!isCurrent()) return
        for (const { target, outcome: { ok, error, refreshError } } of results) {
          came.set(target, ok ? { phase: 'accepted', refreshError }
            : { phase: 'failed', error: error ?? t('conversation_ui.surface.queued_card.unknown_reason') })
        }
      }
      if (batchRef.current !== eligible) return
      const answered = [...came]
      setBatchOutcome({
        accepted: answered.flatMap(([target, { phase }]) => phase === 'accepted' ? [target] : []),
        failed: answered.flatMap(([target, { phase, error }]) => phase === 'failed' ? [{ target, reason: error }] : []),
        refreshFailed: answered.flatMap(([target, { refreshError }]) => refreshError ? [target] : []),
      })
    } finally {
      activeControllersRef.current.delete(controller)
      if (generationRef.current === token) {
        for (const target of eligible) settleStop(target.runId, target.tenure, came.get(target))
        // Once none of its targets is left another may have been given, which has its own.
        if (batchRef.current === eligible) {
          batchRef.current = null
          setBatch(null)
        }
      }
      controller.abort()
    }
  }, [changeStops, confirmState, reportActivity, settleStop, shownRuns, t])

  if (items.length === 0) return null

  const multiple = items.length > 1
  const restrictedControl = controllableItems.length > 0 && controllableItems.length < items.length
  const stopAllLabel = stopAllBusy || stoppableItems.length === 0
    ? t('conversation_ui.run.stopping')
    : restrictedControl
      ? t('conversation_ui.activity.stop_controllable', { count: stoppableItems.length })
      : t('conversation_ui.activity.stop_all')

  const confirmedNames = formatTargetList(
    liveConfirmedTargets.map(target => target.label),
    locale,
    count => t('conversation_ui.activity.confirm_more', { count }),
  )
  const unaffectedCount = Math.max(0, items.length - liveConfirmedTargets.length)
  const confirmTitle = unaffectedCount === 0
    ? t('conversation_ui.activity.confirm_all_title', { count: liveConfirmedTargets.length })
    : t('conversation_ui.activity.confirm_controllable_title', { count: liveConfirmedTargets.length })
  const confirmDescription = unaffectedCount > 0
    ? `${t('conversation_ui.activity.confirm_description', { targets: confirmedNames })} ${t('conversation_ui.activity.confirm_unaffected_note', { count: unaffectedCount })}`
    : t('conversation_ui.activity.confirm_description', { targets: confirmedNames })
  const confirmActionLabel = unaffectedCount === 0
    ? t('conversation_ui.activity.stop_all')
    : t('conversation_ui.activity.stop_controllable', { count: liveConfirmedTargets.length })

  const quotaItems = items.filter(item => item.quotaRecovery)
  const rowNotices = batchFeedback ? [] : items.flatMap(item => {
    const { error, refreshError } = liveStops.get(item.run.id) ?? {}
    if (!error && !refreshError) return []
    return [{ id: item.run.id, label: item.displayLabel, error, refreshError }]
  })
  const viewOnlyApplies = allowCommands && Boolean(scope.actionUserId)

  const compactStopLabel = restrictedControl && !stopAllBusy && stoppableItems.length > 0
    ? t('conversation_ui.activity.stop_controllable_compact', { count: stoppableItems.length, total: items.length })
    : null
  const hasNotices = quotaItems.length > 0 || Boolean(batchFeedback) || rowNotices.length > 0
  const overflowHint = <div aria-hidden="true" data-activity-overflow="" className="pointer-events-none absolute inset-x-0 bottom-0 h-3 bg-linear-to-t from-card to-transparent" />

  const stopAllButton = multiple && controllableItems.length > 0 ? (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      data-activity-stop-all=""
      aria-label={stopAllLabel}
      className="h-[var(--activity-row)] shrink-0 px-1.5 text-xs font-normal"
      disabled={stopAllBusy || stoppableItems.length === 0}
      onClick={openStopAllConfirm}
    >
      {compactStopLabel ? (
        <>
          <span className="@max-[480px]:hidden">{stopAllLabel}</span>
          {/* A narrow strip keeps the scope as stoppable/active; the name and tooltip say it in words. */}
          <span data-activity-stop-all-compact="" className="hidden items-center gap-1 tabular-nums @max-[480px]:inline-flex">
            <Square className="size-2.5 fill-current" aria-hidden="true" />
            {compactStopLabel}
          </span>
        </>
      ) : stopAllLabel}
    </Button>
  ) : null

  // Every active Run is its own light tag, wrapping as whole tags. The strip is
  // bounded by the visible viewport: three tag rows normally, fewer when short
  // (for example above a phone keyboard), with tags and notices each scrolling
  // in their own bounded region so the composer is never pushed away.
  return (
    <div
      role="status"
      aria-label={t('conversation_ui.surface.current_activity')}
      data-conversation-activity={multiple ? 'multi' : 'single'}
      data-activity-rows={fit.rows}
      style={{ maxHeight: `${fit.maxHeight}px`, '--activity-rows': fit.rows } as CSSProperties}
      className="@container flex shrink-0 flex-col gap-1.5 overflow-hidden border-t border-border bg-card px-3 py-0.5 text-xs [--activity-row:1.75rem] pointer-coarse:[--activity-row:30px] lg:pointer-coarse:[--activity-row:44px] lg:py-2"
    >
      <TooltipProvider delayDuration={300}>
        <div className="flex shrink-0 items-start gap-2">
          <div className="relative min-w-0 flex-1">
            <ul
              ref={listRef}
              data-activity-list=""
              className="flex flex-wrap gap-[var(--activity-gap)] overflow-y-auto overscroll-contain [--activity-gap:0.25rem] pointer-coarse:[--activity-gap:4px] lg:pointer-coarse:[--activity-gap:0.375rem] max-h-[calc(var(--activity-rows)_*_var(--activity-row)_+_(var(--activity-rows)_-_1)_*_var(--activity-gap))]"
            >
              {items.map(item => {
                const { error, refreshError } = liveStops.get(item.run.id) ?? {}
                return <ConversationActivityChip
                  key={item.run.id}
                  runId={item.run.id}
                  onStop={() => void stopOne(item.run.id)}
                  state={{
                    label: item.displayLabel,
                    name: item.baseName,
                    ordinal: item.ordinal,
                    statusLabel: item.statusLabel,
                    shortStatus: item.shortStatus,
                    needsAttention: item.needsAttention,
                    idle: item.idle,
                    stopping: item.stopping,
                    canControl: item.canControl,
                    viewOnly: !item.canControl && viewOnlyApplies,
                    error,
                    notice: refreshError
                      ? t('conversation_ui.activity.stop_refresh_failed', { message: refreshError })
                      : undefined,
                  }}
                />
              })}
            </ul>
            {listOverflows && overflowHint}
          </div>
          {stopAllButton && compactStopLabel ? (
            <Tooltip>
              <TooltipTrigger asChild>{stopAllButton}</TooltipTrigger>
              <TooltipContent side="top">{stopAllLabel}</TooltipContent>
            </Tooltip>
          ) : stopAllButton}
        </div>
      </TooltipProvider>

      {hasNotices && (
        <div className="relative flex min-h-0 flex-col">
          <div ref={noticesRef} data-activity-notices="" className="min-h-0 space-y-1.5 overflow-y-auto overscroll-contain">
            {quotaItems.map(item => (
              <div key={item.run.id} data-activity-quota="" className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {multiple && <span className="font-medium text-foreground break-words">{item.displayLabel}</span>}
                <RunQuotaRecoveryControls run={item.run} scope={scope} canControl={item.canControl} onChanged={onChanged} />
              </div>
            ))}

            {batchFeedback && (
              <div
                role={batchFeedback.kind === 'error' ? 'alert' : 'status'}
                data-activity-batch-feedback=""
                className={cn(
                  'flex items-start gap-2 border-t border-border/60 pt-1.5',
                  batchFeedback.kind === 'error' ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                <span className="min-w-0 flex-1 break-words">{batchFeedback.message}</span>
                <button
                  type="button"
                  onClick={() => setBatchOutcome(null)}
                  aria-label={t('conversation_ui.activity.dismiss_notice')}
                  className="inline-flex shrink-0 items-center justify-center rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer pointer-coarse:size-[44px]"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            )}

            {rowNotices.length > 0 && (
              <div className="space-y-1">
                {rowNotices.map(entry => {
                  const prefix = multiple ? `${entry.label}: ` : ''
                  return entry.error ? (
                    <p key={entry.id} role="alert" className="text-destructive break-words">{prefix}{entry.error}</p>
                  ) : (
                    <p key={entry.id} role="status" className="text-muted-foreground break-words">
                      {prefix}{t('conversation_ui.activity.stop_refresh_failed', { message: entry.refreshError })}
                    </p>
                  )
                })}
              </div>
            )}
          </div>
          {noticesOverflow && overflowHint}
        </div>
      )}

      <ConfirmDialog
        open={confirmState !== null && liveConfirmedTargets.length > 0}
        onOpenChange={open => { if (!open) setConfirmState(null) }}
        title={confirmTitle}
        description={confirmDescription}
        confirmLabel={confirmActionLabel}
        variant="destructive"
        onConfirm={() => void executeConfirmedStopAll()}
      />
    </div>
  )
}
