import { memo } from 'react'
import type { ConversationInputPart } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import type { ChatActionPreview, RoomMessage, RunTurn } from '../../types/api'
import { ActionPreviewCards } from '../conversation/ActionPreviewCard'
import { ConversationRunControls } from '../conversation/ConversationRunControls'
import { ConversationLink as Link } from '../conversation/ConversationScope'
import { ConversationEntryView } from '../conversation/ConversationView'
import { GmailSummaryShare } from '../sources/gmail/GmailSummaryShare'

/** One message of a direct chat. Its owner replaces the object when it says something new, and keeps it otherwise. */
export interface ChatMessage {
  id?: string
  role: string
  content: string
  error?: boolean
  /** The live turn, while the Agent is working on this reply. */
  turn?: RunTurn | null
  /** The turn of this saved reply is being read. */
  turnReading?: boolean
  actionPreviews?: ChatActionPreview[]
  artifactRefs?: string[]
  runId?: string
  outputRef?: string
  runIds?: string[]
  inputParts?: ConversationInputPart[]
  gmailResult?: boolean
  systemMessage?: RoomMessage
  /**
   * The key of the submission this entry belongs to, while the server has not
   * confirmed it. Sending the same submission again replaces these entries.
   */
  submission?: string
  /**
   * The page's access to the Run its turn, or words not saved as a message, were read under. It shows them for as long
   * as that lasts (`readable`).
   */
  access?: AbortSignal
}

/**
 * What every row shares besides its own message: names, permissions, commands
 * and the reader's clock, as in the Room's `TranscriptFrame`. Another value of
 * any of them draws every row, so none keeps a command or a permission that
 * has ended. The owner keeps the object the same until then.
 */
export interface ChatFrame {
  spaceId: string
  projectId?: string
  viewerUserId: string | null | undefined
  /** The reader's day and time zone: every date in a row is written against them. */
  clock: string
  /** Run controls wait until the opening read has said which turns are still going. */
  runControls: boolean
  onRetry: (runId: string) => Promise<void>
}

/** The Runs a person's message started, the newest last: its own, then its retries. */
const startedRunIds = (message: ChatMessage) => message.runIds ?? (message.runId ? [message.runId] : [])

/** The Run whose turn failed, when this is a reply that did. */
function failedRunId(message: ChatMessage): string | undefined {
  // A failure with nothing streamed settles without a turn and is marked as an error.
  const failed = message.role !== 'user' && (message.turn ? message.turn.state === 'failed' : message.error === true)
  return failed ? message.turn?.run_id ?? message.runId : undefined
}

/**
 * The messages of a direct chat. Typing changes none of what it is given. A
 * streamed frame replaces one message, and only that row is drawn again.
 */
export const ChatTranscript = memo(function ChatTranscript({ messages, last, unrepliedFailedTurns, frame }: {
  messages: readonly ChatMessage[]
  /** Draws only so many of the newest. */
  last?: number
  /** Failed turns that wrote no reply: only the controls of the message that started them say so. */
  unrepliedFailedTurns: readonly RunTurn[]
  frame: ChatFrame
}) {
  const started = new Set(messages.flatMap(message => message.role === 'user' ? startedRunIds(message) : []))
  // A turn's state is held on the reply, but its Run's controls sit under the
  // person's message: they are matched by Run ID, so a completed Run whose reply
  // was not delivered says why it is not retried.
  const failed = new Set([...unrepliedFailedTurns.map(turn => turn.run_id), ...messages.map(failedRunId)])
  return messages.map((message, index) => {
    if (last && index < messages.length - last) return null
    const id = message.id ?? `entry-${index}`
    const newest = message.role === 'user' ? startedRunIds(message).at(-1) : message.turn?.run_id
    return <ChatRow key={id} id={id} message={message} frame={frame}
      startedHere={newest !== undefined && started.has(newest)}
      turnFailed={newest !== undefined && failed.has(newest)} />
  })
})

const ChatRow = memo(function ChatRow({ id, message, startedHere, turnFailed, frame }: {
  id: string
  message: ChatMessage
  /** The message that started this row's Run is in the transcript, and carries its controls. */
  startedHere: boolean
  /** The turn of this row's newest Run failed. */
  turnFailed: boolean
  frame: ChatFrame
}) {
  const { t } = useAppTranslation()
  const { spaceId, projectId } = frame
  const mine = message.role === 'user'
  const runIds = mine ? startedRunIds(message)
    // A blocked reply whose own message is not loaded still offers its decision.
    : message.turn?.state === 'blocked' && !startedHere ? [message.turn.run_id] : []
  return <ConversationEntryView entry={{
    id,
    role: mine ? 'user' : 'assistant',
    content: message.content,
    systemMessage: message.systemMessage,
    runId: message.runId,
    outputRef: message.outputRef,
    inputParts: message.inputParts,
    turn: message.turn,
    turnReading: message.turnReading,
    error: message.error,
    extra: (
      <>
        <ActionPreviewCards previews={message.actionPreviews ?? []} viewerUserId={frame.viewerUserId} />
        {message.gmailResult && message.id && projectId && (
          <GmailSummaryShare spaceId={spaceId} projectId={projectId} messageId={message.id} content={message.content} />
        )}
        {message.artifactRefs?.length ? <div className="mt-2 flex flex-wrap gap-3 text-[11px]">
          {message.artifactRefs.map((artifactId, index) => <Link key={artifactId} className="text-accent-foreground hover:underline" to={`/artifacts/${artifactId}`}>{t('conversation_ui.chat.produced_artifact', { index: index + 1 })}</Link>)}
        </div> : null}
      </>
    ),
    // Only the newest Run of a message can be retried: an earlier one
    // was already replaced by a retry, and running it again would
    // repeat an instruction that has since been carried out.
    runControls: frame.runControls && runIds.length > 0 ? runIds.map(runId => <ConversationRunControls
      key={runId}
      runId={runId}
      projectId={projectId}
      onRetry={mine && runId === runIds.at(-1) ? frame.onRetry : undefined}
      turnFailed={runId === runIds.at(-1) && turnFailed}
    />) : undefined,
  }} />
})
