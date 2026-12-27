import { useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { FolderKanban, Newspaper, X } from 'lucide-react'
import { toast } from 'sonner'
import type { AllSpacesSource } from '@rainver/protocol'
import { activityApi, allSpacesApi, projectsApi } from '../../api/client'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { ActivityInboxRecord, ActivityStatus, Project } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { EmptyState } from '../../components/ui/empty-state'
import { ScopeBadge } from '../../components/ScopeBadge'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { ActivityRecordBadges } from './ActivityRecordBadges'
import { activityDestination, activityText, hasOperationalAlertTarget, isActivityPointer, readActivityPointers } from './activityPointers'

type StatusFilter = ActivityStatus | 'all'
const STATUS_FILTERS: StatusFilter[] = ['all', 'raw', 'proposals_generated', 'processed', 'failed', 'archived']
const PAGE_SIZE = 50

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
 * implementation — the Inbox of one Space or of all, and a Project's Raw
 * material page, are mountings of it, not separate queues. Over all Spaces
 * (no active Space) each record is opened, reviewed and archived in its own. A second implementation would be free to
 * drift on what "reviewed" does, which is the whole content of the pipeline.
 */
export function ActivityQueue({ projectId }: ActivityQueueProps) {
  const { t } = useAppTranslation()
  const { activeSpaceId, userId } = useSpace()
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
  const [result, setResult] = useState<{ key: string; rows: ActivityInboxRecord[]; hasMore: boolean; failed?: boolean; spaces?: AllSpacesSource[] }>()
  const filterKey = JSON.stringify([userId, activeSpaceId, filter, projectFilter])
  const offset = filterKey === position.filterKey ? position.offset : 0
  const requestKey = JSON.stringify([filterKey, offset, revision])
  const current = result?.key === requestKey ? result : undefined
  const records = current?.rows ?? []
  const loading = !current
  const reload = () => refresh(value => value + 1)
  const projectSpaces = activeSpaceId ?? [...new Set(records.flatMap(record => record.project_id && record.space_id ? [record.space_id] : []))].sort().join(' ')

  useEffect(() => {
    const controller = new AbortController()
    const params = { status: filter === 'all' ? undefined : filter, project_id: projectFilter || undefined, offset }
    void (activeSpaceId
      ? activityApi.list({ ...params, limit: PAGE_SIZE + 1 }, { spaceId: activeSpaceId, signal: controller.signal })
        .then(items => ({ items: items.slice(0, PAGE_SIZE), has_more: items.length > PAGE_SIZE, spaces: undefined }))
      : allSpacesApi.list<ActivityInboxRecord>('activity', { ...params, limit: PAGE_SIZE }, { signal: controller.signal })
    ).then(page => {
      if (controller.signal.aborted) return
      if (page.items.length === 0 && offset > 0) {
        setPosition({ filterKey, offset: offset - PAGE_SIZE })
        return
      }
      setResult({ key: requestKey, rows: page.items, hasMore: page.has_more, spaces: page.spaces })
    }).catch(error => {
      if (controller.signal.aborted) return
      setResult({ key: requestKey, rows: [], hasMore: false, failed: true })
      toast.error(errMsg(error))
    })
    return () => controller.abort()
  }, [filter, filterKey, projectFilter, activeSpaceId, offset, requestKey])

  useEffect(() => {
    // Pinned to one Project, every row carries the same name and none is shown.
    if (pinned || !projectSpaces) {
      setProjectNames(new Map())
      return
    }
    let cancelled = false
    for (const spaceId of projectSpaces.split(' ')) projectsApi.list({ limit: 200 }, { spaceId })
      .then(page => {
        if (!cancelled) setProjectNames(names => new Map([...names, ...page.items.map((p: Project) => [p.id, p.name] as const)]))
      })
      // Advisory: without names the records still read, they just lose the tag.
      .catch(() => {})
    return () => { cancelled = true }
  }, [projectSpaces, pinned])

  function filterByProject(id: string) {
    setSearchParams(p => { p.set('project_id', id); return p })
  }

  function clearProjectFilter() {
    setSearchParams(p => { p.delete('project_id'); return p })
  }

  async function doReview({ id, space_id }: ActivityInboxRecord) {
    setBusy(id)
    try {
      await activityApi.review(id, undefined, { spaceId: space_id })
      toast.success(t('activity_ui.queue.marked_reviewed'))
      reload()
    } catch (e) { toast.error(errMsg(e)) }
    finally { setBusy(null) }
  }

  async function doArchive({ id, space_id }: ActivityInboxRecord) {
    setBusy(id)
    try {
      await activityApi.archive(id, undefined, { spaceId: space_id })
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

      <PartialSpacesNotice sources={current?.spaces} onRetry={reload} />

      {current?.failed && (
        <Button size="sm" variant="outline" onClick={reload}>{t('pagination.retry')}</Button>
      )}

      {!loading && !current?.failed && records.length === 0 && (
        filter === 'raw' ? (
          <EmptyState
            title={t('activity_ui.queue.no_captures_title')}
            description={pinned
              ? t('activity_ui.queue.no_captures_project')
              : t(activeSpaceId ? 'activity_ui.queue.no_captures_space' : 'activity_ui.queue.no_captures_all')}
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
        const pointers = readActivityPointers(r)
        const { briefing, recommendation, projectCollection, persona } = pointers
        const destination = activityDestination(r, pointers) ?? {
          path: `/activity/${r.id}`,
          label: hasOperationalAlertTarget(r) ? 'activity_ui.queue.open_alert'
            : isActivityPointer(r) || r.status !== 'raw' ? 'activity_ui.queue.open_record'
              : 'activity_ui.queue.generate_proposals',
        }
        const text = activityText(r, t)
        return (
          <Card key={r.id}>
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-3">
              <div>
                <span className="font-medium text-sm">
                  <Link spaceId={r.space_id} to={destination.path} className="text-accent-foreground hover:underline">
                    {text.title ?? text.content.slice(0, 80)}
                  </Link>
                </span>
                {text.title && <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{text.content}</p>}
                {briefing && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="default">{t('activity_ui.queue.relevant', { count: briefing.counts.relevant })}</Badge>
                    <Badge variant="secondary">{t('activity_ui.queue.maybe', { count: briefing.counts.maybe })}</Badge>
                    <Badge variant="muted">{t('activity_ui.queue.not_relevant', { count: briefing.counts.not_relevant })}</Badge>
                    {briefing.runCount > 1 && <Badge variant="outline">{t('activity_ui.queue.runs', { count: briefing.runCount })}</Badge>}
                  </div>
                )}
                {recommendation?.connectionName && (
                  <div className="flex gap-1.5 flex-wrap mt-2">
                    <Badge variant="muted">{recommendation.connectionName}</Badge>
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
                      onClick={() => doReview(r)}
                    >
                      {t('activity_ui.queue.mark_reviewed')}
                    </Button>
                  )}
                  <Button
                    size="sm" variant="default"
                    disabled={busy === r.id}
                    asChild
                  >
                    <Link spaceId={r.space_id} to={destination.path}>
                      {destination.label === 'activity_ui.queue.open_digest' && <Newspaper className="size-3.5 mr-1" />}
                      {t(destination.label)}
                    </Link>
                  </Button>
                  <Button
                    size="sm" variant="ghost"
                    disabled={busy === r.id}
                    onClick={() => doArchive(r)}
                  >
                    {t('activity_ui.queue.archive')}
                  </Button>
                </div>
              )}
            </div>

            <div className="flex gap-1.5 flex-wrap mb-2">
              <ActivityRecordBadges record={r} pointers={pointers} />
              {!activeSpaceId && <SpaceBadge spaceId={r.space_id} />}
              <ScopeBadge visibility={r.visibility} omitShared />
              {/* Which Project owns this. A capture made inside a Project lands
                  in the Space's raw queue by design. Do not omit the tag. The
                  capture would read as having gone somewhere else entirely. */}
              {!pinned && r.project_id && (
                <button
                  type="button"
                  onClick={() => filterByProject(r.project_id!)}
                  title={t('activity_ui.queue.show_project_only')}
                  aria-label={t('activity_ui.queue.filter_by_project', { name: projectNames.get(r.project_id) ?? t('activity_ui.queue.project') })}
                >
                  <Badge variant="secondary" className="cursor-pointer hover:opacity-80">
                    <FolderKanban className="size-3 mr-1" />
                    {projectNames.get(r.project_id) ?? t('activity_ui.queue.project')}
                  </Badge>
                </button>
              )}
              {r.project_folder_id && <Badge variant="muted">{t('activity_ui.queue.folder_badge')}</Badge>}
              {r.source_run_id && <Badge variant="muted">{t('activity_ui.queue.run_badge')}</Badge>}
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
