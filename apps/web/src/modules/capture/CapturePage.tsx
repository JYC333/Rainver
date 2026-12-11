import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, Send, Paperclip, Mic, Square, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { ACTIVITY_OPERATION_SCHEMAS, CaptureResponseSchema } from '@rainver/protocol'
import { activityApi, captureApi } from '../../api/client'
import { isCommandOutcomeUnknown } from '../../api/conversation'
import { ApiRequestError } from '../../api/transport'
import { errMsg } from '../../lib/utils'
import { Button } from '../../components/ui/button'
import { Textarea } from '../../components/ui/textarea'
import { useSpace } from '../../contexts/SpaceContext'
import { spacePath } from '../../core/navigation'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'

interface UploadAttempt {
  file: File
  kind: 'file' | 'voice'
  key: string
}

export default function CapturePage() {
  const { personalSpaceId, userId } = useSpace()
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <CaptureForm key={JSON.stringify([epoch, userId, personalSpaceId])} personalSpaceId={personalSpaceId} />
}

function CaptureForm({ personalSpaceId }: { personalSpaceId: string | null }) {
  const navigate = useNavigate()
  const inScope = useMountedSession()
  const { t } = useAppTranslation()
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [waitingForMic, setWaitingForMic] = useState(false)
  const [recording, setRecording] = useState(false)
  const [failedUpload, setFailedUpload] = useState<UploadAttempt | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const saveRecordingRef = useRef<MediaRecorder | null>(null)
  const lifetimeRef = useRef<object | null>(null)
  const acquiringRef = useRef(false)
  const streamRef = useRef<MediaStream | null>(null)
  const pendingText = useRef(false)
  const pendingUpload = useRef(false)
  const retryKeys = useRef(new Map<string, string>())

  // Leaving the page mid-recording releases the microphone. What was
  // recorded is dropped: it is saved only by "Stop & save".
  useEffect(() => {
    lifetimeRef.current = {}
    return () => {
      lifetimeRef.current = null
      acquiringRef.current = false
      saveRecordingRef.current = null
      const recorder = recorderRef.current
      if (recorder) {
        recorder.onstop = null
        recorder.ondataavailable = null
        if (recorder.state !== 'inactive') recorder.stop()
      }
      streamRef.current?.getTracks().forEach(t => t.stop())
      streamRef.current = null
      recorderRef.current = null
    }
  }, [])

  async function handleCapture(e: React.FormEvent) {
    e.preventDefault()
    const value = text.trim()
    if (!value || !personalSpaceId || !inScope() || failedUpload || operationInProgress()) return
    const previousKey = retryKeys.current.get(value)
    const key = previousKey ?? crypto.randomUUID()
    pendingText.current = true
    setSubmitting(true)
    try {
      const response = await captureApi.create({ text: value, destination: 'personal_inbox' }, key, personalSpaceId)
      if (!inScope()) return
      const receipt = CaptureResponseSchema.safeParse(response)
      if (!receipt.success) throw new Error(t('capture.page.receipt_unavailable'))
      retryKeys.current.delete(value)
      toast.success(t('capture.saved', { destination: t('capture.personal_inbox') }))
      navigate(spacePath(receipt.data.space_id, `/activity/${encodeURIComponent(receipt.data.activity_id)}`))
    } catch (err) {
      if (inScope()) {
        const unknown = isCommandOutcomeUnknown(err)
        if (unknown) retryKeys.current.set(value, key)
        toast.error(previousKey && !unknown ? t('capture.page.receipt_unavailable') : errMsg(err))
      }
    } finally {
      pendingText.current = false
      if (inScope()) setSubmitting(false)
    }
  }

  function operationInProgress() {
    return pendingText.current || pendingUpload.current || acquiringRef.current || recorderRef.current !== null
  }

  async function doUpload(attempt: UploadAttempt, replay = false) {
    if (!personalSpaceId || !inScope() || operationInProgress()) return
    pendingUpload.current = true
    setFailedUpload(null)
    setUploading(true)
    try {
      const response = await activityApi.upload(attempt.file, { kind: attempt.kind, spaceId: personalSpaceId, key: attempt.key })
      if (!inScope()) return
      if (!ACTIVITY_OPERATION_SCHEMAS['activity.upload'].output.safeParse(response).success) {
        throw new Error(t('capture.page.receipt_unavailable'))
      }
      toast.success(t('capture.page.upload_queued'))
      navigate(spacePath(personalSpaceId, '/activity'))
    } catch (err) {
      if (inScope()) {
        const unknown = isCommandOutcomeUnknown(err)
        if (replay || unknown) setFailedUpload(attempt)
        toast.error(replay && !unknown ? t('capture.page.receipt_unavailable')
          : err instanceof ApiRequestError && err.status === 413 ? t('capture.page.upload_too_large')
            : errMsg(err))
      }
    } finally {
      pendingUpload.current = false
      if (inScope()) setUploading(false)
    }
  }

  function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (f && !failedUpload) void doUpload({ file: f, kind: 'file', key: crypto.randomUUID() })
  }

  async function startRecording() {
    if (!inScope() || !personalSpaceId || failedUpload || operationInProgress()) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast.error(t('capture.page.voice_unavailable'))
      return
    }
    const lifetime = lifetimeRef.current
    if (!lifetime) return
    acquiringRef.current = true
    setWaitingForMic(true)
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (lifetimeRef.current !== lifetime || !inScope()) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      const mr = new MediaRecorder(stream)
      const chunks: Blob[] = []
      mr.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data) }
      const recorded = stream
      mr.onstop = () => {
        recorded.getTracks().forEach(t => t.stop())
        if (lifetimeRef.current !== lifetime || !inScope()) return
        const shouldSave = saveRecordingRef.current === mr
        saveRecordingRef.current = null
        streamRef.current = null
        recorderRef.current = null
        setRecording(false)
        if (!shouldSave) {
          toast.error(t('capture.page.recording_discarded'))
          return
        }
        const type = mr.mimeType || 'audio/webm'
        const ext = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'mp4' : 'webm'
        const blob = new Blob(chunks, { type })
        if (blob.size > 0) {
          const file = new File([blob], `voice-${Date.now()}.${ext}`, { type })
          void doUpload({ file, kind: 'voice', key: crypto.randomUUID() })
        }
      }
      recorderRef.current = mr
      mr.start()
      setRecording(true)
    } catch (err) {
      stream?.getTracks().forEach(t => t.stop())
      if (lifetimeRef.current === lifetime && inScope()) {
        streamRef.current = null
        recorderRef.current = null
        toast.error(errMsg(err))
      }
    } finally {
      if (lifetimeRef.current === lifetime) {
        acquiringRef.current = false
        if (inScope()) setWaitingForMic(false)
      }
    }
  }

  function stopRecording() {
    const recorder = recorderRef.current
    if (!recorder || recorder.state === 'inactive') return
    saveRecordingRef.current = recorder
    try {
      recorder.stop()
    } catch (err) {
      saveRecordingRef.current = null
      toast.error(errMsg(err))
    }
  }

  const busy = submitting || uploading || waitingForMic

  return (
    <div className="p-6 space-y-6 max-w-2xl">
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Plus className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('capture.submit')}</h1>
          <p className="text-sm text-muted-foreground">{t('capture.page.description')}</p>
        </div>
      </div>

      <form onSubmit={handleCapture} className="space-y-3">
        <div className="rounded-md border border-border bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
          {t('capture.destination')} · <span className="font-medium text-foreground">{t('space.personal')}</span>
        </div>
        <Textarea
          value={text}
          onChange={e => setText(e.target.value)}
          aria-label={t('capture.page.text')}
          placeholder={t('capture.placeholder')}
          maxLength={20000}
          disabled={submitting}
          rows={6}
          className="resize-none"
          autoFocus
        />
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-muted-foreground" style={{ fontFamily: 'var(--font-mono)' }}>
            {t('capture.page.characters', { count: text.length })}
          </span>
          <Button type="submit" size="sm" disabled={!text.trim() || busy || recording || !!failedUpload || !personalSpaceId}>
            <Send className="size-3.5 mr-1.5" />
            {submitting ? t('capture.page.saving') : t('capture.submit')}
          </Button>
        </div>
      </form>

      {/* File & voice capture (store-only — lands in the Activity Inbox for review) */}
      <div className="pt-4 border-t border-border space-y-2">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t('capture.page.media')}</p>
        <div className="flex items-center gap-2 flex-wrap">
          <input ref={fileInputRef} type="file" hidden onChange={onPickFile} />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!personalSpaceId || busy || recording || !!failedUpload}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? <Loader2 className="size-3.5 mr-1.5 animate-spin" /> : <Paperclip className="size-3.5 mr-1.5" />}
            {t('capture.page.attach')}
          </Button>
          {recording ? (
            <Button type="button" variant="destructive" size="sm" onClick={stopRecording}>
              <Square className="size-3.5 mr-1.5" /> {t('capture.page.stop_and_save')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!personalSpaceId || busy || !!failedUpload}
              onClick={() => void startRecording()}
            >
              <Mic className="size-3.5 mr-1.5" /> {t('capture.page.record_voice')}
            </Button>
          )}
          {recording && (
            <span className="flex items-center gap-1.5 text-[12px] text-destructive">
              <span className="size-2 rounded-full bg-destructive animate-pulse" /> {t('capture.page.recording')}
            </span>
          )}
          {waitingForMic && <span role="status" className="text-xs text-muted-foreground">{t('capture.page.waiting_for_mic')}</span>}
        </div>
        {failedUpload && (
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="max-w-full break-all text-xs">{t('capture.page.upload_failed', { name: failedUpload.file.name })}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void doUpload(failedUpload, true)}>{t('conversation_ui.input.retry_upload')}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setFailedUpload(null)}>{t('capture.page.dismiss_upload_retry')}</Button>
          </div>
        )}
        <p className="text-[11px] text-muted-foreground">
          {t('capture.page.media_hint')}
        </p>
      </div>
    </div>
  )
}
