import {SourceDispatchNotice} from './SourceDispatchNotice'
import {readingGoalPath} from './sourceGoalNavigation'
import { SpaceLink as ReadingLink } from '../../core/spaceNav'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { BookOpen, Globe2, KeyRound, Pause, Play, Plus, RefreshCw, Rss, Search, SlidersHorizontal, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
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
  status: 'active' | 'paused' | 'mixed'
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

function monitorDescription(channel: SourceChannel): string {
  return sourceQueryText(channel)
}

function formatTimestamp(value: string | null): string {
  return value ? new Date(value).toLocaleString() : 'Not yet scanned'
}

function groupSources(channels: SourceChannel[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>()
  for (const channel of channels) {
    // The source reads as running or not; archived monitors count as stopped
    // for the whole, the same way whichever monitor comes first.
    const status = channel.status === 'active' ? 'active' : 'paused'
    const existing = groups.get(channel.source_connection_id)
    if (existing) {
      existing.monitors.push(channel)
      existing.status = existing.status === 'mixed' || existing.status !== status
        ? 'mixed'
        : existing.status
      continue
    }
    groups.set(channel.source_connection_id, {
      id: channel.source_connection_id,
      name: channel.source_name,
      provider: channel.provider,
      monitors: [channel],
      status,
    })
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function statusLabel(status: SourceGroup['status'] | SourceChannel['status']) {
  if (status === 'active') return 'Running'
  if (status === 'paused') return 'Paused'
  if (status === 'mixed') return 'Mixed'
  return 'Archived'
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
  const [loading, setLoading] = useState(true)
  const [followedError, setFollowedError] = useState<string | null>(null)
  const { t } = useAppTranslation()

  const loadVersion = useRef(0)
  const mounted = useRef(false)
  const accessVersion = useRef(0)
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
    let refused = false
    setLoading(true)
    // The followed list is its own request: if it fails, the rest of the page
    // still shows, with a note where the list would be.
    setFollowedError(null)
    void sourcesApi.followed()
      .then(rows => { if (isCurrent() && !refused) setFollowed(rows) })
      .catch(error => { if (isCurrent() && !refused) setFollowedError(errMsg(error)) })
    try {
      const [providerRows, channelRows, recommendationRows] = await Promise.all([
        sourcesApi.providers(),
        sourcesApi.channels(),
        sourcesApi.recommendations(),
      ])
      if (!isCurrent()) return
      setProviders(providerRows)
      setChannels(channelRows)
      setRecommendations(recommendationRows)
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
        refused = true
        clearLists()
      }
      toast.error(errMsg(error))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [activeSpaceId, clearLists])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
      loadVersion.current++
    }
  }, [load])

  const sourceGroups = useMemo(() => groupSources(channels), [channels])
  const visibleSources = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return sourceGroups.filter(source => {
      if (providerFilter && source.provider.key !== providerFilter) return false
      if (!needle) return true
      const text = [source.name, source.provider.display_name ?? '', ...source.monitors.flatMap(monitor => [monitor.name, monitorDescription(monitor)])].join(' ')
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
      const job = await sourcesApi.scanChannel(monitor.id)
      const dispatch = await sourcesApi.runJob(job.id)
      if (!isCurrent()) return
      toast.success(t(dispatch.status === 'pending' ? 'sources_ui.dispatch.queued' : 'sources_ui.dispatch.ended'))
      await load()
    })
  }

  function toggle(monitor: SourceChannel) {
    return runAction(monitor.id, async isCurrent => {
      await sourcesApi.updateChannel(monitor.id, { status: monitor.status === 'active' ? 'paused' : 'active' })
      if (isCurrent()) await load()
    })
  }

  function setFollowing(channel: FollowedSourceChannel, status: 'subscribed' | 'muted') {
    return runAction(channel.id, async isCurrent => {
      await sourcesApi.setChannelSubscription(channel.id, status)
      if (!isCurrent()) return
      setFollowed(current => current.map(item => item.id === channel.id ? { ...item, subscription_status: status } : item))
      toast.success(status === 'muted' ? t('sources_ui.followed.left_toast') : t('sources_ui.followed.rejoined_toast'))
    })
  }

  function decideRecommendation(recommendation: SourceRecommendation, decision: 'subscribed' | 'dismissed' | 'muted') {
    return runAction(recommendation.id, async isCurrent => {
      await sourcesApi.decideRecommendation(recommendation.id, decision)
      if (!isCurrent()) return
      setRecommendations(current => current.filter(item => item.id !== recommendation.id))
      if (decision === 'subscribed') {
        setFollowed(current => [{ ...recommendation, subscription_status: 'subscribed' as const }, ...current.filter(item => item.id !== recommendation.id)])
      }
      toast.success(decision === 'subscribed' ? 'Source followed' : decision === 'muted' ? 'Source recommendation muted' : 'Recommendation dismissed')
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
          <Button variant="outline" onClick={() => void load()} disabled={loading}><RefreshCw className="size-4 mr-2" />Refresh</Button>
          <Button variant="outline" asChild><ReadingLink to="/sources/access"><KeyRound className="size-4 mr-2" aria-hidden="true" />{t('gmail_ui.entry')}</ReadingLink></Button>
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

      {recommendations.length > 0 && (
        <section className="space-y-3 rounded-lg border border-accent bg-accent/20 p-4" aria-label="Source recommendations">
          <div className="flex items-start gap-2">
            <Sparkles className="mt-0.5 size-4 text-accent-foreground" />
            <div>
              <h2 className="font-medium">Sources to broaden your coverage</h2>
              <p className="text-xs text-muted-foreground">These remain suggestions until you choose to follow them.</p>
            </div>
          </div>
          <div className="space-y-2">
            {recommendations.map(recommendation => {
              const busy = busyActions.has(recommendation.id)
              return (
                <div key={recommendation.id} className="flex flex-col gap-3 rounded-md border bg-card p-3 md:flex-row md:items-center md:justify-between">
                  <div>
                    <p className="font-medium">{recommendation.source_name} · {recommendation.name}</p>
                    <p className="text-xs text-muted-foreground">{recommendation.recommendation_message ?? 'Recommended from outside your current subscriptions.'}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => void decideRecommendation(recommendation, 'subscribed')} disabled={busy}>Follow</Button>
                    <Button size="sm" variant="outline" onClick={() => void decideRecommendation(recommendation, 'dismissed')} disabled={busy}>Not now</Button>
                    <Button size="sm" variant="ghost" onClick={() => void decideRecommendation(recommendation, 'muted')} disabled={busy}>Mute</Button>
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

      {channels.length === 0 && !loading ? (
        <EmptyState title={t('sourceGoals.question')} description={t('sourceGoals.examples')} action={<Button onClick={() => navigate(readingGoalPath(null,'new'))}><Plus className="size-4 mr-2" />{t('sourceGoals.begin')}</Button>} />
      ) : visibleSources.length === 0 && !loading ? (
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
                      <Badge variant="muted">{statusLabel(source.status)}</Badge>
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
                          <Badge variant="muted">{statusLabel(monitor.status)}</Badge>
                        </div>
                        <p className="mt-1 truncate text-sm text-muted-foreground">{monitorDescription(monitor)}</p>
                        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span>{monitorKindLabel(monitor)}</span>
                          <span>{monitor.fetch_frequency === 'manual' ? 'Manual updates' : `Updates ${monitor.fetch_frequency}`}</span>
                          <span>Last scan: {formatTimestamp(monitor.scan_state.last_run_at)}</span>
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        {monitor.goal_id&&<Button size="sm" variant="outline" onClick={()=>navigate(readingGoalPath(monitor.project_id,monitor.goal_id!))}>{t('sourceGoals.ownerControl')}</Button>}
                        <Button variant="outline" size="sm" onClick={() => void toggle(monitor)} disabled={busy||!!monitor.goal_id}>{monitor.status === 'active' ? <Pause className="size-4" /> : <Play className="size-4" />}{monitor.status === 'active' ? 'Pause' : 'Resume'}</Button>
                        <Button variant="outline" size="sm" onClick={() => void scan(monitor)} disabled={busy||!!monitor.goal_id}><RefreshCw className="size-4 mr-1" />Scan now</Button>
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
