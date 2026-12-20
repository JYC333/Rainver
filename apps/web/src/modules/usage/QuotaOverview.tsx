import { useCallback, useEffect, useState } from 'react'
import { useSpace } from '../../contexts/SpaceContext'
import type { PlanLinks } from './copyKey'
import { RefreshCw } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import ApiPlanUsagePanel from './ApiPlanUsagePanel'
import SubscriptionQuotaPanel from './SubscriptionQuotaPanel'

export default function QuotaOverview() {
  const { t } = useAppTranslation()
  const [refreshKey, setRefreshKey] = useState(0)
  const [cliBusy, setCliBusy] = useState(true)
  const [apiBusy, setApiBusy] = useState(true)
  const busy = cliBusy || apiBusy
  const [refreshingAll, setRefreshingAll] = useState(false)
  const { activeSpaceId } = useSpace()
  /** Links read by the API plan section, shown beside the CLI copies; another Space's are never shown. */
  const [planLinks, setPlanLinks] = useState<{ scope: string | null; links: PlanLinks }>({ scope: null, links: {} })
  const onPlanLinks = useCallback((scope: string | null, links: PlanLinks) => setPlanLinks({ scope, links }), [])
  useEffect(() => { if (!busy) setRefreshingAll(false) }, [busy])
  return <div className="space-y-8">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground">{t('quota_refresh.description')}</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        setRefreshingAll(true); setCliBusy(true); setApiBusy(true); setRefreshKey(value => value + 1)
      }}><RefreshCw className={refreshingAll ? 'size-3.5 animate-spin' : 'size-3.5'} />{t(refreshingAll ? 'quota_refresh.refreshing' : 'quota_refresh.all')}</Button>
    </div>
    <SubscriptionQuotaPanel refreshKey={refreshKey} onBusyChange={setCliBusy} planLinks={planLinks.scope === activeSpaceId ? planLinks.links : {}} />
    <ApiPlanUsagePanel refreshKey={refreshKey} onBusyChange={setApiBusy} onPlanLinks={onPlanLinks} />
  </div>
}
