import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScheduleRequestOptions } from '@rainver/protocol'
const api = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
const requests = vi.hoisted(() => ({ options: vi.fn(), choose: vi.fn() }))
vi.mock('../../../api/client', () => ({ proposalsApi: api }))
vi.mock('../../../api/scheduleRequests', () => ({ scheduleRequestsApi: requests }))
vi.mock('../../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))
import { ActionPreviewCards } from '../ActionPreviewCard'
import { ConversationScope } from '../ConversationScope'
import type { ChatActionPreview } from '../../../types/api'

/**
 * A schedule change asked for in a shared Project conversation about the person's own item: only they see the card,
 * choose the item among their own on it and accept; the Agent's turn is not continued.
 */
const card: ChatActionPreview = {
  action_id: 'schedule.request_own', proposal_id: 'req-1', proposal_type: 'schedule_request', status: 'proposed',
  title: 'Schedule change for one of your items', summary: 'Change when your Gmail summary runs to: every 45 minute(s)…',
  decidable_by_user_id: 'owner', risk_level: 'medium', scope: null,
}
const REV = (c: string) => c.repeat(64)
const options = (overrides: Partial<ScheduleRequestOptions> = {}): ScheduleRequestOptions => ({
  proposal_id: 'req-1', applies: true, action: 'update', schedule_description: 'every 45 minute(s)', incomplete: false,
  summary: card.summary!, card_revision: REV('a'),
  choices: [
    { category: 'gmail_digest', id: 'd1', title: 'Inbox summary of home@gmail.example', state: 'active', cadence: 'every day at 08:30 (UTC)', next_run_at: null, selected: false },
    { category: 'automation', id: 'a1', title: 'Morning check', state: 'paused', cadence: null, next_run_at: null, selected: false },
  ],
  ...overrides,
})
const show = (previews: ChatActionPreview[], viewer: string, onDecision = vi.fn(async () => {})) => render(<MemoryRouter><ConversationScope spaceId="space-1">
  <ActionPreviewCards previews={previews} viewerUserId={viewer} onDecision={onDecision} />
</ConversationScope></MemoryRouter>)

beforeEach(() => {
  vi.resetAllMocks()
  api.get.mockResolvedValue({ id: 'req-1', status: 'pending', expired: false })
})

describe('a schedule request card drafted where others read', () => {
  it('is shown only to the person who asked', () => {
    show([card], 'someone-else')
    expect(screen.queryByText('Schedule change for one of your items')).toBeNull()
    expect(requests.options).not.toHaveBeenCalled()
  })

  it('accepts only once the person chose one of their items, naming the revision the card showed, without continuing the Agent', async () => {
    requests.options.mockResolvedValue(options())
    requests.choose.mockResolvedValue({ proposal_id: 'req-1', choice: { category: 'gmail_digest', id: 'd1' }, summary: 'Change when your Gmail summary runs… (chosen)', card_revision: REV('b') })
    api.accept.mockResolvedValue({ result_type: 'schedule_request', result: {}, proposal: { id: 'req-1', status: 'accepted' } })
    const onDecision = vi.fn(async () => {})
    show([card], 'owner', onDecision)
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await screen.findByText(/Only you see this list/)
    expect(accept).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Which of your items should this apply to?' }))
    fireEvent.click(await screen.findByRole('option', { name: /Inbox summary of home@gmail.example/ }))
    await waitFor(() => expect(requests.choose).toHaveBeenCalledWith('req-1', { category: 'gmail_digest', id: 'd1' }, expect.any(String), expect.objectContaining({ spaceId: 'space-1' })))
    await screen.findByText(/\(chosen\)/)
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(api.accept).toHaveBeenCalledWith('req-1', expect.objectContaining({ expectedRevision: REV('b') })))
    await screen.findByText('Applied to your item. It now runs as its own page shows.')
    expect(onDecision).not.toHaveBeenCalled()
  })

  it('says when none of their items can take it, and accepts nothing', async () => {
    requests.options.mockResolvedValue(options({ choices: [] }))
    show([card], 'owner')
    await screen.findByText(/You have no item of this kind that can take this request/)
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled()
  })
})
