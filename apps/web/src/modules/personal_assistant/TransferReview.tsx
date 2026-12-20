import { useState } from 'react'
import { transferText, type AssistantPreview, type AssistantTransfer, type PersonalAssistantConversation } from '@rainver/protocol'
import { ApiRequestError, refusalCode } from '../../api/transport'
import { personalAssistantApi } from '../../api/personalAssistant'
import { Button } from '../../components/ui/button'
import { Textarea } from '../../components/ui/textarea'
import { useAppTranslation } from '../../i18n'

export function TransferReview({ source, target }: {
  source: PersonalAssistantConversation
  target: AssistantTransfer['target']
}) {
  const { t } = useAppTranslation()
  const [summary, setSummary] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [review, setReview] = useState<{ input: AssistantTransfer; preview: AssistantPreview }>()
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<'busy' | 'failed' | 'unknown' | 'quota' | 'stale' | 'unavailable' | 'refused'>()
  const [sent, setSent] = useState(false)
  const rows = source.messages.filter(m => !m.participant && m.content.trim())
  const history = rows.filter(m => selected.includes(m.id)).map(({ id, role, content }) => ({ id, role, content }))
  const input = { session_id: source.session_id!, target, summary, history }

  async function submit() {
    setPending(true)
    if (!review) setFailure(undefined)
    try {
      if (review) {
        await personalAssistantApi.transfer(review.input, review.preview.preview_id)
        setSent(true)
      } else {
        setReview({ input, preview: await personalAssistantApi.preview(input) })
      }
    } catch (error) {
      const code = refusalCode(error)
      if (code === 'conversation_turn_in_progress') setFailure('busy')
      else if (error instanceof ApiRequestError && error.code === 'operation_limit_exceeded') setFailure('quota')
      else if (error instanceof ApiRequestError && code === 'transfer_refused') setFailure('refused')
      else if (review && error instanceof ApiRequestError && [401, 403, 404, 410].includes(error.status)) {
        setReview(undefined)
        setFailure('unavailable')
        return
      }
      else if (review && error instanceof ApiRequestError && error.code === 'operation_conflict' && failure !== 'unknown') setFailure('stale')
      else if (review && !(error instanceof ApiRequestError && error.code === 'operation_invalid_input')) {
        // A missing receipt can mean access changed after commit. Keep the
        // exact input and key, hide the audience and never offer a new send.
        setFailure('unknown')
        return
      } else setFailure('failed')
      setReview(undefined)
    }
    finally { setPending(false) }
  }

  if (sent) return <p role="status" className="text-sm">{t('personal_assistant.sent_to_room')}</p>
  if (failure === 'unavailable') return <p role="alert" className="text-sm">{t('personal_assistant.transfer_unavailable')}</p>
  if (failure === 'unknown') return <section className="space-y-2 text-sm">
    <p role="alert">{t('personal_assistant.transfer_unknown')}</p>
    <Button size="sm" variant="outline" disabled={pending} onClick={() => void submit()}>{t('personal_assistant.retry_same')}</Button>
  </section>
  const preview = review?.preview
  return <section className="space-y-2 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]">
    <h3 className="font-medium">{t('personal_assistant.transfer')}</h3>
    {review && preview ? <>
      <p>{preview.project} · {preview.room} · {preview.conversation || t('collab_ui.room.untitled')}</p>
      <p>{t('personal_assistant.delivery', preview)}</p>
      <p>{t(preview.restricted ? 'personal_assistant.frozen' : 'personal_assistant.audience', { names: preview.audience.join(', ') })}</p>
      <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-sans">{transferText(review.input)}</pre>
      <p className="text-xs text-foreground">{t('personal_assistant.once')}</p>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => { setReview(undefined); setFailure(undefined) }}>{t('personal_assistant.back')}</Button>
    </> : <>
      <Textarea aria-label={t('personal_assistant.summary')} placeholder={t('personal_assistant.summary')}
        disabled={pending} value={summary} onChange={e => setSummary(e.target.value)} maxLength={8000} />
      {!!rows.length && <details>
        <summary className="cursor-pointer">{t('personal_assistant.excerpts', { count: selected.length })}</summary>
        <div className="max-h-48 overflow-y-auto">
          {rows.map(row => <label key={row.id} className="flex items-start gap-2 py-2">
            <input type="checkbox" className="mt-1" checked={selected.includes(row.id)} disabled={pending}
              onChange={e => setSelected(e.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id))} />
            <span className="whitespace-pre-wrap">{t(`personal_assistant.${row.role}`)} · {row.content}</span>
          </label>)}
        </div>
      </details>}
      <p className="text-xs text-foreground">{history.length}/20 · {transferText(input).length}/16000</p>
    </>}
    {failure && <p role="alert" className="text-destructive">{t(`personal_assistant.transfer_${failure}`)}</p>}
    <Button className="w-full" size="sm" disabled={pending || (!review && (!summary.trim() || history.length > 20 || selected.length !== history.length || transferText(input).length > 16000))}
      onClick={() => void submit()}>{t(review ? 'personal_assistant.authorize' : 'personal_assistant.preview')}</Button>
  </section>
}
