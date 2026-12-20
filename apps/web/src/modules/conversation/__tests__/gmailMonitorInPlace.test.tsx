import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GmailMonitorMailboxOptions, MonitoringStatusListResult } from '@rainver/protocol'
const api = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
const gmail = vi.hoisted(() => ({ monitorMailboxOptions: vi.fn(), selectMonitorMailbox: vi.fn(), startOAuth: vi.fn() }))
const status = vi.hoisted(() => ({ mine: vi.fn() }))
vi.mock('../../../api/client', () => ({ proposalsApi: api }))
vi.mock('../../../api/gmail', async importOriginal => ({ ...await importOriginal<typeof import('../../../api/gmail')>(), gmailApi: gmail }))
vi.mock('../../../api/monitoringStatus', () => ({ monitoringStatusApi: status }))
vi.mock('../../sources/gmail/GmailMonitorsCard', () => ({
  GmailMonitorsCard: ({ onChanged }: { onChanged?: () => void }) => <div data-testid="gmail-monitors-card"><button onClick={() => onChanged?.()}>Pause in card</button></div>,
}))
vi.mock('../../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))
import { ApiRequestError } from '../../../api/transport'
import { ActionPreviewCards, decidableByViewer } from '../ActionPreviewCard'
import { ConversationScope } from '../ConversationScope'
import type { ChatActionPreview } from '../../../types/api'

/**
 * A Gmail monitor asked for in a shared Project conversation: the owner chooses the mailbox on a card only they see,
 * and a status question there gives them (only them) their own status in place.
 */
const card: ChatActionPreview = {
  action_id: 'source.gmail.monitor.propose', proposal_id: 'card-1', proposal_type: 'gmail_monitor_create', status: 'proposed',
  title: 'Gmail new-mail monitor', summary: 'Choose the mailbox below: a private reminder in your Inbox for every new message that arrives in your inbox.',
  decidable_by_user_id: 'owner', risk_level: 'medium', scope: null,
}
const panel: ChatActionPreview = {
  action_id: 'monitoring.status.list', tool_call_id: 'call-1', status: 'completed', owner_view: true, decidable_by_user_id: 'owner',
  title: 'monitoring.status.list', summary: null, scope: { project_id: 'project-1' },
}
const REV = (c: string) => c.repeat(64)
const options = (selected: string | null, revision = REV('a')): GmailMonitorMailboxOptions => ({
  proposal_id: 'card-1', applies: true, card_revision: revision,
  summary: selected ? `Mailbox ${selected === 'c2' ? 'work' : 'home'}@gmail.example: a private reminder…` : 'Choose the mailbox below…',
  choices: [
    { connection_id: 'c1', mailbox_email: 'home@gmail.example', available: true, selected: selected === 'c1' },
    { connection_id: 'c2', mailbox_email: 'work@gmail.example', available: true, selected: selected === 'c2' },
  ],
})
const show = (previews: ChatActionPreview[], viewer: string) => render(<MemoryRouter><ConversationScope spaceId="space-1">
  <ActionPreviewCards previews={previews} viewerUserId={viewer} onDecision={vi.fn(async () => {})} />
</ConversationScope></MemoryRouter>)

beforeEach(() => {
  vi.resetAllMocks()
  api.get.mockResolvedValue({ id: 'card-1', status: 'pending', expired: false })
})

describe('a Gmail monitor card drafted where others read', () => {
  it('accepts only once the owner chose a mailbox, naming the revision the card showed', async () => {
    gmail.monitorMailboxOptions.mockResolvedValue(options(null))
    gmail.selectMonitorMailbox.mockResolvedValue(options('c2', REV('b')))
    api.accept.mockResolvedValue({ result_type: 'gmail_monitor', proposal: { id: 'card-1', status: 'accepted' } })
    show([card], 'owner')
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await screen.findByText('Only you see this list. Choose one, then accept.')
    expect(accept).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Which mailbox should it watch?' }))
    fireEvent.click(await screen.findByRole('option', { name: 'work@gmail.example' }))
    await waitFor(() => expect(gmail.selectMonitorMailbox).toHaveBeenCalledWith('card-1', 'c2', expect.any(String), expect.objectContaining({ spaceId: 'space-1' })))
    await screen.findByText(/Mailbox work@gmail.example/)
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('card-1', expect.objectContaining({ expectedRevision: REV('b') })))
  })

  it('is decided on its own, without asking the Agent to continue, and a card with its mailbox fixed accepts at once', async () => {
    gmail.monitorMailboxOptions.mockResolvedValue({ ...options(null), applies: false, choices: [] })
    api.accept.mockResolvedValue({ result_type: 'gmail_monitor', proposal: { id: 'card-1', status: 'accepted' } })
    const onDecision = vi.fn(async () => {})
    render(<MemoryRouter><ConversationScope spaceId="space-1"><ActionPreviewCards previews={[{ ...card, summary: 'Mailbox home@gmail.example: …' }]} viewerUserId="owner" onDecision={onDecision} /></ConversationScope></MemoryRouter>)
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('card-1', expect.not.objectContaining({ expectedRevision: expect.anything() })))
    expect(onDecision).not.toHaveBeenCalled()
    expect(screen.queryByText('Which mailbox should it watch?')).toBeNull()
  })
})

describe('a Gmail monitor card when the owner has no mailbox connected here', () => {
  const none: GmailMonitorMailboxOptions = { proposal_id: 'card-1', applies: true, card_revision: REV('a'), summary: 'Connect a Gmail mailbox below, then choose it: …', choices: [] }
  const connected: GmailMonitorMailboxOptions = { ...none, card_revision: REV('c'), choices: [{ connection_id: 'c9', mailbox_email: 'new@gmail.example', available: true, selected: false }] }

  it('offers to connect Gmail in place, opens Google only on the owner\'s click, and continues on the same card once connected', async () => {
    gmail.monitorMailboxOptions.mockResolvedValueOnce(none).mockResolvedValue(connected)
    gmail.startOAuth.mockResolvedValue({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y' })
    gmail.selectMonitorMailbox.mockResolvedValue({ ...connected, card_revision: REV('d'), choices: [{ ...connected.choices[0]!, selected: true }], summary: 'Mailbox new@gmail.example: …' })
    api.accept.mockResolvedValue({ result_type: 'gmail_monitor', proposal: { id: 'card-1', status: 'accepted' } })
    show([card], 'owner')
    const accept = await screen.findByRole('button', { name: 'Accept' })
    expect(await screen.findByText(/No Gmail mailbox of yours is connected in this Space now/)).toBeInTheDocument()
    expect(accept).toBeDisabled()
    expect(gmail.startOAuth).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Gmail' }))
    const google = await screen.findByRole('link', { name: 'Continue to Google (opens a new tab)' })
    expect(gmail.startOAuth).toHaveBeenCalledWith({}, expect.objectContaining({ spaceId: 'space-1' }))
    expect(google).toHaveAttribute('href', expect.stringMatching(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/))
    expect(google).toHaveAttribute('target', '_blank')
    // Back in this tab after connecting: the card reads the owner's mailboxes again.
    fireEvent.focus(window)
    fireEvent.click(await screen.findByRole('button', { name: 'Which mailbox should it watch?' }))
    fireEvent.click(await screen.findByRole('option', { name: 'new@gmail.example' }))
    await screen.findByText(/Mailbox new@gmail.example/)
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('card-1', expect.objectContaining({ expectedRevision: REV('d') })))
  })

  it('shows no link when the server does not return Google\'s consent page', async () => {
    gmail.monitorMailboxOptions.mockResolvedValue(none)
    gmail.startOAuth.mockResolvedValue({ authorize_url: 'https://evil.example/o/oauth2/v2/auth' })
    show([card], 'owner')
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }))
    expect(await screen.findByText(/Could not start connecting Gmail/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Continue to Google/ })).toBeNull()
  })

  it('says why an older card does not resume a monitor paused since it was drafted', async () => {
    gmail.monitorMailboxOptions.mockResolvedValue({ ...options('c1'), choices: [{ connection_id: 'c1', mailbox_email: 'home@gmail.example', available: true, selected: true }] })
    api.accept.mockRejectedValue(new ApiRequestError('refused', 409, 'gmail_monitor_card_outdated'))
    show([card], 'owner')
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    expect(await screen.findByText(/You paused this same monitor after this card was drafted/)).toBeInTheDocument()
  })
})

describe("the asking person's own status panel", () => {
  it('is shown only to that person, as the one completed entry they see', () => {
    expect(decidableByViewer([panel], 'owner')).toEqual([panel])
    expect(decidableByViewer([panel], 'member')).toEqual([])
    expect(decidableByViewer([panel], null)).toEqual([])
    expect(decidableByViewer([{ ...panel, owner_view: undefined }], 'owner')).toEqual([])
  })

  it('reads their own status live only when opened, and lets them manage Gmail monitors in place', async () => {
    const result: MonitoringStatusListResult = {
      ok: true, checked_at: '2026-12-16T10:00:00.000Z', audience: 'private', next_cursor: null, counts: {}, withheld: [], truncated: [], unavailable: [],
      next_step: '', items: [{
        category: 'gmail_monitor', id: 'm1', title: 'New-mail monitor on home@gmail.example', owner: 'you', owner_name: null, project_name: null, state: 'active',
        delivery: 'scheduled', cadence: null, last_run_at: null, last_success_at: null, next_run_at: null, retry_at: null, last_outcome: null, last_error_code: null,
        next_step: 'Watching.', detail_tool: null,
      }],
    }
    status.mine.mockResolvedValue(result)
    show([panel], 'owner')
    expect(screen.getByText('Your own monitoring · only you see this')).toBeInTheDocument()
    expect(status.mine).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Show my monitoring' }))
    expect(await screen.findByText('New-mail monitor on home@gmail.example')).toBeInTheDocument()
    expect(status.mine).toHaveBeenCalledWith({ project_id: 'project-1' }, expect.objectContaining({ spaceId: 'space-1' }))
    expect(screen.getByText(/Scheduled checks/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Manage Gmail monitors here' }))
    expect(screen.getByTestId('gmail-monitors-card')).toBeInTheDocument()
  })

  it('pages beyond the first page on request, and reads the list again after a change made in place', async () => {
    const item = (id: string, state: 'active' | 'paused' = 'active') => ({
      category: 'gmail_monitor' as const, id, title: `Monitor ${id}`, owner: 'you' as const, owner_name: null, project_name: null, state,
      delivery: 'scheduled' as const, cadence: null, last_run_at: null, last_success_at: null, next_run_at: null, retry_at: null, last_outcome: null, last_error_code: null,
      next_step: 'Watching.', detail_tool: null,
    })
    const page = (items: ReturnType<typeof item>[], next: string | null): MonitoringStatusListResult => ({
      ok: true, checked_at: '2026-12-16T10:00:00.000Z', audience: 'private', next_cursor: next, counts: {}, withheld: [], truncated: [], unavailable: [], next_step: '', items,
    })
    status.mine.mockImplementation(async (input: { cursor?: string }) => input.cursor ? page([item('m2')], null) : page([item('m1')], 'cursor-1'))
    show([panel], 'owner')
    fireEvent.click(screen.getByRole('button', { name: 'Show my monitoring' }))
    expect(await screen.findByText('Monitor m1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Monitor m2')).toBeInTheDocument()
    expect(status.mine).toHaveBeenLastCalledWith({ project_id: 'project-1', cursor: 'cursor-1' }, expect.anything())
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    // Paused in the embedded Gmail card: both pages are read again and show it.
    status.mine.mockImplementation(async (input: { cursor?: string }) => input.cursor ? page([item('m2', 'paused')], null) : page([item('m1')], 'cursor-1'))
    fireEvent.click(screen.getByRole('button', { name: 'Manage Gmail monitors here' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pause in card' }))
    expect(await screen.findByText('Paused')).toBeInTheDocument()
    expect(screen.getByText('Monitor m1')).toBeInTheDocument()
    expect(screen.getByText('Monitor m2')).toBeInTheDocument()
  })

  it('shows nothing to another reader of the conversation', () => {
    show([panel], 'member')
    expect(screen.queryByText('Your own monitoring · only you see this')).toBeNull()
    expect(status.mine).not.toHaveBeenCalled()
  })
})
