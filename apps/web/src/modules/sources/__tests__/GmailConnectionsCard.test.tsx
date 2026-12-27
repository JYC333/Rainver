import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GMAIL_MANUAL_REVOCATION_URL, type GmailConnection, type GmailConnectionList, type GmailConnectorState, type GmailProjectApplicationAutomation, type ProjectResourceGrant, type ProjectResourceGrantList } from '@rainver/protocol'
import { ApiRequestError } from '../../../api/client'
import { gmailApi, gmailConnectorApi } from '../../../api/gmail'
import { projectResourcesApi } from '../../../api/projectResources'
import { GmailConnectorSection } from '../../connectors/GmailConnectorSection'
import { ProjectGmailUpdates } from '../gmail/ProjectGmailUpdates'
import { GmailConnectionsCard } from '../gmail/GmailConnectionsCard'

const space = vi.hoisted(() => ({ activeSpaceId: 'space-a', userId: 'user-a', spaces: [], preferredSpaceId: null }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => space }))
vi.mock('../../../api/gmail', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/gmail')>(),
  gmailConnectorApi: { state: vi.fn(), start: vi.fn(), changeProjects: vi.fn(), disconnect: vi.fn(), forget: vi.fn() },
  gmailApi: { connections: vi.fn(), digests: vi.fn(), projectApplicationUpdates: vi.fn(), setProjectApplicationUpdateStatus: vi.fn(), checkProjectApplicationUpdateNow: vi.fn(), createProjectApplicationUpdate: vi.fn(), changeProjectApplicationUpdate: vi.fn(), setProjectApplicationUpdateSchedule: vi.fn(), setDigestStatus: vi.fn(), endDigest: vi.fn(), startOAuth: vi.fn(), disconnect: vi.fn(), forget: vi.fn(), setAgentRead: vi.fn(), revokeAgentReadGrant: vi.fn(), revokeDelegation: vi.fn() },
}))

vi.mock('../../../api/projectResources', () => ({ projectResourcesApi: { list: vi.fn(), save: vi.fn(), revoke: vi.fn() } }))
const grantList = (grants: ProjectResourceGrant[] = [], canWrite = false): ProjectResourceGrantList =>
  ({ grants, options: [], events: [], requests: [], can_write: canWrite, writers: [], tasks: [] })

const now = '2026-11-16T09:00:00.000Z'
const connection = (id: string, status: GmailConnection['status'] = 'active'): GmailConnection => ({ id, mailbox_email: `${id}@example.test`, status, granted_scopes: [], last_error_class: null, connected_at: now, disconnected_at: status === 'disconnected' ? now : null, agent_read_enabled: false, agent_read_grants: [], updated_at: now })
function Location() { const l = useLocation(); return <output aria-label="location">{l.pathname + l.search}</output> }
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
async function disconnect() {
  fireEvent.click((await screen.findAllByRole('button', { name: 'Disconnect' }))[0]!)
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }))
}
const view = (entry = '/spaces/space-a/sources/access') => <MemoryRouter initialEntries={[entry]}><GmailConnectionsCard spaceId={space.activeSpaceId} /><Location /></MemoryRouter>

const accountView = (entry = '/connectors#gmail') => <MemoryRouter initialEntries={[entry]}><GmailConnectionsCard /><Location /></MemoryRouter>
const connector = (data: GmailConnectionList, projects: GmailConnectorState['projects'] = []): GmailConnectorState =>
  ({ owner_user_id: space.userId, configured: data.configured, projects, mailboxes: data.connections.map(connection => ({ connection, project_ids: [], member_read_project_ids: [], owner_only_project_ids: [] })) })

const projectView = () => <MemoryRouter initialEntries={['/spaces/space-a/projects/p1/plugins/phd_application/board']}>
  <ProjectGmailUpdates projectId="p1" spaceId="space-a" scopeKey="user-a|space-a|p1" />
</MemoryRouter>

beforeEach(() => {
  vi.clearAllMocks()
  space.activeSpaceId = 'space-a'; space.userId = 'user-a'
  vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [] })
  vi.mocked(gmailApi.digests).mockResolvedValue([])
  vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ automations: [], ended: [] })
  vi.mocked(projectResourcesApi.list).mockResolvedValue(grantList())
  vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [] }))
})

describe('Personal Gmail connections', () => {
  it('turns Agent reading on and off only by the owner’s click, off by default, and explains its limits', async () => {
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [connection('c1'), connection('c2', 'reauth_required')] })
    vi.mocked(gmailApi.setAgentRead).mockResolvedValue({ connection_id: 'c1', space_id: 'space-a', agent_read_enabled: true })
    render(view())
    const section = await screen.findByLabelText('Agent access')
    expect(within(section).getByText('Off')).toBeInTheDocument()
    expect(within(section).getByText(/5 messages per page by default and up to 500/)).toBeInTheDocument()
    expect(within(section).getByText(/without choosing Projects/)).toBeInTheDocument()
    // Only an active connection offers it.
    expect(screen.getAllByLabelText('Agent access')).toHaveLength(1)
    expect(gmailApi.setAgentRead).not.toHaveBeenCalled()
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    fireEvent.click(within(section).getByRole('button', { name: 'Allow Agent reading' }))
    await waitFor(() => expect(gmailApi.setAgentRead).toHaveBeenCalledWith('c1', true, expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    const on = await screen.findByLabelText('Agent access')
    expect(await within(on).findByText('On')).toBeInTheDocument()
    vi.mocked(gmailApi.setAgentRead).mockResolvedValue({ connection_id: 'c1', space_id: 'space-a', agent_read_enabled: false })
    fireEvent.click(within(on).getByRole('button', { name: 'Turn off Agent reading' }))
    await waitFor(() => expect(gmailApi.setAgentRead).toHaveBeenLastCalledWith('c1', false, expect.any(String), expect.anything()))
  })


  it('lists each Project the owner allowed and revokes one only after confirmation', async () => {
    const grant = { grant_id: 'g1', project_id: 'p1', project_name: 'Thesis', purpose: 'on_demand_read' as const, created_at: now, last_used_at: now }
    const unused = { ...grant, grant_id: 'g2', project_id: 'p2', project_name: null, last_used_at: null }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true, agent_read_grants: [grant, unused] }] })
    vi.mocked(gmailApi.revokeAgentReadGrant).mockResolvedValue({} as never)
    render(view())
    const list = await screen.findByRole('list', { name: 'In use by Project' })
    expect(within(list).getByText('Thesis')).toBeInTheDocument()
    expect(within(list).getByText('A Project you no longer work in')).toBeInTheDocument()
    expect(within(list).getByText(/not used yet/)).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Revoke Agent reading in Thesis' }))
    expect(gmailApi.revokeAgentReadGrant).not.toHaveBeenCalled()
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true, agent_read_grants: [unused] }] })
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(gmailApi.revokeAgentReadGrant).toHaveBeenCalledWith('g1', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    await waitFor(() => expect(screen.queryByText('Thesis')).not.toBeInTheDocument())
  })

  it('lists the members allowed to read with scope and use, and stops one only after confirmation (ADR 0035 §4)', async () => {
    const delegation = { delegation_id: 'dl1', project_id: 'p1', project_name: 'Thesis', grantee_name: 'Lin Peer', query_scope: 'label:applications', read_count: 3, last_used_at: now, created_at: now }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true, read_delegations: [delegation] }] })
    vi.mocked(gmailApi.revokeDelegation).mockResolvedValue({ delegation_id: 'dl1', status: 'revoked' })
    render(view())
    const list = await screen.findByRole('list', { name: 'Members who may read this mailbox' })
    expect(within(list).getByText('Lin Peer')).toBeInTheDocument()
    expect(within(list).getByText(/Thesis · only “label:applications” · 3 reads, last/)).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Stop Lin Peer reading this mailbox' }))
    expect(gmailApi.revokeDelegation).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/including a read in progress/)).toBeInTheDocument()
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true, read_delegations: [] }] })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(gmailApi.revokeDelegation).toHaveBeenCalledWith('dl1', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    await waitFor(() => expect(screen.queryByText('Lin Peer')).not.toBeInTheDocument())
  })

  it('offers no generic resume for a digest paused because its Agent, runtime or model changed (ADR 0035 §3)', async () => {
    const digest = { id: 'd2', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's1', room_id: null, agent_id: 'a1', kind: 'rule' as const,
      local_time: null, time_zone: null, status: 'paused' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: null,
      failure_count: 0, last_error_code: 'gmail_digest_runtime_changed', last_delivery: null, created_at: now }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(view())
    expect(await screen.findByText(/nothing runs on it silently/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })

  it('shows a digest paused for re-confirmation without resume or retime, and links a Room digest to its Room conversation', async () => {
    const digest = { id: 'd1', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's1', room_id: 'r1', agent_id: 'a1', kind: 'daily' as const,
      local_time: '08:00', time_zone: 'Europe/London', status: 'paused' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: now,
      failure_count: 0, last_error_code: 'gmail_digest_reconfirm_required', last_delivery: null, created_at: now }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(view())
    expect(await screen.findByText(/Paused until you confirm it again/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change summary time' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Revoke digest access' })).toBeInTheDocument()
    expect(screen.queryByText('The digest has a delivery or authorization issue.')).not.toBeInTheDocument()
    const room = screen.getByRole('link', { name: 'Open Room conversation' })
    expect(room.getAttribute('href')).toMatch(/\/projects\/p1\/rooms\?room=r1&conversation=s1$/)
    expect(screen.queryByRole('link', { name: 'Open private conversation' })).not.toBeInTheDocument()
  })

  it('names a private digest’s link as the private conversation and a Room digest’s as its Room conversation', async () => {
    const digest = (id: string, roomId: string | null) => ({ id, connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: `s-${id}`, room_id: roomId, agent_id: 'a1',
      kind: 'daily' as const, local_time: '08:00', time_zone: 'Europe/London', status: 'active' as const, covered_until: now, next_run_at: now, retry_at: null,
      last_delivered_at: null, failure_count: 0, last_error_code: null, last_delivery: null, created_at: now })
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest('d1', null), digest('d2', 'r2')])
    render(view())
    const own = await screen.findByRole('link', { name: 'Open private conversation' })
    expect(own.getAttribute('href')).toMatch(/\/projects\/p1\/agents\/a1\/chat\?session=s-d1$/)
    const room = screen.getByRole('link', { name: 'Open Room conversation' })
    expect(room.getAttribute('href')).toMatch(/\/projects\/p1\/rooms\?room=r2&conversation=s-d2$/)
  })

  it('tells identical summaries of one mailbox and Project apart by when each was set up, and pauses only the one clicked (ADR 0039 §3)', async () => {
    const digest = (id: string, created: string) => ({ id, connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: `s-${id}`, room_id: null, agent_id: 'a1',
      kind: 'daily' as const, local_time: '08:00', time_zone: 'Europe/London', status: 'active' as const, covered_until: now, next_run_at: now, retry_at: null,
      last_delivered_at: null, failure_count: 0, last_error_code: null, last_delivery: null, created_at: created })
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest('d1', '2026-11-01T09:00:00.000Z'), digest('d2', '2026-11-10T09:00:00.000Z'), { ...digest('d3', now), status: 'ended' as const }])
    vi.mocked(gmailApi.setDigestStatus).mockResolvedValue({ digest_id: 'd2', space_id: 'space-a', status: 'paused' })
    render(view())
    // The two in force each say when they were set up; the ended one is no sibling and does not.
    expect(await screen.findAllByText(/^Set up /)).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Pause' })[1]!)
    await waitFor(() => expect(gmailApi.setDigestStatus).toHaveBeenCalledTimes(1))
    expect(vi.mocked(gmailApi.setDigestStatus).mock.calls[0]![0]).toBe('d2')
    expect(vi.mocked(gmailApi.setDigestStatus).mock.calls[0]![1]).toBe('paused')
  })

  it('shows an application-update automation with its Agent, model and message counts, and why it waits for a new card', async () => {
    const digest = { id: 'd3', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's3', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const, 'deadline' as const], runtime: { agent_name: 'Claude', model_label: 'synthetic-model (Default)' }, mail_items: { pending: 2, review: 1, failed: 0 },
      review_items: [{ message_id: 'abc123', received_at: now, reason: 'no_matching_application' as const, gmail_url: 'https://mail.google.com/mail/u/0/#all/abc123' }],
      local_time: null, time_zone: null, status: 'active' as const, covered_until: now, next_run_at: null, retry_at: now, last_delivered_at: null,
      failure_count: 1, last_error_code: 'gmail_digest_runtime_changed', last_delivery: null, created_at: now }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest, { ...digest, id: 'other', project_id: 'p2', runtime: { agent_name: 'Other project', model_label: 'Other model' } }])
    render(projectView())
    expect(await screen.findByText('Automatic application updates')).toBeInTheDocument()
    expect(screen.queryByText(/Other project/)).not.toBeInTheDocument()
    expect(screen.getByText('No mail processed yet.')).toBeInTheDocument()
    expect(screen.getByText('Claude on synthetic-model (Default)')).toBeInTheDocument()
    expect(screen.getByText('2 waiting · 1 kept for your review · 0 not processed')).toBeInTheDocument()
    expect(screen.getByText('No matching application')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in Gmail' })).toHaveAttribute('href', digest.review_items[0]?.gmail_url)
    expect(screen.getByText(/uses another Agent runtime or model than the one you confirmed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change summary time' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open private conversation' }).getAttribute('href')).toMatch(/\/projects\/p1\/agents\/a1\/chat\?session=s3$/)
    vi.mocked(gmailApi.setDigestStatus).mockResolvedValue({ digest_id: 'd3', space_id: 'space-a', status: 'paused' })
    vi.mocked(gmailApi.digests).mockResolvedValue([{ ...digest, status: 'paused' }])
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(await screen.findByText('Paused')).toBeInTheDocument()
    expect(gmailApi.setDigestStatus).toHaveBeenCalledWith('d3', 'paused', expect.any(String), expect.objectContaining({ spaceId: 'space-a' }))
  })

  it('says why an automation stopped a round on a reported fallback, waits for a withdrawn model, or waits for a new card after its launch changed', async () => {
    const digest = (id: string, code: string) => ({ id, connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: `s-${id}`, room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'opus (Default)' }, mail_items: { pending: 1, review: 0, failed: 0 },
      local_time: null, time_zone: null, status: 'active' as const, covered_until: now, next_run_at: null, retry_at: now, last_delivered_at: null,
      failure_count: 1, last_error_code: code, last_delivery: null, created_at: now })
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest('d5', 'gmail_digest_model_fallback'), digest('d6', 'gmail_digest_model_unavailable'),
      digest('d7', 'gmail_digest_launch_reconfirm_required')])
    render(projectView())
    expect(await screen.findByText(/reported that it answered with another model.*posted nothing.*could not be taken back/)).toBeInTheDocument()
    expect(screen.getByText(/no longer offers the model you confirmed/)).toBeInTheDocument()
    expect(screen.getByText(/confirmed it under an earlier rule \(isolated to its ModelProvider, or reading mail only once its runtime proved which model answered\).*new card/)).toBeInTheDocument()
    expect(screen.queryByText(/Claude Code/)).toBeNull()
    expect(screen.queryByText('The digest has a delivery or authorization issue.')).not.toBeInTheDocument()
  })

  it('offers no generic Resume for a paused application-update automation: it resumes only by a new card in its conversation', async () => {
    const digest = { id: 'd4', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's4', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'synthetic-model (Default)' }, mail_items: { pending: 0, review: 0, failed: 0 },
      local_time: null, time_zone: null, status: 'paused' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: null,
      failure_count: 0, last_error_code: null, last_delivery: null, created_at: now }
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [{ ...connection('c1'), agent_read_enabled: true }] })
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(projectView())
    expect(await screen.findByText(/ask the Agent in its conversation to set it up again/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(gmailApi.setDigestStatus).not.toHaveBeenCalled()
  })

  // ADR 0034 §8: another member's shared automation, content-free, with the caller's own pause/resume authority.
  const sharedAutomation = (over: Partial<GmailProjectApplicationAutomation> = {}): GmailProjectApplicationAutomation => ({
    digest_id: 'd9', owner_user_id: 'user-b', owner_name: 'Alex', mine: false, status: 'paused', effects: ['interview'], agent_name: 'Claude',
    model_label: 'opus (Default)', covered_until: now, last_delivered_at: now, last_run: { status: 'failed', finished_at: now, error_code: 'gmail_digest_run_failed' },
    last_error_code: null, retry_at: null, failure_count: 0, can_pause: false, can_resume: true, monitoring: { mode: 'paused', check_interval_seconds: 300, action: 'none' },
    ownership: 'personal', waiting_on: null, can_stop: false, can_change_schedule: false, can_check_now: false,
    authority: { ownership: 'personal', manage: { capability: 'manage', allowed: false, reason: 'personal_owner_only', next_step: 'ask_resource_owner' },
      execute: { capability: 'execute', allowed: true, reason: null, next_step: 'none' }, notify: { capability: 'notify', allowed: true, reason: null, next_step: 'none' } }, ...over })

  // ADR 0040: a Project-owned rule names its waiting dependency, and an editor checks it now or stops it (confirmed) from here.
  it('shows an editor a Project rule waiting for its mailbox, checks another now without moving its schedule, and stops one only after confirming', async () => {
    const projectRule = (over: Partial<GmailProjectApplicationAutomation>) => sharedAutomation({ ownership: 'project', status: 'active', can_pause: true, can_resume: false, can_stop: true,
      can_change_schedule: true, can_check_now: true, ...over })
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [
      projectRule({ digest_id: 'waiting', waiting_on: 'gmail_connection_unavailable' }),
      projectRule({ digest_id: 'live', owner_name: 'Sam' }),
    ] })
    vi.mocked(gmailApi.checkProjectApplicationUpdateNow).mockResolvedValue({ digest_id: 'live', project_id: 'p1', state: 'requested', push_configured: false, explanation: '' })
    vi.mocked(gmailApi.setProjectApplicationUpdateStatus).mockResolvedValue({ digest_id: 'live', project_id: 'p1', status: 'ended' })
    render(projectView())
    expect(await screen.findByText(/Waiting: the mailbox owner's Gmail is disconnected/)).toBeInTheDocument()
    // It reads nothing while it waits: its badge says so, not "Active".
    expect(screen.getByText('Waiting', { exact: true })).toBeInTheDocument()
    expect(screen.getAllByText('Active', { exact: true })).toHaveLength(1)
    expect(screen.getAllByText(/The Project's rule, running on the mailbox owner's offer/)).toHaveLength(2)
    // A waiting rule offers no check (nothing would be read); the live one does.
    expect(screen.getAllByRole('button', { name: 'Check now' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(gmailApi.checkProjectApplicationUpdateNow).toHaveBeenCalledWith('p1', 'live', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    expect(await screen.findByText(/its scheduled checks stay where they are\. Gmail push is not configured/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Stop' })[1]!)
    expect(gmailApi.setProjectApplicationUpdateStatus).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Results it already recorded stay in the Project/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(gmailApi.setProjectApplicationUpdateStatus).toHaveBeenCalledWith('p1', 'live', 'stopped', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
  })

  // ADR 0040 §2, §6: every editor — the mailbox owner too — sets up rules on an offer they choose and changes them here.
  it('lets an editor set up a Project rule on an explicitly chosen offer, lists the rule on their own mailbox with the Project’s, and changes its facts', async () => {
    const offer = (id: string, owner: string): ProjectResourceGrant => ({ grant_id: id, project_id: 'p1', owner_user_id: `u-${id}`, owner_name: owner, mine: false,
      resource_kind: 'gmail_mailbox', resource_id: `c-${id}`, resource_label: `Gmail mailbox · ${id}aaaa`, purposes: ['application_update'], member_scope: 'future', member_user_ids: null,
      task_ids: null, hidden_task_count: 0, read_scope: { mail: 'inbox' }, outputs: ['interview', 'deadline'], max_tasks: null, max_runs_per_day: null, expires_at: null,
      status: 'active', end_reason: null, revision: 1, created_at: now, updated_at: now, can_use: true, unavailable_reason: null, tasks_in_use: 0, runs_last_day: 0,
      execution_label: 'Claude · opus', execution_agent_id: 'agent-1' })
    vi.mocked(projectResourcesApi.list).mockResolvedValue(grantList([offer('g1', 'Alex'), offer('g2', 'Sam')], true))
    // A Project rule on the caller's own mailbox is not shown as their personal rule.
    vi.mocked(gmailApi.digests).mockResolvedValue([{ id: 'own-rule', connection_id: 'c', project_id: 'p1', project_name: 'P', session_id: 's', agent_id: 'a', kind: 'application',
      ownership: 'project', status: 'active', created_at: now } as never])
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [sharedAutomation({ digest_id: 'own-rule', mine: true, ownership: 'project', status: 'active',
      can_pause: true, can_resume: false, can_stop: true, can_change_schedule: true, can_check_now: true, include_sent: false })] })
    vi.mocked(gmailApi.createProjectApplicationUpdate).mockResolvedValue({ state: 'requested', project_id: 'p1', digest_id: null, request_id: 'r1', exceeded: ['read_scope'], explanation: '' })
    vi.mocked(gmailApi.changeProjectApplicationUpdate).mockResolvedValue({ state: 'changed', project_id: 'p1', digest_id: 'own-rule', request_id: null, exceeded: [], explanation: '' })
    render(projectView())
    // Listed once, with the Project's rules and their controls — no personal Pause for it.
    expect(await screen.findByRole('button', { name: 'Change' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Pause' })).toHaveLength(1)
    // Two offers: none is picked for the editor.
    fireEvent.click(screen.getByRole('button', { name: 'New Project rule' }))
    const form = screen.getByRole('form', { name: 'New Project rule' })
    expect(within(form).getByRole('button', { name: 'Set up' })).toBeDisabled()
    expect(within(form).queryByText('Facts it records')).not.toBeInTheDocument()
    fireEvent.click(within(form).getByRole('button', { name: 'Mailbox offered to this Project' }))
    fireEvent.click(await screen.findByRole('option', { name: /^Gmail mailbox · g2aaaa · Sam's mailbox · Claude · opus/ }))
    // It starts from what the offer allows; sent mail is outside this inbox-only offer and says the owner is asked first.
    expect(within(form).getByRole('checkbox', { name: 'interview invitations' })).toBeChecked()
    expect(within(form).getByRole('checkbox', { name: 'offers' })).not.toBeChecked()
    fireEvent.click(within(form).getByRole('checkbox', { name: /Also cover sent mail \(outside this offer/ }))
    fireEvent.click(within(form).getByRole('button', { name: 'Set up' }))
    await waitFor(() => expect(gmailApi.createProjectApplicationUpdate).toHaveBeenCalledWith({ project_id: 'p1', grant_id: 'g2', effects: ['interview', 'deadline'], include_sent: true,
      fallback_check: { mode: 'frequent' } }, expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    expect(await screen.findByText(/Outside the owner's offer: a request went to them/)).toBeInTheDocument()
    // Change the rule's facts in place.
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    const edit = screen.getByRole('form', { name: 'Facts it records' })
    fireEvent.click(within(edit).getByRole('checkbox', { name: 'offers' }))
    fireEvent.click(within(edit).getByRole('button', { name: 'Save facts' }))
    await waitFor(() => expect(gmailApi.changeProjectApplicationUpdate).toHaveBeenCalledWith({ project_id: 'p1', digest_id: 'own-rule', effects: ['interview', 'offer'], include_sent: false },
      expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    expect(await within(edit).findByText('Changed.')).toBeInTheDocument()
    // The schedule is its own save: saving the facts never touched it.
    expect(gmailApi.setProjectApplicationUpdateSchedule).not.toHaveBeenCalled()
    expect(gmailApi.setDigestStatus).not.toHaveBeenCalled()
  })

  it('saves a rule’s facts and its schedule independently, and keeps showing the running facts while a change waits for the owner', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [
      sharedAutomation({ digest_id: 'r1', ownership: 'project', status: 'active', can_pause: true, can_stop: true, can_change_schedule: true, can_check_now: true,
        include_sent: false, effects: ['interview'], mailbox_tag: 'a1b2c3' }),
      sharedAutomation({ digest_id: 'r2', ownership: 'project', status: 'active', can_change_schedule: false, effects: ['interview'], mailbox_tag: 'd4e5f6' }),
    ] })
    vi.mocked(gmailApi.changeProjectApplicationUpdate).mockResolvedValue({ state: 'requested', project_id: 'p1', digest_id: 'r1', request_id: 'q1', exceeded: ['output'], explanation: '' })
    vi.mocked(gmailApi.setProjectApplicationUpdateSchedule).mockRejectedValue(new Error('refused'))
    render(projectView())
    // One member's two mailboxes on the same Agent are told apart by the server's marker, never an address.
    expect(await screen.findByText("Alex's mailbox · Mailbox a1b2c3")).toBeInTheDocument()
    expect(screen.getByText("Alex's mailbox · Mailbox d4e5f6")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]!)
    const facts = screen.getByRole('form', { name: 'Facts it records' })
    fireEvent.click(within(facts).getByRole('checkbox', { name: 'offers' }))
    fireEvent.click(within(facts).getByRole('button', { name: 'Save facts' }))
    expect(await within(facts).findByText(/Until they approve, the rule keeps recording the facts shown above/)).toBeInTheDocument()
    expect(within(facts).getByRole('checkbox', { name: 'offers' })).not.toBeChecked()
    expect(within(facts).getByRole('checkbox', { name: 'interview invitations' })).toBeChecked()
    expect(gmailApi.setProjectApplicationUpdateSchedule).not.toHaveBeenCalled()
    // A refused schedule save reports on its own form and leaves the facts' result alone.
    const schedule = screen.getByRole('form', { name: 'Looking for missed mail' })
    fireEvent.click(within(schedule).getByRole('button', { name: 'Looking for missed mail' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Once a day' }))
    fireEvent.click(within(schedule).getByRole('button', { name: 'Save schedule' }))
    expect(await within(schedule).findByRole('alert')).toHaveTextContent('Could not save')
    expect(within(facts).getByText(/Until they approve/)).toBeInTheDocument()
    expect(gmailApi.changeProjectApplicationUpdate).toHaveBeenCalledTimes(1)
  })

  it('offers a read-only member no rule set-up even where mailboxes are offered', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(grantList([], false))
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [sharedAutomation({ ownership: 'project', status: 'active', can_resume: false })] })
    render(projectView())
    expect(await screen.findByText(/You can see this rule/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New Project rule' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument()
  })

  it('shows a viewer a Project rule read-only, with why it paused and no controls', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [
      sharedAutomation({ ownership: 'project', status: 'paused', can_resume: false, waiting_on: 'gmail_resource_authorization_ended' }),
    ] })
    render(projectView())
    expect(await screen.findByText(/Paused: the mailbox owner's offer ended/)).toBeInTheDocument()
    expect(screen.getByText('You can see this rule. Ask someone who can edit this Project to change it.')).toBeInTheDocument()
    for (const name of ['Pause', 'Resume', 'Stop', 'Check now']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  it('shows a Project editor another member’s shared automation without its mail, and resumes one paused by hand under its existing permission', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ automations: [sharedAutomation()], ended: [] })
    vi.mocked(gmailApi.setProjectApplicationUpdateStatus).mockResolvedValue({ digest_id: 'd9', project_id: 'p1', status: 'active' })
    render(projectView())
    expect(await screen.findByText('Shared with this Project')).toBeInTheDocument()
    expect(screen.getByText("Alex's mailbox")).toBeInTheDocument()
    expect(screen.getByText('Claude on opus (Default)')).toBeInTheDocument()
    expect(screen.getByText(/^Last round did not complete/)).toBeInTheDocument()
    expect(screen.getByText(/Anyone who can edit this Project can resume it/)).toBeInTheDocument()
    expect(screen.getByText(/Only the mailbox owner sees its mail, ends it/)).toBeInTheDocument()
    expect(screen.queryByText(/Could not load/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open in Gmail' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open private conversation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ automations: [sharedAutomation({ status: 'active', can_pause: true, can_resume: false })], ended: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(gmailApi.setProjectApplicationUpdateStatus).toHaveBeenCalledWith('p1', 'd9', 'active', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeInTheDocument()
    expect(gmailApi.setDigestStatus).not.toHaveBeenCalled()
  })

  it('shows a read-only member the shared status without controls, and keeps a reason-paused automation for its owner’s card', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [
      sharedAutomation({ digest_id: 'active', status: 'active', monitoring: { mode: 'delayed', check_interval_seconds: 180, action: 'owner' }, can_pause: false, can_resume: false, last_error_code: 'gmail_digest_model_unavailable', retry_at: now }),
      sharedAutomation({ digest_id: 'reason', owner_name: null, last_error_code: 'gmail_digest_run_failed', can_resume: false }),
    ] })
    render(projectView())
    expect(await screen.findByText('Shared with this Project')).toBeInTheDocument()
    expect(screen.getByText('The last round did not complete. It retries automatically.')).toBeInTheDocument()
    expect(screen.getByText(/New mail is not reaching it\. The mailbox owner needs to reconnect Gmail/)).toBeInTheDocument()
    expect(screen.queryByText(/Last successful check/)).not.toBeInTheDocument()
    expect(screen.getByText('Only people who can edit this Project can pause or resume it.')).toBeInTheDocument()
    expect(screen.getByText("A member's mailbox")).toBeInTheDocument()
    expect(screen.getByText('Paused until the mailbox owner confirms it again on a new card.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
  })

  it('lets the owner resume their own shared automation paused by hand on the board, still not a private one', async () => {
    const digest = { id: 'd5', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's5', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'opus (Default)' }, mail_items: { pending: 0, review: 0, failed: 0 },
      local_time: null, time_zone: null, status: 'paused' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: null,
      failure_count: 0, last_error_code: null, last_delivery: null, created_at: now }
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ automations: [sharedAutomation({ digest_id: 'd5', owner_user_id: 'user-a', mine: true })], ended: [] })
    vi.mocked(gmailApi.setProjectApplicationUpdateStatus).mockResolvedValue({ digest_id: 'd5', project_id: 'p1', status: 'active' })
    render(projectView())
    expect(await screen.findByText(/Resume continues under your existing Gmail permission/)).toBeInTheDocument()
    // The owner's own automation is not repeated in the shared list.
    expect(screen.queryByText('Shared with this Project')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(gmailApi.setProjectApplicationUpdateStatus).toHaveBeenCalledWith('p1', 'd5', 'active', expect.any(String), expect.objectContaining({ spaceId: 'space-a' })))
  })

  it('shows the owner of a running automation how new mail reaches it, what waits and what starts next', async () => {
    const digest = { id: 'd6', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's6', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'opus (Default)' }, mail_items: { pending: 0, review: 0, failed: 0 },
      monitoring: { connection_id: 'c1', state: 'ok' as const, mode: 'scheduled' as const, push: 'not_configured' as const, last_push_at: null, push_expires_at: null, last_success_at: now, last_attempt_at: now,
        next_check_at: now, check_interval_seconds: 180, quota_paced: false, cooling_down: false, failure_count: 0, recovery_partial: false, last_error_code: null, push_error_code: null, application_updates_need_new_card: 0 },
      local_time: null, time_zone: null, status: 'active' as const, covered_until: now, next_run_at: now, retry_at: null, last_delivered_at: now,
      failure_count: 0, last_error_code: null, last_delivery: null, created_at: now }
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(projectView())
    expect(await screen.findByText('Scheduled checks, not real time')).toBeInTheDocument()
    expect(screen.getByText(/No mail is waiting/)).toBeInTheDocument()
    // It starts by new mail, not by a clock.
    expect(screen.queryByText(/Next scheduled run/)).not.toBeInTheDocument()
    vi.mocked(gmailApi.digests).mockResolvedValue([{ ...digest, mail_items: { pending: 2, review: 0, failed: 0 }, monitoring: { ...digest.monitoring, mode: 'realtime', push: 'confirmed', last_push_at: now } }])
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText('Real time')).toBeInTheDocument()
    expect(screen.getByText(/will be processed shortly/)).toBeInTheDocument()
  })

  // ADR 0034 §1a: a daily catch-up check instead of the frequent checks — what it is, when it runs, and never "real time".
  it('shows the owner an automation that looks for missed mail once a day, with its next and last check and the paused-period path', async () => {
    const digest = { id: 'd7', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's7', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'opus (Default)' }, mail_items: { pending: 0, review: 0, failed: 0 },
      monitoring: { connection_id: 'c1', state: 'ok' as const, mode: 'scheduled' as const, push: 'unconfirmed' as const, last_push_at: null, push_expires_at: null, last_success_at: now, last_attempt_at: now,
        next_check_at: now, check_interval_seconds: null, quota_paced: false, cooling_down: false, failure_count: 0, recovery_partial: false, last_error_code: null, push_error_code: null,
        application_updates_need_new_card: 0, daily_only: true as const },
      catch_up: { local_time: '21:30', time_zone: 'Asia/Shanghai', next_at: now, last_at: now, last_found: 2, running: false, partial: true },
      local_time: '21:30', time_zone: 'Asia/Shanghai', status: 'active' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: now,
      failure_count: 0, last_error_code: null, last_delivery: null, created_at: now }
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(projectView())
    expect(await screen.findByText(/Missed mail: looked for once a day at 21:30 \(Asia\/Shanghai\)/)).toBeInTheDocument()
    expect(screen.getByText(/next daily check .* · last daily check .*2 missed message/)).toBeInTheDocument()
    expect(screen.getByText(/reached its limit \(more than 500 messages or older than 7 days\)/)).toBeInTheDocument()
    expect(screen.getByText(/new mail can wait until the next missed-mail check of the application updates/)).toBeInTheDocument()
    expect(screen.queryByText('Real time')).not.toBeInTheDocument()
    expect(screen.queryByText(/about every 0 min/)).not.toBeInTheDocument()
    vi.mocked(gmailApi.digests).mockResolvedValue([{ ...digest, status: 'paused' as const, monitoring: undefined, catch_up: { ...digest.catch_up, next_at: null, partial: false } }])
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText(/one-time backfill/)).toBeInTheDocument()
    expect(screen.queryByText(/No further missed-mail check/)).not.toBeInTheDocument()
    // A one-time rule after its check: no next check and no silent return to checks every few minutes.
    const once = { kind: 'once' as const, at: now, timezone: 'Asia/Shanghai' }
    vi.mocked(gmailApi.digests).mockResolvedValue([{ ...digest, local_time: null, time_zone: null, catch_up: { schedule: once, next_at: null, last_at: now, last_found: 0, running: false, partial: false } }])
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText(/No further missed-mail check: this rule has none left/)).toBeInTheDocument()
  })

  it('tells Project members a shared automation checks missed mail daily, never an interval it does not have', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ ended: [], automations: [
      sharedAutomation({ digest_id: 'daily', status: 'active', can_resume: false, monitoring: { mode: 'scheduled', check_interval_seconds: null, action: 'none', daily_check: { local_time: '08:00', time_zone: 'Europe/Berlin' } } }),
      sharedAutomation({ digest_id: 'push', status: 'active', can_resume: false, owner_name: 'Sam', monitoring: { mode: 'realtime', check_interval_seconds: null, action: 'none', daily_check: { local_time: '08:00', time_zone: 'Europe/Berlin' } } }),
    ] })
    render(projectView())
    expect(await screen.findByText(/new mail can wait until the daily check at 08:00 \(Europe\/Berlin\)/)).toBeInTheDocument()
    // Others learn neither the mailbox's push nor its other rules: no cause is named and no interval promised.
    expect(screen.getByText(/no interval can be promised/)).toBeInTheDocument()
    expect(screen.queryByText(/push is not working|every hour/)).not.toBeInTheDocument()
    expect(screen.getByText(/New mail reaches it in real time\. Missed mail is looked for once a day at 08:00/)).toBeInTheDocument()
    expect(screen.queryByText(/later than usual/)).not.toBeInTheDocument()
  })

  it('links from the mailbox to its project applications and keeps revocation in Connectors', async () => {
    vi.mocked(gmailApi.connections).mockResolvedValue({ configured: true, connections: [connection('c1')] })
    vi.mocked(gmailApi.digests).mockResolvedValue([{
      id: 'd3', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's3', room_id: null, agent_id: 'a1',
      kind: 'application', status: 'active', local_time: null, time_zone: null, covered_until: now, next_run_at: null, retry_at: null,
      last_delivered_at: null, failure_count: 1, last_error_code: 'gmail_digest_model_unavailable', last_delivery: null, created_at: now,
    }])
    render(view())
    expect(await screen.findByRole('link', { name: 'Open Thesis applications' })).toHaveAttribute('href', '/spaces/space-a/projects/p1/plugins/phd_application/board')
    expect(screen.getByText('No mail processed yet.')).toBeInTheDocument()
    expect(screen.getByText(/no longer offers the model you confirmed/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Revoke digest access' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
  })

  it('explains a server without Gmail configuration and asks for no secret', async () => {
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: false, connections: [] }))
    const { container } = render(accountView())
    expect(await screen.findByText(/Gmail is not set up on this server yet/)).toBeInTheDocument()
    expect(container.querySelector('input')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).not.toBeInTheDocument()
  })

  it('saves one list of permitted Projects across Spaces without starting OAuth', async () => {
    const state = connector({ configured: true, connections: [connection('c1')] }, [
      { id: 'p1', space_id: 'space-a', name: 'Thesis', space_name: 'My Space' },
      { id: 'p2', space_id: 'space-b', name: 'Archive', space_name: 'Lab' },
    ])
    state.mailboxes[0]!.owner_only_project_ids = ['p1']
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(state)
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Project access' }))
    const dialog = within(await screen.findByRole('dialog'))
    const thesis = dialog.getByRole('checkbox', { name: /Thesis/ })
    expect(thesis).not.toBeChecked()
    expect(dialog.getByText(/You already allowed your own reads here/)).toBeInTheDocument()
    fireEvent.click(thesis)
    fireEvent.click(dialog.getByRole('checkbox', { name: /Archive/ }))
    expect(gmailConnectorApi.changeProjects).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByRole('button', { name: 'Save Project access' }))
    await waitFor(() => expect(gmailConnectorApi.changeProjects).toHaveBeenCalledWith(
      'c1', { connected_at: now, share_project_results: true, allow: ['p1', 'p2'], revoke: [] }, expect.any(AbortSignal),
    ))
    expect(gmailConnectorApi.start).not.toHaveBeenCalled()
  })

  it('adds automation to an existing Project share only with explicit permission, leaving other Projects unchanged', async () => {
    const state = connector({ configured: true, connections: [connection('c1')] }, [
      { id: 'p1', space_id: 'space-a', name: 'Thesis', space_name: 'Lab', can_offer_application_updates: true },
      { id: 'p2', space_id: 'space-a', name: 'Archive', space_name: 'Lab', can_offer_application_updates: true },
    ])
    state.push_configured = false
    state.mailboxes[0]!.project_ids = ['p1', 'p2']
    state.mailboxes[0]!.application_update_project_ids = ['p2']
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(state)
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Project access' }))
    const dialog = within(await screen.findByRole('dialog'))
    const save = dialog.getByRole('button', { name: 'Save Project access' })
    const updates = () => dialog.getByRole('checkbox', { name: 'Allow automatic application updates for Thesis' })
    expect(save).toBeDisabled()
    expect(dialog.getByText(/Gmail push is not configured/)).toBeInTheDocument()
    expect(dialog.getByText(/Automatic updates authorized/)).toBeInTheDocument()
    expect(updates()).not.toBeChecked()
    fireEvent.click(updates())
    const project = dialog.getByRole('checkbox', { name: /Thesis.*Lab/ })
    fireEvent.click(project)
    fireEvent.click(project)
    expect(updates()).not.toBeChecked()
    expect(save).toBeDisabled()
    fireEvent.click(updates())
    fireEvent.click(save)
    await waitFor(() => expect(gmailConnectorApi.changeProjects).toHaveBeenCalledWith('c1', {
      connected_at: now, share_project_results: true, allow: ['p1'], revoke: [], allow_application_updates: ['p1'],
    }, expect.any(AbortSignal)))
    expect(gmailConnectorApi.start).not.toHaveBeenCalled()
  })

  it('gives members the original mail only by its own box, and withdraws it alone', async () => {
    const state = connector({ configured: true, connections: [connection('c1')] }, [
      { id: 'p1', space_id: 'space-a', name: 'Thesis', space_name: 'Lab' },
      { id: 'p2', space_id: 'space-a', name: 'Archive', space_name: 'Lab' },
    ])
    Object.assign(state.mailboxes[0]!, { project_ids: ['p2'], member_read_project_ids: ['p2'] })
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(state)
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Project access' }))
    const dialog = within(await screen.findByRole('dialog'))
    const mail = (name: string) => dialog.queryByRole('checkbox', { name: `Let members of ${name} search and read the original mail` })
    expect(mail('Thesis')).toBeNull()
    fireEvent.click(dialog.getByRole('checkbox', { name: /^Thesis/ }))
    expect(mail('Thesis')).not.toBeChecked()
    fireEvent.click(mail('Thesis')!)
    expect(mail('Archive')).toBeChecked()
    fireEvent.click(mail('Archive')!)
    fireEvent.click(dialog.getByRole('button', { name: 'Save Project access' }))
    await waitFor(() => expect(gmailConnectorApi.changeProjects).toHaveBeenCalledWith('c1', {
      connected_at: now, share_project_results: true, allow: ['p1'], revoke: [], allow_member_reads: ['p1'], revoke_member_reads: ['p2'],
    }, expect.any(AbortSignal)))
  })

  it('opens Google only through the person’s own click on the returned consent link', async () => {
    vi.mocked(gmailConnectorApi.start).mockResolvedValue({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' })
    const before = window.location.href
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }))
    const consent = await screen.findByRole('link', { name: 'Continue to Google' })
    expect(consent).toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/v2/auth?state=s')
    expect(window.location.href).toBe(before)
    expect(gmailConnectorApi.start).toHaveBeenCalledWith(null, expect.any(AbortSignal))
  })

  it('reconnects an expired grant by naming the person’s own connection', async () => {
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [connection('c1', 'reauth_required')] }))
    vi.mocked(gmailConnectorApi.start).mockResolvedValue({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=r' })
    render(accountView())
    expect(await screen.findByText('Needs reconnecting')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await screen.findByRole('link', { name: 'Continue to Google' })
    expect(gmailConnectorApi.start).toHaveBeenCalledWith('c1', expect.any(AbortSignal))
  })

  it('disconnects locally, links Google’s page for manual revocation and retries safely', async () => {
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [connection('c1')] }))
    vi.mocked(gmailConnectorApi.disconnect).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ connection_id: 'c1', space_id: 'space-a', status: 'disconnected', generation: 3, remote_revocation: 'not_requested', manual_revocation_url: GMAIL_MANUAL_REVOCATION_URL })
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/does not contact Google/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText(/Could not reach Rainver/)).toBeInTheDocument()
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [connection('c1', 'disconnected')] }))
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }))
    const revoke = await screen.findByRole('link', { name: /Google Account third-party access/ })
    expect(revoke).toHaveAttribute('href', GMAIL_MANUAL_REVOCATION_URL)
    const [first, second] = vi.mocked(gmailConnectorApi.disconnect).mock.calls
    expect(second![0]).toBe(first![0])
    expect(screen.getByRole('button', { name: 'Remove from list' })).toBeEnabled()
  })

  it('shows a known callback result once, removes it from the URL and ignores unknown values', async () => {
    render(accountView('/connectors?gmail=gmail_scope_excess&keep=1'))
    expect(await screen.findByText(/more access than read-only/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('location')).toHaveTextContent('/connectors?keep=1'))
  })

  it('closes the previous account’s management dialog and refuses its mailbox list after switching', async () => {
    const previous = connector({ configured: true, connections: [connection('owner-a')] }, [
      { id: 'project-a', name: 'Shared Project', space_id: 'space-a', space_name: 'Shared Space' },
    ])
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(previous)
    const entry = () => <MemoryRouter initialEntries={['/connectors']}><GmailConnectorSection /></MemoryRouter>
    const { rerender } = render(entry())
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Project access' }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('owner-a@example.test')
    space.userId = 'user-b'
    rerender(entry())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer available to you/)
    expect(screen.queryByText('owner-a@example.test')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Manage Project access' })).not.toBeInTheDocument()
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [] }))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Connect Gmail' })).toBeInTheDocument()
  })

  it('drops the list when the Space changes and ignores the previous Space’s late reply', async () => {
    let resolveOld!: (value: GmailConnectionList) => void
    vi.mocked(gmailApi.connections).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce({ configured: true, connections: [connection('c-b')] })
    const { rerender } = render(view())
    space.activeSpaceId = 'space-b'
    rerender(view())
    expect(await screen.findByText('c-b@example.test')).toBeInTheDocument()
    await act(async () => { resolveOld({ configured: true, connections: [connection('c-a')] }) })
    expect(screen.queryByText('c-a@example.test')).not.toBeInTheDocument()
  })

  it('keeps the refresh after a disconnect when an earlier, slower list read arrives later', async () => {
    const slow = deferred<GmailConnectorState>()
    vi.mocked(gmailConnectorApi.state).mockResolvedValueOnce(connector({ configured: true, connections: [connection('c1')] }))
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(connector({ configured: true, connections: [connection('c1', 'disconnected')] }))
    vi.mocked(gmailConnectorApi.disconnect).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ connection_id: 'c1', space_id: 'space-a', status: 'disconnected', generation: 3, remote_revocation: 'not_requested', manual_revocation_url: GMAIL_MANUAL_REVOCATION_URL })
    render(accountView())
    await disconnect()
    expect(await screen.findByText(/Could not reach Rainver/)).toBeInTheDocument()
    expect(gmailConnectorApi.state).toHaveBeenCalledTimes(2)
    await disconnect()
    expect(await screen.findByText('Disconnected')).toBeInTheDocument()
    expect(vi.mocked(gmailConnectorApi.state).mock.calls[1]![0].aborted).toBe(true)
    await act(async () => { slow.resolve(connector({ configured: true, connections: [connection('c1')] })) })
    expect(screen.getByText('Disconnected')).toBeInTheDocument()
    expect(screen.queryByText('Connected')).not.toBeInTheDocument()
  })

  it.each([
    ['401', () => new ApiRequestError('x', 401, 'unauthorized'), /Your session ended/],
    ['403', () => new ApiRequestError('x', 403, 'forbidden'), /no longer available to you/],
    ['404', () => new ApiRequestError('x', 404, 'gmail_not_found'), /no longer available to you/],
    ['reauth', () => new ApiRequestError('x', 409, 'gmail_reauth_required'), /Google no longer accepts this connection/],
  ] as const)('a %s refusal of disconnect clears the list and consent link, and an older read cannot restore them', async (_name, refusal, message) => {
    const slow = deferred<GmailConnectorState>()
    vi.mocked(gmailConnectorApi.state).mockResolvedValueOnce(connector({ configured: true, connections: [connection('c1'), connection('c2', 'reauth_required')] }))
      .mockReturnValueOnce(slow.promise)
    vi.mocked(gmailConnectorApi.start).mockResolvedValue({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' })
    vi.mocked(gmailConnectorApi.forget).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.mocked(gmailConnectorApi.disconnect).mockRejectedValueOnce(refusal())
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }))
    await screen.findByRole('link', { name: 'Continue to Google' })
    // An ordinary failure leaves a list re-read in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove from list' }))
    await waitFor(() => expect(gmailConnectorApi.state).toHaveBeenCalledTimes(2))
    await disconnect()
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByText('c1@example.test')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Continue to Google' })).not.toBeInTheDocument()
    await act(async () => { slow.resolve(connector({ configured: true, connections: [connection('c1')] })) })
    expect(screen.queryByText('c1@example.test')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Continue to Google' })).not.toBeInTheDocument()
    expect(screen.getByText(message)).toBeInTheDocument()
  })

  it.each(['start', 'forget'] as const)('a refused %s clears the list and consent link too', async kind => {
    vi.mocked(gmailConnectorApi.state).mockResolvedValueOnce(connector({ configured: true, connections: [connection('c2', 'reauth_required')] }))
    vi.mocked(gmailConnectorApi.start).mockResolvedValueOnce({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' })
    if (kind === 'start') vi.mocked(gmailConnectorApi.start).mockRejectedValueOnce(new ApiRequestError('x', 403, 'forbidden'))
    else vi.mocked(gmailConnectorApi.forget).mockRejectedValueOnce(new ApiRequestError('x', 403, 'forbidden'))
    render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }))
    await screen.findByRole('link', { name: 'Continue to Google' })
    if (kind === 'start') fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    else {
      fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove from list' }))
    }
    expect(await screen.findByText(/no longer available to you/)).toBeInTheDocument()
    expect(screen.queryByText('c2@example.test')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Continue to Google' })).not.toBeInTheDocument()
  })

  it.each([
    'https://evil.example/o/oauth2/v2/auth?state=s',
    'https://accounts.google.com.evil.example/o/oauth2/v2/auth?state=s',
    'http://accounts.google.com/o/oauth2/v2/auth?state=s',
    'https://user:pass@accounts.google.com/o/oauth2/v2/auth?state=s',
    'https://accounts.google.com@evil.example/o/oauth2/v2/auth',
    'https://accounts.google.com:8443/o/oauth2/v2/auth?state=s',
    'https://accounts.google.com:443/o/oauth2/v2/auth?state=s',
    'https://accounts.google.com:0443/o/oauth2/v2/auth?state=s',
    'https://accounts.google.com/o/oauth2/v2/auth/../../../evil',
    'https://accounts.google.com/signin?continue=https://evil.example',
    'javascript:alert(1)',
  ])('renders no consent link for %s and says why', async url => {
    vi.mocked(gmailConnectorApi.start).mockResolvedValue({ authorize_url: url })
    const { container } = render(accountView())
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Gmail' }))
    expect(await screen.findByText(/did not return Google’s sign-in page/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Continue to Google' })).not.toBeInTheDocument()
    expect(container.querySelector('a[href*="evil"], a[href^="http:"], a[href^="javascript:"]')).toBeNull()
  })

  // A fault stays in the mailbox's history after it recovers, with what it stopped and how it ended.
  it('shows the owner the connection history kept after reconnecting, and that ended application updates need a new card', async () => {
    const reconnected = { ...connection('c1'), application_updates_need_new_card: 2, faults: [
      { fault_class: 'authorization_revoked' as const, code: 'gmail_invalid_grant', source: 'token_refresh' as const, first_at: now, last_at: now, occurrences: 1,
        impact: { credential_removed: true, active_monitors: 0, application_updates_ended: 2, digests_ended: 0, read_consents_ended: 1 },
        resolved_at: now, resolution: 'reconnected' as const, next_step: 'new_card' as const },
      { fault_class: 'transient' as const, code: 'gmail_google_unavailable', source: 'token_refresh' as const, first_at: now, last_at: now, occurrences: 3,
        impact: { credential_removed: true, active_monitors: 0, application_updates_ended: 0, digests_ended: 0, read_consents_ended: 0 },
        resolved_at: now, resolution: 'automatic' as const, next_step: 'none' as const },
    ] }
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [reconnected] }))
    render(<MemoryRouter initialEntries={['/connectors#gmail']}><GmailConnectionsCard rulesHref="/connectors?gmailSpace=space-a#gmail-application-rules" /></MemoryRouter>)
    expect(await screen.findByText(/Connected again, but 2 automatic application update\(s\) ended/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See which ones' })).toHaveAttribute('href', '/connectors?gmailSpace=space-a#gmail-application-rules')
    expect(screen.getByText('Connection history (2)')).toBeInTheDocument()
    expect(screen.getByText('Google refused the stored authorization')).toBeInTheDocument()
    expect(screen.getByText('Reconnected')).toBeInTheDocument()
    expect(screen.getByText('Recovered by itself')).toBeInTheDocument()
    expect(screen.getByText(/automatic application updates ended \(2\)/)).toBeInTheDocument()
    expect(screen.getByText(/seen 3 times/)).toBeInTheDocument()
    expect(screen.getByText(/what this ended stays ended/)).toBeInTheDocument()
  })

  it('names an operator-only fault without telling the owner to reconnect', async () => {
    const broken = { ...connection('c1'), faults: [{ fault_class: 'configuration_unavailable' as const, code: 'gmail_credential_unreadable', source: 'token_refresh' as const,
      first_at: now, last_at: now, occurrences: 4, impact: { credential_removed: false, active_monitors: 1, application_updates_ended: 0, digests_ended: 0, read_consents_ended: 0 },
      resolved_at: null, resolution: null, next_step: 'operator' as const }] }
    vi.mocked(gmailConnectorApi.state).mockResolvedValue(connector({ configured: true, connections: [broken] }))
    render(accountView())
    expect(await screen.findByText('Server configuration or key unavailable')).toBeInTheDocument()
    expect(screen.getByText('Ongoing')).toBeInTheDocument()
    expect(screen.getByText(/Reconnecting does not help/)).toBeInTheDocument()
    expect(screen.queryByText(/Connected again, but/)).not.toBeInTheDocument()
  })

  it('tells Project members a shared automation ended and what its owner must do, without anything from the mailbox', async () => {
    vi.mocked(gmailApi.projectApplicationUpdates).mockResolvedValue({ automations: [], ended: [
      { digest_id: 'e1', owner_user_id: 'user-b', owner_name: 'Alex', mine: false, status: 'ended', reason: 'gmail_reauth_required', action: 'owner_new_card' },
      { digest_id: 'e2', owner_user_id: 'user-c', owner_name: null, mine: false, status: 'ended', reason: 'gmail_reauth_required', action: 'owner_reconnect' },
    ] })
    const { container } = render(projectView())
    expect(await screen.findByText(/the owner's Gmail is connected again, but that does not restart it/)).toBeInTheDocument()
    expect(screen.getByText(/until they reconnect Gmail and confirm a new card/)).toBeInTheDocument()
    expect(screen.getByText("Alex's mailbox")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument()
    expect(container.textContent).not.toMatch(/@example/)
  })

  it('tells the owner a rule ended by a lost authorization needs a new card even after reconnecting, not a reconnect', async () => {
    const digest = { id: 'd8', connection_id: 'c1', project_id: 'p1', project_name: 'Thesis', session_id: 's8', room_id: null, agent_id: 'a1', kind: 'application' as const,
      effects: ['interview' as const], runtime: { agent_name: 'Claude', model_label: 'synthetic-model (Default)' }, mail_items: { pending: 0, review: 0, failed: 0 }, attention: 'new_card' as const,
      local_time: null, time_zone: null, status: 'ended' as const, covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: null,
      failure_count: 0, last_error_code: 'gmail_reauth_required', last_delivery: null, created_at: now }
    vi.mocked(gmailApi.digests).mockResolvedValue([digest])
    render(projectView())
    expect(await screen.findByText('Needs a new card')).toBeInTheDocument()
    expect(screen.getByText(/Reconnecting Gmail does not restart it/)).toBeInTheDocument()
    expect(screen.queryByText('Needs reconnecting')).not.toBeInTheDocument()
  })
})
