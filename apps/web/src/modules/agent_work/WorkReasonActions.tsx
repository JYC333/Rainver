import { Crosshair } from 'lucide-react'
import type { AgentAttentionReason } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

/**
 * Where an open human reason is handled inside this detail: a question in its
 * original message, a Run decision at its existing controls. Tasks and
 * Proposals already link to their owning pages from the detail header. These
 * only move the view; every command stays with its owner.
 */
export function WorkReasonActions({ reasons, conversationSessionId, onLocateQuestion, onLocateDecision }: {
  reasons: readonly AgentAttentionReason[]
  /** The open conversation, when one is displayed with full access. */
  conversationSessionId?: string
  onLocateQuestion: (messageId: string) => void
  onLocateDecision: (runId: string) => void
}) {
  const { t } = useAppTranslation()
  const actions = new Map<string, { label: string; run: () => void }>()
  for (const reason of reasons) {
    if (reason.kind === 'awaiting_answer' && reason.session_id === conversationSessionId) {
      actions.set(`question:${reason.message_id}`, { label: t('agent_work.locate_question'), run: () => onLocateQuestion(reason.message_id) })
    } else if (reason.kind === 'authorization' || reason.kind === 'run_decision') {
      actions.set(`decision:${reason.run_id}`, { label: t('agent_work.locate_decision'), run: () => onLocateDecision(reason.run_id) })
    }
  }
  if (!actions.size) return null
  return <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('agent_work.reason_actions')}>
    {[...actions].map(([key, action]) => <Button key={key} size="sm" variant="outline" className="gap-1.5" onClick={action.run}>
      <Crosshair className="size-3.5" />{action.label}
    </Button>)}
  </div>
}
