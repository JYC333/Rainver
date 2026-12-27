import { useEffect, useRef, useState } from 'react'
import type { OfflineBody } from '@rainver/protocol'
import { RichTextEditor, type RichTextEditorHandle } from '../../../components/editor'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { useAppTranslation } from '../../../i18n'
import { stable, type Intent, type OfflineNotes } from './engine'
import { plainText, type LocalEntry } from './localNotesView'
import { deviceFailure } from './storageFailure'
import { OfflineMergeSuggestion } from './OfflineMergeSuggestion'

type Props = {
  row: LocalEntry
  engine: OfflineNotes
  recoveries: Awaited<ReturnType<OfflineNotes['recoveries']>>
  online: boolean
  changed: () => Promise<void>
  close: () => void
  open: (id: string) => void
}

export function OfflineReview({ row, engine, recoveries, online, changed, close, open }: Props) {
  const { t } = useAppTranslation()
  const [snapshot] = useState(row)
  const [reviewedDrafts] = useState(recoveries)
  const [busy, setBusy] = useState(false)
  const performing = useRef(false)
  const [editing, setEditing] = useState(false)
  const [mergeBody, setMergeBody] = useState<OfflineBody>()
  const [mergeTitle, setMergeTitle] = useState('')
  const [error, setError] = useState<string>()
  const [folders, setFolders] = useState<Record<string, unknown>[]>([])
  const editor = useRef<RichTextEditorHandle>(null)
  const { id, title } = snapshot.note
  const { queue, conflict, rejection, server } = snapshot.value
  const head = queue[0]
  const intent = head?.intent
  const cloud = conflict && conflict !== 'unavailable' ? conflict : undefined
  const current = (cloud ?? server)?.detail
  const draft = !cloud && !rejection && !head?.backoff ? reviewedDrafts[0] : undefined
  const body = draft ? draft.value.body : intent?.kind === 'edit' || intent?.kind === 'create' ? intent.body : undefined
  const nextTitle = draft ? draft.value.title : intent?.kind === 'rename' ? intent.title : undefined
  const folder = !draft && intent && 'folder' in intent ? intent.folder : undefined
  const trash = !draft && intent?.kind === 'status' && intent.status === 'deleted'

  useEffect(() => {
    if (!folder) return
    let current = true
    void Promise.all([engine.collections(), engine.visibleCollections()]).then(([serverFolders, localFolders]) => {
      if (current) setFolders([...localFolders, ...serverFolders?.value ?? []])
    }, () => {})
    return () => { current = false }
  }, [engine, folder])

  const folderName = head?.folderName ??
    String(folders.find(row => row.id === folder)?.name ?? t('knowledge_ui.offline.folderUnavailable'))
  const operation = !draft && intent && describeIntent(intent)
  const columns = [
    { key: 'original',
      title: draft ? ('originalTitle' in draft.value ? draft.value.originalTitle : undefined) : server?.detail.title,
      body: draft ? ('original' in draft.value ? draft.value.original : undefined) : server?.detail.content_json },
    { key: draft ? 'currentLocal' : 'local',
      title: draft ? title : intent?.kind === 'create' ? intent.title : nextTitle ?? server?.detail.title,
      body: draft ? snapshot.note.body : body ?? server?.detail.content_json },
    ...(draft ? [{ key: 'recovered', title: draft.value.title, body: draft.value.body }] : []),
    { key: cloud ? 'remote' : 'lastKnownRemote', title: current?.title, body: current?.content_json },
  ]

  async function perform(work: () => Promise<unknown>) {
    if (performing.current) return
    performing.current = true
    setError(undefined)
    setBusy(true)
    try { await work(); await changed(); close() }
    catch (cause) { setError(deviceFailure(cause) ?? 'conflictChanged') }
    finally { performing.current = false; setBusy(false) }
  }

  async function resolve(replacement: Intent | null) {
    if (cloud) return engine.resolve(id, snapshot.revision, replacement)
    if (rejection) return engine.retry(id, snapshot.revision, replacement)
    if (!draft) return
    if (!replacement) return engine.removeDraft(draft.key, draft.revision)
    if (replacement.kind === 'edit' || replacement.kind === 'rename')
      return engine.applyRecovery(id, snapshot.revision, draft, replacement)
  }

  function apply() {
    const replacement = editing && body ? editor.current?.getSnapshot().content_json as OfflineBody | undefined : body
    const revisedTitle = editing ? mergeTitle.trim() : nextTitle
    if (editing && body && !replacement) return
    if (draft && ((replacement && stable(replacement) !== stable(snapshot.note.body)) ||
        (revisedTitle && revisedTitle !== title)) &&
        !window.confirm(t(replacement ? 'knowledge_ui.offline.replaceBodyConfirm' : 'knowledge_ui.offline.replaceTitleConfirm'))) return
    void perform(() => resolve(replacement ? { kind: 'edit', body: replacement } :
      revisedTitle ? { kind: 'rename', title: revisedTitle } : intent ?? null))
  }

  return <Dialog open onOpenChange={value => { if (!value && !performing.current) close() }}>
    <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] max-w-4xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t(draft ? 'knowledge_ui.offline.reviewDraft' : 'knowledge_ui.offline.conflict')}</DialogTitle>
        <DialogDescription className="break-words pe-5">{title}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{t('knowledge_ui.offline.' + error)}</p>}
      {operation && <p className="break-words text-sm font-medium">{t('knowledge_ui.offline.' + operation, {
        folder: folderName, filename: intent?.kind === 'upload' ? intent.filename : '',
      })}</p>}
      {head?.backoff ? <>
        <p>{t(head.backoff.failure.kind === 'folderMissing' ? 'knowledge_ui.offline.deferredFolder' : 'knowledge_ui.offline.deferred')}</p>
        <DialogFooter className="flex-wrap">
          <Button variant="outline" disabled={busy} onClick={() => {
            if (window.confirm(t('knowledge_ui.offline.discardUnconfirmed')))
              void perform(() => engine.discardUnconfirmed(id, snapshot.revision, reviewedDrafts, true))
          }}>{t('knowledge_ui.offline.discard')}</Button>
          <Button disabled={busy} onClick={() => void perform(() => engine.retryTransient(id, snapshot.revision))}>{t('knowledge_ui.offline.retry')}</Button>
        </DialogFooter>
      </> : <>
        {rejection && <p>{t(snapshot.value.attachmentUnavailable ? 'knowledge_ui.notes_edit.attachmentUnavailable' : 'knowledge_ui.offline.rejected')}</p>}
        {draft && <p className="text-sm text-muted-foreground">
          {t(body ? 'knowledge_ui.offline.replaceBodyHelp' : 'knowledge_ui.offline.replaceTitleHelp')}
        </p>}
        <div className={draft ? 'grid gap-2 sm:grid-cols-2' : 'grid gap-2 sm:grid-cols-3'}>
          {columns.map(column => <section key={column.key} className="min-w-0 rounded-md border border-border p-2">
            <h3 className="mb-1 text-sm font-semibold">{t('knowledge_ui.offline.' + column.key)}</h3>
            {typeof column.title === 'string' && <p className="break-words text-sm font-medium">{column.title}</p>}
            {Boolean(column.body) && <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm">
              {plainText(column.body)}
            </p>}
            {!column.body && typeof column.title !== 'string' && <p className="text-sm text-muted-foreground">
              {t('knowledge_ui.offline.versionUnavailable')}
            </p>}
          </section>)}
        </div>
        {online && cloud && server && body && !editing && <OfflineMergeSuggestion
          engine={engine} local={body} original={server} cloud={cloud} onUse={suggestion => {
            setMergeBody(suggestion); setEditing(true)
          }} />}
        {editing && body && <RichTextEditor ref={editor} initialContent={mergeBody ?? body} variant="notes" />}
        {editing && typeof nextTitle === 'string' && <Input
          aria-label={t('knowledge_ui.workbench.noteTitle')} value={mergeTitle} maxLength={512}
          onChange={event => setMergeTitle(event.target.value)} />}
        <DialogFooter className="flex-wrap">
          {rejection && intent?.kind === 'create' ? <>
            <Button variant="outline" disabled={busy} onClick={() => {
              if (window.confirm(t('knowledge_ui.offline.discardNoteConfirm'))) void perform(() => engine.discard(id, snapshot.revision, reviewedDrafts))
            }}>{t('knowledge_ui.offline.discard')}</Button>
            <Button disabled={busy} onClick={() => void perform(async () => open(await engine.saveAs(id, snapshot.revision, title)))}>
              {t('knowledge_ui.offline.saveCopy')}
            </Button>
          </> : <>
            <Button variant="outline" disabled={busy} onClick={() => void perform(() => resolve(null))}>
              {t(draft ? 'knowledge_ui.offline.discardDraft' : 'knowledge_ui.offline.discardOperation')}
            </Button>
            {(body || nextTitle) && !editing && <Button variant="outline" disabled={busy} onClick={() => {
              setMergeTitle(nextTitle ?? '')
              setEditing(true)
            }}>{t('knowledge_ui.offline.merge')}</Button>}
            <Button disabled={busy || (!intent && !body && !nextTitle) || (editing && !body && !mergeTitle.trim())}
              variant={trash ? 'destructive' : 'default'} onClick={apply}>
              {t(trash ? 'knowledge_ui.workbench.trashOriginal' : editing ? 'knowledge_ui.offline.applyMerge' :
                draft ? 'knowledge_ui.offline.applyRecovery' : 'knowledge_ui.offline.applyLocal')}
            </Button>
          </>}
        </DialogFooter>
      </>}
    </DialogContent>
  </Dialog>
}

function describeIntent(intent: Intent) {
  switch (intent.kind) {
    case 'edit': return 'operationEdit'
    case 'display': return 'operationDisplay'
    case 'rename': return 'operationRename'
    case 'create': return 'operationCreate'
    case 'status':
      if (intent.status === 'deleted') return 'operationTrash'
      if (intent.folder) return intent.status === 'archived' ? 'operationRestoreArchiveFolder' : 'operationRestoreFolder'
      return intent.status === 'archived' ? 'operationArchive' : 'operationRestore'
    case 'favorite': return intent.enabled ? 'operationFavorite' : 'operationUnfavorite'
    case 'place': return 'operationPlace'
    case 'remove': return 'operationRemove'
    case 'upload': return 'operationUpload'
  }
}
