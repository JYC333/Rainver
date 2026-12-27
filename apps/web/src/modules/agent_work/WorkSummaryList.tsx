import { Bot } from 'lucide-react'
import type { AgentWorkItem } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { Badge } from '../../components/ui/badge'
import { formatRelativeTime } from '../../i18n/format'
import { NeedsActionBadge, StatusIndicator } from '../conversation/ConversationStatus'
import { WorkReasons } from './WorkReasons'
import { useWorkStatus } from './workStatus'
import { RowHeading } from './AttentionIndicators'
import { workHref, workTitle } from './workLinks'

/** A short list of whole works for dashboards: one row per work however many Agents or retries it took. */
export function WorkSummaryList({ items, empty, onOpen, spaceName }: {
  items: AgentWorkItem[]; empty: string
  onOpen: (spaceId: string, path: string) => void
  /** Names the source Space where the list spans several. */
  spaceName?: (spaceId: string) => string | undefined
}) {
  if (!items.length) return <p className="text-base text-muted-foreground">{empty}</p>
  return <ul className="m-0 flex list-none flex-col p-0">
    {items.map(item => <SummaryRow key={item.work_key} item={item} space={spaceName?.(item.space_id)} onOpen={onOpen} />)}
  </ul>
}

/** Said beside items kept from an earlier read (`useWorkSummary().stale`). */
export function WorkSummaryStale() {
  const { t } = useAppTranslation()
  return <p role="status" className="px-1 text-sm text-warning">{t('work_ui.stale')}</p>
}

function SummaryRow({ item, space, onOpen }: { item: AgentWorkItem; space?: string; onOpen: (spaceId: string, path: string) => void }) {
  const { t } = useAppTranslation()
  const { facts, owed, otherUnread } = useWorkStatus(item)
  const path = workHref(item)
  const context = [space, item.project_name].filter(Boolean).join(' · ')
  // A resource wait is already said by the row's activity; the reasons shown here are the ones somebody owes.
  const reasons = owed(item.reasons).filter(reason => reason.kind !== 'resource')
  return <li>
    <button type="button" disabled={!path} onClick={() => path && onOpen(item.space_id, path)}
      className="flex w-full min-w-0 items-start gap-2 rounded-md px-1 py-2 text-left transition-colors hover:bg-accent disabled:hover:bg-transparent">
      <Bot className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1 space-y-1">
        <RowHeading title={workTitle(item, t)} className="text-base text-foreground" trailing={<StatusIndicator facts={facts} />}>
          {otherUnread && <Badge variant="muted">{t('agent_work.unread_item')}</Badge>}
          {facts.needsYou && <NeedsActionBadge facts={facts} />}
        </RowHeading>
        <span className="block truncate text-xs text-muted-foreground">{context && `${context} · `}{formatRelativeTime(item.last_activity_at)}</span>
        {reasons.length > 0 && <WorkReasons reasons={reasons.slice(0, 2)} />}
      </span>
    </button>
  </li>
}
