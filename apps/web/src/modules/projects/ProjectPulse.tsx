import { phoneCompact } from '../../components/ui/phoneCompact'
import { ArrowRight, Bot, CircleAlert, CircleCheck, CircleDot, ExternalLink, FolderOpen, Loader2, MessagesSquare, RefreshCw, User } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Skeleton } from '../../components/ui/skeleton'
import { useSpace } from '../../contexts/SpaceContext'
import { calendarSpaceAvailable } from '../../core/navigation'
import { SpaceLink as Link } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { formatTime } from '../../i18n/format'
import { useLocalDay } from '../../lib/useLocalDay'
import { cn } from '../../lib/utils'
import type { ProjectOverview } from '../../types/api'
import { buildPriorities, dueDay, type Priority } from './overview/priorities'
import { lastScheduleDay, useProjectSituation } from './overview/useProjectSituation'
import { dayDistance, dayLabel, localDay, moment } from './overview/when'
import { rowTouch, ScheduleRow, WorkList, WorkRow, WorkSection } from './overview/WorkList'
import { ProjectWeeklyReview } from './ProjectWeeklyReview'
// The overview renders the Research Area's sentence —
// "848/873 materials classified" — rather than a second, quieter version.
import { researchOperationDetail, researchOperationPercent, researchOperationStage, researchStageIndex } from './researchOperationProgress'
import { inProjectHref, projectTaskHref } from './taskHref'

/**
 * What is actually going on, before anyone opens the Board.
 *
 * In the order a person asks on arriving: what needs me, where was I, what is
 * moving, what this Project has coming up, and what happened lately. The attention items are
 * the same list the navigation counts, so nothing is filtered out of them: two
 * surfaces on one screen disagreeing about whether anything is pending is worse
 * than either alone. Every other row is a read its own page also makes, shown
 * once: a Task under one heading does not return under the next.
 * Coming up is this Project's dated Tasks only; the Space Calendar is a link.
 *
 * Deliberately absent: Health, an Autonomy switch, and Pause. None of the
 * three has anything that writes it, and a control that reports a value nobody
 * maintains is worse than no control.
 */
export default function ProjectPulse({ projectId, overview, canWrite = false, goalLeads = false }: {
  projectId: string
  overview: ProjectOverview | null
  canWrite?: boolean
  /** The page already leads with defining the goal, so nothing here is a second filled action. */
  goalLeads?: boolean
}) {
  const { t, locale } = useAppTranslation()
  const { activeSpaceId, spaces, userId } = useSpace()
  const today = useLocalDay()
  const space = spaces?.find(item => item.id === activeSpaceId)
  const calendar = space !== undefined && calendarSpaceAvailable(space)
  const { moving, updates, ahead, conversations, failed, retry } = useProjectSituation(projectId)
  const cards = ahead && ahead.cards

  const priorities = buildPriorities(overview?.attention ?? [], cards ?? [], userId ?? null, today)
  const shown = new Set(priorities.map(row => row.kind === 'task' ? row.card.id : row.item.source_type === 'task' ? row.item.source_id : null))
  const once = <T extends { id: string }>(items: T[]) => items.filter(item => !shown.has(item.id) && shown.add(item.id))

  // Work an Agent is on right now stays under In progress with its date; a date this week does not move it.
  const beingRun = new Set(once((moving ?? []).filter(card => card.active_run_count > 0)).map(card => card.id))
  const conversation = conversations?.filter(item => item.last_message_at).sort((a, b) => b.last_message_at!.localeCompare(a.last_message_at!))[0]
  const mine = once((cards ?? []).filter(card => card.status === 'in_progress' && card.responsible.kind === 'user' && card.responsible.id === userId && card.active_run_count === 0
    // One with a date this week is under Coming up.
    && !(dueDay(card) && dueDay(card)! >= today && dueDay(card)! <= lastScheduleDay(today)))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 2))
  const upcoming = once((cards ?? []).filter(card => {
    const day = dueDay(card)
    return day && day >= today && day <= lastScheduleDay(today) && !['done', 'cancelled'].includes(card.status)
  })).map(card => ({ id: card.id, title: card.title, day: dueDay(card)!, instant: card.due_date_only ? null : card.due_at, running: card.active_run_count > 0,
    basis: card.responsible.kind === 'user' && card.responsible.id === userId ? t('project_ui.overview.your_task') : t('project_ui.overview.task_of', { name: card.responsible.display_name ?? t('project_ui.overview.unassigned') }) }))
    .sort((a, b) => a.day.localeCompare(b.day) || (a.instant ?? '').localeCompare(b.instant ?? ''))
  // One list, whatever the work is. A Task and a research Operation are both
  // in progress. Reading only the Board makes a long research acquisition
  // look idle. The overview already carries the unfinished operations.
  const running = overview?.in_progress ?? []
  const rest = new Set(once(moving ?? []).map(card => card.id))
  const active = (moving ?? []).filter(card => beingRun.has(card.id) || rest.has(card.id))
  const dated = (card: (typeof active)[number]) => {
    const day = dueDay(card)
    if (!day) return null
    return day < today ? t('project_ui.overview.basis.was_due', { date: dayLabel(t, locale, day, today) })
      : t('project_ui.overview.due', { when: moment(t, locale, day, card.due_date_only ? null : card.due_at, today) })
  }
  const reported = (updates ?? []).filter((update, index, all) => !update.subject || all.findIndex(other => other.subject?.id === update.subject!.id) === index)

  const loading = [moving, updates, cards, conversations].some(part => part === undefined)
  const quiet = !loading && !failed && !priorities.length && !conversation && !mine.length && !upcoming.length && !running.length && !active.length && !reported.length

  const priorityRow = (row: Priority, index: number) => {
    const text = priorityText(row, t, locale, today)
    const href = row.kind === 'task' ? projectTaskHref(projectId, row.card.id) : inProjectHref(projectId, row.item.href)
    const title = row.kind === 'task' ? row.card.title : row.item.title
    return <WorkRow key={row.key} tone={row.tone} testId={row.kind === 'attention' ? `attention-${row.item.attention_class}` : 'due-today'}
      status={text.status} basis={text.basis} hint={row.running ? t('project_ui.overview.running') : undefined} title={href ? <Link to={href} className="hover:underline">{title}</Link> : title}
      actions={href && <Button asChild size="sm" className={phoneCompact} variant={index === 0 && !goalLeads ? 'default' : 'outline'}><Link to={href} aria-label={`${text.action}: ${title}`}>{text.action}</Link></Button>} />
  }

  return <>
    {/* A failed read must never render as "nothing is happening": the sections it
        fed are left out, and this says so. */}
    {failed && <Card className="flex items-center justify-between gap-3 p-4">
      <p role="alert" className="text-sm text-muted-foreground">{t('project_ui.overview.load_failed')}</p>
      <Button size="sm" variant="outline" onClick={retry}><RefreshCw className="size-4" aria-hidden />{t('project_ui.overview.retry')}</Button>
    </Card>}

    {/* A Folder is optional, so this is a quiet line, not a warning: an
        Agent on a Project with code and no Folder works in a managed
        workspace on the Host rather than in that code, and the only place
        to connect one is Files & Code. */}
    {overview?.has_project_folder === false && <p data-testid="pulse-needs-folder" className="flex items-start gap-2 text-sm text-muted-foreground">
      <FolderOpen className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="flex min-w-0 flex-wrap items-center gap-x-2">{t('project_ui.overview.no_folder')}
        <Link to={`/projects/${projectId}/files?setup=folder`} className={cn('inline-flex items-center text-accent-foreground hover:underline', rowTouch)}>{t('project_ui.overview.connect_folder')}</Link></span>
    </p>}

    {/* An empty Project says so once, below, with its first step. */}
    {!quiet && <WorkSection headingId="overview-priorities" title={t('project_ui.overview.priorities')}
      action={<Link to={`/projects/${projectId}/board`} className={cn('inline-flex items-center gap-1 text-sm text-accent-foreground hover:underline', rowTouch)}>{t('project_ui.overview.all_tasks')}<ArrowRight className="size-3.5" aria-hidden /></Link>}>
      {priorities.length > 0
        ? <WorkList limit={5}>{priorities.map(priorityRow)}</WorkList>
        : !loading && <p className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground"><CircleCheck className="size-4 shrink-0 text-success" aria-hidden />{t('project_ui.overview.nothing_waiting')}</p>}
    </WorkSection>}

    {loading && <Skeleton className="h-32 w-full" />}

    {quiet && <div className="space-y-3 rounded-lg border border-dashed border-border px-4 py-5" data-testid="overview-empty">
      <div><p className="text-sm font-medium">{t('project_ui.overview.empty_title')}</p>
        <p className="text-sm text-muted-foreground">{t(canWrite ? 'project_ui.overview.empty_write' : 'project_ui.overview.empty_read')}</p></div>
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" className={phoneCompact} variant={canWrite && !goalLeads ? 'default' : 'outline'}><Link to={`/projects/${projectId}/board`}>{t(canWrite ? 'project_ui.overview.add_task' : 'project_ui.overview.open_board')}</Link></Button>
        <Button asChild size="sm" className={phoneCompact} variant="outline"><Link to={`/projects/${projectId}/notes`}>{t(canWrite ? 'project_ui.overview.write_note' : 'project_ui.overview.open_notes')}</Link></Button>
        {calendar && <Button asChild size="sm" className={phoneCompact} variant="ghost"><Link to="/calendar">{t('project_ui.overview.open_calendar')}</Link></Button>}
      </div>
    </div>}

    {(conversation || mine.length > 0) && <WorkSection headingId="overview-continue" title={t('project_ui.overview.continue')} testId="overview-continue">
      <WorkList>
        {conversation && <WorkRow quiet tone="neutral" icon={MessagesSquare} status={t('project_ui.overview.last_conversation', { time: moment(t, locale, localDay(conversation.last_message_at!), conversation.last_message_at, today) })}
          title={conversation.title ?? t('collab_ui.conversation.new')}
          actions={<Button asChild size="sm" className={phoneCompact} variant="outline"><Link to={`/projects/${projectId}/rooms?room=${conversation.room_id}&conversation=${conversation.id}`}>{t('project_ui.overview.continue_action')}</Link></Button>} />}
        {mine.map(card => <WorkRow key={card.id} quiet tone="neutral" icon={CircleDot} status={t('project_ui.overview.your_task_in_progress')} title={card.title}
          actions={<Button asChild size="sm" className={phoneCompact} variant="outline"><Link to={projectTaskHref(projectId, card.id)} aria-label={`${t('project_ui.overview.open_task')}: ${card.title}`}>{t('project_ui.overview.open_task')}</Link></Button>} />)}
      </WorkList>
    </WorkSection>}

    {(running.length > 0 || active.length > 0) && <WorkSection headingId="overview-in-progress" title={t('project_ui.overview.in_progress')} testId="pulse-in-progress">
      <WorkList>
        {running.map(operation => <li key={operation.id} className="space-y-1.5 px-4 py-3" data-testid={`in-progress-${operation.id}`}>
          <div className="flex items-start justify-between gap-2">
            {/* Straight to the Operation itself. "What is running" is no
                use if reading the detail means hunting for the row. */}
            <Link to={`/projects/${projectId}/inquiry/records?tab=runs&open=${operation.id}`} className="min-w-0 break-words text-sm font-medium hover:underline">{operation.title}</Link>
            <Badge variant={operation.status === 'waiting_review' ? 'warning' : 'outline'} className="shrink-0 text-[11px]">
              {t(`project_ui.overview.operation_status.${operation.status}`, { defaultValue: operation.status.replace(/_/g, ' ') })}
            </Badge>
          </div>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {operation.status === 'waiting_review' ? <CircleAlert className="size-3 shrink-0" aria-hidden /> : <Loader2 className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
            <span className="min-w-0 truncate">{researchOperationDetail(operation)}</span>
          </p>
          {/* A bar and a spinner say "something is happening" and nothing else.
              The stages that count items say so in the line above; every stage
              can at least say where it is and how far along. */}
          {operation.progress_json.content_withheld !== true && <div className="flex items-center gap-2">
            <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-all" style={{ width: `${researchOperationPercent(operation)}%` }} /></div>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{t('project_ui.overview.step', { percent: researchOperationPercent(operation), step: researchStageIndex(researchOperationStage(operation)) + 1 })}</span>
          </div>}
        </li>)}
        {active.map(card => <li key={card.id} className="px-4 py-3">
          <Link to={projectTaskHref(projectId, card.id)} className="line-clamp-2 break-words text-sm font-medium hover:underline">{card.title}</Link>
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {card.responsible.kind === 'agent' ? <Bot className="size-3" aria-hidden /> : <User className="size-3" aria-hidden />}
            {card.responsible.display_name ?? t('project_ui.overview.unassigned')}
            {card.active_run_count > 0 && <span className="inline-flex items-center gap-1 text-accent-foreground"><CircleDot className="size-3 animate-pulse motion-reduce:animate-none" aria-hidden />{t('project_ui.overview.running')}</span>}
            {dated(card) && <span>{dated(card)}</span>}
          </p>
        </li>)}
      </WorkList>
    </WorkSection>}

    {/* Nothing dated still leaves the way to the Calendar, for whoever has one. */}
    {!loading && !quiet && (upcoming.length > 0 || calendar) && <WorkSection headingId="overview-schedule" title={t('project_ui.overview.schedule')} testId="overview-schedule"
      action={calendar && <Link to="/calendar" className={cn('inline-flex items-center gap-1 text-sm text-accent-foreground hover:underline', rowTouch)}>{t('project_ui.overview.open_calendar')}<ExternalLink className="size-3.5" aria-hidden /></Link>}>
      {upcoming.length > 0 ? <WorkList limit={4}>
        {upcoming.map(item => <ScheduleRow key={item.id} day={dayLabel(t, locale, item.day, today)} time={item.instant ? formatTime(item.instant) : t('project_ui.overview.all_day')}
          title={item.title} detail={[item.basis, item.running && t('project_ui.overview.running')].filter(Boolean).join(' · ')} link={props => <Link to={projectTaskHref(projectId, item.id)} {...props} />} />)}
      </WorkList> : cards && <p className="text-sm text-muted-foreground">{t('project_ui.overview.no_schedule')}</p>}
      {ahead?.more_ahead && <p className="text-sm text-muted-foreground">{t('project_ui.overview.more_ahead')} <Link to={`/projects/${projectId}/board`} className="text-accent-foreground hover:underline">{t('project_ui.overview.open_board')}</Link></p>}
    </WorkSection>}

    {/* Always here, in one place: the weekly review also reads completed Tasks and Notes, so an
        empty or failed updates read says nothing about it, and an open review survives both. */}
    <WorkSection headingId="overview-updates" title={t('project_ui.overview.updates')} testId="overview-updates"
      action={<div className="flex flex-wrap items-center gap-x-3">
        <ProjectWeeklyReview projectId={projectId} />
        <Link to={`/projects/${projectId}/updates`} className={cn('inline-flex items-center gap-1 text-sm text-accent-foreground hover:underline', rowTouch)}>{t('project_ui.overview.all_updates')}<ArrowRight className="size-3.5" aria-hidden /></Link>
      </div>}>
      {reported.length === 0
        ? updates && !loading && !quiet && <p className="text-sm text-muted-foreground">{t('project_ui.overview.no_updates')}</p>
        : <WorkList>{reported.map(update => <li key={update.id} className="flex flex-col gap-x-4 gap-y-0.5 px-4 py-2.5 @lg:flex-row @lg:items-baseline @lg:justify-between">
          <p className="line-clamp-2 min-w-0 break-words text-sm">{update.summary}</p>
          <p className="shrink-0 text-xs text-muted-foreground">{update.actor.display_name ?? t('project_ui.overview.system')} · {dayDistance(localDay(update.occurred_at), today) === 0 ? moment(t, locale, today, update.occurred_at, today) : dayLabel(t, locale, localDay(update.occurred_at), today)}</p>
        </li>)}</WorkList>}
    </WorkSection>
  </>
}

/** The state in words, why it is here, and what the button does. */
function priorityText(row: Priority, t: ReturnType<typeof useAppTranslation>['t'], locale: string, today: string) {
  const key = (name: string) => `project_ui.overview.${name}`
  if (row.kind === 'task') return { status: moment(t, locale, today, row.card.due_date_only ? null : row.card.due_at, today), basis: t(key('your_task_today')), action: t(key('open_task')) }
  const { item, due } = row
  const late = due ? -dayDistance(due, today) : 0
  const status = item.reason === 'overdue' ? (late > 0 ? t(key('overdue_days'), { count: late }) : t(key('overdue')))
    : item.reason === 'blocked' ? t(key('blocked'))
      : item.reason === 'waiting_for_review' ? t(key('waiting_for_review'))
        : item.source_type === 'operational_alert' ? t(key('alert'))
          : t(key(`class.${item.attention_class}`))
  const known = item.source_type === 'decision_case' ? t(key('basis.decision_case'))
    : item.source_type === 'proposal' ? t(key(item.attention_class === 'remainder' ? 'basis.remainder' : 'basis.proposal'))
      : item.source_type === 'project_operation' ? t(key('basis.project_operation'))
        : item.reason === 'overdue' ? (due ? t(key('basis.was_due'), { date: dayLabel(t, locale, due, today) }) : undefined)
          : item.reason === 'waiting_for_review' ? t(key('basis.task_review'))
            : item.reason === 'blocked' ? t(key('basis.blocked'))
              : item.reason?.replace(/_/g, ' ')
  const action = item.source_type === 'decision_case' ? t(key('decide'))
    : item.source_type === 'proposal' || item.source_type === 'project_operation' || item.source_type === 'inquiry_candidate' || item.reason === 'waiting_for_review' ? t(key('review'))
      : item.source_type === 'task' ? t(key('open_task')) : t(key('view'))
  return { status, basis: item.summary ?? known, action }
}
