import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { MonitoringStatusItem, MonitoringStatusListResult } from '@rainver/protocol'
import { MonitoringStatusListResultSchema } from '@rainver/protocol'
import { WorkCenter } from './WorkCenter'

const { mine, control } = vi.hoisted(() => ({ mine: vi.fn(), control: vi.fn() }))
vi.mock('../../api/monitoringStatus', () => ({ monitoringStatusApi: { mine, control } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 's1', activeSpaceName: 'Test', spaces: [] }) }))

const base = { owner: 'you' as const, owner_name: null, project_name: null, delivery: 'scheduled' as const, cadence: null, last_run_at: null, last_success_at: null,
  next_run_at: null, retry_at: null, last_outcome: null, last_error_code: null, next_step: 'Runs on schedule.', detail_tool: null }
const decision = (over: Partial<NonNullable<MonitoringStatusItem['work']>>) => ({ ownership: 'project' as const, trigger: 'scheduled' as const, can_manage: true,
  operations: ['reschedule', 'pause', 'check_now'] as const, reason: null, next_step: 'none' as const, executes: true, execute_reason: null,
  limits: ['manual_check_no_schedule_proof'] as const, verification: 'unverified' as const, verified_by: null, history: [], schedule: null, push_configured: null,
  project_id: 'p1', ...over })
const page = (items: Record<string, unknown>[]): MonitoringStatusListResult => MonitoringStatusListResultSchema.parse({
  ok: true, checked_at: new Date().toISOString(), audience: 'private', items, next_cursor: null, counts: {},
  withheld: [], truncated: [], unavailable: ['source_goal'], next_step: '' })

describe('WorkCenter', () => {
  beforeEach(() => { mine.mockReset(); control.mockReset() })

  it('shows each item with the server decision and acts through work.center.control, then rereads', async () => {
    mine.mockResolvedValueOnce(page([
      { ...base, category: 'automation', id: 'a1', title: 'Project check', state: 'active', project_name: 'Thesis', work: decision({}) },
      { ...base, category: 'project_monitoring', id: 'm1', title: 'Read-only monitoring', state: 'active', owner: 'other',
        work: decision({ can_manage: false, operations: [], reason: 'project_write_required', next_step: 'ask_project_editor', verification: 'wrote' }) },
      { ...base, category: 'gmail_monitor', id: 'g1', title: 'New-mail monitor', state: 'paused', delivery: 'manual',
        work: decision({ ownership: 'personal', trigger: 'event', operations: ['resume'], limits: ['event_only'], executes: false, execute_reason: 'paused', project_id: null }) },
    ])).mockResolvedValue(page([]))
    control.mockResolvedValue({})
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)

    const rows = await screen.findAllByTestId('work-center-item')
    expect(rows).toHaveLength(3)
    const [shared, readOnly, monitor] = rows as [HTMLElement, HTMLElement, HTMLElement]
    expect(within(shared).getByText('Not verified yet')).toBeTruthy()
    expect(within(shared).getByRole('button', { name: 'Pause' })).toBeTruthy()
    expect(within(shared).queryByRole('button', { name: 'Resume' })).toBeNull()
    // Read-only: no control at all, with the decision's reason and who acts next.
    expect(within(readOnly).queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(within(readOnly).getByText(/only the Project’s editors manage it/)).toBeTruthy()
    expect(within(readOnly).getByText('Recorded results')).toBeTruthy()
    // An event-triggered kind says it has no clock and offers no time change.
    expect(within(monitor).getByText(/Reacts to arrivals/)).toBeTruthy()
    expect(within(monitor).queryByRole('button', { name: 'Change time' })).toBeNull()
    expect(screen.getByText(/Status unknown right now/)).toBeTruthy()

    fireEvent.click(within(shared).getByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(control).toHaveBeenCalledWith({ category: 'automation', id: 'a1', operation: 'check_now' }, expect.any(String), { spaceId: 's1' }))
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(2))
  })

  it('inside a Project, lists only that Project and says what an empty list leaves out', async () => {
    mine.mockResolvedValueOnce(page([
      { ...base, category: 'automation', id: 'a1', title: 'Ours', state: 'active', project_name: 'Thesis', work: decision({}) },
      { ...base, category: 'automation', id: 'a2', title: 'Elsewhere', state: 'active', project_name: 'Other', work: decision({ project_id: 'p2' }) },
    ])).mockResolvedValue(page([]))
    const view = render(<MemoryRouter><WorkCenter spaceId="s1" projectId="p1" projectName="Thesis" /></MemoryRouter>)
    expect(await screen.findByText('Ours')).toBeTruthy()
    expect(screen.queryByText('Elsewhere')).toBeNull()
    expect(mine).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'p1', scope: 'project' }), { spaceId: 's1' })
    view.unmount()
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId="p1" projectName="Thesis" /></MemoryRouter>)
    expect(await screen.findByText(/Its Agent tasks and Workflows are listed separately below/)).toBeTruthy()
    expect(screen.queryByText('Nothing that runs on its own is set up here.')).toBeNull()
  })

  it('changes the time of a calendar rule and keeps its days and zone; an interval stays an interval', async () => {
    const weekly = { kind: 'calendar' as const, times: ['08:00'], weekdays: [1, 3], timezone: 'Asia/Shanghai' }
    const every = { kind: 'interval' as const, every_minutes: 90, anchor_at: '2026-12-01T00:00:00.000Z', timezone: 'Europe/Berlin' }
    mine.mockResolvedValue(page([
      { ...base, category: 'automation', id: 'a1', title: 'Project check', state: 'active', work: decision({ schedule: weekly }) },
      { ...base, category: 'source_processing_rule', id: 'r1', title: 'Every 90', state: 'active', work: decision({ schedule: every }) },
    ]))
    control.mockResolvedValue({})
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId="p1" projectName="Thesis" onClearProject={() => {}} /></MemoryRouter>)
    const [first, second] = await screen.findAllByTestId('work-center-item') as [HTMLElement, HTMLElement]
    fireEvent.click(within(first).getByRole('button', { name: 'Change time' }))
    fireEvent.change(within(first).getByLabelText('Times (its days stay as they are)'), { target: { value: '07:30, 18:00' } })
    fireEvent.click(within(first).getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1', operation: 'reschedule',
      schedule: { kind: 'calendar', times: ['07:30', '18:00'], weekdays: [1, 3], timezone: 'Asia/Shanghai' } }), expect.any(String), { spaceId: 's1' }))
    fireEvent.click(within(second).getByRole('button', { name: 'Change time' }))
    fireEvent.change(within(second).getByLabelText('Every (minutes)'), { target: { value: '45' } })
    fireEvent.click(within(second).getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1',
      schedule: { kind: 'interval', every_minutes: 45, anchor_at: '2026-12-01T00:00:00.000Z', timezone: 'Europe/Berlin' } }), expect.any(String), { spaceId: 's1' }))
    expect(mine).toHaveBeenCalledWith({ project_id: 'p1', scope: 'project', limit: 50 }, { spaceId: 's1' })
  })

  it('says what proved it, shows its history and that push is off, and keeps to the Project it is scoped to', async () => {
    mine.mockResolvedValue(page([
      { ...base, category: 'gmail_application_update', id: 'g1', title: 'Applications', state: 'active', work: decision({
        verification: 'checked_no_match', verified_by: 'manual', push_configured: false,
        history: [{ started_at: '2026-12-20T08:00:00.000Z', finished_at: '2026-12-20T08:01:00.000Z', trigger: 'manual', outcome: 'no_match', failure_code: null, current_version: true },
          { started_at: '2026-12-19T08:00:00.000Z', finished_at: '2026-12-19T08:01:00.000Z', trigger: 'scheduled', outcome: 'failed', failure_code: 'gmail_fetch_failed', current_version: false }] }) },
      { ...base, category: 'automation', id: 'elsewhere', title: 'Other project', state: 'active', work: decision({ project_id: 'p2' }) },
      { ...base, category: 'daily_capture_report', id: 'd1', title: 'My report', state: 'active', work: decision({ ownership: 'personal', project_id: null }) },
    ]))
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId="p1" projectName="Thesis" onClearProject={() => {}} /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'All' }))
    const rows = await screen.findAllByTestId('work-center-item')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]!).getByText(/manual check only/)).toBeTruthy()
    expect(within(rows[0]!).getByTestId('work-push').textContent).toMatch(/not set up here: new mail is found by the mailbox’s regular checks/)
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'History (2)' }))
    const history = within(rows[0]!).getByTestId('work-history')
    expect(within(history).getByText('Checked: nothing to record')).toBeTruthy()
    expect(within(history).getByText('gmail_fetch_failed')).toBeTruthy()
    expect(within(history).getByText('(an earlier version)')).toBeTruthy()
  })

  it('says how new mail actually reaches it and why no next time shows, from what the item does now', async () => {
    mine.mockResolvedValue(page([
      { ...base, category: 'gmail_application_update', id: 'live', title: 'Live', state: 'active', delivery: 'realtime', next_run_at: '2026-12-22T08:00:00.000Z',
        work: decision({ trigger: 'event_and_scheduled', push_configured: true, schedule: { kind: 'calendar', times: ['08:00'], timezone: 'UTC' } }) },
      { ...base, category: 'gmail_application_update', id: 'stale', title: 'Not live', state: 'active', delivery: 'scheduled', owner: 'other',
        work: decision({ ownership: 'personal', trigger: 'event_and_scheduled', push_configured: true }) },
      { ...base, category: 'automation', id: 'manual', title: 'No rule', state: 'active', work: decision({}) },
      { ...base, category: 'automation', id: 'done', title: 'Ended rule', state: 'active', work: decision({ schedule: { kind: 'once', at: '2026-01-01T00:00:00.000Z' } as never }) },
      // A reader: its rule is not shown to them, but it has one (a one-time run that ran) — never "no rule".
      { ...base, category: 'automation', id: 'read', title: 'Read only', state: 'active', work: decision({ can_manage: false, operations: [], schedule: null, has_schedule: true }) },
      // No push on this server: what starts it is its regular checks and schedule, said on its trigger line itself.
      { ...base, category: 'gmail_application_update', id: 'nopush', title: 'No push', state: 'active', delivery: 'scheduled', owner: 'other',
        next_run_at: '2026-12-22T08:00:00.000Z', work: decision({ trigger: 'scheduled', push_configured: false, schedule: null, has_schedule: true }) },
    ]))
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)
    const [live, stale, manual, done, read, nopush] = await screen.findAllByTestId('work-center-item') as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    expect(within(read).getByTestId('work-next-none').textContent).toMatch(/no time left/)
    expect(within(nopush).queryByText(/On arrival/)).toBeNull()
    expect(within(nopush).getByText(/On a schedule/)).toBeTruthy()
    expect(within(nopush).getByText(/Next missed-mail check/)).toBeTruthy()
    expect(within(nopush).getByTestId('work-push').textContent).toMatch(/not set up here/)
    expect(within(live).getByTestId('work-push').textContent).toMatch(/as it arrives \(Gmail push\)/)
    expect(within(live).getByText(/Next missed-mail check/)).toBeTruthy()
    expect(within(live).queryByTestId('work-next-none')).toBeNull()
    expect(within(stale).getByTestId('work-push').textContent).toMatch(/not reaching this mailbox now/)
    expect(within(stale).getByTestId('work-next-none').textContent).toMatch(/mailbox owner only/)
    expect(within(manual).getByTestId('work-next-none').textContent).toMatch(/no time rule/)
    expect(within(manual).queryByTestId('work-push')).toBeNull()
    expect(within(done).getByTestId('work-next-none').textContent).toMatch(/no time left/)
  })

  it('never fills a rule it could not read: it says so, prefills nothing and sends only what the person entered', async () => {
    mine.mockResolvedValue(page([{ ...base, category: 'project_monitoring', id: 'm1', title: 'Monitoring', state: 'active', work: decision({ schedule: null }) }]))
    control.mockResolvedValue({})
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)
    const [row] = await screen.findAllByTestId('work-center-item') as [HTMLElement]
    fireEvent.click(within(row).getByRole('button', { name: 'Change time' }))
    expect(within(row).getByTestId('work-rule-unknown').textContent).toMatch(/could not be read here, or it has none/)
    const times = within(row).getByLabelText('Times (HH:MM, comma-separated)') as HTMLInputElement
    expect(times.value).toBe('')
    fireEvent.click(within(row).getByRole('button', { name: 'Apply' }))
    expect(within(row).getByRole('alert')).toBeTruthy()
    expect(control).not.toHaveBeenCalled()
    fireEvent.change(times, { target: { value: '06:45' } })
    fireEvent.change(within(row).getByLabelText('Time zone'), { target: { value: 'Asia/Tokyo' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1', operation: 'reschedule',
      schedule: { kind: 'calendar', times: ['06:45'], timezone: 'Asia/Tokyo' } }), expect.any(String), { spaceId: 's1' }))
  })

  it('reads a title the server generates in the page language, and a title a person wrote as written', async () => {
    const { default: i18n } = await import('../../i18n')
    await i18n.changeLanguage('zh-CN')
    try {
      mine.mockResolvedValue(page([
        { ...base, category: 'gmail_application_update', id: 'g1', title: 'Automatic application updates from Gmail', state: 'active', work: decision({}) },
        { ...base, category: 'project_monitoring', id: 'm1', title: 'Project information monitoring 2 of 3', state: 'active', work: decision({}) },
        { ...base, category: 'automation', id: 'a1', title: 'Weekly literature check', state: 'active', work: decision({}) },
      ]))
      render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)
      const rows = await screen.findAllByTestId('work-center-item')
      expect(within(rows[0]!).getByText('Gmail 申请自动更新')).toBeTruthy()
      expect(within(rows[1]!).getByText('项目信息监测（第 2 项，共 3 项）')).toBeTruthy()
      expect(within(rows[2]!).getByText('Weekly literature check')).toBeTruthy()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('reads ten pages, then offers the rest on request, says what was truncated and never follows a repeated cursor', async () => {
    const at = (n: number, cursor: string | null, truncated: string[] = []) => ({ ...page([{ ...base, category: 'automation', id: `a${n}`, title: `Item ${n}`, state: 'active', work: decision({}) }]),
      next_cursor: cursor, truncated })
    for (let n = 1; n <= 10; n++) mine.mockResolvedValueOnce(at(n, `c${n}`, n === 3 ? ['source_goal'] : []))
    mine.mockResolvedValueOnce(at(11, 'c11')).mockResolvedValueOnce(at(12, 'c5'))
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)
    expect(await screen.findAllByTestId('work-center-item')).toHaveLength(10)
    expect(mine).toHaveBeenCalledTimes(10)
    expect(screen.getByTestId('work-center-truncated').textContent).toMatch(/Not everything could be read for: Following topics?/i)
    expect(screen.getByTestId('work-center-more').textContent).toMatch(/10 items shown/)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    // Page 11 is new; page 12 points back at a cursor already read: the read stops there instead of looping.
    await waitFor(() => expect(screen.getAllByTestId('work-center-item')).toHaveLength(12))
    expect(mine).toHaveBeenCalledTimes(12)
    expect(mine).toHaveBeenNthCalledWith(11, { limit: 50, cursor: 'c10' }, { spaceId: 's1' })
  })

  it('keeps nothing of a batch that failed part-way: a retry reads it whole, without a repeated item, and still stops on a repeated cursor', async () => {
    const at = (n: number, cursor: string | null) => ({ ...page([{ ...base, category: 'automation', id: `a${n}`, title: `Item ${n}`, state: 'active', work: decision({}) }]),
      next_cursor: cursor })
    for (let n = 1; n <= 10; n++) mine.mockResolvedValueOnce(at(n, `c${n}`))
    // Page 11 arrives (pointing at c11); page 12 is lost to the network: the batch fails and nothing of it is shown.
    mine.mockResolvedValueOnce(at(11, 'c11')).mockRejectedValueOnce(new Error('offline'))
    // The retry reads 11 again, then 12 (pointing back at an earlier cursor: the end).
    mine.mockResolvedValueOnce(at(11, 'c11')).mockResolvedValueOnce(at(12, 'c4'))
    render(<MemoryRouter><WorkCenter spaceId="s1" projectId={null} projectName={null} onClearProject={() => {}} /></MemoryRouter>)
    expect(await screen.findAllByTestId('work-center-item')).toHaveLength(10)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(12))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).not.toBeDisabled())
    expect(screen.getAllByTestId('work-center-item')).toHaveLength(10)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(screen.getAllByTestId('work-center-item')).toHaveLength(12))
    expect(mine).toHaveBeenCalledTimes(14)
    expect(mine).toHaveBeenNthCalledWith(13, { limit: 50, cursor: 'c10' }, { spaceId: 's1' })
    expect(mine).toHaveBeenNthCalledWith(14, { limit: 50, cursor: 'c11' }, { spaceId: 's1' })
    expect(screen.getAllByTestId('work-center-item').map(item => within(item).getByText(/^Item \d+$/).textContent))
      .toEqual(Array.from({ length: 12 }, (_, i) => `Item ${i + 1}`))
    // The repeated cursor ended the list: nothing more is offered and nothing else is read.
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    expect(mine).toHaveBeenCalledTimes(14)
  })
})
