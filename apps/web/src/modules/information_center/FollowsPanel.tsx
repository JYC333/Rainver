import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Loader2 } from 'lucide-react'
import type { InformationFollow, InformationSimilarList, InformationTopicRelation, InformationTopicRelationKind } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { projectsApi } from '../../api/client'
import { refusalCode } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { intervalText } from './followInterval'
import { formatDateTime } from '../../i18n/format'
import { useSpace } from '../../contexts/SpaceContext'
import { spaceHref } from '../../core/spacePath'
import { readingGoalPath, readingGoalsPath } from '../sources/sourceGoalNavigation'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Select } from '../../components/ui/select'
import { Textarea } from '../../components/ui/textarea'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'


export const topicName = (follow: Pick<InformationFollow, 'title' | 'summary'> | undefined) => follow?.title ?? follow?.summary ?? '—'

/** "My follows": every topic the person reads, with who manages it, where it applies and how it is running. */
export function FollowsPanel({ follows, onChanged, onDetails }: { follows: InformationFollow[]; onChanged: () => void; onDetails?: (follow: InformationFollow) => void }) {
  const { t } = useAppTranslation()
  const byId = useMemo(() => new Map(follows.map(f => [f.goal_id, f])), [follows])
  const [relating, setRelating] = useState<InformationFollow | null>(null)
  const [supplying, setSupplying] = useState<InformationFollow | null>(null)
  if (!follows.length) return <p className="text-sm text-muted-foreground">{t('information_center.follows.empty')}</p>
  return (
    <div className="space-y-4">
      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
        {follows.map(follow => (
          <FollowRow key={follow.goal_id} follow={follow} byId={byId} onRelate={() => setRelating(follow)} onSupply={() => setSupplying(follow)} onChanged={onChanged} onDetails={onDetails && (() => onDetails(follow))} />
        ))}
      </ul>
      <RelationHistory byId={byId} />
      {relating && <RelateDialog follow={relating} follows={follows} onClose={() => setRelating(null)} onSaved={() => { setRelating(null); onChanged() }} />}
      {supplying && <SupplyDialog follow={supplying} onClose={() => setSupplying(null)} onSaved={() => { setSupplying(null); onChanged() }} />}
    </div>
  )
}

function FollowRow({ follow, byId, onRelate, onSupply, onChanged, onDetails }: {
  follow: InformationFollow; byId: Map<string, InformationFollow>; onRelate: () => void; onSupply: () => void; onChanged: () => void; onDetails?: () => void
}) {
  const { t, locale } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const results = follow.follow_state?.results
  const problems = follow.sources.filter(s => s.health !== 'ok' && s.health !== 'collecting' && s.health !== 'unknown').length
  const outcome = results?.last_outcome ?? 'never'
  const outcomeVariant = outcome === 'failed' ? 'destructive' : outcome === 'partial' ? 'warning' : outcome === 'new_items' ? 'success' : 'muted'
  const href = spaceHref(follow.space.id, readingGoalPath(follow.project?.id, follow.goal_id))
  const act = async (id: string, run: () => Promise<unknown>) => {
    setBusy(id); setError(null)
    try { await run(); onChanged() } catch { setError(t('information_center.errors.generic')) } finally { setBusy(null) }
  }
  const status = t(`information_center.follows.status.${follow.status}`, { defaultValue: follow.status })
  return (
    <li className="space-y-2 p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="text-base font-medium break-words">{topicName(follow)}</p>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant={follow.scope === 'personal' ? 'secondary' : 'info'}>
              {follow.project ? t('information_center.follows.project', { project: follow.project.name }) : t('information_center.follows.personal')}
            </Badge>
            <Badge variant="outline">{spaceLabel(follow.space.id) ?? follow.space.name}</Badge>
            <Badge variant={follow.status === 'paused' ? 'warning' : 'muted'}>{status}</Badge>
            <Badge variant={outcomeVariant}>{t(`information_center.follows.outcome.${outcome}`, { count: results?.last_new_items ?? 0 })}</Badge>
            {follow.merged && <Badge variant="muted">{t('information_center.follows.merged')}</Badge>}
          </div>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{follow.manager.kind === 'you' ? t('information_center.follows.managed_by_you') : follow.manager.name ? t('information_center.follows.managed_by', { name: follow.manager.name }) : t('information_center.follows.managed_by_other')}</span>
            <span>{t('information_center.follows.sources', { count: follow.sources.length })}</span>
            <span>{follow.interval_seconds ? t('information_center.follows.every', { interval: intervalText(follow.interval_seconds, locale) }) : t('information_center.follows.no_schedule')}</span>
            <span>{results?.last_checked_at ? t('information_center.follows.last_checked', { time: formatDateTime(results.last_checked_at) }) : t('information_center.follows.never_checked')}</span>
            {results?.next_check_at && <span>{t('information_center.follows.next_check', { time: formatDateTime(results.next_check_at) })}</span>}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('information_center.follows.usage', { requests: follow.budget.requests_per_run, items: follow.budget.items_per_source, used: follow.usage.planning_attempts, limit: follow.usage.planning_attempt_limit })}
          </p>
          {problems > 0 && <p className="text-xs text-destructive">{t('information_center.follows.source_problem', { count: problems })}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {href && <Button asChild variant="outline" size="sm"><Link to={href}>{t('information_center.follows.open')}</Link></Button>}
          {onDetails && <Button variant="ghost" size="sm" onClick={onDetails} aria-label={t('information_center.detail.open_follow', { topic: topicName(follow) })}>{t('information_center.detail.open')}</Button>}
          <Button variant="ghost" size="sm" onClick={onRelate}>{t('information_center.follows.relate')}</Button>
          {follow.can_manage && <Button variant="ghost" size="sm" onClick={onSupply}>{t('information_center.follows.supply')}</Button>}
        </div>
      </div>
      {(follow.relations.length > 0 || follow.supplies.length > 0) && (
        <ul className="flex flex-wrap gap-2">
          {follow.relations.filter(r => r.from?.goal_id === follow.goal_id).map(relation => {
            const kind = t(`information_center.relation.kinds.${relation.kind}`)
            const other = relation.to ? topicName(byId.get(relation.to.goal_id)) : t('information_center.relation.unreadable')
            return (
              <li key={relation.id} className="flex max-w-full items-center gap-1 rounded-md border border-border px-2 py-1 text-xs">
                <span className="min-w-0 break-words">{kind} {other}</span>
                <Button variant="ghost" size="sm" className="shrink-0" disabled={busy !== null} aria-label={t('information_center.relation.undo_label', { kind, topic: other })}
                  onClick={() => void act(relation.id, () => informationCenterApi.revokeRelation(relation.id))}>
                  {busy === relation.id ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : t('information_center.relation.undo')}
                </Button>
              </li>
            )
          })}
          {follow.supplies.map(grant => grant.status === 'active' ? (
            <li key={grant.id} className="flex max-w-full items-center gap-1 rounded-md border border-border px-2 py-1 text-xs">
              <span className="min-w-0 break-words">
                {t(`information_center.supply.state.${grant.state}`, { project: grant.target_project_name ?? '—', count: grant.supplied_count })}
              </span>
              <Button variant="ghost" size="sm" className="shrink-0" disabled={busy !== null} aria-label={t('information_center.supply.stop_label', { project: grant.target_project_name ?? '—' })}
                onClick={() => void act(grant.id, () => informationCenterApi.revokeSupply(grant.id))}>
                {busy === grant.id ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : t('information_center.supply.stop')}
              </Button>
            </li>
          ) : null)}
        </ul>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </li>
  )
}

function RelationHistory({ byId }: { byId: Map<string, InformationFollow> }) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [relations, setRelations] = useState<InformationTopicRelation[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!open) return
    let live = true
    setFailed(false)
    informationCenterApi.relations().then(r => { if (live) setRelations(r.relations) }, () => { if (live) { setRelations(null); setFailed(true) } })
    return () => { live = false }
  }, [open, byId])
  return (
    <details className="rounded-xl border border-border p-4" onToggle={event => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-sm font-medium">{t('information_center.relation.history')}</summary>
      <div className="mt-3 space-y-2 text-sm">
        {failed && <p className="text-destructive">{t('information_center.failed')}</p>}
        {relations && !relations.length && <p className="text-muted-foreground">{t('information_center.relation.history_empty')}</p>}
        {relations?.map(relation => (
          <p key={relation.id} className="text-xs">
            {relation.readable && relation.from && relation.to
              ? `${topicName(byId.get(relation.from.goal_id))} · ${t(`information_center.relation.kinds.${relation.kind}`)} · ${topicName(byId.get(relation.to.goal_id))}`
              : t('information_center.relation.unreadable')}
            <span className="text-muted-foreground">
              {' — '}{formatDateTime(relation.created_at)}{relation.created_by === 'agent' ? ` ${t('information_center.relation.by_agent')}` : ''}
              {relation.revoked_at ? ` · ${t('information_center.relation.revoked', { time: formatDateTime(relation.revoked_at) })}` : ''}
            </span>
          </p>
        ))}
      </div>
    </details>
  )
}

export function RelateDialog({ follow, follows, onClose, onSaved }: { follow: InformationFollow; follows: InformationFollow[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const others = follows.filter(f => f.goal_id !== follow.goal_id)
  const [kind, setKind] = useState<InformationTopicRelationKind>('related')
  const [other, setOther] = useState(others[0]?.goal_id ?? '')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One key per prepared request, so a retry after a lost answer is the same relation.
  const [key] = useState(() => crypto.randomUUID())
  const target = others.find(f => f.goal_id === other)
  const save = async () => {
    if (!target) return
    setBusy(true); setError(null)
    try {
      await informationCenterApi.createRelation({ kind, from: { space_id: follow.space.id, goal_id: follow.goal_id }, to: { space_id: target.space.id, goal_id: target.goal_id }, ...(reason.trim() ? { reason: reason.trim() } : {}) }, key)
      onSaved()
    } catch { setError(t('information_center.errors.generic')) } finally { setBusy(false) }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('information_center.relation.dialog_title', { topic: topicName(follow) })}</DialogTitle>
          <DialogDescription>{t('information_center.relation.dialog_body')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{t('information_center.relation.kind')}</Label>
            <Select ariaLabel={t('information_center.relation.kind')} overlay value={kind} onChange={value => setKind(value as InformationTopicRelationKind)}
              options={(['related', 'subtopic', 'merged_into'] as const).map(value => ({ value, label: t(`information_center.relation.kinds.${value}`) }))} />
          </div>
          <div className="space-y-1.5">
            <Label>{t('information_center.relation.other')}</Label>
            <Select ariaLabel={t('information_center.relation.other')} overlay value={other} onChange={setOther}
              options={others.map(f => ({ value: f.goal_id, label: `${topicName(f)} · ${spaceLabel(f.space.id) ?? f.space.name}` }))} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="relation-reason">{t('information_center.relation.reason')}</Label>
            <Input id="relation-reason" maxLength={400} value={reason} onChange={event => setReason(event.target.value)} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button onClick={() => void save()} disabled={busy || !target}>{busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t('information_center.relation.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SupplyDialog({ follow, onClose, onSaved }: { follow: InformationFollow; onClose: () => void; onSaved: () => void }) {
  const { t } = useAppTranslation()
  const [projects, setProjects] = useState<Array<{ id: string; name: string }> | null>(null)
  const [project, setProject] = useState('')
  const [selection, setSelection] = useState<'important' | 'all'>('important')
  // The owner names each Source explicitly; only their own Sources without a credential or another subject qualify.
  const shareable = follow.sources.filter(source => source.shareable)
  const [sources, setSources] = useState<string[]>(() => shareable.map(source => source.source_connection_id))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [key] = useState(() => crypto.randomUUID())
  useEffect(() => {
    let live = true
    projectsApi.list({ status: 'active' }, { spaceId: follow.space.id }).then(page => {
      if (!live) return
      const rows = (Array.isArray(page) ? page : (page as { items?: Array<{ id: string; name: string }> }).items ?? []) as Array<{ id: string; name: string }>
      const choices = rows.filter(p => p.id !== follow.project?.id).map(p => ({ id: p.id, name: p.name }))
      setProjects(choices)
      setProject(choices[0]?.id ?? '')
    }, () => { if (live) setProjects([]) })
    return () => { live = false }
  }, [follow])
  const save = async () => {
    setBusy(true); setError(null)
    try {
      await informationCenterApi.createSupply({ goal_space_id: follow.space.id, goal_id: follow.goal_id, target_project_id: project, conditions: { selection, source_connection_ids: sources } }, key)
      onSaved()
    } catch (err) {
      const code = refusalCode(err)
      setError(code === 'information_supply_cross_space_unsupported' ? t('information_center.supply.cross_space')
        : code === 'information_supply_source_not_shareable' ? t('information_center.supply.not_shareable')
          : t('information_center.errors.generic'))
    } finally { setBusy(false) }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('information_center.supply.dialog_title', { topic: topicName(follow) })}</DialogTitle>
          <DialogDescription>{t('information_center.supply.dialog_body')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {!projects && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {projects && !projects.length && <p className="text-sm text-muted-foreground">{t('information_center.supply.no_projects')}</p>}
          {projects && projects.length > 0 && (
            <>
              <div className="space-y-1.5">
                <Label>{t('information_center.supply.project')}</Label>
                <Select ariaLabel={t('information_center.supply.project')} overlay value={project} onChange={setProject} options={projects.map(p => ({ value: p.id, label: p.name }))} />
              </div>
              <div className="space-y-1.5">
                <Label>{t('information_center.supply.selection')}</Label>
                <Select ariaLabel={t('information_center.supply.selection')} overlay value={selection} onChange={value => setSelection(value as 'important' | 'all')}
                  options={[{ value: 'important', label: t('information_center.supply.important') }, { value: 'all', label: t('information_center.supply.all') }]} />
              </div>
              <fieldset className="space-y-1.5">
                <legend className="text-sm font-medium">{t('information_center.supply.sources')}</legend>
                {follow.sources.map(source => (
                  <label key={source.source_connection_id} className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5 accent-primary" disabled={!source.shareable || busy}
                      checked={sources.includes(source.source_connection_id)}
                      onChange={event => setSources(current => event.target.checked ? [...current, source.source_connection_id] : current.filter(id => id !== source.source_connection_id))} />
                    <span className="min-w-0 break-words">
                      {source.name ?? t('information_center.supply.source_unavailable')}
                      {!source.shareable && <span className="block text-xs text-muted-foreground">{t('information_center.supply.source_not_shareable')}</span>}
                    </span>
                  </label>
                ))}
                {!shareable.length && <p className="text-xs text-muted-foreground">{t('information_center.supply.no_shareable')}</p>}
              </fieldset>
            </>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button onClick={() => void save()} disabled={busy || !project || !sources.length}>{busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t('information_center.supply.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Before a new follow: show existing ones it would duplicate, then continue in the existing topic setup. */
export function NewFollow() {
  const { t } = useAppTranslation()
  const { spaces } = useSpace()
  const personal = spaces.find(space => space.type === 'personal')
  const [text, setText] = useState('')
  const [similar, setSimilar] = useState<InformationSimilarList | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const check = async () => {
    setBusy(true); setError(false)
    try { setSimilar(await informationCenterApi.similar(text.trim())) } catch { setSimilar(null); setError(true) } finally { setBusy(false) }
  }
  // The checked request is carried into topic creation, so the duplicate check and the new follow are one request.
  const createHref = personal ? spaceHref(personal.id, `${readingGoalsPath(null)}/new?request=${encodeURIComponent(text.trim().slice(0, 2000))}`) : null
  const examples = [t('information_center.new.example_topic'), t('information_center.new.example_url')]
  // The old manual Sources pages (connections, accounts, history) stay reachable from here and by their deep links.
  const sourcesHref = personal ? spaceHref(personal.id, '/sources') : null
  return (
    <section className="space-y-3 rounded-xl border border-border p-4" aria-labelledby="new-follow-title">
      <h2 id="new-follow-title" className="text-base font-semibold">{t('information_center.new.title')}</h2>
      <div className="space-y-1.5">
        <Label htmlFor="new-follow-text">{t('information_center.new.label')}</Label>
        <Textarea id="new-follow-text" rows={2} maxLength={2000} value={text} placeholder={t('information_center.new.placeholder')} onChange={event => { setText(event.target.value); setSimilar(null) }} />
      </div>
      {!text.trim() && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('information_center.new.examples')}</span>
          {examples.map(example => <Button key={example} variant="outline" size="sm" className="h-auto whitespace-normal py-1 text-left" onClick={() => { setText(example); setSimilar(null) }}>{example}</Button>)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy || text.trim().length < 2} onClick={() => void check()}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t('information_center.new.check')}
        </Button>
        {similar && createHref && <Button asChild size="sm"><Link to={createHref}>{t('information_center.new.create')}</Link></Button>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{t('information_center.failed')}</p>}
      {similar && (similar.matches.length ? (
        <div className="space-y-1 text-sm">
          <p>{t('information_center.new.similar')}</p>
          <ul className="list-disc pl-5">
            {similar.matches.map(match => {
              const href = spaceHref(match.space_id, readingGoalPath(match.project_id, match.goal_id))
              return <li key={match.goal_id}>{href ? <Link className="text-primary underline-offset-2 hover:underline" to={href}>{match.title ?? '—'}</Link> : match.title}</li>
            })}
          </ul>
        </div>
      ) : <p className="text-sm text-muted-foreground">{t('information_center.new.none')}</p>)}
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{t('information_center.new.hint')}</span>
        {sourcesHref && <Link className="text-primary underline-offset-2 hover:underline" to={sourcesHref}>{t('information_center.sources_manage')}</Link>}
      </p>
    </section>
  )
}
