import { useId, useRef, useState, type FormEvent } from 'react'
import type { CalendarEvent, OperationInput } from '@rainver/protocol'
import { ApiRequestError } from '../../api/transport'
import { calendarApi } from '../../api/calendar'
import { Button } from '../../components/ui/button'
import { DatePicker } from '../../components/ui/date-picker'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Select } from '../../components/ui/select'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useAppTranslation } from '../../i18n'
import { scheduleFields, scheduleFromFields, timedLastDay } from './calendarDates'

type Schedule = CalendarEvent['schedule']

export type EditorTarget =
  | { event: CalendarEvent; schedule: Schedule }
  | { event?: undefined; schedule: Schedule }

export function CalendarEditor({ spaces, named, target, canWrite, timeZone, onClose, onChanged, onRefused }: {
  /** The calendars a new event may go to. */
  spaces: { id: string; name: string; type: string }[]
  /** Whether the page shows several calendars, so the event's own must be said, or asked for. */
  named: boolean
  target: EditorTarget
  canWrite: boolean
  timeZone: string
  onClose: () => void
  onChanged: () => void
  onRefused: (spaceId: string, checkEventId: string | null) => void
}) {
  const { t } = useAppTranslation()
  const id = useId()
  const { event, schedule: original } = target
  // An event stays in its calendar; a new one goes to the only one there is, or to the one chosen here.
  const [chosen, setChosen] = useState(spaces.length === 1 ? spaces[0]!.id : '')
  const spaceId = event?.space_id ?? chosen
  const shownSpace = spaces.find(item => item.id === spaceId)
  const spaceLabel = useSpaceLabel()
  const shownIn = spaceLabel(spaceId) ?? shownSpace?.name
  const [title, setTitle] = useState(event?.title ?? '')
  const [description, setDescription] = useState(event?.description ?? '')
  const [allDay, setAllDay] = useState(original.kind === 'all_day')
  const [start, setStart] = useState(() => scheduleFields(original).start)
  const [end, setEnd] = useState(() => scheduleFields(original).end)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const attempt = useRef<{ payload: string; key: string } | null>(null)
  const inFlight = useRef(false)

  function toggleAllDay(checked: boolean) {
    const startDay = start.slice(0, 10)
    const endDay = checked ? timedLastDay(end, original) : end.slice(0, 10)
    setStart(checked || !startDay ? startDay : `${startDay}T09:00`)
    setEnd(checked || !endDay ? endDay : `${endDay}T10:00`)
    setAllDay(checked)
  }

  async function mutate(fields?: OperationInput<'calendar.event.create'>) {
    if (!canWrite || !spaceId || inFlight.current) return
    const payload = JSON.stringify(fields ?? null)
    if (attempt.current?.payload !== payload) attempt.current = { payload, key: crypto.randomUUID() }
    const { key } = attempt.current

    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      if (fields && event) {
        const changes = {
          ...(fields.title !== event.title && { title: fields.title }),
          ...(fields.description !== event.description && { description: fields.description }),
          ...(JSON.stringify(fields.schedule) !== JSON.stringify(original) && { schedule: fields.schedule }),
        }
        if (!Object.keys(changes).length) {
          onClose()
          return
        }
        await calendarApi.update(spaceId, event.id, changes, key)
      } else if (fields) {
        await calendarApi.create(spaceId, fields, key)
      } else if (event) {
        await calendarApi.remove(spaceId, event.id, key)
      }
      onChanged()
    } catch (failure) {
      if (failure instanceof ApiRequestError && [401, 403, 404].includes(failure.status)) {
        onRefused(spaceId, failure.status === 404 ? event?.id ?? null : null)
      } else {
        setError(t('calendar_ui.save_failed'))
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (removing) return
    const schedule = scheduleFromFields(allDay, start, end, original)
    if (!spaceId) {
      setError(t('calendar_ui.choose_calendar'))
      return
    }
    if (!title.trim() || !schedule) {
      setError(t('calendar_ui.invalid_fields'))
      return
    }
    void mutate({ title: title.trim(), description: description || null, schedule })
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose() }}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto" showClose={!busy}>
        <DialogHeader>
          <DialogTitle>{t(event ? (canWrite ? 'calendar_ui.edit' : 'calendar_ui.details') : 'calendar_ui.new')}</DialogTitle>
          <DialogDescription>{allDay ? t('calendar_ui.all_day_dates') : t('calendar_ui.display_zone', { zone: timeZone })}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <fieldset disabled={busy || !canWrite || removing} className="grid min-w-0 gap-3">
            {named && <div className="grid gap-1.5 text-sm">
              <span>{t('calendar_ui.calendar')}</span>
              {event || spaces.length === 1
                ? <p className="break-words text-muted-foreground">{shownIn}</p>
                : <Select value={chosen} ariaLabel={t('calendar_ui.calendar')}
                    options={[{ value: '', label: t('calendar_ui.choose_calendar'), disabled: true }, ...spaces.map(item => ({ value: item.id, label: spaceLabel(item.id) ?? item.name }))]} onChange={setChosen} />}
              {!event && shownSpace?.type === 'household' && <p className="text-xs text-muted-foreground">{t('calendar_ui.shared_space', { name: shownIn })}</p>}
            </div>}
            <label className="grid gap-1.5 text-sm" htmlFor={`${id}-title`}>
              {t('calendar_ui.event_title')}
              <Input id={`${id}-title`} required maxLength={256} value={title} onChange={e => setTitle(e.target.value)} />
            </label>
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" checked={allDay} onChange={e => toggleAllDay(e.target.checked)} />
              {t('calendar_ui.all_day')}
            </label>
            {([['start', start, setStart], ['end', end, setEnd]] as const).map(([field, value, setValue]) => {
              const label = t(field === 'start' ? 'calendar_ui.start' : allDay ? 'calendar_ui.last_day' : 'calendar_ui.end')
              return allDay ? (
                <div className="grid gap-1.5 text-sm" key={field}>
                  <span>{label}</span>
                  <DatePicker value={value} onChange={setValue} ariaLabel={label} disabled={busy || !canWrite || removing} />
                </div>
              ) : (
                <label className="grid gap-1.5 text-sm" key={field}>
                  {label}
                  <Input type="datetime-local" required value={value} onChange={e => setValue(e.target.value)} />
                </label>
              )
            })}
            <label className="grid gap-1.5 text-sm">
              {t('calendar_ui.description')}
              <Textarea maxLength={10000} rows={3} value={description} onChange={e => setDescription(e.target.value)} />
            </label>
          </fieldset>
          {removing && <p className="mt-3 text-sm">{t('calendar_ui.confirm_delete', { title: event?.title })}</p>}
          {error && <p role="alert" className="mt-3 break-words text-sm text-destructive">{error}</p>}
          <DialogFooter className="flex-wrap">
            {event && canWrite && (removing ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRemoving(false)}>{t('calendar_ui.back')}</Button>
            ) : (
              <Button type="button" className="mr-auto" variant="ghost" disabled={busy} onClick={() => setRemoving(true)}>{t('calendar_ui.delete')}</Button>
            ))}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('core_ui.dialog.close')}</Button>
            {canWrite && (removing ? (
              <Button type="button" variant="destructive" disabled={busy} onClick={() => void mutate()}>{t('calendar_ui.confirm_remove')}</Button>
            ) : <Button type="submit" disabled={busy}>{t('calendar_ui.save')}</Button>)}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
