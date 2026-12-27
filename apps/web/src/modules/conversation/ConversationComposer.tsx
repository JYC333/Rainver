import { NoteCitationPicker } from './NoteCitationPicker'
import { EditorSnapshotPendingContext } from './useFileSnapshotRequest'
import { ConversationVoiceInput, type VoiceInputForm } from './ConversationVoiceInput'
import { useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'
import { Loader2, Paperclip, Send } from 'lucide-react'
import { ConversationDraftEditor, isLongPaste, withPastedText } from './ConversationDraftEditor'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import type { ConversationInputPart, RuntimePromptCapabilities } from '@rainver/protocol'
import { ConversationInputSendGuardContext, useConversationInputDraft, type ConversationInputFileSource } from './ConversationInputComposer'

/** One composer frame for direct chat, Rooms, and the Project sidecar. */
export function ConversationComposer({ accountNotes, submitForm = false, editor, pastedText, onPastedTextChange, textAttachmentLimit, controls, note, sending, inputDisabled = sending, sendDisabled, voiceSendDisabled = sendDisabled, onSend, attachments, renderInputReferences = true, inputAttachmentsEnabled = true, inputParts, onInputPartsChange, projectId, projectFolderId, fileSources, sessionId, inputResetToken, inputCapabilities, inputCapabilityMessage, voiceDestination, onTranscript, onVoiceSend, onPaste, onDragOver, onDrop }: {
  accountNotes?: boolean
  submitForm?: boolean
  editor: ReactNode
  pastedText?: string
  onPastedTextChange?: (value: string) => void
  textAttachmentLimit?: number
  controls?: ReactNode
  note?: ReactNode
  sending: boolean
  inputDisabled?: boolean
  sendDisabled: boolean
  voiceSendDisabled?: boolean
  onSend: () => void
  attachments?: ReactNode
  renderInputReferences?: boolean
  inputAttachmentsEnabled?: boolean
  inputParts?: ConversationInputPart[]
  onInputPartsChange?: (parts: ConversationInputPart[]) => void
  projectId?: string | null
  projectFolderId?: string | null
  fileSources?: ConversationInputFileSource[]
  sessionId?: string | null
  inputResetToken?: number
  inputCapabilities?: RuntimePromptCapabilities | null
  inputCapabilityMessage?: string | null
  voiceDestination?: string
  onTranscript?: (text: string) => void
  onVoiceSend?: (text: string) => void
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void
  onDrop?: (event: DragEvent<HTMLDivElement>) => void
}) {
  const { t } = useAppTranslation()
  const composerRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const textFileRef = useRef<HTMLInputElement>(null)
  const [textFileError, setTextFileError] = useState(false)
  const [loadingTextFile, setLoadingTextFile] = useState(false)

  async function attachTextFile(file: File) {
    if (!onPastedTextChange || !textAttachmentLimit || file.size > textAttachmentLimit) {
      setTextFileError(true)
      return
    }
    setLoadingTextFile(true)
    setTextFileError(false)
    try {
      const content = await file.text()
      const next = withPastedText(pastedText ?? '', `${file.name}\n\n${content}`)
      if (!content.trim() || content.includes('\0') || next.length > textAttachmentLimit) {
        setTextFileError(true)
        return
      }
      onPastedTextChange(next)
    } catch {
      setTextFileError(true)
    } finally {
      setLoadingTextFile(false)
    }
  }

  function restoreEditorFocus() {
    const focused = document.activeElement
    if (focused !== document.body && !composerRef.current?.contains(focused)) return
    editorRef.current?.querySelector<HTMLElement>('textarea:not(:disabled), [contenteditable="true"]')?.focus()
  }
  // The editor is out of sight while voice is held to talk, so it takes the focus back only once it shows again.
  const [voice, setVoice] = useState<VoiceInputForm | null>(null)
  const typeAgain = useRef(false)
  useLayoutEffect(() => {
    if (voice === 'hold' || !typeAgain.current) return
    typeAgain.current = false
    restoreEditorFocus()
  }, [voice])
  const inputDraft = useConversationInputDraft({
    parts: inputParts,
    extraAttachment: pastedText && onPastedTextChange ? <ConversationDraftEditor text={pastedText} onChange={onPastedTextChange} disabled={inputDisabled} /> : null,
    onPartsChange: onInputPartsChange,
    projectId,
    projectFolderId,
    fileSources,
    sessionId,
    disabled: inputDisabled,
    resetToken: inputResetToken,
  })
  const imageUnsupported = Boolean(inputParts?.some(part => part.kind === 'image') && (inputCapabilities?.image === false || inputCapabilityMessage))
  const [editorSnapshotPending, setEditorSnapshotPending] = useState(false)
  const draftCanSend = !editorSnapshotPending && !inputDraft.unresolved && !imageUnsupported && !loadingTextFile
  const canSend = !sendDisabled && draftCanSend
  const composer = (
    <ConversationInputSendGuardContext.Provider value={() => canSend}>
      <div ref={composerRef} data-conversation-input data-voice={voice ?? undefined}
        className="relative rounded-lg border border-border bg-background focus-within:ring-1 focus-within:ring-ring"
        onPasteCapture={event => {
          if (!onPastedTextChange || inputDisabled || event.currentTarget !== event.target && !event.currentTarget.contains(event.target as Node)
            || event.clipboardData.files?.length) return
          const text = event.clipboardData.getData?.('text/plain') ?? ''
          if (!text.trim() || !isLongPaste(text)) return
          event.preventDefault()
          event.stopPropagation()
          onPastedTextChange(withPastedText(pastedText ?? '', text))
        }}
        onPaste={event => { if(inputAttachmentsEnabled)inputDraft.onPaste(event); onPaste?.(event) }}
        onDragOver={event => { if(inputAttachmentsEnabled)inputDraft.onDragOver(event); onDragOver?.(event) }}
        onDrop={event => { if(inputAttachmentsEnabled)inputDraft.onDrop(event); onDrop?.(event) }}
        onDragLeave={inputDraft.onDragLeave}
      >
        {attachments ?? (inputAttachmentsEnabled?inputDraft.attachments:null)}
        <div className="min-w-0">
          {renderInputReferences && inputDraft.references}
          {imageUnsupported && <p className="border-b border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs text-destructive" role="alert">{inputCapabilityMessage ?? t('conversation_ui.composer.image_unsupported')}</p>}
          <div className="conversation-editor-viewport">
            <div ref={editorRef} className="conversation-editor-content"><EditorSnapshotPendingContext.Provider value={setEditorSnapshotPending}>{editor}</EditorSnapshotPendingContext.Provider></div>
          </div>
        </div>
        <div data-conversation-controls className="flex min-h-10 items-end justify-between gap-2 px-2 pb-2">
          <div data-voice-group className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {inputAttachmentsEnabled&&inputDraft.controls}
            {inputAttachmentsEnabled && textAttachmentLimit && <div className="flex items-center">
              <input ref={textFileRef} type="file" accept=".txt,.md,.csv,.json,.log,text/plain,text/markdown,text/csv,application/json"
                className="sr-only" aria-label={t('conversation_ui.input.attach_text_file')} tabIndex={-1}
                disabled={inputDisabled || loadingTextFile} onChange={event => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void attachTextFile(file)
                }} />
              <Button type="button" variant="ghost" size="icon-sm" disabled={inputDisabled || loadingTextFile}
                aria-label={t('conversation_ui.input.attach_text_file')} title={t('conversation_ui.input.attach_text_file')}
                onClick={() => textFileRef.current?.click()}><Paperclip className="size-4" /></Button>
            </div>}
            {textFileError && <span role="alert" className="text-xs text-destructive">{t('conversation_ui.input.text_file_invalid')}</span>}
            {onTranscript && <NoteCitationPicker account={accountNotes} insert={onTranscript} projectId={projectId} disabled={inputDisabled} />}
            {onTranscript && <ConversationVoiceInput key={voiceDestination ?? sessionId ?? 'draft'}
              disabled={inputDisabled} sendDisabled={!onVoiceSend || voiceSendDisabled || !draftCanSend}
              onTranscript={(text, send) => {
                if (send && onVoiceSend && !voiceSendDisabled && draftCanSend) onVoiceSend(text)
                else onTranscript(text)
              }} onFinished={restoreEditorFocus} onForm={setVoice} onKeyboard={() => { typeAgain.current = true }} />}
            {controls}
            {sending && <span role="status" className="text-xs text-muted-foreground">{t('conversation_ui.voice.sending')}</span>}
            {note && <span className="text-xs text-muted-foreground">{note}</span>}
          </div>
          <Button type="button" size="sm" disabled={!canSend} onClick={onSend} aria-label={t('conversation_ui.composer.send')}>
            {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
          </Button>
        </div>
      </div>
    </ConversationInputSendGuardContext.Provider>
  )
  return submitForm ? <form className="mt-3" onSubmit={event => {
    event.preventDefault()
    if (canSend) onSend()
  }}>{composer}</form> : composer
}
