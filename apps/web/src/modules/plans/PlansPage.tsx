import { useCallback, useEffect, useRef, useState } from 'react'
import { ListTree, RefreshCw } from 'lucide-react'
import type { AllSpacesSource } from '@rainver/protocol'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { useAppTranslation } from '../../i18n'
import { allSpacesApi, plansApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink as Link } from '../../core/spaceNav'
import { errMsg } from '../../lib/utils'
import type { PlanSummary } from '../../types/api'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { EmptyState } from '../../components/ui/empty-state'
import { Skeleton } from '../../components/ui/skeleton'

const PAGE_SIZE = 100

function fmt(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString() : '—'
}

function PlanCard({ plan, showSpace }: { plan: PlanSummary; showSpace: boolean }) {
  return (
    <Card className="mb-0 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link spaceId={plan.space_id} to={`/plans/${plan.id}`} className="font-medium hover:underline">{plan.name}</Link>
          <p className="mt-1 text-xs text-muted-foreground line-clamp-2">{plan.description ?? 'No description'}</p>
        </div>
        <StatusBadge status={plan.status} />
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {showSpace && <SpaceBadge spaceId={plan.space_id} />}
        <Link spaceId={plan.space_id} to={`/tasks/${plan.source_task_id}`}><Badge variant="outline">Source task</Badge></Link>
        {plan.current_version && <Badge variant="outline">v{plan.current_version.version ?? '—'}</Badge>}
        {plan.current_version && <Badge variant="secondary">{plan.current_version.node_count ?? 0} nodes</Badge>}
        {plan.current_version && <Badge variant="muted">{plan.current_version.status ?? 'unknown'}</Badge>}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">Updated {fmt(plan.updated_at)}</p>
    </Card>
  )
}

export default function PlansPage() {
  const { activeSpaceId, activeSpaceName, userId } = useSpace()
  return <SpacePlans key={JSON.stringify([activeSpaceId, userId])} activeSpaceId={activeSpaceId} activeSpaceName={activeSpaceName} />
}

function SpacePlans({ activeSpaceId, activeSpaceName }: Pick<ReturnType<typeof useSpace>, 'activeSpaceId' | 'activeSpaceName'>) {
  const { t } = useAppTranslation()
  const requestVersion = useRef(0)
  const [sources, setSources] = useState<AllSpacesSource[]>()
  const [plans, setPlans] = useState<PlanSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)

  const load = useCallback(async (offset = 0) => {
    const request = ++requestVersion.current
    const append = offset > 0
    setLoading(!append)
    setLoadingMore(append)
    setError(null)
    setMoreError(null)
    if (!append) setNextOffset(null)
    try {
      const result = activeSpaceId
        ? await plansApi.list({ limit: PAGE_SIZE + 1, offset }, { spaceId: activeSpaceId })
        : await allSpacesApi.list<PlanSummary>('plans', { limit: PAGE_SIZE, offset })
      if (request !== requestVersion.current) return
      const page = Array.isArray(result) ? result.slice(0, PAGE_SIZE) : result.items
      setSources(Array.isArray(result) ? undefined : result.spaces)
      setPlans(previous => append
        ? Array.from(new Map([...previous, ...page].map(plan => [plan.id, plan])).values())
        : page)
      setNextOffset((Array.isArray(result) ? result.length > PAGE_SIZE : result.has_more) ? offset + PAGE_SIZE : null)
    } catch (err) {
      if (request !== requestVersion.current) return
      if (append) setMoreError(errMsg(err))
      else {
        setError(errMsg(err))
        setPlans([])
      }
    } finally {
      if (request === requestVersion.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [activeSpaceId])

  useEffect(() => {
    void load()
    return () => { requestVersion.current++ }
  }, [load])

  return (
    <div className="max-w-6xl space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="flex items-center gap-3">
          <div className="flex size-11 items-center justify-center rounded-xl border border-primary/35 bg-primary/10"><ListTree className="size-5 text-accent-foreground" /></div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Agent Plans</h1>
            <p className="text-sm text-muted-foreground">Plans are generated by an Agent from a source Task and reviewed here.</p>
            <p className="text-xs text-muted-foreground">{t('space.viewing', { name: activeSpaceId ? activeSpaceName ?? activeSpaceId : t('space.all') })}</p>
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}><RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} /> Refresh</Button>
      </div>
      {!loading && error === null && <PartialSpacesNotice sources={sources} onRetry={() => void load()} />}
      {loading ? (
        <div className="mt-4 space-y-3"><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>
      ) : error !== null ? (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>Could not load Agent plans: {error}</p>
          <Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button>
        </div>
      ) : plans.length === 0 ? (
        <EmptyState title="No Agent plans yet" description="Open a source Task and choose Ask Agent to plan. Plans appear here after the Agent proposes them." />
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-2">{plans.map(plan => <PlanCard key={plan.id} plan={plan} showSpace={!activeSpaceId} />)}</div>
          {moreError && <p role="alert" className="text-sm text-destructive">Could not load more plans: {moreError}</p>}
          {nextOffset !== null && (
            <Button variant="outline" disabled={loadingMore} onClick={() => void load(nextOffset)}>
              {loadingMore ? 'Loading more plans…' : moreError ? 'Retry loading more plans' : 'Load more plans'}
            </Button>
          )}
        </>
      )}
    </div>
  )
}
