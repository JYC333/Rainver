import { createContext, useContext, useCallback, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { FilePenLine, Send, X } from 'lucide-react'
import { toast } from 'sonner'
import { Link } from 'react-router-dom'
import { errMsg } from '../../lib/utils'
import { Button } from '../../components/ui/button'
import { readConversationDraft, writeConversationDraft } from './conversationDraft'
import i18n, { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'

export interface VoiceDestination {
  title: string
  href: string
  spaceId: string
  draftKey: string
  verifyWritable?: (signal: AbortSignal) => Promise<boolean>
  send: (text: string, key: string, signal: AbortSignal) => Promise<unknown>
  sendWasRefused?: (error: unknown) => boolean
  isDraftTextAllowed?: (text: string) => boolean
}
export const voiceWaveformBars = 25
type Phase = 'permission' | 'recording' | 'transcribing' | 'sending' | 'draft' | 'error'
type Session = {
  destination: VoiceDestination
  controller: AbortController
  detached: boolean
  phase: Phase
  startedAt: number
  stop?: (send?: boolean) => void
  saveDraft?: () => void
  waveform?: HTMLSpanElement | null
  text?: string
  error?: string
  retry?: () => void
  retryTranscription?: () => void
}

function createContinuation() {
  let current: Session | null = null
  let snapshot: Session | null = null
  const listeners = new Set<() => void>()
  const draftEditors = new Map<string, Set<(text: string) => boolean>>()

  function update() {
    snapshot = current?.detached ? { ...current } : null
    listeners.forEach(listener => listener())
  }

  function close(session = current) {
    if (!session || session !== current) return
    current = null
    session.controller.abort()
    update()
  }

  return {
    close,
    registerDraftEditor(destination: string, append: (text: string) => boolean) {
      const editors = draftEditors.get(destination) ?? new Set()
      editors.add(append)
      draftEditors.set(destination, editors)
      return () => {
        editors.delete(append)
        if (!editors.size) draftEditors.delete(destination)
      }
    },
    setWaveform(element: HTMLSpanElement | null) {
      if (current) current.waveform = element
    },
    revoke(spaceId: string | null | undefined, draftKey: string) {
      if (current?.destination.spaceId === spaceId && current?.destination.draftKey === draftKey) close()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => snapshot,
    busy: () => current !== null,
    claim(destination: VoiceDestination, controller: AbortController) {
      const session: Session = { destination, controller, detached: false, phase: 'permission', startedAt: 0 }
      const epoch = sessionEpoch()
      let sendKey: string | undefined
      let saveRequested = false
      current = session

      async function deliver(text: string) {
        if (current !== session || session.controller.signal.aborted || epoch !== sessionEpoch()) return
        if (session.phase === 'sending') return
        sendKey ??= crypto.randomUUID()
        session.error = undefined
        session.phase = 'sending'
        session.text = text
        update()
        try {
          await destination.send(text, sendKey, controller.signal)
          close(session)
        } catch (error) {
          if (current !== session || epoch !== sessionEpoch()) return
          if (destination.sendWasRefused?.(error)) sendKey = undefined
          session.phase = 'draft'
          session.error = errMsg(error)
          session.retry = () => { void deliver(text) }
          session.saveDraft = () => appendDraft(text)
          update()
        }
      }

      function appendDraft(text: string) {
        if (current !== session || controller.signal.aborted || sessionEpoch() !== epoch) return
        const key = destination.draftKey
        const editors = draftEditors.get(key)
        const previous = readConversationDraft(key)
        const combined = [previous?.text, text].filter(Boolean).join('\n\n')
        const saved = editors?.size
          ? [...editors].reverse().some(append => append(text))
          : (destination.isDraftTextAllowed?.(combined) ?? true) && writeConversationDraft({
            ...previous, destination: key, text: combined,
            input_parts: previous?.input_parts ?? [], edit_id: crypto.randomUUID(),
          })
        if (saved) {
          close(session)
          toast.success(i18n.t('conversation_ui.voice.saved_original_draft'))
        } else {
          session.phase = 'draft'
          session.text = text
          session.error = i18n.t('conversation_ui.voice.save_original_draft_failed')
          session.saveDraft = () => appendDraft(text)
          update()
        }
      }

      return {
        async verifyWritable() {
          if (destination.verifyWritable && !await destination.verifyWritable(controller.signal)) {
            close(session)
            return false
          }
          return current === session && !controller.signal.aborted
        },
        fail(error: unknown, retryTranscription?: () => void) {
          if (current !== session) return
          session.error = errMsg(error)
          session.retryTranscription = retryTranscription
          session.phase = 'error'
          update()
        },
        waveform: () => session.waveform,
        get detached() { return session.detached },
        detach() {
          if (current !== session || controller.signal.aborted) return
          session.detached = true
          update()
        },
        phase(phase: Phase, stop?: (send?: boolean) => void) {
          if (current !== session) return
          session.phase = phase
          session.error = undefined
          session.retryTranscription = undefined
          session.stop = stop
          if (phase === 'recording') {
            session.startedAt = Date.now()
            session.saveDraft = () => {
              if (current !== session || session.phase !== 'recording') return
              saveRequested = true
              stop?.(false)
            }
          }
          update()
        },
        complete(text: string, send: boolean) {
          if (current !== session) return
          if (send) void deliver(text)
          else if (saveRequested) appendDraft(text)
          else {
            session.text = text
            session.retry = () => { void deliver(text) }
            session.saveDraft = () => appendDraft(text)
            session.phase = 'draft'
            update()
          }
        },
        close: () => close(session),
      }
    },
  }
}

const ContinuationContext = createContext<ReturnType<typeof createContinuation> | null>(null)
export const VoiceDestinationContext = createContext<VoiceDestination | null>(null)
export const useVoiceContinuation = () => useContext(ContinuationContext)

export function VoiceContinuationProvider({ children }: { children: ReactNode }) {
  const [continuation] = useState(createContinuation)
  useLayoutEffect(() => {
    const unregister = registerInMemoryResidue(() => continuation.close())
    return () => { unregister(); continuation.close() }
  }, [continuation])
  return <ContinuationContext.Provider value={continuation}>
    {children}
    <VoiceContinuationBar continuation={continuation} />
  </ContinuationContext.Provider>
}

function VoiceContinuationBar({ continuation }: { continuation: ReturnType<typeof createContinuation> }) {
  const session = useSyncExternalStore(continuation.subscribe, continuation.snapshot)
  const { t } = useAppTranslation()
  const waveform = useCallback((element: HTMLSpanElement | null) => continuation.setWaveform(element), [continuation])
  const [now, setNow] = useState(0)
  const copyText = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.success(t('conversation_ui.voice.copied_transcript'))
    } catch {
      toast.error(t('conversation_ui.voice.copy_failed'))
    }
  }
  const startedAt = session?.phase === 'recording' ? session.startedAt : 0
  useLayoutEffect(() => {
    if (!startedAt) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  if (!session) return null
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  const phaseLabel = t(`conversation_ui.voice.${session.phase === 'draft' ? 'return_draft' : session.phase === 'error' ? 'failed' : session.phase}`)
  return <section aria-label={t('conversation_ui.voice.continued_recording')} data-voice-continuation
    className="fixed inset-x-3 bottom-[calc(var(--app-safe-bottom,0px)+var(--shell-tab-bar,3.5rem)+1rem)] z-40 flex max-h-[40dvh] flex-col gap-2 overflow-auto rounded-lg border border-border bg-card p-3 shadow-lg md:left-auto md:right-4 md:bottom-4 md:w-96">
    <div className="min-w-0 text-sm">
      <Link to={session.destination.href} className="block truncate font-medium underline-offset-2 hover:underline">{session.destination.title}</Link>
      <div role="status" className="text-xs text-muted-foreground">{phaseLabel}{startedAt > 0 && <span aria-hidden="true"> {elapsed}</span>}</div>
    </div>
    {startedAt > 0 && <span ref={waveform} data-floating-voice-waveform aria-hidden="true" className="flex h-5 items-center justify-center gap-1 text-primary">
      {Array.from({ length: voiceWaveformBars }, (_, index) => <span key={index} className="h-full w-1 rounded-full bg-current" style={{ transform: 'scaleY(0.12)' }} />)}
    </span>}
    {session.text && session.phase === 'draft' && <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-sm">{session.text}</p>}
    {session.error && <p role="alert" className="text-xs text-destructive">{session.error}</p>}
    {session.phase !== 'sending' && <div className="flex flex-wrap gap-2">
      <Button type="button" size="icon" variant="outline" onClick={() => continuation.close()}
        aria-label={t('conversation_ui.voice.cancel_continuation')} title={t('conversation_ui.voice.cancel_continuation')}>
        <X className="size-4" aria-hidden="true" />
      </Button>
      {session.phase === 'error' && session.retryTranscription && <Button size="sm" onClick={session.retryTranscription}>
        {t('conversation_ui.voice.retry_transcription')}
      </Button>}
      {(session.phase === 'recording' || session.phase === 'draft') && session.saveDraft && <Button type="button" size="icon" variant="outline"
        onClick={session.saveDraft} aria-label={t('conversation_ui.voice.save_original_draft')} title={t('conversation_ui.voice.save_original_draft')}>
        <FilePenLine className="size-4" aria-hidden="true" />
      </Button>}
      {session.phase === 'recording' && <Button type="button" size="icon" onClick={() => session.stop?.(true)}
        aria-label={t('conversation_ui.voice.send')} title={t('conversation_ui.voice.send')}>
        <Send className="size-4" aria-hidden="true" />
      </Button>}
      {session.text && session.phase === 'draft' && <>
        {session.retry && <Button size="sm" onClick={session.retry}>{t(session.error ? 'conversation_ui.voice.retry_continuation' : 'conversation_ui.voice.send')}</Button>}
        <Button size="sm" variant="outline" onClick={() => { void copyText(session.text!) }}>
          {t('conversation_ui.voice.copy_transcript')}
        </Button>
        <Button size="sm" variant="outline" asChild><Link to={session.destination.href}>{t('conversation_ui.voice.open_original')}</Link></Button>
      </>}
    </div>}
  </section>
}
