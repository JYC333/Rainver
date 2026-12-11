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
import { ConversationComposer } from './ConversationComposer'
import { ConversationUserText } from './ConversationDraftEditor'
import { KnowledgeRetrievalToggle } from './KnowledgeRetrievalToggle'
import type { ConversationInputPart, RuntimePromptCapabilities } from '@rainver/protocol'
import { ConversationInputPartsView, type ConversationInputFileSource } from './ConversationInputComposer'

/**
 * What a surface hands this view for one entry in the transcript.
 *
 * A person's message is text. An Agent's is a turn — the parts it produced —
 * or, once it is history, the text it settled on. A surface that has the turn
 * passes it; one reading persisted messages back does not, and the reply
 * renders as prose.
 */
interface ConversationEntry {
  id: string
  role: 'user' | 'assistant'
  content: string
  systemMessage?:RoomMessage
  runId?: string
  outputRef?: string
  /** The live or replayed turn, when this surface has it. */
  turn?: RunTurn | null
  error?: boolean
  inputParts?: ConversationInputPart[]
  /** Rendered after the body — a reference card, an edit summary. */
  extra?: ReactNode
  /** Run actions belong below the bubble, so a status card cannot resize it. */
  runControls?: ReactNode
}

/**
 * The message list and composer every conversation surface shares.
 *
 * It renders a person's message as a bubble and an Agent's through
 * `ConversationTurn`, so the same turn looks the same in the Room, in a chat
 * panel, and beside a notebook. Callers own session, history and send state;
 * this is presentational.
 */
export function ConversationView({
  entries,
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
  runHref,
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
  entries: ConversationEntry[]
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
  runHref?: (entry: ConversationEntry) => string | undefined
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
      <Conversation className="flex-1 rounded-lg border border-border bg-card">
        <ConversationContent className="p-4">
        {loadingHistory && entries.length === 0 ? (
          <div className="flex h-full min-h-[220px] items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" /> Loading conversation…
          </div>
        ) : entries.length === 0 && !sending && !pendingControls ? (
          <EmptyState title={emptyTitle} description={emptyDescription} />
        ) : (
          <div className="flex flex-col gap-4">
            {entries.map(entry => (
              <ConversationEntryView key={entry.id} entry={entry} runHref={runHref?.(entry)} />
            ))}
            {pendingControls}
            {/*
              Only until *this* turn appears. A turn renders what it is doing
              — including that it has stopped and is waiting on the person —
              and a spinner beside it would say the opposite.

              The last entry, not any entry: once history reads its turns
              back, an older reply carrying one would otherwise suppress the
              indicator for every new message, leaving nothing at all between
              the send and the first frame.
            */}
            {sending && !entries[entries.length - 1]?.turn && (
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

function ConversationEntryView({ entry, runHref }: { entry: ConversationEntry; runHref?: string }) {
  if (entry.role === 'assistant' && entry.turn) {
    return (
      <div className="min-w-0" data-message-id={entry.id}>
        <ConversationTurn turn={entry.turn} runHref={runHref} />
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
              <AlertTriangle className="size-3" /> Could not complete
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
