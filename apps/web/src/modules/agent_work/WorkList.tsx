import type { AgentAttentionPage, AgentAttentionQueryInput, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionGroupSchema, attentionUnreadBadge } from '@rainver/protocol'
import { formatDateTime, formatNumber, formatRelativeTime } from '../../i18n/format'
import { useAppTranslation } from '../../i18n'
import { useSpace } from '../../contexts/SpaceContext'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { ConversationRowStatus } from '../conversation/ConversationRowStatus'
import { WorkReasons } from './WorkReasons'
import { formatWorkDuration } from './formatWorkDuration'
import { LocalActivityStatus, RowHeading } from './AttentionIndicators'
import { rowActivity, windowRunKey } from './localActivity'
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

export function WorkList({ page, group: only, selectedKey, previewReadKey, onOpen }: {
  page: AgentAttentionPage; group?: AgentAttentionQueryInput['group']; selectedKey?: string; previewReadKey?: string; onOpen: (item: AgentWorkItem, keyboard: boolean) => void
}) {
  const { t } = useAppTranslation()
  const { spaces } = useSpace()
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
      {itemsByGroup.get(group)?.map(item => {
        const elapsed = elapsedSeconds(item, page.as_of)
        const selected = selectedKey === item.work_key
        const agentNames = new Map<string, string | null>()
        const running = new Set<string>()
        const waiting = new Set<string>()
        const resourceWaits = new Set(item.reasons.flatMap(reason => reason.kind === 'resource' ? [reason.run_id] : []))
        for (const run of item.runs) {
          agentNames.set(run.agent_id, run.agent_name ?? agentNames.get(run.agent_id) ?? null)
          if (run.retry_superseded) continue
          if (resourceWaits.has(run.run_id) || run.status === 'queued' || run.status === 'waiting_for_dependency'
            || run.status === 'waiting_for_review' || run.turn_state === 'blocked') waiting.add(run.agent_id)
          else if (run.status === 'running' || run.status === 'cancelling') running.add(run.agent_id)
        }
        const agentSummary = (ids: Set<string>) => {
          const name = [...ids].map(id => agentNames.get(id)).find(Boolean)
          if (!name) return t('agent_work.agent_count', { count: ids.size, number: formatNumber(ids.size) })
          return ids.size > 1 ? t('agent_work.agents_more', { names: name, count: formatNumber(ids.size - 1) }) : name
        }
        const activity = [
          running.size > 0 && t('agent_work.running_agents', { agents: agentSummary(running) }),
          waiting.size > 0 && t('agent_work.waiting_agents', { agents: agentSummary(waiting) }),
        ].filter((label): label is string => typeof label === 'string')
        const own = local.get(item.work_key)!
        const isWorking = item.group === 'working' || running.size > 0 || own.running
        // A confirmed decision hides only the reason it answered; every other reason stays until the server clears it.
        const open = item.reasons.filter(reason => !own.resolved(reason))
        // Reasons on a later page (`runs_next_cursor`) are unread here, so the server's Needs action stands.
        const needsAction = item.group === 'needs_you' && (open.length > 0 || item.reasons.length === 0 || item.runs_next_cursor !== null)
        const reasons = open.filter(reason => reason.kind !== 'resource' || !activity.length)
        return <button key={item.work_key} data-work-row={item.work_key} aria-current={selected ? 'true' : undefined}
          className={cn('w-full space-y-1 border-t border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/30',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', selected && 'bg-accent/40')}
          onClick={event => onOpen(item, event.detail === 0)}>
          {group === 'needs_you' && <WorkReasons reasons={reasons} />}
          <RowHeading title={item.title} className="text-sm font-medium text-foreground"
            trailing={<ConversationRowStatus integration={item.workspace_integration_status} running={isWorking} />}>
            {/* Needing action and having unread results are separate facts; a row can carry both. */}
            <LocalActivityStatus kind={own.pending} spinner={!isWorking} />
            {needsAction && <Badge variant="warning" className="shrink-0">{t('agent_work.needs_action')}</Badge>}
            {attentionUnreadBadge(item) && item.work_key !== previewReadKey && <Badge className="shrink-0">{t('agent_work.unread')}</Badge>}
          </RowHeading>
          <p className="truncate text-xs text-muted-foreground">{spaces.find(space => space.id === item.space_id)?.name ?? t('agent_work.source_space')}
            {item.project_id && <> · {item.project_name ?? t('agent_work.project_unavailable')}</>}
            {' · '}{t(`agent_work.groups.${item.group}`)}
          </p>
          {activity.length > 0 && <div className="flex gap-2 text-xs text-muted-foreground">
            {activity.map(label => <span key={label} className="min-w-0 truncate" title={label}>{label}</span>)}
          </div>}
          <p className="text-xs text-muted-foreground">
            {elapsed === null
              ? t('agent_work.duration_unknown')
              : t(item.visible_run_count > item.runs.length ? 'agent_work.partial_duration' : 'agent_work.duration', { value: formatWorkDuration(elapsed) })}
            {' · '}<span title={formatDateTime(item.last_activity_at)}>{t('agent_work.updated', { time: formatRelativeTime(item.last_activity_at) })}</span>
          </p>
          {group !== 'needs_you' && reasons.length > 0 && <WorkReasons reasons={reasons} />}
          {!item.mine && <p className="text-xs text-muted-foreground">{t('agent_work.other_work')}</p>}
        </button>
      })}
    </section>)}
    {filled.length > 0 && empty.length > 0 && <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
      {t('agent_work.empty_groups', { groups: empty.map(group => t(`agent_work.groups.${group}`)).join(' · ') })}
    </p>}
  </div>
}
