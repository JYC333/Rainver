import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { MONITORING_STATUS_PAGE_MAX, type MonitoringStatusItem, type MonitoringStatusListResult, type ScheduleSpec, type WorkOperation } from '@rainver/protocol'
import { monitoringStatusApi } from '../../api/monitoringStatus'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import i18n, { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { errMsg } from '../../lib/utils'
import { SpaceLink } from '../../core/spaceNav'
import { WorkRuleEditor } from './WorkRuleEditor'

const STATE_BADGE: Record<MonitoringStatusItem['state'], string> = {
  active: 'active', paused: 'paused', failing: 'failing', needs_owner: 'attention', needs_operator: 'attention', ended: 'inactive', off: 'inactive',
}
const VERIFICATION_BADGE: Record<string, string> = {
  unverified: 'pending', running: 'running', failed: 'failed', checked_no_match: 'observed', wrote: 'succeeded',
}
/** Where an item is created and its content edited (`WORK_KIND_REGISTRY[...].home`). */
const HOME: Record<string, (projectId: string | null) => string> = {
  automations: () => '/automations', gmail: () => '/connectors', project: (projectId) => projectId ? `/projects/${projectId}` : '/projects',
  sources: () => '/sources', daily_reports: () => '/daily-report', plugin: (projectId) => projectId ? `/projects/${projectId}` : '/plugins',
}
const HOME_OF: Record<string, keyof typeof HOME> = {
  automation: 'automations', gmail_mailbox: 'gmail', gmail_monitor: 'gmail', gmail_digest: 'gmail', gmail_application_update: 'project',
  project_monitoring: 'project', source_goal: 'sources', source_channel: 'sources', source_processing_rule: 'sources',
  daily_capture_report: 'daily_reports', phd_opportunity_search: 'plugin', phd_reminders: 'plugin',
}

export type WorkFilter = 'all' | 'project' | 'personal'
type Filter = WorkFilter

export function WorkFilterButtons({ filter, onChange }: { filter: WorkFilter; onChange: (filter: WorkFilter) => void }) {
  const { t } = useAppTranslation()
  return <div role="group" aria-label={t('work_center.filter_label')} className="flex flex-wrap gap-2">
    {(['all', 'project', 'personal'] as const).map(value => (
      <Button key={value} size="sm" className="max-md:min-h-[44px]" variant={filter === value ? 'default' : 'outline'} aria-pressed={filter === value} onClick={() => onChange(value)}>
        {t(`work_center.filter.${value}`)}
      </Button>
    ))}
  </div>
}
/** `more`: the cursor of the next page when the list goes on past what was loaded; `cut`: kinds the server could not read whole. */
type Loaded = { kind: 'loaded'; value: MonitoringStatusListResult; more: string | null; cut: MonitoringStatusListResult['truncated'] }
type State = { kind: 'loading' } | { kind: 'failed' } | Loaded
/** Pages read at once before the list offers to continue (each `MONITORING_STATUS_PAGE_MAX` items). */
const PAGES_AT_ONCE = 10

/**
 * The automation center: every recurring kind the person sees (`monitoring.status.mine`), each with the server's own work
 * decision for them (`item.work`: ownership, trigger, what they may do now and why not, whether it can run and what its
 * runs proved). Its buttons call `work.center.control`, the same adapters and decision a conversation's schedule tools
 * use, then read the list again so it shows what the server now holds. Nothing here is decided in the browser.
 */
/** Titles the server generates for kinds without a name of their own (`monitoringCollectors.ts`). */
const GENERATED_TITLES: Record<string, string> = {
  'Automatic application updates from Gmail': 'gmail_application_update',
  'Project information monitoring': 'project_monitoring',
  'Daily capture report': 'daily_capture_report',
  'PhD application reminders': 'phd_reminders',
  'Gmail new-mail monitor': 'gmail_monitor',
}

/** Without `onClearProject` the scope is the page's own: there is no wider list to switch to. `group` makes it one
 * Space's part of the center over all Spaces, under that Space's name and the page's own title and filter. */
export function WorkCenter({ spaceId, projectId, projectName, onClearProject, group }: {
  group?: { label: string; filter: WorkFilter; onItems: (count: number | null) => void }
  spaceId: string | null; projectId: string | null; projectName: string | null; onClearProject?: () => void
}) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [ownFilter, setFilter] = useState<Filter>(projectId && onClearProject ? 'project' : 'all')
  const filter = group?.filter ?? ownFilter
  /** The Project's own page: it lists that Project and nothing else, so there is no wider list to switch to. */
  const inProject = Boolean(projectId) && !onClearProject
  const [busy, setBusy] = useState<string | null>(null)
  const [retiming, setRetiming] = useState<string | null>(null)
  const [historyOf, setHistoryOf] = useState<string | null>(null)
  const latest = useRef(0)

  const [extending, setExtending] = useState(false)
  // Reads pages from `cursor` on: up to `PAGES_AT_ONCE`, then the rest on request. A cursor the server returns a second
  // time ends the list there (what was read is kept), so it never loops or lists a page twice. The cursors met are
  // collected on a copy of those already shown and handed back; the caller keeps them only with the pages they came
  // from, so a batch that fails part-way leaves nothing behind that a retry would take for a repeat.
  const readPages = async (request: number, cursor: string | undefined, shown: ReadonlySet<string>) => {
    const seen = new Set(shown)
    const pages: MonitoringStatusListResult[] = []
    for (;;) {
      pages.push(await monitoringStatusApi.mine({ ...(projectId ? { project_id: projectId, scope: 'project' as const } : {}), limit: MONITORING_STATUS_PAGE_MAX, ...(cursor ? { cursor } : {}) }, { spaceId: spaceId! }))
      cursor = pages[pages.length - 1]!.next_cursor ?? undefined
      if (cursor === undefined) break
      if (seen.has(cursor)) { cursor = undefined; break }
      seen.add(cursor)
      if (pages.length >= PAGES_AT_ONCE || request !== latest.current) break
    }
    return { pages, more: cursor ?? null, seen }
  }
  /** The cursors of the pages now shown (committed with them). */
  const seenCursors = useRef<ReadonlySet<string>>(new Set<string>())
  const merge = (base: Loaded | null, pages: MonitoringStatusListResult[], more: string | null): Loaded => {
    const last = pages[pages.length - 1]!
    const all = [...(base?.value.items ?? []), ...pages.flatMap(page => page.items)]
    const keys = new Set<string>()
    const items = all.filter(item => { const key = `${item.category}:${item.id}`; if (keys.has(key)) return false; keys.add(key); return true })
    const kinds = <T,>(lists: T[][]) => [...new Set(lists.flat())]
    return { kind: 'loaded', more, value: { ...last, items, unavailable: kinds([base?.value.unavailable ?? [], ...pages.map(page => page.unavailable)]) },
      cut: kinds([base?.cut ?? [], ...pages.map(page => page.truncated)]) }
  }
  const load = async (quiet = false) => {
    if (!spaceId) return
    const request = ++latest.current
    if (!quiet) setState({ kind: 'loading' })
    try {
      const { pages, more, seen } = await readPages(request, undefined, new Set())
      if (request === latest.current) { seenCursors.current = seen; setState(merge(null, pages, more)) }
    } catch {
      if (request === latest.current) setState({ kind: 'failed' })
    }
  }
  const loadMore = async () => {
    if (state.kind !== 'loaded' || !state.more || !spaceId) return
    const request = latest.current
    setExtending(true)
    try {
      const { pages, more, seen } = await readPages(request, state.more, seenCursors.current)
      if (request === latest.current) { seenCursors.current = seen; setState(merge(state, pages, more)) }
    } catch {
      if (request === latest.current) toast.error(t('work_center.more_failed'))
    } finally {
      setExtending(false)
    }
  }
  useEffect(() => { void load() }, [spaceId, projectId]) // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (item: MonitoringStatusItem, operation: WorkOperation, schedule?: ScheduleSpec) => {
    const key = `${item.category}:${item.id}`
    setBusy(key)
    try {
      await monitoringStatusApi.control({ category: item.category, id: item.id, operation,
        ...(operation === 'reschedule' && schedule ? { schedule } : {}) }, crypto.randomUUID(), { spaceId: spaceId ?? undefined })
      toast.success(t(`work_center.done.${operation}`))
      setRetiming(null)
    } catch (error) {
      toast.error(t('work_center.refused', { message: errMsg(error) }))
    } finally {
      setBusy(null)
      await load(true)
    }
  }

  // Scoped to a Project, only that Project's items, whatever the filter: never someone's work elsewhere. Personal work is
  // shown there only where it belongs to that Project (a member's own rule posting into it), as the server listed it.
  const items = state.kind === 'loaded' ? state.value.items.filter(item => item.category !== 'gmail_mailbox'
    && (filter === 'all' || (item.work?.ownership ?? 'personal') === filter)
    && (!projectId || item.work?.project_id === projectId)) : []
  // A title the server generates (not one a person wrote) reads in the page's language.
  const titleText = (item: MonitoringStatusItem): string => {
    if (!item.title) return t(`mixed_surfaces.action_preview.owner_view_category.${item.category}`)
    if (i18n.language.startsWith('en')) return item.title
    const fixed = GENERATED_TITLES[item.title]
    if (fixed) return t(`work_center.generated_title.${fixed}`)
    const ordinal = /^Project information monitoring (\d+) of (\d+)$/.exec(item.title)
    if (ordinal) return t('work_center.generated_title.project_monitoring_ordinal', { ordinal: ordinal[1], count: ordinal[2] })
    const summary = /^(Scheduled Gmail summary of|Daily Gmail summary of|Gmail summary of matching mail in) (.+)$/.exec(item.title)
    if (summary) return t(`work_center.generated_title.${summary[1].startsWith('Scheduled') ? 'gmail_scheduled_summary' : summary[1].startsWith('Daily') ? 'gmail_daily_summary' : 'gmail_rule_summary'}`, { mailbox: summary[2] })
    return item.title
  }
  const nextStepText = (item: MonitoringStatusItem) => {
    // The decision's next step in the reader's language; the server's own sentence only where it is in that language.
    if (item.work && item.work.next_step !== 'none') return t(`work_center.next_step.${item.work.next_step}`)
    return i18n.language.startsWith('en') ? item.next_step : t(`work_center.state_next.${item.state}`)
  }

  // How new mail reaches a Gmail item, from what this instance and the item actually do now: push set up and live,
  // set up but not reaching it (its regular checks find mail), or not set up here at all.
  const pushText = (item: MonitoringStatusItem): string | null => {
    if (item.category !== 'gmail_application_update' && item.category !== 'gmail_monitor') return null
    const push = item.work?.push_configured
    if (push === false) return t('work_center.push.off')
    if (push !== true || (item.state !== 'active' && item.state !== 'failing')) return null
    return t(item.delivery === 'realtime' ? 'work_center.push.live' : 'work_center.push.not_live')
  }
  // Why a running item shows no next time, rather than leaving it out silently.
  const noNextText = (item: MonitoringStatusItem): string | null => {
    const work = item.work
    if (item.next_run_at || !work || (item.state !== 'active' && item.state !== 'failing') || work.trigger === 'derived' || work.trigger === 'none') return null
    if (work.trigger === 'event') return t('work_center.next_none.event')
    // A member's own rule keeps its mailbox times to them; a Project rule's next check is the Project's and is listed.
    if (item.category === 'gmail_application_update' && item.owner === 'other' && work.ownership !== 'project') return t('work_center.next_none.owner_only')
    // Whether it has a rule comes from the server, also where the rule itself is not shown to this viewer: a rule with no
    // next time has no slot left (a one-time run that ran), which is never "no rule".
    if (!(work.has_schedule ?? work.schedule !== null)) return t('work_center.next_none.no_rule')
    return t('work_center.next_none.no_slot')
  }

  const shownCount = state.kind === 'loaded' ? items.length : null
  const onItems = group?.onItems
  // Reported once per answer: the page over all Spaces says "nothing" only when no Space has anything.
  useEffect(() => { onItems?.(shownCount) }, [shownCount]) // eslint-disable-line react-hooks/exhaustive-deps

  const Frame = group ? 'section' : Card
  const quiet = group && state.kind === 'loaded' && !items.length && !state.more && !state.cut.length && !state.value.unavailable.length
  if (quiet) return null
  return (
    <Frame className={group ? 'space-y-3' : 'space-y-3 p-4'} aria-label={group?.label} aria-labelledby={group ? undefined : 'work-center-title'}>
      {group ? <h3 className="break-words text-sm font-semibold">{group.label}</h3> : <div className="space-y-1">
        <CardTitle id="work-center-title" className="text-base">{t(inProject ? 'work_center.project_title' : 'work_center.title')}</CardTitle>
        <p className="text-sm text-muted-foreground">{t(inProject ? 'work_center.project_intro' : 'work_center.intro')}</p>
        {projectId && onClearProject && <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {t('work_center.project_scope', { project: projectName ?? '…' })}
          <Button size="sm" variant="ghost" onClick={onClearProject}>{t('work_center.show_all')}</Button>
        </p>}
      </div>}
      {!inProject && !group && <WorkFilterButtons filter={filter} onChange={setFilter} />}
      {state.kind === 'loading' && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden />{t('work_center.loading')}</p>}
      {state.kind === 'failed' && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">{t('work_center.failed')}</span>
        <Button size="sm" variant="outline" onClick={() => void load()}>{t('work_center.retry')}</Button>
      </div>}
      {state.kind === 'loaded' && <>
        {items.length === 0 && !group && <p className="text-sm text-muted-foreground">{state.value.items.length ? t('work_center.empty_filtered') : t(inProject ? 'work_center.empty_project' : 'work_center.empty')}</p>}
        {items.length > 0 && <ul className="divide-y divide-border rounded-md border border-border" data-testid="work-center-list">
          {items.map(item => {
            const key = `${item.category}:${item.id}`
            const work = item.work
            const home = HOME[HOME_OF[item.category] ?? 'automations']!(work?.project_id ?? null)
            const meta = [
              t(`mixed_surfaces.action_preview.owner_view_category.${item.category}`),
              work ? t(`work_center.ownership.${work.ownership}`) + (item.project_name ? ` · ${item.project_name}` : '') : item.project_name,
              work ? t(`work_center.trigger.${work.trigger}`) : t(`mixed_surfaces.action_preview.owner_view_delivery.${item.delivery}`),
              item.last_run_at ? t('work_center.last_run', { at: formatDateTime(item.last_run_at) }) : null,
              item.next_run_at ? t(item.category === 'gmail_application_update' ? 'work_center.next_catch_up' : 'work_center.next_run', { at: formatDateTime(item.next_run_at) }) : null,
              item.retry_at ? t('work_center.retry_at', { at: formatDateTime(item.retry_at) }) : null,
            ].filter(Boolean)
            const limits = (work?.limits ?? []).map(limit => t(`work_center.limit.${limit}`)).filter(Boolean)
            return (
              <li key={key} className="space-y-2 p-3" data-testid="work-center-item" data-category={item.category}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-words text-sm font-medium">{titleText(item)}</span>
                  <StatusBadge status={STATE_BADGE[item.state]} label={t(`mixed_surfaces.action_preview.owner_view_state.${item.state}`)} />
                  {work && <StatusBadge status={VERIFICATION_BADGE[work.verification] ?? 'muted'} label={t(`work_center.verification.${work.verification}`)} />}
                </div>
                <p className="break-words text-xs text-muted-foreground">{meta.join(' · ')}</p>
                {(item.state === 'failing' || item.state === 'needs_owner' || item.state === 'needs_operator' || item.state === 'ended') &&
                  <p className="break-words text-xs text-muted-foreground">{item.last_error_code && <Badge variant="muted" className="mr-1">{item.last_error_code}</Badge>}{nextStepText(item)}</p>}
                {work && work.verified_by && work.verification !== 'unverified' &&
                  <p className="text-xs text-muted-foreground" data-testid="work-verified-by">{t(`work_center.verified_by.${work.verified_by}`)}</p>}
                {pushText(item) && <p className="text-xs text-muted-foreground" data-testid="work-push">{pushText(item)}</p>}
                {noNextText(item) && <p className="text-xs text-muted-foreground" data-testid="work-next-none">{noNextText(item)}</p>}
                {work && !work.executes && work.execute_reason && item.state !== 'paused' && item.state !== 'ended' &&
                  <p className="text-xs text-muted-foreground">{t('work_center.cannot_run', { reason: t(`work_center.reason.${work.execute_reason}`) })}</p>}
                {work && !work.can_manage && work.reason &&
                  <p className="text-xs text-muted-foreground">{t('work_center.read_only', { reason: t(`work_center.reason.${work.reason}`) })} {t(`work_center.next_step.${work.next_step}`)}</p>}
                {limits.length > 0 && <p className="text-xs text-muted-foreground">{limits.join(' ')}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  {(work?.operations ?? []).filter(op => op !== 'reschedule').map(op => (
                    <Button key={op} size="sm" variant="outline" disabled={busy === key} onClick={() => void act(item, op)}>{t(`work_center.action.${op}`)}</Button>
                  ))}
                  {work?.operations.includes('reschedule') && retiming !== key &&
                    <Button size="sm" variant="outline" disabled={busy === key} onClick={() => setRetiming(key)}>{t('work_center.action.reschedule')}</Button>}
                  {work && work.history.length > 0 && <Button size="sm" variant="ghost" aria-expanded={historyOf === key}
                    onClick={() => setHistoryOf(historyOf === key ? null : key)}>{t('work_center.history.toggle', { count: work.history.length })}</Button>}
                  <Button size="sm" variant="ghost" asChild><SpaceLink spaceId={spaceId} to={home}>{t('work_center.action.open')}</SpaceLink></Button>
                </div>
                {retiming === key && work && <WorkRuleEditor id={key} current={work.schedule} busy={busy === key}
                  onApply={(rule) => void act(item, 'reschedule', rule)} onCancel={() => setRetiming(null)} />}
                {historyOf === key && work && <ol className="space-y-1 rounded-md border border-border p-2 text-xs" aria-label={t('work_center.history.title')} data-testid="work-history">
                  {work.history.map((entry, index) => <li key={index} className="flex flex-wrap gap-x-2 text-muted-foreground">
                    <span>{formatDateTime(entry.started_at)}</span>
                    <span>{t(`work_center.trigger_source.${entry.trigger}`)}</span>
                    <span className="text-foreground">{t(`work_center.history.outcome.${entry.outcome}`)}</span>
                    {entry.failure_code && <Badge variant="muted">{entry.failure_code}</Badge>}
                    {!entry.current_version && <span>{t('work_center.history.older_version')}</span>}
                  </li>)}
                </ol>}
              </li>
            )
          })}
        </ul>}
        {state.more && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="work-center-more">
          <span>{t('work_center.more_available', { count: state.value.items.length })}</span>
          <Button size="sm" variant="outline" disabled={extending} onClick={() => void loadMore()}>
            {extending && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('work_center.load_more')}
          </Button>
        </div>}
        {state.cut.length > 0 && <p role="status" className="text-xs text-muted-foreground" data-testid="work-center-truncated">{t('work_center.truncated', {
          kinds: state.cut.map(kind => t(`mixed_surfaces.action_preview.owner_view_category.${kind}`)).join(', '),
        })}</p>}
        {state.value.unavailable.length > 0 && <p role="status" className="text-xs text-muted-foreground">{t('work_center.unknown_kinds', {
          kinds: state.value.unavailable.map(kind => t(`mixed_surfaces.action_preview.owner_view_category.${kind}`)).join(', '),
        })}</p>}
      </>}
    </Frame>
  )
}
