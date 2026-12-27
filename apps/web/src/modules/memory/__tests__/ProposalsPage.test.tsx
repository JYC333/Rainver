import i18n from '../../../i18n'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import type { Proposal } from '../../../types/api'

const mocked = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), accept: vi.fn(), listAll: vi.fn(), activeSpaceId: 'space-1' as string | null }))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: mocked.activeSpaceId, activeSpaceName: 'Space One', userId: 'user-owner', spaces: [
    { id: 'space-1', name: 'Space One', type: 'personal' }, { id: 'space-2', name: 'Space Two', type: 'team' },
  ] }),
}))
vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => null }))
vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: mocked.listAll },
  proposalsApi: { list: mocked.list, get: mocked.get, accept: mocked.accept, reject: vi.fn(), approveEgressGrantingUserProposal: vi.fn() },
}))

import ProposalDetailPage from '../ProposalDetailPage'
import ProposalsPage from '../ProposalsPage'
import { toast } from 'sonner'

function proposal(id: string, overrides: Partial<Proposal>): Proposal {
  return {
    id, space_id: 'space-1', user_id: 'user-author', proposal_type: 'memory_update',
    proposed_title: `Proposal ${id}`, proposed_content: '', rationale: '', status: 'pending',
    risk_level: 'low', urgency: 'normal', visibility: 'space', preview: false,
    review_deadline: null, expires_at: null, expired: false, created_at: '', decided_at: null,
    grant_id: null, required_approver_user_id: null, required_approver_user_ids: null,
    requires_approval_type: null, egress_approval_status: null, egress_approval_id: null,
    created_by_run_id: null,
    ...overrides,
  } as unknown as Proposal
}

function HistoryBack() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>Browser back</button>
}

describe('ProposalsPage', () => {
  it('says what the list is for in the interface language, over all Spaces and inside one', async () => {
    mocked.list.mockResolvedValue({ items: [], total: 0 })
    mocked.listAll.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0, has_more: false, spaces: [] })
    try {
      for (const spaceId of ['space-1', null]) {
        mocked.activeSpaceId = spaceId
        const view = render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
        expect(screen.getByText('Changes waiting for a decision. Each one is accepted or rejected in the space it belongs to.')).toBeVisible()
        await act(async () => { await i18n.changeLanguage('zh-CN') })
        expect(screen.getByText('等待决定的更改。每一项都在它所属的空间中接受或拒绝。')).toBeVisible()
        expect(view.container).not.toHaveTextContent('/api/v1')
        view.unmount()
        await i18n.changeLanguage('en')
      }
    } finally { mocked.activeSpaceId = 'space-1'; await i18n.changeLanguage('en') }
  })

  it('updates proposal review dates when the interface language changes', async () => {
    const deadline = '2026-11-30T13:00:00Z'
    const expires = '2026-12-01T14:00:00Z'
    mocked.list.mockResolvedValue({ items: [proposal('dated', { review_deadline: deadline, expires_at: expires })], total: 1 })
    const view = render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
    const time = (locale: string, value: string) => new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(value))
    try {
      expect(await screen.findByText(`Review deadline ${time('en', deadline)} · Expires ${time('en', expires)}`)).toBeVisible()
      await act(async () => { await i18n.changeLanguage('zh-CN') })
      expect(screen.getByText(`审核截止 ${time('zh-CN', deadline)} · 到期 ${time('zh-CN', expires)}`)).toBeVisible()
    } finally {
      view.unmount()
      await i18n.changeLanguage('en')
    }
  })

  it('over all Spaces lists every review with its Space and decides each there', async () => {
    mocked.activeSpaceId = null
    try {
      mocked.listAll.mockResolvedValue({ items: [proposal('mine', { proposal_type: 'plugin_proposal' }), proposal('theirs', { proposal_type: 'plugin_proposal', space_id: 'space-2' })],
        total: 2, limit: 50, offset: 0, has_more: false, spaces: [{ space_id: 'space-1', status: 'ok', total: 1 }, { space_id: 'space-2', status: 'ok', total: 1 }] })
      mocked.accept.mockResolvedValue({ proposal: proposal('theirs', {}), result_type: 'plugin', result: {} })
      render(<MemoryRouter initialEntries={['/proposals?urgency=high']}><ProposalsPage /></MemoryRouter>)
      expect(await screen.findByText('Space Two')).toBeInTheDocument()
      expect(mocked.listAll).toHaveBeenCalledWith('proposals', expect.objectContaining({ status: 'pending', urgency: 'high' }), expect.anything())
      fireEvent.click(screen.getAllByRole('button', { name: 'Accept' }).at(-1)!)
      await waitFor(() => expect(mocked.accept).toHaveBeenCalledWith('theirs', expect.objectContaining({ spaceId: 'space-2' })))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
    } finally { mocked.activeSpaceId = 'space-1'; vi.mocked(toast.success).mockClear() }
  })

  it('requests a whole Knowledge page in review priority order and can reach the next page', async () => {
    const critical = proposal('critical', { proposal_type: 'claim_create', urgency: 'critical' })
    const low = proposal('low', { proposal_type: 'knowledge_create', urgency: 'low' })
    mocked.list.mockImplementation(async ({ offset }: { offset: number }) => ({ items: offset ? [low] : [critical], total: 81, limit: 80, offset }))
    render(<MemoryRouter initialEntries={['/proposals?type=knowledge']}><ProposalsPage /></MemoryRouter>)

    expect(await screen.findByText('Proposal critical')).toBeVisible()
    expect(mocked.list).toHaveBeenLastCalledWith(expect.objectContaining({ types: expect.arrayContaining(['claim_create', 'knowledge_create']), offset: 0 }), expect.objectContaining({ spaceId: 'space-1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Proposal low')).toBeVisible()
    expect(screen.queryByText('Proposal critical')).not.toBeInTheDocument()
    expect(mocked.list).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 80 }), expect.any(Object))
  })

  it.each([
    ['Proposal packet', 'Browser back'],
    ['Revise', 'Proposals'],
    ['Choose Agent and model', 'Proposals'],
  ])('returns from %s using %s with the same project, filters and page', async (entry, back) => {
    const type = entry === 'Revise' ? 'memory_update' : entry === 'Choose Agent and model' ? 'gmail_digest_create' : 'memory_maintenance_packet'
    const packet = proposal('packet', {
      proposal_type: type,
      operator_revision: entry === 'Revise' ? { edited_by_user_id: null, edited_at: null } : undefined,
      chosen_on_card: entry === 'Choose Agent and model' ? true : undefined,
    })
    const rows = [...Array.from({ length: 80 }, (_, i) => proposal(String(i), {})), packet,
      proposal('other', { proposal_type: 'knowledge_create' })]
    mocked.list.mockImplementation(async ({ types, offset, limit }) => {
      const matches = rows.filter(row => !types || types.includes(row.proposal_type))
      return { items: matches.slice(offset, offset + limit), total: matches.length }
    })
    mocked.get.mockResolvedValue(proposal('packet', {}))
    render(<MemoryRouter initialEntries={['/spaces/space-1/proposals?project_id=project-1&urgency=high&expired=false']}>
      <Routes>
        <Route path="/spaces/:spaceId/proposals" element={<ProposalsPage />} />
        <Route path="/spaces/:spaceId/proposals/:proposalId" element={<><HistoryBack /><ProposalDetailPage /></>} />
      </Routes>
    </MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'pending' }))
    fireEvent.click(await screen.findByRole('option', { name: 'all statuses' }))
    const memoryFilter = type !== 'gmail_digest_create'
    if (memoryFilter) fireEvent.click(screen.getByRole('button', { name: 'Memory' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    fireEvent.click(await screen.findByRole('link', { name: entry }))
    await screen.findByRole('link', { name: 'Proposals' })
    fireEvent.click(screen.getByRole(back === 'Proposals' ? 'link' : 'button', { name: back }))
    expect(await screen.findByRole('link', { name: 'Proposal packet' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
    if (memoryFilter) expect(screen.queryByText('Proposal other')).not.toBeInTheDocument()
    expect(mocked.list).toHaveBeenLastCalledWith(expect.objectContaining({
      project_id: 'project-1', status: 'all', urgency: 'high', expired: false, offset: 80,
      ...(memoryFilter ? { types: expect.arrayContaining(['memory_maintenance_packet']) } : {}),
    }), expect.objectContaining({ spaceId: 'space-1' }))
  })

  it('does not restore an older filter when its slower result arrives', async () => {
    let release!: (value: unknown) => void
    const stale = new Promise(resolve => { release = resolve })
    mocked.list.mockImplementation(({ type }: { type?: string }) => type === 'code_patch'
      ? Promise.resolve({ items: [proposal('code', { proposal_type: type })], total: 1 })
      : stale)
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Code' }))
    expect(await screen.findByText('Proposal code')).toBeVisible()
    await act(async () => release({ items: [proposal('stale', {})], total: 1 }))
    expect(screen.queryByText('Proposal stale')).not.toBeInTheDocument()
    expect(screen.getByText('Proposal code')).toBeVisible()
  })

  it('sends a maintenance update that still needs its revision to be revised, not accepted', async () => {
    mocked.list.mockResolvedValue({
      items: [
        proposal('unrevised', { operator_revision: { edited_by_user_id: null, edited_at: null } }),
        proposal('revised', { operator_revision: { edited_by_user_id: 'user-owner', edited_at: '2026-10-14T00:00:00Z' } }),
      ],
      total: 2, limit: 80, offset: 0,
    })
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)

    expect(await screen.findByRole('link', { name: 'Revise' })).toHaveAttribute('href', '/spaces/space-1/proposals/unrevised')
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1)
  })

  it('sends a card with a choice made on it (Agent and model, or a monitor\'s mailbox) to where the choice is shown; an ordinary summary card keeps Accept', async () => {
    mocked.list.mockResolvedValue({
      items: [
        proposal('apps', { proposal_type: 'gmail_digest_create', visibility: 'private', owner_user_id: 'user-owner', chosen_on_card: true }),
        proposal('daily', { proposal_type: 'gmail_digest_create', visibility: 'private', owner_user_id: 'user-owner' }),
        // A monitor card's mailbox is what is chosen on it, never an Agent and model.
        proposal('monitor', { proposal_type: 'gmail_monitor_create', visibility: 'private', owner_user_id: 'user-owner', chosen_on_card: true }),
      ],
      total: 3, limit: 80, offset: 0,
    })
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)

    expect(await screen.findByRole('link', { name: 'Choose Agent and model' })).toHaveAttribute('href', '/spaces/space-1/proposals/apps')
    expect(screen.getAllByRole('link', { name: 'Choose Agent and model' })).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'Choose mailbox' })).toHaveAttribute('href', '/spaces/space-1/proposals/monitor')
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Reject' })).toHaveLength(3)
  })

  it('says why a file share card that was put aside shared nothing', async () => {
    mocked.list.mockResolvedValue({ items: [proposal('aside', { proposal_type: 'file_share', status: 'superseded', file_share: { project_name: 'Robotics', title: 'Interview notes', file_name: 'notes.pdf' } })], total: 1 })
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
    expect(await screen.findByText(/Not shared: the file has a newer version/)).toBeInTheDocument()
  })

  it('offers no decision on an expired proposal, which stays pending', async () => {
    mocked.list.mockResolvedValue({ items: [proposal('expired', { proposal_type: 'plugin_proposal', expired: true }), proposal('open', { proposal_type: 'plugin_proposal' })], next_cursor: null })
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
    expect(await screen.findByText('EXPIRED')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Reject' })).toHaveLength(1)
  })

  it('reports a superseded accept (HTTP 200, operation_failure) as not applied, never accepted', async () => {
    mocked.list.mockResolvedValue({ items: [proposal('stale', { proposal_type: 'plugin_proposal' })], next_cursor: null })
    mocked.accept.mockResolvedValue({ proposal: proposal('stale', { status: 'superseded' }), result_type: 'operation_failure', result: { error: { code: 'operation_approval_superseded', request_id: 'r' } } })
    render(<MemoryRouter><ProposalsPage /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not applied: this request changed after the proposal was made, so the old approval no longer applies. Review the current proposal instead.'))
    expect(toast.success).not.toHaveBeenCalled()
  })
})
