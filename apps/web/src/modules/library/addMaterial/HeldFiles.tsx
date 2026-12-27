import { useEffect, useState } from 'react'
import { artifactsApi, projectsApi } from '../../../api/client'
import { completedCommandData, queryOperation } from '../../../api/operations'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { useSpace } from '../../../contexts/SpaceContext'
import { useSpaceLabel } from '../../../core/useSpaceLabel'
import { useAppTranslation } from '../../../i18n'
import { formatBytes, formatDate } from '../../../i18n/format'
import type { AddPlace, Pick } from './batch'

const PAGE = 50
/** Pages looked through for one answer. Only some of what they hold is a PDF with the wanted name. */
const PAGES_AT_ONCE = 10
type Found = { key: string; title: string; added: string; pick: Pick }

/** PDFs that Rainver already holds and this person can read: their own, those of a Project, and what Agents produced. */
export function HeldFiles({ place, onAdd }: { place: AddPlace; onAdd: (picks: readonly Pick[]) => void }) {
  const { t } = useAppTranslation()
  const { userId, personalSpaceId } = useSpace()
  const spaceLabel = useSpaceLabel()
  const { spaceId, projectId } = place
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([])
  const [from, setFrom] = useState(projectId && personalSpaceId ? 'mine' : 'outputs')
  const [draft, setDraft] = useState(''), [query, setQuery] = useState('')
  const [found, setFound] = useState<readonly Found[]>([]), [next, setNext] = useState<string | null>(null), [after, setAfter] = useState<string | null>(null)
  const [state, setState] = useState<'loading' | 'failed' | 'ready'>('loading'), [attempt, setAttempt] = useState(0)
  /** Whether the last look found anything. */
  const [some, setSome] = useState(true)
  const [chosen, setChosen] = useState<ReadonlyMap<string, Pick>>(new Map())

  useEffect(() => {
    const stop = new AbortController()
    void projectsApi.list({ limit: 100 }, { spaceId, signal: stop.signal })
      .then(({ items }) => { if (!stop.signal.aborted) setProjects(items.filter(project => project.id !== projectId)) }, () => {})
    return () => stop.abort()
  }, [spaceId, projectId])

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(draft.trim()); setAfter(null) }, 300)
    return () => clearTimeout(timer)
  }, [draft])

  useEffect(() => {
    const stop = new AbortController(), source = from === 'mine' ? personalSpaceId! : spaceId, options = { spaceId: source, signal: stop.signal }
    const files = async (scope: 'mine' | { project_id: string }, after: string | null) => {
      const page = completedCommandData(await queryOperation('file.list', { scope, media: 'application/pdf', ...(query ? { q: query } : {}), ...(after ? { cursor: after } : {}) }, options))
      return {
        next: page.next_cursor,
        found: page.files.map((file): Found => ({
          key: file.file_id, title: file.uses[0]?.title ?? file.title, added: file.added_at,
          pick: { kind: 'existing', fileId: file.file_id, spaceId: source, name: file.uses[0]?.title ?? file.title, size: file.byte_size },
        })),
      }
    }
    const outputs = async (after: string | null) => {
      const offset = Number(after ?? 0), page = await artifactsApi.list({ documents_only: true, limit: PAGE, offset }, options)
      return {
        next: offset + PAGE < page.total ? String(offset + PAGE) : null,
        found: page.items.filter(item => item.has_file && item.artifact_type !== 'project_document' && (item.mime_type === 'application/pdf' || /\.pdf$/i.test(item.storage_path ?? '')))
          .filter(item => item.title.toLowerCase().includes(query.toLowerCase()))
          .map((item): Found => ({ key: item.id, title: item.title, added: item.created_at, pick: { kind: 'artifact', artifactId: item.id, name: item.title, size: null } })),
      }
    }
    /** Goes on until something is found, nothing is left or enough was looked at. */
    const search = async () => {
      let at = after
      for (let looked = 1; ; looked++) {
        const page = await (from === 'outputs' ? outputs(at) : files(from === 'mine' || from === 'mine_here' ? 'mine' : { project_id: from }, at))
        if (page.found.length || !page.next || looked === PAGES_AT_ONCE || stop.signal.aborted) return page
        at = page.next
      }
    }
    setState('loading')
    void search().then(page => {
      if (stop.signal.aborted) return
      setSome(!!page.found.length)
      setFound(before => after ? [...before, ...page.found.filter(each => !before.some(other => other.key === each.key))] : page.found)
      setNext(page.next)
      setState('ready')
    }, () => { if (!stop.signal.aborted) setState('failed') })
    return () => stop.abort()
  }, [from, query, after, attempt, spaceId, personalSpaceId, userId])

  const look = (value: string) => { setFrom(value); setAfter(null); setFound([]); setChosen(new Map()) }
  const toggle = ({ key, pick }: Found) => setChosen(before => { const now = new Map(before); if (!now.delete(key)) now.set(key, pick); return now })
  return <div className="space-y-3">
    <div className="grid gap-2 sm:grid-cols-2">
      <Select ariaLabel={t('add_material.held_from')} value={from} onChange={look} overlay options={[
        ...(projectId && personalSpaceId ? [{ value: 'mine', label: t('add_material.held_mine') }] : []),
        ...(projectId && personalSpaceId !== spaceId ? [{ value: 'mine_here', label: t('add_material.held_mine_space', { space: spaceLabel(spaceId) ?? '' }) }] : []),
        { value: 'outputs', label: t('add_material.held_outputs') },
        ...projects.map(project => ({ value: project.id, label: t('add_material.held_project', { project: project.name }) })),
      ]} />
      <Input className="max-md:h-[44px]" type="search" aria-label={t('add_material.held_search')} placeholder={t('add_material.held_search')} value={draft} maxLength={200} onChange={event => setDraft(event.target.value)} />
    </div>
    {from === 'mine' && personalSpaceId !== spaceId && <p className="text-xs text-muted-foreground">{t('add_material.held_copy')}</p>}
    {found.length > 0 && <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-lg border border-border">{found.map(each => <li key={each.key}>
      <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-accent">
        <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={chosen.has(each.key)} onChange={() => toggle(each)} />
        <span className="min-w-0 flex-1 break-words">{each.title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{each.pick.size !== null && <>{formatBytes(each.pick.size)} · </>}{formatDate(each.added)}</span>
      </label></li>)}</ul>}
    {state === 'loading' && <p role="status" className="text-sm text-muted-foreground">{t('add_material.held_loading')}</p>}
    {state === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">{t('add_material.held_failed')}<Button size="sm" variant="outline" onClick={() => setAttempt(count => count + 1)}>{t('add_material.retry')}</Button></div>}
    {state === 'ready' && !(next ? some : found.length) && <p role="status" className="text-sm text-muted-foreground">{t(next ? 'add_material.held_none_yet' : query ? 'add_material.held_no_match' : 'add_material.held_none')}</p>}
    <div className="flex flex-wrap justify-between gap-2">
      {state === 'ready' && next ? <Button size="sm" variant="ghost" onClick={() => setAfter(next)}>{t('add_material.held_more')}</Button> : <span />}
      <Button disabled={!chosen.size} onClick={() => { onAdd([...chosen.values()]); setChosen(new Map()) }}>{chosen.size ? t('add_material.held_add', { count: chosen.size }) : t('add_material.held_add_none')}</Button>
    </div>
  </div>
}
