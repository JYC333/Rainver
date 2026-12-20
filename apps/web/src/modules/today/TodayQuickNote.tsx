import { Link } from 'react-router-dom'
import { useEffect, useRef, useState } from 'react'
import { captureApi } from '../../api/capture'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Textarea } from '../../components/ui/textarea'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { useEffectivePlugins } from '../plugins/useEffectivePlugins'

export function TodayQuickNote() {
  const { userId, activeSpaceId, personalSpaceId } = useSpace()
  if (!userId || !personalSpaceId) return null
  return <QuickNote scope={JSON.stringify([userId, activeSpaceId, personalSpaceId])} spaceId={personalSpaceId} />
}

interface Draft {
  text: string
  busy?: boolean
  failed?: boolean
  saved?: string
  request?: { text: string; key: string }
}

function QuickNote({ scope, spaceId }: { scope: string; spaceId: string }) {
  const { t } = useAppTranslation()
  const { isEnabled, isVisible } = useEffectivePlugins()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const writing = useRef(new Set<string>())
  const mounted = useRef(false)
  const draft = drafts[scope] ?? { text: '' }
  const { text, busy, failed, saved } = draft

  useEffect(() => {
    mounted.current = true
    const clear = registerInMemoryResidue(() => {
      writing.current = new Set()
      setDrafts({})
    })
    return () => { mounted.current = false; clear() }
  }, [])

  function setDraft(next: Draft) {
    setDrafts(previous => ({ ...previous, [scope]: next }))
  }

  async function save() {
    const value = text.trim()
    const pending = writing.current
    if (!value || pending.has(scope)) return
    const epoch = sessionEpoch()
    const request = draft.request?.text === value ? draft.request : { text: value, key: crypto.randomUUID() }
    pending.add(scope)
    setDraft({ text, busy: true, request })
    const current = () => mounted.current && epoch === sessionEpoch()
    try {
      const result = await captureApi.create({ text: value, destination: 'personal_inbox' }, request.key, spaceId)
      if (current()) setDraft({
        text: '',
        saved: spacePath(result.space_id, `/activity/${encodeURIComponent(result.activity_id)}`),
      })
    } catch {
      if (current()) setDraft({ text, failed: true, request })
    } finally {
      pending.delete(scope)
    }
  }

  return <Card className="min-w-0 space-y-3 border-0 p-0 mb-0">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor="today-quick-note" className="text-lg font-semibold">{t('workspace_ui.today.quick_note')}</label>
      {isEnabled('diary') && isVisible('diary') && <Link className="text-sm text-primary hover:underline" to="/plugins/diary/journal">
        {t('workspace_ui.today.open_diary')}
      </Link>}
    </div>
    <form className="space-y-2" onSubmit={event => { event.preventDefault(); void save() }}>
      <Textarea id="today-quick-note" value={text} onChange={event => setDraft({ ...draft, text: event.target.value })} maxLength={20000} disabled={busy} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !text.trim()}>{t('workspace_ui.today.save_private_note')}</Button>
        {failed && <p role="alert" className="text-sm text-destructive">{t('workspace_ui.today.quick_note_failed')}</p>}
        {saved && <SpaceLink className="text-sm text-primary hover:underline" to={saved}>{t('workspace_ui.today.view_saved_note')}</SpaceLink>}
      </div>
    </form>
  </Card>
}
