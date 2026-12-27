import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { sessionsApi } from '../../api/client'
import type { RoomDetail } from '../../types/api'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { useConversationScope } from './ConversationScope'
import { chairRequest } from './participantInstruction'

type ChairOption = { value: string; label: string }

/** Who answers a message that names nobody, chosen in place. */
export function ConversationChairSelect({ value, options, disabled, onChange }: {
  /** Empty when the chosen chair can no longer take part. */
  value: string
  options: ChairOption[]
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { t } = useAppTranslation()
  return <div className="flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground"
    title={t('conversation_ui.participants.chair_help')}>
    <span className="shrink-0" aria-hidden="true">{t('conversation_ui.participants.chair_label')}</span>
    <Select className="min-w-0 max-w-56 max-md:[&>button]:h-[44px]" size="sm" variant="ghost" dropUp disabled={disabled}
      ariaLabel={t('conversation_ui.participants.chair_change')} value={value}
      options={value ? options : [{ value: '', label: t('conversation_ui.participants.chair_pick'), disabled: true }, ...options]}
      onChange={next => { if (next && next !== value) onChange(next) }} />
  </div>
}

/** The chair of a Room conversation, changeable by whoever may write in it. */
export function RoomConversationChair({ sessionId, members, participants, chairId, unavailable, canChange, disabled, onSaving, onChanged }: {
  sessionId: string
  members: RoomDetail['agent_members']
  participants: Array<{ id: string; name: string; status?: string | null }>
  chairId?: string
  unavailable: boolean
  canChange: boolean
  disabled: boolean
  /** Sending waits meanwhile, so a message never goes to the chair being replaced. */
  onSaving: (saving: boolean) => void
  onChanged: () => Promise<unknown>
}) {
  const { t } = useAppTranslation()
  const scope = useConversationScope()
  const activeScope = useRef(scope)
  activeScope.current = scope
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [saving, setSaving] = useState(false)
  const options = participants.filter(agent => agent.status === 'active').map(agent => ({ value: agent.id, label: agent.name }))
  const name = participants.find(agent => agent.id === chairId)?.name
  const lost = unavailable || !name
  const current = () => mounted.current && !scope.signal?.aborted && activeScope.current === scope

  async function change(next: string) {
    setSaving(true)
    onSaving(true)
    try {
      const request = chairRequest(members, (await sessionsApi.executionContext(sessionId, scope)).summary, next)
      if (!current()) return
      if (!request) throw new Error(t('conversation_ui.participants.unavailable'))
      await sessionsApi.initializeExecution(sessionId, request, scope)
      if (!current()) return
      window.dispatchEvent(new CustomEvent('conversation-settings-saved', { detail: { sessionId, spaceId: scope.spaceId } }))
      toast.success(t('conversation_ui.participants.chair_changed', { name: options.find(option => option.value === next)?.label }))
      await onChanged()
    } catch (error) {
      if (current()) toast.error((error as { status?: number }).status === 409 ? t('conversation_ui.participants.chair_busy') : errMsg(error))
    } finally {
      onSaving(false)
      if (mounted.current) setSaving(false)
    }
  }

  return <div className="min-w-0">
    {lost && <p className="text-xs text-muted-foreground">{t('conversation_ui.participants.chair_unavailable')}</p>}
    {canChange && options.some(option => option.value !== chairId)
      ? <ConversationChairSelect value={lost ? '' : chairId!} options={options} disabled={disabled || saving} onChange={next => void change(next)} />
      : !lost && <p className="truncate text-xs text-muted-foreground">{t('conversation_ui.participants.chair', { name })}</p>}
  </div>
}
