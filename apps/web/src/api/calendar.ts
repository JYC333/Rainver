import type { CalendarEvent, CalendarList, CalendarRange, PhdCalendarTask, OperationInput, OperationOutput } from '@rainver/protocol'
import { operationAt } from './operations'
import { get } from './transport'

const collection = '/calendar/events'
const eventPath = (id: string) => `${collection}/${encodeURIComponent(id)}`
type EventFields = OperationInput<'calendar.event.create'>
type EventChanges = Omit<OperationInput<'calendar.event.update'>, 'event_id'>

export const calendarApi = {
  get: (spaceId: string, id: string, signal: AbortSignal) => get<CalendarEvent>(eventPath(id), { spaceId, signal }),
  async list(spaceId: string, range: Omit<CalendarRange, 'limit' | 'offset' | 'cursor'>, signal: AbortSignal): Promise<CalendarEvent[]> {
    const items = new Map<string, CalendarEvent>()
    const params = new URLSearchParams({ ...range, limit: '200', cursor: '' })
    while (true) {
      const page: CalendarList = await get(`${collection}?${params}`, { spaceId, signal })
      for (const event of page.items) items.set(event.id, event)
      if (page.next_cursor) {
        params.set('cursor', page.next_cursor)
      } else if (page.next_cursor === undefined && page.next_offset !== null) {
        // Servers predating cursor support return only next_offset.
        params.delete('cursor')
        params.set('offset', String(page.next_offset))
      } else break
    }
    return [...items.values()]
  },
  applicationTasks: (spaceId: string, range: Omit<CalendarRange, 'limit' | 'offset' | 'cursor'>, signal: AbortSignal) =>
    get<{items: PhdCalendarTask[]}>(`/calendar/application-tasks?${new URLSearchParams(range)}`, {spaceId, signal}),
  create: (spaceId: string, fields: EventFields, key: string) =>
    operationAt<OperationOutput<'calendar.event.create'>>('POST', collection, fields, key, { spaceId }),
  update: (spaceId: string, id: string, fields: EventChanges, key: string) =>
    operationAt<OperationOutput<'calendar.event.update'>>('PATCH', eventPath(id), fields, key, { spaceId }),
  remove: (spaceId: string, id: string, key: string) =>
    operationAt<OperationOutput<'calendar.event.delete'>>('DELETE', eventPath(id), undefined, key, { spaceId }),
}
