import { Bot } from 'lucide-react'
import type { AgentWorkItem } from '@rainver/protocol'
import { attentionUnreadBadge } from '@rainver/protocol'
import { Badge } from '../../components/ui/badge'
import { useAppTranslation } from '../../i18n'
import { formatRelativeTime } from '../../i18n/format'
import { WorkReasons } from './WorkReasons'
import { workHref, workTitle } from './workLinks'

/** A short list of whole works for dashboards: one row per work however many Agents or retries it took. */
export function WorkSummaryList({ items, empty, onOpen, spaceName }: {
  items: AgentWorkItem[]; empty: string
  onOpen: (spaceId: string, path: string) => void
  /** Names the source Space where the list spans several. */
  spaceName?: (spaceId: string) => string | undefined
}) {
  const { t } = useAppTranslation()
  if (!items.length) return <p className="text-base text-muted-foreground">{empty}</p>
  return <ul className="m-0 flex list-none flex-col p-0">
    {items.map(item => {
      const path = workHref(item)
      const context = [spaceName?.(item.space_id), item.project_name].filter(Boolean).join(' · ')
      // A resource wait is already said by the group; the reasons shown here are the ones somebody owes.
      const reasons = item.reasons.filter(reason => reason.kind !== 'resource')
      return <li key={item.work_key}>
        <button type="button" disabled={!path} onClick={() => path && onOpen(item.space_id, path)}
          className="flex w-full min-w-0 items-start gap-2 rounded-md px-1 py-2 text-left transition-colors hover:bg-accent disabled:hover:bg-transparent">
          <Bot className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 space-y-1">
            <span className="block truncate text-base text-foreground">{workTitle(item, t)}</span>
            <span className="flex flex-wrap items-center gap-1.5">
              <Badge variant={item.group === 'needs_you' ? 'warning' : 'muted'}>{t(`agent_work.groups.${item.group}`)}</Badge>
              {attentionUnreadBadge(item) && <Badge>{t('agent_work.unread')}</Badge>}
              <span className="min-w-0 text-xs text-muted-foreground">{context && `${context} · `}{formatRelativeTime(item.last_activity_at)}</span>
            </span>
            {reasons.length > 0 && <WorkReasons reasons={reasons.slice(0, 2)} />}
          </span>
        </button>
      </li>
    })}
  </ul>
}
