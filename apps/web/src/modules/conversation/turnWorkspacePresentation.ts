import { useCallback, useMemo, useState } from 'react'
import type { WorkspaceChangeEntry } from '@rainver/protocol'
import type { Run } from '../../types/api'
import { isTerminalRunStatus, type RoomTurnGroup } from './roomTimeline'
import { workspaceRunActive } from '../runs/WorkspaceChangeList'
import { workspaceReadClock } from '../runs/useRunWorkspaceChanges'

export type TurnSummaryPlan = { runs: Run[]; exclude: Set<string> }

/** A group can carry a summary once every Run in it has settled and none waits for a person. */
function settled(runs: readonly (Run | undefined)[]): runs is Run[] {
  return runs.every(run => run && isTerminalRunStatus(run.status) && run.status !== 'waiting_for_review')
}

// The session read owns recovery and progress for native merges. A historical
// turn may load first or last, but cannot claim an action from the transcript end.
export function planPendingWork(items: readonly WorkspaceChangeEntry[], presented: ReadonlySet<string>) {
  const sessionMerges = new Set<string>()
  const remaining = items.filter(({ change }) => {
    if (change.cleanup_only) return true
    if (change.native_integration && !change.parent_workspace_id && change.integration_id &&
        (change.state === 'integrating' || (change.state === 'blocked' && change.integration_status === 'failed'))) {
      sessionMerges.add(change.change_set_id)
      return true
    }
    return !presented.has(change.change_set_id)
  })
  return { sessionMerges, remaining }
}

/**
 * Which request group shows each batch. A batch several groups touch (one
 * conversation batch spans turns until it is finished) belongs to the latest
 * *settled* group: an unfinished or approval-waiting later group cannot carry
 * a summary, so the earlier one keeps it rather than leaving it to nobody.
 */
export function planTurnSummaries(groups: readonly RoomTurnGroup[], runs: Record<string, Run | undefined>, sessionMerges: ReadonlySet<string> = new Set()): Map<string, TurnSummaryPlan> {
  const ready = groups.flatMap(group => {
    const groupRuns = group.runIds.map(id => runs[id])
    return settled(groupRuns) ? [{ group, runs: groupRuns }] : []
  })
  const owner = new Map<string, string | null>()
  for (const { group, runs: groupRuns } of ready)
    for (const run of groupRuns) for (const change of run.workspace_changes ?? []) owner.set(change.change_set_id, group.anchorMessageId)
  for (const id of sessionMerges) owner.set(id, null)
  return new Map(ready.map(({ group, runs: groupRuns }) => [group.anchorMessageId, {
    runs: groupRuns,
    exclude: new Set([...owner].filter(([, anchor]) => anchor !== group.anchorMessageId).map(([id]) => id)),
  }]))
}

/**
 * Batches that a mounted summary is actually displaying, as each reports it.
 * Pending conversation work leaves out only these: a summary still checking,
 * failing to read a Run, or not rendered at all claims nothing, so a blocked
 * batch is never hidden from both places.
 */
export function usePresentedChanges() {
  const [byAnchor, setByAnchor] = useState<Record<string, string>>({})
  const report = useCallback((anchor: string, ids: readonly string[]) => {
    const key = [...ids].sort().join(',')
    setByAnchor(held => {
      if ((held[anchor] ?? '') === key) return held
      const next = { ...held }
      if (key) next[anchor] = key
      else delete next[anchor]
      return next
    })
  }, [])
  const presented = useMemo(() => new Set(Object.values(byAnchor).flatMap(key => key.split(','))), [byAnchor])
  return { presented, report }
}

/**
 * Batches a conversation Run is still using (running, queued or waiting for
 * review). An earlier turn's summary keeps a batch a later unsettled turn
 * shares, so it holds that batch's merge action until the later Run settles.
 */
export function useBusyChangeSets(runs: Record<string, Run | undefined>): ReadonlySet<string> {
  const key = useMemo(() => Object.values(runs).flatMap(run => run && workspaceRunActive(run.status)
    ? (run.workspace_changes ?? []).map(change => change.change_set_id) : []).sort().join(','), [runs])
  return useMemo(() => new Set(key ? key.split(',') : []), [key])
}

/**
 * The conversation's merge holds, keyed by batch: the batches still busy and,
 * for each batch that left that set, the `workspaceReadClock()` number when it
 * did. Kept by the conversation, not a summary, so the same release holds when
 * `planTurnSummaries` hands the batch to another summary, when a summary
 * remounts, and against facts any summary already had or was still reading.
 * Whichever summary shows a released batch offers its merge again only after
 * its own read of the batch's Run that started after that number succeeds
 * and reports no `merge_blocker` (see TurnWorkspaceSummary). A batch that
 * becomes busy again is released again with a newer number. The holds live
 * as long as the conversation surface: a Space, Room, conversation, viewer or
 * permission change mounts a new one with none.
 */
export type MergeHolds = { busy: ReadonlySet<string>; releasedAfter: ReadonlyMap<string, number> }

export function useMergeHolds(busy: ReadonlySet<string>): MergeHolds {
  const key = [...busy].sort().join(',')
  const [held, setHeld] = useState<{ key: string; releasedAfter: ReadonlyMap<string, number> }>(() => ({ key, releasedAfter: new Map() }))
  let releasedAfter = held.releasedAfter
  if (held.key !== key) {
    const released = (held.key ? held.key.split(',') : []).filter(id => !busy.has(id))
    if (released.length) {
      const clock = workspaceReadClock()
      releasedAfter = new Map([...releasedAfter, ...released.map(id => [id, clock] as const)])
    }
    setHeld({ key, releasedAfter })
  }
  return useMemo(() => ({ busy, releasedAfter }), [busy, releasedAfter])
}
