import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalOutSchema } from '@rainver/protocol'
import { deferred } from '../../projects/__tests__/deferred.test-support'
import { clearTabResidue, sessionEpoch } from '../../../lib/sessionResidue'
import type { Proposal } from '../../../types/api'

const mocked = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn(), approveEgress: vi.fn(), memoryGet: vi.fn(), reviseProposal: vi.fn() }))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One', userId: 'user-owner' }),
}))
vi.mock('../../../core/spaceNav', async importOriginal => ({
  ...await importOriginal<typeof import('../../../core/spaceNav')>(),
  SpaceLink: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))
vi.mock('../../../components/ContentAccessControl', () => ({ ContentAccessControl: () => null }))
const gmail = vi.hoisted(() => ({ applicationExecutionOptions: vi.fn(), selectApplicationExecution: vi.fn(), monitorMailboxOptions: vi.fn(), selectMonitorMailbox: vi.fn(), startOAuth: vi.fn() }))
vi.mock('../../../api/gmail', async importOriginal => ({ ...await importOriginal<typeof import('../../../api/gmail')>(), gmailApi: gmail }))
vi.mock('../../../api/client', () => ({
  proposalsApi: { get: mocked.get, accept: mocked.accept, reject: mocked.reject, approveEgressGrantingUserProposal: mocked.approveEgress },
  memoryApi: { get: mocked.memoryGet, reviseProposal: mocked.reviseProposal },
}))

import ProposalDetailPage from '../ProposalDetailPage'
import { toast } from 'sonner'

function proposal(overrides: Partial<Proposal>): Proposal {
  return {
    id: 'proposal-1', space_id: 'space-1', user_id: 'user-author', proposal_type: 'memory_create',
    proposed_title: 'A proposal', proposed_content: '', rationale: '', status: 'pending',
    risk_level: 'low', urgency: 'normal', visibility: 'space', preview: false,
    review_deadline: null, expires_at: null, expired: false, created_at: '', decided_at: null,
    grant_id: null, required_approver_user_id: null, required_approver_user_ids: null,
    requires_approval_type: null, egress_approval_status: null, egress_approval_id: null,
    created_by_run_id: null,
    ...overrides,
  } as unknown as Proposal
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/proposals/proposal-1']}>
      <Link to="/proposals/proposal-b">Open B</Link>
      <Routes><Route path="/proposals/:proposalId" element={<ProposalDetailPage />} /><Route path="/spaces/:spaceId/proposals/:proposalId" element={<ProposalDetailPage />} /></Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => vi.clearAllMocks())

// ADR 0036: an application-update card reached from a Proposal entry shows the choice made on it and is accepted
// only on the revision it shows; anyone but its owner sees no choice and cannot accept it.
const executionOptions = (revision: string, summary: string) => ({
  proposal_id: 'proposal-1', applies: true, selected: { agent_id: 'agent-1', runtime_profile_id: 'profile-1', model: 'model-full-id-1' }, summary,
  next_cursor: null, card_revision: revision.repeat(64),
  scope: { mailbox_email: 'owner@gmail.example', effects: ['interview'], results_to: 'private', room_title: null, reader_names: [], reader_count: 0 },
  configurations: [{ agent_id: 'agent-1', agent_name: 'Coder', agent_kind: 'standard', runtime_profile_id: 'profile-1', profile_name: 'Main', runtime_key: 'claude_code',
    backend_mode: 'runtime_native', available: true, reason: null, models: [{ model: 'model-full-id-1', available: true, reason: null }], omitted_models: 0, models_cursor: null }],
})
/**
 * A card as `GET /proposals/:id` returns it (checked against the wire DTO): a strict Gmail payload names no owner, so
 * `owner_user_id` is the proposal row's own — standalone (`gmail_digest_create`) or combined (`gmail_setup`).
 */
const applicationCard = (owner: string, proposalType: 'gmail_digest_create' | 'gmail_setup' = 'gmail_digest_create') => ProposalOutSchema.parse({
  id: 'proposal-1', space_id: 'space-1', user_id: owner, project_folder_id: null, source_session_id: null, source_task_id: null,
  source_run_id: 'run-1', created_by_run_id: 'run-1', proposal_type: proposalType, target_scope: '', target_namespace: '', memory_type: '',
  proposed_title: 'Automatic application updates from Gmail', title_parts: null, proposed_content: '', rationale: '', status: 'pending',
  risk_level: 'medium', urgency: 'normal', visibility: 'private', preview: false, review_deadline: null, expires_at: null, expired: false,
  created_at: '2026-11-23T00:00:00.000Z', decided_at: null, resulting_memory_id: null, owner_user_id: owner, subject_user_id: null,
  sensitivity_level: null, access_level: null, provenance_entries: null, source_activity_id: null, grant_id: null,
  required_approver_user_id: null, required_approver_user_ids: null, requires_approval_type: null, egress_approval_status: null,
  egress_approval_id: null, project_id: 'project-1', target_memory_id: null, chosen_on_card: true,
}) as unknown as Proposal
const cardTypes = ['gmail_digest_create', 'gmail_setup'] as const

describe('ProposalDetailPage application-update card', () => {
  it.each([
    ['direct entry', undefined],
    ['another Space', { activeSpaceId: 'other', userId: 'user-owner', epoch: 0, search: 'project_id=old' }],
    ['another session', { activeSpaceId: 'space-1', userId: 'user-owner', epoch: -1, search: 'project_id=old' }],
  ])('returns to the ordinary proposal list on %s', async (_, proposalList) => {
    mocked.get.mockResolvedValue(proposal({}))
    render(<MemoryRouter initialEntries={[{ pathname: '/proposals/proposal-1', state: { proposalList } }]}>
      <Routes><Route path="/proposals/:proposalId" element={<ProposalDetailPage />} /></Routes>
    </MemoryRouter>)
    expect(await screen.findByText('A proposal')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Proposals' })).toHaveAttribute('href', '/spaces/space-1/proposals')
  })

  it('goes back to the list over all Spaces it was opened from', async () => {
    mocked.get.mockResolvedValue(proposal({}))
    const proposalList = { activeSpaceId: null, allSpaces: true, userId: 'user-owner', epoch: sessionEpoch(), search: 'urgency=high' }
    render(<MemoryRouter initialEntries={[{ pathname: '/spaces/space-1/proposals/proposal-1', state: { proposalList } }]}>
      <Routes><Route path="/spaces/:spaceId/proposals/:proposalId" element={<ProposalDetailPage />} /></Routes>
    </MemoryRouter>)
    expect(await screen.findByText('A proposal')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Proposals' })).toHaveAttribute('href', '/proposals?urgency=high')
  })

  it.each(cardTypes)('shows its Agent and model choice to its owner and accepts only on the revision it shows (%s)', async proposalType => {
    mocked.get.mockResolvedValue(applicationCard('user-owner', proposalType))
    gmail.applicationExecutionOptions.mockResolvedValue(executionOptions('a', 'Coder on model-full-id-1 reads each new inbox message.'))
    mocked.accept.mockResolvedValue({ result_type: 'gmail_digest', result: {}, proposal: { id: 'proposal-1', status: 'accepted' } })
    renderPage()
    expect(await screen.findByTestId('gmail-application-execution')).toBeInTheDocument()
    expect(await screen.findByText('Coder on model-full-id-1 reads each new inbox message.')).toBeInTheDocument()
    const accept = screen.getByRole('button', { name: 'Accept' })
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(mocked.accept).toHaveBeenCalledWith('proposal-1', expect.objectContaining({ expectedRevision: 'a'.repeat(64) })))
  })

  it('reloads the choice when acceptance finds the card changed, and accepts nothing before it loaded', async () => {
    mocked.get.mockResolvedValue(applicationCard('user-owner'))
    let first!: (value: unknown) => void
    gmail.applicationExecutionOptions
      .mockReturnValueOnce(new Promise(resolve => { first = resolve }))
      .mockResolvedValueOnce(executionOptions('b', 'Chosen again in another tab.'))
    const { ApiRequestError } = await import('../../../api/transport')
    mocked.accept.mockRejectedValueOnce(new ApiRequestError('changed', 409, 'proposal_apply_refused', { error: { metadata: { code: 'proposal_revision_changed' } } }))
    renderPage()
    const accept = await screen.findByRole('button', { name: 'Accept' })
    expect(accept).toBeDisabled()
    first(executionOptions('a', 'Coder on model-full-id-1.'))
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    expect(await screen.findByText('Chosen again in another tab.')).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/This card changed since it was shown here/))
    expect(mocked.accept).toHaveBeenCalledTimes(1)
  })

  it.each(cardTypes)('shows no choice to anyone but its owner, and offers them no Accept they could use (%s)', async proposalType => {
    mocked.get.mockResolvedValue(applicationCard('user-someone-else', proposalType))
    renderPage()
    expect(await screen.findByText(/Only the mailbox owner chooses the Agent and model/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(gmail.applicationExecutionOptions).not.toHaveBeenCalled()
  })
})

// A Gmail monitor card drafted where others read: its mailbox (not an Agent and model) is chosen on it. Its detail shows
// the owner the same mailbox choice as the conversation card and never asks for an execution choice it does not have.
const monitorCard = (owner: string) => ProposalOutSchema.parse({
  ...applicationCard(owner), proposal_type: 'gmail_monitor_create', proposed_title: 'Gmail new-mail monitor', project_id: null,
}) as unknown as Proposal
const REV = (c: string) => c.repeat(64)
const mailboxOptions = (selected: string | null, revision = REV('a')) => ({
  proposal_id: 'proposal-1', applies: true, card_revision: revision,
  summary: selected ? `Mailbox ${selected === 'c2' ? 'work' : 'home'}@gmail.example: a private reminder in your Inbox.` : 'Choose the mailbox below: a private reminder in your Inbox.',
  choices: [
    { connection_id: 'c1', mailbox_email: 'home@gmail.example', available: true, selected: selected === 'c1' },
    { connection_id: 'c2', mailbox_email: 'work@gmail.example', available: true, selected: selected === 'c2' },
  ],
})

describe('ProposalDetailPage Gmail monitor card', () => {
  it('lets its owner choose the mailbox, then accepts on the revision it shows, never asking for an Agent and model', async () => {
    mocked.get.mockResolvedValue(monitorCard('user-owner'))
    gmail.monitorMailboxOptions.mockResolvedValue(mailboxOptions(null))
    gmail.selectMonitorMailbox.mockResolvedValue(mailboxOptions('c2', REV('b')))
    mocked.accept.mockResolvedValue({ result_type: 'gmail_monitor', result: {}, proposal: { id: 'proposal-1', status: 'accepted' } })
    renderPage()
    expect(await screen.findByText('Choose the mailbox below: a private reminder in your Inbox.')).toBeInTheDocument()
    const accept = screen.getByRole('button', { name: 'Accept' })
    expect(accept).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Which mailbox should it watch?' }))
    fireEvent.click(await screen.findByRole('option', { name: 'work@gmail.example' }))
    await waitFor(() => expect(gmail.selectMonitorMailbox).toHaveBeenCalledWith('proposal-1', 'c2', expect.any(String), expect.objectContaining({ spaceId: 'space-1' })))
    expect(await screen.findByText(/Mailbox work@gmail.example/)).toBeInTheDocument()
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    await waitFor(() => expect(mocked.accept).toHaveBeenCalledWith('proposal-1', expect.objectContaining({ expectedRevision: REV('b') })))
    expect(gmail.applicationExecutionOptions).not.toHaveBeenCalled()
    expect(screen.queryByText(/Agent and model/)).not.toBeInTheDocument()
  })

  it('rejects without a choice', async () => {
    mocked.get.mockResolvedValue(monitorCard('user-owner'))
    gmail.monitorMailboxOptions.mockResolvedValue(mailboxOptions(null))
    mocked.reject.mockResolvedValue({ id: 'proposal-1', status: 'rejected' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(mocked.reject).toHaveBeenCalledWith('proposal-1'))
    expect(mocked.accept).not.toHaveBeenCalled()
  })

  it.each([
    ['proposal_revision_changed', /It now shows its current mailbox/],
    ['gmail_monitor_card_outdated', /You paused this same monitor after this card was drafted/],
  ])('reloads the choice when acceptance is refused (%s) and says why', async (code, message) => {
    mocked.get.mockResolvedValue(monitorCard('user-owner'))
    gmail.monitorMailboxOptions.mockResolvedValueOnce(mailboxOptions('c1')).mockResolvedValueOnce(mailboxOptions('c2', REV('c')))
    const { ApiRequestError } = await import('../../../api/transport')
    mocked.accept.mockRejectedValueOnce(new ApiRequestError('refused', 409, 'proposal_apply_refused', { error: { metadata: { code } } }))
    renderPage()
    const accept = await screen.findByRole('button', { name: 'Accept' })
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    expect(await screen.findByText(/Mailbox work@gmail.example/)).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(message))
    expect(mocked.accept).toHaveBeenCalledTimes(1)
  })

  it('shows no mailbox choice to anyone but its owner, and offers them no Accept they could use', async () => {
    mocked.get.mockResolvedValue(monitorCard('user-someone-else'))
    renderPage()
    expect(await screen.findByText(/Only the person who asked for this monitor chooses its mailbox/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(gmail.monitorMailboxOptions).not.toHaveBeenCalled()
    expect(gmail.applicationExecutionOptions).not.toHaveBeenCalled()
  })
})

describe('ProposalDetailPage', () => {
  it.each(['Accept', 'Reject', 'Approve egress review'])('retries only the read after %s succeeds', async action => {
    const pending = proposal({ proposal_type: 'egress_review', required_approver_user_ids: ['user-owner'], requires_approval_type: 'egress_content_owner' })
    mocked.get.mockResolvedValueOnce(pending)
      .mockRejectedValueOnce(new Error('first readback failed'))
      .mockRejectedValueOnce(new Error('retry failed'))
      .mockResolvedValue({ ...pending, proposed_title: 'Latest server state' })
    mocked.accept.mockResolvedValue({ proposal: { ...pending, status: 'accepted' }, result_type: 'memory_entry', result: {} })
    mocked.reject.mockResolvedValue({ ...pending, status: 'rejected' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: action }))
    for (const reads of [2, 3]) {
      const retry = await screen.findByRole('button', { name: 'Retry refresh' })
      expect(screen.getByRole('alert')).toHaveTextContent('Changes saved')
      expect(screen.getAllByRole('button')).toEqual([retry])
      expect(mocked.get).toHaveBeenCalledTimes(reads)
      fireEvent.click(retry)
    }
    expect(await screen.findByRole('heading', { name: 'Latest server state' })).toBeInTheDocument()
    expect(mocked.get).toHaveBeenCalledTimes(4)
    expect(mocked.accept).toHaveBeenCalledTimes(Number(action === 'Accept'))
    expect(mocked.reject).toHaveBeenCalledTimes(Number(action === 'Reject'))
    expect(mocked.approveEgress).toHaveBeenCalledTimes(Number(action === 'Approve egress review'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each(['initial', 'after reject', 'new session'])('discards a late %s read', async timing => {
    const late = deferred<Proposal>()
    if (timing === 'after reject') {
      mocked.get.mockResolvedValueOnce(proposal({}))
      mocked.reject.mockResolvedValue(proposal({ status: 'rejected' }))
    }
    mocked.get.mockReturnValueOnce(late.promise).mockResolvedValue(proposal({
      id: timing === 'new session' ? 'proposal-1' : 'proposal-b', proposed_title: 'Current proposal',
    }))
    renderPage()
    if (timing === 'after reject') {
      fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
      await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(2))
    }
    if (timing === 'new session') act(() => clearTabResidue())
    else fireEvent.click(screen.getByRole('link', { name: 'Open B' }))
    expect(await screen.findByRole('heading', { name: 'Current proposal' })).toBeInTheDocument()
    await act(async () => late.resolve(proposal({ proposed_title: 'Stale proposal' })))
    expect(screen.getByRole('heading', { name: 'Current proposal' })).toBeInTheDocument()
    expect(screen.queryByText('Stale proposal')).toBeNull()
  })

  it('offers Accept and Reject on any pending proposal, as the list does', async () => {
    mocked.get.mockResolvedValue(proposal({ proposal_type: 'plan_review' }))
    renderPage()
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
  })

  it.each([false, true])('opens the saved maintenance revision, including a new frozen-review identity (%s)', async fresh => {
    const pendingRevision = proposal({
      proposal_type: 'memory_update',
      target_memory_id: 'memory-1',
      operator_revision: { edited_by_user_id: null, edited_at: null },
    })
    const revised = {...pendingRevision,id:fresh?"proposal-revised":pendingRevision.id,proposed_content:"The office opens at 8.",operator_revision:{edited_by_user_id:"user-owner",edited_at:"2026-10-14T10:00:00Z"}}
    mocked.get.mockImplementation(async id => id === "proposal-revised" ? revised : pendingRevision)
    mocked.memoryGet.mockResolvedValue({ id: 'memory-1', content: 'The office opens at 9.' })
    mocked.reviseProposal.mockResolvedValue(revised)
    renderPage()

    expect(await screen.findByRole('button', { name: 'Accept' })).toBeDisabled()
    const editor = screen.getByLabelText('Revised memory content')
    await waitFor(() => expect(editor).toHaveValue('The office opens at 9.'))
    fireEvent.change(editor, { target: { value: 'The office opens at 8.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save revision' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled())
    expect(mocked.reviseProposal).toHaveBeenCalledWith('proposal-1', { content: 'The office opens at 8.' })
    if(fresh){
      await waitFor(() => expect(mocked.get).toHaveBeenCalledWith('proposal-revised', { spaceId: 'space-1' }))
      mocked.accept.mockResolvedValue({proposal:{...revised,status:'accepted'},result_type:'memory_entry',result:{}})
      fireEvent.click(screen.getByRole('button',{name:'Accept'}))
      await waitFor(()=>expect(mocked.accept).toHaveBeenCalledWith('proposal-revised',{}))
    }
  })

  it.each([
    ['operation_approval_superseded', 'superseded', 'Not applied: this request changed after the proposal was made, so the old approval no longer applies. Review the current proposal instead.'],
    ['operation_approval_expired', 'pending', 'Not applied: this proposal expired before it was approved. Ask for the change again if it is still needed.'],
  ])('reports an accept decided as %s (also on replay) as not applied, never accepted', async (code, status, message) => {
    const pending = proposal({ proposal_type: 'plugin_proposal' })
    mocked.get.mockResolvedValueOnce(pending).mockResolvedValue({ ...pending, status })
    mocked.accept.mockResolvedValue({ proposal: { ...pending, status }, result_type: 'operation_failure', result: { error: { code, request_id: 'r' } } })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(mocked.get).toHaveBeenCalledTimes(2))
  })

  it('offers no decision once a refresh shows the proposal expired, and a refused decision shows the live state', async () => {
    const pending = proposal({ proposal_type: 'plugin_proposal' })
    mocked.get.mockResolvedValueOnce(pending).mockResolvedValue({ ...pending, expired: true })
    mocked.reject.mockRejectedValue(new Error('Proposal not found'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull())
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('says why a file share card that was put aside shared nothing, when it is opened again', async () => {
    const file_share = { project_name: 'Robotics', title: 'Interview notes', file_name: 'notes.pdf' }
    mocked.get.mockResolvedValue(proposal({ proposal_type: 'file_share', status: 'superseded', file_share }))
    renderPage()
    expect(await screen.findByText(/Not shared: the file has a newer version/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing is shared until you accept/)).toBeNull()
  })

  it('links an accepted workflow save to the draft it created in Evolution', async () => {
    const pending = proposal({ proposal_type: 'workflow_save', risk_level: 'high', created_by_run_id: 'run-1' })
    mocked.get.mockResolvedValueOnce(pending).mockResolvedValueOnce({ ...pending, status: 'accepted' })
    mocked.accept.mockResolvedValue({
      proposal: { ...pending, status: 'accepted' },
      result_type: 'evolvable_asset_version',
      result: { asset_id: 'asset-7', version_id: 'version-7', status: 'draft', asset_key: 'workflow.saved.x' },
    })
    renderPage()
    expect(screen.queryByRole('link', { name: 'Open in Evolution' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))

    const link = await screen.findByRole('link', { name: 'Open in Evolution' })
    expect(link).toHaveAttribute('href', '/evolution?asset=asset-7')
    expect(mocked.accept).toHaveBeenCalledWith('proposal-1', expect.anything())
  })

  it('keeps queued file decisions pending, and reads the receipt in place', async () => {
    const pending = proposal({proposal_type:'code_patch'})
    const decision = {id:'decision-1',proposal_id:pending.id,phase:'apply' as const,status:'pending' as const,job_id:'job-1',error:null}
    mocked.get.mockResolvedValueOnce(pending).mockResolvedValue({...pending,code_patch_decision:decision})
    mocked.accept.mockResolvedValue({proposal:pending,result_type:'code_patch_pending',result:decision})
    renderPage()
    fireEvent.click(await screen.findByRole('button',{name:'Accept'}))
    expect(await screen.findByText('The file update is queued. The proposal remains pending.')).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'Accept'})).not.toBeInTheDocument()
    expect(document.querySelector('a[href*="/jobs"]')).toBeNull()
    mocked.get.mockResolvedValue({...pending,status:'accepted',code_patch_decision:{...decision,status:'succeeded'}})
    fireEvent.click(screen.getByRole('button',{name:'Refresh decision'}))
    expect(await screen.findByText('The files are updated and the decision is complete.')).toBeInTheDocument()
    expect(mocked.accept).toHaveBeenCalledTimes(1)
  })

  it('lets a required content owner approve an egress review', async () => {
    mocked.get.mockResolvedValue(proposal({
      proposal_type: 'egress_review',
      requires_approval_type: 'egress_content_owner',
      required_approver_user_ids: ['user-other', 'user-owner'],
    }))
    renderPage()
    expect(await screen.findByRole('button', { name: 'Approve egress review' })).toBeInTheDocument()
  })
})
