import type { AgentAttentionPage, AgentAttentionQueryInput, AgentWorkItem, ConversationActivity } from '@rainver/protocol'
import { AgentAttentionGroupSchema, runActivity } from '@rainver/protocol'
import { formatDateTime, formatNumber, formatRelativeTime } from '../../i18n/format'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { NeedsActionBadge, StatusIndicator } from '../conversation/ConversationStatus'
import { useWorkStatus } from './workStatus'
import { WorkReasons } from './WorkReasons'
import { formatWorkDuration } from './formatWorkDuration'
import { LocalActivityStatus, RowHeading } from './AttentionIndicators'
import { rowActivity, windowRunKey, type RowActivity } from './localActivity'
import { useLocalActivities, useSettleLocalActivity } from './useLocalActivity'

function elapsedSeconds(item: AgentWorkItem, asOf: string): number | null {
  let start = Infinity
  let end = -Infinity
  for (const run of item.runs) {
    if (run.started_at) start = Math.min(start, Date.parse(run.started_at))
    end = Math.max(end, Date.parse(run.ended_at ?? asOf))
  }
  return start === Infinity ? null : Math.max(0, (end - start) / 1000)
}

/** Which Agents hold the row: the ones running, or the ones it waits for when none is. Null when that is not what the row's activity says. */
function agentsLine(item: AgentWorkItem, shown: ConversationActivity | null, t: ReturnType<typeof useAppTranslation>['t']) {
  const names = new Map<string, string | null>()
  const running = new Set<string>()
  const waiting = new Set<string>()
  const resourceWaits = new Set(item.reasons.flatMap(reason => reason.kind === 'resource' ? [reason.run_id] : []))
  for (const run of item.runs) {
    names.set(run.agent_id, run.agent_name ?? names.get(run.agent_id) ?? null)
    if (run.retry_superseded) continue
    const activity = runActivity(run.status, resourceWaits.has(run.run_id) || run.turn_state === 'blocked')
    if (activity === 'executing' || activity === 'cancelling') running.add(run.agent_id)
    else if (activity) waiting.add(run.agent_id)
  }
  const ids = running.size ? running : waiting
  if (!ids.size || (ids === running) !== (shown === 'executing' || shown === 'cancelling')) return null
  const name = [...ids].map(id => names.get(id)).find(Boolean)
  const agents = !name ? t('agent_work.agent_count', { count: ids.size, number: formatNumber(ids.size) })
    : ids.size > 1 ? t('agent_work.agents_more', { names: name, count: formatNumber(ids.size - 1) }) : name
  return t(running.size ? 'agent_work.running_agents' : 'agent_work.waiting_agents', { agents })
}

function WorkRow({ item, asOf, local, selected, onOpen }: {
  item: AgentWorkItem; asOf: string; local: RowActivity; selected: boolean; onOpen: (item: AgentWorkItem, keyboard: boolean) => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const elapsed = elapsedSeconds(item, asOf)
  // A confirmed decision hides only the reason it answered; every other reason stays until the server clears it.
  const open = item.reasons.filter(reason => !local.resolved(reason))
  const { facts, current, owed, otherUnread } = useWorkStatus(item, local.running)
  const agents = current ? agentsLine(item, facts.activity, t) : null
  const reasons = owed(open).filter(reason => reason.kind !== 'resource' || current && facts.activity === 'waiting' && !agents)
  return <button data-work-row={item.work_key} aria-current={selected ? 'true' : undefined}
    className={cn('w-full space-y-1 border-t border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/30',
      'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', selected && 'bg-accent/40')}
    onClick={event => onOpen(item, event.detail === 0)}>
    {item.group === 'needs_you' && <WorkReasons reasons={reasons} />}
    <RowHeading title={item.title} className="text-sm font-medium text-foreground" trailing={<StatusIndicator facts={facts} />}>
      <LocalActivityStatus kind={local.pending} spinner={!facts.activity} />
      {otherUnread && <Badge variant="muted">{t('agent_work.unread_item')}</Badge>}
      {facts.needsYou && <NeedsActionBadge facts={facts} />}
    </RowHeading>
    <p className="truncate text-xs text-muted-foreground">{spaceLabel(item.space_id) ?? t('agent_work.source_space')}
      {item.project_id && <> · {item.project_name ?? t('agent_work.project_unavailable')}</>}
    </p>
    {agents && <p className="truncate text-xs text-muted-foreground" title={agents}>{agents}</p>}
    <p className="text-xs text-muted-foreground">
      {elapsed === null
        ? t('agent_work.duration_unknown')
        : t(item.visible_run_count > item.runs.length ? 'agent_work.partial_duration' : 'agent_work.duration', { value: formatWorkDuration(elapsed) })}
      {' · '}<span title={formatDateTime(item.last_activity_at)}>{t('agent_work.updated', { time: formatRelativeTime(item.last_activity_at) })}</span>
    </p>
    {item.group !== 'needs_you' && reasons.length > 0 && <WorkReasons reasons={reasons} />}
    {!item.mine && <p className="text-xs text-muted-foreground">{t('agent_work.other_work')}</p>}
  </button>
}

export function WorkList({ page, group: only, selectedKey, onOpen }: {
  page: AgentAttentionPage; group?: AgentAttentionQueryInput['group']; selectedKey?: string; onOpen: (item: AgentWorkItem, keyboard: boolean) => void
}) {
  const { t } = useAppTranslation()
  // Server display order, but only groups with work take height; a group filter shows just that group.
  const groups = AgentAttentionGroupSchema.options.filter(group => !only || group === only)
  const itemsByGroup = new Map<AgentWorkItem['group'], AgentWorkItem[]>()
  for (const item of page.items) {
    const items = itemsByGroup.get(item.group)
    if (items) items.push(item)
    else itemsByGroup.set(item.group, [item])
  }
  // This tab's own in-flight commands, on the exact source row: a Session's sends, a Run's decisions and stops.
  const activities = useLocalActivities()
  // A send converges once this whole window lists every Run it started, whichever row they are on.
  const windowRuns = new Set(page.items.flatMap(item => item.runs.map(run => windowRunKey(item.space_id, run.run_id))))
  const local = new Map(page.items.map(item => [item.work_key, rowActivity(activities, {
    spaceId: item.space_id, sessionIds: item.identity.kind === 'session' ? [item.identity.source_id] : [], runs: item.runs, reasons: item.reasons,
    listed: runId => windowRuns.has(windowRunKey(item.space_id, runId)),
  }, 'for_me')]))
  useSettleLocalActivity('for_me', [...local.values()].flatMap(activity => activity.converged))
  const filled = groups.filter(group => page.counts[group] > 0 || itemsByGroup.has(group))
  const empty = groups.filter(group => !filled.includes(group))
  return <div>
    {filled.map(group => <section key={group} aria-label={t(`agent_work.groups.${group}`)} className="border-b border-border last:border-b-0">
      <h2 className="flex md:sticky md:top-0 md:z-10 items-center justify-between gap-2 bg-card px-3 py-2 text-[11px] font-bold uppercase tracking-widest text-muted-foreground">
        {t(`agent_work.groups.${group}`)} <Badge variant={group === 'needs_you' && page.counts[group] > 0 ? 'warning' : 'muted'}>{formatNumber(page.counts[group])}</Badge>
      </h2>
      {itemsByGroup.get(group)?.map(item => <WorkRow key={item.work_key} item={item} asOf={page.as_of} local={local.get(item.work_key)!}
        selected={selectedKey === item.work_key} onOpen={onOpen} />)}
    </section>)}
    {filled.length > 0 && empty.length > 0 && <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
      {t('agent_work.empty_groups', { groups: empty.map(group => t(`agent_work.groups.${group}`)).join(' · ') })}
    </p>}
  </div>
}
