// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { bandOf, buildHomeSchedule, byWindowEnd, nextDayStart, prioritise, type Deadline, type OverviewRecord } from '../../../../../../plugins/official/phd_application/web/src/homeSchedule'
import type { Contact } from '../../../../../../plugins/official/phd_application/web/src/records'
import type { NextTask } from '../../../../../../plugins/official/phd_application/web/src/viewKit'

// 2026-12-03 10:00 UTC; the local zones below are fixed offsets so the day boundary is deterministic.
const NOW = Date.parse('2026-12-03T10:00:00Z')
const zone = (hours: number) => (ms: number) => new Date(ms + hours * 3_600_000).toISOString().slice(0, 10)
const utc = zone(0)

function record(id: string, overrides: Partial<OverviewRecord> = {}): OverviewRecord {
  return { id, track: 'phd', institution: `Uni ${id}`, program: 'PhD', status: 'preparing', submission: null,
    opportunity_closed: false, pending_materials: 0, items: [], ...overrides }
}
function deadline(id: string, due_on: string | null, overrides: Partial<Deadline> = {}): Deadline {
  return { id, revision: 1, kind: 'application', label: null, due_on, task_id: null, state: ['meeting','interview'].includes(overrides.kind ?? '') ? 'event' : 'action', ...overrides }
}
function task(id: string, overrides: Partial<NextTask> = {}): NextTask {
  return { id, title: `Task ${id}`, due_at: null, status: 'ready', priority: 'normal', updated_at: '2026-12-01T00:00:00Z', ...overrides }
}
function contact(id: string, overrides: Partial<Contact> = {}): Contact {
  return { id, application_ids: [], name: `Contact ${id}`, role: 'supervisor', email: null, affiliation: null, note: null, events: 1,
    last_event: { occurred_on: '2026-11-20', channel: 'email', direction: 'outbound', response: 'awaiting', next_step: null }, ...overrides }
}
const build = (input: { records?: OverviewRecord[]; tasks?: NextTask[]; contacts?: Contact[]; now?: number; dayOf?: (ms: number) => string;
  urgentOpportunities?: { id: string; title: string; at: string }[] }) =>
  buildHomeSchedule({ now: input.now ?? NOW, records: input.records ?? [], tasks: input.tasks ?? [], contacts: input.contacts ?? [],
    urgentOpportunities: input.urgentOpportunities, dayOf: input.dayOf ?? utc })
const agendaKeys = (schedule: ReturnType<typeof build>) =>
  Object.fromEntries(schedule.days.filter(day => day.entries.length).map(day => [day.day, day.entries.map(entry => entry.key)]))

describe('PhD home ordering', () => {
  it('orders reached dated work by date, then explicit priority, then other undated work, with stable ties', () => {
    const schedule = build({
      records: [
        record('a', { items: [deadline('late', '2026-12-01'), deadline('soon', '2026-12-10')] }),
        record('b', { status: 'offer', items: [deadline('offer', null, {kind: 'offer_reply'})] }),
      ],
      tasks: [
        task('today', { due_at: '2026-12-03T00:00:00.000Z', due_date_only: true }),
        task('urgent', { priority: 'urgent', updated_at: '2026-12-02T00:00:00Z' }),
        task('high-old', { priority: 'high', updated_at: '2026-11-01T00:00:00Z' }),
        task('high-new', { priority: 'high', updated_at: '2026-11-30T00:00:00Z' }),
        task('plain-new', { updated_at: '2026-12-02T00:00:00Z' }),
        task('plain-old', { updated_at: '2026-11-02T00:00:00Z' }),
      ],
    })
    expect(schedule.now.map(item => item.key)).toEqual([
      'a:late', 'today', 'a:soon', 'urgent', 'high-old', 'high-new', 'plain-old', 'plain-new', 'b:offer',
    ])
    expect(schedule.now.map(item => item.tier)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2])
    expect(schedule.now[0]).toMatchObject({ state: 'overdue', due: { day: '2026-12-01' } })
    expect(schedule.now[1].state).toBe('open')
  })

  it('keeps work with a future start date on the agenda and moves it to Now when the start arrives', () => {
    const tasks = [task('later', { start_after: '2026-12-05T09:00:00Z', due_at: '2026-12-08T00:00:00.000Z', due_date_only: true })]
    const before = build({ tasks })
    expect(before.now).toEqual([])
    expect(agendaKeys(before)).toEqual({ '2026-12-05': ['later:start'], '2026-12-08': ['later:due'] })

    const sameDayEarly = build({ tasks, now: Date.parse('2026-12-05T08:00:00Z') })
    expect(sameDayEarly.now).toEqual([])
    expect(agendaKeys(sameDayEarly)).toEqual({ '2026-12-05': ['later:start'], '2026-12-08': ['later:due'] })

    const after = build({ tasks, now: Date.parse('2026-12-05T09:00:00Z') })
    expect(after.now.map(item => [item.key, item.started, item.tier])).toEqual([['later', true, 0]])
    // The start and due stay on their own days.
    expect(agendaKeys(after)).toEqual({ '2026-12-05': ['later:start'], '2026-12-08': ['later:due'] })
  })

  it('places exact instants on the local day and keeps date-only values on their calendar day', () => {
    const tasks = [
      task('evening', { due_at: '2026-12-03T17:30:00Z' }),
      task('day-only', { due_at: '2026-12-05T00:00:00.000Z', due_date_only: true }),
    ]
    const records = [record('r', { items: [deadline('d', '2026-12-04')] })]
    expect(agendaKeys(build({ tasks, records, dayOf: zone(8) }))).toEqual({ '2026-12-04': ['evening:due', 'r:d:due'], '2026-12-05': ['day-only:due'] })
    expect(agendaKeys(build({ tasks, records, dayOf: zone(-8) }))).toEqual({ '2026-12-03': ['evening:due'], '2026-12-04': ['r:d:due'], '2026-12-05': ['day-only:due'] })
    // Late evening in UTC-8 is already the next local day for "today".
    const lateEvening = build({ tasks, records, dayOf: zone(-8), now: Date.parse('2026-12-04T09:00:00Z') })
    expect(lateEvening.today).toBe('2026-12-04')
    expect(lateEvening.now.find(item => item.key === 'evening')?.state).toBe('overdue')
  })

  it('shows a linked Task and deadline once, with the deadline date and the Task start, status and completion', () => {
    const records = [record('r', { items: [
      deadline('d1', '2026-12-06', { task_id: 't1' }),
      deadline('d2', '2026-12-04', { task_id: 't2', state: 'done' }),
      deadline('d3', '2026-12-05', { task_id: 't3', state: 'cancelled' }),
    ] })]
    const tasks = [
      task('t1', { due_at: '2026-11-01T00:00:00.000Z', due_date_only: true, start_after: '2026-12-05T00:00:00Z' }),
      task('t2', { status: 'done' }),
      task('t3', { status: 'cancelled' }),
    ]
    const schedule = build({ records, tasks })
    expect(schedule.now).toEqual([])
    expect(agendaKeys(schedule)).toEqual({ '2026-12-04': ['r:d2:due'], '2026-12-05': ['r:d1:start'], '2026-12-06': ['r:d1:due'] })
    expect(schedule.days[1].entries[0].item).toMatchObject({ state: 'done', task: { id: 't2' } })
    expect(schedule.days[2].entries[0]).toMatchObject({ mark: 'start', when: { day: '2026-12-05' }, item: { due: { day: '2026-12-06' } } })
  })

  it('follows a rescheduled deadline out of the window to the next later item', () => {
    const at = (due: string) => build({ records: [record('r', { items: [deadline('d', due)] })] })
    expect(agendaKeys(at('2026-12-05'))).toEqual({ '2026-12-05': ['r:d:due'] })
    const moved = at('2026-12-20')
    expect(agendaKeys(moved)).toEqual({})
    expect(moved.beyond).toMatchObject({ key: 'r:d:due', when: { day: '2026-12-20' } })
    expect(moved.now.map(item => item.key)).toEqual(['r:d'])
  })

  it('keeps meetings on the agenda, asks for attendance after the day and drops attended meetings', () => {
    const records = [record('r', { status: 'interview', items: [
      deadline('m-next', '2026-12-04', { kind: 'meeting' }),
      deadline('m-past', '2026-12-01', { kind: 'interview' }),
      deadline('m-done', '2026-12-02', { kind: 'meeting', attended: true }),
      deadline('m-far', '2027-01-15', { kind: 'meeting' }),
    ] })]
    const schedule = build({ records })
    expect(schedule.now.map(item => [item.key, item.kind])).toEqual([['r:m-past', 'attendance']])
    expect(agendaKeys(schedule)).toEqual({ '2026-12-04': ['r:m-next'] })
    expect(schedule.beyond?.key).toBe('r:m-far')
  })

  it('offers attendance confirmation only once the server-checked UTC date has passed', () => {
    const records = [record('r', { status: 'interview', items: [deadline('m', '2026-12-03', { kind: 'meeting' })] })]
    // 02:00 on Dec 4 in UTC+8 is still Dec 3 in UTC: the meeting has passed locally but cannot be confirmed yet.
    const early = build({ records, dayOf: zone(8), now: Date.parse('2026-12-03T18:00:00Z') })
    expect(early.now.map(item => [item.key, item.kind, item.confirmable])).toEqual([['r:m', 'attendance', false]])
    const later = build({ records, dayOf: zone(8), now: Date.parse('2026-12-04T00:30:00Z') })
    expect(later.now.map(item => [item.key, item.confirmable])).toEqual([['r:m', true]])
    // Evening of Dec 3 in UTC-8 is Dec 4 in UTC: the meeting is still today locally and stays on the agenda.
    const evening = build({ records, dayOf: zone(-8), now: Date.parse('2026-12-04T05:00:00Z') })
    expect(evening.now).toEqual([])
    expect(agendaKeys(evening)).toEqual({ '2026-12-03': ['r:m'] })
  })

  it('distinguishes closed opportunities from recoverable overdue work', () => {
    const schedule = build({ records: [
      record('closed', { opportunity_closed: true, items: [deadline('gone', '2026-11-30', {state: 'cancelled'})] }),
      record('open', { items: [deadline('missed', '2026-11-30')] }),
    ] })
    expect(schedule.now.map(item => [item.key, item.state])).toEqual([['open:missed', 'overdue'], ['closed:closed', 'closed']])
  })

  it('promotes only the supplied urgent verified match as dated work', () => {
    const schedule = build({ urgentOpportunities: [{ id: 'o', title: 'Systems call', at: '2026-12-06T12:00:00Z' }], tasks: [task('plain')] })
    expect(schedule.now.map(item => [item.key, item.kind, item.tier])).toEqual([['o', 'opportunity', 0], ['plain', 'task', 2]])
    expect(agendaKeys(schedule)).toEqual({ '2026-12-06': ['o:due'] })
  })

  it('keeps waiting items and contact follow-up visible, including reached dates', () => {
    const records = [
      record('sub', { status: 'submitted', items: [deadline('dec', '2026-12-20', { kind: 'decision', state: 'waiting' })] }),
      record('rev', { status: 'under_review', items: [deadline('ref', '2026-12-02', { kind: 'references', state: 'waiting' })] }),
      record('quiet', { status: 'waitlisted' }),
    ]
    const contacts = [
      contact('c1', { application_ids: ['sub'], last_event: { occurred_on: '2026-11-25', channel: 'email', direction: 'outbound', response: 'awaiting', next_step: 'Chase after the open day' } }),
      contact('c-archived', { application_ids: ['gone'] }),
      contact('c-replied', { last_event: { occurred_on: '2026-11-26', channel: 'email', direction: 'inbound', response: 'replied', next_step: null } }),
    ]
    const schedule = build({ records, contacts })
    expect(schedule.waiting.map(item => item.key)).toEqual(['rev:ref','sub:dec','c1','sub','quiet','rev'])
    expect(schedule.waiting[0]).toMatchObject({followUpArrived: true, status: 'overview_waiting_references'})
    expect(schedule.waiting[1]).toMatchObject({status: 'overview_item_waiting', followUp: {day: '2026-12-20'}})
    expect(schedule.waiting[2]).toMatchObject({status: 'response.awaiting', lastContact: {day: '2026-11-25', channel: 'email'}})
    expect(schedule.waiting[3]).toMatchObject({status: 'status.submitted', lastContact: {day: '2026-11-25', channel: 'email'}})
    expect(schedule.now).toEqual([])
    // The decision date is after the window: it is the next later date.
    expect(schedule.beyond).toMatchObject({ key: 'sub:dec', when: { day: '2026-12-20' } })
  })

  it('keeps an interview without a confirmed meeting date in Waiting until a meeting date is recorded', () => {
    const contacts = [contact('prof', { application_ids: ['iv'], last_event: { occurred_on: '2026-11-28', channel: 'email', direction: 'inbound', response: 'positive', next_step: null } })]
    const candidate = build({ records: [record('iv', { status: 'interview' })], contacts })
    expect(candidate.now).toEqual([])
    expect(agendaKeys(candidate)).toEqual({})
    expect(candidate.waiting).toEqual([expect.objectContaining({ key: 'iv', status: 'overview_interview_unscheduled', lastContact: { day: '2026-11-28', channel: 'email' } })])
    expect(candidate.waiting[0].followUp).toBeUndefined()

    const confirmed = build({ records: [record('iv', { status: 'interview', items: [deadline('m', '2026-12-04', { kind: 'interview' })] })], contacts })
    expect(confirmed.waiting).toEqual([])
    expect(agendaKeys(confirmed)).toEqual({ '2026-12-04': ['iv:m'] })
  })

  it('returns an empty window and no later item when nothing is recorded', () => {
    const schedule = build({})
    expect(schedule.now).toEqual([])
    expect(schedule.waiting).toEqual([])
    expect(schedule.beyond).toBeNull()
    expect(schedule.days.map(day => day.day)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'])
    expect(schedule.days.every(day => day.entries.length === 0)).toBe(true)
  })

  it('settles a deadline and a follow-up by the linked Task state the summary releases, even when the Board omits the Task', () => {
    const records = [
      record('prep', { items: [
        deadline('cancelled', '2026-12-01', { task_id: 'gone', state: 'cancelled' }),
        deadline('done', '2026-12-05', { task_id: 'finished', state: 'done' }),
        deadline('refs', '2026-12-02', { kind: 'references', task_id: 'refs-task', state: 'cancelled' }),
      ] }),
      record('sub', { status: 'submitted', items: [
        deadline('refs-done', '2026-12-02', { kind: 'references', task_id: 'r1', state: 'done' }),
        deadline('dec', '2026-12-06', { kind: 'decision', task_id: 'd1', state: 'cancelled' }),
      ] }),
    ]
    // The Board lists neither the cancelled nor the done Tasks: the summary's state decides.
    const schedule = build({ records })
    expect(schedule.now).toEqual([])
    expect(agendaKeys(schedule)).toEqual({ '2026-12-05': ['prep:done:due'] })
    expect(schedule.days[2].entries[0].item.state).toBe('done')
    expect(schedule.waiting.map(item => [item.key, item.followUp, item.followUpArrived])).toEqual([['sub', undefined, undefined]])
    // A refreshed summary resolves the current Task state. A stale Board read must not override it.
    const staleBoard = build({records, tasks: [task('finished', {status: 'in_progress'})]})
    expect(staleBoard.now).toEqual([])
    records[0].items[1].state = 'action'
    expect(build({records}).now.map(item => item.key)).toEqual(['prep:done'])
  })

  it('keeps disputed dates, their open Core Task and pending Task settlement actionable', () => {
    const records = [record('review', {items: [
      deadline('date-in-review', '2026-12-04', {state: 'review', task_id: 'core-task'}),
      deadline('receipt', '2026-12-05', {state: 'done', task_id: 'pending', settlement_pending: true}),
    ]})]
    const schedule = build({records, tasks: [
      task('core-task', {due_at: '2026-12-06T00:00:00Z', due_date_only: true}),
      task('pending', {due_at: '2026-12-05T00:00:00Z', due_date_only: true}),
    ]})
    expect(schedule.now.map(item => item.key)).toEqual(['review:date-in-review', 'review:receipt', 'core-task'])
    expect(agendaKeys(schedule)).toMatchObject({
      '2026-12-04': ['review:date-in-review:due'],
      '2026-12-05': ['review:receipt:due'],
      '2026-12-06': ['core-task:due'],
    })
  })

  it('puts a cross-day start and due on their own days, each with its own time and mark, ordered by that time', () => {
    const tasks = [
      task('report', { start_after: '2026-12-03T09:00:00Z', due_at: '2026-12-05T17:00:00Z' }),
      task('noon', { due_at: '2026-12-03T12:00:00Z' }),
      task('morning', { due_at: '2026-12-05T08:00:00Z' }),
    ]
    // The start (09:00) has passed: today shows the start, never the due time two days later.
    const schedule = build({ tasks })
    expect(agendaKeys(schedule)).toEqual({ '2026-12-03': ['report:start', 'noon:due'], '2026-12-05': ['morning:due', 'report:due'] })
    expect(schedule.days[0].entries[0]).toMatchObject({ mark: 'start', when: { day: '2026-12-03', at: Date.parse('2026-12-03T09:00:00Z') } })
    expect(schedule.days[2].entries[1]).toMatchObject({ mark: 'due', when: { day: '2026-12-05', at: Date.parse('2026-12-05T17:00:00Z') } })
    expect(schedule.now.find(item => item.key === 'report')).toMatchObject({ started: true, state: 'open' })
    // On one day, the start shows until it arrives and the due afterwards.
    const sameDay = [task('same', { start_after: '2026-12-03T11:00:00Z', due_at: '2026-12-03T17:00:00Z' })]
    expect(build({ tasks: sameDay }).days[0].entries.map(entry => [entry.key, entry.when.at])).toEqual([['same:start', Date.parse('2026-12-03T11:00:00Z')]])
    expect(build({ tasks: sameDay, now: Date.parse('2026-12-03T11:00:00Z') }).days[0].entries.map(entry => entry.key)).toEqual(['same:due'])
  })

  it('places a waiting reference and decision date on the agenda', () => {
    const records = [
      record('ref', { status: 'preparing', items: [deadline('refs', '2026-12-05', { kind: 'references', state: 'waiting' })] }),
      record('dec', { status: 'under_review', items: [deadline('decision', '2026-12-03', { kind: 'decision', state: 'waiting' })] }),
    ]
    const schedule = build({ records })
    expect(agendaKeys(schedule)).toEqual({ '2026-12-03': ['dec:decision'], '2026-12-05': ['ref:refs'] })
    expect(schedule.days[2].entries[0].mark).toBeUndefined()
    expect(schedule.now).toEqual([])
    expect(schedule.waiting.find(item => item.key === 'ref:refs')).toMatchObject({ followUp: { day: '2026-12-05' } })
  })

  it('starts a reference or decision follow-up at its visible linked Task\'s start, keeping the recorded date as its due', () => {
    const records = [
      record('sub', { status: 'submitted', items: [deadline('refs', '2026-12-06', { kind: 'references', task_id: 'ref-task' })] }),
      record('rev', { status: 'under_review', items: [deadline('decision', '2026-12-08', { kind: 'decision', task_id: 'dec-task' })] }),
    ]
    const tasks = [
      task('ref-task', { start_after: '2026-12-04T09:00:00Z' }),
      task('dec-task', { start_after: '2026-12-08T15:00:00Z' }),
    ]
    const before = build({ records, tasks, now: Date.parse('2026-12-04T08:59:00Z') })
    expect(before.now).toEqual([])
    expect(agendaKeys(before)).toEqual({ '2026-12-04': ['sub:refs:start'], '2026-12-06': ['sub:refs:due'], '2026-12-08': ['rev:decision:start'] })
    // The start is a refresh boundary, as for other dated work.
    expect(before.refreshAt).toBe(Date.parse('2026-12-04T09:00:00Z') + 1)

    const after = build({ records, tasks, now: before.refreshAt })
    expect(after.now).toHaveLength(1)
    expect(after.now[0]).toMatchObject({ key: 'sub:refs', kind: 'deadline', state: 'open', started: true,
      due: { day: '2026-12-06' }, start: { day: '2026-12-04' }, task: { id: 'ref-task' } })
    // The linked Task is represented by the follow-up, not shown again as its own row.
    expect(after.now.some(item => item.key === 'ref-task')).toBe(false)
    // Waiting keeps the recorded date, independent of the Task's start.
    expect(after.waiting.find(item => item.key === 'sub')).toMatchObject({ status: 'status.submitted' })
    expect(after.waiting.find(item => item.key === 'sub')?.followUpArrived).toBeUndefined()
    // A start on the recorded day shows until it arrives and the recorded date afterwards.
    expect(agendaKeys(build({ records, tasks, now: Date.parse('2026-12-08T15:00:00Z') }))['2026-12-08']).toEqual(['rev:decision:due'])
  })

  it('reports the next moment the projection changes: a recorded time, the next local day or the next UTC day', () => {
    expect(build({}).refreshAt).toBe(Date.parse('2026-12-04T00:00:00Z'))
    // UTC-8: the local day ends at 08:00 UTC, after the UTC day.
    expect(build({ dayOf: zone(-8) }).refreshAt).toBe(Date.parse('2026-12-04T00:00:00Z'))
    expect(nextDayStart(NOW, zone(-8))).toBe(Date.parse('2026-12-04T08:00:00Z'))
    // UTC+8: the local day ends at 16:00 UTC, before the UTC day.
    expect(build({ dayOf: zone(8) }).refreshAt).toBe(Date.parse('2026-12-03T16:00:00Z'))
    // A start later today: refreshed just after it arrives, when it moves into Now.
    const tasks = [task('later', { start_after: '2026-12-03T13:30:00Z' })]
    const before = build({ tasks })
    expect(before.refreshAt).toBe(Date.parse('2026-12-03T13:30:00Z') + 1)
    expect(build({ tasks, now: before.refreshAt }).now.map(item => item.key)).toEqual(['later'])

    // Attendance in UTC+8: locally past at 02:00 on Dec 4, confirmable at the next UTC day (08:00 local).
    const records = [record('r', { status: 'interview', items: [deadline('m', '2026-12-03', { kind: 'meeting' })] })]
    const early = build({ records, dayOf: zone(8), now: Date.parse('2026-12-03T18:00:00Z') })
    expect(early.refreshAt).toBe(Date.parse('2026-12-04T00:00:00Z'))
    expect(build({ records, dayOf: zone(8), now: early.refreshAt }).now[0].confirmable).toBe(true)
  })

  it('crossing local midnight moves the window and its agenda to the new day', () => {
    const tasks = [task('t', { due_at: '2026-12-03T00:00:00.000Z', due_date_only: true })]
    const evening = build({ tasks, now: Date.parse('2026-12-03T23:59:00Z') })
    expect(evening.days[0]).toMatchObject({ day: '2026-12-03', entries: [{ key: 't:due' }] })
    const next = build({ tasks, now: evening.refreshAt })
    expect(next.today).toBe('2026-12-04')
    expect(next.days.map(day => day.day)).not.toContain('2026-12-03')
    expect(next.now[0]).toMatchObject({ key: 't', state: 'overdue' })
  })
})

describe('PhD home promotion window', () => {
  it('uses the same seven local days as the agenda, not a rolling 168 hours', () => {
    // Dec 3 10:00 UTC: the window ends with Dec 9.
    expect(byWindowEnd('2026-12-09T23:59:00Z', NOW, utc)).toBe(true)
    expect(byWindowEnd('2026-12-10T01:00:00Z', NOW, utc)).toBe(false)
    // Within 168 hours, but Dec 10 locally in UTC+8: outside the agenda window, so not promoted.
    expect(byWindowEnd('2026-12-09T17:00:00Z', NOW, zone(8))).toBe(false)
    // 165 hours away, Dec 9 locally in UTC-8: on the agenda and promoted.
    expect(byWindowEnd('2026-12-10T07:00:00Z', NOW, zone(-8))).toBe(true)
  })

  it('keeps the last local day across a daylight-saving fall-back, beyond 168 hours', () => {
    // Los Angeles falls back on 2026-11-01. From Oct 27 00:30 PDT the window ends with Nov 2 (PST).
    const losAngeles = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(ms)
    const now = Date.parse('2026-10-27T07:30:00Z')
    expect(losAngeles(now)).toBe('2026-10-27')
    // Nov 2 23:59 PST is 168.48 hours away (the day had 25 hours) and still the window's last local day.
    const lastMinute = Date.parse('2026-11-03T07:59:00Z')
    expect((lastMinute - now) / 3_600_000).toBeGreaterThan(168)
    expect(losAngeles(lastMinute)).toBe('2026-11-02')
    expect(byWindowEnd(lastMinute, now, losAngeles)).toBe(true)
    expect(byWindowEnd(lastMinute + 60_000, now, losAngeles)).toBe(false)
  })
})

describe('PhD home priorities', () => {
  const keys = (schedule: ReturnType<typeof build>) => prioritise(schedule).map(item => item.key)

  it('leads with today, then the closest dates, then what somebody asked for', () => {
    const schedule = build({
      records: [
        record('a', { items: [deadline('month-late', '2026-11-02'), deadline('day-late', '2026-12-02')] }),
        record('b', { status: 'interview', items: [deadline('panel', '2026-12-04', { kind: 'interview' }), deadline('later-panel', '2026-12-08', { kind: 'interview' })] }),
        record('c', { items: [deadline('transcript', null, { kind: 'supplement' }), deadline('today', '2026-12-03'), deadline('far', '2026-12-20')] }),
        record('d', { items: [deadline('check', '2026-12-18', { state: 'review' })] }),
      ],
      tasks: [task('plain'), task('high', { priority: 'high' })],
    })
    expect(keys(schedule)).toEqual(['c:today', 'a:day-late', 'b:panel', 'a:month-late', 'c:transcript', 'd:check', 'high', 'c:far', 'plain'])
  })

  it('keeps every open item once, and leaves confirming a past meeting to its own place', () => {
    const schedule = build({ records: [record('m', { status: 'interview', items: [deadline('past', '2026-12-01', { kind: 'meeting' })] })], tasks: [task('one'), task('two')] })
    expect(keys(schedule)).toEqual(['one', 'two'])
    expect(schedule.now.map(item => bandOf(item, schedule.today)).sort()).toEqual(['attendance', 'next', 'next'])
  })

  it('counts a meeting that starts and falls on two of the near days once, and keeps both dates', () => {
    const meeting = (starts: string, due: string) => build({
      records: [record('m', { status: 'interview', items: [deadline('panel', due, { kind: 'meeting', task_id: 'prepare' })] })],
      tasks: [task('prepare', { start_after: `${starts}T15:00:00Z`, due_at: `${due}T09:00:00Z` }), task('one')],
    })
    for (const [starts, due] of [['2026-12-04', '2026-12-05'], ['2026-12-03', '2026-12-06'], ['2026-12-02', '2026-12-04']] as const) {
      const schedule = meeting(starts, due)
      expect(keys(schedule), `${starts} to ${due}`).toEqual(['m:panel', 'one'])
      expect(prioritise(schedule)[0]).toMatchObject({ start: { day: starts }, due: { day: due } })
    }
    // The agenda still names it on both days.
    expect(agendaKeys(meeting('2026-12-04', '2026-12-05'))).toEqual({ '2026-12-04': ['m:panel:start'], '2026-12-05': ['m:panel'] })
  })
})
