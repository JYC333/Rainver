import { useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { FolderKanban, Newspaper, X } from 'lucide-react'
import { toast } from 'sonner'
import { activityApi, projectsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { ActivityInboxRecord, ActivityStatus, ActivitySourceType, Project } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { EmptyState } from '../../components/ui/empty-state'
import { ScopeBadge } from '../../components/ScopeBadge'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

type StatusFilter = ActivityStatus | 'all'
const STATUS_FILTERS: StatusFilter[] = ['all', 'raw', 'proposals_generated', 'processed', 'failed', 'archived']
const PAGE_SIZE = 50

const SOURCE_COLORS: Record<ActivitySourceType, string> = {
  user_capture: 'default',
  web_capture: 'secondary',
  file_import: 'secondary',
  chat_message: 'secondary',
  external_chat: 'secondary',
  run_event: 'muted',
  system_event: 'muted',
  operational_alert: 'muted',
  project_folder_event: 'muted',
  external_source: 'secondary',
  source: 'secondary',
}

interface BriefingPointer {
  connectionId: string
  date: string
  counts: { relevant: number; maybe: number; not_relevant: number }
  runCount: number
}

interface SourceRecommendationPointer {
  connectionId: string
  connectionName: string | null
}

interface ProjectSourceCollectionPointer {
  projectId: string
  date: string | null
}

interface AgentPersonaPointer {
  memoryId: string
  revision: boolean
}

function recordValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function briefingPointer(record: ActivityInboxRecord): BriefingPointer | null {
  const metadata = recordValue(record.metadata_json)
  const date = stringValue(metadata?.briefing_date)
  const connectionId = stringValue(metadata?.source_connection_id)
  if (!date || !connectionId) return null
  const counts = recordValue(metadata?.decision_counts)
  const runIds = Array.isArray(metadata?.post_processing_run_ids) ? metadata?.post_processing_run_ids : []
  return {
    connectionId,
    date,
    counts: {
      relevant: numberValue(counts?.relevant),
      maybe: numberValue(counts?.maybe),
      not_relevant: numberValue(counts?.not_relevant),
    },
    runCount: numberValue(metadata?.run_count) || runIds.length,
  }
}

function sourceRecommendationPointer(record: ActivityInboxRecord): SourceRecommendationPointer | null {
  const metadata = recordValue(record.metadata_json)
  const pointerType = stringValue(metadata?.pointer_type)
  const connectionId = stringValue(metadata?.source_connection_id)
  if (pointerType !== 'source_recommendation' || !connectionId) return null
  return { connectionId, connectionName: stringValue(metadata?.source_connection_name) }
}

function projectSourceCollectionPointer(record: ActivityInboxRecord): ProjectSourceCollectionPointer | null {
  const metadata = recordValue(record.metadata_json)
  const pointerType = stringValue(metadata?.pointer_type)
  const projectId = stringValue(metadata?.project_id)
  if (pointerType !== 'project_source_collection' || !projectId) return null
  return { projectId, date: stringValue(metadata?.local_date) }
}

/** A briefing's "new changes" notice: a pointer to the briefing surface, which re-authorizes on open. */
function briefingChangesPath(record: ActivityInboxRecord): string | null {
  const metadata = recordValue(record.metadata_json)
  const kind = stringValue(metadata?.pointer_type)
  if (kind === 'following_updates') {
    const goalId = stringValue(metadata?.goal_id)
    if (!goalId) return null
    const projectId = stringValue(metadata?.project_id)
    return projectId ? `/projects/${encodeURIComponent(projectId)}/sources/goals/${encodeURIComponent(goalId)}` : `/library/reading/goals/${encodeURIComponent(goalId)}`
  }
  // A Gmail monitor reminder: no subject or Project on it; the owner's Gmail page re-reads what matched.
  if (kind === 'gmail_monitor_matches') return '/sources/access'
  if (kind === 'project_daily_digest') {
    const projectId = stringValue(metadata?.project_id)
    return projectId ? `/projects/${encodeURIComponent(projectId)}/sources?tab=overview` : null
  }
  if (kind !== 'briefing_changes') return null
  const projectId = stringValue(metadata?.project_id)
  return projectId ? `/projects/${encodeURIComponent(projectId)}/sources?tab=digest` : '/library/reading'
}

function agentPersonaPointer(record: ActivityInboxRecord): AgentPersonaPointer | null {
  const metadata = recordValue(record.metadata_json)
  if (stringValue(metadata?.pointer_type) !== 'agent_persona_revision') return null
  const memoryId = stringValue(metadata?.memory_id)
  if (!memoryId) return null
  return { memoryId, revision: metadata?.revision === true }
}

interface ActivityQueueProps {
  /**
   * Pin the queue to one Project. Omitted on the Space Inbox, where the Project
   * filter is a URL param the reader sets and clears; pinned, there is nothing
   * to filter by and no way to widen the scope from inside the queue.
   */
  projectId?: string
}

/**
 * The raw-review queue: filters, records, and the review/archive actions on
 * them. There is exactly one of these per Space, and this is its one
 * implementation — the Space Inbox and a Project's Raw material page are two
 * mountings of it, not two queues. A second implementation would be free to
 * drift on what "reviewed" does, which is the whole content of the pipeline.
 */
export function ActivityQueue({ projectId }: ActivityQueueProps) {
  const { t } = useAppTranslation()
  const { activeSpaceId } = useSpace()
  const [searchParams, setSearchParams] = useSearchParams()
  // Pinned wins over the URL: a Project's page cannot be pointed at another
  // Project's material by editing the address bar.
  const projectFilter = projectId ?? searchParams.get('project_id') ?? ''
  const pinned = projectId !== undefined

  // Status filter is URL-driven so the Inbox scene sidebar and the header toggles stay in sync.
  const filter = (searchParams.get('status') as StatusFilter | null) ?? 'raw'
  const setFilter = (next: StatusFilter) => setSearchParams(p => { p.set('status', next); return p }, { replace: true })
  const [busy, setBusy]         = useState<string | null>(null)
  // Project names for the ownership tag below. A record carries `project_id`
  // but no name, and an id is not something a reader can recognise.
  const [projectNames, setProjectNames] = useState<Map<string, string>>(() => new Map())
  const [position, setPosition] = useState({ filterKey: '', offset: 0 })
  const [revision, refresh] = useState(0)
  const [result, setResult] = useState<{ key: string; rows: ActivityInboxRecord[]; hasMore: boolean; failed?: boolean }>()
  const filterKey = JSON.stringify([activeSpaceId, filter, projectFilter])
  const offset = filterKey === position.filterKey ? position.offset : 0
  const requestKey = JSON.stringify([filterKey, offset, revision])
  const current = result?.key === requestKey ? result : undefined
  const records = current?.rows ?? []
  const loading = Boolean(activeSpaceId && !current)
  const reload = () => refresh(value => value + 1)

  useEffect(() => {
    if (!activeSpaceId) return
    const controller = new AbortController()
    void activityApi.list({
      status: filter === 'all' ? undefined : filter,
      project_id: projectFilter || undefined,
      limit: PAGE_SIZE + 1,
      offset,
    }, { spaceId: activeSpaceId, signal: controller.signal }).then(items => {
      if (controller.signal.aborted) return
      if (items.length === 0 && offset > 0) {
        setPosition({ filterKey, offset: offset - PAGE_SIZE })
        return
      }
      setResult({ key: requestKey, rows: items.slice(0, PAGE_SIZE), hasMore: items.length > PAGE_SIZE })
    }).catch(error => {
      if (controller.signal.aborted) return
      setResult({ key: requestKey, rows: [], hasMore: false, failed: true })
      toast.error(errMsg(error))
    })
    return () => controller.abort()
  }, [filter, filterKey, projectFilter, activeSpaceId, offset, requestKey])

  useEffect(() => {
    // Pinned to one Project, every row carries the same name and none is shown.
    if (!activeSpaceId || pinned) {
      setProjectNames(new Map())
      return
    }
    let cancelled = false
    projectsApi.list({ limit: 200 })
      .then(page => {
        if (!cancelled) setProjectNames(new Map(page.items.map((p: Project) => [p.id, p.name])))
      })
      // Advisory: without names the records still read, they just lose the tag.
      .catch(() => {})
    return () => { cancelled = true }
  }, [activeSpaceId, pinned])

  function filterByProject(id: string) {
    setSearchParams(p => { p.set('project_id', id); return p })
  }

  function clearProjectFilter() {
    setSearchParams(p => { p.delete('project_id'); return p })
  }

  async function doReview(id: string) {
    setBusy(id)
    try {
      await activityApi.review(id)
      toast.success(t('activity_ui.queue.marked_reviewed'))
      reload()
    } catch (e) { toast.error(errMsg(e)) }
    finally { setBusy(null) }
  }

  async function doArchive(id: string) {
    setBusy(id)
    try {
      await activityApi.archive(id)
      toast.success(t('activity_ui.queue.archived_toast'))
      reload()
    } catch (e) { toast.error(errMsg(e)) }
    finally { setBusy(null) }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {STATUS_FILTERS.map(s => (
            <Button key={s} size="sm" variant={filter === s ? 'default' : 'ghost'} onClick={() => setFilter(s)}>
              {t(`activity_ui.status.${s}`)}
            </Button>
          ))}
        </div>
        {!pinned && projectFilter && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-accent/40 text-xs text-accent-foreground">
            <FolderKanban className="size-3" />
            {projectNames.get(projectFilter) ?? t('activity_ui.queue.filtered_by_project')}
            <button onClick={clearProjectFilter} className="ml-0.5 hover:text-foreground" aria-label={t('activity_ui.queue.clear_project_filter')}>
              <X className="size-3" />
            </button>
          </span>
        )}
      </div>

      {loading && (
        <Card><p className="text-muted-foreground text-center py-10 text-sm">{t('activity_ui.queue.loading')}</p></Card>
      )}

      {current?.failed && (
        <Button size="sm" variant="outline" onClick={reload}>{t('pagination.retry')}</Button>
      )}

      {!loading && !current?.failed && records.length === 0 && (
        !activeSpaceId ? (
          <EmptyState
            title={t('activity_ui.queue.no_space_title')}
            description={t('activity_ui.queue.no_space_description')}
          />
        ) : filter === 'raw' ? (
          <EmptyState
            title={t('activity_ui.queue.no_captures_title')}
            description={pinned
              ? t('activity_ui.queue.no_captures_project')
              : t('activity_ui.queue.no_captures_space')}
            action={pinned ? undefined : (
              <Button variant="outline" asChild>
                <Link to="/capture">{t('activity_ui.queue.open_capture')}</Link>
              </Button>
            )}
          />
        ) : (
          <EmptyState
            title={filter === 'all' ? t('activity_ui.queue.no_activity_title') : t('activity_ui.queue.no_status_activity_title', { status: t(`activity_ui.status.${filter}`) })}
            description={filter === 'archived'
              ? t('activity_ui.queue.archived_empty')
              : t('activity_ui.queue.proposals_empty')}
          />
        )
      )}

      {!loading && records.map(r => {
        const briefing = briefingPointer(r)
        const recommendation = sourceRecommendationPointer(r)
        const projectCollection = projectSourceCollectionPointer(r)
        const persona = agentPersonaPointer(r)
        const briefingChanges = briefingChangesPath(r)
        const operationalAlert = r.source_type === 'operational_alert' && r.target_path !== undefined
        const targetPath = (operationalAlert ? r.target_path : null) ?? briefingChanges ?? (briefing
          ? `/library/digests/${briefing.connectionId}/${briefing.date}`
          : recommendation
            ? `/sources?view=pending&connection_id=${encodeURIComponent(recommendation.connectionId)}`
            : projectCollection
              ? `/projects/${encodeURIComponent(projectCollection.projectId)}/sources${projectCollection.date ? `?date=${encodeURIComponent(projectCollection.date)}` : ''}`
              : persona
                ? `/memory/${encodeURIComponent(persona.memoryId)}`
              : `/activity/${r.id}`)
        return (
          <Card key={r.id}>
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-3">
              <div>
                <span className="font-medium text-sm">
                  <Link to={targetPath} className="text-accent-foreground hover:underline">
                    {r.title ?? r.content.slice(0, 80)}
                  </Link>
                </span>
                {r.title && <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{r.content}</p>}
                {briefing && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="default">{t('activity_ui.queue.relevant', { count: briefing.counts.relevant })}</Badge>
                    <Badge variant="secondary">{t('activity_ui.queue.maybe', { count: briefing.counts.maybe })}</Badge>
                    <Badge variant="muted">{t('activity_ui.queue.not_relevant', { count: briefing.counts.not_relevant })}</Badge>
                    {briefing.runCount > 1 && <Badge variant="outline">{t('activity_ui.queue.runs', { count: briefing.runCount })}</Badge>}
                  </div>
                )}
                {recommendation && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="secondary">{t('activity_ui.queue.source_recommendation')}</Badge>
                    {recommendation.connectionName && <Badge variant="muted">{recommendation.connectionName}</Badge>}
                  </div>
                )}
                {projectCollection && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="secondary">{t('activity_ui.queue.project_sources')}</Badge>
                    {projectCollection.date && <Badge variant="muted">{projectCollection.date}</Badge>}
                  </div>
                )}
                {persona && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="secondary">{t('activity_ui.queue.agent_persona')}</Badge>
                    <Badge variant="muted">{persona.revision ? t('activity_ui.queue.persona_revised') : t('activity_ui.queue.persona_created')}</Badge>
                  </div>
                )}
              </div>
              {(r.status === 'raw' || r.status === 'proposals_generated') && (
                <div className="flex flex-wrap gap-1.5 shrink-0">
                  {r.status === 'raw' && (
                    <Button
                      size="sm" variant="secondary"
                      disabled={busy === r.id}
                      onClick={() => doReview(r.id)}
                    >
                      {t('activity_ui.queue.mark_reviewed')}
                    </Button>
                  )}
                  <Button
                    size="sm" variant="default"
                    disabled={busy === r.id}
                    asChild
                  >
                    <Link to={targetPath}>
                      {briefing && <Newspaper className="size-3.5 mr-1" />}
                      {briefingChanges ? t('activity_ui.queue.open_reading') : briefing ? t('activity_ui.queue.open_digest') : recommendation ? t('activity_ui.queue.review_source') : projectCollection ? t('activity_ui.queue.open_sources') : persona ? t('activity_ui.queue.review_persona') : operationalAlert ? t(r.target_path ? 'activity_ui.queue.open_destination' : 'activity_ui.queue.open_alert') : t('activity_ui.queue.generate_proposals')}
                    </Link>
                  </Button>
                  <Button
                    size="sm" variant="ghost"
                    disabled={busy === r.id}
                    onClick={() => doArchive(r.id)}
                  >
                    {t('activity_ui.queue.archive')}
                  </Button>
                </div>
              )}
            </div>

            <div className="flex gap-1.5 flex-wrap mb-2">
              <Badge variant={SOURCE_COLORS[r.source_type] as 'default' | 'secondary' | 'muted' ?? 'secondary'}>
                {briefing ? t('activity_ui.queue.briefing') : recommendation ? t('activity_ui.queue.source_recommendation') : t(`activity_ui.source_type.${r.source_type}`, { defaultValue: r.source_type })}
              </Badge>
              <Badge variant="outline">{t(`activity_ui.status.${r.status}`, { defaultValue: r.status })}</Badge>
              <ScopeBadge visibility={r.visibility} omitShared />
              {/* Which Project owns this. A capture made inside a Project lands
                  in the Space's raw queue by design. Do not omit the tag. The
                  capture would read as having gone somewhere else entirely. */}
              {!pinned && r.project_id && (
                <button
                  type="button"
                  onClick={() => filterByProject(r.project_id!)}
                  title={t('activity_ui.queue.show_project_only')}
                  aria-label={t('activity_ui.queue.filter_by_project', { name: projectNames.get(r.project_id) ?? r.project_id })}
                >
                  <Badge variant="secondary" className="cursor-pointer hover:opacity-80">
                    <FolderKanban className="size-3 mr-1" />
                    {projectNames.get(r.project_id) ?? t('activity_ui.queue.project')}
                  </Badge>
                </button>
              )}
              {r.project_folder_id && <Badge variant="muted">{t('activity_ui.queue.folder_badge', { id: r.project_folder_id.slice(0, 8) })}</Badge>}
              {r.source_run_id && <Badge variant="muted">{t('activity_ui.queue.run_badge', { id: r.source_run_id.slice(0, 8) })}</Badge>}
            </div>

            <p className="text-xs text-muted-foreground">{formatDateTime(r.created_at)}</p>
          </Card>
        )
      })}
      {current && (offset > 0 || current.hasMore) && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setPosition({ filterKey, offset: offset - PAGE_SIZE })}>{t('pagination.previous')}</Button>
          <Button size="sm" variant="outline" disabled={!current.hasMore} onClick={() => setPosition({ filterKey, offset: offset + PAGE_SIZE })}>{t('pagination.next')}</Button>
        </div>
      )}
    </div>
  )
}
