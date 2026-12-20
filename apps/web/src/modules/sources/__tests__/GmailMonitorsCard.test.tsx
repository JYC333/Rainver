import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GmailDigest, GmailMailboxSyncStatus, GmailMonitor, GmailMonitorDraft, GmailMonitorList } from '@rainver/protocol'
import { ApiRequestError } from '../../../api/client'
import { gmailApi } from '../../../api/gmail'
import { GmailMonitorsCard } from '../gmail/GmailMonitorsCard'

const space = vi.hoisted(() => ({ activeSpaceId: 'space-a', userId: 'user-a' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => space }))
vi.mock('../../../api/gmail', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/gmail')>(),
  gmailApi: { connections: vi.fn(), digests: vi.fn(), monitors: vi.fn(), decideMonitorDraft: vi.fn(), setMonitorStatus: vi.fn(), deleteMonitor: vi.fn() },
}))

const now = '2026-11-16T09:00:00.000Z'
const criteria = { from_any: ['@uni.example'], subject_any: ['interview'], label_any: [] }
const monitor = (id: string, extra: Partial<GmailMonitor> = {}): GmailMonitor => ({ id, connection_id: 'c1', project_id: null, purpose: `Purpose ${id}`, criteria, status: 'active', active_since: now, match_count: 3, last_matched_at: now, created_at: now, updated_at: now, ...extra })
const status = (extra: Partial<GmailMailboxSyncStatus> = {}): GmailMailboxSyncStatus => ({ connection_id: 'c1', state: 'ok', mode: 'realtime', push: 'confirmed', last_push_at: now, push_expires_at: now,
  last_success_at: now, last_attempt_at: now, next_check_at: now, check_interval_seconds: 300, quota_paced: false, cooling_down: false, failure_count: 0, recovery_partial: false, last_error_code: null, push_error_code: null, application_updates_need_new_card: 0, ...extra })
const list = (monitors: GmailMonitor[], extra: Partial<GmailMonitorList> = {}): GmailMonitorList => ({
  push_configured: true, monitors,
  sync: [status()],
  recent_matches: [{ monitor_id: 'm1', google_message_id: '18c0ffee', gmail_url: 'https://mail.google.com/mail/u/?authuser=me%40example.test#all/18c0ffee', matched_at: now }],
  drafts: [],
  ...extra,
})
const draft = (id: string, extra: Partial<GmailMonitorDraft> = {}): GmailMonitorDraft => ({ id, created_at: now, connection_id: 'c1', purpose: `Draft ${id}`, criteria, chooses_mailbox: false, ...extra })
const rule = (extra: Partial<GmailDigest> = {}): GmailDigest => ({ id: 'd1', connection_id: 'c1', project_id: 'p1', project_name: 'PhD', session_id: 's1', agent_id: 'a1', kind: 'application',
  mail_items: { pending: 2, review: 0, failed: 0 }, local_time: null, time_zone: null, status: 'active', covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: null, failure_count: 0,
  last_error_code: null, last_delivery: null, created_at: now, ...extra })
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
const view = () => <MemoryRouter><GmailMonitorsCard /></MemoryRouter>

beforeEach(() => {
  vi.clearAllMocks()
  space.activeSpaceId = 'space-a'; space.userId = 'user-a'
  vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ id: 'c1', mailbox_email: 'me@example.test', status: 'active', granted_scopes: [], last_error_class: null, connected_at: now, disconnected_at: null, agent_read_enabled: false, agent_read_grants: [], updated_at: now }] })
  vi.mocked(gmailApi.monitors).mockResolvedValue(list([]))
  vi.mocked(gmailApi.digests).mockResolvedValue([])
})

describe('Gmail new-mail monitoring', () => {
  it('explains how monitors are drafted and shows no mail content, only criteria, status and Gmail links', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1', { project_id: 'p1' })]))
    render(view())
    expect(await screen.findByText('Purpose m1')).toBeInTheDocument()
    expect(screen.getByText(/Drafting a monitor never reads your mail/)).toBeInTheDocument()
    expect(screen.getByText('From: @uni.example')).toBeInTheDocument()
    expect(screen.getByText('Subject contains: interview')).toBeInTheDocument()
    expect(screen.getByText('Real time')).toBeInTheDocument()
    expect(screen.getByText(/its members cannot see it/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in Gmail' })).toHaveAttribute('href', 'https://mail.google.com/mail/u/?authuser=me%40example.test#all/18c0ffee')
  })

  it('accepts a draft through the proposal decision once per intent, reusing the key after a lost reply', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { drafts: [draft('p1')] }))
    vi.mocked(gmailApi.decideMonitorDraft).mockRejectedValueOnce(new ApiRequestError('x', 503, 'gmail_authority_busy')).mockResolvedValueOnce(undefined)
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText(/Rainver is busy/)).toBeInTheDocument()
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')]))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText('Purpose m1')).toBeInTheDocument()
    const calls = vi.mocked(gmailApi.decideMonitorDraft).mock.calls
    expect(calls.map(c => [c[0], c[1]])).toEqual([['p1', 'accept'], ['p1', 'accept']])
    expect(calls[0]![2]).toBe(calls[1]![2])
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
  })

  it('lists a card drafted where others read, offering Decline and a way to where its mailbox is chosen: never Accept here', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { drafts: [draft('p2', { connection_id: null, chooses_mailbox: true })] }))
    render(view())
    expect(await screen.findByText('Draft p2')).toBeInTheDocument()
    expect(screen.getByText(/Choose its mailbox on the card in the conversation/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Choose mailbox' })).toHaveAttribute('href', expect.stringMatching(/\/spaces\/[^/]+\/proposals\/p2$/))
    expect(screen.getByRole('button', { name: 'Decline' })).toBeEnabled()
  })

  it('tells the surface embedding it after a change took effect, and not after a refused one', async () => {
    const onChanged = vi.fn()
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')]))
    vi.mocked(gmailApi.setMonitorStatus).mockRejectedValueOnce(new ApiRequestError('x', 503, 'gmail_authority_busy')).mockResolvedValueOnce({ monitor_id: 'm1', space_id: 'space-a', status: 'paused' })
    render(<MemoryRouter><GmailMonitorsCard onChanged={onChanged} /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    expect(await screen.findByText(/Rainver is busy/)).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('pauses, resumes and deletes only after confirmation, and reports a partial recovery honestly', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')], { sync: [status({ mode: 'scheduled', push: 'not_configured', last_push_at: null, push_expires_at: null, check_interval_seconds: 180, recovery_partial: true })] }))
    vi.mocked(gmailApi.setMonitorStatus).mockResolvedValue({ monitor_id: 'm1', space_id: 'space-a', status: 'paused' })
    vi.mocked(gmailApi.deleteMonitor).mockResolvedValue({ monitor_id: 'm1', space_id: 'space-a', deleted: true })
    render(view())
    expect(await screen.findByText(/could not all be checked/)).toBeInTheDocument()
    expect(screen.getByText('Scheduled checks, not real time')).toBeInTheDocument()
    expect(screen.getByText(/push is not set up on this Rainver server.*about every 3 min/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(gmailApi.setMonitorStatus).toHaveBeenCalledWith('m1', 'paused', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    expect(gmailApi.deleteMonitor).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(gmailApi.deleteMonitor).toHaveBeenCalledWith('m1', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
  })

  it('shows a mailbox that only application updates use, in the words its state allows', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { recent_matches: [] }))
    const { unmount } = render(view())
    expect(await screen.findByText('me@example.test')).toBeInTheDocument()
    expect(screen.getByText(/A check about every 5 min/)).toBeInTheDocument()
    expect(screen.getByText(/Last successful check .* next check .* last push received .* push valid until/)).toBeInTheDocument()
    expect(screen.getByText(/No new-mail monitors/)).toBeInTheDocument()
    unmount()
    for (const [state, words] of [
      [{ mode: 'scheduled', push: 'unconfirmed' }, /notifications are not arriving/],
      [{ mode: 'scheduled', push: 'starting', last_push_at: null }, /no notification has arrived yet/],
      [{ mode: 'scheduled', push: 'renewal_failed' }, /Renewing Gmail push failed/],
      [{ mode: 'scheduled', quota_paced: true, check_interval_seconds: null }, /request quota is left/],
      [{ mode: 'scheduled', cooling_down: true, check_interval_seconds: null }, /Google asked Rainver to wait/],
      // A failure comes first: the push wording would promise the usual interval.
      [{ mode: 'scheduled', push: 'not_configured', failure_count: 1, check_interval_seconds: null }, /last check did not finish/],
      [{ mode: 'catching_up' }, /checked in batches/],
      // Waiting or failing, nothing is called under way: also at the start and with a backlog. A wait that is over is not called a wait.
      [{ mode: 'starting', cooling_down: true, check_interval_seconds: null, last_success_at: null }, /Google asked Rainver to wait/],
      [{ mode: 'catching_up', cooling_down: true, check_interval_seconds: null }, /Google asked Rainver to wait/],
      [{ mode: 'catching_up', quota_paced: true, check_interval_seconds: null }, /request quota is left/],
      [{ mode: 'starting', failure_count: 1, check_interval_seconds: null, last_success_at: null }, /last check did not finish/],
      [{ mode: 'scheduled', check_interval_seconds: null }, /The wait Google asked for is over/],
      [{ mode: 'delayed', failure_count: 4 }, /Checks are late or failing/],
      [{ mode: 'stopped', last_error_code: 'gmail_reauth_required', next_check_at: null }, /Reconnect Gmail to continue/],
      // Only daily checks want it: an hourly retry is promised only while push is set up and failing, never without push,
      // and a push that works is never blamed.
      [{ mode: 'scheduled', daily_only: true, push: 'unconfirmed', check_interval_seconds: null }, /asked for again about every hour/],
      [{ mode: 'scheduled', daily_only: true, push: 'not_configured', check_interval_seconds: null }, /not set up on this Rainver server, so it is not retried/],
      [{ mode: 'scheduled', daily_only: true, push: 'confirmed', check_interval_seconds: null }, /The wait Google asked for is over/],
    ] as [Partial<GmailMailboxSyncStatus>, RegExp][]) {
      vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { sync: [status(state)], recent_matches: [] }))
      const shown = render(view())
      expect(await screen.findByText(words)).toBeInTheDocument()
      expect(screen.queryByText('Real time')).not.toBeInTheDocument()
      if (state.check_interval_seconds === null) expect(shown.container).not.toHaveTextContent(/every \d+ min/)
      shown.unmount()
    }
    // Nothing monitored is not a fault and not a status.
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { sync: [status({ mode: 'off' })], recent_matches: [] }))
    render(view())
    expect(await screen.findByText('No monitors yet.')).toBeInTheDocument()
    expect(screen.queryByText('Mailbox monitoring')).not.toBeInTheDocument()
  })

  it('shows an application rule that stopped for a reason apart from the mailbox, with the reason, the next step and only a Project the owner reads', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { sync: [status({ mode: 'off' })], recent_matches: [] }))
    vi.mocked(gmailApi.digests).mockResolvedValue([
      rule({ id: 'd1', status: 'paused', attention: 'paused', last_error_code: 'gmail_digest_run_failed' }),
      rule({ id: 'd2', status: 'active', attention: 'stuck', project_name: null }),
      rule({ id: 'd3', status: 'ended', attention: 'new_card', last_error_code: 'gmail_reauth_required', project_name: 'Lost mailbox' }),
      rule({ id: 'd4', status: 'paused', project_name: 'Paused by hand' }),
    ])
    const first = render(view())
    const section = (await screen.findByRole('heading', { name: 'Application updates that need you' })).closest('section')!
    expect(section).toHaveAttribute('id', 'gmail-application-rules')
    const [paused, stuck, lost, ...others] = within(section).getAllByRole('listitem')
    expect(others).toEqual([])
    expect(paused).toHaveTextContent(/PhD.*Paused by a problem.*Several rounds in a row did not finish.*Next: open its conversation.*No other rule uses this mailbox/)
    expect(within(paused!).getByRole('link')).toHaveAttribute('href', '/spaces/space-a/projects/p1/agents/a1/chat?session=s1')
    expect(stuck).toHaveTextContent(/Stuck.*Next: Rainver keeps retrying/)
    expect(within(stuck!).queryByRole('link')).not.toBeInTheDocument()
    expect(lost).toHaveTextContent(/Needs a new card.*Reconnect Gmail and confirm a new card/)
    // Never "no monitors" while a rule is only interrupted, nor a mailbox status that is not there.
    expect(screen.queryByText('No monitors yet.')).not.toBeInTheDocument()
    expect(screen.queryByText('Mailbox monitoring')).not.toBeInTheDocument()
    first.unmount()

    // The same mailbox, checked for another rule with a backlog: real time up there, interrupted down here.
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')]))
    vi.mocked(gmailApi.digests).mockResolvedValue([rule({ status: 'active', attention: 'stuck' })])
    const second = render(view())
    expect(await screen.findByText('Real time')).toBeInTheDocument()
    expect(screen.getByText('Your mailbox is still being checked for other rules.')).toBeInTheDocument()
    expect(screen.getByText('Stuck')).toBeInTheDocument()
    second.unmount()

    // Those checks wait, are spaced out, fail or have just been held up: not "still being checked".
    for (const limited of [{ cooling_down: true }, { mode: 'starting', cooling_down: true }, { mode: 'catching_up', quota_paced: true }, { failure_count: 1 }, {}] as Partial<GmailMailboxSyncStatus>[]) {
      vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')], { sync: [status({ mode: 'scheduled', check_interval_seconds: null, ...limited })] }))
      const held = render(view())
      expect(await screen.findByText(/Checks of your mailbox for other rules are limited or being retried for now/)).toBeInTheDocument()
      expect(screen.queryByText(/still being checked/)).not.toBeInTheDocument()
      held.unmount()
    }
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([monitor('m1')]))

    // Unknown is not "none".
    vi.mocked(gmailApi.digests).mockRejectedValue(new TypeError('Failed to fetch'))
    render(view())
    expect(await screen.findByText('Purpose m1')).toBeInTheDocument()
    expect(screen.getByText('Could not load Gmail automatic updates.')).toBeInTheDocument()
  })

  it('reads the status again while the page is open, and says from when it is once it cannot', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([]))
    render(view())
    expect(await screen.findByText('Real time')).toBeInTheDocument()
    vi.mocked(gmailApi.monitors).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText(/could not be refreshed\. This is how it was on/)).toBeInTheDocument()
    vi.mocked(gmailApi.monitors).mockResolvedValue(list([], { sync: [status({ mode: 'delayed' })] }))
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText('Checks delayed')).toBeInTheDocument()
    expect(screen.queryByText(/could not be refreshed/)).not.toBeInTheDocument()
  })

  it('drops everything when the person or Space changes and ignores the old reply', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValueOnce(list([monitor('m1')]))
    const { rerender } = render(view())
    expect(await screen.findByText('Purpose m1')).toBeInTheDocument()
    const late = deferred<GmailMonitorList>()
    vi.mocked(gmailApi.monitors).mockReturnValueOnce(late.promise)
    space.userId = 'user-b'
    rerender(view())
    expect(screen.queryByText('Purpose m1')).not.toBeInTheDocument()
    space.userId = 'user-c'
    rerender(view())
    await act(async () => { late.resolve(list([monitor('m9')])) })
    expect(screen.queryByText('Purpose m9')).not.toBeInTheDocument()
  })

  it('clears shown monitors on a hidden 404', async () => {
    vi.mocked(gmailApi.monitors).mockResolvedValueOnce(list([monitor('m1')])).mockRejectedValue(new ApiRequestError('x', 404, 'operation_not_found'))
    vi.mocked(gmailApi.setMonitorStatus).mockRejectedValue(new ApiRequestError('x', 404, 'operation_not_found'))
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }))
    expect(await screen.findByText('This is no longer available to you.')).toBeInTheDocument()
    expect(screen.queryByText('Purpose m1')).not.toBeInTheDocument()
  })
})
