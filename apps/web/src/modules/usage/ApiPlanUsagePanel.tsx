import { installationText } from '../../lib/installationText'
import { QuotaProgress, quotaTiming, useQuotaClock } from './QuotaProgress'
import { useEffect, useRef, useState } from 'react'
import type { ApiPlanUsageCliCopy, ApiPlanUsageList, ApiPlanUsageProvider, ApiPlanUsageSnapshot } from '@rainver/protocol'
import { RefreshCw } from 'lucide-react'
import { providersApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatNumber } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { SpaceLink } from '../../core/spaceNav'
import { runLimited } from './limited'
import { CliPlanLinks } from './CliPlanLinks'
import { copyKey, type PlanLinks } from './copyKey'

/** The CLI section's view of the links: only linked or unavailable copies, by `copyKey`. */
function planLinksOf(result: ApiPlanUsageList): PlanLinks {
  return Object.fromEntries((result.cli_copies ?? []).flatMap((copy): Array<[string, PlanLinks[string]]> => {
    if (copy.state === 'unavailable') return [[copyKey(copy), null]]
    const plan = copy.state === 'linked' ? result.items.find(item => item.provider_id === copy.provider_id) : undefined
    return plan ? [[copyKey(copy), { provider_id: plan.provider_id, name: plan.name }]] : []
  }))
}

export default function ApiPlanUsagePanel({ refreshKey = 0, onBusyChange, onPlanLinks }: { refreshKey?: number; onBusyChange?: (busy: boolean) => void; onPlanLinks?: (scope: string | null, links: PlanLinks) => void }) {
  const { activeSpaceId } = useSpace()
  const { t } = useAppTranslation()
  const now = useQuotaClock()
  const generation = useRef(0)
  const currentScope = useRef(activeSpaceId)
  currentScope.current = activeSpaceId
  const [state, setState] = useState<{ scope: string | null; items: ApiPlanUsageProvider[]; copies: ApiPlanUsageCliCopy[]; loading: boolean; failed: boolean }>({ scope: activeSpaceId, items: [], copies: [], loading: true, failed: false })
  const [snapshots, setSnapshots] = useState<Record<string, ApiPlanUsageSnapshot>>({})
  const [errors, setErrors] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState<string | null>(null)
  /**
   * Every list read (entry, reload, refresh all, after a link write) takes the
   * next number; only the newest one is adopted, so a read that left before a
   * link write and returns after it never replaces the read made after it.
   */
  const listRead = useRef(0)
  /** The one link write in flight, or the copy whose last write failed, in the Space it was made in. */
  const [link, setLink] = useState<{ scope: string | null; key: string; phase: 'saving' | 'failed' } | null>(null)
  const linkWriting = useRef(false)
  /** Providers whose query of the current refresh has not settled; finished cards stop spinning. */
  const [unsettled, setUnsettled] = useState<ReadonlySet<string>>(new Set())
  const settle = (id: string) => setUnsettled(previous => { const next = new Set(previous); next.delete(id); return next })
  async function load() {
    const mine = ++generation.current, scope = activeSpaceId, read = ++listRead.current
    // Another Space's connections and copies are cleared, never carried into this one.
    setState(previous => previous.scope === scope ? { ...previous, loading: true, failed: false } : { scope, items: [], copies: [], loading: true, failed: false })
    setErrors({}); setBusy(null); setUnsettled(new Set())
    try {
      const result = await providersApi.planUsageProviders()
      if (mine !== generation.current || currentScope.current !== scope) return
      if (read === listRead.current) adopt(scope, result)
      setBusy('all'); setUnsettled(new Set(result.items.map(item => item.provider_id)))
      try {
        // Bounded fan-out: a slow vendor delays its own card, not every one behind it.
        await runLimited(result.items, 3, provider => query(provider.provider_id, mine, scope),
          () => mine !== generation.current || currentScope.current !== scope)
      } finally { if (mine === generation.current && currentScope.current === scope) { setBusy(null); setUnsettled(new Set()) } }
    } catch {
      if (mine === generation.current && currentScope.current === scope && read === listRead.current) {
        setSnapshots({}); setState({ scope, items: [], copies: [], loading: false, failed: true }); onPlanLinks?.(scope, {})
      }
    }
  }
  /** Adopts one list read: readings of connections no longer listed are dropped, never moved. */
  function adopt(scope: string | null, result: ApiPlanUsageList) {
    setState({ scope, items: result.items, copies: result.cli_copies ?? [], loading: false, failed: false })
    setSnapshots(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => result.items.some(item => item.provider_id === id))))
    onPlanLinks?.(scope, planLinksOf(result))
  }
  /** After a link change: read the list again without asking any vendor. */
  async function reread(scope: string | null) {
    const read = ++listRead.current
    try {
      const result = await providersApi.planUsageProviders()
      if (read === listRead.current && currentScope.current === scope) adopt(scope, result)
    } catch {
      if (read === listRead.current && currentScope.current === scope) { setSnapshots({}); setState({ scope, items: [], copies: [], loading: false, failed: true }); onPlanLinks?.(scope, {}) }
    }
  }
  /** One link write at a time; while it runs the panel reports busy, so no reload or refresh starts behind it. */
  async function saveLink(copy: ApiPlanUsageCliCopy, providerId: string | null) {
    if (linkWriting.current) return
    const scope = activeSpaceId, key = copyKey(copy)
    linkWriting.current = true; setLink({ scope, key, phase: 'saving' })
    let ok = false
    try {
      if (providerId === null) await providersApi.unlinkPlanUsage(copy)
      else await providersApi.linkPlanUsage(copy, providerId)
      ok = true
      // Read in the Space the write was made in; a read for another Space is discarded.
      if (currentScope.current === scope) await reread(scope)
    } catch { /* shown below */ } finally {
      linkWriting.current = false
      setLink(ok || currentScope.current !== scope ? null : { scope, key, phase: 'failed' })
    }
  }
  useEffect(() => { setSnapshots({}); onPlanLinks?.(activeSpaceId, {}) }, [activeSpaceId])
  useEffect(() => { void load(); return () => { generation.current++ } }, [activeSpaceId, refreshKey])
  const linkSaving = link?.phase === 'saving'
  useEffect(() => { onBusyChange?.(state.loading || busy !== null || linkSaving) }, [state.loading, busy, linkSaving, onBusyChange])
  useEffect(() => () => onBusyChange?.(false), [onBusyChange])
  async function query(id: string, mine: number, scope: string | null) {
    setErrors(previous => ({ ...previous, [id]: false }))
    try {
      const snapshot = await providersApi.refreshPlanUsage(id)
      if (mine === generation.current && currentScope.current === scope) setSnapshots(previous => ({ ...previous, [id]: snapshot }))
    } catch {
      if (mine === generation.current && currentScope.current === scope) {
        // An authorization failure must clear the previous reading too.
        setSnapshots(previous => { const next = { ...previous }; delete next[id]; return next })
        setErrors(previous => ({ ...previous, [id]: true }))
      }
    } finally {
      if (mine === generation.current && currentScope.current === scope) settle(id)
    }
  }
  async function refresh(id: string) {
    if (busy || state.loading || linkWriting.current) return
    const mine = generation.current, scope = activeSpaceId
    setBusy(id); setUnsettled(new Set([id]))
    try { await query(id, mine, scope) }
    finally { if (mine === generation.current && currentScope.current === scope) setBusy(null) }
  }
  const items = state.scope === activeSpaceId ? state.items : []
  const copies = state.scope === activeSpaceId ? state.copies : []
  return <section className="space-y-4" aria-label={t('api_plan_usage.title')}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-xl font-semibold">{t('api_plan_usage.title')}</h2><p className="mt-1 text-sm text-muted-foreground">{t('api_plan_usage.description')}</p></div>
      <Button size="sm" variant="outline" disabled={state.loading || busy !== null || linkSaving} onClick={() => void load()}>{t('api_plan_usage.reload')}</Button>
    </div>
    {state.loading && <p role="status" className="text-sm text-muted-foreground">{t('subscription_usage.loading')}</p>}
    {state.failed && <p role="alert" className="text-sm text-destructive">{t('api_plan_usage.load_failed')}</p>}
    {!state.loading && !state.failed && !items.length && <p className="text-sm text-muted-foreground">{t('api_plan_usage.empty')}</p>}
    <div className="grid gap-4 lg:grid-cols-2">{items.map(provider => {
      const snapshot = state.scope === activeSpaceId ? snapshots[provider.provider_id] : undefined
      const shared = copies.filter(copy => copy.state === 'linked' && copy.provider_id === provider.provider_id)
      return <Card key={provider.provider_id} id={`api-plan-${provider.provider_id}`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle className="min-w-0 break-words text-sm normal-case tracking-normal [overflow-wrap:anywhere]">{provider.name}</CardTitle>
          <Button size="sm" variant="outline" disabled={state.loading || busy !== null || linkSaving} onClick={() => void refresh(provider.provider_id)}><RefreshCw className={unsettled.has(provider.provider_id) ? 'size-3.5 animate-spin' : 'size-3.5'} />{t('subscription_usage.refresh')}</Button>
        </div>
        {provider.vendor !== 'minimax' && <p className="mt-2 text-xs text-muted-foreground">{t('api_plan_usage.unverified')}</p>}
        {errors[provider.provider_id] && <p role="alert" className="mt-3 text-sm text-destructive">{t('api_plan_usage.query_failed')}</p>}
        {!snapshot && !errors[provider.provider_id] && <p className="mt-3 text-sm text-muted-foreground">{t(unsettled.has(provider.provider_id) ? 'quota_refresh.refreshing' : 'api_plan_usage.not_queried')}</p>}
        {snapshot && <div className="my-4 space-y-4">{snapshot.windows.map(window => <div key={window.id} className="space-y-1.5">
          <div className="flex justify-between gap-3 text-sm"><span className="min-w-0 break-words">{window.label}</span><span className="shrink-0 tabular-nums">{t('subscription_usage.used', { percent: formatNumber(window.used_pct, { maximumFractionDigits: 1 }) })}</span></div>
          <QuotaProgress label={window.label} used={window.used_pct} timing={quotaTiming(window.id, window.resets_at, now, window.label)} />
        </div>)}<p className="text-xs text-muted-foreground">{t('subscription_usage.checked', { time: formatDateTime(snapshot.checked_at) })}</p></div>}
        {shared.length > 0 && <div className="mt-3 border-t pt-3 text-xs">
          <p className="text-muted-foreground">{t('cli_plan_links.shared', { count: shared.length })}</p>
          <ul className="mt-1 space-y-1">{shared.map(copy => <li key={copyKey(copy)} className="break-words [overflow-wrap:anywhere]">{copy.host_name} · {copy.runtime_name} · {installationText(copy.installation, copy.account_label)}</li>)}</ul>
        </div>}
      </Card>
    })}</div>
    {!state.failed && <CliPlanLinks copies={copies} items={items} disabled={state.loading || linkSaving}
      saving={link?.scope === activeSpaceId && link.phase === 'saving' ? link.key : null}
      failed={link?.scope === activeSpaceId && link.phase === 'failed' ? link.key : null} onChoose={(copy, id) => void saveLink(copy, id)} />}
    <Button asChild size="sm" variant="ghost"><SpaceLink to="/providers">{t('api_plan_usage.manage')}</SpaceLink></Button>
  </section>
}
