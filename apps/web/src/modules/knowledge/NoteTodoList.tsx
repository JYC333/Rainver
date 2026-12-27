import type { MyNotesPlace } from '@rainver/protocol'
import { formatDate } from "../../i18n/format"
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { type NoteTodoRow, noteMetadataApi } from '../../api/noteMetadata'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { publishNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { NotesMore } from './NotesMore'
import { useNotePages } from './useNotePages'
import { useAppTranslation } from '../../i18n'
import { useLocalDay } from '../../lib/useLocalDay'
import { errMsg } from '../../lib/utils'
import { noteMetadataKey as key } from './NotePropertyValue'

const rowKey = (row: NoteTodoRow) => row.space_id + '/' + row.id + '/' + row.block_id

export function NoteTodoList({ spaceId, notePath, within }: {
  spaceId: string | undefined; within?: MyNotesPlace; notePath: (row: NoteTodoRow, block: string) => string
}) {
  const { t } = useAppTranslation()
  const tr = (value: string) => t(key(value))
  const today = useLocalDay()
  const [status, setStatus] = useState('open')
  const [due, setDue] = useState('all')
  const [search, setSearch] = useState('')
  const [noteFilter, setNoteFilter] = useState('')
  const [choices, setChoices] = useState<{ id: string; title: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [choiceOffset, setChoiceOffset] = useState<number | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setChoices([]); setChoiceOffset(null)
    if (!search.trim()) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void noteMetadataApi.view(spaceId, { mode: 'list', sort: 'title', q: search, ...within, ...(within && { subfolders: 'true' as const }) }, 0, controller.signal).then(page => {
        if (!controller.signal.aborted) { setChoices(page.items); setChoiceOffset(page.next_offset) }
      }, () => {})
    }, 160)
    return () => { clearTimeout(timer); controller.abort() }
  }, [search, spaceId, within])
  const read = useCallback((offset: number, signal: AbortSignal, limit?: number) =>
    noteMetadataApi.todos(spaceId, { today, status, due, note_id: noteFilter || undefined, within }, offset, signal, limit),
  [spaceId, today, status, due, noteFilter, within])
  const { rows, loading, offset, more, moreLoading, error: loadError } = useNotePages(read, rowKey)
  return <>
    <div className="mb-3 flex flex-wrap gap-2">
      <div className="grid gap-1 text-sm">{tr('status')}<Select size="sm" ariaLabel={tr('status')} value={status} onChange={setStatus} options={['all','open','done'].map(value => ({ value, label: tr(value) }))} /></div>
      <div className="grid gap-1 text-sm">{tr('due')}<Select size="sm" ariaLabel={tr('due')} value={due} onChange={setDue} options={['all','today','late','future','none'].map(value => ({ value, label: tr(value) }))} /></div>
      <label className="grid gap-1 text-sm">{tr('noteFilter')}<Input className="w-44" value={search} maxLength={200}
        onChange={event => setSearch(event.target.value)} /></label>
      {choiceOffset !== null && <Button size="sm" variant="ghost" onClick={() => {
        void noteMetadataApi.view(spaceId, { mode: 'list', sort: 'title', q: search, ...within, ...(within && { subfolders: 'true' as const }) }, choiceOffset).then(page => {
          setChoices(items => [...new Map([...items, ...page.items].map(item => [item.id, item])).values()])
          setChoiceOffset(page.next_offset)
        }, failure => setError(errMsg(failure)))
      }}>{tr('loadMore')}</Button>}
      {(choices.length > 0 || noteFilter) && <div className="grid gap-1 text-sm">{tr('noteTitle')}<Select size="sm" ariaLabel={tr('noteTitle')} value={noteFilter} onChange={setNoteFilter}
        options={[{ value: '', label: tr('all') }, ...choices.map(row => ({ value: row.id, label: row.title }))]} /></div>}
    </div>
    {(error || loadError) && <p role="alert" className="text-sm text-destructive">{error || loadError}</p>}
    {loading && <p role="status" className="text-sm text-muted-foreground">{tr('loading')}</p>}
    {!rows.length && !loading && <p className="py-3 text-sm text-muted-foreground">{tr('emptyTodos')}</p>}
    <ul className="divide-y divide-border">
      {rows.map(row => <li key={rowKey(row)} className="flex min-h-11 items-start gap-3 py-2">
        <label className="grid min-h-8 min-w-8 place-items-center">
          <input type="checkbox" checked={row.checked === true} disabled={!row.can_edit || busy} aria-label={row.label} onChange={event => {
            setBusy(true); setError('')
            void noteMetadataApi.change(row.space_id, row.id, { action: 'todo', block_id: row.block_id, checked: event.target.checked, expected_checked: row.checked === true })
              .then(() => publishNoteChanged({ noteId: row.id, projectId: null, reason: 'edit' }), failure => setError(errMsg(failure)))
              .finally(() => setBusy(false))
          }} />
        </label>
        <div className="min-w-0 flex-1">
          <Link className="break-words font-medium hover:underline" to={notePath(row, row.block_id)}>{row.label || row.title}</Link>
          <p className="text-sm text-muted-foreground">{row.title}{!spaceId && ' · ' + row.space_name}{row.due_on && ' · ' + formatDate(row.due_on, { timeZone: 'UTC' })}</p>
          {row.converted && (row.task_id
            ? <Link className="text-sm text-primary underline" to={spacePath(row.task_space_id, '/tasks/' + encodeURIComponent(row.task_id))}>{tr('task')} · {tr(row.checked ? 'done' : 'open')}</Link>
            : <span className="text-sm text-muted-foreground">{tr('taskUnavailable')}</span>)}
        </div>
      </li>)}
    </ul>
    {offset !== null && !loadError && <NotesMore more={more} busy={busy || moreLoading} shown={rows.length} />}
  </>
}
