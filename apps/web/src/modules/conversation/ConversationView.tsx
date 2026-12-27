import { useConversationScroll } from './mobile/useConversationScroll'
import { useAppTranslation } from '../../i18n'
import { ConversationTextEditor } from './ConversationTextEditor'
import { useVoiceContinuation, VoiceDestinationContext, type VoiceDestination } from './VoiceContinuation'
import { ConversationFilePreview } from "./ConversationFilePreview"
import { MarkdownOutputScope } from '../../components/ai-elements/markdownFileContext'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import type { RunTurn,RoomMessage } from '../../types/api'
import {WorkspaceIntegrationNotice,isWorkspaceIntegrationNotice} from './WorkspaceIntegrationNotice'
import {
  Conversation, ConversationContent, ConversationScrollButton,
} from '../../components/ai-elements/conversation'
import { Message, MessageContent, MessageResponse } from '../../components/ai-elements/message'
import { EmptyState } from '../../components/ui/empty-state'
import { ConversationTurn } from './ConversationTurn'
import { unreadTurn } from './settledTurn'
import { ConversationComposer } from './ConversationComposer'
import { ConversationUserText } from './ConversationDraftEditor'
import { KnowledgeRetrievalToggle } from './KnowledgeRetrievalToggle'
import type { ConversationInputPart, RuntimePromptCapabilities } from '@rainver/protocol'
import { ConversationInputPartsView, type ConversationInputFileSource } from './ConversationInputComposer'

/**
 * What a surface gives for one message of its transcript.
 *
 * A person's message is text. An Agent's is a turn — the parts it produced —
 * or, once it is history, the text it settled on. A surface that has the turn
 * passes it; one reading persisted messages back does not, and the reply
 * renders as prose.
 */
export interface ConversationEntry {
  id: string
  role: 'user' | 'assistant'
  content: string
  systemMessage?:RoomMessage
  runId?: string
  outputRef?: string
  /** The live or replayed turn, when this surface has it. */
  turn?: RunTurn | null
  /** That turn is being read: the reply keeps the line its work folds into. */
  turnReading?: boolean
  error?: boolean
  inputParts?: ConversationInputPart[]
  /** Rendered after the body — a reference card, an edit summary. */
  extra?: ReactNode
  /** Run actions belong below the bubble, so a status card cannot resize it. */
  runControls?: ReactNode
}

/**
 * The frame around a transcript and its composer, shared by the direct chat,
 * the notebook and the source goal. Callers own session, history and send
 * state; this is presentational.
 *
 * It is drawn again with every keystroke, because the draft is a prop. The
 * messages are not: the caller gives them as rows it keeps between keystrokes,
 * each a `ConversationEntryView`, so what a row is drawn from is decided where
 * its facts, permissions and commands are known.
 */
export function ConversationView({
  children,
  empty,
  awaitingTurn,
  sending,
  awaitingReceipt = sending,
  loadingHistory,
  input,
  onInputChange,
  pastedText,
  onPastedTextChange,
  onSend,
  onVoiceSend,
  voiceDestination,
  placeholder,
  emptyTitle,
  emptyDescription,
  composerDisabled = false,
  inputDisabled,
  composerNote,
  composerControls,
  inputParts = [],
  onInputPartsChange,
  inputAttachmentsEnabled,
  projectId,
  projectFolderId,
  inputFileSources,
  sessionId,
  inputResetToken,
  inputCapabilities,
  skillAgentId,
  pendingControls,
}: {
  /** The messages, in reading order. */
  children?: ReactNode
  /** Whether there is no message to show. */
  empty: boolean
  /**
   * A turn was asked for and nothing of it is on screen yet. Only until *this*
   * turn appears: a turn renders what it is doing, including that it has
   * stopped and is waiting on the person, and an indicator beside it would say
   * the opposite. An older reply that carries a turn is not this one.
   */
  awaitingTurn: boolean
  sending: boolean
  awaitingReceipt?: boolean
  loadingHistory: boolean
  input: string
  pastedText?: string
  onPastedTextChange?: (value: string) => void
  onInputChange: (value: string) => void
  onSend: () => void
  onVoiceSend?: (text: string) => void
  voiceDestination?: VoiceDestination
  placeholder: string
  emptyTitle: string
  emptyDescription: string
  composerDisabled?: boolean
  inputDisabled?: boolean
  /** Why the composer is disabled, when there is something worth saying. */
  composerNote?: ReactNode
  composerControls?: ReactNode
  inputParts?: ConversationInputPart[]
  inputAttachmentsEnabled?: boolean
  onInputPartsChange?: (parts: ConversationInputPart[]) => void
  projectId?: string | null
  projectFolderId?: string | null
  inputFileSources?: ConversationInputFileSource[]
  skillAgentId?: string | null
  pendingControls?: ReactNode
  sessionId?: string | null
  inputResetToken?: number
  inputCapabilities?: RuntimePromptCapabilities | null
}) {
  const continuation = useVoiceContinuation()
  const scrolling = useConversationScroll(sessionId ?? 'draft', !empty || !loadingHistory)
  const appendVoice = useRef<(text: string) => boolean>(() => false)
  appendVoice.current = text => {
    const combined = [input, text].filter(Boolean).join('\n\n')
    if (voiceDestination?.isDraftTextAllowed?.(combined) === false) return false
    onInputChange(combined)
    return true
  }
  const draftKey = voiceDestination?.draftKey
  useLayoutEffect(() => {
    if (draftKey && !composerDisabled) {
      return continuation?.registerDraftEditor(draftKey, text => appendVoice.current(text))
    }
  }, [continuation, draftKey, composerDisabled])
  return (
    <VoiceDestinationContext.Provider value={voiceDestination ?? null}>
    <div data-conversation-shortcut-scope className="flex h-full min-h-0 flex-col">
      {/*
        `Conversation` sticks to the bottom while new messages arrive and lets
        go the moment the reader scrolls up — which a plain scroll-on-update
        does not, and which matters most in the turn that is still growing.
      */}
      <Conversation instance={scrolling} className="min-h-0 flex-1 rounded-lg border border-border bg-card">
        <ConversationContent className="p-4">
        {loadingHistory && empty ? (
          <div className="flex h-full min-h-[220px] items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" /> Loading conversation…
          </div>
        ) : empty && !sending && !pendingControls ? (
          <EmptyState title={emptyTitle} description={emptyDescription} />
        ) : (
          <div className="flex flex-col gap-4">
            {children}
            {pendingControls}
            {awaitingTurn && (
              <Message from="assistant">
                <MessageContent>
                  <span className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" /> Thinking…
                  </span>
                </MessageContent>
              </Message>
            )}
          </div>
        )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <ConversationComposer submitForm inputAttachmentsEnabled={inputAttachmentsEnabled} pastedText={pastedText} onPastedTextChange={onPastedTextChange}
        editor={<ConversationTextEditor
          input={input}
          inputParts={inputParts} onInputPartsChange={onInputPartsChange}
          sessionId={sessionId} projectId={projectId} agentId={skillAgentId}
          onInputChange={onInputChange}
          onSend={onSend}
          placeholder={placeholder}
          disabled={composerDisabled}
        />}
        controls={sessionId !== undefined ? (
          <>
            <KnowledgeRetrievalToggle scopeId={sessionId} disabled={sending} />
            {composerControls}
          </>
        ) : composerControls}
        note={composerNote}
        sending={awaitingReceipt}
        inputDisabled={inputDisabled}
        voiceDestination={draftKey}
        voiceSendDisabled={composerDisabled || sending || loadingHistory}
        sendDisabled={composerDisabled || sending || loadingHistory || (!input.trim() && !pastedText?.trim() && inputParts.length === 0)}
        onSend={onSend}
        inputParts={inputParts}
        onInputPartsChange={onInputPartsChange}
        projectId={projectId}
        projectFolderId={projectFolderId}
        fileSources={inputFileSources}
        sessionId={sessionId}
        inputResetToken={inputResetToken}
        onVoiceSend={onVoiceSend}
        onTranscript={composerDisabled ? undefined : text => onInputChange(input ? input + '\n\n' + text : text)}
        inputCapabilities={inputCapabilities}
      />
    </div>
    </VoiceDestinationContext.Provider>
  )
}

/**
 * One message: a person's as a bubble, an Agent's through `ConversationTurn`,
 * so the same turn looks the same in the Room, in a chat panel, and in the
 * source goal.
 */
export function ConversationEntryView({ entry }: { entry: ConversationEntry }) {
  const { t } = useAppTranslation()
  const turn = entry.role !== 'assistant' ? undefined : entry.turn
    ?? (entry.runId && entry.content && !entry.error && !entry.systemMessage && !entry.inputParts?.length ? unreadTurn(entry.runId, entry.content, entry.outputRef) : undefined)
  if (turn) {
    return (
      <div className="min-w-0" data-message-id={entry.id}>
        <ConversationTurn turn={turn} unread={entry.turn ? undefined : entry.turnReading ? 'reading' : 'not_read'} />
        {entry.extra}
        {entry.runControls && <div className="w-fit min-w-0 max-w-[95%]">{entry.runControls}</div>}
      </div>
    )
  }

  return (
    <div className="min-w-0" data-message-id={entry.id}>
      <Message from={entry.role}>
        <MessageContent>
          {entry.error && (
            <span className="flex items-center gap-1.5 text-xs text-destructive">
              <AlertTriangle className="size-3" /> {t('conversation_ui.turn.failed')}
            </span>
          )}
          <ConversationInputPartsView parts={entry.inputParts} text={entry.content} />
          {entry.role === 'user' ? <ConversationUserText text={entry.content} />
            : entry.systemMessage && isWorkspaceIntegrationNotice(entry.systemMessage) ? <WorkspaceIntegrationNotice message={entry.systemMessage} />
            : entry.content && (entry.runId ? <ConversationFilePreview key={entry.runId} runId={entry.runId}><MarkdownOutputScope outputRef={entry.outputRef}><MessageResponse>{entry.content}</MessageResponse></MarkdownOutputScope></ConversationFilePreview> : <MessageResponse>{entry.content}</MessageResponse>)}
          {entry.extra}
        </MessageContent>
      </Message>
      {entry.runControls && (
        <div className={`w-fit min-w-0 max-w-[95%] ${entry.role === 'user' ? 'ml-auto' : ''}`}>
          {entry.runControls}
        </div>
      )}
    </div>
  )
}
