import { useCallback, useEffect, useRef, useState } from 'react'
import type { SearchableText } from '@rainver/protocol'
import { TextSearch } from 'lucide-react'
import { readingNotesApi } from '../../api/readingNotes'
import { sourcesApi } from '../../api/sources'
import { Button } from '../../components/ui/button'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

const POLL_MS = 2_500, AT_ONCE = 4
type Row = SearchableText & { space_id: string }
const underWay = (row: Row) => row.state === 'queued' || row.state === 'running'
/** Whether asking (again) can help: a scan stays without text. */
const extractable = (row: Row) => row.state === 'none' || row.state === 'failed'

/** The PDFs that the search does not know by their text yet: one, several or all of them can be extracted, and the list tells how far each is. */
export function SearchableTexts({ spaceIds, projectId }: { spaceIds: readonly string[]; projectId: string | null }) {
  const { t } = useAppTranslation(), [open, setOpen] = useState(false)
  if (!open) return <div className="reading-touch"><Button variant="outline" size="sm" onClick={() => setOpen(true)}><TextSearch aria-hidden className="size-4" />{t('information_center.library.texts.open')}</Button></div>
  return <section aria-labelledby="searchable-texts" className="reading-touch space-y-3 rounded-xl border border-border bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id="searchable-texts" className="text-sm font-medium">{t('information_center.library.texts.title')}</h3>
      <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>{t('information_center.library.texts.close')}</Button>
    </div>
    <p className="text-xs text-muted-foreground">{t('information_center.library.texts.hint')}</p>
    {spaceIds.map(id => <SpaceTexts key={`${id} ${projectId}`} spaceId={id} projectId={projectId} named={spaceIds.length > 1} />)}
  </section>
}

function SpaceTexts({ spaceId, projectId, named }: { spaceId: string; projectId: string | null; named: boolean }) {
  const { t } = useAppTranslation(), label = useSpaceLabel()
  const [rows, setRows] = useState<Row[]>([]), [next, setNext] = useState<string | null>(null), [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set()), [busy, setBusy] = useState(false), [refused, setRefused] = useState('')
  /** Asked for here: they stay in the list when they are done. */
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())
  const live = useRef<AbortSignal>(undefined)
  const merge = useCallback((found: readonly SearchableText[], add: boolean) => setRows(old => {
    const fresh = new Map(found.map(each => [each.source_item_id, { ...each, space_id: spaceId }]))
    const known = old.map(row => fresh.get(row.source_item_id) ?? row)
    return add ? [...known, ...[...fresh.values()].filter(row => !old.some(each => each.source_item_id === row.source_item_id))] : known
  }), [spaceId])
  const load = useCallback(async (cursor: string | null) => {
    const signal = live.current
    setStatus('loading')
    try {
      const page = await readingNotesApi.searchableTexts({ cursor, projectId }, { spaceId, signal })
      if (signal?.aborted) return
      merge(page.items, true); setNext(page.next_cursor); setStatus('ready')
    } catch { if (!signal?.aborted) setStatus('failed') }
  }, [merge, projectId, spaceId])
  useEffect(() => {
    const request = new AbortController()
    live.current = request.signal
    void load(null)
    return () => request.abort()
  }, [load])

  const waiting = rows.filter(underWay).map(row => row.source_item_id).slice(0, 50).join(',')
  useEffect(() => {
    if (!waiting) return
    const signal = live.current
    // One look at a time; a failed one is simply asked again.
    let timer: ReturnType<typeof setTimeout>
    const look = async () => {
      try { const page = await readingNotesApi.searchableTexts({ ids: waiting.split(',') }, { spaceId, signal }); if (!signal?.aborted) merge(page.items, false) } catch { /* Asked again below. */ }
      if (!signal?.aborted) timer = setTimeout(() => void look(), POLL_MS)
    }
    timer = setTimeout(() => void look(), POLL_MS)
    return () => clearTimeout(timer)
  }, [merge, spaceId, waiting])

  const extract = async (ids: readonly string[]) => {
    const signal = live.current, queue = [...ids]
    let problem = ''
    setBusy(true); setRefused(''); setAsked(old => new Set([...old, ...ids]))
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        const item = id
        try {
          await sourcesApi.itemAction(item, 'extract_text', { spaceId })
          if (!signal?.aborted) setRows(old => old.map(row => row.source_item_id === item ? { ...row, state: 'queued' } : row))
        } catch (error) { problem ||= errMsg(error) }
      }
    }))
    if (signal?.aborted) return
    setSelected(new Set()); setBusy(false)
    if (problem) setRefused(t('information_center.library.texts.refused', { message: problem }))
  }

  const shown = rows.filter(row => row.state !== 'ready' || asked.has(row.source_item_id)), able = shown.filter(extractable)
  const chosen = able.filter(row => selected.has(row.source_item_id)).map(row => row.source_item_id)
  const toggle = (id: string, on: boolean) => setSelected(old => { const now = new Set(old); if (on) now.add(id); else now.delete(id); return now })
  return <div className="space-y-2">
    {named && <h4 className="text-xs font-medium text-muted-foreground">{label(spaceId)}</h4>}
    {status === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">{t('information_center.library.texts.failed_list')}
      <Button size="sm" variant="ghost" onClick={() => void load(rows.length ? next : null)}>{t('information_center.library.found.retry')}</Button></div>}
    {status === 'ready' && !shown.length && !next && <p className="text-sm text-muted-foreground">{t(rows.length ? 'information_center.library.texts.none' : 'information_center.library.texts.empty')}</p>}
    {able.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={chosen.length === able.length} disabled={busy} onChange={event => setSelected(new Set(event.target.checked ? able.map(row => row.source_item_id) : []))} />{t('information_center.library.texts.all')}
      </label>
      <Button size="sm" disabled={busy || !chosen.length} onClick={() => void extract(chosen)}>{t('information_center.library.texts.selected', { count: chosen.length })}</Button>
    </div>}
    {refused && <p role="alert" className="text-sm text-destructive">{refused}</p>}
    <ul className="divide-y divide-border">
      {shown.map(row => <li key={row.source_item_id} className="flex min-w-0 items-center gap-3 py-2 text-sm">
        {extractable(row) && <label className="flex shrink-0 items-center"><input type="checkbox" className="size-4 shrink-0 accent-primary" aria-label={row.title} checked={selected.has(row.source_item_id)} disabled={busy} onChange={event => toggle(row.source_item_id, event.target.checked)} /></label>}
        <span className="min-w-0 flex-1 break-words">{row.title}{/* How far it is by now is told, not the whole list as it arrives. */}<span aria-live="polite" className="block text-xs text-muted-foreground">{t(`information_center.library.texts.state.${row.state}`)}</span></span>
        {extractable(row) && <Button size="sm" variant="ghost" className="shrink-0" disabled={busy} onClick={() => void extract([row.source_item_id])}>{t('information_center.library.texts.extract')}</Button>}
      </li>)}
    </ul>
    {next && <div className="flex justify-center"><Button size="sm" variant="outline" disabled={status === 'loading'} onClick={() => void load(next)}>{t('information_center.library.texts.more')}</Button></div>}
  </div>
}
