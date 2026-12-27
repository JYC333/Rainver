import { CircleAlert, CircleCheck, Clock3, GitMerge, Loader2, ShieldCheck } from 'lucide-react'
import { promptsUnread, type WorkspaceIntegrationStatus } from '@rainver/protocol'
import { Badge } from '../../components/ui/badge'
import { useAppTranslation } from '../../i18n'
import { conversationFacts, type StatusFacts } from '../agent_work/conversationFacts'
import { useConversationFacts } from '../agent_work/useConversationStatus'

const SETTLED: ReadonlySet<WorkspaceIntegrationStatus> = new Set(['merged', 'no_changes', 'unmerged'])

/**
 * The one presentation rule of every conversation and work list
 * (`.agent/modules/agent-attention.md`, "Conversation status"):
 * unfinished Agent work comes first, unread shows by `promptsUnread` (the same
 * rule every count and navigation dot uses), and what the person owes shows
 * beside either. A settled merge result
 * is history while something is still going on.
 */
export function presentStatus(facts: StatusFacts): StatusFacts {
  return { ...facts, unread: promptsUnread(facts),
    integration: facts.activity && facts.integration && SETTLED.has(facts.integration) ? undefined : facts.integration }
}

const neutral = 'text-[color:color-mix(in_oklch,var(--muted-foreground),var(--foreground)_30%)]'
const integrations = {
  waiting: { Icon: Clock3, tone: neutral },
  preparing: { Icon: GitMerge, tone: neutral },
  verifying: { Icon: ShieldCheck, tone: neutral },
  merging: { Icon: GitMerge, tone: neutral },
  merged: { Icon: CircleCheck, tone: 'text-success' },
  no_changes: { Icon: CircleCheck, tone: neutral },
  needs_attention: { Icon: CircleAlert, tone: 'text-warning' },
  review_required: { Icon: CircleAlert, tone: 'text-warning' },
  unmerged: { Icon: GitMerge, tone: neutral },
}

/** Activity, unread and merge state. Needing the person is `NeedsActionBadge`, placed where a row keeps its badges. */
export function StatusIndicator({ facts }: { facts: StatusFacts }) {
  const { t } = useAppTranslation()
  const { activity, unread, integration } = presentStatus(facts)
  const label = activity ? t(`collab_ui.room.activity.${activity}`) : t('collab_ui.room.unread')
  const mark = activity
    ? <Loader2 role="status" data-activity={activity} aria-label={label} className="size-3.5 shrink-0 animate-spin" />
    : unread ? <span role="status" aria-label={label} title={label} className="size-2 shrink-0 rounded-full bg-primary" /> : null
  if (!integration) return mark
  const { Icon, tone } = integrations[integration]
  return <span data-integration-status={integration} className={`ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs ${tone}`}>
    {mark}
    {!activity && <Icon className="size-3.5 shrink-0" aria-hidden="true" />}
    {t(`agent_workspaces_ui.integration_status.${integration}`)}
  </span>
}

export function NeedsActionBadge({ facts }: { facts: StatusFacts }) {
  const { t } = useAppTranslation()
  return facts.needsYou ? <Badge variant="warning" className="shrink-0">{t('agent_work.needs_action')}</Badge> : null
}

/** A conversation row's whole status, wherever the row is. */
export function ConversationStatus({ spaceId, sessionId }: { spaceId: string | null | undefined; sessionId: string }) {
  const facts = useConversationFacts(spaceId, sessionId) ?? conversationFacts(null)
  return <><NeedsActionBadge facts={facts} /><StatusIndicator facts={facts} /></>
}
