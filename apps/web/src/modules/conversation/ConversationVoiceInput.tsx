import { useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { AudioLines, Keyboard, Loader2, Mic, Send, Square } from 'lucide-react'
import { ApiRequestError, get, post } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { useCurrentUserId } from '../../contexts/AuthContext'
import { createShortcutCapture, shortcutLabel, signature, useShortcut } from '../../lib/keyboardShortcuts'
import { useAppTranslation } from '../../i18n'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { useConversationScope } from './ConversationScope'
import { useVoiceContinuation, VoiceDestinationContext, voiceWaveformBars } from './VoiceContinuation'

const path = '/conversation-inputs/voice'
const maxBytes = 10 * 1024 * 1024
const maxDuration = 5 * 60_000
const recordingTypes = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']

/** The form the voice input takes in its composer: held to talk, or recording over the whole of it. */
export type VoiceInputForm = 'hold' | 'recording'

export function ConversationVoiceInput({ disabled, sendDisabled, onTranscript, onFinished, onForm, onKeyboard }: {
  disabled: boolean
  sendDisabled: boolean
  onTranscript: (text: string, send: boolean) => void
  onFinished: () => void
  /** Called with every change, and with none when it leaves. */
  onForm: (form: VoiceInputForm | null) => void
  /** The person goes back from holding to typing. */
  onKeyboard: () => void
}) {
  const { t } = useAppTranslation()
  const scope = useConversationScope()
  const continuation = useVoiceContinuation()
  const destination = useContext(VoiceDestinationContext)
  const keepOnNavigation = useRef(false)
  const continued = useRef<ReturnType<NonNullable<typeof continuation>['claim']> | null>(null)
  const userId = useCurrentUserId()
  const shortcut = useShortcut(userId, 'voice_record')
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'permission' | 'recording' | 'transcribing'>('idle')
  const [holdMode, setHoldMode] = useState(false)
  const [slideCancel, setSlideCancel] = useState(false)
  const hold = useRef<{ pointerId: number; startY: number } | null>(null)
  const [retry, setRetry] = useState<{ run: () => void; discard: () => void } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)
  const transcript = useRef(onTranscript)
  transcript.current = onTranscript
  const trigger = useRef<HTMLButtonElement>(null)
  const keyboardMode = useRef<HTMLButtonElement>(null)
  const recordingArea = useRef<HTMLDivElement>(null)
  const waveform = useRef<HTMLSpanElement>(null)
  const stop = useRef<((send?: boolean) => void) | null>(null)

  useEffect(() => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return
    const controller = new AbortController()
    const signal = mergeAbortSignals(scope.signal, controller.signal)
    void get<{ available: boolean }>(path, { ...scope, signal }).then(result => {
      if (!signal?.aborted) setAvailable(result.available)
    }).catch(() => {})
    return () => controller.abort()
  }, [scope])

  useLayoutEffect(() => {
    if (disabled) {
      retry?.discard()
      continued.current?.close()
      active.current?.abort()
      setPhase('idle')
    }
  }, [disabled])

  useLayoutEffect(() => () => {
    if (keepOnNavigation.current && continued.current) continued.current.detach()
    else {
      continued.current?.close()
      active.current?.abort()
    }
  }, [scope])

  async function start() {
    if (active.current) return
    if (continuation?.busy()) { setError('voice_in_progress'); return }
    const controller = new AbortController()
    const session = destination ? continuation?.claim(destination, controller) : undefined
    keepOnNavigation.current = Boolean(session && !holdMode && !sendDisabled)
    continued.current = session ?? null
    active.current = controller
    const signal = session ? controller.signal : mergeAbortSignals(scope.signal, controller.signal)
    setError(null)
    setPhase('permission')
    let retryPending = false

    function finishSession() {
      stop.current = null
      active.current = null
      continued.current = null
      keepOnNavigation.current = false
      if (!session?.detached) {
        if (!signal?.aborted) {
          setPhase('idle')
          onFinished()
        }
        session?.close()
        controller.abort()
      }
    }

    async function transcribe(audio: Blob, send: boolean) {
      const form = new FormData()
      form.append('file', audio, 'recording')
      session?.phase('transcribing')
      if (!session?.detached) {
        setRetry(null)
        setError(null)
        setPhase('transcribing')
      }
      let result: { text: string }
      try {
        if (session?.detached && !await session.verifyWritable()) return
        result = await post<{ text: string }>(path, form, { ...scope, spaceId: destination?.spaceId ?? scope.spaceId, signal })
      } catch (error) {
        if (signal?.aborted) return
        const retriable = error instanceof ApiRequestError
          ? (error.status === 429 || error.status >= 500) && !['voice_key_rejected', 'voice_key_unavailable'].includes(error.code ?? '')
          : error instanceof TypeError
        if (!retriable) throw error
        retryPending = true
        if (session) keepOnNavigation.current = true
        const run = () => {
          if (!retryPending || signal?.aborted) return
          retryPending = false
          void transcribe(audio, send).catch(reportError).finally(() => {
            if (!retryPending) finishSession()
          })
        }
        session?.fail(error, run)
        if (!session?.detached) {
          const discard = () => {
            if (!retryPending) return
            retryPending = false
            setRetry(null)
            setError(null)
            finishSession()
          }
          setRetry({ run, discard })
          reportError(error)
          setPhase('idle')
        }
        return
      }
      if (signal?.aborted) return
      if (!result.text.trim()) throw new Error('voice_empty')
      if (session?.detached) session.complete(result.text, send)
      else transcript.current(result.text, send)
    }

    function reportError(error: unknown) {
      if (signal?.aborted) return
      if (session?.detached) { session.fail(error); return }
      if (error instanceof ApiRequestError) setError(error.code ?? 'voice_failed')
      else if (error instanceof Error && error.message.startsWith('voice_')) setError(error.message)
      else setError('voice_record_failed')
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      let audio: Blob
      let send = false
      try {
        if (signal?.aborted) return
        const mimeType = recordingTypes.find(type => MediaRecorder.isTypeSupported(type))
        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
        const chunks: Blob[] = []
        let bytes = 0
        const finish = (sendOnCompletion = false) => {
          if (recorder.state === 'inactive') return
          send = sendOnCompletion
          if (send) keepOnNavigation.current = Boolean(session)
          recorder.stop()
        }
        const timer = window.setTimeout(finish, maxDuration)
        stop.current = finish
        const stopMeter = monitorVoiceLevel(stream, () => session?.detached ? session.waveform() ?? null : waveform.current)
        try {
          audio = await new Promise<Blob>((resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
            recorder.ondataavailable = event => {
              bytes += event.data.size
              if (bytes > maxBytes) reject(new Error('voice_too_large'))
              else if (event.data.size) chunks.push(event.data)
            }
            recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type }))
            recorder.onerror = () => reject(new Error('voice_record_failed'))
            recorder.start(1000)
            session?.phase('recording', finish)
            if (!session?.detached) setPhase('recording')
          })
        } finally {
          stopMeter()
          window.clearTimeout(timer)
          finish()
        }
      } finally {
        stream.getTracks().forEach(track => track.stop())
      }
      if (signal?.aborted) return
      if (!audio.size) throw new Error('voice_empty')
      await transcribe(audio, send)
    } catch (error) {
      reportError(error)
    } finally {
      if (!retryPending) finishSession()
    }
  }

  function cancel() {
    continued.current?.close()
    active.current?.abort()
    setPhase('idle')
    onFinished()
  }

  function finishHold(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const press = hold.current
    if (press?.pointerId !== event.pointerId) return
    hold.current = null
    setSlideCancel(false)
    if (phase === 'transcribing') return
    const finish = stop.current
    if (cancelled || disabled || sendDisabled || press.startY - event.clientY >= 48 || !finish) cancel()
    else finish(true)
  }

  const startRecording = useRef(start)
  useLayoutEffect(() => { startRecording.current = start })
  const shortcutSignature = shortcut ? signature(shortcut) : null
  useEffect(() => {
    if (!shortcutSignature || !available || disabled || holdMode || retry || phase !== 'idle') return
    const composer = trigger.current?.closest('[data-conversation-input]')
    const surfaceSelector = '[data-conversation-shortcut-scope]'
    const surface = composer?.closest<HTMLElement>(surfaceSelector)
    if (!composer || !surface) return
    const dialogSelector = '[role="dialog"]'
    const owningDialog = surface.closest(dialogSelector)
    const capture = createShortcutCapture()
    const isCurrentConversation = (target: EventTarget | null) => {
      if (!(target instanceof Element) || !trigger.current?.getClientRects().length) return false
      if (target.closest('[role="menu"],[role="listbox"]')) return false
      if (owningDialog
        ? target.closest(dialogSelector) !== owningDialog
        : target.closest(dialogSelector) || document.querySelector('[role="dialog"][data-state="open"]:not([aria-modal="false"])')) return false
      if (target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]')
        && !composer.contains(target)) return false
      const focusedSurface = target.closest(surfaceSelector)
      if (focusedSurface) return focusedSurface === surface
      const context = target.closest('[data-conversation-shortcut-context]')
      const visible = Array.from((context ?? document).querySelectorAll(surfaceSelector))
        .filter(element => element.closest(dialogSelector) === owningDialog
          && element.getClientRects().length && getComputedStyle(element).visibility === 'visible')
      // Agent Work knows which detail is open even when focus stays on the app toolbar.
      const activeSurfaces = visible.filter(element => element.closest('[data-conversation-shortcut-active]'))
      if (activeSurfaces.length) return activeSurfaces.length === 1 && activeSurfaces[0] === surface
      if (!context && target !== document.body && target !== document.documentElement) return false
      return visible.length === 1 && visible[0] === surface
    }
    const startOnShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isCurrentConversation(event.target)) {
        capture.reset()
        return
      }
      const binding = capture.read(event)
      if (!binding || signature(binding) !== shortcutSignature) return
      event.preventDefault()
      void startRecording.current()
    }
    const resetWhenLeaving = (event: FocusEvent) => {
      if (!isCurrentConversation(event.relatedTarget)) capture.reset()
    }
    document.addEventListener('keydown', startOnShortcut, true)
    document.addEventListener('keyup', startOnShortcut, true)
    document.addEventListener('focusout', resetWhenLeaving, true)
    window.addEventListener('blur', capture.reset)
    return () => {
      document.removeEventListener('keydown', startOnShortcut, true)
      document.removeEventListener('keyup', startOnShortcut, true)
      document.removeEventListener('focusout', resetWhenLeaving, true)
      window.removeEventListener('blur', capture.reset)
    }
  }, [available, disabled, holdMode, phase, retry, scope, shortcutSignature, userId])

  useLayoutEffect(() => {
    if (phase === 'idle' && !retry) return
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const controller = active.current
      if (!controller || controller.signal.aborted) return
      event.preventDefault()
      event.stopPropagation()
      hold.current = null
      setSlideCancel(false)
      if (retry) retry.discard()
      else cancel()
    }
    // Claim Escape before the enclosing conversation handles it, even if focus fell back to body.
    document.addEventListener('keydown', cancelOnEscape, true)
    return () => document.removeEventListener('keydown', cancelOnEscape, true)
  })

  useLayoutEffect(() => {
    if (phase === 'recording' && !holdMode) recordingArea.current?.focus({ preventScroll: true })
  }, [holdMode, phase])

  useLayoutEffect(() => {
    if (holdMode) keyboardMode.current?.focus({ preventScroll: true })
  }, [holdMode])

  const form = !available ? null : holdMode ? 'hold' : phase === 'recording' ? 'recording' : null
  useLayoutEffect(() => {
    if (!form) return
    onForm(form)
    return () => onForm(null)
  }, [form, onForm])

  if (!available) return null
  const shortcutText = shortcut ? shortcutLabel(shortcut, (side, key) =>
    t(side === 'Left' ? 'settings.shortcuts.left_key' : 'settings.shortcuts.right_key', { key })) : undefined
  const label = t(phase === 'recording' ? 'conversation_ui.voice.stop' : 'conversation_ui.voice.start')
  const busy = phase === 'permission' || phase === 'transcribing'
  const errors = {
    voice_in_progress: t('conversation_ui.voice.in_progress'),
    voice_record_failed: t('conversation_ui.voice.record_failed'),
    voice_empty: t('conversation_ui.voice.empty'),
    voice_too_large: t('conversation_ui.voice.too_large'),
    voice_rate_limit: t('conversation_ui.voice.rate_limit'),
    voice_key_unavailable: t('conversation_ui.voice.key_unavailable'),
    voice_key_rejected: t('conversation_ui.voice.key_rejected'),
    voice_timeout: t('conversation_ui.voice.timeout'),
    voice_unconfigured: t('conversation_ui.voice.unconfigured'),
  }
  const meter = (
    <span ref={waveform} className={`pointer-events-none absolute left-1/2 z-10 flex w-[30%] max-w-52 -translate-x-1/2 items-center justify-center gap-0.5 text-primary sm:gap-1 ${holdMode ? 'top-1 h-4' : 'top-1/2 h-6 -translate-y-1/2'}`} aria-hidden="true">
      {Array.from({ length: voiceWaveformBars }, (_, index) => <span key={index} className="h-full min-w-0 max-w-1 flex-1 rounded-full bg-current"
        style={{ transform: 'scaleY(0.12)' }} />)}
    </span>
  )
  const retryControls = retry && <div className="flex flex-wrap gap-1">
    <Button type="button" size="sm" disabled={disabled} onClick={retry.run}>{t('conversation_ui.voice.retry_transcription')}</Button>
    <Button type="button" size="sm" variant="outline" onClick={retry.discard}>{t('conversation_ui.voice.cancel_continuation')}</Button>
  </div>
  if (holdMode) return (
    <div data-voice-stop className="flex w-full items-center gap-1 p-1" data-voice-hold>
      <Button ref={keyboardMode} type="button" variant="ghost" size="icon" className="size-11" disabled={phase !== 'idle'}
        aria-label={t('conversation_ui.voice.keyboard_mode')} onClick={() => { onKeyboard(); setHoldMode(false) }}>
        <Keyboard className="size-4" aria-hidden="true" />
      </Button>
      <div className="relative flex min-w-0 flex-1 flex-col">
        <Button type="button" variant="secondary"
          className="min-h-11 flex-1 touch-none select-none flex-col gap-0 [-webkit-touch-callout:none]"
          aria-label={t('conversation_ui.voice.hold')}
          aria-disabled={disabled || sendDisabled || busy || Boolean(retry)}
          onContextMenu={event => event.preventDefault()}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0 || disabled || sendDisabled || active.current) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            hold.current = { pointerId: event.pointerId, startY: event.clientY }
            void start()
          }}
          onPointerMove={event => {
            if (hold.current?.pointerId === event.pointerId) setSlideCancel(hold.current.startY - event.clientY >= 48)
          }}
          onPointerUp={event => finishHold(event)}
          onPointerCancel={event => finishHold(event, true)}
          onLostPointerCapture={event => finishHold(event, true)}
          onClick={event => {
            if (event.detail !== 0 || disabled || sendDisabled || busy) return
            if (phase === 'recording') stop.current?.(true)
            else void start()
          }}>
          {phase === 'recording' ? <>
            {meter}
            <span className={`mt-auto pb-1 text-xs ${slideCancel ? 'text-destructive' : ''}`}>
              {t(slideCancel ? 'conversation_ui.voice.release_cancel' : 'conversation_ui.voice.release_send')}
            </span>
          </> : t(phase === 'permission' ? 'conversation_ui.voice.permission' : phase === 'transcribing'
            ? 'conversation_ui.voice.transcribing' : 'conversation_ui.voice.hold')}
        </Button>
        {retryControls}
        {error && <span role="alert" className="text-xs text-destructive">{errors[error as keyof typeof errors] ?? t('conversation_ui.voice.failed')}</span>}
      </div>
    </div>
  )
  if (phase === 'recording') return (
    <div ref={recordingArea} data-voice-stop tabIndex={-1}
      className="absolute inset-0 z-20 isolate grid grid-cols-2 overflow-hidden rounded-lg bg-background"
      onKeyDown={event => {
        if (event.target !== event.currentTarget || event.key !== 'Enter' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (!disabled && !sendDisabled && !event.repeat) stop.current?.(true)
      }}>
      {meter}
      <Button type="button" variant="ghost" aria-label={label} disabled={disabled}
        className="h-full min-w-0 rounded-none text-foreground focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={() => stop.current?.()}>
        <Square className="size-3 fill-current text-destructive" aria-hidden="true" />
        {t('conversation_ui.voice.stop_action')}
      </Button>
      <Button type="button" variant="ghost" disabled={disabled || sendDisabled}
        aria-label={t('conversation_ui.voice.send_label')}
        className="h-full min-w-0 rounded-none text-foreground focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={() => stop.current?.(true)}>
        <Send className="size-4" aria-hidden="true" />
        {t('conversation_ui.voice.send')}
      </Button>
    </div>
  )
  return <>
    <Button ref={trigger} type="button" variant="ghost" size="icon-sm" aria-label={label}
      aria-description={shortcutText}
      title={shortcutText ? `${label} (${shortcutText})` : label}
      disabled={disabled || busy || Boolean(retry)} onClick={() => void start()}>
      {busy ? <Loader2 className="size-4 animate-spin" /> : <Mic className="size-4" />}
    </Button>
    {phase === 'idle' && !disabled && !retry && <Button type="button" variant="ghost" size="icon-sm"
      className="hidden [@media(pointer:coarse)]:max-lg:inline-flex" aria-label={t('conversation_ui.voice.hold_mode')}
      onClick={() => setHoldMode(true)}>
      <AudioLines className="size-4" aria-hidden="true" />
    </Button>}
    {retryControls}
    {busy && <span role="status" className="text-xs text-muted-foreground">
      {phase === 'permission' ? t('conversation_ui.voice.permission') : t('conversation_ui.voice.transcribing')}
    </span>}
    {error && <span role="alert" className="text-xs text-destructive">
      {errors[error as keyof typeof errors] ?? t('conversation_ui.voice.failed')}
    </span>}
  </>
}

/** Sample the recorder's microphone stream without playing it through the speakers. */
function monitorVoiceLevel(stream: MediaStream, element: () => HTMLSpanElement | null): () => void {
  let context: AudioContext | undefined
  let frame = 0
  try {
    context = new AudioContext()
    const source = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    analyser.fftSize = 256
    source.connect(analyser)
    void context.resume().catch(() => {})
    const samples = new Float32Array(analyser.fftSize)
    const levels = Array<number>(voiceWaveformBars).fill(0.12)
    let lastSample = -Infinity
    const update = (time: number) => {
      const bars = element()?.children
      if (bars?.length && time - lastSample >= 45) {
        lastSample = time
        analyser.getFloatTimeDomainData(samples)
        let energy = 0
        for (const sample of samples) energy += sample * sample
        levels.shift()
        levels.push(Math.max(0.12, Math.min(1, Math.sqrt(energy / samples.length) * 4)))
        levels.forEach((level, index) => {
          (bars[index] as HTMLElement).style.transform = `scaleY(${level})`
        })
      }
      frame = requestAnimationFrame(update)
    }
    frame = requestAnimationFrame(update)
    return () => {
      cancelAnimationFrame(frame)
      source.disconnect()
      void context?.close().catch(() => {})
    }
  } catch {
    void context?.close().catch(() => {})
    return () => {}
  }
}
