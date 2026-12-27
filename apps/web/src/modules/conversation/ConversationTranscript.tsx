import { createContext, memo, useContext, type FunctionComponent, type ReactNode } from 'react'
import { Bot } from 'lucide-react'
import { MarkdownOutputScope } from '../../components/ai-elements/markdownFileContext'
import { MessageResponse } from '../../components/ai-elements/message'
import { useAppTranslation } from '../../i18n'
import { formatConversationTimestamp, formatDateTime } from '../../i18n/format'
import type { ChatActionPreview, Run, RunTurn, SpaceMember } from '../../types/api'
import { ReferenceMessage } from '../agent_groups/conversation/ReferenceMessage'
import { useAttentionViewing } from '../agent_work/AgentAttentionProvider'
import { ActionPreviewCards, type ActionDecision } from './ActionPreviewCard'
import { AwaitingAnswerMarker } from './AwaitingAnswerMarker'
import { ConversationUserText } from './ConversationDraftEditor'
import { ConversationFilePreview } from './ConversationFilePreview'
import { ConversationInputPartsView } from './ConversationInputComposer'
import { ConversationRunControls } from './ConversationRunControls'
import { ConversationTurn } from './ConversationTurn'
import { DelegationCard } from './DelegationCard'
import { DiscussionGroup, DiscussionNoticeCard } from './DiscussionGroup'
import { MessageDeliveryState } from './MessageDeliveryState'
import { queuedRunLabel } from './queuedRunLabel'
import { runFailureText } from './runFailureText'
import { messageOutputRef, unreadTurn } from './settledTurn'
import {
  canFoldDelegatedReply, isInlineActionPreview, isSettledRoomReply, metadataActionPreviews, sameRow, speakerName,
  type DelegationCardRow, type DiscussionNoticeRow, type DiscussionRow, type EarlierWorkRow, type MessageRow, type ReferenceRow,
  type RowClones, type SummaryRow, type TranscriptFacts, type TranscriptRow, type TurnCardRow, type WorkspaceSummaryPlan,
} from './transcriptView'
import { TurnWorkspaceSummary } from './TurnWorkspaceSummary'
import type { MergeHolds } from './turnWorkspacePresentation'
import { isWorkspaceIntegrationNotice, WorkspaceIntegrationNotice } from './WorkspaceIntegrationNotice'

/**
 * What every row of one transcript shares. A row is drawn again when its own
 * facts or anything here changes, a command included, so the owner memoizes it
 * and gives each command one identity for as long as it does the same thing.
 */
export interface TranscriptFrame {
  sessionId: string | null
  spaceId?: string
  projectId: string | null
  compact: boolean
  viewerUserId: string | null
  agents: Array<{ id: string; name: string; kind?: string }>
  humans: SpaceMember[]
  /** The reader's day and time zone: every date in a row is written against them. */
  clock: string
  /** The Space's warning line for a subscription. */
  warnPct?: number
  /**
   * Whether messages may be picked at all. False for a conversation that does
   * not exist yet: a reference names the conversation its messages came from,
   * and there is no transcript to select from before a draft has been opened.
   */
  canPick: boolean
  onPick: (messageId: string, picked: boolean) => void
  onRetry?: (runId: string) => Promise<void>
  onActionDecision?: (preview: ChatActionPreview, action: ActionDecision) => Promise<void>
  onStopDiscussion?: (discussionId: string) => Promise<void>
  onExtendDiscussion?: (discussionId: string, rounds: number) => Promise<void>
  onContinueAnyway?: () => Promise<void>
  /** Which batches the summary under this message displays now. */
  onSummaryPresented: (anchorId: string, changeSetIds: readonly string[]) => void
  /** Reads a delegated Agent's whole process beside the conversation. */
  onOpenRun: (runId: string) => void
}

/** What only workspace summaries follow, apart from the frame because it moves with every Project change. */
export const TranscriptWorkspace = createContext<{ mergeHolds?: MergeHolds; liveRevision?: number }>({})

/** Whether a turn may be read or streamed at all: its body is not withheld. */
export const turnReadable = (run: Run) => run.effective_access_level !== 'summary'

/**
 * One row, drawn again only for a row, a frame or a pick that says something
 * else than the one on screen: React's own record of what it drew decides, so
 * a keystroke or a frame of one reply leaves the others as they are.
 */
function transcriptRow<Props extends { row: TranscriptRow }>(Row: FunctionComponent<Props>) {
  return memo(Row, ({ row: drawn, ...shown }, { row, ...next }) => sameRow(drawn, row)
    && Object.entries(shown).every(([prop, value]) => Object.is(value, next[prop as keyof typeof next])))
}

/** Rows in reading order. */
export const TranscriptRows = memo(function TranscriptRows(props: { rows: readonly TranscriptRow[]; frame: TranscriptFrame; picked: ReadonlySet<string> }) {
  return <>{transcriptRows(props)}</>
})

function transcriptRows({ rows, frame, picked }: { rows: readonly TranscriptRow[]; frame: TranscriptFrame; picked: ReadonlySet<string> }): ReactNode[] {
  return rows.map(row => {
    switch (row.kind) {
      case 'message': return <RoomMessageView key={row.key} row={row} frame={frame} picked={picked.has(row.message.id)} />
      case 'card': return <RoomAgentTurn key={row.key} row={row} frame={frame} />
      case 'work': return <EarlierTurnWork key={row.key} row={row} frame={frame} />
      case 'summary': return <LooseSummary key={row.key} row={row} frame={frame} />
      case 'notice': return <NoticeCard key={row.key} row={row} frame={frame} />
      case 'reference': return <Reference key={row.key} row={row} frame={frame} />
      case 'delegation': return <HandedOver key={row.key} row={row} frame={frame} />
      case 'discussion': return <Discussion key={row.key} row={row} frame={frame} picked={picked} />
    }
  })
}

const HandedOver = transcriptRow(function HandedOver({ row, frame }: { row: DelegationCardRow; frame: TranscriptFrame }) {
  return <DelegationCard delegator={row.delegator} rows={row.handed} openRunId={row.openRunId} onOpen={frame.onOpenRun} sessionId={frame.sessionId} spaceId={frame.spaceId} />
})

const Discussion = transcriptRow(function Discussion({ row, frame, picked }: { row: DiscussionRow; frame: TranscriptFrame; picked: ReadonlySet<string> }) {
  return (
    <DiscussionGroup
      discussionId={row.discussionId}
      segment={row.segment}
      latest={row.latest}
      discussion={row.discussion}
      detail={row.detail}
      warnPct={frame.warnPct}
      messages={row.messages}
      agents={frame.agents}
      onStop={frame.onStopDiscussion}
      onExtend={frame.onExtendDiscussion}
      onContinueAnyway={frame.onContinueAnyway}
    >
      {transcriptRows({ rows: row.rows, frame, picked })}
      {transcriptRows({ rows: row.closing, frame, picked })}
    </DiscussionGroup>
  )
})

const NoticeCard = transcriptRow(function NoticeCard({ row, frame }: { row: DiscussionNoticeRow; frame: TranscriptFrame }) {
  return <DiscussionNoticeCard message={row.message} notice={row.notice} discussion={row.discussion} agents={frame.agents} onExtend={frame.onExtendDiscussion} />
})

const Reference = transcriptRow(function Reference({ row, frame }: { row: ReferenceRow; frame: TranscriptFrame }) {
  return <ReferenceMessage message={row.message} reference={row.reference} humans={frame.humans} viewerUserId={frame.viewerUserId} projectId={frame.projectId} />
})

/** Who a Run a row names is, by the row's own numbers. */
function runSpeaker(run: Run | undefined, agents: TranscriptFrame['agents'], clones: RowClones, t: TranscriptFacts['t']): string | undefined {
  const name = agents.find(agent => agent.id === run?.agent_id)?.name
  return name && run && speakerName(name, clones[run.id], t)
}

/** One request group's workspace summary, claimed under the message that anchors it. */
function WorkspaceSummary({ anchorId, summary, frame }: { anchorId: string; summary: WorkspaceSummaryPlan; frame: TranscriptFrame }) {
  const { t } = useAppTranslation()
  const { mergeHolds, liveRevision } = useContext(TranscriptWorkspace)
  return (
    <TurnWorkspaceSummary
      runs={summary.runs}
      exclude={summary.exclude}
      onPresented={ids => frame.onSummaryPresented(anchorId, ids)}
      mergeHolds={mergeHolds}
      liveRevision={liveRevision}
      projectId={frame.projectId}
      agentName={run => runSpeaker(run, frame.agents, summary.clones, t)}
    />
  )
}

const LooseSummary = transcriptRow(function LooseSummary({ row, frame }: { row: SummaryRow; frame: TranscriptFrame }) {
  return <div className="flex w-full justify-start pr-6"><WorkspaceSummary anchorId={row.anchorId} summary={row.summary} frame={frame} /></div>
})

const RoomMessageView = transcriptRow(function RoomMessageView({ row, frame, picked }: {
  row: MessageRow
  frame: TranscriptFrame
  /** Selected to be copied elsewhere. */
  picked: boolean
}) {
  const { message, runIds, runs, delegatedRunIds, handledRunIds, notice, turn, segment } = row
  const { compact, viewerUserId, agents, humans, projectId, onRetry } = frame
  // A notice is the server's record, not something anybody said. One picked before its Run
  // loaded keeps its control, so the person can take it out; the server refuses it anyway.
  const pickable = frame.canPick && (picked || !notice)
  const { t } = useAppTranslation()
  const mine = message.role === 'user'
  const system = message.role === 'system'
  const human = humans.find(member => member.user_id === message.user_id)
  const label = system
    ? t('conversation_ui.surface.execution')
    : mine
    ? (message.author_display_name || human?.display_name || (message.user_id === viewerUserId ? t('conversation_ui.surface.you') : t('conversation_ui.surface.person')))
    : speakerName(agents.find(agent => agent.id === message.sender_agent_id)?.name ?? t('conversation_ui.surface.agent'), message.run_id ? row.clones[message.run_id] : undefined, t)
  // Explicit delegation only: parent_run_id alone also marks serial queueing.
  const delegated = message.role === 'assistant' && delegatedRunIds.size > 0
  const foldReply = !row.whole && canFoldDelegatedReply(message, runIds, runs, turn, delegated, handledRunIds)
  const previews = metadataActionPreviews(message.metadata_json)
  const previewRunId = message.run_id ?? (runIds.length === 1 ? runIds[0] : null)
  // The reply's producing launch, recorded when it was saved: before its turn
  // loads, and after the saved text replaces the streamed one, its output
  // links still open that launch's files only.
  const replyOutputRef = messageOutputRef(message.metadata_json)
  const reply = notice ? (turn
    ? <ConversationTurn turn={turn} segment={segment && { ...segment, own: true }} className="max-w-none" />
    : <p className="text-sm">{notice.kind === 'failed' ? runFailureText(t, notice.error_code, notice.detail)
      : t(message.metadata_json?.attention_kind === 'authorization' ? 'conversation_ui.turn.review_authorization' : 'conversation_ui.turn.review')}</p>) : <>
    <ConversationInputPartsView parts={message.input_parts} text={message.content} />
    {isWorkspaceIntegrationNotice(message)?<WorkspaceIntegrationNotice message={message}/>:turn
      ? <ConversationTurn turn={turn} segment={segment && { ...segment, own: true }} className="max-w-none" />
      : mine ? <ConversationUserText text={message.content} />
      : message.content && message.run_id && !system
      ? <ConversationTurn turn={unreadTurn(message.run_id, message.content, replyOutputRef)} unread={row.turnUnread ? 'reading' : 'not_read'} className="max-w-none" />
      : message.content && (previewRunId && !system ? <ConversationFilePreview key={previewRunId} runId={previewRunId}><MarkdownOutputScope outputRef={replyOutputRef ?? undefined}><MessageResponse>{message.content}</MessageResponse></MarkdownOutputScope></ConversationFilePreview> : <MessageResponse>{message.content}</MessageResponse>)}
  </>
  return (
    // Who said it has to be readable at a glance in a column of mixed-language
    // text, so the two sides differ in alignment, fill and edge at once.
    <div
      className={`group ${mine ? 'flex justify-end pl-6' : 'flex w-full justify-start lg:pr-6'} ${picked ? 'bg-accent/40' : ''}`}
      data-role={system ? 'system' : mine ? 'user' : 'agent'}
      data-message-id={message.id}
    >
      {pickable && (
        // Shown on hover, or whenever anything is picked, so the transcript
        // reads as a transcript until somebody wants to take something out of
        // it. `mine` bubbles sit on the right, so the control leads there too.
        <label className={`flex shrink-0 items-start pt-2 ${mine ? 'order-last pl-2' : 'pr-2'} ${picked ? '' : 'opacity-0 focus-within:opacity-100 group-hover:opacity-100'}`}>
          <input
            type="checkbox"
            checked={picked}
            aria-label={t('conversation_ui.surface.pick_message')}
            onChange={event => frame.onPick(message.id, event.target.checked)}
          />
        </label>
      )}
      <div className={`min-w-0 ${mine ? (compact ? 'max-w-full' : 'max-w-[82%]') : 'w-full max-w-none'}`}>
        <div className={system
          ? 'min-w-0 max-w-full rounded-lg border border-dashed border-border bg-muted/30 px-3 py-2 text-muted-foreground'
          : mine
          ? 'min-w-0 max-w-full rounded-2xl rounded-br-sm bg-accent px-4 py-3 text-foreground'
          : 'w-fit min-w-0 max-w-full rounded-2xl rounded-bl-sm bg-muted/40 px-3 py-2'}>
          <div className="mb-1 flex min-w-0 items-center gap-2 text-[11px] font-medium text-muted-foreground">
            {!mine && <Bot className="size-3.5 shrink-0" />}
            <span className="truncate">{label}</span>
            <time dateTime={message.created_at} title={formatDateTime(message.created_at)} className="min-w-0">
              {formatConversationTimestamp(message.created_at)}
            </time>
          </div>
          {/*
            An Agent reply is its turn, when one is held: the reply with the
            work that produced it folded above. A plain bubble cannot show that.

            The state is the turn's own. The server decides it in one place
            (`turnReadModel.turnState`) with facts a client does not have — that
            a `degraded` Run still carries a usable reply, that a chat Run
            reaches `succeeded` before its reply is written — and re-deriving it
            here from the Run's status produces a second, worse answer. Only the
            prose is replaced, with what was actually saved.
          */}
          {foldReply ? <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">{t('conversation_ui.surface.delegated_result')}</summary>
            <div className="mt-2">
              {reply}
              <ActionPreviewCards previews={previews.filter(preview => !isInlineActionPreview(preview))} viewerUserId={viewerUserId} />
            </div>
          </details> : reply}
          {message.metadata_json?.awaiting_answer && <AwaitingAnswerMarker />}
          <ActionPreviewCards
            previews={foldReply ? previews.filter(isInlineActionPreview) : previews}
            viewerUserId={viewerUserId}
            onDecision={frame.onActionDecision}
            testId={`previews-${message.id}`}
          />
        </div>
        {runIds.filter(runId => runs[runId] && !handledRunIds.has(runId)).map(runId => (
          <ConversationRunControls
            key={runId}
            runId={runId}
            run={runs[runId]}
            projectId={projectId}
            onRetry={delegatedRunIds.has(runId) ? undefined : onRetry}
            retryBlocked={row.retryBlocked[runId]}
            showStatus={false}
            workspaceSummary={false}
            turnSettled={(message.run_id === runId && isSettledRoomReply(message))
              || (turn?.run_id === runId && (turn.state === 'done' || turn.state === 'failed'))}
            // If a saved Agent reply ever names several Runs, keep each
            // reply-side control explicitly attributed to its speaker.
            agentLabel={runIds.length > 1 ? runSpeaker(runs[runId], agents, row.clones, t) ?? t('conversation_ui.surface.agent') : undefined}
          />
        ))}
        {row.delivery && <MessageDeliveryState messageId={message.id} delivery={row.delivery} />}
        {row.summary && <div className="mt-2 empty:hidden"><WorkspaceSummary anchorId={message.id} summary={row.summary} frame={frame} /></div>}
      </div>
    </div>
  )
})

function AgentTurnName({ agentName, delegatedBy, at }: { agentName?: string; delegatedBy?: string; at?: string }) {
  const { t } = useAppTranslation()
  return (
    <div className="mb-1 flex min-w-0 items-center gap-2 text-[11px] font-medium text-muted-foreground">
      <Bot className="size-3.5 shrink-0" />
      <span className="truncate">{agentName ?? t('conversation_ui.surface.agent')}</span>
      {delegatedBy && <span className="shrink-0 font-normal">{t('conversation_ui.surface.delegated_by', { name: delegatedBy })}</span>}
      {at && <time dateTime={at} title={formatDateTime(at)} className="shrink-0">{formatConversationTimestamp(at)}</time>}
    </div>
  )
}

/**
 * What an Agent did before a later message arrived, kept where it happened.
 * The turn's state, controls and reply stay with its card or reply below.
 */
const EarlierTurnWork = transcriptRow(function EarlierTurnWork({ row }: { row: EarlierWorkRow; frame: TranscriptFrame }) {
  const { runId, turn, segment, agentName, delegatedBy } = row
  return (
    <div className="flex w-full justify-start lg:pr-6" data-role="agent" data-testid={`turn-work-${runId}`}>
      <div className="w-full min-w-0">
        <AgentTurnName agentName={agentName} delegatedBy={delegatedBy} at={segment.parts[0]?.started_at} />
        <ConversationTurn turn={turn} segment={{ ...segment, own: false }} className="max-w-none" />
      </div>
    </div>
  )
})

/**
 * An Agent turn in progress, as its own message. The Agent speaks here, not
 * under the person's message. Do not put the Run's badge, link, status, or
 * streaming text under the person: while the Agent works there is then no
 * Agent-side bubble, and after it replies the status stays under the person.
 */
const RoomAgentTurn = transcriptRow(function RoomAgentTurn({ row, frame }: { row: TurnCardRow; frame: TranscriptFrame }) {
  const { runId, turn, segment, agentName, delegatedBy, run, withheld } = row
  const { t } = useAppTranslation()
  const waitingForAgents = run?.status === 'waiting_for_dependency'
  const waiting = !run || run.status === 'queued' || waitingForAgents
  useAttentionViewing(frame.spaceId, frame.sessionId, {
    ready: !waiting && !withheld,
    results: turn?.result_version ? [{ run_id: runId, ...turn.result_version }] : [],
  })
  const isWork = (part: RunTurn['parts'][number]) => part.type !== 'reasoning' && part.type !== 'action_preview'
    && (part.type !== 'text' || Boolean(part.text.trim()))
  const hasWork = run?.started_at && turn?.parts.some(isWork)
  const own = segment && { ...segment, own: true }
  // Until the first output, the name, working indicator and stop action can share a line.
  const inline = !delegatedBy && !turn?.model_selection && !turn?.parts.length
    && (run?.status === 'queued' || (run?.status === 'running' && turn?.state === 'working'))
  return (
    <div className="group flex w-full justify-start lg:pr-6" data-role="agent" data-testid={`turn-${runId}`}>
      <div className={`w-full min-w-0 ${inline ? 'max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:gap-x-2 max-lg:[&>*]:my-0 max-lg:[&>*]:w-auto max-lg:[&>:last-child]:ml-auto' : ''}`}>
        <AgentTurnName agentName={agentName} delegatedBy={delegatedBy} />
        {waiting && <p className="text-sm text-muted-foreground">
          {waitingForAgents ? t(hasWork ? 'conversation_ui.surface.waiting_agents' : 'conversation_ui.surface.waiting_previous')
            : run?.status === 'queued' ? t(queuedRunLabel(turn)) : t('conversation_ui.surface.checking')}
        </p>}
        {waitingForAgents && turn && hasWork && (own?.parts ?? turn.parts).some(isWork) && (
          <details className="mt-1">
            <summary data-conversation-disclosure className="w-fit cursor-pointer rounded px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground">
              {t('conversation_ui.surface.work_before_wait')}
            </summary>
            <div className="mt-1">
              <ConversationTurn turn={turn} segment={own} className="max-w-none" paused />
            </div>
          </details>
        )}
        {!waiting && (turn
          ? <ConversationTurn turn={turn} segment={own} className="max-w-none" />
          // A summary-only Run's turn is never read, and a refused one is not
          // read again, so nothing is loading: say that its work is withheld
          // rather than wait for it forever.
          : <p className="text-sm text-muted-foreground">{withheld || !turnReadable(run) ? t('conversation_ui.surface.details_withheld')
            : ['failed', 'succeeded', 'degraded', 'cancelled', 'orphaned'].includes(run.status) ? t('conversation_ui.surface.loading_result') : t('conversation_ui.surface.starting')}</p>)}
        {run && <ConversationRunControls runId={runId} run={run} projectId={frame.projectId} onRetry={row.delegated ? undefined : frame.onRetry} retryBlocked={row.retryBlocked} turnFailed={turn?.state === 'failed'} turnSettled={turn?.state === 'done' || turn?.state === 'failed'} showStatus={false} workspaceSummary={false} />}
      </div>
    </div>
  )
})
