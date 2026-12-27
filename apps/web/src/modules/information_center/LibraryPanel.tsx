import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { LibrarySearchResults } from './LibrarySearchResults'
import { ReaderSearchResults } from './ReaderSearchResults'
import { safeHref } from './safeHref'
import { Link } from 'react-router-dom'
import { Archive, Download, ExternalLink, Loader2, Search } from 'lucide-react'
import type {
  InformationLibraryBackfillPreview, InformationLibraryEntryDetail, InformationLibraryEntrySummary, InformationLibraryList,
} from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { ApiRequestError, refusalCode, refusalMetadata } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'

type Status = 'retained' | 'blocked'
type Filters = { q: string; basis: string; status: Status }
const NO_FILTERS: Filters = { q: '', basis: '', status: 'retained' }

/** Every entry of the merged same-text results shown for these ids: a merged result is acted on whole. */
const wholeResults = (entries: InformationLibraryEntrySummary[], ids: Iterable<string>) => {
  const out = new Set<string>()
  for (const id of ids) {
    const entry = entries.find(e => e.id === id)
    out.add(id)
    for (const other of entry?.same_text_entry_ids ?? []) out.add(other)
  }
  return [...out]
}
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
/** The current whole scope a stale remove/block refusal names (only the owner's own entries), else null. */
const staleScope = (error: unknown): string[] | null => {
  if (refusalCode(error) !== 'information_library_scope_changed') return null
  const ids = refusalMetadata(error)?.scope_entry_ids
  return Array.isArray(ids) && ids.every(id => typeof id === 'string') && ids.length ? ids as string[] : null
}
type ExportSpace = { space_id: string; space_name: string | null; entries: number; exportable: boolean }
/** The per-Space choices an over-limit export refusal offers, else null. */
const exportChoices = (error: unknown): { limit: number; spaces: ExportSpace[] } | null => {
  const payload = error instanceof ApiRequestError ? error.payload : undefined
  if ((payload?.code ?? (error as { code?: string })?.code) !== 'information_library_export_too_large' || !Array.isArray(payload?.spaces)) return null
  return { limit: Number(payload.limit) || 0, spaces: payload.spaces as ExportSpace[] }
}
const errorText = (error: unknown, t: (key: string) => string) => {
  const code = refusalCode(error) ?? (error instanceof ApiRequestError ? error.code : undefined)
  return code?.startsWith('information_library_') ? t(`information_center.library.errors.${code.slice('information_library_'.length)}`) : t('information_center.errors.generic')
}

/**
 * The person's own Information Library (information-center module guide, "Information Library"): retained copies of
 * public originals, readable only by them, outliving the follow, Project and Source that collected them. Removing a
 * copy is confirmed and touches no one else's; "Never keep" also keeps it out later; nothing here notifies anyone.
 */
/** A Project's view of the same library: only copies that came through this Project, while the person still reads it. */
export type LibraryProjectScope = { spaceId: string; projectId: string }

export function LibraryPanel({ projectScope, spaceId = '', spaceOptions = [], onSpaceChange }: {
  projectScope?: LibraryProjectScope
  /** The Space the page is narrowed to (its address says which); '' lists every one. */
  spaceId?: string; spaceOptions?: Array<{ value: string; label: string }>; onSpaceChange?: (spaceId: string) => void
} = {}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [filters, setFilters] = useState<Filters>(NO_FILTERS)
  const [draft, setDraft] = useState('')
  const [list, setList] = useState<InformationLibraryList | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // `changed`: the server refused an older confirmation and this is the result's current whole scope.
  const [confirmRemove, setConfirmRemove] = useState<{ ids: string[]; results: number; changed?: boolean } | null>(null)
  const [confirmBlock, setConfirmBlock] = useState<{ entry: InformationLibraryEntrySummary; scope: string[]; changed?: boolean } | null>(null)
  const [exportOptions, setExportOptions] = useState<{ limit: number; spaces: ExportSpace[] } | null>(null)
  const [opened, setOpened] = useState<string | null>(null)
  const [backfill, setBackfill] = useState<InformationLibraryBackfillPreview | null | 'loading'>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async (more = false) => {
    const mine = ++seq.current
    if (!more) setState('loading')
    try {
      const page = await informationCenterApi.library({ ...filters, ...(projectScope ? { space_id: projectScope.spaceId, project_id: projectScope.projectId } : { space_id: spaceId }), basis: (filters.basis || undefined) as InformationLibraryEntrySummary['basis'] | undefined, cursor: more ? list?.next_cursor ?? undefined : undefined })
      if (mine !== seq.current) return
      setList(current => more && current ? { ...page, entries: [...current.entries, ...page.entries] } : page)
      setState('ready')
    } catch {
      if (mine !== seq.current) return
      // A failed "more" keeps what is already shown; only a failed first page shows the failure state.
      if (more) { setState('ready'); setNotice({ kind: 'error', text: t('information_center.library.more_failed') }); return }
      setList(null)
      setState('failed')
    }
  }, [filters, spaceId, list?.next_cursor, t, projectScope?.spaceId, projectScope?.projectId])

  // A search is the library's default merged search (kept copies plus live Project and personal material); a reason
  // filter or "Never keep" searches only what is kept.
  const merged = Boolean(filters.q) && filters.status === 'retained' && !filters.basis
  // The list reloads when its filters change, not when its cursor does.
  useEffect(() => { setSelected(new Set()); if (!merged) void load() }, [filters, spaceId])

  /** Runs a command, then reloads the list and closes a detail that no longer exists, whatever the outcome. */
  const run = async <T,>(action: () => Promise<T>, ok: (result: T) => string, touched: string[] = [], refused?: (error: unknown) => boolean) => {
    setBusy(true)
    setNotice(null)
    try {
      const result = await action()
      setNotice({ kind: 'ok', text: ok(result) })
      setSelected(new Set())
      if (opened && touched.includes(opened)) setOpened(null)
    } catch (error) {
      if (!refused?.(error)) setNotice({ kind: 'error', text: errorText(error, t) })
    } finally {
      setBusy(false)
      await load()
    }
  }

  const exportAll = async (spaceId?: string) => {
    try {
      const data = await informationCenterApi.libraryExport(spaceId) as { withheld_spaces?: { space_name: string | null }[] }
      setExportOptions(null)
      if (data.withheld_spaces?.length) setNotice({ kind: 'error', text: t('information_center.library.export_withheld', { spaces: data.withheld_spaces.map(s => s.space_name ?? '—').join(', ') }) })
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
      const link = Object.assign(document.createElement('a'), { href: url, download: `information-library-${new Date().toISOString().slice(0, 10)}.json` })
      link.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      // Over the limit: offer exactly the Spaces that fit one export instead of a dead end.
      const choices = exportChoices(error)
      if (choices) { setExportOptions(choices); return }
      setNotice({ kind: 'error', text: errorText(error, t) })
    }
  }

  /** Previews the window a run from `cursor` acts on; applying uses the same cursor, and a later window continues. */
  const openBackfill = async (cursor: string | null = null) => {
    setBackfill('loading')
    try {
      const preview = await informationCenterApi.libraryBackfillPreview(cursor)
      setBackfill(preview)
      // The walk reached its end (complete, nothing after it): there is nothing left to continue.
      if (preview.complete && !preview.next_cursor) setBackfillNext(null)
    } catch (error) {
      setBackfill(null)
      // A continuation the server no longer accepts is dropped instead of being offered again.
      if (backfillCursorInvalid(error)) setBackfillNext(null)
      setNotice({ kind: 'error', text: errorText(error, t) })
    }
  }
  const [backfillNext, setBackfillNext] = useState<string | null>(null)

  const removeIds = (ids: string[], results: number) => run(() => informationCenterApi.libraryRemove(ids), result => t('information_center.library.removed_done', { count: result.removed }), ids,
    error => { const scope = staleScope(error); if (scope) setConfirmRemove({ ids: [...new Set([...ids, ...scope])], results, changed: true }); return scope !== null })
  const blockScope = (entry: InformationLibraryEntrySummary, scope: string[]) => run(() => informationCenterApi.libraryBlock(entry.id, scope), () => t('information_center.library.blocked_done'), scope,
    error => { const current = staleScope(error); if (current) setConfirmBlock({ entry, scope: current, changed: true }); return current !== null })

  const submit = (event: FormEvent) => { event.preventDefault(); setFilters(current => ({ ...current, q: draft.trim() })) }
  const blocked = filters.status === 'blocked'

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t(projectScope ? 'information_center.library.project_intro' : 'information_center.library.intro')}</p>
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2" role="search">
        <Input className="min-w-0 flex-1 basis-56" value={draft} onChange={event => setDraft(event.target.value)} placeholder={t('information_center.library.search_placeholder')} aria-label={t('information_center.library.search')} />
        <Button type="submit" variant="outline" size="sm"><Search className="h-4 w-4" aria-hidden />{t('information_center.library.search')}</Button>
      </form>
      <div className={projectScope ? 'grid gap-2 sm:grid-cols-2' : 'grid gap-2 sm:grid-cols-3'}>
        {!projectScope && onSpaceChange && <Select ariaLabel={t('information_center.filters.space')} options={spaceOptions} value={spaceId} onChange={value => onSpaceChange?.(value)} size="sm" />}
        <Select ariaLabel={t('information_center.library.basis_label')} value={filters.basis} onChange={value => setFilters(c => ({ ...c, basis: value }))} size="sm"
          options={[{ value: '', label: t('information_center.library.basis_any') }, ...(['follow', 'favorite', 'kept'] as const).map(value => ({ value, label: t(`information_center.library.basis.${value}`) }))]} />
        <Select ariaLabel={t('information_center.library.status_label')} value={filters.status} onChange={value => setFilters(c => ({ ...c, status: value as Status }))} size="sm"
          options={[{ value: 'retained', label: t('information_center.library.status.retained') }, { value: 'blocked', label: t('information_center.library.status.blocked') }]} />
      </div>
      {list && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted p-3 text-sm">
          <span>{t('information_center.library.usage', { entries: list.usage.entries, versions: list.usage.versions, text: size(list.usage.text_bytes), stored: size(list.usage.stored_bytes) })}</span>
          <span className="flex flex-wrap gap-2">
            {selected.size > 0 && <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemove({ ids: wholeResults(list.entries, selected), results: selected.size })}>{t('information_center.library.remove_selected', { count: selected.size })}</Button>}
            {/* Backfill and export act on the whole personal library, so they stay on the Information Center page. */}
            {!projectScope && <Button variant="ghost" size="sm" onClick={() => void openBackfill()}><Archive className="h-4 w-4" aria-hidden />{t('information_center.library.backfill')}</Button>}
            {!projectScope && backfillNext && <Button variant="outline" size="sm" onClick={() => void openBackfill(backfillNext)}>{t('information_center.library.backfill_continue')}</Button>}
            {!projectScope && <Button variant="ghost" size="sm" onClick={() => void exportAll()}><Download className="h-4 w-4" aria-hidden />{t('information_center.library.export')}</Button>}
            {projectScope && <Button asChild variant="ghost" size="sm"><Link to="/information?tab=library">{t('information_center.library.open_all')}</Link></Button>}
          </span>
        </div>
      )}
      {exportOptions && (
        <div role="alert" className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
          <p>{t('information_center.library.export_too_large_choose', { limit: exportOptions.limit })}</p>
          <ul className="flex flex-wrap gap-2">
            {exportOptions.spaces.map(space => (
              <li key={space.space_id}>
                {space.exportable
                  ? <Button variant="outline" size="sm" onClick={() => void exportAll(space.space_id)}><Download className="h-4 w-4" aria-hidden />{t('information_center.library.export_space', { space: spaceLabel(space.space_id) ?? space.space_name ?? '—', count: space.entries })}</Button>
                  : <span className="text-muted-foreground">{t('information_center.library.export_space_too_large', { space: spaceLabel(space.space_id) ?? space.space_name ?? '—', count: space.entries })}</span>}
              </li>
            ))}
          </ul>
          <Button variant="ghost" size="sm" onClick={() => setExportOptions(null)}>{t('information_center.library.close')}</Button>
        </div>
      )}
      {notice && <p role={notice.kind === 'error' ? 'alert' : 'status'} className={notice.kind === 'error' ? 'text-sm text-destructive' : 'text-sm text-success'}>{notice.text}</p>}
      {merged && <LibrarySearchResults q={filters.q} spaceId={spaceId || undefined} scope={projectScope} onOpenEntry={setOpened} />}
      {merged && <ReaderSearchResults q={filters.q} spaceId={projectScope?.spaceId ?? (spaceId || undefined)} projectId={projectScope?.projectId ?? null} texts={false} />}
      {!merged && state === 'failed' && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
          <span>{t('information_center.failed')}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>{t('information_center.retry')}</Button>
        </div>
      )}
      {!merged && state === 'loading' && !list && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>}
      {!merged && list && (
        <div className="space-y-3" aria-busy={state === 'loading'}>
          {!list.entries.length && <p className="text-sm text-muted-foreground">{t(blocked ? 'information_center.library.empty_blocked' : filters.q ? 'information_center.library.empty_search' : 'information_center.library.empty')}</p>}
          {list.entries.length > 0 && (
            <ul className="divide-y divide-border rounded-xl border border-border bg-card">
              {list.entries.map(entry => (
                <EntryRow key={entry.id} entry={entry} blocked={blocked} busy={busy} inProject={Boolean(projectScope)}
                  selected={selected.has(entry.id)}
                  onSelect={checked => setSelected(current => { const next = new Set(current); if (checked) next.add(entry.id); else next.delete(entry.id); return next })}
                  onOpen={() => setOpened(entry.id)}
                  onRemove={() => setConfirmRemove({ ids: wholeResults(list.entries, [entry.id]), results: 1 })}
                  onBlock={() => setConfirmBlock({ entry, scope: [entry.id, ...entry.same_text_entry_ids] })}
                  onUnblock={() => void run(() => informationCenterApi.libraryUnblock(entry.id), () => t('information_center.library.unblocked_done'), [entry.id])} />
              ))}
            </ul>
          )}
          {list.next_cursor && <div className="flex justify-center"><Button variant="outline" size="sm" onClick={() => void load(true)}>{t('information_center.more')}</Button></div>}
        </div>
      )}
      <ConfirmDialog open={confirmRemove !== null} onOpenChange={open => { if (!open) setConfirmRemove(null) }}
        title={t('information_center.library.remove_title', { count: confirmRemove?.results ?? 0 })}
        description={[
          confirmRemove?.changed ? t('information_center.library.scope_reconfirm', { count: confirmRemove.ids.length }) : '',
          t('information_center.library.remove_body'),
          confirmRemove && !confirmRemove.changed && confirmRemove.ids.length > confirmRemove.results ? t('information_center.library.remove_scope', { count: confirmRemove.ids.length }) : '',
        ].filter(Boolean).join(' ')}
        confirmLabel={t('information_center.library.remove_confirm')}
        onConfirm={() => { if (confirmRemove) void removeIds(confirmRemove.ids, confirmRemove.results) }} />
      <ConfirmDialog open={confirmBlock !== null} onOpenChange={open => { if (!open) setConfirmBlock(null) }}
        title={t('information_center.library.block_title')}
        description={`${confirmBlock?.changed ? `${t('information_center.library.scope_reconfirm', { count: confirmBlock.scope.length })} ` : ''}${t('information_center.library.block_body', { count: confirmBlock?.scope.length ?? 1 })}`}
        confirmLabel={t('information_center.library.block_confirm')}
        onConfirm={() => { if (confirmBlock) void blockScope(confirmBlock.entry, confirmBlock.scope) }} />
      {backfill !== null && (
        <BackfillDialog preview={backfill} onClose={() => setBackfill(null)}
          onFurther={cursor => void openBackfill(cursor)}
          onApply={cursor => {
            setBackfill(null)
            void run(() => informationCenterApi.libraryBackfill(cursor), result => {
              // A complete run ends the walk: no "Continue" is left over from this or an earlier partial run.
              setBackfillNext(result.complete ? null : result.next_cursor)
              return `${t('information_center.library.backfill_done', { entries: result.new_entries, versions: result.new_versions })}${result.complete ? '' : ` ${t('information_center.library.backfill_more')}`}`
            }, [], error => { if (backfillCursorInvalid(error)) setBackfillNext(null); return false })
          }} />
      )}
      {opened && <EntryDialog entryId={opened} projectScope={projectScope} onClose={() => setOpened(null)} />}
    </div>
  )
}

function EntryRow({ entry, blocked, busy, inProject, selected, onSelect, onOpen, onRemove, onBlock, onUnblock }: {
  entry: InformationLibraryEntrySummary; blocked: boolean; busy: boolean; inProject: boolean; selected: boolean
  onSelect: (checked: boolean) => void; onOpen: () => void; onRemove: () => void; onBlock: () => void; onUnblock: () => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const projects = [...new Set(entry.origins.map(o => o.project_name).filter(Boolean))]
  const sources = [...new Set(entry.origins.map(o => o.source_name).filter(Boolean))]
  // A result that also reaches outside this Project is removed or blocked whole, so only My library offers that.
  const outside = inProject && entry.scope_partial
  return (
    <li className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 gap-3">
        {!blocked && !outside && <input type="checkbox" className="mt-1.5 h-4 w-4 shrink-0" checked={selected} onChange={event => onSelect(event.target.checked)} aria-label={t('information_center.library.select', { title: entry.title })} />}
        <div className="min-w-0 space-y-1">
          <p className="text-base font-medium break-words">{entry.title || entry.url || '—'}</p>
          {entry.excerpt && <p className="line-clamp-2 text-sm text-muted-foreground">{entry.excerpt}</p>}
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{t('information_center.library.retained_at', { time: formatDateTime(entry.first_retained_at) })}</span>
            {entry.published_at && <span>{t('information_center.item.published', { time: formatDateTime(entry.published_at) })}</span>}
            {!blocked && <span>{t('information_center.library.versions', { count: entry.version_count })}</span>}
            {sources.length > 0 && <span>{t('information_center.item.source', { source: sources.join(', ') })}</span>}
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline">{entry.space_kind === 'personal' ? t('information_center.library.personal_space') : spaceLabel(entry.space_id) ?? entry.space_name ?? '—'}</Badge>
            {projects.map(name => <Badge key={name} variant="outline">{t('information_center.follows.project', { project: name })}</Badge>)}
            <Badge variant="muted">{t(`information_center.library.basis.${entry.basis}`)}</Badge>
            {!blocked && entry.read_status !== 'unread' && <Badge variant="muted">{t('information_center.library.read')}</Badge>}
            {entry.same_text_entry_ids.length > 0 && <Badge variant="muted">{t('information_center.library.same_text', { count: entry.same_text_entry_ids.length + 1 })}</Badge>}
            {entry.recollected_at && <Badge variant="muted">{t('information_center.library.recollected')}</Badge>}
          </div>
          {outside && <p className="text-xs text-muted-foreground">{t('information_center.library.outside_project')}</p>}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {!blocked && <Button variant="outline" size="sm" onClick={onOpen}>{t('information_center.item.read')}</Button>}
        {safeHref(entry.url) && (
          <Button asChild variant="ghost" size="sm">
            <a href={safeHref(entry.url)!} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" aria-hidden />{t('information_center.item.original')}</a>
          </Button>
        )}
        {!blocked && !outside && <Button variant="ghost" size="sm" disabled={busy} onClick={onRemove}>{t('information_center.library.remove')}</Button>}
        {!blocked && !outside && <Button variant="ghost" size="sm" disabled={busy} onClick={onBlock}>{t('information_center.library.block')}</Button>}
        {outside && <Button asChild variant="ghost" size="sm"><Link to="/information?tab=library">{t('information_center.library.manage_in_library')}</Link></Button>}
        {blocked && <Button variant="outline" size="sm" disabled={busy} onClick={onUnblock}>{t('information_center.library.unblock')}</Button>}
      </div>
    </li>
  )
}

function backfillCursorInvalid(error: unknown) {
  return refusalCode(error) === 'information_library_cursor_invalid'
}

function BackfillDialog({ preview, onClose, onApply, onFurther }: {
  preview: InformationLibraryBackfillPreview | 'loading'; onClose: () => void
  onApply: (cursor: string | null) => void; onFurther: (cursor: string) => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const rows = preview === 'loading' ? [] : preview.spaces.filter(s => s.new_entries || s.new_versions || s.skipped_removed_or_blocked || s.skipped_unproven)
  const unproven = rows.reduce((sum, s) => sum + s.skipped_unproven, 0)
  const adds = rows.some(s => s.new_entries || s.new_versions)
  // A window with nothing to add but more after it moves on (a later window may hold material); never a dead end.
  const further = preview !== 'loading' && !adds && preview.next_cursor ? preview.next_cursor : null
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('information_center.library.backfill_title')}</DialogTitle>
          <DialogDescription>{t('information_center.library.backfill_body')}</DialogDescription>
        </DialogHeader>
        {preview === 'loading' ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p> : (
          <ul className="space-y-1 text-sm">
            {!adds && <li className="text-muted-foreground">{t(further ? 'information_center.library.backfill_nothing_here' : 'information_center.library.backfill_nothing')}</li>}
            {preview.complete === false && adds && <li className="text-muted-foreground">{t('information_center.library.backfill_window')}</li>}
            {rows.map(s => (
              <li key={s.space_id}>
                {t('information_center.library.backfill_row', { space: spaceLabel(s.space_id) ?? s.space_name ?? '—', entries: s.new_entries, versions: s.new_versions, skipped: s.skipped_removed_or_blocked })}
                {s.skipped_unproven > 0 && <span className="text-muted-foreground"> {t('information_center.library.backfill_unproven_row', { count: s.skipped_unproven })}</span>}
              </li>
            ))}
            {/* Why some earlier material cannot be added, and what the person can do; nothing is fetched again for it. */}
            {unproven > 0 && <li role="note" className="mt-2 rounded-md bg-muted p-2 text-xs text-muted-foreground">{t('information_center.library.backfill_unproven', { count: unproven })}</li>}
          </ul>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>{t('core_ui.dialog.cancel')}</Button>
          {further
            ? <Button variant="outline" onClick={() => onFurther(further)}>{t('information_center.library.backfill_further')}</Button>
            : <Button disabled={preview === 'loading' || !adds} onClick={() => preview !== 'loading' && onApply(preview.cursor)}>{t('information_center.library.backfill_apply')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EntryDialog({ entryId, projectScope, onClose }: { entryId: string; projectScope?: LibraryProjectScope; onClose: () => void }) {
  const { t } = useAppTranslation()
  const [detail, setDetail] = useState<InformationLibraryEntryDetail | null>(null)
  const [failed, setFailed] = useState<string | false>(false)
  const [version, setVersion] = useState<string | undefined>()
  const [compare, setCompare] = useState<string | undefined>()
  useEffect(() => {
    let live = true
    setFailed(false)
    // In a Project view the server reads it only through that Project (its origins and way back alone).
    const scope = projectScope ? { space_id: projectScope.spaceId, project_id: projectScope.projectId } : {}
    informationCenterApi.libraryEntry(entryId, { version, compare, ...scope }).then(next => { if (live) setDetail(next) }, error => { if (live) { setDetail(null); setFailed(errorText(error, t)) } })
    return () => { live = false }
  }, [entryId, version, compare, t, projectScope?.spaceId, projectScope?.projectId])
  const versions = detail?.versions ?? []
  const label = (v: { captured_at: string; current: boolean }) => `${formatDateTime(v.captured_at)}${v.current ? ` · ${t('information_center.library.current')}` : ''}`
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="break-words">{detail?.entry.title ?? t('information_center.loading')}</DialogTitle>
          <DialogDescription>{t('information_center.library.reader_body')}</DialogDescription>
        </DialogHeader>
        {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
        {detail && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {detail.entry.origins.map(o => (
                <span key={`${o.source_item_id}:${o.basis}:${o.goal_id ?? ''}`}>
                  {t('information_center.library.origin', { source: o.source_name ?? '—', time: formatDateTime(o.first_collected_at) })}{o.project_name ? ` · ${o.project_name}` : ''}
                </span>
              ))}
            </div>
            {versions.length > 1 && (
              <div className="grid gap-2 sm:grid-cols-2">
                <Select ariaLabel={t('information_center.library.version')} size="sm" value={detail.version_id} onChange={value => { setVersion(value); setCompare(undefined) }} options={versions.map(v => ({ value: v.id, label: label(v) }))} />
                <Select ariaLabel={t('information_center.library.compare')} size="sm" value={compare ?? ''} onChange={value => setCompare(value || undefined)}
                  options={[{ value: '', label: t('information_center.library.compare_none') }, ...versions.filter(v => v.id !== detail.version_id).map(v => ({ value: v.id, label: t('information_center.library.compare_with', { version: label(v) }) }))]} />
              </div>
            )}
            <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-border bg-background p-4 text-base leading-relaxed">
              {detail.compare ? (
                detail.compare.lines ? detail.compare.lines.map((line, index) => (
                  <p key={index} className={line.kind === 'added' ? 'whitespace-pre-wrap bg-success/10 text-success' : line.kind === 'removed' ? 'whitespace-pre-wrap bg-destructive/10 text-destructive line-through' : 'whitespace-pre-wrap'}>
                    <span className="sr-only">{line.kind === 'same' ? '' : t(`information_center.library.diff_${line.kind}`)}</span>{line.text || ' '}
                  </p>
                )) : <p className="text-sm text-muted-foreground">{t('information_center.library.compare_too_large')}</p>
              ) : <p className="whitespace-pre-wrap break-words">{detail.text}</p>}
            </div>
          </div>
        )}
        <DialogFooter>
          {detail?.live_reader_path && <Button asChild variant="outline"><Link to={detail.live_reader_path}>{t('information_center.library.open_reader')}</Link></Button>}
          {safeHref(detail?.entry.url) && <Button asChild variant="ghost"><a href={safeHref(detail?.entry.url)!} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" aria-hidden />{t('information_center.item.original')}</a></Button>}
          <Button variant="ghost" onClick={onClose}>{t('information_center.library.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
