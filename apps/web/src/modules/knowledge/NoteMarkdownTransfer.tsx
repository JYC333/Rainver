import { useNotesDevice } from './offline/NotesDeviceProvider'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { noteMarkdownApi, type NoteImportRun, type NoteMarkdownSelection } from '../../api/noteMarkdown'
import { notesCollectionsApi } from '../../api/knowledge'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { publishNoteChanged } from '../../core/noteEvents'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

export const transferKey = (key: string) => 'knowledge_ui.markdown.' + key
const mib = 1024 * 1024

export async function downloadNoteMarkdown(selection: NoteMarkdownSelection) {
  const { filename, blob, warnings } = await noteMarkdownApi.export(selection)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return warnings
}

export function useNoteMarkdownExport() {
  const [busy, setBusy] = useState(false)
  const device = useNotesDevice()
  const { t } = useAppTranslation()
  const download = async (selection: NoteMarkdownSelection) => {
    if (busy) return
    setBusy(true)
    try {
      if (await device?.runtime?.engine.hasPending() && !window.confirm(t(transferKey('pendingExport')))) return
      const warnings = await downloadNoteMarkdown(selection)
      if (warnings) toast.warning(t(transferKey('exportWarnings')), { description: warnings })
    }
    catch (error) { toast.error(t(transferKey('exportFailed')), { description: errMsg(error) }) }
    finally { setBusy(false) }
  }
  return { download, busy }
}

type Folder = { id: string; name: string; parent_id: string | null; project_id?: string | null; is_hidden?: boolean }

function importFolderOptions(folders: Folder[]) {
  const byId = new Map(folders.map(folder => [folder.id, folder]))
  return folders.flatMap(folder => {
    const labels: string[] = [], visited = new Set<string>()
    let row: Folder | undefined = folder
    while (row) {
      if (row.is_hidden || visited.has(row.id)) return []
      labels.unshift(row.name)
      visited.add(row.id)
      row = row.parent_id ? byId.get(row.parent_id) : undefined
    }
    return [{ value: folder.id, label: labels.join(' / ') }]
  })
}

export function NoteMarkdownImportDialog({ spaces, initialSpace, initialFolder, close, onImported }: {
  spaces: { id: string; name: string }[]
  initialSpace?: string
  initialFolder?: string
  close: () => void
  onImported: () => void
}) {
  const { t } = useAppTranslation()
  const tr = (key: string) => t(transferKey(key))
  const [space, setSpace] = useState(initialSpace ?? spaces[0]?.id ?? '')
  const [folder, setFolder] = useState(initialFolder ?? '')
  const [folders, setFolders] = useState<Folder[]>([])
  const [loadingFolders, setLoadingFolders] = useState(true)
  const picker = useRef<HTMLInputElement>(null)
  const [files, setFiles] = useState<File[]>([])
  const [run, setRun] = useState<NoteImportRun | null>(null)
  const [checking, setChecking] = useState(true)
  const [previousLost, setPreviousLost] = useState(false)
  const preview = run?.preview
  const result = run?.state === 'finished' ? run.results : undefined
  const running = run?.state === 'running' || run?.state === 'receiving'
  const lastFinished = useRef('')
  const imported = useRef(onImported)
  imported.current = onImported
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const options = importFolderOptions(folders)
  useEffect(() => {
    const controller = new AbortController()
    setLoadingFolders(true)
    notesCollectionsApi.list({ spaceId: space, signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setFolders(rows) },
        error => { if (!controller.signal.aborted) setError(errMsg(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoadingFolders(false) })
    return () => controller.abort()
  }, [space])
  useEffect(() => {
    if (!checking && !running) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const { run: current } = await noteMarkdownApi.status(controller.signal)
        if (controller.signal.aborted) return
        setRun(current)
        if (current?.state === 'ready') {
          setPreviousLost(false)
          setSpace(current.space_id)
          setFolder(current.folder_id ?? '')
        }
        if (current?.state === 'finished' && lastFinished.current !== current.upload_id) {
          lastFinished.current = current.upload_id
          if (current.results.some(row => row.status === 'imported')) {
            imported.current()
            publishNoteChanged({ noteId: null, projectId: null, reason: 'edit' })
          }
        }
        if (!current && running) setPreviousLost(true)
        if (current?.state === 'receiving' || current?.state === 'running') timer = setTimeout(() => void check(), 800)
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(errMsg(failure))
        if (running) timer = setTimeout(() => void check(), 2000)
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }
    void check()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [checking, running])
  function reset() { setRun(null); setChanged(false); setError(''); setPreviousLost(false) }
  async function inspect() {
    setBusy(true); setError('')
    try {
      if (files.length > 2000 || files.reduce((total, file) => total + file.size, 0) > 224 * mib) throw new Error(tr('limits'))
      setRun(await noteMarkdownApi.preview(space, folder || null, files))
    } catch (failure) { setError(errMsg(failure)) }
    finally { setBusy(false) }
  }
  async function confirm() {
    if (!run) return
    setBusy(true); setError('')
    try {
      setRun(await noteMarkdownApi.import(run.space_id, run.upload_id, changed))
    } catch (failure) { setError(errMsg(failure)) }
    finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent className="grid max-h-[88dvh] gap-3 overflow-y-auto">
      <DialogHeader className="mb-0"><DialogTitle>{tr('import')}</DialogTitle><DialogDescription>{tr('limits')}</DialogDescription></DialogHeader>
      <div className="grid gap-3">
        <label className="grid gap-1 text-sm">{tr('space')}<Select ariaLabel={tr('space')} value={space} disabled={busy || running || checking}
          options={spaces.map(item => ({ value: item.id, label: item.name }))} onChange={value => {
            reset(); setFolders([]); setLoadingFolders(true); setFolder(''); setSpace(value)
          }} /></label>
        <label className="grid gap-1 text-sm">{tr('folder')}<Select ariaLabel={tr('folder')} value={folder} disabled={busy || running || checking || loadingFolders}
          options={[{ value: '', label: tr('root') }, ...options]} onChange={value => { reset(); setFolder(value) }} /></label>
        <div className="grid gap-1 text-sm">
          <span>{tr('files')}</span>
          <Input ref={picker} type="file" multiple accept=".md,.markdown,.zip" className="hidden" aria-label={tr('files')}
            disabled={busy || running || checking} onChange={event => { reset(); setFiles(Array.from(event.target.files ?? [])) }} />
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy || running || checking} onClick={() => picker.current?.click()}>{tr('chooseFiles')}</Button>
            {files.length > 0 && <span className="min-w-0 break-all text-muted-foreground">
              {files.length === 1 ? files[0]!.name : t(transferKey('chosenFiles'), { count: files.length })}
            </span>}
          </div>
        </div>
      </div>
      {checking && <p className="text-sm text-muted-foreground" role="status">{tr('checking')}</p>}
      {running && <section className="space-y-2" aria-label={tr('progress')}>
        <p className="text-sm" role="status">{t(transferKey('progressCount'), { done: run.processed, total: run.total })}</p>
        <progress className="w-full accent-primary" aria-label={tr('progress')} max={Math.max(run.total, 1)} value={run.processed} />
        <p className="text-sm text-muted-foreground">{tr('leaveAndReturn')}</p>
      </section>}
      {preview && !result && <section className="space-y-2" aria-label={tr('preview')}>
        <p role="status" className="text-sm">{t(transferKey('previewCount'), {
          count: preview.new_notes, notes: preview.new_notes, attachments: preview.attachments, changed: preview.changed_notes,
        })}</p>
        {preview.shared_folders && <p className="text-sm text-muted-foreground">{tr('sharedFolders')}</p>}
        {preview.quota.required > preview.quota.available && <p role="alert" className="text-sm text-destructive">
          {t(transferKey('quotaWarning'), { needed: Math.ceil(preview.quota.required / mib), available: Math.floor(preview.quota.available / mib) })}
        </p>}
        <ul className="max-h-44 divide-y divide-border overflow-y-auto text-sm">
          {preview.notes.map(row => <li className="break-words py-1" key={row.path}>{row.path} · {tr(row.status)}{row.attachments ? ' · ' + row.attachments : ''}{row.warnings.length > 0 && <div className="text-muted-foreground">{row.warnings.join(' · ')}</div>}</li>)}
          {preview.skipped.map((row, index) => <li className="break-words py-1 text-muted-foreground" key={index + row.path}>{row.path} · {row.reason}</li>)}
        </ul>
        {preview.changed_notes > 0 && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={changed} disabled={busy || running || checking} onChange={event => setChanged(event.target.checked)} />{tr('importChanged')}
        </label>}
      </section>}
      {result && <section aria-label={tr('results')}>
        <p className="mb-1 text-sm" role="status">{t(transferKey('resultCount'), {
          imported: result.filter(row => row.status === 'imported').length, failed: result.filter(row => row.status === 'failed').length,
          skipped: result.filter(row => row.status === 'skipped').length,
        })}</p>
        <ul className="max-h-48 divide-y divide-border overflow-y-auto text-sm">{result.map((row, index) => <li className="break-words py-1" key={index + row.path}>
          {row.path} · {tr(row.status)}{row.reason && ' · ' + row.reason}{Boolean(row.warnings?.length) && <div className="text-muted-foreground">{row.warnings?.join(' · ')}</div>}
        </li>)}</ul>
      </section>}
      {(error || run?.error || previousLost) && <p role="alert" className="text-sm text-destructive">{error || run?.error || tr('previousLost')}</p>}
      <DialogFooter>
        <Button variant="ghost" onClick={close} disabled={busy}>{tr('close')}</Button>
        {!running && !checking && (preview
          ? <Button disabled={busy || preview.new_notes + (changed ? preview.changed_notes : 0) === 0} onClick={() => void confirm()}>
            {tr(busy ? 'working' : 'confirm')}</Button>
          : <Button disabled={busy || loadingFolders || !space || !files.length} onClick={() => void inspect()}>
            {tr(busy ? 'working' : 'preview')}</Button>)}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
