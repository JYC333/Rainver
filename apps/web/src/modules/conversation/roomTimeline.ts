import { RUN_TERMINAL_STATUS_VALUES } from '@rainver/protocol'
import type { RoomMessage, Run } from '../../types/api'

/** Settled for display; `waiting_for_review` is listed but still awaits a person. */
export function isTerminalRunStatus(status: string): boolean {
  return status === 'waiting_for_review' || (RUN_TERMINAL_STATUS_VALUES as readonly string[]).includes(status)
}

/**
 * Every Run this message is tied to.
 *
 * `run_id` is the column: the Run that produced an Agent reply, or the Run a
 * person's message started. `metadata_json.run_ids` is the separate Room case
 * where one dispatched message fanned out to several recipients;
 * `delegated_run_ids` lists the child Runs an Agent delegated while answering
 * it.
 */
export function messageRunIds(message: {
  metadata_json?: RoomMessage['metadata_json']
  run_id?: string | null
}): string[] {
  const delegated = message.metadata_json?.delegated_run_ids
  const ids = [
    ...retryBatchRunIds(message),
    ...(Array.isArray(delegated) ? delegated : []),
    ...(message.run_id ? [message.run_id] : []),
  ]
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && Boolean(id)))]
}

/**
 * The Runs a Retry of this person's message dispatches again: its current
 * recipients (the fan-out and its latest retry), not Runs a retry replaced and
 * not delegated children. The server retries them only together.
 */
export function retryBatchRunIds(message: { metadata_json?: RoomMessage['metadata_json'] }): string[] {
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && Boolean(id)) : []
  const superseded = new Set(strings(message.metadata_json?.retry_superseded_run_ids))
  return [...new Set([...strings(message.metadata_json?.run_ids), ...strings(message.metadata_json?.retry_run_ids)])]
    .filter(id => !superseded.has(id))
}

/**
 * Why a failed Room Run is not offered Retry, judged for its whole batch the
 * way the server judges it: another recipient completed (`completed`), or one
 * is not yet seen failed (`unsettled`). A missing origin leaves the batch
 * unknown. Undefined when Retry may be offered.
 */
export function roomRetryBlock(runId: string, batch: readonly string[] | undefined, runs: Readonly<Record<string, Pick<Run, 'status'> | undefined>>): 'completed' | 'unsettled' | undefined {
  if (!batch) return 'unsettled'
  const others = batch.filter(id => id !== runId).map(id => runs[id])
  if (others.some(run => run?.status === 'succeeded' || run?.status === 'degraded')) return 'completed'
  if (others.some(run => run?.status !== 'failed')) return 'unsettled'
  return undefined
}

export function delegatedRunIds(message: { metadata_json?: RoomMessage['metadata_json'] }): string[] {
  const delegated = message.metadata_json?.delegated_run_ids
  return Array.isArray(delegated) ? delegated.filter((id): id is string => typeof id === 'string') : []
}

/** Union-find over Run ids; tolerates malformed cyclic metadata. */
function runGroups() {
  const groups = new Map<string, string>()
  function group(id: string): string {
    if (!groups.has(id)) groups.set(id, id)
    let root = id
    while (groups.get(root) !== root) root = groups.get(root)!
    while (id !== root) {
      const next = groups.get(id)!
      groups.set(id, root)
      id = next
    }
    return root
  }
  return { group, union: (a: string, b: string) => { const left = group(a), right = group(b); if (left !== right) groups.set(left, right) } }
}

type RunLinks = Pick<Run, 'parent_run_id'> & { delegation_id?: string | null }

type CloneRun = RunLinks & Pick<Run, 'id' | 'agent_id' | 'instructed_by_agent_id' | 'created_at'>

/**
 * Which clone each Run is among those the same turn started of its own Agent,
 * in the order they were started; any other Run has no number. One pass over
 * every loaded Run: a sibling that is read late moves the ones after it.
 */
export function cloneNumbers(runs: Record<string, CloneRun | undefined>): ReadonlyMap<string, number> {
  const turns = new Map<string, CloneRun[]>()
  for (const run of Object.values(runs)) {
    if (!run?.delegation_id || !run.parent_run_id || !run.agent_id || run.instructed_by_agent_id !== run.agent_id) continue
    const siblings = turns.get(run.parent_run_id)
    if (siblings) siblings.push(run)
    else turns.set(run.parent_run_id, [run])
  }
  const order = (run: CloneRun) => `${run.created_at}\u0000${run.id}`
  return new Map([...turns.values()].flatMap(siblings => siblings
    .sort((a, b) => order(a) < order(b) ? -1 : 1).map((run, index) => [run.id, index + 1] as const)))
}

/**
 * Explicitly delegated children among the loaded messages and Runs: those a
 * loaded message announces, and those the server marks with a delegation
 * record. The second holds when the announcing message is on an earlier page
 * than the child's reply. parent_run_id alone can mean serial scheduling.
 */
export function delegatedChildren(messages: readonly RoomMessage[], runs: Record<string, RunLinks | undefined>): Set<string> {
  const ids = new Set(messages.flatMap(delegatedRunIds))
  for (const [id, run] of Object.entries(runs)) if (run?.delegation_id && run.parent_run_id) ids.add(id)
  return ids
}

const FAILED_STATUSES = new Set(['failed', 'cancelled', 'orphaned'])

/**
 * Failed Runs nobody has to act on: a delegated child whose parent still has
 * the work or completed it. A child of a failed or unread parent is not one;
 * its failure is the account of the work.
 */
export function handledFailures(
  runs: Record<string, (RunLinks & Pick<Run, 'status'>) | undefined>,
  delegated: ReadonlySet<string>,
): Set<string> {
  const handled = (id: string, seen: ReadonlySet<string>): boolean => {
    const run = runs[id]
    if (!run || !FAILED_STATUSES.has(run.status) || seen.has(id)) return false
    const parentId = delegated.has(id) ? run.parent_run_id : null
    const parent = parentId ? runs[parentId] : undefined
    if (!parentId || !parent || parent.status === 'waiting_for_review') return false
    return FAILED_STATUSES.has(parent.status) ? handled(parentId, new Set([...seen, id])) : true
  }
  return new Set(Object.keys(runs).filter(id => handled(id, new Set())))
}

function unionDelegations(children: ReadonlySet<string>, runs: Record<string, RunLinks | undefined>, union: (a: string, b: string) => void) {
  for (const child of children) {
    const parent = runs[child]?.parent_run_id
    if (parent) union(child, parent)
  }
}

/**
 * Project live turns onto the persisted timeline. Only explicitly delegated
 * edges form a group: parent_run_id alone can mean serial workspace scheduling.
 * Every unfinished member follows the latest visible message in its group;
 * replies own their completed turn. Live Runs discovered outside the message
 * page use the transcript tail when the whole group is outside the page.
 * `withheld` Runs — ones this viewer was refused — get no turn at all: the
 * message still names them, but there is nothing of theirs to wait for.
 */
export function roomLiveRunAnchors(
  messages: readonly RoomMessage[],
  runs: Record<string, RunLinks | undefined>,
  liveRunIds: readonly string[] = [],
  withheld: ReadonlySet<string> = new Set(),
): Map<string | null, string[]> {
  const { group, union } = runGroups()
  // Build the relation before projecting messages, so partial polling order
  // does not affect grouping.
  unionDelegations(delegatedChildren(messages, runs), runs, union)
  const replied = new Set(messages.flatMap(message => message.role === 'assistant' && message.run_id ? [message.run_id] : []))
  const pending = new Set<string>()
  const latest = new Map<string, string>()
  for (const message of messages) {
    for (const runId of messageRunIds(message)) {
      latest.set(group(runId), message.id)
      if (!replied.has(runId) && !withheld.has(runId)) pending.add(runId)
    }
  }
  for (const runId of liveRunIds) {
    if (!replied.has(runId) && !withheld.has(runId)) pending.add(runId)
  }
  const byMessage = new Map<string | null, string[]>()
  for (const runId of pending) {
    const messageId = latest.get(group(runId)) ?? null
    const ids = byMessage.get(messageId) ?? []
    ids.push(runId)
    byMessage.set(messageId, ids)
  }
  return byMessage
}

export type RoomTurnGroup = {
  /** The message the group's single workspace summary is shown under. */
  anchorMessageId: string
  /** Every Run of one request and its explicit delegations, in first-seen order. */
  runIds: string[]
}

/**
 * Group the loaded timeline by request: the Runs one message started (fan-out
 * and live retries) together with their explicitly delegated children. The
 * anchor is the main Agent's final reply — the latest reply of a Run that is
 * not a delegated child — or, while there is none (a failed turn), the latest
 * message the group touches. Delegated children never become anchors.
 */
export function roomTurnGroups(messages: readonly RoomMessage[], runs: Record<string, RunLinks | undefined>): RoomTurnGroup[] {
  const { group, union } = runGroups()
  const delegated = delegatedChildren(messages, runs)
  unionDelegations(delegated, runs, union)
  for (const message of messages) {
    const ids = messageRunIds(message)
    for (const id of ids.slice(1)) union(ids[0]!, id)
  }
  const members = new Map<string, string[]>()
  const reply = new Map<string, string>()
  const latest = new Map<string, string>()
  for (const message of messages) {
    for (const runId of messageRunIds(message)) {
      const root = group(runId)
      const list = members.get(root) ?? []
      if (!list.includes(runId)) list.push(runId)
      members.set(root, list)
      latest.set(root, message.id)
    }
    if (message.role === 'assistant' && message.run_id && !delegated.has(message.run_id)) reply.set(group(message.run_id), message.id)
  }
  const order = new Map(messages.map((message, index) => [message.id, index]))
  return [...members.entries()]
    .map(([root, runIds]) => ({ anchorMessageId: reply.get(root) ?? latest.get(root)!, runIds }))
    .sort((a, b) => order.get(a.anchorMessageId)! - order.get(b.anchorMessageId)!)
}

const LIVE_ACTIVITY_STATUSES = new Set<string>(['queued', 'running', 'cancelling', 'waiting_for_review', 'waiting_for_dependency'])

/** Select the current request before checking status, so an older wait cannot
 * take its place when the current request finishes. Within the current group,
 * every still-live Run stays visible and stoppable even if a newer Run for the
 * same Agent has already ended, without reviving earlier turns, superseded
 * waits, or terminal Runs. */
export function currentRoomActivity(
  messages: readonly RoomMessage[],
  groups: readonly RoomTurnGroup[],
  runs: Record<string, Run>,
  delegated: ReadonlySet<string>,
): Run[] {
  const supersededIds = new Set<string>()
  let latestRequestIds: string[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const superseded = message.metadata_json?.retry_superseded_run_ids
    if (Array.isArray(superseded)) {
      for (const id of superseded) {
        if (typeof id === 'string' && id) supersededIds.add(id)
      }
    }
    if (latestRequestIds.length === 0 && message.role === 'user') {
      latestRequestIds = messageRunIds(message)
    }
  }
  const requestIds = new Set(latestRequestIds)
  const currentGroup = requestIds.size
    ? groups.find(group => group.runIds.some(id => requestIds.has(id)))
    : groups.at(-1)
  const byRecency = Object.values(runs).sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
  // A Run can be discovered before its dispatch message is in the loaded window.
  const { group, union } = runGroups()
  unionDelegations(delegated, runs, union)
  const latestRoot = byRecency.find(run => !delegated.has(run.id) && !supersededIds.has(run.id))
  const liveUnanchored = byRecency.filter(run => LIVE_ACTIVITY_STATUSES.has(run.status) && !supersededIds.has(run.id))
  const fallbackIds = latestRoot && !LIVE_ACTIVITY_STATUSES.has(latestRoot.status)
    ? [latestRoot.id]
    : liveUnanchored.length > 0
      ? liveUnanchored.map(run => run.id)
      : (latestRoot ? [latestRoot.id] : [])
  const currentRunIds = currentGroup?.runIds ?? (requestIds.size > 0 ? latestRequestIds : fallbackIds)
  const currentRoots = new Set(currentRunIds.map(group))
  const inCurrentGroup = byRecency.filter(run => currentRoots.has(group(run.id)) && !supersededIds.has(run.id))
  const liveAgents = new Set<string>()
  for (const run of inCurrentGroup) {
    if (run.agent_id && LIVE_ACTIVITY_STATUSES.has(run.status)) liveAgents.add(run.agent_id)
  }
  const seenSettledAgents = new Set<string>()
  return inCurrentGroup.filter(run => {
    if (!run.agent_id) return true
    if (liveAgents.has(run.agent_id)) return LIVE_ACTIVITY_STATUSES.has(run.status)
    if (seenSettledAgents.has(run.agent_id)) return false
    seenSettledAgents.add(run.agent_id)
    return true
  })
}
