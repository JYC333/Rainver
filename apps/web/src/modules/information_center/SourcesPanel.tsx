import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Loader2, RefreshCw } from 'lucide-react'
import type { InformationSource, InformationSourceFollow, InformationSourceList, SourceGoalSourcePreference } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { refusalCode } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { formatDateTime } from '../../i18n/format'
import { spaceHref } from '../../core/spacePath'
import { readingGoalPath } from '../sources/sourceGoalNavigation'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Select } from '../../components/ui/select'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'

type Scope = '' | 'personal' | 'project'
type StateFilter = '' | 'used' | 'unused' | 'paused' | 'attention'
const STATE_VARIANT: Record<InformationSource['state'], 'success' | 'info' | 'muted' | 'warning' | 'destructive' | 'secondary'> = {
  collecting: 'info', healthy: 'success', unused: 'muted', paused: 'warning', failing: 'destructive', attention: 'warning', archived: 'secondary',
}

/**
 * "All Sources" (`/information?tab=sources`): every Source the person reads, used or not, with its numbers, running
 * state, whose it is, the follows that use or chose it, why it needs attention and where to fix it. A follow's manager
 * pins, excludes or clears a Source for that follow only, and can undo the latest change; nothing here deletes a Source,
 * connects an account or widens access — those stay on Source settings and their own confirmations.
 */
export function SourcesPanel({ projectScope, spaceId = '' }: { projectScope?: { spaceId: string; projectId: string }; /** The Space the page is narrowed to; '' reads every one. */ spaceId?: string } = {}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [list, setList] = useState<InformationSourceList | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [scope, setScope] = useState<Scope>('')
  const [filter, setFilter] = useState<StateFilter>('')
  const [query, setQuery] = useState('')
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle')
  const seq = useRef(0)
  // A Project's view is scoped on the server (only that Project's Sources are read, after the person's own read of the
  // Project); the person-wide view reads everything. Either way pages follow `next_cursor`.
  const scopeQuery = useMemo(() => projectScope ? { space_id: projectScope.spaceId, project_id: projectScope.projectId } : spaceId ? { space_id: spaceId } : {}, [projectScope?.spaceId, projectScope?.projectId, spaceId])
  const load = useCallback(async (quiet = false) => {
    const current = ++seq.current
    if (!quiet) setState('loading')
    setMore('idle')
    try {
      const next = await informationCenterApi.sources(scopeQuery)
      if (current !== seq.current) return
      setList(next); setState('ready')
    } catch {
      if (current !== seq.current) return
      // A refused or failed read never keeps showing Sources it can no longer confirm.
      setList(null); setState('failed')
    }
  }, [scopeQuery])
  useEffect(() => { void load() }, [load])
  const loadMore = async () => {
    if (!list?.next_cursor) return
    const current = seq.current
    setMore('loading')
    try {
      const next = await informationCenterApi.sources({ ...scopeQuery, cursor: list.next_cursor })
      if (current !== seq.current) return
      setList({ ...next, sources: [...list.sources, ...next.sources], unavailable_spaces: [...new Set([...list.unavailable_spaces, ...next.unavailable_spaces])] })
      setMore('idle')
    } catch {
      if (current === seq.current) setMore('failed')
    }
  }

  const shown = useMemo(() => (list?.sources ?? []).filter(source => {
    if (scope && source.scope !== scope) return false
    if (filter === 'used' && !source.used) return false
    if (filter === 'unused' && source.used) return false
    if (filter === 'paused' && source.state !== 'paused') return false
    if (filter === 'attention' && !source.problem) return false
    const q = query.trim().toLowerCase()
    return !q || `${source.name} ${source.provider ?? ''} ${spaceLabel(source.space.id) ?? source.space.name} ${source.project?.name ?? ''}`.toLowerCase().includes(q)
  }), [list, scope, filter, query])
  const names = useMemo(() => new Map((list?.sources ?? []).map(s => [s.source_connection_id, s.name])), [list])

  if (state === 'loading' && !list) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>
  if (state === 'failed' || !list) return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
      {t('information_center.failed')}
      <Button variant="outline" size="sm" onClick={() => void load()}>{t('information_center.retry')}</Button>
    </div>
  )
  // The numbers describe exactly the Sources loaded so far (the server already scoped them), matching the list below.
  const loaded = list.sources
  const counts = {
    total: loaded.length, used: loaded.filter(s => s.used).length, unused: loaded.filter(s => !s.used).length,
    paused: loaded.filter(s => s.state === 'paused').length, attention: loaded.filter(s => s.problem).length,
  }
  return (
    <section className="space-y-4" aria-labelledby="all-sources-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id="all-sources-title" className="text-base font-semibold">{t('information_center.sources_panel.title')}</h2>
          <p className="text-sm text-muted-foreground">{t(projectScope ? 'information_center.sources_panel.project_subtitle' : 'information_center.sources_panel.subtitle')}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load(true)} aria-label={t('information_center.sources_panel.reload')}>
          <RefreshCw className="h-4 w-4" aria-hidden />{t('information_center.refresh')}
        </Button>
      </div>
      <ul className="flex flex-wrap gap-2 text-xs" aria-label={t('information_center.sources_panel.summary')}>
        {(['total', 'used', 'unused', 'paused', 'attention'] as const).map(key => (
          <li key={key}><Badge variant={key === 'attention' && counts.attention ? 'warning' : 'outline'}>{t(`information_center.sources_panel.counts.${key}`, { count: counts[key] })}</Badge></li>
        ))}
      </ul>
      {list.unavailable_spaces.length > 0 && <p className="text-sm text-muted-foreground">{t('information_center.unavailable_spaces', { count: list.unavailable_spaces.length })}</p>}
      {list.next_cursor && <p className="text-sm text-muted-foreground">{t('information_center.sources_panel.truncated', { count: list.sources.length })}</p>}
      <div className="grid gap-2 sm:grid-cols-3">
        <Input aria-label={t('information_center.sources_panel.search')} placeholder={t('information_center.sources_panel.search')} value={query} onChange={event => setQuery(event.target.value)} />
        {!projectScope && <Select ariaLabel={t('information_center.sources_panel.scope')} size="sm" value={scope} onChange={value => setScope(value as Scope)}
          options={[{ value: '', label: t('information_center.sources_panel.scope_any') }, { value: 'personal', label: t('information_center.sources_panel.personal') }, { value: 'project', label: t('information_center.sources_panel.project_scope') }]} />}
        <Select ariaLabel={t('information_center.sources_panel.state')} size="sm" value={filter} onChange={value => setFilter(value as StateFilter)}
          options={(['', 'used', 'unused', 'paused', 'attention'] as const).map(value => ({ value, label: t(`information_center.sources_panel.filter.${value || 'any'}`) }))} />
      </div>
      {!shown.length
        ? <p className="text-sm text-muted-foreground">{t(list.sources.length ? 'information_center.sources_panel.no_match' : projectScope ? 'information_center.sources_panel.project_empty' : 'information_center.sources_panel.empty')}</p>
        : <ul className="divide-y divide-border rounded-xl border border-border">{shown.map(source => <SourceRow key={source.source_connection_id} source={source} names={names} onChanged={() => void load(true)} />)}</ul>}
      {list.next_cursor && (
        <div className="flex flex-col items-center gap-2">
          {more === 'failed' && <p role="alert" className="text-sm text-destructive">{t('information_center.failed')}</p>}
          <Button variant="outline" size="sm" disabled={more === 'loading'} onClick={() => void loadMore()}>
            {more === 'loading' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t(more === 'failed' ? 'information_center.retry' : 'information_center.more')}
          </Button>
        </div>
      )}
    </section>
  )
}

export function SourceRow({ source, names, onChanged }: { source: InformationSource; names: Map<string, string>; onChanged: () => void }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [choosing, setChoosing] = useState<{ follow: InformationSourceFollow; preference: SourceGoalSourcePreference } | null>(null)
  const stats = source.stats
  const manage = source.manage_path ? spaceHref(source.space.id, source.manage_path) : null
  const fix = source.problem?.repair_path ? spaceHref(source.space.id, source.problem.repair_path) : null
  const titles = new Map(source.follows.map(f => [f.goal_id, f.title]))
  const undo = async (changeId: string, goalId: string) => {
    setBusy(changeId); setError(null)
    try { await informationCenterApi.undoSourceChange(source.space.id, goalId, changeId); onChanged() }
    catch (failure) { setError(errorText(t, refusalCode(failure))) }
    finally { setBusy(null) }
  }
  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="text-base font-medium break-words">{source.name}</p>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant={STATE_VARIANT[source.state]}>{t(`information_center.sources_panel.state_label.${source.state}`)}</Badge>
            <Badge variant={source.scope === 'personal' ? 'secondary' : 'info'}>
              {source.project ? t('information_center.follows.project', { project: source.project.name }) : t('information_center.follows.personal')}
            </Badge>
            <Badge variant="outline">{spaceLabel(source.space.id) ?? source.space.name}</Badge>
            {source.provider && <Badge variant="muted">{source.provider}</Badge>}
            {source.access_level === 'summary' && <Badge variant="muted">{t('information_center.sources_panel.summary_only')}</Badge>}
          </div>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{source.owner.kind === 'you' ? t('information_center.sources_panel.owner_you') : source.owner.name ? t('information_center.sources_panel.owner', { name: source.owner.name }) : t('information_center.sources_panel.owner_other')}</span>
            {source.account && <span>{t(`information_center.sources_panel.account.${source.account}`)}</span>}
            <span>{t('information_center.sources_panel.items', { count: stats.items })}</span>
            <span>{t('information_center.sources_panel.channels', { count: stats.channels })}</span>
            <span>{stats.last_collected_at ? t('information_center.sources_panel.last_collected', { time: formatDateTime(stats.last_collected_at) }) : t('information_center.sources_panel.never_collected')}</span>
            {stats.last_success_at && <span>{t('information_center.sources_panel.last_success', { time: formatDateTime(stats.last_success_at) })}</span>}
            {stats.next_check_at && <span>{t('information_center.follows.next_check', { time: formatDateTime(stats.next_check_at) })}</span>}
            {stats.failures > 0 && <span className="text-destructive">{t('information_center.sources_panel.failures', { count: stats.failures })}</span>}
          </p>
        </div>
        {manage && <Button asChild variant="outline" size="sm" className="shrink-0"><Link to={manage}>{t('information_center.sources_panel.advanced')}</Link></Button>}
      </div>

      {source.problem && (
        <div role="status" className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">{t(`information_center.sources_panel.problem.${source.problem.kind}`)}</p>
            <p className="text-xs text-muted-foreground">
              {t(`information_center.sources_panel.resolvable.${source.problem.resolvable_by}`)}
              {source.problem.code && <> · <code className="break-all">{source.problem.code}</code></>}
            </p>
          </div>
          {fix && <Button asChild size="sm" variant="outline" className="shrink-0"><Link to={fix}>{t('information_center.sources_panel.fix')}</Link></Button>}
        </div>
      )}

      {source.duplicates.length > 0 && (
        <p className="text-xs text-muted-foreground">{t('information_center.sources_panel.duplicates', { names: source.duplicates.map(id => names.get(id) ?? '—').join(', ') })}</p>
      )}

      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">{t('information_center.sources_panel.follows', { count: source.follows.length })}</p>
        {!source.follows.length
          ? <p className="text-xs text-muted-foreground">{t('information_center.sources_panel.no_follows')}</p>
          : (
            <ul className="space-y-1.5">
              {source.follows.map(follow => (
                <li key={follow.goal_id} className="flex flex-col gap-2 rounded-md border border-border p-2 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <Link className="break-words font-medium underline-offset-2 hover:underline" to={spaceHref(source.space.id, readingGoalPath(follow.project_id, follow.goal_id)) ?? readingGoalPath(follow.project_id, follow.goal_id)}>{follow.title ?? t('information_center.sources_panel.untitled')}</Link>
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {follow.preference !== 'none' && (
                        <Badge variant={follow.preference === 'excluded' ? 'warning' : 'info'}>
                          {t(`information_center.sources_panel.preference.${follow.preference}`)} · {t(`information_center.sources_panel.by.${follow.preference_by ?? 'person'}`)}
                        </Badge>
                      )}
                      {follow.collector === 'channel' && <Badge variant="muted">{t('information_center.sources_panel.channel_topic')}</Badge>}
                      {follow.binding_status === null && <Badge variant="muted">{t('information_center.sources_panel.not_in_plan')}</Badge>}
                      {follow.health && follow.preference !== 'excluded' && <Badge variant="outline">{t(`information_center.sources_panel.health.${follow.health}`, { defaultValue: follow.health })}</Badge>}
                    </div>
                  </div>
                  {follow.can_manage && (
                    <div className="flex shrink-0 flex-wrap gap-1.5">
                      {follow.preference !== 'pinned' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setChoosing({ follow, preference: 'pinned' })}>{t('information_center.sources_panel.pin')}</Button>}
                      {follow.preference !== 'excluded' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setChoosing({ follow, preference: 'excluded' })}>{t('information_center.sources_panel.exclude')}</Button>}
                      {follow.preference !== 'none' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setChoosing({ follow, preference: 'none' })}>{t('information_center.sources_panel.clear')}</Button>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
      </div>

      {source.changes.length > 0 && (
        <div className="space-y-1.5">
          <Button variant="ghost" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen(open => !open)}>
            {t(historyOpen ? 'information_center.sources_panel.hide_history' : 'information_center.sources_panel.show_history', { count: source.changes.length })}
          </Button>
          {historyOpen && (
            <ol className="space-y-1 text-xs">
              {source.changes.map(change => (
                <li key={change.id} className="flex flex-col gap-1 rounded-md border border-border p-2 sm:flex-row sm:items-center sm:justify-between">
                  <span className="min-w-0 break-words">
                    {t('information_center.sources_panel.change', {
                      actor: t(`information_center.sources_panel.actor.${change.actor}`),
                      from: t(`information_center.sources_panel.preference.${change.previous_preference}`),
                      to: t(`information_center.sources_panel.preference.${change.preference}`),
                      topic: titles.get(change.goal_id) ?? t('information_center.sources_panel.untitled'),
                      time: formatDateTime(change.created_at),
                    })}
                    {' — '}{change.reason}
                    {change.undone && <> · {t('information_center.sources_panel.undone')}</>}
                  </span>
                  {change.can_undo && (
                    <Button size="sm" variant="ghost" className="shrink-0" disabled={busy !== null} onClick={() => void undo(change.id, change.goal_id)}>
                      {busy === change.id ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : t('information_center.sources_panel.undo')}
                    </Button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {choosing && <ChoiceDialog source={source} follow={choosing.follow} preference={choosing.preference} onClose={() => setChoosing(null)} onSaved={() => { setChoosing(null); onChanged() }} />}
    </li>
  )
}

function ChoiceDialog({ source, follow, preference, onClose, onSaved }: { source: InformationSource; follow: InformationSourceFollow; preference: SourceGoalSourcePreference; onClose: () => void; onSaved: () => void }) {
  const { t } = useAppTranslation()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One key per prepared choice: a retry after a lost answer is the same change.
  const [key] = useState(() => crypto.randomUUID())
  const save = async () => {
    setBusy(true); setError(null)
    try {
      await informationCenterApi.setSourcePreference(source.space.id, follow.goal_id, {
        source_connection_id: source.source_connection_id, preference, expected_change_id: follow.latest_change_id, ...(reason.trim() ? { reason: reason.trim() } : {}),
      }, key)
      onSaved()
    } catch (failure) { setError(errorText(t, refusalCode(failure))) } finally { setBusy(false) }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(`information_center.sources_panel.dialog.${preference}_title`, { source: source.name, topic: follow.title ?? t('information_center.sources_panel.untitled') })}</DialogTitle>
          <DialogDescription>{t(`information_center.sources_panel.dialog.${preference}_body`)}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="source-choice-reason">{t('information_center.sources_panel.dialog.reason')}</Label>
          <Input id="source-choice-reason" maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>{t('information_center.sources_panel.dialog.cancel')}</Button>
          <Button onClick={() => void save()} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t(`information_center.sources_panel.dialog.${preference}_confirm`)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const KNOWN = new Set(['source_goal_source_change_superseded', 'source_goal_source_change_undone', 'source_goal_source_out_of_scope', 'source_goal_source_unavailable', 'source_goal_stopped'])
function errorText(t: ReturnType<typeof useAppTranslation>['t'], code: string | null | undefined) {
  return code && KNOWN.has(code) ? t(`information_center.sources_panel.errors.${code}`) : t('information_center.errors.generic')
}
