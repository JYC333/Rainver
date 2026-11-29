import { createContext, useContext } from 'react'
import { createPlugin, sliceEvents } from '@fullcalendar/core'
import type { CalendarEvent } from '@rainver/protocol'
import type { SpaceMember } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { localDay } from './calendarDates'

export const HouseholdDayContext = createContext<{
  members: SpaceMember[]
  events: Map<string, CalendarEvent>
  openEvent: (event: CalendarEvent) => void
} | null>(null)

function HouseholdDay(props: Parameters<typeof sliceEvents>[0]) {
  const { t } = useAppTranslation()
  const model = useContext(HouseholdDayContext)
  if (!model) return null

  const grouped = new Map(model.members.map(member => [member.user_id, [] as CalendarEvent[]]))
  const unknown: CalendarEvent[] = []
  for (const { def } of sliceEvents(props)) {
    const event = model.events.get(def.publicId)
    if (!event) continue
    const lane = event.created_by_user_id ? grouped.get(event.created_by_user_id) : undefined
    const targetLane = lane ?? unknown
    targetLane.push(event)
  }

  const lanes = model.members.map(member => ({
    id: member.user_id, name: member.display_name || t('calendar_ui.unknown_creator'), events: grouped.get(member.user_id) ?? [],
  }))
  if (unknown.length || !lanes.length) {
    lanes.push({ id: '', name: t('calendar_ui.unknown_creator'), events: unknown })
  }

  const day = props.dateProfile.currentRange.start.toISOString().slice(0, 10)
  function timeLabel(event: CalendarEvent) {
    if (event.schedule.kind === 'all_day') return t('calendar_ui.all_day')
    const { starts_at, ends_at } = event.schedule
    const start = localDay(new Date(starts_at)) === day ? formatTime(starts_at) : formatDateTime(starts_at)
    const end = localDay(new Date(ends_at)) === day ? formatTime(ends_at) : formatDateTime(ends_at)
    return `${start} – ${end}`
  }

  return (
    <div className="min-w-0">
      <p className="border-b border-border px-3 py-2 text-xs text-muted-foreground">{t('calendar_ui.creator_explanation')}</p>
      <div className="flex divide-x divide-border overflow-x-auto" role="region" aria-label={t('calendar_ui.by_creator')} tabIndex={0}>
        {lanes.map(lane => (
          <section key={lane.id} className="min-w-44 flex-1">
            <h3 className="break-words border-b border-border bg-muted px-3 py-2 text-sm font-medium">{lane.name}</h3>
            <ul className="grid gap-2 p-2">
              {[...lane.events].sort((a, b) => {
                const start = (event: CalendarEvent) => event.schedule.kind === 'all_day' ? '' : event.schedule.starts_at
                return start(a).localeCompare(start(b)) || a.title.localeCompare(b.title)
              }).map(event => (
                <li key={event.id}>
                  <Button variant="outline" onClick={() => model.openEvent(event)}
                    className="h-auto min-h-11 w-full flex-col items-start gap-0.5 whitespace-normal px-3 py-2 text-left text-foreground">
                    <span className="w-full break-words">{event.title}</span>
                    <span className="text-xs font-normal text-muted-foreground">{timeLabel(event)}</span>
                  </Button>
                </li>
              ))}
              {!lane.events.length && <li className="px-1 py-2 text-xs text-muted-foreground">{t('calendar_ui.no_events')}</li>}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}

export const householdDayPlugin = createPlugin({
  name: 'rainver-household-day',
  views: {
    householdDay: {
      // Return a React element so the connector mounts hooks in its React portal.
      component: (props: Parameters<typeof sliceEvents>[0]) => <HouseholdDay {...props} />,
      duration: { days: 1 },
    },
  },
})
