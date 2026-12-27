import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { MyNoteRow, MyNotesOrganizer, MyNoteTarget } from '@rainver/protocol'
import { ApiRequestError, notesApi, notesCollectionsApi, notesTreeApi } from '../../api/client'
import { emptyRichTextDocument, richTextSnapshotFromDocument } from '../../components/editor/document'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { NoteCollection } from '../../types/api'
import type { NotesView } from './NotesOrganizer'
import { compareFolders, collectionPath, hoistedCollectionIds, isProtectedCollection, owningProjectOf, planCollectionMove } from './notes-tree/model'

export type SourceTarget = { space: string; folder?: string; note?: MyNoteRow }
interface Props {
  target: SourceTarget
  catalog: MyNotesOrganizer
  close: () => void
  select: (view: NotesView) => void
  open: (note: MyNoteTarget) => void
  refresh: () => Promise<void>
}

export function NotesSourceDialog(props: Props) {
  const { target, catalog, close } = props
  const { t } = useAppTranslation()
  const [space, setSpace] = useState(target.space)
  const [busy, setBusy] = useState(false)
  const source = catalog.spaces.find(row => row.id === space)
  return <Dialog open onOpenChange={value => { if (!value && !busy) close() }}>
    <DialogContent className="max-h-[85dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t(target.note ? 'knowledge_ui.workbench.fileOriginal' : 'knowledge_ui.workbench.manageSources')}</DialogTitle>
        <DialogDescription>{target.note ? target.note.title + ' · ' + (catalog.spaces.find(row => row.id === target.note!.space_id)?.name ?? target.note.space_name) : t('knowledge_ui.workbench.sourceHelp')}</DialogDescription>
      </DialogHeader>
      {!target.note && <Select overlay className="mb-3 w-full" disabled={busy} value={space} onChange={setSpace}
        ariaLabel={t('knowledge_ui.workbench.spaceFilter')} options={catalog.spaces.map(row => ({ value: row.id, label: row.name }))} />}
      {source ? <SourceFolders key={space} {...props} space={space} busy={busy} setBusy={setBusy} />
        : <p role="alert">{t('knowledge_ui.workbench.filterUnavailable')}</p>}
    </DialogContent>
  </Dialog>
}

function SourceFolders({ target, catalog, space, busy, setBusy, close, select, open, refresh }: Props & {
  space: string; busy: boolean; setBusy: (value: boolean) => void
}) {
  const { t } = useAppTranslation()
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])
  const [rows, setRows] = useState<NoteCollection[] | null>(null)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const [id, setId] = useState(space === target.space ? target.folder ?? '' : '')
  const [parent, setParent] = useState('')
  const [name, setName] = useState('')
  const [confirm, setConfirm] = useState<'delete' | 'share' | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    notesCollectionsApi.list({ spaceId: space, signal: controller.signal }).then(list => {
      if (!controller.signal.aborted) setRows(list.filter(row => row.space_id === space))
    }, () => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [space, retry, catalog])
  if (failed) return <Button onClick={() => setRetry(n => n + 1)}>{t('knowledge_ui.mine.retry')}</Button>
  if (!rows) return <p>{t('knowledge_ui.mine.loading')}</p>
  const options = { spaceId: space }
  const byId = new Map(rows.map(row => [row.id, row]))
  const ordinary = rows.filter(row => !owningProjectOf(row.id, byId) && row.system_role !== 'project')
  const visible = new Set([catalog.inbox, ...catalog.folders, ...(catalog.source_folders ?? [])]
    .flatMap(row => row?.space_id === space ? [row.id] : []))
  const folders = (target.note ? rows.filter(row => !row.is_hidden && visible.has(row.id))
    : ordinary.filter(row => ['normal', 'inbox'].includes(row.system_role) && (row.is_hidden || visible.has(row.id)))).sort(compareFolders)
  const folder = folders.find(row => row.id === id)
  const label = (row: NoteCollection) => ({ value: row.id, label: collectionPath(row, byId) +
    (row.is_hidden ? ' · ' + t('knowledge_ui.workbench.hidden') : '') })
  const root = { value: '', label: t('knowledge_ui.workbench.root') }
  const subtree = hoistedCollectionIds(ordinary, id)
  const parents = ordinary.filter(row => {
    if (subtree?.has(row.id) || row.system_role === 'archive') return false
    if (!visible.has(row.id) && row.system_role !== 'projects_root') return false
    const visited = new Set<string>()
    let current: NoteCollection | undefined = row
    while (current && !current.is_hidden && !visited.has(current.id)) {
      if (!current.parent_id) return true
      visited.add(current.id)
      current = byId.get(current.parent_id)
    }
    return false
  })
  const siblings = folders.filter(row => row.parent_id === folder?.parent_id && !isProtectedCollection(row) && !row.is_hidden)
    .sort(compareFolders)
  const index = siblings.findIndex(row => row.id === id)
  async function run(action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    try {
      await action()
      if (lifetime.current?.signal.aborted) return
      await refresh()
      close()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'note_cross_project_share_required') setConfirm('share')
      else toast.error(errMsg(error))
    } finally { setBusy(false) }
  }
  function sort(direction: number) {
    if (!folder || !siblings[index + direction]) return
    const before = siblings[index + (direction < 0 ? -1 : 2)]?.id ?? null
    const moves = planCollectionMove(id, folder.parent_id, before, siblings)
    void run(() => notesTreeApi.reorder({ kind: 'collections', updates: moves.map(move => ({
      id: move.id, parent_id: move.parentId, sort_order: move.sortOrder,
    })) }, undefined, options))
  }
  const note = target.note
  const personal = space === catalog.personal_space_id
  return <fieldset disabled={busy} className="min-w-0 space-y-3">
    <Select overlay className="w-full" value={id} ariaLabel={t('knowledge_ui.workbench.folderName')}
      onChange={value => { setId(value); setConfirm(null); setName(''); setParent('') }}
      options={[note ? { value: '', label: t('knowledge_ui.workbench.folderFilter') } : root, ...folders.map(label)]} />
    {id && !folder ? <p role="alert">{t('knowledge_ui.workbench.filterUnavailable')}</p> : note ? <>
      <p className="text-sm">{t(confirm === 'share' ? 'knowledge_ui.workbench.shareWarning' : 'knowledge_ui.workbench.fileHelp')}</p>
      <Button disabled={!folder} onClick={() => void run(() => notesApi.fileOriginal(note.id, id, confirm === 'share', space))}>
        {t(confirm === 'share' ? 'knowledge_ui.workbench.shareConfirm' : 'knowledge_ui.workbench.fileOriginal')}
      </Button>
    </> : folder?.is_hidden ? <Button onClick={() => void run(() => notesCollectionsApi.update(id, { is_hidden: false }, undefined, options))}>
      {t('knowledge_ui.workbench.unhide')}
    </Button> : <>
      {(folder || !personal) && <div className="flex flex-wrap gap-2">
        {folder && <Button variant="outline" onClick={() => {
          select(personal && folder.system_role === 'normal' ? { kind: 'personal', folder: id } : { kind: 'source', space, folder: id })
          close()
        }}>{t('knowledge_ui.workbench.showNotes')}</Button>}
        {!personal && <Button onClick={() => void run(async () => {
          const signal = lifetime.current?.signal
          if (!signal || signal.aborted) return
          const receipt = await notesApi.createPrivate(space, { title: t('knowledge_ui.mine.untitled'), collection_id: id || null,
            ...richTextSnapshotFromDocument(emptyRichTextDocument()) }, crypto.randomUUID(), signal)
          if (!signal.aborted && receipt.space_id === space) open(receipt)
        })}>{t('knowledge_ui.workbench.newInSource')}</Button>}
      </div>}
      <Input value={name} maxLength={120} placeholder={t('knowledge_ui.workbench.folderName')}
        aria-label={t('knowledge_ui.workbench.folderName')} onChange={e => setName(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button disabled={!name.trim()} onClick={() => void run(() => notesCollectionsApi.create({ name: name.trim(), parent_id: id || null }, undefined, options))}>
          {t(id ? 'knowledge_ui.workbench.newSubfolder' : 'knowledge_ui.workbench.createFolder')}
        </Button>
        {folder && !isProtectedCollection(folder) && <Button variant="outline" disabled={!name.trim()}
          onClick={() => void run(() => notesCollectionsApi.update(id, { name: name.trim() }, undefined, options))}>{t('knowledge_ui.workbench.renameFolder')}</Button>}
      </div>
      {folder && !isProtectedCollection(folder) && <>
        <Select overlay className="w-full" value={parent} onChange={setParent} ariaLabel={t('knowledge_ui.workbench.moveFolder')} options={[root, ...parents.map(label)]} />
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={(parent || null) === folder.parent_id || Boolean(parent && !parents.some(row => row.id === parent))}
            onClick={() => void run(() => notesCollectionsApi.update(id, { parent_id: parent || null }, undefined, options))}>{t('knowledge_ui.workbench.moveFolder')}</Button>
          <Button variant="outline" disabled={index <= 0} onClick={() => sort(-1)}>{t('knowledge_ui.workbench.up')}</Button>
          <Button variant="outline" disabled={index < 0 || index >= siblings.length - 1} onClick={() => sort(1)}>{t('knowledge_ui.workbench.down')}</Button>
          <Button variant="outline" onClick={() => void run(() => notesCollectionsApi.update(id, { is_hidden: true }, undefined, options))}>{t('knowledge_ui.workbench.hideFolder')}</Button>
          <Button variant="destructive" onClick={() => confirm === 'delete'
            ? void run(() => notesCollectionsApi.delete(id, undefined, options)) : setConfirm('delete')}>
            {t(confirm === 'delete' ? 'knowledge_ui.workbench.confirmDelete' : 'knowledge_ui.workbench.deleteFolder')}
          </Button>
        </div>
      </>}
    </>}
  </fieldset>
}
