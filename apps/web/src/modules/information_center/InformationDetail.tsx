import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ExternalLink, Loader2 } from 'lucide-react'
import type { InformationFollow, InformationItem, InformationSourceList } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { formatDateTime } from '../../i18n/format'
import { spaceHref } from '../../core/spacePath'
import { readingGoalPath } from '../sources/sourceGoalNavigation'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { RelateDialog, SupplyDialog, topicName } from './FollowsPanel'
import { SourceRow } from './SourcesPanel'
import { readFailure, type ReadFailure } from './readFailure'
import { safeHref } from './safeHref'

/** What the detail panel shows, kept in the address (`?detail=item:<key>|follow:<goal id>|source:<connection id>`). */
export type DetailRef = { kind: 'item' | 'follow' | 'source'; id: string }

export function parseDetail(value: string | null): DetailRef | null {
  if (!value) return null
  const at = value.indexOf(':')
  const kind = value.slice(0, at)
  const id = value.slice(at + 1)
  return at > 0 && id && (kind === 'item' || kind === 'follow' || kind === 'source') ? { kind, id } : null
}
export const detailParam = (ref: DetailRef) => `${ref.kind}:${ref.id}`

/**
 * A detail opened in place: a side panel on the right from `sm` up, the full screen on a phone. The list stays mounted
 * underneath with its filters, pages and scroll, so closing (or Back) returns exactly to where the person was. Built on
 * the shared Dialog for its focus trap, Escape and focus return.
 */
export function DetailSheet({ title, description, onClose, children }: { title: ReactNode; description?: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent
        slideFromCenter={false}
        className="left-auto right-0 top-0 flex h-[100dvh] max-h-[100dvh] w-full max-w-none translate-x-0 translate-y-0 flex-col gap-4 overflow-y-auto overscroll-contain rounded-none border-0 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] data-[state=open]:zoom-in-100 data-[state=closed]:zoom-out-100 sm:max-w-md sm:border-l sm:p-6"
      >
        <DialogHeader className="pr-8 text-left">
          <DialogTitle className="break-words">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/** Whose it is, what changing it affects, and what this person may do: shown before any action. */
function Facts({ rows }: { rows: Array<{ label: string; text: ReactNode }> }) {
  return (
    <dl className="grid gap-2 rounded-lg bg-muted p-3 text-sm">
      {rows.map(row => (
        <div key={row.label} className="space-y-0.5">
          <dt className="text-xs font-medium text-muted-foreground">{row.label}</dt>
          <dd className="break-words">{row.text}</dd>
        </div>
      ))}
    </dl>
  )
}

function Unavailable() {
  const { t } = useAppTranslation()
  return <p role="status" className="text-sm text-muted-foreground">{t('information_center.detail.unavailable')}</p>
}

function DetailLoading() {
  const { t } = useAppTranslation()
  return <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>
}

/** A detail's read that did not answer: offline or 503 can be tried again; a refusal says access is gone. */
function DetailFailed({ why, onRetry }: { why: ReadFailure; onRetry: () => void }) {
  const { t } = useAppTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
      {t(why === 'refused' ? 'information_center.refused' : 'information_center.failed')}<Button variant="outline" size="sm" onClick={onRetry}>{t('information_center.retry')}</Button>
    </div>
  )
}

type Scope = { spaceId: string; projectId: string } | undefined
const scopeQuery = (scope: Scope) => scope ? { space_id: scope.spaceId, project_id: scope.projectId } : {}

const placeOf = (copy: InformationItem['provenance'][number], space: string) => copy.project ? `${space} / ${copy.project.name}` : space

/**
 * One result. When the verified list on screen holds it, that copy is shown; otherwise (another tab, a later page, a
 * link opened directly) it is read by its key through the same gates, in the view's scope, so it never depends on the
 * list's first page and never flashes "unavailable" while loading. Every refresh reads it again; a refusal (of this
 * read or of the list) shows nothing old and can be tried again, an ordinary failure offers to try again, and a result
 * the server no longer returns shows as unavailable.
 */
export function ItemDetail({ itemKey, listed, listRefused, refreshRound, scope, follows, onOpen, onClose, keep }: {
  itemKey: string; listed: InformationItem | undefined; listRefused: boolean; refreshRound: number; scope?: Scope
  follows: Map<string, InformationFollow>; onOpen: (ref: DetailRef) => void; onClose: () => void; keep: (item: InformationItem) => ReactNode
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [own, setOwn] = useState<{ state: 'loading' } | { state: 'ready'; item: InformationItem | null } | { state: ReadFailure }>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // The list's copy is used only while that list is verified for the view on screen; otherwise (another tab, a later
  // page, a refused list) the result is read by its own key, so a refusal of the list can still be retried here.
  const needsOwn = !listed
  useEffect(() => {
    if (!needsOwn) return
    const controller = new AbortController()
    // A quiet re-read keeps what it showed until it answers; a first read, a retry or a refused list shows loading.
    setOwn(current => current.state === 'ready' && !listRefused ? current : { state: 'loading' })
    informationCenterApi.items({ view: 'all', key: itemKey, limit: 1, ...scopeQuery(scope) }, controller.signal).then(
      list => { if (!controller.signal.aborted) setOwn({ state: 'ready', item: list.items.find(item => item.key === itemKey) ?? null }) },
      error => { if (!controller.signal.aborted) setOwn({ state: readFailure(error) }) },
    )
    return () => controller.abort()
  }, [needsOwn, listRefused, itemKey, refreshRound, attempt, scope?.spaceId, scope?.projectId])
  const item = listed ?? (own.state === 'ready' ? own.item ?? undefined : undefined)
  const title = t('information_center.detail.item_title')
  if (!item) {
    if (own.state === 'loading') return <DetailSheet title={title} onClose={onClose}><DetailLoading /></DetailSheet>
    if (own.state === 'retry' || own.state === 'refused') return <DetailSheet title={title} onClose={onClose}><DetailFailed why={own.state} onRetry={() => { setOwn({ state: 'loading' }); setAttempt(n => n + 1) }} /></DetailSheet>
    return <DetailSheet title={title} onClose={onClose}><Unavailable /></DetailSheet>
  }
  const full = item.provenance.filter(copy => copy.full_access).length
  const reason = item.reason ? t(`information_center.item.reason_${item.reason.kind}`, { topic: item.reason.topic ?? '—' }) : null
  return (
    <DetailSheet title={item.title ?? item.url ?? '—'} description={reason ?? undefined} onClose={onClose}>
      <div className="flex flex-wrap gap-2">
        {item.read_path && <Button asChild variant="outline" size="sm"><Link to={item.read_path}>{t('information_center.item.read')}</Link></Button>}
        {safeHref(item.url) && (
          <Button asChild variant="ghost" size="sm">
            <a href={safeHref(item.url)!} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" aria-hidden />{t('information_center.item.original')}</a>
          </Button>
        )}
      </div>
      <Facts rows={[
        { label: t('information_center.detail.ownership'), text: t('information_center.detail.item_ownership', { count: item.provenance.length }) },
        { label: t('information_center.detail.permission'), text: full === item.provenance.length ? t('information_center.detail.item_full') : full ? t('information_center.detail.item_partial', { full, count: item.provenance.length }) : t('information_center.detail.item_summary') },
        { label: t('information_center.detail.effect'), text: `${t('information_center.detail.item_effect')}${item.external_model_allowed ? '' : ` ${t('information_center.detail.item_no_model')}`}` },
      ]} />
      <section className="space-y-2" aria-labelledby="detail-origins">
        <h3 id="detail-origins" className="text-sm font-semibold">{t('information_center.detail.origins')}</h3>
        <ul className="divide-y divide-border rounded-lg border border-border">
          {item.provenance.map(copy => (
            <li key={`${copy.space_id}:${copy.goal_id}:${copy.source_item_id}`} className="space-y-1.5 p-3 text-sm">
              <p className="font-medium break-words">{placeOf(copy, spaceLabel(copy.space_id) ?? copy.space_name)}</p>
              <div className="flex flex-wrap gap-1.5">
                {follows.has(copy.goal_id)
                  ? <Button variant="outline" size="sm" className="h-auto max-w-full whitespace-normal py-1 text-left" onClick={() => onOpen({ kind: 'follow', id: copy.goal_id })}>{t('information_center.detail.topic', { topic: copy.goal_title ?? '—' })}</Button>
                  : <Badge variant="outline" className="max-w-full whitespace-normal">{t('information_center.detail.topic', { topic: copy.goal_title ?? '—' })}</Badge>}
                {copy.source_name && <Button variant="ghost" size="sm" className="h-auto max-w-full whitespace-normal py-1 text-left" onClick={() => onOpen({ kind: 'source', id: copy.source_connection_id })}>{t('information_center.item.source', { source: copy.source_name })}</Button>}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('information_center.item.collected', { time: formatDateTime(copy.collected_at) })}
                {' · '}{copy.full_access ? t('information_center.detail.copy_full') : t('information_center.item.summary_only')}
              </p>
            </li>
          ))}
        </ul>
      </section>
      <div className="flex flex-wrap items-center gap-2">{keep(item)}</div>
    </DetailSheet>
  )
}

/** One follow from the page's follow list, with what it affects and what this person may change, acted on in place. */
export function FollowDetail({ follow, state, onRetry, follows, onOpen, onClose, onChanged }: {
  follow: InformationFollow | undefined; state: 'loading' | 'ready' | ReadFailure; onRetry: () => void; follows: InformationFollow[]; onOpen: (ref: DetailRef) => void; onClose: () => void; onChanged: () => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [dialog, setDialog] = useState<'relate' | 'supply' | null>(null)
  if (!follow) {
    const title = t('information_center.detail.follow_title')
    // While the follows are read the detail waits; a failed or refused read says so; only a read without it is "unavailable".
    if (state === 'loading') return <DetailSheet title={title} onClose={onClose}><DetailLoading /></DetailSheet>
    if (state === 'retry' || state === 'refused') return <DetailSheet title={title} onClose={onClose}><DetailFailed why={state} onRetry={onRetry} /></DetailSheet>
    return <DetailSheet title={title} onClose={onClose}><Unavailable /></DetailSheet>
  }
  const href = spaceHref(follow.space.id, readingGoalPath(follow.project?.id, follow.goal_id))
  const manager = follow.manager.kind === 'you' ? t('information_center.follows.managed_by_you') : follow.manager.name ? t('information_center.follows.managed_by', { name: follow.manager.name }) : t('information_center.follows.managed_by_other')
  return (
    <DetailSheet title={topicName(follow)} description={follow.project ? t('information_center.follows.project', { project: follow.project.name }) : t('information_center.follows.personal')} onClose={onClose}>
      <div className="flex flex-wrap gap-2">
        {href && <Button asChild variant="outline" size="sm"><Link to={href}>{t('information_center.follows.open')}</Link></Button>}
        <Button variant="ghost" size="sm" onClick={() => setDialog('relate')}>{t('information_center.follows.relate')}</Button>
        {follow.can_manage && <Button variant="ghost" size="sm" onClick={() => setDialog('supply')}>{t('information_center.follows.supply')}</Button>}
      </div>
      <Facts rows={[
        { label: t('information_center.detail.ownership'), text: `${spaceLabel(follow.space.id) ?? follow.space.name} · ${manager}` },
        { label: t('information_center.detail.effect'), text: follow.project ? t('information_center.detail.follow_effect_project', { project: follow.project.name }) : t('information_center.detail.follow_effect_personal') },
        { label: t('information_center.detail.permission'), text: follow.can_manage ? t('information_center.detail.follow_manage') : t('information_center.detail.follow_view_only') },
      ]} />
      <section className="space-y-2" aria-labelledby="detail-sources">
        <h3 id="detail-sources" className="text-sm font-semibold">{t('information_center.follows.sources', { count: follow.sources.length })}</h3>
        {!follow.sources.length ? <p className="text-sm text-muted-foreground">{t('information_center.sources_panel.no_follows')}</p> : (
          <ul className="space-y-1.5">
            {follow.sources.map(source => (
              <li key={source.source_connection_id} className="flex items-center justify-between gap-2 rounded-md border border-border p-2 text-sm">
                <span className="min-w-0 break-words">{source.name ?? t('information_center.supply.source_unavailable')}</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <Badge variant={['ok', 'collecting', 'unknown'].includes(source.health) ? 'outline' : 'warning'}>{t(`information_center.sources_panel.health.${source.health}`, { defaultValue: source.health })}</Badge>
                  {source.name && <Button variant="ghost" size="sm" aria-label={t('information_center.detail.open_source', { source: source.name })} onClick={() => onOpen({ kind: 'source', id: source.source_connection_id })}>{t('information_center.detail.open')}</Button>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {dialog === 'relate' && <RelateDialog follow={follow} follows={follows} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); onChanged() }} />}
      {dialog === 'supply' && <SupplyDialog follow={follow} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); onChanged() }} />}
    </DetailSheet>
  )
}

/**
 * One Source from the person's own All Sources read (fetched for the panel and again on every page refresh; a refusal
 * shows nothing and can be tried again). Its follows' Pin/Exclude/Clear and history act in place through the same row
 * the All Sources tab uses.
 */
export function SourceDetail({ sourceId, scope, refreshRound = 0, onClose, onChanged }: { sourceId: string; scope?: Scope; refreshRound?: number; onClose: () => void; onChanged: () => void }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [list, setList] = useState<InformationSourceList | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | ReadFailure>('loading')
  const seq = useRef(0)
  const load = useCallback(async (quiet = false) => {
    const current = ++seq.current
    if (!quiet) setState('loading')
    try {
      // Only this Source is read (scoped on the server), so a detail never needs, or fetches, the whole inventory.
      const next = await informationCenterApi.sources({ source_connection_id: sourceId, ...scopeQuery(scope) })
      if (current === seq.current) { setList(next); setState('ready') }
    } catch (error) {
      if (current === seq.current) { setList(null); setState(readFailure(error)) }
    }
  }, [sourceId, scope?.spaceId, scope?.projectId])
  useEffect(() => { void load() }, [load])
  // Every page refresh (manual or timed) re-reads this Source quietly: what it shows is re-checked, a refusal drops it.
  const firstRound = useRef(refreshRound)
  useEffect(() => { if (refreshRound !== firstRound.current) void load(true) }, [refreshRound, load])
  const source = list?.sources.find(s => s.source_connection_id === sourceId)
  const names = useMemo(() => new Map((list?.sources ?? []).map(s => [s.source_connection_id, s.name])), [list])
  const close = () => { seq.current += 1; onClose() }
  if (state === 'loading' && !list) return <DetailSheet title={t('information_center.detail.source_title')} onClose={close}><DetailLoading /></DetailSheet>
  if (state === 'retry' || state === 'refused') return <DetailSheet title={t('information_center.detail.source_title')} onClose={close}><DetailFailed why={state} onRetry={() => void load()} /></DetailSheet>
  if (!source) return <DetailSheet title={t('information_center.detail.source_title')} onClose={close}><Unavailable /></DetailSheet>
  const owner = source.owner.kind === 'you' ? t('information_center.sources_panel.owner_you') : source.owner.name ? t('information_center.sources_panel.owner', { name: source.owner.name }) : t('information_center.sources_panel.owner_other')
  return (
    <DetailSheet title={source.name} description={source.project ? t('information_center.follows.project', { project: source.project.name }) : t('information_center.follows.personal')} onClose={close}>
      <Facts rows={[
        { label: t('information_center.detail.ownership'), text: `${spaceLabel(source.space.id) ?? source.space.name} · ${owner}` },
        { label: t('information_center.detail.effect'), text: t('information_center.detail.source_effect', { count: source.follows.length }) },
        { label: t('information_center.detail.permission'), text: source.manage_path ? t('information_center.detail.source_manage') : t('information_center.detail.source_view_only') },
      ]} />
      <ul className="rounded-lg border border-border"><SourceRow source={source} names={names} onChanged={() => { void load(true); onChanged() }} /></ul>
    </DetailSheet>
  )
}
