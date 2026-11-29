import type { AgentAttentionPage, AgentAttentionQueryInput, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionGroupSchema } from '@rainver/protocol'
import { formatDateTime, formatNumber, formatRelativeTime } from '../../i18n/format'
import { useAppTranslation } from '../../i18n'
import { useSpace } from '../../contexts/SpaceContext'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { WorkReasons } from './WorkReasons'
import { formatWorkDuration } from './formatWorkDuration'

function elapsedSeconds(item: AgentWorkItem, asOf: string): number | null {
  let start = Infinity
  let end = -Infinity
  for (const run of item.runs) {
    if (run.started_at) start = Math.min(start, Date.parse(run.started_at))
    end = Math.max(end, Date.parse(run.ended_at ?? asOf))
  }
  return start === Infinity ? null : Math.max(0, (end - start) / 1000)
}

export function WorkList({ page, group: only, selectedKey, onOpen }: {
  page: AgentAttentionPage; group?: AgentAttentionQueryInput['group']; selectedKey?: string; onOpen: (item: AgentWorkItem) => void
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
  const filled = groups.filter(group => page.counts[group] > 0 || itemsByGroup.has(group))
  const empty = groups.filter(group => !filled.includes(group))
  return <div>
    {filled.map(group => <section key={group} aria-label={t(`agent_work.groups.${group}`)} className="border-b border-border last:border-b-0">
      <h2 className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-card px-3 py-2 text-[11px] font-bold uppercase tracking-widest text-muted-foreground">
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
        const reasons = item.reasons.filter(reason => reason.kind !== 'resource' || !activity.length)
        return <button key={item.work_key} data-work-row={item.work_key} aria-current={selected ? 'true' : undefined}
          className={cn('w-full space-y-1 border-t border-border px-3 py-2.5 text-left transition-colors hover:bg-accent/30',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring', selected && 'bg-accent/40')}
          onClick={() => onOpen(item)}>
          {group === 'needs_you' && <WorkReasons reasons={reasons} />}
          <div className="flex items-start justify-between gap-2">
            <span className="break-words text-sm font-medium text-foreground">{item.title}</span>
            {item.unread && <Badge className="shrink-0">{t('agent_work.unread')}</Badge>}
          </div>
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
