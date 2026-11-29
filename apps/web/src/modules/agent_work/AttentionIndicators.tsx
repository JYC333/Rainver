import { useAppTranslation } from '../../i18n'
import { formatNumber } from '../../i18n/format'
import { Badge, type BadgeProps } from '../../components/ui/badge'
import { useAttention, useAttentionState, useOptionalAttention } from './AgentAttentionProvider'

export function AttentionBadge({ compact = false, dot = false }: { compact?: boolean; dot?: boolean }) { return useOptionalAttention() ? <BadgeContent compact={compact} dot={dot} /> : null }
function BadgeContent({ compact, dot }: { compact: boolean; dot: boolean }) {
  const state = useAttentionState(); const { t } = useAppTranslation()
  if (dot) return state.unread > 0 || state.needsYou > 0
    ? <span className="absolute -right-1 -top-1 size-2 rounded-full bg-destructive ring-2 ring-card" role="status" aria-label={t('agent_work.badge', { unread: formatNumber(state.unread), needs: formatNumber(state.needsYou) })} />
    : null
  return <span className={`${compact ? 'absolute -right-2 -top-1' : 'ml-1'} rounded bg-primary/10 px-1 text-[10px]`} role="status" title={t(`agent_work.freshness.${state.freshness}`)} aria-label={t('agent_work.badge', { unread: formatNumber(state.unread), needs: formatNumber(state.needsYou) })}>
    {formatNumber(state.needsYou)} / {formatNumber(state.unread)}
  </span>
}
const FRESHNESS_VARIANT: Record<string, BadgeProps['variant']> = {
  live: 'success', connecting: 'muted', snapshot: 'warning', stale: 'warning', offline: 'warning', denied: 'destructive',
}
/** Connection freshness and refused delivery stay visible while delivery settings are collapsed. */
export function AttentionStatus() {
  const { deliveryLimited } = useAttention()
  const state = useAttentionState(); const { t } = useAppTranslation()
  return <>
    <Badge role="status" variant={FRESHNESS_VARIANT[state.freshness] ?? 'muted'}>{t(`agent_work.freshness.${state.freshness}`)}</Badge>
    {deliveryLimited && <Badge role="status" variant="destructive">{t('agent_work.delivery_limited')}</Badge>}
  </>
}
/** Delivery settings; pair with AttentionStatus where freshness must stay visible. */
export function AttentionControls({ status = true }: { status?: boolean }) {
  const { delivery, sound, desktop, soundPending, enableSound, enableDesktop } = useAttention()
  const { t } = useAppTranslation()
  const available = Boolean(delivery?.supported && delivery.leader)
  return <div className="flex flex-col items-start gap-2 text-xs text-muted-foreground">
    {status && <AttentionStatus />}
    <span>{t(!delivery?.supported ? 'agent_work.coordination_limited' : delivery.leader ? 'agent_work.delivery_here' : 'agent_work.delivery_elsewhere')}</span>
    <label className="flex w-full items-center gap-2 rounded px-2 py-1.5 hover:bg-muted"><input type="checkbox" className="accent-primary" checked={sound} disabled={!available} onChange={() => void enableSound()} />{t('agent_work.enable_sound')}</label>
    <label className="flex w-full items-center gap-2 rounded px-2 py-1.5 hover:bg-muted"><input type="checkbox" className="accent-primary" checked={desktop} disabled={!available} onChange={() => void enableDesktop()} />{t('agent_work.enable_desktop')}</label>
    {soundPending && <span>{t('agent_work.sound_pending')}</span>}
    <span>{t('agent_work.background_limit')}</span>
  </div>
}
