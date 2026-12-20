import { formatDateTime } from '../../../i18n/format'
import { scheduleRuleText } from '../../../i18n/scheduleRuleText'
import { readingHref } from '../../library/readingLinks'
import type { ProjectMonitoringState } from '@rainver/protocol'
import { ArrowUpRight, BookOpen, Pause, Play, RefreshCw, Sparkles } from 'lucide-react'
import { useParams } from 'react-router-dom'
import { useAppTranslation } from '../../../i18n'
import { SpaceLink } from '../../../core/spaceNav'
import { safeHttpUrl } from '../../../lib/safeHttpUrl'
import { Button } from '../../../components/ui/button'
import { Badge } from '../../../components/ui/badge'
import { Card } from '../../../components/ui/card'
import { projectMonitoringApi } from '../../../api/client'
import { Select } from '../../../components/ui/select'
import { useState } from 'react'

const FREQUENCIES = ['60', '120', '240', '720', '1440']

/** Reading presentation over the existing monitoring state; owns no acquisition or permission logic. */
export function MonitoringReadingView({ state, busy, action, more, paging = false, pageFailed = false, select }: {
  state: ProjectMonitoringState
  busy: boolean
  action: (fn: () => Promise<unknown>) => Promise<void>
  more: () => Promise<void>
  paging?: boolean
  pageFailed?: boolean
  /** Shows another of the Project's monitorings (ADR 0039 §3). */
  select?: (monitoringId: string) => void
}) {
  const { projectId = '' } = useParams()
  const { t } = useAppTranslation()
  const text = (key: string) => t(`monitoring.${key}`)
  const active = state.active
  const run = state.latest_run
  const items = state.candidates
  const schedule = state.schedule
  // A timing change drafted while a configuration runs: shown with the rule that keeps running until it is accepted.
  const proposed = active ? schedule?.proposed ?? null : null
  const settingsHref = `/projects/${projectId}/sources?tab=settings`
  // Every action below addresses the monitoring shown; the Project's others are untouched.
  const monitoringId = state.monitoring_id ?? null
  const monitorings = state.monitorings ?? []
  // Any Project editor retimes a monitoring that already collects automatically, in place (ADR 0039 §1); the server
  // keeps the approved Source, scope and limits and refuses anything wider.
  const [frequency, setFrequency] = useState<string>('')
  const retimable = !!active?.config.schedule && state.can_write && !proposed && state.owner_request?.action !== 'retime'
  const currentEvery = schedule?.rule?.kind === 'interval' ? String(schedule.rule.every_minutes) : ''
  const chosen = frequency || (FREQUENCIES.includes(currentEvery) ? currentEvery : FREQUENCIES[0]!)
  function retime() {
    const current = active?.config.schedule
    if (!active || !current) return
    const { collection_time: _c, stop_time: _s, ...kept } = current
    void action(() => projectMonitoringApi.details(projectId, { expected_version_id: active.id, schedule: { ...kept, collection: { kind: 'interval', every_minutes: Number(chosen) } } }, monitoringId))
  }
  if (!active && !state.draft) return (
    <Card className="mx-auto max-w-2xl space-y-4 p-8 md:p-12">
      <Sparkles className="size-8 text-primary" />
      <h2 className="text-xl font-semibold">{text('startFollowing')}</h2>
      <p className="text-sm leading-relaxed text-muted-foreground">{text('startFollowingDescription')}</p>
      {state.can_write && <Button asChild><SpaceLink to={settingsHref}>{text('chooseDirection')}</SpaceLink></Button>}
    </Card>
  )
  return <div className="space-y-5">
    {monitorings.length > 1 && select && <div className="space-y-1" data-testid="monitoring-choice">
      <p className="text-xs text-muted-foreground">{text('chooseMonitoring')}</p>
      <Select size="sm" ariaLabel={text('chooseMonitoring')} disabled={busy} value={monitoringId ?? monitorings[0]!.id} onChange={select} wrapLabels
        options={monitorings.map((entry, index) => ({ value: entry.id, label: t(`monitoring.${entry.status === 'paused' ? 'monitoringOptionPaused' : entry.status === 'awaiting_confirmation' ? 'monitoringOptionPending' : 'monitoringOption'}`, { index: index + 1, objective: entry.objective ?? '' }) }))} />
      <p className="text-xs text-muted-foreground break-words">{t('monitoring.monitoringCount', { count: monitorings.length })}</p>
    </div>}
    <div className="flex flex-wrap items-start justify-between gap-4 rounded-lg bg-muted/35 p-4">
      <div className="min-w-0 space-y-1">
        <p className="text-xs text-muted-foreground">{text('following')}</p>
        <p className="font-medium break-words">{(active ?? state.draft)?.config.objective}</p>
        <p className="text-xs text-muted-foreground">{active ? text(state.paused ? 'paused' : active.config.schedule?.collection ? 'scheduledFollowing' : active.config.schedule ? 'dailyFollowing' : 'manualOnly') : text('awaitingConfirmation')}</p>
        {active && schedule?.rule && <p className="text-xs text-muted-foreground break-words" data-testid="monitoring-rule">
          {t('monitoring.collectsOn', { rule: scheduleRuleText(schedule.rule, t), digest: schedule.digest_time ?? '' })}
          {!state.paused && (schedule.next_run_at ? ` · ${t('monitoring.nextCollection', { at: formatDateTime(schedule.next_run_at) })}` : ` · ${text('ruleEnded')}`)}
        </p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {active && state.can_write && <Button size="sm" variant="outline" disabled={busy || state.paused || run?.status === 'active' && !state.can_reconcile} onClick={() => void action(() => state.can_reconcile ? projectMonitoringApi.reconcile(projectId, monitoringId) : projectMonitoringApi.run(projectId, active, active.config.schedule || run ? 'check' : 'initial'))}>
          <RefreshCw className="size-3.5" />{text(state.can_reconcile ? 'recover' : 'checkUpdates')}
        </Button>}
        {active && state.can_write && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void action(() => projectMonitoringApi.paused(projectId, active.id, !state.paused, monitoringId))}>
          {state.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}{text(state.paused ? 'resumeMonitoring' : 'pauseMonitoring')}
        </Button>}
      </div>
    </div>
    {retimable && <div className="flex flex-wrap items-end gap-2" data-testid="monitoring-frequency">
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-xs text-muted-foreground">{text('collectionFrequency')}</p>
        <Select size="sm" ariaLabel={text('collectionFrequency')} disabled={busy} value={chosen} onChange={setFrequency}
          options={FREQUENCIES.map(minutes => ({ value: minutes, label: t(`monitoring.frequencyOption.${minutes}`) }))} />
        <p className="text-xs text-muted-foreground break-words">{text('frequencyHint')}</p>
      </div>
      <Button size="sm" variant="outline" disabled={busy || chosen === currentEvery} onClick={retime}>{text('frequencyApply')}</Button>
    </div>}
    {state.owner_request && <div role="status" className="rounded-lg border border-border px-4 py-3 text-sm text-muted-foreground break-words" data-testid="monitoring-owner-request">
      {t(`monitoring.sourceOwnerRequest.${state.owner_request.action}`)}
    </div>}
    {(proposed || run?.progress.reason || state.draft) && <div role="status" className="rounded-lg border border-border px-4 py-3 text-sm text-muted-foreground break-words" data-testid="monitoring-pending">
      {proposed ? (proposed.rule
        ? t('monitoring.changeAwaiting', { rule: scheduleRuleText(proposed.rule, t), digest: proposed.digest_time ?? '' })
        : text('changeAwaitingManual'))
        : state.draft ? text('awaitingConfirmation') : text(String(run?.progress.reason))}
    </div>}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 font-semibold"><Sparkles className="size-4 text-primary" />{text('allCandidates')}</h2>
      <span className="text-xs text-muted-foreground">{text('latestAvailable')}</span>
    </div>
    {items.length ? <div className="space-y-3">{items.map(item => <Card key={item.id} className="flex min-w-0 flex-col gap-3 p-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {item.occurred_at && <time>{formatDateTime(item.occurred_at)}</time>}
          {item.change && <Badge variant="outline">{text('pageChanges')}</Badge>}
          {<Badge variant="outline">{text(item.recommended ? 'recommended' : 'unselected')}</Badge>}
        </div>
        <h3 className="text-sm font-medium leading-snug break-words"><SpaceLink className="hover:underline" to={readingHref({ source_item_id: item.id, reader_origin: 'project' }, projectId, 'candidates')}>{item.title}</SpaceLink></h3>
        {item.summary && <p className="text-sm leading-relaxed text-muted-foreground break-words">{item.summary}</p>}
      </div>
      {item.reason && <p className="border-l-2 border-border pl-3 text-sm text-muted-foreground leading-relaxed break-words"><span className="font-medium">{text('whyRead')} </span>{item.reason}</p>}
      <div className="mt-auto flex flex-wrap items-center gap-3 border-t border-border pt-3 text-sm">
        <SpaceLink className="inline-flex items-center gap-1 font-medium text-primary" to={readingHref({ source_item_id: item.id, reader_origin: 'project' }, projectId, 'candidates')}><BookOpen className="size-4" />{text('reader')}</SpaceLink>
        {safeHttpUrl(item.source_uri) && <a className="inline-flex items-center gap-1 text-muted-foreground" href={safeHttpUrl(item.source_uri)!} target="_blank" rel="noreferrer">{text('original')}<ArrowUpRight className="size-3.5" /></a>}
        <div className="flex flex-wrap gap-1 sm:ml-auto" aria-label={text('feedback')}>
          {(['read','relevant','not_relevant'] as const).map(feedback=><Button key={feedback} size="sm" variant={(feedback === 'read' ? item.read_status === 'read' : item.feedback === feedback) ? 'secondary' : 'ghost'} disabled={busy} onClick={()=>void action(()=>projectMonitoringApi.feedback(projectId,item.id,feedback))}>{text(feedback)}</Button>)}
        </div>
      </div>
    </Card>)}</div> : <Card className="space-y-2 p-8 text-center"><h3 className="font-medium">{text('nothingRecommended')}</h3><p className="text-sm text-muted-foreground">{text('nothingRecommendedDescription')}</p></Card>}
    {pageFailed && <p role="alert" className="text-sm text-destructive">{t('sourceGoals.errorHint')}</p>}
    {state.candidates_next_offset != null && <Button variant="outline" disabled={busy || paging} onClick={() => void more()}>{pageFailed ? t('sourceGoals.retry') : text('more')}</Button>}
    {run && <details className="text-xs text-muted-foreground"><summary className="cursor-pointer py-2">{text('collectionDetails')}</summary><div className="space-y-2 rounded-lg border border-border p-3">
      <p>{text('phase')}: {text(String(run.progress.phase ?? run.status))}</p>
      {!!run.progress.coverage && <p>{text(String(run.progress.coverage))}</p>}
      {!!run.progress.used && <p>{text('used')}: {Object.entries(run.progress.used as Record<string,number>).map(([key,value])=>`${text(key)} ${value}`).join(' · ')}</p>}
    </div></details>}
  </div>
}
