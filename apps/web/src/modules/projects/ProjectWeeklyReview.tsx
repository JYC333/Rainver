import { phoneCompact } from '../../components/ui/phoneCompact'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { projectsApi } from '../../api/projects'
import { notesApi } from '../../api/knowledge'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../../components/ui/dialog'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { useAppTranslation } from '../../i18n'
import { localWeek, useLocalDay } from '../../lib/useLocalDay'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import type { ProjectBoard, ProjectWorkUpdate } from '../../types/api'
import type { NoteQueryResult } from '@rainver/protocol'
import { ObjectNoteReferences } from '../knowledge/ObjectNoteReferences'
import { projectTaskHref } from './taskHref'
import { WeeklyReviewCaptures } from './WeeklyReviewCaptures'

type Evidence = { update: ProjectWorkUpdate; cursor?: string }
type Snapshot = { done: ProjectBoard['cards']; notes: NoteQueryResult; evidence: Evidence[] }

export function ProjectWeeklyReview({ projectId }: { projectId: string }) {
  const { userId, activeSpaceId } = useSpace()
  const day = useLocalDay()
  const week = useMemo(() => localWeek(day), [day])
  if (!userId || !activeSpaceId) return null
  return <ReviewDialog key={JSON.stringify([userId, activeSpaceId, projectId, week.key])}
    projectId={projectId} spaceId={activeSpaceId} week={week} />
}

function ReviewDialog({ projectId, spaceId, week }: {
  projectId: string
  spaceId: string
  week: ReturnType<typeof localWeek>
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const dates = new Intl.DateTimeFormat(t('workspace_ui.weekly_review.locale'), { dateStyle: 'medium' })
  useEffect(() => registerInMemoryResidue(() => setOpen(false)), [])
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button size="sm" variant="outline" className={phoneCompact}>{t('workspace_ui.weekly_review.open')}</Button></DialogTrigger>
    <DialogContent className="max-h-[calc(100dvh-2rem)] !w-[calc(100%_-_2rem)] max-w-2xl overflow-y-auto p-4 sm:p-6">
      <DialogTitle className="pr-8">{t('workspace_ui.weekly_review.open')}</DialogTitle>
      <DialogDescription>{dates.format(week.start)} – {dates.format(new Date(week.end.getTime() - 1))}</DialogDescription>
      {open && <ReviewContent projectId={projectId} spaceId={spaceId} week={week} />}
    </DialogContent>
  </Dialog>
}

async function readEvidence(projectId: string, start: Date, end: Date, options: { spaceId: string; signal: AbortSignal }) {
  const evidence: Evidence[] = []
  let cursor: string | undefined
  let canWrite = false
  do {
    const page = await projectsApi.updates(projectId, { cursor, limit: 50 }, options)
    canWrite = page.viewer_can_write
    for (const update of page.items) {
      if (new Date(update.occurred_at) < start) return { evidence, canWrite }
      if (new Date(update.occurred_at) < end && !update.undone_by_event_id) evidence.push({ update, cursor })
    }
    cursor = page.next_cursor ?? undefined
  } while (cursor && !options.signal.aborted)
  return { evidence, canWrite }
}

function ReviewContent({ projectId, spaceId, week }: {
  projectId: string
  spaceId: string
  week: ReturnType<typeof localWeek>
}) {
  const { t } = useAppTranslation()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [canWrite, setCanWrite] = useState(false)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useProjectLiveRefresh(projectId, refresh)
  useEffect(() => subscribeNoteChanged(detail => { if (detail.projectId === projectId) refresh() }), [projectId, refresh])

  useEffect(() => {
    const controller = new AbortController()
    const options = { spaceId, signal: controller.signal }
    const epoch = sessionEpoch()
    const current = () => !controller.signal.aborted && epoch === sessionEpoch()
    setFailed(false)
    void Promise.all([
      projectsApi.getBoard(projectId, options),
      notesApi.evaluateQuery({ project_id: projectId, collection_id: null, q: '', status: 'active' }, options),
      readEvidence(projectId, week.start, week.end, options),
    ]).then(([board, notes, { evidence, canWrite }]) => {
      if (!current()) return
      const done = board.cards.filter(card => {
        if (card.status !== 'done' || !card.completed_at) return false
        const completed = new Date(card.completed_at)
        return completed >= week.start && completed < week.end
      }).sort((a, b) => Date.parse(b.completed_at!) - Date.parse(a.completed_at!))
      setSnapshot({ done, notes, evidence })
      setCanWrite(canWrite)
    }, () => {
      if (!current()) return
      setFailed(true)
      setSnapshot(undefined)
      setCanWrite(false)
    })
    return () => controller.abort()
  }, [projectId, spaceId, week, revision])

  if (failed) return <div className="flex flex-wrap items-center gap-2" role="alert">
    <p>{t('workspace_ui.weekly_review.failed')}</p>
    <Button size="sm" variant="outline" onClick={refresh}>{t('pagination.retry')}</Button>
  </div>
  if (!snapshot) return <p role="status">{t('workspace_ui.weekly_review.loading')}</p>
  const project = `/projects/${encodeURIComponent(projectId)}`
  const linkClass = 'break-words text-primary hover:underline'
  return <div className="space-y-5 pt-3 text-sm">
    <ReviewSection title={t('workspace_ui.weekly_review.completed')} items={snapshot.done.map(task => {
      const path = projectTaskHref(projectId, task.id)
      return <li key={task.id} className="space-y-1">
        <SpaceLink className={linkClass} to={path}>{task.title}</SpaceLink>
        <ObjectNoteReferences kind="task" id={task.id} path={path} />
      </li>
    })} />
    <ReviewSection title={t('workspace_ui.weekly_review.notes')} description={t('workspace_ui.weekly_review.notes_scope')} items={snapshot.notes.items.map(note => (
      <li key={note.id} className="space-y-1">
        <SpaceLink className={linkClass} to={`${project}/notes/${encodeURIComponent(note.id)}`}>{note.title}</SpaceLink>
        {note.excerpt && <p className="break-words text-muted-foreground">{note.excerpt}</p>}
      </li>
    ))} />
    {snapshot.notes.has_more && <SpaceLink className={linkClass} to={`${project}/notes`}>{t('workspace_ui.weekly_review.all_notes')}</SpaceLink>}
    <ReviewSection title={t('workspace_ui.weekly_review.evidence')} items={snapshot.evidence.map(({ update, cursor }) => {
      const query = new URLSearchParams({ event: update.id, ...(cursor ? { cursor } : {}) })
      return <li key={update.id} className="space-y-1">
        <SpaceLink className={linkClass} to={`${project}/updates?${query}`}>{update.summary}</SpaceLink>
        {update.outcome && <p className="whitespace-pre-wrap break-words text-muted-foreground">{update.outcome}</p>}
      </li>
    })} />
    {canWrite && <WeeklyReviewCaptures projectId={projectId} week={week} />}
  </div>
}

function ReviewSection({ title, description, items }: { title: string; description?: string; items: ReactNode[] }) {
  const { t } = useAppTranslation()
  return <section className="space-y-2">
    <h3 className="text-sm font-semibold">{title}</h3>
    {description && <p className="text-muted-foreground">{description}</p>}
    {items.length ? <ul className="space-y-2">{items}</ul> : <p className="text-muted-foreground">{t('workspace_ui.weekly_review.empty')}</p>}
  </section>
}
