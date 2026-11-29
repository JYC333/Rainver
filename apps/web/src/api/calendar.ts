import type { CalendarEvent, CalendarList, CalendarRange, OperationInput, OperationOutput } from '@rainver/protocol'
import { operationAt } from './operations'
import { get } from './transport'

const collection = '/calendar/events'
const eventPath = (id: string) => `${collection}/${encodeURIComponent(id)}`
type EventFields = OperationInput<'calendar.event.create'>
type EventChanges = Omit<OperationInput<'calendar.event.update'>, 'event_id'>

export const calendarApi = {
  get: (spaceId: string, id: string, signal: AbortSignal) => get<CalendarEvent>(eventPath(id), { spaceId, signal }),
  async list(spaceId: string, range: Omit<CalendarRange, 'limit' | 'offset'>, signal: AbortSignal): Promise<CalendarEvent[]> {
    const items = new Map<string, CalendarEvent>()
    let offset: number | null = 0
    while (offset !== null) {
      const params = new URLSearchParams({ ...range, limit: '200', offset: String(offset) })
      const page: CalendarList = await get(`${collection}?${params}`, { spaceId, signal })
      for (const event of page.items) items.set(event.id, event)
      offset = page.next_offset
    }
    return [...items.values()]
  },
  create: (spaceId: string, fields: EventFields, key: string) =>
    operationAt<OperationOutput<'calendar.event.create'>>('POST', collection, fields, key, { spaceId }),
  update: (spaceId: string, id: string, fields: EventChanges, key: string) =>
    operationAt<OperationOutput<'calendar.event.update'>>('PATCH', eventPath(id), fields, key, { spaceId }),
  remove: (spaceId: string, id: string, key: string) =>
    operationAt<OperationOutput<'calendar.event.delete'>>('DELETE', eventPath(id), undefined, key, { spaceId }),
}
