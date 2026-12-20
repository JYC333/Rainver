import {projectTaskHref} from '../projects/taskHref'
import {spacePath} from '../../core/spacePath'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import FullCalendar from '@fullcalendar/react'
import type { DatesSetArg } from '@fullcalendar/core'
import zhCnLocale from '@fullcalendar/core/locales/zh-cn'
import interactionPlugin from '@fullcalendar/interaction'
import timeGridPlugin from '@fullcalendar/timegrid'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import type { CalendarEvent, PhdCalendarTask } from '@rainver/protocol'
import { calendarApi } from '../../api/calendar'
import { authApi, spacesApi } from '../../api/identity'
import { ApiRequestError } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { DatePicker } from '../../components/ui/date-picker'
import { calendarSpaceAvailable } from '../../core/navigation'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import type { SpaceMember, SpaceWithMembership } from '../../types/api'
import { CalendarEditor, type EditorTarget } from './CalendarEditor'
import { addCalendarDays, calendarEventInput, defaultEventTime, localDay, newTimedSchedule } from './calendarDates'
import { HouseholdDayContext, householdDayPlugin } from './HouseholdDay'
import { timeGridInputs, visibleFold } from './timeGridFold'
import './calendar.css'

const plugins = [timeGridPlugin, interactionPlugin, householdDayPlugin]
const locales = [zhCnLocale]
const emptyEvents: CalendarEvent[] = []
type View = 'timeGridWeek' | 'timeGridDay' | 'householdDay'
type Range = { start_date: string; end_date: string }
type LoadError = 'unavailable' | 'failed' | 'roster_failed' | 'write_refused'
class RosterLoadError extends Error {}

type Result = { range: Range; events: CalendarEvent[]; applicationTasks: PhdCalendarTask[]; members: SpaceMember[] | null; role?: SpaceWithMembership['role'] }

function accessDenied(error: unknown) {
  return error instanceof ApiRequestError && [401, 403, 404].includes(error.status)
}

function calendarWriteAllowed(role: SpaceWithMembership['role']) {
  return ['owner', 'admin', 'reviewer', 'member'].includes(role)
}

function firstView(value: string | null, isHousehold: boolean): View {
  if (value === 'timeGridWeek' || value === 'timeGridDay' || (isHousehold && value === 'householdDay')) return value
  return window.matchMedia('(max-width: 639px)').matches ? 'timeGridDay' : 'timeGridWeek'
}

function initialDay(value: string | null) {
  if (value && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`)
    if (Number.isFinite(+date) && date.toISOString().slice(0, 10) === value) return value
  }
  return localDay(new Date())
}

function SpaceCalendar({ space, userId }: { space: SpaceWithMembership; userId: string }) {
  const { t, locale } = useAppTranslation()
  const navigate = useNavigate()
  const [search, setSearch] = useSearchParams()
  const tipKey = `rainver:calendar-agent-tip:${userId}`
  const [tipDismissed, setTipDismissed] = useState(() => {
    try {
      return localStorage.getItem(tipKey) === '1'
    } catch {
      return false
    }
  })
  const isHousehold = space.type === 'household'
  const calendar = useRef<FullCalendar>(null)
  const opener = useRef<HTMLElement | null>(null)
  const [view, setView] = useState<View>(() => firstView(search.get('view'), isHousehold))
  const [day, setDay] = useState(() => initialDay(search.get('date')))
  const [range, setRange] = useState<Range | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [loadError, setLoadError] = useState<LoadError | null>(null)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [target, setTarget] = useState<EditorTarget | null>(null)
  const [eventMissing, setEventMissing] = useState(false)
  const activeRead = useRef<AbortController | null>(null)
  const verifyMembership = useRef(false)
  const checkEvent = useRef<string | null>(null)
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const byCreator = view === 'householdDay'
  const denied = loadError === 'unavailable' || loadError === 'write_refused'
  const hasWriteRole = calendarWriteAllowed(result?.role ?? space.role)
  const current = !loadError && result?.range === range ? result : null
  const canWrite = hasWriteRole && current !== null && (!byCreator || current.members !== null)
  const events = current?.events ?? emptyEvents

  useEffect(() => {
    if (search.get('view') === view && search.get('date') === day) return
    const next = new URLSearchParams(search)
    next.set('view', view)
    next.set('date', day)
    setSearch(next, { replace: true, preventScrollReset: true })
  }, [day, search, setSearch, view])

  useEffect(() => {
    if (!range || denied) return
    const controller = new AbortController()
    const { signal } = controller
    activeRead.current = controller
    setLoading(true)
    setLoadError(null)
    setEventMissing(false)
    const eventId = checkEvent.current

    async function load(visibleRange: Range) {
      if (eventId) {
        // A write 404 also covers Space denial. Confirm both the missing event
        // and current Space access before showing any calendar data again.
        const missing = await calendarApi.get(space.id, eventId, signal).then(
          () => false,
          error => {
            if (error instanceof ApiRequestError && error.status === 404) return true
            throw error
          },
        )
        if (!missing) return 'write_refused'
      }

      let role: SpaceWithMembership['role'] | undefined
      if (verifyMembership.current) {
        const membership = (await authApi.mySpaces({ signal })).find(item => item.id === space.id)
        if (!membership || !calendarSpaceAvailable(membership)) return 'unavailable'
        role = membership.role
        if (eventId && !calendarWriteAllowed(role)) return 'write_refused'
      }

      const [events, members, applicationTasks] = await Promise.all([
        calendarApi.list(space.id, { ...visibleRange, time_zone: timeZone }, signal),
        byCreator ? spacesApi.members(space.id, { spaceId: space.id, signal }).catch(error => {
          if (accessDenied(error)) throw error
          throw new RosterLoadError()
        }) : null,
        byCreator ? {items: []} : calendarApi.applicationTasks(space.id, {...visibleRange, time_zone: timeZone}, signal)
          .catch(error => {
            // Existing clients deploy independently from the new optional projection.
            if (error instanceof ApiRequestError && error.status === 404) return {items: []}
            throw error
          }),
      ])
      return { range: visibleRange, events, members, role, applicationTasks: applicationTasks.items }
    }

    load(range).then(loaded => {
      if (signal.aborted) return
      checkEvent.current = null
      setLoading(false)
      if (typeof loaded === 'string') {
        setResult(null)
        setTarget(null)
        setLoadError(loaded)
        return
      }
      setResult(loaded)
      if (eventId) setEventMissing(true)
    }, error => {
      if (signal.aborted) return
      controller.abort()
      setResult(null)
      setTarget(null)
      setLoading(false)
      setLoadError(accessDenied(error) ? 'unavailable' : error instanceof RosterLoadError ? 'roster_failed' : 'failed')
    })
    return () => controller.abort()
  }, [byCreator, denied, range, revision, space.id, timeZone])

  useEffect(() => {
    if (!target && !loading) calendar.current?.getApi().unselect()
  }, [loading, target])

  const onDatesSet = useCallback(({ startStr, endStr, view: currentView }: DatesSetArg) => {
    // A local Date normalizes a skipped civil day to the following day.
    const next = { start_date: startStr.slice(0, 10), end_date: endStr.slice(0, 10) }
    setRange(previous => previous?.start_date === next.start_date && previous.end_date === next.end_date ? previous : next)
    setView(currentView.type as View)
    // A week has several possible selected days. Keep the civil date supplied
    // by the URL or picker while it belongs to the displayed week.
    setDay(selected => currentView.type === 'timeGridWeek' && selected >= next.start_date && selected < next.end_date
      ? selected : next.start_date)
  }, [])

  function chooseView(next: View) {
    calendar.current?.getApi().changeView(next, day)
  }

  function goToDay(next: string) {
    if (!next) return
    setDay(next)
    calendar.current?.getApi().gotoDate(next)
  }

  function openEditor(editor: EditorTarget, preserveOpenEditor = false) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setTarget(current => preserveOpenEditor && current ? current : editor)
  }

  function closeEditor() {
    setTarget(null)
    requestAnimationFrame(() => opener.current?.focus())
  }

  const eventById = useMemo(() => new Map(events.map(event => [event.id, event])), [events])
  const inputs = useMemo(() => {
    if (byCreator || !range) return events.map(calendarEventInput)
    const fold = visibleFold(range.start_date, range.end_date)
    return [...events.flatMap(event => timeGridInputs(event, fold)), ...(current?.applicationTasks ?? []).map(task => ({
      id: `task:${task.id}`, title: task.title, allDay: task.due_date_only,
      start: task.due_date_only ? task.due_at.slice(0,10) : task.due_at,
      extendedProps: {task},
    }))]
  }, [byCreator, current?.applicationTasks, events, range, locale])
  const household = current?.members ? {
    events: eventById, members: current.members,
    openEvent: (event: CalendarEvent) => openEditor({ event, schedule: event.schedule }),
  } : null
  const views: { id: View; label: string }[] = [
    { id: 'timeGridWeek', label: t('calendar_ui.week') },
    { id: 'timeGridDay', label: t('calendar_ui.day') },
    ...(isHousehold ? [{ id: 'householdDay' as const, label: t('calendar_ui.by_creator') }] : []),
  ]

  function retry() {
    if (denied) {
      checkEvent.current = null
      verifyMembership.current = true
    }
    setLoadError(null)
    setRevision(value => value + 1)
  }

  function writeRefused(eventId: string | null) {
    activeRead.current?.abort()
    verifyMembership.current = true
    closeEditor()
    setResult(null)
    setEventMissing(false)
    if (eventId) {
      checkEvent.current = eventId
      setLoading(true)
      setRevision(value => value + 1)
    } else {
      checkEvent.current = null
      setLoading(false)
      setLoadError('write_refused')
    }
  }

  return (
    <section className="rainver-calendar mx-auto grid min-w-0 max-w-screen-2xl gap-4 p-3 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{t('nav.calendar')}</h1>
          <p className="break-words text-sm text-muted-foreground">
            {isHousehold ? t('calendar_ui.shared_space', { name: space.name }) : space.name}
            {!denied && !hasWriteRole && <span className="ml-2">· {t('calendar_ui.read_only')}</span>}
          </p>
        </div>
        {canWrite && (
          <Button className="max-sm:min-h-[44px]" onClick={() => openEditor({ schedule: newTimedSchedule(defaultEventTime(day)) })}>
            <Plus aria-hidden="true" />{t('calendar_ui.new')}
          </Button>
        )}
        {userId && canWrite && !tipDismissed && (
          <div className="flex basis-full flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2">
            <p className="text-sm text-muted-foreground">{t('calendar_ui.agent_tip')}</p>
            <Button variant="ghost" size="sm" className="max-sm:min-h-[44px]" onClick={() => {
              setTipDismissed(true)
              try { localStorage.setItem(tipKey, '1') } catch { /* Storage can be unavailable. */ }
            }}>{t('calendar_ui.dismiss_agent_tip')}</Button>
          </div>
        )}
      </header>
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="icon" className="max-sm:size-[44px]" aria-label={t('calendar_ui.previous')} onClick={() => calendar.current?.getApi().prev()}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button variant="outline" size="icon" className="max-sm:size-[44px]" aria-label={t('calendar_ui.next')} onClick={() => calendar.current?.getApi().next()}>
            <ChevronRight aria-hidden="true" />
          </Button>
          <Button variant="outline" className="max-sm:min-h-[44px]" onClick={() => goToDay(localDay(new Date()))}>{t('calendar_ui.today')}</Button>
          <DatePicker portal triggerClassName="max-sm:min-h-[44px]" value={day} onChange={goToDay} ariaLabel={t('calendar_ui.go_to_date')} />
        </div>
        <div role="group" aria-label={t('calendar_ui.views')} className="flex flex-wrap gap-1">
          {views.map(item => (
            <Button key={item.id} size="sm" className="max-sm:min-h-[44px]" variant={item.id === view ? 'secondary' : 'ghost'}
              aria-pressed={item.id === view} onClick={() => chooseView(item.id)}>
              {item.label}
            </Button>
          ))}
        </div>
      </div>
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{t('calendar_ui.display_zone', { zone: timeZone })}</span>
        {loading && <span role="status">{t('calendar_ui.loading')}</span>}
      </div>
      {loadError && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2">
          <p role="alert" className="text-sm">
            {t(`calendar_ui.${loadError}`)}
          </p>
          <Button size="sm" variant="outline" onClick={retry}>{t('calendar_ui.retry')}</Button>
        </div>
      )}
      {eventMissing && !loadError && <p role="status" className="text-sm">{t('calendar_ui.event_missing')}</p>}
      <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card" data-calendar-view={view}
        aria-busy={loading}>
        <HouseholdDayContext.Provider value={household}>
          <FullCalendar ref={calendar} plugins={plugins} locales={locales}
            locale={locale === 'zh-CN' ? 'zh-cn' : 'en-gb'}
            initialView={view} initialDate={day} timeZone="local"
            firstDay={1} headerToolbar={false} height={view === 'householdDay' ? 'auto' : 'clamp(24rem, 64dvh, 52rem)'} scrollTime="08:00:00"
            datesSet={onDatesSet} events={inputs} nowIndicator
            selectable={space.type === 'personal' && canWrite}
            selectMinDistance={5} selectMirror unselectAuto={false}
            select={({ start, end, startStr, endStr, allDay, view: selectedView }) => {
              if (space.type !== 'personal' || !canWrite) {
                selectedView.calendar.unselect()
                return
              }
              openEditor({ schedule: allDay
                ? { kind: 'all_day', start_date: startStr, end_date: endStr }
                : { kind: 'timed', starts_at: start.toISOString(), ends_at: end.toISOString(), time_zone: timeZone } })
            }}
            slotEventOverlap={false} eventInteractive allDayText={t('calendar_ui.all_day')}
            slotLabelFormat={{ hour: '2-digit', minute: '2-digit', hour12: false }}
            eventTimeFormat={{ hour: '2-digit', minute: '2-digit', hour12: false }}
            navLinks={view === 'timeGridWeek'}
            navLinkDayClick="timeGridDay"
            eventContent={({ event, isStart, isEnd }) => {
              const { foldLabel, foldRange, endpoint } = event.extendedProps
              if (!foldLabel || (endpoint === 'start' && !isEnd) || (endpoint === 'end' && !isStart)) return true
              const prefix = endpoint === 'start' ? t('calendar_ui.start') : endpoint === 'end' ? t('calendar_ui.end') : ''
              return <span className="calendar-fold-label" title={`${event.title} · ${foldRange}`}>
                {prefix && prefix + ' '}{foldLabel} · {event.title}
              </span>
            }}
            eventClick={({ event, el }) => {
              const task = event.extendedProps.task as PhdCalendarTask | undefined
              if (task) {
                void navigate(spacePath(space.id, task.application_id
                  ? `/projects/${encodeURIComponent(task.project_id)}/plugins/phd_application/board?record=${encodeURIComponent(task.application_id)}`
                  : projectTaskHref(task.project_id, task.id)))
                return
              }
              const selected = eventById.get(event.extendedProps.sourceId ?? event.id)
              if (!selected) return
              openEditor({ event: selected, schedule: selected.schedule })
              opener.current = el
            }}
            dateClick={({ date, dateStr, allDay }) => {
              if (canWrite) openEditor({ schedule: allDay
                ? { kind: 'all_day', start_date: dateStr, end_date: addCalendarDays(dateStr, 1) }
                : newTimedSchedule(date) }, true)
            }}
          />
        </HouseholdDayContext.Provider>
      </div>
      {target && !loadError && <CalendarEditor spaceId={space.id} target={target} canWrite={canWrite}
        timeZone={timeZone} onClose={closeEditor}
        onChanged={() => { setLoading(true); closeEditor(); setEventMissing(false); setRevision(value => value + 1) }}
        onRefused={writeRefused}
      />}
    </section>
  )
}

export default function CalendarPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, spaces, spacesLoading, userId } = useSpace()
  const space = spaces.find(item => item.id === activeSpaceId)
  if (!space || !calendarSpaceAvailable(space)) {
    return <section className="p-6">
      <h1 className="text-xl font-semibold">{t('nav.calendar')}</h1>
      <p role={spacesLoading ? 'status' : 'alert'} className="mt-2 text-sm text-muted-foreground">
        {t(spacesLoading ? 'calendar_ui.loading' : 'calendar_ui.unavailable')}
      </p>
    </section>
  }
  return <SpaceCalendar key={`${userId}:${space.id}`} space={space} userId={userId} />
}
