import { CircleAlert, CircleCheck, Clock3, GitMerge, ShieldCheck } from 'lucide-react'
import type { WorkspaceIntegrationStatus as Status } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { ConversationStatusIndicator } from './ConversationUnreadDot'

const neutral = 'text-[color:color-mix(in_oklch,var(--muted-foreground),var(--foreground)_30%)]'

const styles = {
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

export function ConversationRowStatus({ integration, running, unread = false }: {
  integration?: Status
  running?: boolean
  unread?: boolean
}) {
  const { t } = useAppTranslation()
  const working = running || integration === 'waiting' || integration === 'preparing'
    || integration === 'verifying' || integration === 'merging'
  const currentIntegration = working && (integration === 'merged' || integration === 'no_changes' || integration === 'unmerged')
    ? undefined : integration

  if (!currentIntegration) return <ConversationStatusIndicator running={working} unread={unread} />
  const { Icon, tone } = styles[currentIntegration]
  return <span data-integration-status={currentIntegration} className={`ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs ${tone}`}>
    {working ? <ConversationStatusIndicator running unread={false} /> : <>
      <ConversationStatusIndicator unread={unread} />
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
    </>}
    {t(`agent_workspaces_ui.integration_status.${currentIntegration}`)}
  </span>
}
