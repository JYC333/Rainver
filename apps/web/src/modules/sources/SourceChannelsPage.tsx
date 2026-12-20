import { isSourceConnectionUnavailable, monitorFrequencyLabel, monitorLastScanLabel, sourceStatus, sourceStatusLabel } from './sourcePageModel'
import {SourceDispatchNotice} from './SourceDispatchNotice'
import {readingGoalPath} from './sourceGoalNavigation'
import { SpaceLink as ReadingLink } from '../../core/spaceNav'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { BookOpen, Globe2, KeyRound, Pause, Play, Plus, RefreshCw, Rss, Search, SlidersHorizontal, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { scanSourceMonitor } from './scanSourceMonitor'
import { ApiRequestError, sourcesApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { EmptyState } from '../../components/ui/empty-state'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import {useSpaceNavigate} from '../../core/spaceNav'
import { sourceQueryText } from './sourceQueryText'
import type { FollowedSourceChannel, SourceChannel, SourceProvider, SourceRecommendation } from '../../types/api'
import { useAppTranslation } from '../../i18n'

interface SourceGroup {
  id: string
  name: string
  provider: SourceChannel['provider']
  monitors: SourceChannel[]
}

function monitorKindLabel(channel: Pick<SourceChannel, 'channel_type'>): string {
  switch (channel.channel_type) {
    case 'search': return 'Academic search'
    case 'feed': return 'Feed subscription'
    case 'web_page': return 'Web page monitor'
    case 'custom_source': return 'Custom monitor'
    default: return 'Monitor'
  }
}

function sourceIcon(channel: Pick<SourceChannel, 'channel_type'>) {
  switch (channel.channel_type) {
    case 'search': return <BookOpen className="size-4" />
    case 'feed': return <Rss className="size-4" />
    case 'web_page': return <Globe2 className="size-4" />
    default: return <Search className="size-4" />
  }
}

function compareMonitorUpdates(a: SourceChannel, b: SourceChannel) {
  return String(a.updated_at ?? '').localeCompare(String(b.updated_at ?? ''))
}

function latestMonitor(row: SourceChannel, updated?: SourceChannel) {
  if (!updated) return row
  const order = compareMonitorUpdates(updated, row)
  if (order !== 0) return order > 0 ? updated : row

  const lastRun = row.scan_state.last_run_at
  const updatedLastRun = updated.scan_state.last_run_at
  if (lastRun && (!updatedLastRun || Date.parse(lastRun) > Date.parse(updatedLastRun))) {
    return { ...updated, scan_state: { ...updated.scan_state, last_run_at: lastRun } }
  }
  return updated
}

function sortMonitorsByUpdate(channels: SourceChannel[]) {
  return channels.sort((a, b) =>
    compareMonitorUpdates(b, a) || b.id.localeCompare(a.id),
  )
}

function groupSources(channels: SourceChannel[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>()
  for (const channel of channels) {
    const existing = groups.get(channel.source_connection_id)
    if (existing) {
      existing.monitors.push(channel)
      continue
    }
    groups.set(channel.source_connection_id, {
      id: channel.source_connection_id,
      name: channel.source_name,
      provider: channel.provider,
      monitors: [channel],
    })
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Sources are origins; query and scheduling rules are shown as nested monitors. */
export default function SourceChannelsPage() {
  const { activeSpaceId, userId } = useSpace()
  return <ScopedSourceChannels key={`${activeSpaceId}:${userId}`} />
}

function ScopedSourceChannels() {
  const navigate=useSpaceNavigate()
  const { activeSpaceId } = useSpace()
  const [providers, setProviders] = useState<SourceProvider[]>([])
  const [channels, setChannels] = useState<SourceChannel[]>([])
  const [recommendations, setRecommendations] = useState<SourceRecommendation[]>([])
  const [followed, setFollowed] = useState<FollowedSourceChannel[]>([])
  const [providerFilter, setProviderFilter] = useState('')
  const [search, setSearch] = useState('')
  const pendingActions = useRef(new Set<string>())
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(() => new Set())
  const [loadingRecommendations, setLoadingRecommendations] = useState(true)
  const [recommendationError, setRecommendationError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [followedError, setFollowedError] = useState<string | null>(null)
  const { t } = useAppTranslation()

  const loadVersion = useRef(0)
  const mounted = useRef(false)
  const scanReads = useRef<AbortController | null>(null)
  const accessVersion = useRef(0)
  const monitorChanges = useRef(new Map<string, SourceChannel>())
  const followedChanges = useRef(new Map<string, FollowedSourceChannel>())
  const handledRecommendations = useRef(new Set<string>())
  const clearLists = useCallback(() => {
    accessVersion.current++
    setChannels([])
    setRecommendations([])
    setFollowed([])
  }, [])
  const load = useCallback(async () => {
    if (!mounted.current || !activeSpaceId) return
    const version = ++loadVersion.current
    const epoch = sessionEpoch()
    const isCurrent = () => version === loadVersion.current && epoch === sessionEpoch()
    const updatedMonitors = new Map<string, SourceChannel>()
    monitorChanges.current = updatedMonitors
    const changes = new Map<string, FollowedSourceChannel>()
    followedChanges.current = changes
    const handled = new Set<string>()
    handledRecommendations.current = handled
    let refused = false
    const canApplySupplementalLists = () => isCurrent() && !refused
    setLoading(true)
    // The followed list is its own request: if it fails, the rest of the page
    // still shows, with a note where the list would be.
    setFollowedError(null)
    void sourcesApi.followed()
      .then(rows => {
        if (!canApplySupplementalLists()) return
        setFollowed([...Array.from(changes.values()).reverse(), ...rows.filter(row => !changes.has(row.id))])
      })
      .catch(error => { if (canApplySupplementalLists()) setFollowedError(errMsg(error)) })
    function reportLoadError(error: unknown) {
      if (!isCurrent()) return
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
        refused = true
        clearLists()
        setRecommendationError(null)
      }
      setLoadError(errMsg(error))
      toast.error(errMsg(error))
    }

    setLoadError(null)
    setLoadingRecommendations(true)
    void sourcesApi.recommendations()
      .then(rows => {
        if (!canApplySupplementalLists()) return
        setRecommendationError(null)
        setRecommendations(rows.filter(row => !handled.has(row.id)))
      })
      .catch(error => {
        if (!canApplySupplementalLists()) return
        if (
          error instanceof TypeError ||
          error instanceof SyntaxError ||
          (error instanceof ApiRequestError && error.status >= 500 && error.status < 600)
        ) {
          setRecommendationError(errMsg(error))
          setRecommendations([])
        } else {
          reportLoadError(error)
        }
      })

      .finally(() => { if (isCurrent()) setLoadingRecommendations(false) })

    try {
      const [providerRows, channelRows] = await Promise.all([
        sourcesApi.providers(),
        sourcesApi.channels(),
      ])
      if (!isCurrent() || refused) return
      setProviders(providerRows)
      setChannels(updatedMonitors.size ? sortMonitorsByUpdate(channelRows.map(row => latestMonitor(row, updatedMonitors.get(row.id)))) : channelRows)
    } catch (error) {
      reportLoadError(error)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [activeSpaceId, clearLists])

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    scanReads.current = controller
    setLoadError(null)
    void load()
    return () => {
      mounted.current = false
      controller.abort()
      loadVersion.current++
    }
  }, [load])

  const sourceGroups = useMemo(() => groupSources(channels), [channels])
  const visibleSources = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return sourceGroups.filter(source => {
      if (providerFilter && source.provider.key !== providerFilter) return false
      if (!needle) return true
      const text = [source.name, source.provider.display_name ?? '', ...source.monitors.flatMap(monitor => [monitor.name, sourceQueryText(monitor)])].join(' ')
      return text.toLowerCase().includes(needle)
    })
  }, [providerFilter, search, sourceGroups])

  async function runAction(id: string, run: (isCurrent: () => boolean) => Promise<void>) {
    if (pendingActions.current.has(id)) return
    const epoch = sessionEpoch()
    const access = accessVersion.current
    const inScope = () => mounted.current && epoch === sessionEpoch()
    const isCurrent = () => inScope() && access === accessVersion.current
    pendingActions.current.add(id)
    setBusyActions(new Set(pendingActions.current))
    try {
      let needsRecheck = false
      await run(() => {
        const current = isCurrent()
        needsRecheck = !current && inScope()
        return current
      })
      if (needsRecheck && inScope()) await load()
    } catch (error) {
      if (!isCurrent()) return
      toast.error(errMsg(error))
      if (error instanceof ApiRequestError && [403, 404].includes(error.status)) {
        clearLists()
        await load()
      }
    } finally {
      pendingActions.current.delete(id)
      if (inScope()) setBusyActions(new Set(pendingActions.current))
    }
  }

  function scan(monitor: SourceChannel) {
    return runAction(monitor.id, async isCurrent => {
      const signal = scanReads.current?.signal
      await scanSourceMonitor(monitor, isCurrent, t, signal)
      if (!isCurrent() || signal?.aborted) return
      const rows = await sourcesApi.channels({ source_connection_id: monitor.source_connection_id }, { signal })
      if (!isCurrent() || signal?.aborted) return
      const updated = rows.find(row => row.id === monitor.id)
      if (!updated) return
      monitorChanges.current.set(monitor.id, updated)
      setChannels(current => current.map(row => row.id === monitor.id ? latestMonitor(row, updated) : row))
    })
  }

  function toggle(monitor: SourceChannel) {
    return runAction(monitor.id, async isCurrent => {
      const updated = await sourcesApi.updateChannel(monitor.id, { status: monitor.status === 'active' ? 'paused' : 'active' })
      if (!isCurrent()) return
      monitorChanges.current.set(monitor.id, updated)
      setChannels(current => sortMonitorsByUpdate(current.map(row => row.id === monitor.id ? latestMonitor(row, updated) : row)))
    })
  }

  function updateFollowed(channel: FollowedSourceChannel) {
    followedChanges.current.delete(channel.id)
    followedChanges.current.set(channel.id, channel)
    setFollowed(current => [channel, ...current.filter(item => item.id !== channel.id)])
  }

  function setFollowing(channel: FollowedSourceChannel, status: 'subscribed' | 'muted') {
    return runAction(channel.id, async isCurrent => {
      await sourcesApi.setChannelSubscription(channel.id, status)
      if (!isCurrent()) return
      updateFollowed({ ...channel, subscription_status: status })
      toast.success(status === 'muted' ? t('sources_ui.followed.left_toast') : t('sources_ui.followed.rejoined_toast'))
    })
  }

  function decideRecommendation(recommendation: SourceRecommendation, decision: 'subscribed' | 'dismissed' | 'muted') {
    return runAction(recommendation.id, async isCurrent => {
      await sourcesApi.decideRecommendation(recommendation.id, decision)
      if (!isCurrent()) return
      handledRecommendations.current.add(recommendation.id)
      setRecommendations(current => current.filter(item => item.id !== recommendation.id))
      if (decision !== 'dismissed') {
        updateFollowed({ ...recommendation, subscription_status: decision })
      }
      toast.success(t(`sources_ui.recommendations.${decision}`))
    })
  }

  if (!activeSpaceId) return <div className="p-6"><EmptyState title="No space selected" description="Select an operational space to manage sources." /></div>

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold">{t('monitoring.sourceManagement')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('monitoring.sourceManagementIntro')} <ReadingLink className="text-primary hover:underline" to="/library">{t('monitoring.backToReading')}</ReadingLink></p>
          <p className="text-sm text-muted-foreground">Manage external origins and the monitors that collect content from them.</p>
          <SourceDispatchNotice />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void load()} disabled={loading || (recommendationError !== null && loadingRecommendations)}><RefreshCw className="size-4 mr-2" />Refresh</Button>
          <Button variant="outline" asChild><ReadingLink to="/sources/access"><KeyRound className="size-4 mr-2" aria-hidden="true" />{t('sourceGoals.credentials')}</ReadingLink></Button>
          <Button onClick={() => navigate(readingGoalPath(null,'new'))}><Plus className="size-4 mr-2" />{t('sourceGoals.begin')}</Button>
        </div>
      </div>

      {followedError && (
        <p className="text-xs text-destructive" role="alert">{t('sources_ui.followed.load_failed', { message: followedError })}</p>
      )}

      {followed.length > 0 && (
        <section className="space-y-3 rounded-lg border p-4" aria-label={t('sources_ui.followed.region')}>
          <div>
            <h2 className="font-medium">{t('sources_ui.followed.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('sources_ui.followed.description')}</p>
          </div>
          <div className="space-y-2">
            {followed.map(channel => {
              const busy = busyActions.has(channel.id)
              const following = channel.subscription_status === 'subscribed'
              return (
                <div key={channel.id} className="flex flex-col gap-3 rounded-md border bg-card p-3 md:flex-row md:items-center md:justify-between">
                  <div>
                    <p className="font-medium">{channel.source_name} · {channel.name}</p>
                    <p className="text-xs text-muted-foreground">{following ? t('sources_ui.followed.following') : t('sources_ui.followed.left')}</p>
                  </div>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => void setFollowing(channel, following ? 'muted' : 'subscribed')}>
                    {following ? t('sources_ui.followed.leave') : t('sources_ui.followed.follow_again')}
                  </Button>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {recommendationError !== null && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
          {loadingRecommendations ? (
            <span role="status">{t('sources_ui.recommendations.refreshing')}</span>
          ) : (
            <span role="alert">{t('sources_ui.recommendations.load_failed', { message: recommendationError })}</span>
          )}
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading || loadingRecommendations}>{t('sources_ui.detail.retry')}</Button>
        </div>
      )}

      {recommendations.length > 0 && (
        <section className="space-y-3 rounded-lg border border-accent bg-accent/20 p-4" aria-label={t('sources_ui.recommendations.region')}>
          <div className="flex items-start gap-2">
            <Sparkles className="mt-0.5 size-4 text-accent-foreground" />
            <div>
              <h2 className="font-medium">{t('sources_ui.recommendations.title')}</h2>
              <p className="text-xs text-muted-foreground">{t('sources_ui.recommendations.description')}</p>
              <div role="status" className="text-xs text-muted-foreground">
                {loadingRecommendations ? t('sources_ui.recommendations.refreshing') : null}
              </div>
            </div>
          </div>
          <div className="space-y-2">
            {recommendations.map(recommendation => {
              const busy = busyActions.has(recommendation.id)
              return (
                <div key={recommendation.id} className="flex flex-col gap-3 rounded-md border bg-card p-3 md:flex-row md:items-center md:justify-between">
                  <div>
                    <p className="font-medium">{recommendation.source_name} · {recommendation.name}</p>
                    <p className="text-xs text-muted-foreground">{recommendation.recommendation_message ?? t('sources_ui.recommendations.fallback')}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => void decideRecommendation(recommendation, 'subscribed')} disabled={busy || loadingRecommendations}>{t('sources_ui.recommendations.follow')}</Button>
                    <Button size="sm" variant="outline" onClick={() => void decideRecommendation(recommendation, 'dismissed')} disabled={busy || loadingRecommendations}>{t('sources_ui.recommendations.dismiss')}</Button>
                    <Button size="sm" variant="ghost" onClick={() => void decideRecommendation(recommendation, 'muted')} disabled={busy || loadingRecommendations}>{t('sources_ui.recommendations.mute')}</Button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-64 flex-1 max-w-xl">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search sources or monitors" className="pl-8" />
        </div>
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><SlidersHorizontal className="size-4" /><Select options={[{ value: '', label: 'All platforms' }, ...providers.map(provider => ({ value: provider.provider_key, label: provider.display_name }))]} value={providerFilter} onChange={setProviderFilter} size="sm" ariaLabel="Filter sources by platform" /></div>
      </div>

      {loadError !== null && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm" role="alert">
          <span>{t('sources_ui.list.load_failed', { message: loadError })}</span>
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>{t('sources_ui.detail.retry')}</Button>
        </div>
      )}

      {channels.length === 0 && !loading && loadError === null ? (
        <EmptyState title={t('sourceGoals.question')} description={t('sourceGoals.examples')} action={<Button onClick={() => navigate(readingGoalPath(null,'new'))}><Plus className="size-4 mr-2" />{t('sourceGoals.begin')}</Button>} />
      ) : visibleSources.length === 0 && !loading && loadError === null ? (
        <EmptyState title="No matching sources" description="Try a different source, platform, or monitor name." />
      ) : (
        <div className="space-y-4">
          {visibleSources.map(source => (
            <div key={source.id} className="rounded-lg border bg-card p-4 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">{sourceIcon(source.monitors[0]!)}</span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Link className="font-medium hover:underline truncate" to={source.id}>{source.name}</Link>
                      <Badge variant="outline">{source.provider.display_name ?? source.provider.key ?? 'Provider'}</Badge>
                      <Badge variant="muted">{sourceStatusLabel(sourceStatus(source.monitors))}</Badge>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">{source.monitors.length} {source.monitors.length === 1 ? 'monitor' : 'monitors'} · {source.provider.display_name ?? source.provider.key ?? 'External source'}</p>
                  </div>
                </div>
                <Button variant="outline" size="sm" asChild><Link to={source.id}>Open source</Link></Button>
              </div>

              <div className="divide-y rounded-md border border-border">
                {source.monitors.map(monitor => {
                  const busy = busyActions.has(monitor.id)
                  return (
                    <div key={monitor.id} className="flex flex-col gap-3 p-3 lg:flex-row lg:items-center lg:justify-between">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium">{monitor.name}</span>
                          <Badge variant="muted">{sourceStatusLabel(monitor.status)}</Badge>
                        </div>
                        <p className="mt-1 truncate text-sm text-muted-foreground">{sourceQueryText(monitor)}</p>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span>{monitorKindLabel(monitor)}</span>
                          <span>{monitorFrequencyLabel(monitor.fetch_frequency, monitor.schedule_rule)}</span>
                          <span>Last scan: {monitorLastScanLabel(monitor.scan_state.last_run_at)}</span>
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        {monitor.goal_id&&<Button size="sm" variant="outline" onClick={()=>navigate(readingGoalPath(monitor.project_id,monitor.goal_id!))}>{t('sourceGoals.ownerControl')}</Button>}
                        <Button variant="outline" size="sm" onClick={() => void toggle(monitor)} disabled={isSourceConnectionUnavailable(monitor) || busy || !!monitor.goal_id}>{monitor.status === 'active' ? <Pause className="size-4" /> : <Play className="size-4" />}{monitor.status === 'active' ? 'Pause' : 'Resume'}</Button>
                        <Button variant="outline" size="sm" onClick={() => void scan(monitor)} disabled={monitor.status === 'archived' || isSourceConnectionUnavailable(monitor) || busy || !!monitor.goal_id}><RefreshCw className="size-4 mr-1" />Scan now</Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}


    </div>
  )
}
