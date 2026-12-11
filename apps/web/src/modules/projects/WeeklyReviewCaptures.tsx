import { useEffect, useRef, useState } from 'react'
import { activityApi, captureFilingApi } from '../../api/capture'
import { ApiRequestError } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { useSpace } from '../../contexts/SpaceContext'
import { publishNoteChanged } from '../../core/noteEvents'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import type { localWeek } from '../../lib/useLocalDay'
import { sessionEpoch } from '../../lib/sessionResidue'
import type { ActivityInboxRecord } from '../../types/api'

const PAGE_SIZE = 30

export function WeeklyReviewCaptures({ projectId, week }: {
  projectId: string
  week: ReturnType<typeof localWeek>
}) {
  const { userId, personalSpaceId } = useSpace()
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  if (!userId || !personalSpaceId) return null
  return <section className="space-y-2 border-t border-border pt-3">
    <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {t('workspace_ui.weekly_review.personal')}
    </Button>
    {open && <CapturePicker key={JSON.stringify([userId, personalSpaceId])}
      userId={userId} spaceId={personalSpaceId} projectId={projectId} week={week} />}
  </section>
}

function CapturePicker({ userId, spaceId, projectId, week }: {
  userId: string
  spaceId: string
  projectId: string
  week: ReturnType<typeof localWeek>
}) {
  const { t } = useAppTranslation()
  const [items, setItems] = useState<ActivityInboxRecord[]>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState<ActivityInboxRecord>()
  const [busy, setBusy] = useState(false)
  const [fileFailure, setFileFailure] = useState<'refused' | 'retry'>()
  const [filed, setFiled] = useState<string>()
  const unavailable = useRef(new Set<string>())
  const keys = useRef(new Map<string, string>())
  const writing = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const epoch = sessionEpoch()
    const current = () => !controller.signal.aborted && epoch === sessionEpoch()
    setFailed(false)
    async function read() {
      const captures: ActivityInboxRecord[] = []
      for (let offset = 0; current(); offset += PAGE_SIZE) {
        const page = await activityApi.list({ source_type: 'user_capture', status: 'raw', limit: PAGE_SIZE, offset },
          { spaceId, signal: controller.signal })
        for (const item of page) {
          const date = new Date(item.occurred_at ?? item.created_at)
          if (date < week.start) return captures
          if (date < week.end && item.owner_user_id === userId && item.visibility === 'private'
            && item.space_id === spaceId && !item.project_id && item.content && !item.metadata_json?.filed_into) {
            captures.push(item)
          }
        }
        if (page.length < PAGE_SIZE) return captures
      }
      return captures
    }
    void read().then(value => { if (current()) setItems(value.filter(item => !unavailable.current.has(item.id))) }, () => { if (current()) setFailed(true) })
    return () => controller.abort()
  }, [userId, spaceId, week, revision])

  async function file(item: ActivityInboxRecord) {
    if (writing.current) return
    const epoch = sessionEpoch()
    const current = () => mounted.current && epoch === sessionEpoch()
    const key = keys.current.get(item.id) ?? crypto.randomUUID()
    keys.current.set(item.id, key)
    writing.current = true
    setBusy(true)
    setFileFailure(undefined)
    try {
      const result = await captureFilingApi.file({ activity_id: item.id, target_project_id: projectId }, key)
      if (!current()) return
      keys.current.delete(item.id)
      unavailable.current.add(item.id)
      setItems(previous => previous?.filter(value => value.id !== item.id))
      setFiled(`/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(result.object_id)}`)
      publishNoteChanged({ projectId, noteId: result.object_id, reason: 'capture' })
    } catch (error) {
      if (!current()) return
      const detail = error instanceof ApiRequestError
        ? error.payload?.error as { retryable?: boolean } | undefined
        : undefined
      if (error instanceof ApiRequestError && [404, 409, 422].includes(error.status)
        && detail?.retryable !== true && error.code !== 'idempotency_in_progress') {
        keys.current.delete(item.id)
        unavailable.current.add(item.id)
        setItems(undefined)
        setFileFailure('refused')
        setRevision(value => value + 1)
      } else {
        setFileFailure('retry')
      }
    } finally {
      writing.current = false
      if (current()) setBusy(false)
    }
  }

  return <div className="space-y-2">
    {failed ? <div className="flex flex-wrap items-center gap-2">
      <p role="alert">{t('workspace_ui.weekly_review.personal_failed')}</p>
      <Button size="sm" variant="outline" onClick={() => setRevision(value => value + 1)}>{t('pagination.retry')}</Button>
    </div> : !items ? <p role="status">{t('workspace_ui.weekly_review.loading')}</p>
      : items.length ? <ul className="space-y-2">
      {items.map(item => <li key={item.id} className="space-y-2 rounded-md border border-border p-3">
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{item.content}</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setSelected(item)}>
          {t('workspace_ui.weekly_review.include')}
        </Button>
      </li>)}
    </ul> : <p className="text-muted-foreground">{t('workspace_ui.weekly_review.empty')}</p>}
    {fileFailure && <p role="alert" className="text-destructive">{t(fileFailure === 'refused' ? 'workspace_ui.weekly_review.file_refused' : 'workspace_ui.weekly_review.file_failed')}</p>}
    {filed && <SpaceLink to={filed} className="text-primary hover:underline">{t('workspace_ui.weekly_review.open_filed')}</SpaceLink>}
    <ConfirmDialog open={Boolean(selected)} onOpenChange={value => { if (!value) setSelected(undefined) }}
      title={t('workspace_ui.weekly_review.include')} description={t('workspace_ui.weekly_review.confirm')}
      variant="default" confirmLabel={t('workspace_ui.weekly_review.share')}
      onConfirm={() => { if (selected) void file(selected) }}>
      {selected && <p className="mb-4 line-clamp-4 whitespace-pre-wrap break-words rounded-md border border-border p-3 text-sm">
        {selected.content.length > 240 ? `${selected.content.slice(0, 240)}…` : selected.content}
      </p>}
    </ConfirmDialog>
  </div>
}
