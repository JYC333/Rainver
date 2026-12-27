import type { DelegatedRunLink } from '@rainver/protocol'
import type { RoomMessage, Run, RunTurn } from '../../types/api'
import { delegatedChildren, isTerminalRunStatus, messageRunIds } from './roomTimeline'
import { queuedRunLabel } from './queuedRunLabel'
import { runFailureText, turnFailure } from './runFailureText'

/** A delegated Run: its details, or until they are read what the page of messages says of it. */
export type DelegatedRun = DelegatedRunLink & Partial<Run> | Run

/** The work one turn handed to other Agents at one point: one card where it was handed over. */
export type Delegation = { id: string; parentRunId: string; runIds: string[]; at: string }

const order = (a: DelegatedRun, b: DelegatedRun) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1
const time = (value: string | null | undefined) => value ? Date.parse(value) : NaN

/**
 * The delegated Runs that a card stands for: explicitly delegated, and read.
 * A discussion's own Runs speak in its rail and are not cards.
 */
export function cardedRunIds(messages: readonly RoomMessage[], runs: Record<string, DelegatedRun>, discussionRunIds: ReadonlySet<string>): Set<string> {
  const spoken = new Set(messages.flatMap(message => message.role === 'assistant' && message.run_id && message.discussion_id ? [message.run_id] : []))
  return new Set([...delegatedChildren(messages, runs)].filter(id =>
    runs[id]?.parent_run_id && runs[id]!.parent_run_id !== id && !discussionRunIds.has(id) && !spoken.has(id)))
}

/**
 * One card per hand-over. The same turn's next hand-over is a card of its own
 * once a message was said in between, or everything handed over before had
 * already ended: neither fact changes later, so no card is regrouped.
 */
export function delegations(carded: ReadonlySet<string>, runs: Record<string, DelegatedRun>, said: readonly RoomMessage[]): Delegation[] {
  const times = said.map(message => time(message.created_at))
  const children = new Map<string, DelegatedRun[]>()
  for (const id of carded) {
    const run = runs[id]!
    children.set(run.parent_run_id!, [...(children.get(run.parent_run_id!) ?? []), run])
  }
  return [...children].flatMap(([parentRunId, list]) => {
    const cards: DelegatedRun[][] = []
    for (const run of list.sort(order)) {
      const card = cards.at(-1)
      const at = time(run.created_at)
      const separated = card && (times.some(value => value > time(card.at(-1)!.created_at) && value <= at)
        || card.every(earlier => isTerminalRunStatus(earlier.status) && time(earlier.ended_at) <= at))
      if (!card || separated) cards.push([run])
      else card.push(run)
    }
    return cards.map(card => ({ id: `delegation:${card[0]!.id}`, parentRunId, runIds: card.map(run => run.id), at: card[0]!.created_at }))
  }).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
}

/**
 * The transcript with a place for each card, right after what had been said by
 * then. A place is a message to everything that orders the transcript, so the
 * delegating Agent's work is divided there like at any other message.
 */
export function withDelegations(messages: readonly RoomMessage[], cards: readonly Delegation[]): RoomMessage[] {
  if (!cards.length) return [...messages]
  const placed: RoomMessage[] = []
  let next = 0
  const place = (card: Delegation) => {
    const discussionId = messages.find(message => message.discussion_id && messageRunIds(message).includes(card.parentRunId))?.discussion_id
    placed.push({ id: card.id, role: 'system', content: '', created_at: card.at, session_id: messages[0]?.session_id ?? '', space_id: messages[0]?.space_id ?? '',
      run_id: null, metadata_json: { delegated_run_ids: card.runIds }, ...(discussionId ? { discussion_id: discussionId } : {}) } as unknown as RoomMessage)
  }
  for (const message of messages) {
    while (next < cards.length && time(cards[next]!.at) < time(message.created_at)) place(cards[next++]!)
    placed.push(message)
  }
  while (next < cards.length) place(cards[next++]!)
  return placed
}

export type DelegatedState = 'queued' | 'working' | 'waiting' | 'attention' | 'stopping' | 'done' | 'failed' | 'stopped'

export function delegatedState(run: DelegatedRun, turn: RunTurn | undefined): DelegatedState {
  switch (run.status) {
    case 'queued': return 'queued'
    case 'waiting_for_dependency': return 'waiting'
    case 'waiting_for_review': return 'attention'
    case 'cancelling': return 'stopping'
    case 'cancelled': return 'stopped'
    case 'failed': case 'orphaned': return 'failed'
    case 'succeeded': case 'degraded': return turn?.state === 'failed' ? 'failed' : 'done'
    default: return turn?.state === 'blocked' ? 'attention' : 'working'
  }
}

export const isSettledDelegation = (state: DelegatedState) => state === 'done' || state === 'failed' || state === 'stopped'

/** The first line of prose with something to read in it, without its Markdown marks. */
export function plainLine(text: string | null | undefined): string {
  for (const line of (text ?? '').split('\n')) {
    const plain = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*(?:[#>]+|[-*+]|\d+[.)])\s+/, '').replace(/[*`]|__|~~/g, '').trim()
    if (/[\p{L}\p{N}]/u.test(plain)) return plain
  }
  return ''
}

/** What a row says beside its state: the conclusion, why it failed, or what it is doing now. */
export function delegatedLine(t: (key: string, options?: Record<string, string>) => string, run: DelegatedRun, turn: RunTurn | undefined, reply: string | undefined,
  /** The server's own record of the failure, saved in place of a reply. */
  notice?: { error_code?: string | null; detail?: string | null }): string {
  const said = () => plainLine(turn?.parts.filter(part => part.type === 'text' && part.text.trim()).map(part => part.type === 'text' ? part.text : '').at(-1))
  switch (delegatedState(run, turn)) {
    case 'done': return plainLine(reply) || said()
    case 'failed': {
      const failure = turnFailure(turn), code = run.error_json?.error_code
      if (failure) return runFailureText(t, failure.error_code, failure.text)
      return runFailureText(t, notice?.error_code ?? (typeof code === 'string' ? code : null), notice?.detail ?? run.error_message)
    }
    case 'queued': return t(queuedRunLabel(turn))
    case 'working': {
      const last = turn?.parts.filter(part => part.type === 'tool_call' || (part.type === 'text' && part.text.trim())).at(-1)
      return last?.type === 'tool_call' ? last.details?.title ?? last.name : last?.type === 'text' ? plainLine(last.text.trim().split('\n').at(-1)) : ''
    }
    default: return ''
  }
}
