import { runNotice, type DelegatedRunLink, type RunNotice } from '@rainver/protocol'
import type {
  ChatActionPreview,
  RoomDiscussion,
  RoomDiscussionDetail,
  RoomDiscussionNotice,
  RoomMessage,
  Run,
  RunTurn,
  ThreadReferenceProvenance,
  TurnPart,
} from '../../types/api'
import { messageReference } from '../agent_groups/conversation/ReferenceMessage'
import { decidableByViewer } from './ActionPreviewCard'
import { isCollaborationReminder } from './ConversationCollaborationReminder'
import { shownTurnParts } from './ConversationTurn'
import { cardedRunIds, delegations, withDelegations, type DelegatedRun, type Delegation } from './delegations'
import type { DelegationRow } from './DelegationCard'
import { discussionNoticeOf, groupDiscussionMessages } from './DiscussionGroup'
import { messageDelivery, runsDelivery, type MessageDelivery } from './MessageDeliveryState'
import type { RoomLiveDelivery } from './RoomLiveInputPanel'
import {
  currentRoomActivity, delegatedChildren, handledFailures, isTerminalRunStatus, messageRunIds, retryBatchRunIds,
  roomLiveRunAnchors, roomRetryBlock, roomTurnGroups,
} from './roomTimeline'
import { turnFailure } from './runFailureText'
import { messageOutputRef, settledTurn } from './settledTurn'
import { latestWorkSlot, messageTimeline, placeTurns, type TurnHome, type TurnRow, type TurnSegment } from './turnTimeline'
import { planTurnSummaries, type TurnSummaryPlan } from './turnWorkspacePresentation'
import { isWorkspaceIntegrationNotice } from './WorkspaceIntegrationNotice'

/** What a transcript is read from. Its owner keeps each fact the same object until it says something else. */
export interface TranscriptFacts {
  messages: readonly RoomMessage[]
  runs: Record<string, Run>
  /** What the pages of messages say of the delegated Runs they name, for as long as a Run itself is not read. */
  delegatedRuns?: Readonly<Record<string, DelegatedRunLink>>
  /** The turn held for each Run: streaming, or read back. */
  turns: Record<string, RunTurn>
  discussions: Record<string, RoomDiscussion>
  discussionDetails: Readonly<Record<string, RoomDiscussionDetail>>
  /** The Runs of each discussion's waves. */
  discussionWaves: Readonly<Record<string, readonly string[]>>
  /** Runs refused to this viewer: nothing of theirs is waited for. */
  refusedRuns: ReadonlySet<string>
  /** Readable Runs whose turn was refused. */
  withheldTurns: ReadonlySet<string>
  /** Batches whose merge the conversation shows, not a turn. */
  sessionMerges?: ReadonlySet<string>
  agents: readonly { id: string; name: string }[]
  /** Which clone of its own Agent a Run is, among every loaded Run (`cloneNumbers`). */
  clones: ReadonlyMap<string, number>
  managerAgentId?: string
  viewerUserId?: string | null
  t: (key: string, options?: Record<string, string>) => string
  /** The first page is still being read, so where work was handed over is not known yet. */
  loading?: boolean
  /** The delegated Run whose process is open beside the conversation. */
  openRunId?: string | null
  /** The viewer's additions to running work; absent where nothing can be sent. */
  deliveries?: readonly RoomLiveDelivery[]
}

/** An Agent by name; one of its clones by name and number. */
export function speakerName(agent: string, clone: number | undefined, t: TranscriptFacts['t']): string {
  return clone ? t('conversation_ui.clone.name', { agent, number: String(clone) }) : agent
}

/**
 * Who a Run is for people: the Run record names the Agent, the roster names it
 * for them. Unknown until the Run has been read once.
 */
export function runAgentName(runId: string, { runs, agents, clones, t }: Pick<TranscriptFacts, 'agents' | 'clones' | 't'> & { runs: Record<string, Pick<DelegatedRun, 'agent_id'>> }): string | undefined {
  const name = agents.find(agent => agent.id === runs[runId]?.agent_id)?.name
  return name && speakerName(name, clones.get(runId), t)
}

/** The number of each Run a row names that is a clone. */
export type RowClones = Readonly<Record<string, number>>

type RetryBlock = ReturnType<typeof roomRetryBlock>

/** A request group's workspace summary. */
export interface WorkspaceSummaryPlan extends TurnSummaryPlan { clones: RowClones }

/** Who a Run's work is shown under. */
interface Speaker { runId: string; agentName?: string; delegatedBy?: string }

/** A turn without a reply, as its own card. */
export interface TurnCardRow extends Speaker {
  kind: 'card'
  key: string
  run?: Run
  turn?: RunTurn
  /** The part of the turn read here, after the last message its work followed. */
  segment?: TurnSegment
  /** The turn was refused to this viewer, so there is none to wait for. */
  withheld: boolean
  delegated: boolean
  retryBlocked: RetryBlock
}

/** What an Agent did before a later message arrived. */
export interface EarlierWorkRow extends Speaker { kind: 'work'; key: string; turn: RunTurn; segment: TurnSegment }

export interface MessageRow {
  kind: 'message'
  key: string
  message: RoomMessage
  /** Which clones the Runs below are, the one that wrote it among them. */
  clones: RowClones
  /** The Runs an Agent's message is tied to; what follows says only things about these. */
  runIds: string[]
  runs: Record<string, Run>
  /** Child Runs an Agent delegated: shown live, never retried as a recipient. */
  delegatedRunIds: ReadonlySet<string>
  /** Failed Runs whose work somebody else has (see handledFailures). */
  handledRunIds: ReadonlySet<string>
  retryBlocked: Record<string, RetryBlock>
  /** The server's own failure or pause text, if that is what the message is. */
  notice: RunNotice | null
  /** The turn this reply came from, with the saved text as its prose, when one is held for it. */
  turn?: RunTurn
  /** That turn is still to be read, and this viewer may read it. */
  turnUnread: boolean
  /** The part of that turn read here; earlier work stays above the messages that followed it. */
  segment?: TurnSegment
  /** The request group's workspace summary, in this reply's own column. */
  summary?: WorkspaceSummaryPlan
  /** Read by itself, as a delegated Agent's process: nothing of it is folded away. */
  whole?: boolean
  /** Whether the person's message reached whom it was sent to. */
  delivery?: MessageDelivery
}

export interface DiscussionNoticeRow { kind: 'notice'; key: string; message: RoomMessage; notice: RoomDiscussionNotice; discussion?: RoomDiscussion }
export interface ReferenceRow { kind: 'reference'; key: string; message: RoomMessage; reference: ThreadReferenceProvenance }
/** A workspace summary whose anchor message is no reply to sit under. */
export interface SummaryRow { kind: 'summary'; key: string; anchorId: string; summary: WorkspaceSummaryPlan }
/** The work one turn handed to other Agents, where it was handed over; each Agent's process opens beside the conversation. */
export interface DelegationCardRow { kind: 'delegation'; key: string; delegator?: string; handed: DelegationRow[]; openRunId?: string }
export interface DiscussionRow {
  kind: 'discussion'
  key: string
  discussionId: string
  segment: number
  latest: boolean
  discussion?: RoomDiscussion
  detail?: RoomDiscussionDetail
  messages: RoomMessage[]
  rows: TranscriptRow[]
  /** The cards that close its rail. */
  closing: TurnCardRow[]
}

export type TranscriptRow = TurnCardRow | EarlierWorkRow | MessageRow | DiscussionNoticeRow | ReferenceRow | SummaryRow | DelegationCardRow | DiscussionRow

/** The transcript as data, in reading order. */
export interface TranscriptView {
  /** Work from before the first loaded message. */
  opening: TranscriptRow[]
  /** Each message, then the work that followed it, then the turns still without a reply. */
  rows: TranscriptRow[]
  /** Cards of Runs outside the loaded messages. */
  unanchored: TurnCardRow[]
  /** The current request's cards, after everything else in the conversation. */
  current: TurnCardRow[]
  /** Whether anything is under way that no loaded message started. */
  hasUnanchored: boolean
  /** The current request's Runs that are still open. */
  activity: Run[]
  /** The delegated Agent's process open beside the conversation, from its start: its work, its result, and what it handed on. */
  opened?: { name: string; delegatedBy?: string; rows: TranscriptRow[] }
  /** Runs whose card already says how they ended, so their turns are read only once opened. */
  unreadCardTurns: ReadonlySet<string>
}

/** The cards that close a stretch of the transcript, in the order they are shown. */
const CLOSING = { rail: 1, unanchored: 2, current: 3 } as const

export function isSettledRoomReply(message: RoomMessage): boolean {
  const status = message.metadata_json?.status
  return message.role === 'assistant' && typeof status === 'string'
    && status !== 'waiting_for_review' && isTerminalRunStatus(status)
}

/** Whether a delegated Agent's settled reply folds behind one line. */
export function canFoldDelegatedReply(message: RoomMessage, runIds: string[], runs: Record<string, Run>, turn: RunTurn | undefined, delegated: boolean, handled: ReadonlySet<string>) {
  return message.role === 'assistant' && delegated && !message.metadata_json?.awaiting_answer
    && !runIds.some(id => {
      const run = runs[id]
      return run && !handled.has(id) && (!isTerminalRunStatus(run.status) || ['failed', 'cancelled', 'orphaned', 'waiting_for_review'].includes(run.status))
    })
    && (runIds.some(id => handled.has(id)) || (turn ? turn.state === 'done' : runIds.some(id => ['succeeded', 'degraded'].includes(runs[id]?.status))))
}

/** The server's own failure or pause text under this Agent's name, if that is what the message is. */
function roomRunNotice(message: RoomMessage, runs: Record<string, Run>): RunNotice | null {
  const run = message.run_id ? runs[message.run_id] : undefined
  const code = run?.status === 'failed' ? run.error_json?.error_code : null
  return runNotice(message, typeof code === 'string' ? code : null)
}

/** A turn that never recorded its failure tells it from the notice; anything else it has is kept. */
function noticeTurn(turn: RunTurn, notice: RunNotice): RunTurn {
  if (notice.kind !== 'failed' || turnFailure(turn)) return turn
  return { ...turn, parts: [...turn.parts, { type: 'diagnostic', level: 'error', text: notice.detail, error_code: notice.error_code,
    index: turn.parts.reduce((max, part) => Math.max(max, part.index), -1) + 1 }] }
}

/** A handled failure that left nothing to read: no reply, nothing said, nothing to decide. */
function isSilentFailure(message: RoomMessage, notice: RunNotice | null, turn: RunTurn | undefined, handled: ReadonlySet<string>) {
  return Boolean(message.run_id && handled.has(message.run_id)) && notice?.kind === 'failed'
    && !message.metadata_json?.awaiting_answer && !metadataActionPreviews(message.metadata_json).some(isInlineActionPreview)
    && !turn?.parts.some(part => part.type === 'text' && part.text.trim())
}

/** A failed attempt without a proposal can live with the settled reply's execution details. */
export function isInlineActionPreview(preview: ChatActionPreview): boolean {
  return preview.status !== 'failed' || Boolean(preview.proposal_id)
}

export function metadataActionPreviews(metadata: Record<string, unknown> | null | undefined): ChatActionPreview[] {
  const value = metadata?.action_previews
  return Array.isArray(value) ? value as ChatActionPreview[] : []
}

type Same = (drawn: unknown, next: unknown, field: string) => boolean

const isPlain = (value: unknown): value is Record<string, unknown> => Array.isArray(value)
  || (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype)

/** Whether two lists or records hold the same entries, each compared by `same`. */
function sameEntries(left: unknown, right: unknown, same: Same = Object.is): boolean {
  if (Object.is(left, right)) return true
  if (!isPlain(left) || !isPlain(right) || Array.isArray(left) !== Array.isArray(right)) return false
  const fields = Object.keys(left)
  return fields.length === Object.keys(right).length && fields.every(field => field in right && same(left[field], right[field], field))
}

const sameSet: Same = (drawn, next) => Object.is(drawn, next)
  || (drawn instanceof Set && next instanceof Set && drawn.size === next.size && [...drawn].every(item => next.has(item)))
const sameList: Same = (drawn, next) => sameEntries(drawn, next)
const sameRows: Same = (drawn, next) => sameEntries(drawn, next, (one, other) => sameRow(one as TranscriptRow, other as TranscriptRow))
/** A turn with its saved reply in place, or a stretch of its parts: a text in either can be written anew by each reading. */
const sameWork: Same = (drawn, next) => sameEntries(drawn, next, (one, other, field) => field !== 'parts' ? Object.is(one, other)
  : sameEntries(one, other, (part, replaced) => Object.is(part, replaced) || ((part as TurnPart).type === 'text' && sameEntries(part, replaced))))

/** The fields each reading puts together anew, by what they are put together from. */
const PUT_TOGETHER: { readonly [field: string]: Same } = {
  handed: (drawn, next) => sameEntries(drawn, next, (one, other) => sameEntries(one, other, (left, right, field) => (field === 'failure' ? sameList : Object.is)(left, right, field))),
  rows: sameRows, closing: sameRows, messages: sameList, runIds: sameList, runs: sameList, retryBlocked: sameList, clones: sameList, notice: sameList, delivery: sameList,
  delegatedRunIds: sameSet, handledRunIds: sameSet, turn: sameWork, segment: sameWork,
  summary: (drawn, next) => sameEntries(drawn, next, (one, other, field) => (field === 'exclude' ? sameSet : sameList)(one, other, field)),
}

/**
 * Whether two readings gave the same row, so that the one drawn stands. What a
 * row was read from — a message, a Run, a discussion, a streamed turn — stays
 * the same object until it is read again, and is the same only as that
 * object: a Run read again costs its row one drawing, never a walk through it.
 */
export function sameRow(drawn: TranscriptRow, next: TranscriptRow): boolean {
  return sameEntries(drawn, next, (one, other, field) => (PUT_TOGETHER[field] ?? Object.is)(one, other, field))
}

/**
 * The transcript of one conversation, as data. It is read again on every
 * change and holds nothing between two readings; what is drawn again is
 * decided row by row, by `sameRow`.
 */
export function readTranscript(facts: TranscriptFacts): TranscriptView {
  const { messages, runs, turns, discussions, discussionDetails, discussionWaves, refusedRuns, agents, viewerUserId, t } = facts
  const delegated = delegatedChildren(messages, runs)
  const handled = handledFailures(runs, delegated)
  // Runs whose reply is already a message here. Their turn has been said.
  const replied = new Set(messages.flatMap(message => message.role === 'assistant' && message.run_id ? [message.run_id] : []))
  // In the order they were started, whichever was read first.
  const pendingTurnIds = new Set(Object.values(runs)
    .filter(run => !isTerminalRunStatus(run.status) || run.status === 'waiting_for_review')
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '')).map(run => run.id))
  // A Run can settle before the chat finalizer publishes its reply.
  for (const turn of Object.values(turns)) {
    if (turn.state === 'working' && runs[turn.run_id]) pendingTurnIds.add(turn.run_id)
  }

  const shownMessages = messages.filter(message => !isCollaborationReminder(message))
  // Work handed to other Agents stands as one card where it was handed over,
  // unless a discussion's rail holds it.
  const waveRunIds = (discussionId: string) => discussionWaves[discussionId] ?? []
  const links = Object.entries(facts.delegatedRuns ?? {}).filter(([id]) => !refusedRuns.has(id))
  const knownRuns: Record<string, DelegatedRun> = { ...Object.fromEntries(links), ...runs }
  const carded = cardedRunIds(messages, knownRuns, new Set(Object.values(discussionWaves).flat()))
  // What waits for the person is shown in the conversation as well as in its card.
  const asking = new Set([
    ...[...carded].filter(id => knownRuns[id]!.status === 'waiting_for_review' || turns[id]?.blocked_on === 'authorization' || turns[id]?.blocked_on === 'run_decision'),
    ...messages.flatMap(message => message.role === 'assistant' && message.run_id && carded.has(message.run_id)
      && (message.metadata_json?.awaiting_answer || decidableByViewer(metadataActionPreviews(message.metadata_json), viewerUserId).some(isInlineActionPreview))
      ? [message.run_id] : []),
  ])
  const inCard = (runId: string | null | undefined): boolean => Boolean(runId && carded.has(runId) && !asking.has(runId))
  const handedOver = facts.loading ? [] : delegations(carded, knownRuns, shownMessages.filter(message => !inCard(message.role === 'assistant' ? message.run_id : null)))
  // What a delegated Agent hands on in turn is read inside its own process.
  const cards = new Map(handedOver.filter(card => !carded.has(card.parentRunId)).map(card => [card.id, card]))
  const timelineMessages = withDelegations(shownMessages, [...cards.values()])
  const spoken = timelineMessages.filter(message => !discussionNoticeOf(message) && !messageReference(message.metadata_json))
  const settledReplyRunIds = new Set(timelineMessages.flatMap(message =>
    message.run_id && isSettledRoomReply(message) ? [message.run_id] : []))
  // One workspace summary per request group, under its main Agent's final
  // reply, once every Run in it has settled; each batch once (see
  // planTurnSummaries). The session owns failed merges and their progress.
  const turnGroups = roomTurnGroups(messages, runs)
  const summaries = planTurnSummaries(turnGroups, runs, facts.sessionMerges)
  const activity = currentRoomActivity(spoken, turnGroups, runs, delegated)
    .filter(run => (!isTerminalRunStatus(run.status) || run.status === 'waiting_for_review')
      && !settledReplyRunIds.has(run.id) && turns[run.id]?.state !== 'done' && turns[run.id]?.state !== 'failed')
  const timelineItems = groupDiscussionMessages(timelineMessages, discussions)
  const lastSegment = new Map(timelineItems.flatMap(item =>
    item.kind === 'discussion' ? [[item.discussionId, item.segment] as const] : []))
  // A discussion can place Runs started by a hidden trigger inside its own rail.
  const discussionRunIds = new Set([...lastSegment.keys()].flatMap(waveRunIds))
  const anchors = roomLiveRunAnchors(spoken, runs, [...pendingTurnIds].filter(runId => !discussionRunIds.has(runId) && !inCard(runId)),
    new Set([...refusedRuns, ...[...carded].filter(inCard)]))
  const placedRunIds = new Set([...anchors.values()].flat())
  // A late reply from an older request can land after the current request's
  // anchor. Keep its persisted position and show current work after the history.
  const currentRunIds = new Set(activity.map(run => run.id))
  const currentTail = new Set([...placedRunIds].filter(id => currentRunIds.has(id) && !discussionRunIds.has(id)))

  // A turn's work is placed among the messages that arrived while it ran, by
  // when each part first appeared. The same rule reads a live turn, a settled
  // one and a reloaded one, so nothing moves when a reply replaces its turn.
  const notices = new Map(timelineMessages.map(message => [message.id, roomRunNotice(message, runs)]))
  const replyRunId = (message: RoomMessage) => message.role !== 'assistant' ? undefined
    : message.run_id ?? messageRunIds(message).find(id => turns[id])
  // Said elsewhere, or nothing to say: a carded Agent's reply is read in its card and its process.
  const silent = new Set(timelineMessages.filter(message => {
    const runId = replyRunId(message)
    if (message.role === 'assistant' && inCard(message.run_id) && !isWorkspaceIntegrationNotice(message) && !discussionNoticeOf(message)
      && !messageReference(message.metadata_json)) return true
    return isSilentFailure(message, notices.get(message.id)!, runId ? turns[runId] : undefined, handled)
  }).map(message => message.id))
  const timeline = messageTimeline(timelineMessages, message => silent.has(message.id))
  const slotOfMessage = new Map(timelineMessages.map((message, slot) => [message.id, slot]))
  const lastSlot = timeline.at(-1)?.slot ?? -1
  // The turn each Run's work is read from, and where its own bubble stands.
  const placedTurns = new Map<string, RunTurn>()
  const homes = new Map<string, TurnHome>()
  // An answer given while the turn goes on is a message of its own; the turn does not say it twice.
  const interimAnswers = new Map<string, string[]>()
  for (const message of timelineMessages) {
    const interim = message.metadata_json && 'interim_run_id' in message.metadata_json ? message.metadata_json.interim_run_id : undefined
    if (typeof interim === 'string') interimAnswers.set(interim, [...(interimAnswers.get(interim) ?? []), message.content.trim()])
  }
  const saidAlready = (runId: string, part: RunTurn['parts'][number]) => {
    const text = part.type === 'text' ? part.text.trim() : ''
    return Boolean(text) && (interimAnswers.get(runId) ?? []).some(answer => answer === text || (text.length >= 20 && answer.includes(text)))
  }
  const placeWork = (runId: string, turn: RunTurn | undefined, home: { kind: 'reply'; slot: number; holdsReply: boolean } | { kind: 'card'; slot: number; closing?: number }) => {
    if (turn) placedTurns.set(runId, turn)
    homes.set(runId, { runId, parts: turn ? shownTurnParts(turn, t).filter(part => part.type !== 'action_preview' && !saidAlready(runId, part)) : [], ...home })
  }
  /** The turn each reply is shown as, with the saved text as its prose. */
  const replyTurns = new Map<string, RunTurn>()
  for (const [slot, message] of timelineMessages.entries()) {
    const runId = replyRunId(message)
    const live = runId ? turns[runId] : undefined
    if (!runId || !live || isWorkspaceIntegrationNotice(message) || (silent.has(message.id) && !inCard(runId))) continue
    const notice = notices.get(message.id)
    const turn = notice ? noticeTurn(live, notice)
      : settledTurn(live, live.state, message.content, messageOutputRef(message.metadata_json))!
    replyTurns.set(message.id, turn)
    if (!silent.has(message.id)) placeWork(runId, turn, { kind: 'reply', slot, holdsReply: !notice })
  }
  // A turn without a reply is a card: after the message it answers, or after
  // the last message its own work followed.
  const cardSlots = new Map<string, number>()
  /** `closing` cards end their slot; one whose work followed a later message stands there instead. */
  const placeCard = (runId: string, base: number, closing: number) => {
    const slot = Math.max(base, latestWorkSlot(turns[runId], timeline))
    cardSlots.set(runId, slot)
    placeWork(runId, turns[runId], { kind: 'card', slot, closing: slot > base ? 0 : closing })
    return slot
  }
  for (const [anchor, runIds] of anchors) {
    for (const runId of runIds) {
      if (currentTail.has(runId)) placeCard(runId, lastSlot, CLOSING.current)
      else if (anchor === null) placeCard(runId, lastSlot, CLOSING.unanchored)
      else placeCard(runId, slotOfMessage.get(anchor)!, 0)
    }
  }
  // Runs of a discussion's hidden waves close its rail until a message outside it separates their work.
  const railRuns = new Map(timelineItems.flatMap(item => {
    if (item.kind !== 'discussion' || lastSegment.get(item.discussionId) !== item.segment) return []
    const base = slotOfMessage.get(item.messages.at(-1)!.id)!
    const runIds = uniqueIds(waveRunIds(item.discussionId))
      .filter(runId => !replied.has(runId) && !placedRunIds.has(runId) && !refusedRuns.has(runId) && !inCard(runId))
    return [[item.discussionId, runIds.filter(runId => placeCard(runId, base, CLOSING.rail) === base)] as const]
  }))
  const work = placeTurns([...homes.values()], timeline)
  // A summary with no reply to sit under follows its group's last card.
  const looseSummaries = new Map<string, RoomMessage[]>()
  for (const message of timelineMessages) {
    const plan = summaries.get(message.id)
    if (!plan || (message.role === 'assistant' && !silent.has(message.id))) continue
    const base = slotOfMessage.get(message.id)!
    const slot = Math.max(base, ...plan.runs.map(run => cardSlots.get(run.id) ?? -1))
    const anchor = timelineMessages[slot]!.id
    looseSummaries.set(anchor, [...(looseSummaries.get(anchor) ?? []), message])
  }

  // Each recipient Run of a person's message, with every Run a retry of it dispatches again.
  const retryBatches = new Map(timelineMessages.flatMap(message => {
    if (message.role !== 'user') return []
    const batch = retryBatchRunIds(message)
    return batch.map(runId => [runId, batch] as const)
  }))
  const retryBlocked = (runId: string) => roomRetryBlock(runId, retryBatches.get(runId), runs)

  // Who is speaking in a turn that has no reply yet.
  const agentName = (runId: string) => runAgentName(runId, facts)
  // A delegated child Run is its own turn; the line under its name says who
  // handed it the work — the parent Run's Agent, or the Room's Manager while
  // that Run has not been read.
  const delegatedBy = (runId: string) => {
    const parentRunId = delegated.has(runId) ? runs[runId]?.parent_run_id : undefined
    if (!parentRunId) return undefined
    return agentName(parentRunId) ?? agents.find(agent => agent.id === facts.managerAgentId)?.name ?? 'the Manager'
  }

  /** `whole`: read by itself, as a delegated Agent's process, with none of its work standing elsewhere. */
  const cardRow = (runId: string, whole = false): TurnCardRow => ({
    kind: 'card',
    key: whole ? `opened:${runId}` : runId,
    runId,
    run: runs[runId],
    turn: turns[runId],
    segment: turns[runId] && !whole ? work.own.get(runId) : undefined,
    agentName: agentName(runId),
    delegatedBy: whole ? undefined : delegatedBy(runId),
    withheld: facts.withheldTurns.has(runId),
    delegated: delegated.has(runId),
    retryBlocked: retryBlocked(runId),
  })
  const workRow = (runId: string, segment: TurnSegment): EarlierWorkRow => ({
    kind: 'work',
    key: `work:${runId}:${segment.id}`,
    runId,
    turn: placedTurns.get(runId)!,
    segment,
    agentName: agentName(runId),
    delegatedBy: delegatedBy(runId),
  })
  const turnRow = (row: TurnRow) => row.segment ? workRow(row.runId, row.segment) : cardRow(row.runId)
  const closingCards = (runIds: Iterable<string> | undefined) => {
    const ids = new Set(runIds)
    return work.closing.filter(id => ids.has(id)).map(id => cardRow(id))
  }
  const clonesOf = (runIds: readonly string[]): RowClones => Object.fromEntries(runIds.flatMap(id => {
    const clone = facts.clones.get(id)
    return clone ? [[id, clone]] : []
  }))
  const summaryOf = (message: RoomMessage): WorkspaceSummaryPlan | undefined => {
    const plan = summaries.get(message.id)
    return plan && { ...plan, clones: clonesOf(plan.runs.map(run => run.id)) }
  }
  const summaryRow = (message: RoomMessage): SummaryRow[] => {
    const summary = summaryOf(message)
    return summary ? [{ kind: 'summary', key: `workspace-summary:${message.id}`, anchorId: message.id, summary }] : []
  }

  const replyOf = (runId: string) => messages.filter(message => message.role === 'assistant' && message.run_id === runId && !isWorkspaceIntegrationNotice(message)).at(-1)
  const delegationRow = (card: Delegation): DelegationCardRow => ({
    kind: 'delegation',
    key: card.id,
    delegator: agentName(card.parentRunId),
    handed: card.runIds.map(id => {
      const said = replyOf(id), notice = said && roomRunNotice(said, runs)
      return { run: knownRuns[id]!, turn: turns[id], name: runAgentName(id, { ...facts, runs: knownRuns }) ?? t('conversation_ui.surface.agent'),
        reply: notice ? undefined : said?.content, failure: notice?.kind === 'failed' ? notice : undefined }
    }),
    openRunId: card.runIds.find(id => id === facts.openRunId),
  })

  // The person's own latest message, and any added to work that was running, says whether it arrived.
  const latestOwnMessage = shownMessages.filter(message => message.role === 'user' && message.user_id === viewerUserId).at(-1)?.id
  const deliveryOf = (message: RoomMessage): MessageDelivery | undefined => {
    if (!facts.deliveries || message.role !== 'user') return undefined
    const live = facts.deliveries.find(item => item.message_id === message.id)
    if (live) return messageDelivery(live.state)
    if (message.id !== latestOwnMessage) return undefined
    return runsDelivery(retryBatchRunIds(message).flatMap(id => runs[id] ? [runs[id]!] : []), message.run_id ?? undefined)
  }

  /** One message as the transcript shows it, inside a discussion or not. */
  const messageRow = (message: RoomMessage, whole = false): TranscriptRow => {
    const card = cards.get(message.id)
    if (card) return delegationRow(card)
    const notice = discussionNoticeOf(message)
    if (notice) return { kind: 'notice', key: message.id, message, notice, discussion: discussions[notice.discussion_id] }
    // A reference has no speaker, so it is not rendered as one.
    const reference = messageReference(message.metadata_json)
    if (reference) return { kind: 'reference', key: message.id, message, reference }
    const runIds = message.role === 'assistant' ? messageRunIds(message) : []
    const turn = replyTurns.get(message.id)
    const runId = replyRunId(message)
    return {
      kind: 'message',
      key: whole ? `opened:${message.id}` : message.id,
      message,
      clones: clonesOf(runIds),
      runIds,
      runs: Object.fromEntries(runIds.flatMap(id => runs[id] ? [[id, runs[id]]] : [])),
      delegatedRunIds: new Set(runIds.filter(id => delegated.has(id))),
      handledRunIds: new Set(runIds.filter(id => handled.has(id))),
      retryBlocked: Object.fromEntries(runIds.map(id => [id, retryBlocked(id)])),
      notice: notices.get(message.id)!,
      turn,
      turnUnread: !turn && message.role === 'assistant' && Boolean(message.run_id) && !refusedRuns.has(message.run_id!)
        && !facts.withheldTurns.has(message.run_id!) && runs[message.run_id!]?.effective_access_level !== 'summary',
      segment: turn && runId && !whole ? work.own.get(runId) : undefined,
      whole,
      delivery: deliveryOf(message),
      summary: message.role === 'assistant' && !whole ? summaryOf(message) : undefined,
    }
  }

  /** Rows for these items: each message, then the work that followed it, then the turns still without a reply. */
  const rowsOf = <Item,>(items: readonly Item[], messageOf: (item: Item) => RoomMessage | undefined, rowOf: (item: Item) => TranscriptRow): TranscriptRow[] =>
    items.flatMap(item => {
      const message = messageOf(item)
      if (!message) return [rowOf(item)]
      return [
        // Nothing of its own to read here; what followed it still is.
        ...(silent.has(message.id) ? [] : [rowOf(item)]),
        ...(work.rows.get(slotOfMessage.get(message.id)!) ?? []).map(turnRow),
        ...(looseSummaries.get(message.id) ?? []).flatMap(summaryRow),
      ]
    })

  const openedReply = facts.openRunId ? replyOf(facts.openRunId) : undefined

  return {
    opening: (work.rows.get(-1) ?? []).map(turnRow),
    rows: rowsOf(timelineItems, item => item.kind === 'message' ? item.message : undefined, item => {
      if (item.kind === 'message') return messageRow(item.message)
      const latest = lastSegment.get(item.discussionId) === item.segment
      return {
        kind: 'discussion',
        key: `discussion:${item.discussionId}:${item.messages[0]!.id}`,
        discussionId: item.discussionId,
        segment: item.segment,
        latest,
        discussion: discussions[item.discussionId],
        detail: discussionDetails[item.discussionId],
        messages: item.messages.filter(message => !cards.has(message.id)),
        rows: rowsOf(item.messages, message => message, message => messageRow(message)),
        closing: latest ? closingCards(railRuns.get(item.discussionId)) : [],
      }
    }),
    unanchored: closingCards(anchors.get(null)?.filter(id => !currentTail.has(id))),
    current: closingCards(currentTail),
    hasUnanchored: anchors.has(null),
    activity,
    opened: facts.openRunId ? {
      name: agentName(facts.openRunId) ?? t('conversation_ui.surface.agent'),
      delegatedBy: delegatedBy(facts.openRunId),
      rows: [
        ...handedOver.filter(card => card.parentRunId === facts.openRunId).map(delegationRow),
        openedReply ? messageRow(openedReply, true) : cardRow(facts.openRunId, true),
      ],
    } : undefined,
    unreadCardTurns: new Set([...carded].filter(id => inCard(id) && replied.has(id) && id !== facts.openRunId && runs[id]?.status === 'succeeded')),
  }
}

function uniqueIds(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}
