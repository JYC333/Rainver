import { workActivity, type AgentAttentionReason, type AgentWorkItem } from '@rainver/protocol'
import type { StatusFacts } from './conversationFacts'
import { useOptionalAttention } from './AgentAttentionProvider'
import { conversationKey } from './conversationStatusStore'
import { useShownWork } from './useAgentWorkList'
import { useShownUnread } from './useShownUnread'
import { useConversationFacts } from './useConversationStatus'

export type WorkStatus = {
  facts: StatusFacts
  /** The page's own Runs and waits still describe what the row says. */
  current: boolean
  /** Reasons to print: none the person owes once the work no longer waits for them. */
  owed: (reasons: AgentAttentionReason[]) => AgentAttentionReason[]
  /** Counted unread the row's own mark cannot show: a reply in another conversation, or beside activity elsewhere. */
  otherUnread: boolean
}

/**
 * One work row's status. A conversation's own work is that conversation, so
 * activity and unread are the ones every other list shows for it. Any other
 * work (a Task, a lone Run) is a whole of its own and has only its pages. A
 * work under Needs action says so on its row too: what it waits for may be
 * owed outside its own conversation. `active`: this tab has seen work accepted
 * that no conversation speaks for.
 */
export function useWorkStatus(item: AgentWorkItem, active = false): WorkStatus {
  const attention = useOptionalAttention()
  const conversation = useConversationFacts(item.space_id, item.identity.kind === 'session' ? item.identity.source_id : null)
  // After a refusal the page's reasons and unread items are as old, and as private, as its status.
  const refused = Boolean(conversation && attention?.store.statuses.isRefused(conversationKey(item.space_id, item.identity.source_id)))
  const now = useShownWork(item)
  const prompt = useShownUnread()(now)
  const needsYou = now.group === 'needs_you'
  const facts = conversation ? { ...conversation, needsYou: conversation.needsYou || needsYou } : {
    activity: workActivity(now) ?? (active ? 'executing' : null),
    needsYou,
    unread: prompt.own || prompt.other,
    integration: now.workspace_integration_status,
  }
  return {
    facts,
    current: facts.activity === workActivity(item),
    owed: reasons => refused ? [] : needsYou ? reasons
      : reasons.filter(reason => !('responsible' in reason) || reason.responsible.id !== attention?.userId),
    otherUnread: conversation ? prompt.other || prompt.own && !conversation.unread : facts.unread && facts.activity !== null,
  }
}
