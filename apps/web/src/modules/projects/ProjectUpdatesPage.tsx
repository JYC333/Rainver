import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, RefreshCw, Undo2 } from 'lucide-react'
import { useLocation, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import { SpaceLink as Link } from '../../core/spaceNav'
import type { ProjectWorkUpdate } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { useAppTranslation } from '../../i18n'
import { inProjectHref } from './taskHref'

// Keep only the depth of this history entry. Returning re-reads visible updates.
const loadedDepth = new Map<string, number>()
registerInMemoryResidue(() => loadedDepth.clear())

/**
 * How the Project has been going, in the words of whoever did the work.
 *
 * A filter over the one event stream, not a second record — so an Agent's
 * account of a Task and the machine's account of the same Task cannot drift
 * apart. It is also the only place an Agent working outside a conversation can
 * be heard: it is not in a Room turn, so it has nowhere else to speak.
 */
export default function ProjectUpdatesPage() {
  const { projectId = '' } = useParams()
  const { userId, activeSpaceId } = useSpace()
  const [params] = useSearchParams()
  const eventId = params.get('event')
  const evidenceCursor = eventId ? params.get('cursor') : null
  const { key } = useLocation()
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  const entryKey = JSON.stringify([epoch, userId, activeSpaceId, projectId, key, eventId, evidenceCursor])
  return <ProjectUpdates key={entryKey} entryKey={entryKey}
    projectId={projectId} eventId={eventId} evidenceCursor={evidenceCursor} />
}

function ProjectUpdates({ projectId, entryKey, eventId, evidenceCursor }: {
  projectId: string
  entryKey: string
  eventId: string | null
  evidenceCursor: string | null
}) {
  const { t } = useAppTranslation()
  const version = useRef(0)
  const paging = useRef(false)
  const mounted = useRef(false)
  const [items, setItems] = useState<ProjectWorkUpdate[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [canWrite, setCanWrite] = useState(false)
  const [draft, setDraft] = useState('')
  const [posting, setPosting] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [undoing, setUndoing] = useState(false)
  const undoPending = useRef(false)

  const load = useCallback(async (nextCursor?: string, pages = 1) => {
    if (!mounted.current || (nextCursor && paging.current)) return
    const requestVersion = nextCursor ? version.current : ++version.current
    const epoch = sessionEpoch()
    const isCurrent = () => mounted.current && requestVersion === version.current && epoch === sessionEpoch()
    if (!nextCursor) {
      paging.current = false
      setLoadingMore(false)
      setFailed(false)
      // Held until the retry answers. Do not flash the empty state. That would
      // read as a confident all-clear.
      setLoading(true)
    } else {
      paging.current = true
      setLoadingMore(true)
    }
    try {
      const initial = eventId ? { cursor: evidenceCursor ?? undefined, limit: 50 } : {}
      for (let index = 0; index < pages; index++) {
        const append = Boolean(nextCursor)
        const page = await projectsApi.updates(projectId, nextCursor ? { ...initial, cursor: nextCursor } : initial)
        if (!isCurrent()) return
        setItems(current => append ? [...current, ...page.items] : page.items)
        setCursor(page.next_cursor)
        setCanWrite(page.viewer_can_write)
        if (append) loadedDepth.set(entryKey, (loadedDepth.get(entryKey) ?? 1) + 1)
        else loadedDepth.delete(entryKey)
        if (!page.next_cursor) break
        nextCursor = page.next_cursor
      }
    } catch (error) {
      if (!isCurrent()) return
      if (!nextCursor) setFailed(true)
      toast.error(errMsg(error))
    } finally {
      if (isCurrent()) {
        paging.current = false
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [projectId, entryKey, eventId, evidenceCursor])

  useEffect(() => {
    mounted.current = true
    void load(undefined, loadedDepth.get(entryKey) ?? 1)
    return () => {
      mounted.current = false
      version.current++
    }
  }, [load, entryKey])

  useEffect(() => {
    if (!eventId || loading) return
    document.getElementById(`project-update-${eventId}`)?.scrollIntoView?.({ block: 'center' })
  }, [eventId, items, loading])

  const undo = useCallback(async (eventId: string) => {
    const epoch = sessionEpoch()
    const isCurrent = () => mounted.current && epoch === sessionEpoch()
    if (undoPending.current) return
    undoPending.current = true
    setUndoing(true)
    try {
      await projectsApi.undoUpdate(projectId, eventId)
      if (!isCurrent()) return
      // Reload rather than patch: the reversal is its own update, and the
      // reversed one now reads as undone.
      await load()
      if (isCurrent()) toast.success('Undone')
    } catch (error) {
      if (isCurrent()) toast.error(errMsg(error))
    } finally {
      undoPending.current = false
      if (isCurrent()) setUndoing(false)
    }
  }, [projectId, load])

  const post = useCallback(async () => {
    if (!draft.trim()) return
    const epoch = sessionEpoch()
    const isCurrent = () => mounted.current && epoch === sessionEpoch()
    setPosting(true)
    try {
      await projectsApi.postUpdate(projectId, { summary: draft.trim() })
      if (!isCurrent()) return
      setDraft(current => current === draft ? '' : current)
      await load()
    } catch (error) {
      if (isCurrent()) toast.error(errMsg(error))
    } finally {
      if (isCurrent()) setPosting(false)
    }
  }, [projectId, draft, load])

  return (
    <div className="space-y-4 p-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t('project_ui.nav.updates')}</h1>
        <p className="text-sm text-muted-foreground">
          What has been done and concluded, newest first.
        </p>
      </div>

      {/* Reading the account and adding to it are different permissions: a
          `viewer` gets the list without a composer that would only ever 403. */}
      {canWrite && (
      <Card className="space-y-2 p-4">
        <textarea
          className="min-h-20 w-full resize-y rounded-md border border-input bg-transparent p-3 text-sm"
          placeholder="Where does this Project stand?"
          value={draft}
          onChange={event => setDraft(event.target.value)}
        />
        <div className="flex justify-end">
          <Button size="sm" disabled={posting || !draft.trim()} onClick={() => void post()}>
            {posting ? 'Posting…' : 'Post update'}
          </Button>
        </div>
      </Card>
      )}

      {loading ? (
        <Skeleton className="h-40 w-full" />
      ) : failed ? (
        <Card className="flex items-center justify-between gap-3 p-4">
          <p className="text-sm text-muted-foreground">Could not load this Project's updates.</p>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            <RefreshCw className="size-4" />
            Try again
          </Button>
        </Card>
      ) : items.length === 0 && !cursor ? (
        <EmptyState
          title="Nothing reported yet"
          description="Agents report here when they choose to, and every Task that closes shows up; you can post one too."
        />
      ) : (
        <div className="space-y-2">
          {eventId && !items.some(item => item.id === eventId) && (
            <p role="status" className="text-sm text-muted-foreground">{t('workspace_ui.weekly_review.evidence_missing')}</p>
          )}
          {/* A page this reader may see nothing of still has older ones behind it. */}
          {items.length === 0 && !eventId && (
            <p role="status" className="text-center text-sm text-muted-foreground">{t('project_ui.updates_page.none_here')}</p>
          )}
          {items.map(update => (
            <Card key={update.id} id={`project-update-${update.id}`} className={update.id === eventId ? "space-y-1 border-primary p-4" : "space-y-1 p-4"} data-testid={`update-${update.id}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  {update.members ? (
                    <button
                      type="button"
                      className="flex items-center gap-1 text-left text-sm hover:underline"
                      onClick={() => setExpanded(current => ({ ...current, [update.id]: !current[update.id] }))}
                    >
                      {expanded[update.id] ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      {update.summary}
                    </button>
                  ) : (
                    <p className="text-sm">{update.summary}</p>
                  )}
                  {update.previous_summary && (
                    // Both sides of the change. Deciding whether to put the previous
                    // one back needs both. Do not send the person to the version
                    // chain for the other half.
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      was: {update.previous_summary}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {update.outcome && update.outcome !== 'progress' && (
                    <Badge variant="outline" className="text-[11px]">{update.outcome}</Badge>
                  )}
                  <UndoControl update={update} busy={undoing} canWrite={canWrite} onUndo={undo} />
                </div>
              </div>
              <UpdateMeta projectId={projectId} update={update} />
              {update.members && expanded[update.id] && (
                <div className="mt-2 space-y-1 border-l border-border pl-3">
                  {update.members.map(member => (
                    <div key={member.id} className="flex items-start justify-between gap-2" data-testid={`update-${member.id}`}>
                      <p className="text-sm">{member.summary}</p>
                      <UndoControl update={member} busy={undoing} canWrite={canWrite} onUndo={undo} />
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ))}
          {cursor && (
            <div className="flex justify-center">
              <Button
                size="sm"
                variant="outline"
                disabled={loadingMore}
                onClick={() => void load(cursor)}
              >
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** A fold's member and a standalone update render identically. */
type UpdateRow = NonNullable<ProjectWorkUpdate['members']>[number]

/**
 * Who did it, what it was about, and when. The subject is whatever kind of
 * thing the update names.
 */
function subjectHref(projectId: string, subject: NonNullable<UpdateRow['subject']>): string | null {
  switch (subject.type) {
    case 'task': return inProjectHref(projectId, `/tasks/${subject.id}`)
    // Memory is the Space's, not the Project's — the entry itself is where
    // its rationale and version chain are read.
    case 'activity': return null
    case 'memory_entry': return `/memory/${subject.id}`
    case 'inquiry_thread': return `/projects/${projectId}/inquiry?thread=${subject.id}`
    default: {
      // Exhaustive on purpose. Do not add a catch-all. A memory subject would
      // be sent to the Inquiry Area with an id that area has never heard of,
      // and a fourth subject type would do it again silently.
      const unreachable: never = subject.type
      return inProjectHref(projectId, `/updates#${String(unreachable)}`)
    }
  }
}

function UpdateMeta({ projectId, update }: { projectId: string; update: UpdateRow }) {
  const { t } = useAppTranslation()
  const subjectTo = update.subject ? subjectHref(projectId, update.subject) : null
  return (
    <p className="text-xs text-muted-foreground">
      {update.actor.display_name ?? 'System'}
      {update.subject?.type === 'activity' && update.target_path && (
        <> · <Link to={update.target_path} className="hover:underline">{t('plugin_phd_application.view_opportunities')}</Link></>
      )}
      {update.subject && update.subject.type !== 'activity' && (
        <>
          {' · '}
          {/* One link per subject type. Anything not named here would land
              on the wrong Area with an id that Area has never heard of. */}
          {subjectTo
            ? <Link to={subjectTo} className="hover:underline">{update.subject.title}</Link>
            : update.subject.title}
        </>
      )}
      {' · '}
      {new Date(update.occurred_at).toLocaleString()}
      {update.undone_by_event_id && ' · undone'}
    </p>
  )
}

/**
 * The counterpart of a direct write: an Agent advanced the Project without
 * asking, so this is where the person puts it back (ADR 0017 §4).
 */
function UndoControl({
  update, busy, canWrite, onUndo,
}: {
  update: Pick<UpdateRow, 'id' | 'undo'>
  busy: boolean
  canWrite: boolean
  onUndo: (eventId: string) => void | Promise<void>
}) {
  if (!update.undo) return null
  // Same rule as the composer above, with two exceptions: archiving a memory
  // and putting an Agent's previous persona back are the owner's own
  // decisions, not Project writes, and the read model already shows a viewer
  // only their own memory rows.
  const ownerAction = update.undo.action === 'archive_memory' || update.undo.action === 'restore_memory'
  if (!canWrite && !ownerAction) return null
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 px-2 text-[11px]"
      disabled={busy}
      onClick={() => void onUndo(update.id)}
    >
      <Undo2 className="mr-1 size-3" />
      Undo
    </Button>
  )
}
