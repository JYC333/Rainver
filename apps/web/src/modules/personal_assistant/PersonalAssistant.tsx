import { createPortal } from 'react-dom'
import { fitDirectChatViewport } from '../conversation/mobile/useMobileConversation'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, Minus } from 'lucide-react'
import { ConversationChairSelect } from '../conversation/ConversationChair'
import { personalAddresses, participantInstruction, ROOM_CONVERSATION_PROJECTION, ROOM_MESSAGE_PROJECTION } from '@rainver/protocol'
import type { ConversationInputPart, PersonalAccountContinuedModelPage, PersonalAccountModelDelivery, PersonalAccountReadDisplay, PersonalAccountReadResult, PersonalAssistantConversation, PersonalAssistantModelSource, PersonalAssistantRead, PersonalAssistantReadResult } from '@rainver/protocol'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import { runsApi } from '../../api/runs'
import { SpaceLink } from '../../core/spaceNav'
import { personalAssistantApi } from '../../api/personalAssistant'
import { Button } from '../../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible'
import { DialogClose, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { useSpace } from '../../contexts/SpaceContext'
import { ConversationInputPartsView } from '../conversation/ConversationInputComposer'
import { ConversationUserText, withPastedText } from '../conversation/ConversationDraftEditor'
import { ConversationComposer } from '../conversation/ConversationComposer'
import { ConversationScope } from '../conversation/ConversationScope'
import { ConversationTextEditor } from '../conversation/ConversationTextEditor'
import { AwaitingAnswerMarker } from '../conversation/AwaitingAnswerMarker'
import { ActionPreviewCards } from '../conversation/ActionPreviewCard'
import { useAppTranslation } from '../../i18n'
import { shortcutLabel } from '../../lib/keyboardShortcuts'
import { readConversationDraft, writeConversationDraft } from '../conversation/conversationDraft'
import { editedPrefix, trimmedPrefix } from './personalDraft'
import { RoomHandoff } from './RoomHandoff'

/** The typed form of choosing a chair; a name it cannot carry is not offered. */
const chairInstruction = (name: string) => `请让 ${name} 主持`

export function PersonalAssistant({ host, open, desktop, launcher, close, markSeen, sessionId, inactive }: { sessionId?: string; inactive?: boolean; host?: HTMLDivElement | null; open: boolean; close: () => void; desktop: boolean; launcher: RefObject<HTMLButtonElement | null>; markSeen: (id: string | null) => void }) {
  const { t } = useAppTranslation()
  const { personalSpaceId, userId } = useSpace()
  const destination = `personal:${userId}:${sessionId ?? 'main'}`
  const [saved] = useState(() => readConversationDraft(destination))
  const [conversation, setConversation] = useState<PersonalAssistantConversation>()
  const [older, setOlder] = useState<PersonalAssistantConversation['messages']>([])
  const [hasOlder, setHasOlder] = useState(false)
  const [draft, setDraft] = useState(saved?.text ?? '')
  // A legacy literal draft gives no evidence that any name was typed.
  const [typedEnd, setTypedEnd] = useState(saved?.typed_end ?? (saved?.literal === false ? saved.text.length : 0))
  const pasteStart = useRef<number | undefined>(undefined)
  const literal = typedEnd < draft.length
  const prefix = trimmedPrefix(draft, typedEnd)
  const [pastedText, setPastedText] = useState(saved?.pasted_text ?? '')
  const [inputParts, setInputParts] = useState<ConversationInputPart[]>(saved?.input_parts ?? [])
  useEffect(() => {
    writeConversationDraft({ destination, text: draft, literal, typed_end: prefix, pasted_text: pastedText, input_parts: inputParts })
  }, [destination, draft, literal, prefix, pastedText, inputParts])
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState(false)
  const [mode, setMode] = useState<'chat' | 'rooms' | PersonalAssistantRead['kind']>('chat')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<PersonalAssistantReadResult>()
  const [reading, setReading] = useState(false)
  const conversationRevision = useRef(0)
  const refreshConversation = useRef<(() => void) | null>(null)
  const scope = useRef<AbortController | null>(null)
  const search = useRef<AbortController | null>(null)
  const pending = useRef<{ key: string; id: string } | null>(null)
  const transcriptViewport = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const polling = open
  const lastMessage = conversation?.messages.at(-1)?.id
  // A concurrent WeChat reply can move the latest window while paging history.
  const seen = new Set(conversation?.messages.map(message => message.id))
  const messages = [...older.filter(message => !seen.has(message.id)), ...conversation?.messages ?? []]

  useEffect(() => {
    if (!polling) { setReading(false); return }
    const controller = new AbortController()
    scope.current = controller
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      const revision = conversationRevision.current
      // A send whose receipt was lost: the read says whether the turn it queued failed.
      const unconfirmed = pending.current?.id
      try {
        const state = await personalAssistantApi.conversation(controller.signal, 0, unconfirmed, sessionId)
        if (controller.signal.aborted || revision !== conversationRevision.current) return
        // That turn failed: resending the same message is a new turn, not a replay of the failed one. A receipt still
        // unknown, or another turn's failure, keeps the request id so a retry stays idempotent.
        if (state.request?.failed && state.request.request_id === pending.current?.id) pending.current = null
        setConversation(state)
        setLoadError(false)
      } catch (cause) {
        if (controller.signal.aborted || revision !== conversationRevision.current) return
        if (isConversationAccessRefusal(cause)) {
          setConversation(undefined)
          setOlder([])
          setResults(undefined)
        }
        setLoadError(true)
      } finally {
        if (!controller.signal.aborted && revision === conversationRevision.current) timer = setTimeout(poll, 1800)
      }
    }
    refreshConversation.current = () => {
      clearTimeout(timer)
      void poll()
    }
    void poll()
    return () => {
      refreshConversation.current = null
      controller.abort()
      search.current?.abort()
      clearTimeout(timer)
    }
  }, [polling, sessionId])

  const latestReplyId = conversation && (conversation.messages.slice().reverse().find(message => !message.participant && message.role === 'assistant' && message.content.trim())?.id ?? null)
  useEffect(() => {
    if (!sessionId && open && mode === 'chat' && latestReplyId !== undefined) markSeen(latestReplyId)
  }, [open, mode, latestReplyId, markSeen])

  const observeTranscript = useCallback((content: HTMLDivElement | null) => {
    const viewport = content?.parentElement
    if (!content || !viewport) return
    followLatest.current = true
    const scrollToLatest = () => {
      if (followLatest.current) viewport.scrollTop = viewport.scrollHeight
    }
    scrollToLatest()
    const resize = new ResizeObserver(scrollToLatest)
    resize.observe(content)
    resize.observe(viewport)
    return () => resize.disconnect()
  }, [])

  // Reopening during the exit animation may reuse the mounted scroll area.
  useLayoutEffect(() => {
    const viewport = transcriptViewport.current
    if (!open || mode !== 'chat' || !viewport) return
    followLatest.current = true
    viewport.scrollTop = viewport.scrollHeight
  }, [open, mode])

  const runStatus = conversation?.latest_run?.status
  const busyStatus = conversation?.latest_run?.awaiting_review ? 'awaiting_review'
    : runStatus === 'queued' ? 'queued'
    : runStatus === 'waiting_for_dependency' ? 'waiting_for_dependency'
    : runStatus === 'cancelling' ? 'cancelling'
    : runStatus === 'succeeded' || runStatus === 'degraded' ? 'saving_reply'
    : 'working'
  const turnStatus = conversation?.busy ? busyStatus
    : runStatus === 'cancelled' ? 'cancelled'
    : conversation?.latest_run?.reply_missing ? 'reply_missing'
    // Nothing was sent and the session is kept: resending continues it.
    : conversation?.failed && conversation.latest_run?.failure_code === 'model_route_unsettled' ? 'route_unsettled'
    : conversation?.failed ? 'turn_failed' : null
  const sendBlocked = !conversation || sending || stopping || conversation.busy || conversation.queue?.some(item => item.status === 'queued')
  const messageText = withPastedText(draft, pastedText)
  const appendTranscript = (text: string) => draft && text ? draft + "\n\n" + text : draft || text

  const participants = conversation?.participants
  const command = participants && !literal && !pastedText && !inputParts.length ? participantInstruction(draft) : null
  const instruction = command && participants && (command.action === 'join'
    ? participants.invitation_names?.includes(command.name) ?? true
    : participants.members.slice(command.action === 'remove' ? 1 : 0).includes(command.name))
  const addresses = personalAddresses(messageText, participants?.members ?? [], prefix).names
  const last = messages.at(-1)
  const submit = () => void send('', instruction ? 'edit' : undefined)
  async function send(transcript = '', action?: 'queue' | 'edit') {
    const text = withPastedText(appendTranscript(transcript), pastedText)
    if ((!text && !inputParts.length) || (action === 'queue' ? sending || stopping || loadError : sendBlocked)) return
    if (action === 'edit' && loadError) return
    if (text.length > 16000) {
      if (transcript) setDraft(appendTranscript(transcript))
      return
    }
    const asText = !!(literal || transcript || pastedText)
    const typed_end = asText && addresses.length ? prefix : undefined
    const key = JSON.stringify([text, inputParts, action, asText, typed_end])
    const attempt = pending.current?.key === key ? pending.current : { key, id: crypto.randomUUID() }
    pending.current = attempt
    setSending(true)
    setError('')
    try {
      const options = action === 'edit' ? { participant_revision: participants!.revision }
        : participants || action === 'queue' ? { ...(asText && { literal: true as const, typed_end }), routing_revision: participants?.revision,
          ...(action === 'queue' && { queue: true, after_run_id: conversation?.latest_run?.id }) } : undefined
      if (options) await personalAssistantApi.send(text, attempt.id, inputParts, sessionId, options)
      else await personalAssistantApi.send(text, attempt.id, inputParts, sessionId)
      followLatest.current = true
      if (transcriptViewport.current) transcriptViewport.current.scrollTop = transcriptViewport.current.scrollHeight
      conversationRevision.current += 1
      refreshConversation.current?.()
      setDraft('')
      setTypedEnd(0)
      setPastedText('')
      setInputParts([])
      pending.current = null
      if (!action) setConversation(current => current && { ...current, busy: true, failed: false, latest_run: undefined })
    } catch (err) {
      if (transcript) setDraft(appendTranscript(transcript))
      setError(err instanceof Error ? err.message : String(err))
      // A refusal may mean the disclosed model sources changed: show the current ones.
      refreshConversation.current?.()
    } finally {
      setSending(false)
    }
  }

  async function changeChair(name: string) {
    if (!participants) return
    setSending(true)
    setError('')
    try {
      // The same instruction a person may type; the draft stays as it is.
      await personalAssistantApi.send(chairInstruction(name), crypto.randomUUID(), [], sessionId, { participant_revision: participants.revision })
      conversationRevision.current += 1
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      refreshConversation.current?.()
      setSending(false)
    }
  }

  async function withdraw(request: string) {
    setSending(true)
    try {
      await personalAssistantApi.send('', crypto.randomUUID(), [], sessionId, { withdraw: request })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      refreshConversation.current?.()
      setSending(false)
    }
  }

  async function stop() {
    const run = conversation?.latest_run
    if (!run?.stoppable || stopping) return
    setStopping(true)
    setError('')
    try {
      await runsApi.requestStop(run.id, { spaceId: run.space_id })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStopping(false)
    }
  }

  async function read(input: PersonalAssistantRead) {
    search.current?.abort()
    const controller = new AbortController()
    search.current = controller
    setError('')
    setResults(undefined)
    setReading(true)
    try {
      const result = await personalAssistantApi.read(input, controller.signal)
      if (!controller.signal.aborted) setResults(result)
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!controller.signal.aborted) setReading(false)
    }
  }

  async function loadOlder() {
    const signal = scope.current?.signal
    if (!signal) return
    setError('')
    try {
      const state = await personalAssistantApi.conversation(signal, messages.length, undefined, sessionId)
      if (signal.aborted) return
      setOlder(current => [...new Map([...state.messages, ...current].map(message => [message.id, message])).values()])
      setHasOlder(state.has_older)
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err))
    }
  }

  function aimAtLauncher(button: HTMLButtonElement) {
    const panel = button.closest<HTMLElement>('[data-assistant-panel]')
    const target = launcher.current
    if (!panel || !target) return
    const from = panel.getBoundingClientRect()
    const to = target.getBoundingClientRect()
    if (!from.width || !from.height || !to.width || !to.height) return
    panel.style.setProperty('--assistant-close-x', `${to.x + to.width / 2 - from.x - from.width / 2}px`)
    panel.style.setProperty('--assistant-close-y', `${to.y + to.height / 2 - from.y - from.height / 2}px`)
    panel.style.setProperty('--assistant-close-scale-x', String(Math.min(1, to.width / from.width)))
    panel.style.setProperty('--assistant-close-scale-y', String(Math.min(1, to.height / from.height)))
  }

  useLayoutEffect(() => {
    if (host) setMode('chat')
  }, [host])

  const body = <>
        <div className="flex flex-wrap gap-1">
          {(['chat', 'tasks', 'materials', 'notifications', 'rooms'] as const).map(tab => (
            <Button type="button" size="sm" key={tab} variant={mode === tab ? 'secondary' : 'ghost'} aria-pressed={mode === tab}
              onClick={() => {
                search.current?.abort()
                setMode(tab)
                setQuery('')
                setResults(undefined)
                setReading(false)
                setError('')
                if (tab === 'notifications') void read({ kind: tab })
              }}>
              {t(`personal_assistant.${tab}`)}
            </Button>
          ))}
        </div>

        {mode === 'chat' ? <>
          <div ref={transcriptViewport} data-personal-assistant-transcript data-conversation-transcript className="min-h-0 flex-1 overflow-y-auto"
            onScroll={event => {
              const viewport = event.currentTarget
              followLatest.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24
            }}>
            <div ref={observeTranscript} data-conversation-content className="space-y-3 py-2">
              {(older.length ? hasOlder : conversation?.has_older) && <Button variant="ghost" size="sm" onClick={() => void loadOlder()}>
                {t('personal_assistant.older')}
              </Button>}
              {messages.map(message => (
                <div key={message.id}>
                  <div className={message.role === 'user' ? 'ml-auto max-w-[90%] rounded-lg bg-muted px-3 py-2' : 'px-1 py-2'}>
                    <span className="sr-only">{t(`personal_assistant.${message.role}`)}</span>
                    {message.participant && <p className="text-xs text-muted-foreground">{message.participant}</p>}
                    {message.role === 'user' ? <ConversationUserText text={message.content} />
                      : <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>}
                    {personalSpaceId && <ConversationScope spaceId={personalSpaceId}>
                      <ConversationInputPartsView parts={message.input_parts} text={message.content} />
                    </ConversationScope>}
                    {message.awaiting_answer && message.id === lastMessage && !conversation?.busy && <AwaitingAnswerMarker />}
                  </div>
                  {/* Each card by the server's display identity: two selectors stored alike (redacted) stay two cards. */}
                  {message.account_reads?.map(result => result.kind === 'catalog' ? null : result.kind === 'entry'
                    ? <EntryReadCard key={result.card_id} result={result} />
                    : result.kind === 'notes_search' ? <NotesSearchCard key={result.card_id} result={result} />
                    : <AccountReadCard key={result.card_id} result={result} onNavigate={() => { if (!desktop) close() }} />)}
                  {/* A card only this person decides (an Information follow card): deciding it refreshes the conversation; the Assistant reports the outcome when asked. */}
                  {personalSpaceId && message.action_previews?.length ? <ConversationScope spaceId={personalSpaceId}>
                    <ActionPreviewCards previews={message.action_previews} viewerUserId={userId} continueAfterDecision={false}
                      onDecision={async () => { refreshConversation.current?.() }} testId={`personal-previews-${message.id}`} />
                  </ConversationScope> : null}
                </div>
              ))}
            </div>
          </div>
          {turnStatus && <p role="status" className={conversation?.failed ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
            {t(`personal_assistant.${turnStatus}`)}
          </p>}
          {conversation?.latest_run && <div className="flex flex-wrap items-center gap-2">
            {conversation.busy && conversation.latest_run.stoppable && <Button variant="outline" size="sm"
              disabled={stopping} onClick={() => void stop()}>
              {t(stopping ? 'conversation_ui.run.stopping' : 'conversation_ui.run.stop')}
            </Button>}
            {(conversation.busy || conversation.queue?.some(item => item.status === 'queued')) &&
              !instruction && !!messageText && messageText.length <= 16000 && !inputParts.length &&
              <Button variant="outline" size="sm" disabled={sending || stopping || loadError}
                onClick={() => void send('', 'queue')}>{t('personal_assistant.enqueue')}</Button>}
            {!conversation.busy && (conversation.failed || runStatus === 'cancelled') && !messageText && !inputParts.length &&
              last?.role === 'user' && !last.input_parts?.length &&
              (!participants || participants.chair === (last.participant ?? 'Assistant')) &&
              <Button variant="outline" size="sm" onClick={() => { setTypedEnd(0); setDraft(last.content) }}>
                {t('personal_assistant.retry_draft')}
              </Button>}
          </div>}
          {!!conversation?.queue?.length && <div className="max-h-24 overflow-y-auto">
            {conversation.queue.map((item,index) => <div className="flex items-center gap-2 text-xs" key={item.request_id+index}>
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer truncate">{t(item.status === 'failed' ? 'personal_assistant.unsent' : 'personal_assistant.queued')}{item.recipient && ` · ${item.recipient}`} · {item.text}</summary>
                <p className="whitespace-pre-wrap break-words">{item.text}</p>
              </details>
              <Button size="sm" variant="ghost" disabled={sending} onClick={() => void withdraw(item.request_id)}>{t('personal_assistant.unqueue')}</Button>
            </div>)}
          </div>}
          {participants && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {participants.members.length > 1 && <ConversationChairSelect value={participants.chair} disabled={sendBlocked || loadError}
              options={participants.members.map(name => ({ value: name, label: name, disabled: participantInstruction(chairInstruction(name))?.name !== name }))} onChange={name => void changeChair(name)} />}
            <details className="min-w-0 flex-1">
              <summary className="cursor-pointer truncate">{participants.members.length > 1
                ? t('personal_assistant.members', { names: participants.members.join(' · ') })
                : t('conversation_ui.participants.chair', { name: participants.chair })}</summary>
              <p className="max-h-20 overflow-auto break-words">{t('personal_assistant.participant_help')}</p>
            </details>
            <span role="status" className="max-w-full break-words font-medium text-foreground">
              {instruction ? t('personal_assistant.participant_on_send')
                : t('personal_assistant.recipient', { name: addresses.join(' → ') || participants.chair })}
            </span>
          </div>}
          {loadError && <p role="status" className="text-sm text-destructive">{t('personal_assistant.load_failed')}</p>}
          {conversation && <ModelSourcesNotice sources={conversation.model_sources ?? []} />}
          <ConversationScope spaceId={personalSpaceId ?? undefined}>
            <ConversationComposer accountNotes sending={sending} inputDisabled={sending || !personalSpaceId}
              inputParts={inputParts} onInputPartsChange={setInputParts}
              pastedText={pastedText} onPastedTextChange={setPastedText} textAttachmentLimit={16000}
              sendDisabled={sendBlocked || (!!instruction && loadError) || (!messageText && !inputParts.length) || messageText.length > 16000} voiceSendDisabled={sendBlocked}
              onSend={submit}
              onPaste={event => {
                // React also bubbles pastes from the attachment dialog's portal.
                if (event.defaultPrevented || !(event.target instanceof HTMLTextAreaElement)
                  || !event.currentTarget.contains(event.target) || !event.clipboardData.getData('text/plain')) return
                pasteStart.current = event.target.selectionStart
                // Replacing a selection with identical text can skip onChange.
                setTypedEnd(Math.min(typedEnd, pasteStart.current))
              }}
              onTranscript={personalSpaceId ? text => setDraft(appendTranscript(text)) : undefined}
              onVoiceSend={text => void send(text)}
              editor={<ConversationTextEditor input={draft} inputParts={inputParts} onInputPartsChange={personalSpaceId ? setInputParts : undefined}
                sessionId={conversation?.session_id} onInputChange={(text, caret, event) => {
                  setTypedEnd(editedPrefix(draft, typedEnd, text, caret, event, pasteStart.current))
                  pasteStart.current = undefined
                  setDraft(text)
                }}
                ariaLabel={t('personal_assistant.message')} placeholder={t('personal_assistant.message')}
                maxLength={16000} disabled={sending} onSend={submit} />}
            />
          </ConversationScope>
        </> : mode === 'rooms'
          // The Room's composer is where the person writes next, so the panel
          // steps aside at every width rather than covering it.
          ? <RoomHandoff source={conversation && { ...conversation, messages }} onNavigate={close} /> : <>
          {mode !== 'notifications' && <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void read({ kind: mode, query }) }}>
            <Input aria-label={t(`personal_assistant.${mode}_query`)} placeholder={t(`personal_assistant.${mode}_query`)}
              value={query} maxLength={256} onChange={event => setQuery(event.target.value)} />
            <Button type="submit" disabled={reading || (mode === 'materials' && !query.trim())}>{t('personal_assistant.search')}</Button>
          </form>}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
            {reading && <p role="status" className="text-sm text-muted-foreground">{t('personal_assistant.loading')}</p>}
            {results?.items.length === 0 && <p className="text-sm text-muted-foreground">{t('personal_assistant.no_results')}</p>}
            {results?.items.map((item, index) => (
              <article className="rounded-md border border-border p-3" key={index}>
                {item.title && <h3 className="text-sm font-medium">{item.title}</h3>}
                {item.space && <p className="text-xs text-muted-foreground">{item.space}</p>}
                <p className="whitespace-pre-wrap break-words text-sm">{item.text}</p>
              </article>
            ))}
          </div>
        </>}
        {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
  </>
  if (inactive) return null
  if (host) return createPortal(<div data-conversation-shortcut-scope className="flex min-h-0 flex-1 flex-col gap-2 p-3">{body}</div>, host)

  return (
      <DialogContent ref={desktop ? undefined : fitDirectChatViewport} data-conversation-shortcut-scope data-assistant-panel aria-modal={!desktop}
        showClose={false} showOverlay={!desktop} slideFromCenter={false}
        onInteractOutside={event => { if (desktop) event.preventDefault() }}
        onEscapeKeyDown={event => { if (desktop) event.preventDefault() }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          launcher.current?.focus()
        }}
        className="inset-0 data-[keyboard-visible]:top-[var(--direct-visual-top)] flex h-[100dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-3 rounded-none px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,var(--app-safe-bottom))] md:inset-auto md:bottom-5 md:right-5 md:h-[min(42rem,calc(100dvh-2.5rem))] md:w-[28rem] md:rounded-xl md:border md:border-border md:data-[state=open]:slide-in-from-bottom-4 md:data-[state=closed]:animate-[assistant-minimize_190ms_ease-in-out_both] motion-reduce:data-[state=closed]:animate-none!">
        <header className="flex shrink-0 items-center gap-2">
          {!desktop && <DialogClose asChild>
            <Button type="button" variant="ghost" size="icon" aria-label={t('personal_assistant.back')}>
              <ArrowLeft className="size-5" aria-hidden="true" />
            </Button>
          </DialogClose>}
          <DialogTitle className="flex-1">{t('personal_assistant.title')}</DialogTitle>
          {desktop && <DialogClose asChild>
            <Button type="button" variant="ghost" size="icon-sm"
              onClick={event => aimAtLauncher(event.currentTarget)} aria-label={t('personal_assistant.minimize')} title={t('personal_assistant.minimize')}>
              <Minus className="size-4" aria-hidden="true" />
            </Button>
          </DialogClose>}
        </header>
        <DialogDescription className="sr-only">{t('personal_assistant.description')}</DialogDescription>
        {body}
      </DialogContent>
  )
}

/** Disclosed before sending (ADR 0013): which Spaces' rows the Assistant may give its model. */
function ModelSourcesNotice({ sources }: { sources: PersonalAssistantModelSource[] }) {
  const { t } = useAppTranslation()
  // Every Space the person reads whose model egress is on, Personal first; informational, each row is judged live.
  const names = sources.map(source => source.kind === 'personal' ? t('personal_assistant.model_source_personal')
    : t(source.notifies_members ? 'personal_assistant.model_source_team_notified' : 'personal_assistant.model_source_team', { name: source.space_name }))
  return <p className="text-xs text-muted-foreground" data-testid="assistant-model-sources">
    {names.length ? t('personal_assistant.model_sources', { spaces: names.join(t('personal_assistant.model_source_separator')) })
      : t('personal_assistant.model_sources_none')}
  </p>
}

type EntryRead = Extract<PersonalAccountReadResult, { kind: 'entry' }> | PersonalAccountContinuedModelPage
const ENTRY_LINE_FIELDS = ['title', 'proposed_title', 'name', 'statement', 'content', 'summary', 'note', 'status', 'lifecycle_status'] as const
const SUMMARY_COUNTS = ['activity_count', 'artifact_count', 'pending_proposal_count', 'project_folder_count', 'active_run_count', 'memory_entry_count'] as const

/** Reads whose result is a set of counts: each count on its own line, under its label (`personal_assistant.<label>_<key>`). */
const ENTRY_COUNTS: Partial<Record<EntryRead['read'], { label: string; keys: readonly string[] }>> = {
  'projects.summary': { label: 'summary', keys: SUMMARY_COUNTS },
  // Knowledge changes awaiting review: all pending, then by kind, then revalidation results (one per Knowledge item and
  // Source change event checked) that needed none.
  'knowledge.candidates.review_summary': { label: 'knowledge_review', keys: ['pending', 'promotion', 'revalidation', 'no_impact'] },
}

const ENTRY_CARD_ROWS = 20

type Body = Record<string, unknown>
const record = (value: unknown): Body | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Body : null
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []

const briefRow = (row: unknown) => {
  const brief = record(row)
  return { title: [brief?.version, brief?.goal].filter(part => typeof part === 'string' && part !== '').join(': ') || null, status: brief?.status ?? null }
}

/** A Task work event, named by the summary it reports or else by its kind. */
const workEventRow = (row: unknown) => ({ title: record(record(row)?.data_json)?.summary ?? record(row)?.event_kind ?? null })

/**
 * The rows a read's card lists, from the route's own body: a list result's
 * rows, or the array an object result is about (a board's cards, a
 * Project's attention items, a Thread's recorded steps, focus Threads).
 */
function entryRows(read: EntryRead['read'], value: unknown): unknown[] {
  const body = record(value)
  if (Array.isArray(value)) {
    if (read === 'notes.links') return value.map(row => ({ title: record(row)?.target_title ?? null }))
    if (read === 'notes.backlinks' || read === 'knowledge.objects.note_links') return value.map(row => ({ title: record(row)?.source_title ?? null }))
    // A relation row names its kind and state; an evidence row its quote (withheld at summary access) or role.
    if (['knowledge.items.relations', 'knowledge.items.backlinks', 'knowledge.claims.relations', 'knowledge.entity_links', 'knowledge.object_relations'].includes(read)) {
      return value.map(row => ({ title: record(row)?.link_type ?? null, status: record(row)?.status ?? null }))
    }
    // An item's source link shows its quote (withheld at summary access) or how it relates.
    if (read === 'knowledge.items.sources') return value.map(row => ({ title: record(row)?.quote ?? record(row)?.relation_type ?? null }))
    if (read === 'knowledge.claims.sources') return value.map(row => ({ title: record(row)?.quote_excerpt ?? record(row)?.evidence_role ?? null }))
    // A Brief version is named by its version and goal.
    if (read === 'projects.brief_versions') return value.map(briefRow)
    // A Note version is named by its number and its opening text; a share by its Project.
    if (read === 'notes.revisions') return value.map(row => ({ title: [record(row)?.version, record(row)?.normalized_text].filter(part => part !== null && part !== undefined && part !== '').join(': ').slice(0, 120) || null }))
    if (read === 'notes.shares') return value.map(row => ({ title: record(row)?.project_name ?? null }))
    // A Run is named by its type and status, never by its output.
    if (read === 'runs.list' || read === 'agents.runs.list' || read === 'agents.agent_runs') return value.map(row => ({ title: record(row)?.run_type ?? null, status: record(row)?.status ?? null }))
    return value
  }
  if (!body) return []
  switch (read) {
    case 'projects.board': return list(body.cards)
    case 'projects.overview': return list(body.attention)
    case 'inquiry.threads.problem': return list(body.steps)
    case 'inquiry.focus': return list(body.personal_focus)
    case 'projects.summary': return []
    // The person's own reading position: one line, or none when they have no position in the document.
    case 'reader.documents.position': return record(body.position) ? [record(body.position)] : []
    // A document: one line, its title (the card never shows its text).
    case 'reader.documents.get': return typeof body.title === 'string' ? [{ title: body.title }] : []
    // The Note the person keeps for a document: one line, or none when they keep none.
    case 'reader.documents.note': return record(body.note) ? [record(body.note)] : []
    // The person's annotations of a document: each by its label, then the text it marks.
    // An annotation the person reads only at summary level carries neither its label nor its quote: its line says so
    // (`reader_annotation_summary`) rather than dropping it.
    case 'reader.documents.annotations': return list(body.items).map(row => ({ title: record(row)?.label ?? null, content: record(row)?.quote_text || null,
      summary_only: !record(row)?.label && !record(row)?.quote_text }))
    // An annotation's discussions: each by its opening comment and its status.
    case 'reader.annotations.threads': return list(body.items).map(row => ({ title: record(list(record(row)?.comments)[0])?.body ?? null,
      status: record(row)?.status ?? null, comment_count: list(record(row)?.comments).length }))
    // A Source item's retained versions: each by when it was captured, the current one marked.
    case 'reader.source_versions.list': return list(body.items).map(row => ({ captured_at: record(row)?.captured_at ?? null, is_current: record(row)?.is_current === true }))
    // One retained version: its title and when it was captured (the card never shows its text).
    case 'reader.source_versions.get': return typeof body.title === 'string' ? [{ title: body.title, captured_at: body.version_captured_at ?? null }] : []
    case 'projects.brief_versions.active': return [briefRow(body)]
    // A Task's link rows name the linked object: its title is nested.
    case 'tasks.artifacts': return list(body.items).map(row => record(row)?.artifact ?? row)
    case 'tasks.proposals': return list(body.items).map(row => record(row)?.proposal ?? row)
    // A Task's Run is named by its role for the Task and its status; a Plan by itself, then each node.
    case 'tasks.runs': return list(body.items).map(row => ({ title: record(record(row)?.link)?.role ?? null, status: record(record(row)?.run)?.status ?? null }))
    case 'tasks.plan': return [body, ...list(record(body.current_version)?.nodes)]
    // Task progress: the Task, then each recent work event by what it reports (or its kind).
    case 'tasks.work': return [record(body.task) ?? {}, ...list(body.events).map(workEventRow)]
    case 'tasks.work_history': return list(body.items).map(workEventRow)
    // A Memory version carries its entry; a Note link names the other end by its title.
    case 'memory.versions': return list(body.items).map(row => record(row)?.memory ?? row)
    // A Room's detail is named by its nested Room, then each Agent in it by name.
    case 'rooms.get': return [record(body.room) ?? {}, ...list(body.agent_members).map(row => ({ name: record(row)?.agent_name ?? null }))]
    // A Room conversation's message, by who wrote it (a person) and its text.
    case 'rooms.conversation_messages': return list(body.items).map(row => ({
      title: [record(row)?.author_display_name, record(row)?.content].filter(part => typeof part === 'string' && part !== '').join(': ') || null,
    }))
    // A linked Task's result: its status, then each readable Artifact linked to it by its role.
    case 'inquiry.threads.tasks.result': return [{ status: body.status ?? null }, ...list(body.artifacts).map(row => ({ title: record(row)?.role ?? null }))]
    // Screening criteria: one line per criterion that is set, its values joined as its page lists them.
    case 'research.screening_criteria': return screeningRows(body)
    default: return Array.isArray(body.items) ? body.items : [body]
  }
}

const SCREENING_LISTS = ['include_keywords', 'exclude_keywords', 'source_restrictions', 'required_evidence_fields'] as const
const SCREENING_DATES = ['date_range_start', 'date_range_end'] as const

/**
 * A Project's screening criteria as rows: each set list or date by its own label
 * (`criterion`, translated in the card), each set domain criterion by its key.
 */
function screeningRows(body: Body): Body[] {
  const values = (value: unknown) => list(value).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  const domain = record(body.domain_criteria) ?? {}
  return [
    ...SCREENING_LISTS.flatMap(key => values(body[key]).length ? [{ criterion: key, title: values(body[key]).join(', ') }] : []),
    ...SCREENING_DATES.flatMap(key => typeof body[key] === 'string' && body[key] !== '' ? [{ criterion: key, title: String(body[key]).slice(0, 10) }] : []),
    ...Object.entries(domain).flatMap(([key, value]) => values(value).length ? [{ domain: key.replace(/_/g, ' '), title: values(value).join(', ') }] : []),
  ]
}

const EVALUATION_RECOMMENDATIONS = ['accept', 'review', 'retry', 'needs_evidence'] as const

/**
 * A read whose body is one yes/no fact: the card states it either way, with
 * the label its own page uses where it has one. A body without the field
 * shows no result.
 */
const ENTRY_SETTINGS: Partial<Record<EntryRead['read'], { field: string; label: string; values: readonly [string, string]; current?: readonly [string, string] }>> = {
  'reading.preference': { field: 'show_in_my_reading', label: 'reading.includeProject', values: ['personal_assistant.setting_on', 'personal_assistant.setting_off'] },
  'inquiry.workspace_access': { field: 'can_write', label: 'personal_assistant.can_change_discussions', values: ['personal_assistant.fact_yes', 'personal_assistant.fact_no'] },
  // The server's voice transcription switch, as the conversation composer reads it before offering its microphone.
  // Its value is read with the page of messages the card arrived in (the latest page on each poll; an older page only when
  // it was loaded), while the receipt is of the turn's last call: `current` says so (with, or without, a receipt), so a
  // switch changed since is not taken for what the model got.
  'conversation_inputs.voice': { field: 'available', label: 'personal_assistant.voice_input_available', values: ['personal_assistant.setting_on', 'personal_assistant.setting_off'],
    current: ['personal_assistant.voice_input_current_receipt', 'personal_assistant.voice_input_current'] },
}

const SOURCE_LINK_TYPES = ['activity', 'source_item', 'evidence', 'external'] as const
const SOURCE_LINK_TARGETS = ['external_ref', 'activity_id', 'source_item_id', 'evidence_id'] as const
/** How much of a source link's reference its line shows, so its note still follows; the whole value stays on request. */
const SOURCE_LINK_TARGET_CHARS = 120

/** The Reader document types a reading position card names its document by. */
const READER_DOCUMENT_TYPES = ['source_item', 'source_snapshot', 'research_report', 'research_notebook'] as const
/** The person's own reads of one Reader document: each card names the document beside what was read of it. */
const READER_DOCUMENT_READS: readonly EntryRead['read'][] = ['reader.documents.position', 'reader.documents.note', 'reader.documents.annotations', 'reader.documents.get']
/** How much of a document's id a reading position card shows. */
const READER_DOCUMENT_ID_CHARS = 80

/**
 * Which document a reading position or document Note card is about: its type and id as the person asked for it, shown only beside a
 * position the person's own re-read just returned (a refusal names nothing). Control and bidirectional formatting
 * characters are dropped and a long id is cut, so the line is one plain, bounded piece of text.
 */
function readerDocument(result: EntryRead): { type: string; id: string } | null {
  if (!READER_DOCUMENT_READS.includes(result.read) || !('result' in result)) return null
  const type = result.params?.documentType, id = result.params?.documentId
  if (typeof type !== 'string' || !(READER_DOCUMENT_TYPES as readonly string[]).includes(type) || typeof id !== 'string') return null
  const safe = id.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim()
  if (!safe) return null
  return { type, id: safe.length > READER_DOCUMENT_ID_CHARS ? `${safe.slice(0, READER_DOCUMENT_ID_CHARS)}…` : safe }
}

/** How much of one row a card line shows. */
const ENTRY_LINE_CHARS = 300

/**
 * One line per returned row: its own title-like fields, never the whole
 * object. A read whose rows carry no such field says first what each row is
 * (`lead`): an evaluation its score and recommendation (a real evaluation may
 * carry nothing else), a source link its kind and what it points to. A value
 * the person may need whole (`whole`: a source link's external reference) that
 * the shortened line cuts off is kept beside it, shown on request.
 */
function entryLines(rows: unknown[], lead?: (item: Body) => string[], whole?: (item: Body) => string | null): Array<{ text: string; whole: string | null }> {
  return rows.slice(0, ENTRY_CARD_ROWS).flatMap(row => {
    const item = record(row)
    if (!item) return []
    const own = lead?.(item) ?? []
    const parts = ENTRY_LINE_FIELDS.map(field => item[field]).filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    const line = [...own, ...parts.slice(0, 2)]
    if (!line.length) return []
    const text = line.join(' · ').slice(0, ENTRY_LINE_CHARS)
    const value = whole?.(item) ?? null
    return [{ text, whole: value !== null && !text.includes(value) ? value : null }]
  })
}

/** What the control beside a cut-off value says: a source link's reference, or a screening criterion's values. */
const WHOLE_VALUE_LABELS = {
  reference: ['personal_assistant.source_link_reference_show', 'personal_assistant.source_link_reference_hide'],
  values: ['personal_assistant.screening_values_show', 'personal_assistant.screening_values_hide'],
} as const

/** A value a card line cut off, shown whole on request as plain text. */
function WholeValue({ value, labels = 'reference' }: { value: string; labels?: keyof typeof WHOLE_VALUE_LABELS }) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  return <Collapsible open={open} onOpenChange={setOpen}>
    <CollapsibleTrigger asChild>
      <Button type="button" variant="ghost" size="sm" className="text-xs text-muted-foreground">
        {t(WHOLE_VALUE_LABELS[labels][open ? 1 : 0])}
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      {/* A reference (a URL) may break anywhere; a list of values wraps between words. */}
      <p className={`whitespace-pre-wrap ${labels === 'reference' ? 'break-all' : 'break-words'} rounded-md border border-border bg-muted/20 p-2 text-xs`} data-testid="assistant-whole-value">{value}</p>
    </CollapsibleContent>
  </Collapsible>
}

function EntryReadCard({ result }: { result: EntryRead & Pick<PersonalAccountReadDisplay, 'model_delivery' | 'model_projection'> }) {
  const { t } = useAppTranslation()
  const title = t(`personal_assistant.read_${result.read.replace(/\./g, '_')}`)
  const body = 'result' in result ? result.result : undefined
  const rows = entryRows(result.read, body)
  const lines = entryLines(rows, result.read === 'tasks.evaluations' ? item => [
    ...(typeof item.score === 'number' ? [t('personal_assistant.evaluation_score', { score: item.score })] : []),
    ...(typeof item.recommendation === 'string' && item.recommendation !== ''
      ? [(EVALUATION_RECOMMENDATIONS as readonly string[]).includes(item.recommendation)
        ? t(`personal_assistant.evaluation_recommendation_${item.recommendation}`) : item.recommendation] : []),
  // A source link: its kind, then its external reference or the record it names by id, as far as the read gives them
  // (a summary-level read withholds the reference and the note); its note follows as the row's own text.
  ] : result.read === 'relations.source_links' ? item => {
    const type = typeof item.link_type === 'string' ? item.link_type : ''
    const target = SOURCE_LINK_TARGETS.map(field => item[field]).find((value): value is string => typeof value === 'string' && value.trim() !== '')
    return [
      ...(type ? [(SOURCE_LINK_TYPES as readonly string[]).includes(type) ? t(`personal_assistant.source_link_${type}`) : type] : []),
      ...(target ? [target.length > SOURCE_LINK_TARGET_CHARS ? `${target.slice(0, SOURCE_LINK_TARGET_CHARS)}…` : target] : []),
    ]
  // A reading position: how far the person is now, then the furthest they have read (when one is kept).
  } : result.read === 'reader.documents.position' ? item => [
    ...(typeof record(item.current)?.progress === 'number' ? [t('personal_assistant.reader_position_current', { percent: Math.round(Number(record(item.current)!.progress) * 100) })] : []),
    ...(typeof record(item.furthest)?.progress === 'number' ? [t('personal_assistant.reader_position_furthest', { percent: Math.round(Number(record(item.furthest)!.progress) * 100) })] : []),
  // The Note kept for a document: that one is kept (its status follows as any row's); never its title or text, which
  // the read has not.
  ] : result.read === 'reader.documents.note' ? () => [
    t('personal_assistant.reader_note_kept'),
  // An annotation held only at summary level: that it exists, never what it marks.
  ] : result.read === 'reader.annotations.threads' ? item => [
    t('personal_assistant.reader_thread_comments', { count: Number(item.comment_count ?? 0) }),
  // A version by its capture time, and whether it is the item's current one; a version read names its capture time.
  ] : result.read === 'reader.source_versions.list' || result.read === 'reader.source_versions.get' ? item => [
    ...(typeof item.captured_at === 'string' ? [t('personal_assistant.reader_version_captured', { at: new Date(item.captured_at).toLocaleString() })] : []),
    ...(item.is_current === true ? [t('personal_assistant.reader_version_current')] : []),
  ] : result.read === 'reader.documents.annotations' ? item => item.summary_only ? [t('personal_assistant.reader_annotation_summary')] : [

  // A screening criterion: its label, then its values.
  ] : result.read === 'research.screening_criteria' ? item => [
    ...((SCREENING_LISTS as readonly string[]).includes(String(item.criterion)) || (SCREENING_DATES as readonly string[]).includes(String(item.criterion))
      ? [t(`personal_assistant.screening_${String(item.criterion)}`)] : []),
    ...(typeof item.domain === 'string' && item.domain !== '' ? [item.domain] : []),
  ] : undefined, result.read === 'relations.source_links'
    // A long external reference (a text field) stays whole on request; a summary-level read gives none.
    ? item => typeof item.external_ref === 'string' && item.external_ref.trim() !== '' ? item.external_ref : null
    // A criterion's values, every one of them, when its line is cut before the last.
    : result.read === 'research.screening_criteria' ? item => typeof item.title === 'string' && item.title !== '' ? item.title : null : undefined)
  const wholeLabels = result.read === 'research.screening_criteria' ? 'values' : 'reference'
  const more = rows.length - Math.min(rows.length, ENTRY_CARD_ROWS)
  const head = record(body)
  // An object result whose rows are nested also says what it is: the Project and its goal, or its counts.
  const heading = result.read === 'projects.overview'
    ? [record(head?.project)?.name, record(head?.definition_status)?.goal_or_problem].filter((part): part is string => typeof part === 'string' && part !== '')
    : result.read === 'projects.board' && typeof record(head?.project)?.name === 'string' ? [String(record(head?.project)?.name)] : []
  const document = readerDocument(result)
  const countSet = ENTRY_COUNTS[result.read]
  const counts = countSet && head
    ? countSet.keys.filter(key => typeof head[key] === 'number').map(key => t(`personal_assistant.${countSet.label}_${key}`, { count: head[key] as number }))
    : []
  const setting = ENTRY_SETTINGS[result.read]
  const settingValue = setting && typeof head?.[setting.field] === 'boolean' ? head[setting.field] as boolean : null
  // A problem projection's round closeouts, beside its steps: a page may hold closeouts and no step.
  const closeouts = result.read === 'inquiry.threads.problem' ? list(head?.closeouts) : []
  const closeoutLines = closeouts.slice(0, ENTRY_CARD_ROWS).flatMap(row => {
    const closeout = record(row)
    if (!closeout || typeof closeout.round_number !== 'number') return []
    const summary = typeof closeout.summary === 'string' && closeout.summary.trim() !== ''
      ? closeout.summary.slice(0, 300) : t('personal_assistant.problem_closeout_withheld')
    return [t('personal_assistant.problem_closeout', { round: closeout.round_number, summary })]
  })
  const hidden = more + closeouts.length - Math.min(closeouts.length, ENTRY_CARD_ROWS)
  return <section className="space-y-2 px-1 py-2 text-sm" aria-label={title}>
    <h3 className="font-medium">{title}</h3>
    {document && <p className="break-all text-muted-foreground" data-testid="assistant-reader-document">
      {t('personal_assistant.reader_position_document', { type: t(`personal_assistant.reader_document_${document.type}`), id: document.id })}</p>}
    {heading.map((line, index) => <p key={index} className={index ? 'text-muted-foreground' : 'font-medium'}>{line}</p>)}
    {'model_page' in result ? <p className="text-muted-foreground" data-testid="assistant-model-page-continued">
      {t(readOn(result.model_delivery) ? 'personal_assistant.model_page_continued' : 'personal_assistant.model_page_continue_unanswered')}</p>
      : 'error' in result ? <p className="text-muted-foreground">{t('personal_assistant.entry_unavailable', { detail: result.error.detail })}</p>
      : setting && settingValue !== null ? <><dl className="space-y-1" data-testid="assistant-entry-setting">
        <div><dt className="inline text-muted-foreground">{t(setting.label)} · </dt>
          <dd className="inline">{t(setting.values[settingValue ? 0 : 1])}</dd></div>
      </dl>
        {setting.current && <p className="text-xs text-muted-foreground" data-testid="assistant-entry-setting-scope">
          {t(setting.current[result.model_delivery ? 0 : 1])}
        </p>}</>
      : counts.length ? <ul className="space-y-1">{counts.map(line => <li key={line}>{line}</li>)}</ul>
        : !lines.length && !closeoutLines.length ? (!heading.length && <p className="text-muted-foreground">
          {t(result.read === 'reader.documents.position' ? 'personal_assistant.reader_position_none'
            : result.read === 'reader.documents.note' ? 'personal_assistant.reader_note_none' : 'personal_assistant.no_results')}</p>)
          : <>
            {lines.length > 0 && <ul className="space-y-1">{lines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">
              {line.text}{line.whole !== null && <WholeValue value={line.whole} labels={wholeLabels} />}
            </li>)}</ul>}
            {closeoutLines.length > 0 && <>
              <p className="text-xs font-medium text-muted-foreground">{t('personal_assistant.problem_closeouts')}</p>
              <ul className="space-y-1" data-testid="assistant-problem-closeouts">{closeoutLines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{line}</li>)}</ul>
            </>}
          </>}
    {hidden > 0 && <p className="text-xs text-muted-foreground">{t('personal_assistant.entry_more_rows', { count: hidden })}</p>}
    {result.model_delivery && <ModelDeliveryNote delivery={result.model_delivery} {...modelNotes(result)} partial={MODEL_PARTIAL[result.read]} narrowed={MODEL_NARROWED[result.read]} query />}
  </section>
}

/**
 * Reads whose rows the model receives only some fields of (the server's `modelRow`): the card names what it was given
 * instead of saying the rows were given in full.
 */
const MODEL_FIELDS: Partial<Record<EntryRead['read'], string>> = {
  'projects.folder': 'personal_assistant.model_fields_project_folder',
  'reader.documents.position': 'personal_assistant.model_fields_reader_position',
  'reader.documents.get': 'personal_assistant.model_fields_reader_body',
  'reader.documents.note': 'personal_assistant.model_fields_reader_note',
  'reader.documents.annotations': 'personal_assistant.model_fields_reader_annotations',
  'reader.annotations.threads': 'personal_assistant.model_fields_reader_threads',
  'reader.source_versions.get': 'personal_assistant.model_fields_reader_version',
  // A Room conversation list whose receipt names no projection (an earlier build's): only its counts are said.
  'rooms.conversations': 'personal_assistant.model_fields_room_conversations_unrecorded',
}

/**
 * A Room conversation list whose receipt names the current projection (`ROOM_CONVERSATION_PROJECTION`): the model read
 * its own page, newest created first, of each conversation's own record. Only such a receipt is described so: an
 * earlier build gave titles or paged by message activity, and its receipt says only how many were given.
 */
const ROOM_CONVERSATION_PAGE: ModelPageNotes = {
  given: 'personal_assistant.model_page_room_conversations',
  partial: 'personal_assistant.model_page_partial_room_conversations',
  withheld: 'personal_assistant.model_page_withheld_room_conversations',
  empty: 'personal_assistant.model_page_empty_room_conversations',
}

/**
 * A Room conversation's transcript under a receipt of the current projection (`ROOM_MESSAGE_PROJECTION`): the model read
 * its own page among the messages people wrote alone, each with its author, time and text, never attachments.
 */
const ROOM_MESSAGE_PAGE: ModelPageNotes = {
  given: 'personal_assistant.model_page_person_room_messages',
  partial: 'personal_assistant.model_page_partial_person_room_messages',
  withheld: 'personal_assistant.model_page_withheld_person_room_messages',
  empty: 'personal_assistant.model_page_empty_person_room_messages',
}

/** The notes that describe what the model got of an entry read, by its read and the projection its receipt names. */
/**
 * A list read with only some fields given (`MODEL_FIELDS`) whose receipt says the model was given an empty list (none
 * found, none withheld): said so, with when the card's rows were read, never "given in full".
 */
const MODEL_EMPTY: Partial<Record<EntryRead['read'], string>> = {
  'reader.documents.annotations': 'personal_assistant.model_empty_reader_annotations',
  'reader.annotations.threads': 'personal_assistant.model_empty_reader_threads',
}

function modelNotes(result: EntryRead & Pick<PersonalAccountReadDisplay, 'model_projection'>): { fields?: string; page?: ModelPageNotes; empty?: string } {
  if ('model_page' in result) return { fields: MODEL_FIELDS[result.read], page: MODEL_CONTINUED_PAGES[result.read] ?? MODEL_CONTINUED_ROWS }
  if (result.read === 'rooms.conversations' && result.model_projection === ROOM_CONVERSATION_PROJECTION) return { page: ROOM_CONVERSATION_PAGE }
  if (result.read === 'rooms.conversation_messages' && result.model_projection === ROOM_MESSAGE_PROJECTION) return { page: ROOM_MESSAGE_PAGE }
  return { fields: MODEL_FIELDS[result.read], page: MODEL_PAGES[result.read], empty: MODEL_EMPTY[result.read] }
}

/** A list note for each delivery: the model's page given, partly given, all withheld, or empty. */
type ModelPageNotes = Record<'given' | 'partial' | 'withheld' | 'empty', string>

/**
 * List reads whose model page is read apart from the person's, in its own order or of its own rows (the server's
 * `modelPage`): the receipt's counts and withholding are of that page, which can hold other rows than the card's, so
 * the note says so and never counts the rows listed above.
 */
const MODEL_PAGES: Partial<Record<EntryRead['read'], ModelPageNotes>> = {
  'projects.folders': {
    given: 'personal_assistant.model_page_project_folders',
    partial: 'personal_assistant.model_page_partial_project_folders',
    withheld: 'personal_assistant.model_page_withheld_project_folders',
    empty: 'personal_assistant.model_page_empty_project_folders',
  },
  // A Room conversation's transcript under a receipt an earlier build wrote (an earlier projection or none; a current
  // receipt is `ROOM_MESSAGE_PAGE`'s): only its counts are said — never who wrote what it got.
  'rooms.conversation_messages': {
    given: 'personal_assistant.model_page_room_messages',
    partial: 'personal_assistant.model_page_partial_room_messages',
    withheld: 'personal_assistant.model_page_withheld_room_messages',
    empty: 'personal_assistant.model_page_empty_room_messages',
  },
  // One first batch of Notes the model may receive: what it passed over is counted for the person, never told it.
  'notes.list': {
    given: 'personal_assistant.model_page_notes',
    partial: 'personal_assistant.model_page_partial_notes',
    withheld: 'personal_assistant.model_page_withheld_notes',
    empty: 'personal_assistant.model_page_empty_notes',
  },
}

/**
 * A card of a read the model asked to read on in by a cursor (`model_page: 'continued'`: a list's `page_token`, or Notes
 * before they became one first batch): what it got is not kept, and the browser's page is not it, so the card shows no rows. The card states
 * only the request and what its receipt proves — never where the cursor came from or what range the result lay in. It
 * says the model was given a result only when its receipt proves one (`readOn`): rows given or passed over, or a page
 * marked empty. A refusal, a withholding, or an older zero receipt that cannot tell an empty page from the query's error
 * (`model_zero_unrecorded`) is a request the note below answers, under the neutral title.
 */
const readOn = (delivery: PersonalAccountModelDelivery | undefined) => !!delivery?.delivered && !delivery.refused
  && (delivery.count > 0 || delivery.withheld > 0 || !!delivery.empty)
const MODEL_CONTINUED_PAGES: Partial<Record<EntryRead['read'], ModelPageNotes>> = {
  'notes.list': {
    given: 'personal_assistant.model_continued_notes',
    partial: 'personal_assistant.model_continued_partial_notes',
    withheld: 'personal_assistant.model_continued_withheld_notes',
    empty: 'personal_assistant.model_continued_empty_notes',
  },
}
/** Any other list read on by `page_token`: counts alone, since the card shows none of the rows they count. */
const MODEL_CONTINUED_ROWS: ModelPageNotes = {
  given: 'personal_assistant.model_continued_rows',
  partial: 'personal_assistant.model_continued_partial_rows',
  withheld: 'personal_assistant.model_continued_withheld_rows',
  empty: 'personal_assistant.model_continued_empty_notes',
}

/**
 * Count reads whose withheld rows are objects behind one count, not rows of the card (the Knowledge items whose
 * revalidation results the model's count leaves out): the partial note says what the model's count omits.
 */
const MODEL_PARTIAL: Partial<Record<EntryRead['read'], string>> = {
  'knowledge.candidates.review_summary': 'personal_assistant.model_partial_knowledge_review',
}

/**
 * Reads whose rows the model may be given only in part, as the receipt counts them (`model_delivery.narrowed`): the card
 * says what was left out of the model's copy instead of saying the rows were given in full. `rows` speaks of the rows the
 * card shows; `page`, for a note of the model's own page (a continued card shows none of its rows), speaks of that page.
 */
type NarrowedNotes = { rows: string; page?: string }
const PLANS_NARROWED: NarrowedNotes = { rows: 'personal_assistant.model_narrowed_plans', page: 'personal_assistant.model_page_narrowed_plans' }
const MODEL_NARROWED: Partial<Record<EntryRead['read'], NarrowedNotes>> = {
  'plans.list': PLANS_NARROWED,
  'plans.get': PLANS_NARROWED,
  'tasks.plan': PLANS_NARROWED,
  'tasks.work': { rows: 'personal_assistant.model_narrowed_task_work' },
  // A message given without its attachments, or as one passage of a long text the model can read on.
  'rooms.conversation_messages': { rows: 'personal_assistant.model_narrowed_room_messages', page: 'personal_assistant.model_page_narrowed_room_messages' },
  // A long Note given as one passage of its text the model can read on from.
  'notes.get': { rows: 'personal_assistant.model_narrowed_note_passage' },
}

const WITHHELD_REASONS = ['model_egress_disabled', 'not_space_member', 'outside_personal_space', 'outside_personal_space_and_source', 'source_not_disclosed', 'source_not_eligible', 'unverifiable_source', 'source_not_released', 'too_large', 'personal_activity', 'snapshot_position', 'oversight_or_removed_link'] as const

/** What of this read the Assistant's model received, from the turn's receipt: counts and reasons only. */
function ModelDeliveryNote({ delivery, fields, page, partial, narrowed, query, empty }: {
  delivery: PersonalAccountModelDelivery; fields?: string; page?: ModelPageNotes; partial?: string; narrowed?: NarrowedNotes; query?: true; empty?: string
}) {
  const { t } = useAppTranslation()
  const reasonOf = (reason: string | undefined) => t(`personal_assistant.withheld_${(WITHHELD_REASONS as readonly string[]).includes(reason ?? '') ? reason : 'other'}`)
  // The model was given the read's refusal then, not a page or rows: never "empty" or "in full", whatever the card's
  // re-read shows now.
  if (delivery.delivered && delivery.refused) {
    return <p className="text-xs text-muted-foreground" data-testid="assistant-model-delivery">{t('personal_assistant.model_refused')}</p>
  }
  // A query's receipt with no rows that says neither (recorded before receipts did) cannot tell an empty page from a
  // refusal, and the card's re-read now says nothing of then: neither is claimed. Rows given or withheld say a page.
  if (query && delivery.delivered && !delivery.empty && delivery.count === 0 && delivery.withheld === 0) {
    return <p className="text-xs text-muted-foreground" data-testid="assistant-model-delivery">{t('personal_assistant.model_zero_unrecorded')}</p>
  }
  // Rows the model was given only in part (`narrowed`, from the receipt): said beside any other note, never "in full" —
  // of its own page when the note speaks of that page, never "of these" rows the card may not show.
  const part = delivery.delivered && delivery.narrowed
    ? t(page ? narrowed?.page ?? 'personal_assistant.model_page_narrowed' : narrowed?.rows ?? 'personal_assistant.model_narrowed', { count: delivery.narrowed })
    : null
  if (page && delivery.delivered) {
    const note = delivery.withheld > 0 ? delivery.count > 0 ? page.partial : page.withheld : delivery.count > 0 ? page.given : page.empty
    return <p className="text-xs text-muted-foreground" data-testid="assistant-model-delivery">
      {[t(note, { count: delivery.count, withheld: delivery.withheld, reason: reasonOf(delivery.withheld_reason) }), part].filter(Boolean).join(' ')}
    </p>
  }
  // A recorded empty list (none found, none withheld) of a read with its own empty note: never "in full (0)".
  if (empty && delivery.delivered && delivery.empty && delivery.count === 0 && delivery.withheld === 0) {
    return <p className="text-xs text-muted-foreground" data-testid="assistant-model-delivery">{t(empty)}</p>
  }
  // What the model received of each given row, for a read that gives it only some fields: never "in full".
  const given = fields && delivery.delivered && delivery.count > 0 ? t(fields, { count: delivery.count }) : null
  // A complete delivery says so too: no note would read the same as a card without a receipt.
  const text = delivery.delivered
    ? delivery.withheld > 0 ? [t(partial ?? 'personal_assistant.model_partial', { count: delivery.withheld, reason: reasonOf(delivery.withheld_reason) }), given, part].filter(Boolean).join(' ')
      : given ?? part ?? t('personal_assistant.model_complete', { count: delivery.count })
    : delivery.retry_limit ? t('personal_assistant.model_too_large_retry', { limit: delivery.retry_limit })
      : t('personal_assistant.model_withheld', { reason: reasonOf(delivery.reason) })
  return <p className="text-xs text-muted-foreground" data-testid="assistant-model-delivery">{text}</p>
}

/** Each searched Space's kind as the card labels it. */
const NOTES_SEARCH_SPACE_KIND = {
  personal: 'personal_assistant.notes_search_personal',
  team: 'personal_assistant.notes_search_team',
  household: 'personal_assistant.notes_search_household',
} as const

/**
 * A Notes search: each Space it searched (of the Personal Space and every other Space the person read whose own
 * model-read setting was on, those the model could be given then) that the person still reads, with that Space's own Notes for the query as the person reads them now,
 * and — from the turn's receipt — whether the model was given Notes of it and how many. A listed Space the receipt does
 * not name gave the model nothing; the model's batch of each Space holds only Notes it may receive, so it can differ
 * from the Notes listed here. Spaces given then that the person no longer reads come as a count from the server, never
 * named; a search whose query or Spaces were not kept is shown from its receipt alone.
 */
function NotesSearchCard({ result }: { result: Extract<PersonalAccountReadResult, { kind: 'notes_search' }> & Pick<PersonalAccountReadDisplay, 'model_delivery' | 'model_spaces' | 'model_spaces_gone' | 'not_searched' | 'search_unavailable'> }) {
  const { t } = useAppTranslation()
  const title = t('personal_assistant.notes_search', { q: result.q })
  const given = new Map((result.model_spaces ?? []).map(space => [space.space_id, space.count]))
  const gone = result.model_spaces_gone ?? 0
  return <section className="space-y-2 px-1 py-2 text-sm" aria-label={title}>
    <h3 className="font-medium">{title}</h3>
    {result.search_unavailable
      ? <p className="text-muted-foreground" data-testid="assistant-notes-search-unavailable">
        {t(result.search_unavailable === 'query' ? 'personal_assistant.notes_search_query_not_kept' : 'personal_assistant.notes_search_scope_not_kept')}
      </p>
      : !result.spaces.length && <p className="text-muted-foreground">{t('personal_assistant.notes_search_no_spaces')}</p>}
    {result.spaces.map(space => {
      const lines = 'result' in space ? entryLines(entryRows('notes.list', space.result)) : []
      return <div key={space.space_id} className="space-y-1" data-testid="assistant-notes-search-space">
        <p className="text-xs font-medium text-muted-foreground">
          {space.space_name} · {t(NOTES_SEARCH_SPACE_KIND[space.kind])}
        </p>
        {'error' in space ? <p className="text-muted-foreground">{t('personal_assistant.entry_unavailable', { detail: space.error.detail })}</p>
          : !lines.length ? <p className="text-muted-foreground">{t('personal_assistant.no_results')}</p>
            : <ul className="space-y-1">{lines.map((line, index) => <li key={index} className="whitespace-pre-wrap break-words">{line.text}</li>)}</ul>}
        {result.model_delivery && <p className="text-xs text-muted-foreground" data-testid="assistant-notes-search-model-space">
          {given.has(space.space_id) ? t('personal_assistant.notes_search_space_given', { count: given.get(space.space_id) })
            : t('personal_assistant.notes_search_space_not_given')}
        </p>}
      </div>
    })}
    {gone > 0 && <p className="text-xs text-muted-foreground" data-testid="assistant-notes-search-gone">{t('personal_assistant.notes_search_spaces_gone', { count: gone })}</p>}
    {!!result.not_searched && <p className="text-xs text-muted-foreground" data-testid="assistant-notes-search-not-searched">{t('personal_assistant.notes_search_not_searched', { count: result.not_searched })}</p>}
    {!result.search_unavailable && <p className="text-xs text-muted-foreground" data-testid="assistant-notes-search-scope">{t('personal_assistant.notes_search_scope')}</p>}
    {result.model_delivery && <ModelDeliveryNote delivery={result.model_delivery} page={NOTES_SEARCH_MODEL_PAGE} />}
  </section>
}

/** The model's own batch of each searched Space: what it passed over is counted for the person, never told it. */
const NOTES_SEARCH_MODEL_PAGE: ModelPageNotes = {
  given: 'personal_assistant.model_page_notes_search',
  partial: 'personal_assistant.model_page_partial_notes_search',
  withheld: 'personal_assistant.model_page_withheld_notes_search',
  empty: 'personal_assistant.model_page_empty_notes_search',
}

function AccountReadCard({ result, onNavigate }: { result: Exclude<PersonalAccountReadResult, { kind: 'catalog' | 'entry' | 'notes_search' }> & Pick<PersonalAccountReadDisplay, 'model_delivery'>; onNavigate: () => void }) {
  const { t } = useAppTranslation()
  const title = result.kind === 'projects'
    ? t(result.status === 'all' ? 'personal_assistant.visible_projects' : 'personal_assistant.active_projects')
    : t(`personal_assistant.${result.kind}`)
  const empty = result.kind === 'projects'
    ? t(result.status === 'all' ? 'personal_assistant.no_visible_projects' : 'personal_assistant.no_active_projects')
    : t('personal_assistant.no_results')
  return <section className="space-y-2 px-1 py-2 text-sm" aria-label={title}>
    <h3 className="font-medium">{title}</h3>
    {result.kind === 'settings' ? <dl className="space-y-1">
      <div><dt className="inline text-muted-foreground">{t('personal_assistant.model')} · </dt>
        <dd className="inline">{result.model ?? t('personal_assistant.automatic')}</dd></div>
      <div><dt className="inline text-muted-foreground">{t('personal_assistant.voice_shortcut')} · </dt>
        <dd className="inline">{result.voice_shortcut === 'default' ? t('personal_assistant.shortcut_default')
          : result.voice_shortcut === null ? t('personal_assistant.shortcut_off')
            : shortcutLabel(result.voice_shortcut, (side, key) => t(side === 'Left' ? 'settings.shortcuts.left_key' : 'settings.shortcuts.right_key', { key }))}</dd></div>
    </dl> : result.kind === 'reader_appearance' ? <><dl className="space-y-1">
      {/* The Reader's own labels and values (its Aa panel), one line each. */}
      {([
        ['reading.appearanceSize', result.appearance.font_size == null ? t('reading.appearanceAuto') : `${result.appearance.font_size}px`],
        ['reading.appearanceLineHeight', t(`reading.lineHeight_${result.appearance.line_height}`)],
        ['reading.appearanceWidth', t(`reading.width_${result.appearance.width}`)],
        ['reading.appearanceFont', t(`reading.font_${result.appearance.font}`)],
        ['reading.appearanceTheme', t(`reading.theme_${result.appearance.theme}`)],
      ] as const).map(([label, value]) => <div key={label}><dt className="inline text-muted-foreground">{t(label)} · </dt>
        <dd className="inline">{value}</dd></div>)}
    </dl>
      {/* The rows are read with the card's page of messages (an older page keeps what it read when loaded); the receipt is
          the turn's last call of this read (the card's `model_delivery`). Say both, so a setting changed since (or one
          withheld then) is not read as what the model got; a card with no receipt says only the first. */}
      <p className="text-xs text-muted-foreground" data-testid="assistant-reader-appearance-scope">
        {t(result.model_delivery ? 'personal_assistant.reader_appearance_current_receipt' : 'personal_assistant.reader_appearance_current')}
      </p></> : result.kind === 'wechat_connector' ? <>
      {/* The Connectors page's own words for the status. */}
      <dl><div><dt className="inline text-muted-foreground">{t('notifications.wechat')} · </dt>
        <dd className="inline">{t(`notifications.${result.status}`)}</dd></div></dl>
      {/* Read with the card's page of messages; the receipt is the turn's last call of this read, named only when there is one. */}
      <p className="text-xs text-muted-foreground" data-testid="assistant-wechat-connector-scope">
        {t(result.model_delivery ? 'personal_assistant.wechat_connector_current_receipt' : 'personal_assistant.wechat_connector_current')}
      </p></> : !result.items.length ? <p className="text-muted-foreground">{empty}</p>
      : result.kind === 'projects' ? <ul className="space-y-1">
        {result.items.map(project => <li key={project.id} className="break-words">
          <SpaceLink className="text-primary underline underline-offset-4"
            to={`/spaces/${encodeURIComponent(project.space_id)}/projects/${encodeURIComponent(project.id)}`}
            onClick={onNavigate}>{project.name}</SpaceLink>
          <span className="text-muted-foreground"> · {project.space_name}{project.status === 'archived' && ` · ${t('personal_assistant.archived_project')}`}</span>
        </li>)}
      </ul> : result.kind === 'spaces' ? <ul className="space-y-1">
        {result.items.map(space => <li key={space.id} className="break-words">{space.name}</li>)}
      </ul> : <ul className="space-y-2">
        {result.items.map((item, index) => <li key={index} className="break-words">
          {item.title && <p className="font-medium">{item.title}</p>}
          {item.space && <p className="text-xs text-muted-foreground">{item.space}</p>}
          <p className="whitespace-pre-wrap">{item.text || (result.kind === 'tasks' ? t('personal_assistant.no_unfinished_tasks') : '')}</p>
        </li>)}
      </ul>}
    {result.model_delivery && <ModelDeliveryNote delivery={result.model_delivery} page={result.kind === 'tasks' ? TASKS_MODEL_PAGE
      : result.kind === 'notifications' ? notificationsModelPage(result.model_delivery) : undefined} />}
  </section>
}

/**
 * The model's own read of the tasks summary covers the Personal Space alone, confined before it is matched and cut: it
 * can hold other Projects than the card's. The receipt counts the other Spaces' rows of the person's summary as the
 * query read them then, never told the model (the server's `untold`): the card's rows are read now, so the note never
 * counts them.
 */
const TASKS_MODEL_PAGE: ModelPageNotes = {
  given: 'personal_assistant.model_page_tasks',
  partial: 'personal_assistant.model_page_partial_tasks',
  withheld: 'personal_assistant.model_page_withheld_tasks',
  empty: 'personal_assistant.model_page_empty_tasks',
}

/** The notifications summary, read for the model as the tasks summary is: its Personal Space alone. */
const NOTIFICATIONS_MODEL_PAGE: ModelPageNotes = {
  given: 'personal_assistant.model_page_notifications',
  partial: 'personal_assistant.model_page_partial_notifications',
  withheld: 'personal_assistant.model_page_withheld_notifications',
  empty: 'personal_assistant.model_page_empty_notifications',
}

/**
 * Its notes when Personal Space alerts were withheld too, each judged as the Activity record it is (its own access and
 * its Source): the count is no longer of other Spaces alone, so the note names the receipt's reason.
 */
const notificationsModelPage = (delivery: PersonalAccountModelDelivery): ModelPageNotes =>
  !delivery.delivered || !delivery.withheld || delivery.withheld_reason === 'outside_personal_space' ? NOTIFICATIONS_MODEL_PAGE : {
    ...NOTIFICATIONS_MODEL_PAGE,
    partial: 'personal_assistant.model_page_partial_notifications_judged',
    withheld: 'personal_assistant.model_page_withheld_notifications_judged',
  }
