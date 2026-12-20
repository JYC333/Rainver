import { useEffect, useState } from 'react'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import type { OfflineNotes } from './engine'
import { deviceFailure, storageFailure } from './storageFailure'
import { folderId, folderParent, type FolderIntent, type FolderJob } from './folderQueue'

type Queue = Awaited<ReturnType<OfflineNotes['folderReview']>>
type Isolation = Awaited<ReturnType<OfflineNotes['isolation']>>

export function OfflineQueueReview({ engine, revision, changed }: {
  engine: OfflineNotes; revision: number; changed: () => void
}) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<{ review: Queue; isolated: Isolation }>()
  const [error, setError] = useState<string>()
  const [loadError, setLoadError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    void Promise.all([engine.folderReview(), engine.isolation()]).then(([review, isolated]) => {
      if (!current) return
      setState({ review, isolated })
      setLoadError(undefined)
    }, cause => { if (current) setLoadError(storageFailure(cause)) })
    return () => { current = false }
  }, [engine, revision])

  async function act(work: () => Promise<unknown>) {
    setBusy(true)
    setError(undefined)
    try { await work() }
    catch (cause) { setError(deviceFailure(cause) ?? 'conflictChanged') }
    finally { setBusy(false); changed() }
  }

  const review = state?.review
  const isolated = state?.isolated
  return <>
    {(error ?? loadError) && <p role="alert" className="text-sm text-destructive">{t('knowledge_ui.offline.' + (error ?? loadError))}</p>}
    {isolated && <section className="space-y-2 rounded-md border border-border p-3 text-sm">
      <h3 className="font-medium">{t('knowledge_ui.offline.isolationTitle')}</h3>
      <p>{t('knowledge_ui.offline.isolationCounts', { ...isolated.value })}</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        if (window.confirm(t('knowledge_ui.offline.isolationConfirm')))
          void act(() => engine.discardIsolation(isolated.revision, true))
      }}>{t('knowledge_ui.offline.isolationDiscard')}</Button>
    </section>}
    {review?.queue?.value.filter(job => job.failure || job.backoff).map(job =>
      <FolderReview key={job.operation} job={job} folders={review.folders} busy={busy}
        apply={(next, version) => {
          if (!next && !window.confirm(t('knowledge_ui.offline.folderDiscardConfirm'))) return
          void act(() => engine.reviewFolder(review.queue!.revision, job, next, version))
        }} />)}
  </>
}

function FolderReview({ job, folders, busy, apply }: {
  job: FolderJob; folders: Queue['folders']; busy: boolean
  apply: (intent: FolderIntent | null, version?: unknown) => void
}) {
  const { t } = useAppTranslation()
  const id = folderId(job)
  const current = folders.find(row => row.id === id)
  const currentParent = folders.find(row => row.id === current?.parent_id)
  const editName = job.kind === 'create' || (job.kind === 'update' && job.changes.name !== undefined)
  const editParent = job.kind === 'create' || folderParent(job) !== undefined
  const [name, setName] = useState(job.kind === 'create' ? job.folder.name : job.kind === 'update' ? job.changes.name ?? '' : '')
  const [parent, setParent] = useState(folderParent(job) ?? '')
  const options = folders.filter(row => typeof row.id === 'string' && row.id !== id && !row.is_hidden && !row.project_id)
    .map(row => ({ value: String(row.id), label: String(row.name) }))
  const selectParent = parent && !options.some(row => row.value === parent)
    ? [{ value: parent, label: t('knowledge_ui.offline.folderUnavailable') }, ...options]
    : options

  function retry() {
    if (job.backoff) apply(job)
    else if (job.kind === 'delete') apply({ kind: 'delete', id }, current?.updated_at)
    else if (job.kind === 'create') apply({ kind: 'create', folder: { ...job.folder, name: name.trim(), parent_id: parent || null } }, current?.updated_at)
    else apply({ kind: 'update', id, changes: { ...job.changes, ...(editName ? { name: name.trim() } : {}),
      ...(editParent ? { parent_id: parent || null } : {}) } }, current?.updated_at)
  }

  return <section className="space-y-2 rounded-md border border-border p-3 text-sm">
    <h3 className="font-medium">{t(job.backoff ? 'knowledge_ui.offline.folderDeferred' : 'knowledge_ui.offline.folderFailed')}</h3>
    <p className="break-words">{t('knowledge_ui.offline.folderCurrent', {
      name: typeof current?.name === 'string' ? current.name : t('knowledge_ui.offline.folderUnavailable'),
    })}</p>
    {current && <p className="break-words text-muted-foreground">{t('knowledge_ui.offline.folderCurrentParent', {
      name: typeof currentParent?.name === 'string' ? currentParent.name :
        current.parent_id ? t('knowledge_ui.offline.folderUnavailable') : t('knowledge_ui.workbench.root'),
    })}</p>}
    {job.kind === 'delete' && <p>{t('knowledge_ui.workbench.deleteFolder')}</p>}
    {!job.backoff && <>
      {editName && <Input aria-label={t('knowledge_ui.workbench.folderName')} maxLength={120}
        value={name} onChange={event => setName(event.target.value)} />}
      {editParent && <Select overlay value={parent} onChange={setParent} ariaLabel={t('knowledge_ui.offline.folderParent')}
        options={[{ value: '', label: t('knowledge_ui.workbench.root') }, ...selectParent]} />}
    </>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => apply(null)}>{t('knowledge_ui.offline.folderDiscard')}</Button>
      <Button size="sm" disabled={busy || (!job.backoff && ((job.kind !== 'create' && !current) ||
        (job.kind === 'create' && Boolean(current)) || (editName && !name.trim()) ||
        (editParent && Boolean(parent) && !options.some(row => row.value === parent))))} onClick={retry}>
        {t(job.backoff ? 'knowledge_ui.offline.retry' : 'knowledge_ui.offline.folderRetry')}
      </Button>
    </div>
  </section>
}
