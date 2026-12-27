import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectResourceGrant, ProjectResourceGrantList } from '@rainver/protocol'
import { projectResourcesApi } from '../../../api/projectResources'
import type { Project } from '../../../types/api'
import { ProjectResourcesDialog } from '../ProjectResourcesDialog'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', preferredSpaceId: 'space-1' }) }))
vi.mock('../../../api/projectResources', () => ({ projectResourcesApi: { list: vi.fn(), save: vi.fn(), revoke: vi.fn() } }))

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const project = { id: ID(1), name: 'Launch' } as Project

function grant(patch: Partial<ProjectResourceGrant> = {}): ProjectResourceGrant {
  return {
    grant_id: ID(2), project_id: ID(1), owner_user_id: ID(3), owner_name: 'Ada', mine: true,
    resource_kind: 'source_connection', resource_id: ID(4), resource_label: 'Market news',
    purposes: ['project_topic'], member_scope: 'selected', member_user_ids: [ID(5)], task_ids: [ID(6)], hidden_task_count: 0,
    read_scope: { source_channel_ids: [ID(7)] }, outputs: ['project_items'], max_tasks: 2, max_runs_per_day: 3,
    expires_at: null, status: 'active', end_reason: null, revision: 4, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    can_use: false, unavailable_reason: 'grant_own', tasks_in_use: 1, runs_last_day: 2, execution_label: null, ...patch,
  }
}
function list(patch: Partial<ProjectResourceGrantList> = {}): ProjectResourceGrantList {
  return { grants: [grant()], options: [{ resource_kind: 'source_connection', resource_id: ID(4), label: 'Market news', purposes: ['project_topic'],
    available: true, reason: null, granted_grant_id: ID(2), channels: [{ id: ID(7), label: 'Daily' }, { id: ID(8), label: 'Weekly' }] }],
  events: [], requests: [], can_write: true, writers: [{ user_id: ID(5), name: 'Bo' }],
  tasks: [{ task_id: ID(6), title: 'Prepare launch', status: 'inbox' }, { task_id: 'task-brief', title: 'Write the brief', status: 'inbox' }], ...patch }
}
const open = (canEdit = true) => render(<MemoryRouter><ProjectResourcesDialog project={project} canEdit={canEdit} onClose={vi.fn()} /></MemoryRouter>)

describe('Project shared resources', () => {
  beforeEach(() => { vi.mocked(projectResourcesApi.list).mockReset(); vi.mocked(projectResourcesApi.save).mockReset(); vi.mocked(projectResourcesApi.revoke).mockReset() })

  it('lets the owner change an offer, keeping its Task and output limits, and replays a lost save under the same key', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list())
    vi.mocked(projectResourcesApi.save).mockRejectedValueOnce(new TypeError('Response lost')).mockResolvedValue({} as never)
    open()
    const row = await screen.findByTestId('project-resource-grant')
    expect(within(row).getByText('1 task(s) in use of 2 · 2 run(s) in the last day of 3')).toBeVisible()
    fireEvent.click(within(row).getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Weekly' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Response lost')
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(2))
    const [[first, key1], [second, key2]] = vi.mocked(projectResourcesApi.save).mock.calls
    expect(key2).toBe(key1)
    expect(second).toEqual(first)
    // A change keeps exactly the purposes offered: a topic offer never widens to monitoring or rules by itself.
    expect(first).toMatchObject({ grant_id: ID(2), expected_revision: 4, purposes: ['project_topic'], member_scope: 'selected', member_user_ids: [ID(5)],
      task_ids: [ID(6)], outputs: ['project_items'], read_scope: { source_channel_ids: [ID(7), ID(8)] }, max_tasks: 2, max_runs_per_day: 3, expires_at: null })
  })

  it('limits an offer to the Tasks the owner chooses among those they read, keeping and counting Tasks they cannot see', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list({ grants: [grant({ hidden_task_count: 1 })] }))
    vi.mocked(projectResourcesApi.save).mockResolvedValue({} as never)
    open()
    const row = await screen.findByTestId('project-resource-grant')
    expect(within(row).getByText(/Limited to 2 Project Task\(s\)/)).toBeVisible()
    fireEvent.click(within(row).getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('checkbox', { name: 'Prepare launch' })).toBeChecked()
    expect(screen.getByText('It also names 1 Task(s) you can no longer see; they stay as they are.')).toBeVisible()
    // A Source offer has no output choice.
    expect(screen.queryByText('What its tasks may record')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Prepare launch' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Write the brief' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(1))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[0]![0]).toMatchObject({ task_ids: ['task-brief'] })
  })

  it('offers a Source for Project monitoring and processing rules only when the owner ticks them, limiting only the rules to the actions ticked', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list())
    vi.mocked(projectResourcesApi.save).mockResolvedValue({} as never)
    open()
    fireEvent.click(within(await screen.findByTestId('project-resource-grant')).getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('checkbox', { name: /^Project topics/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^Project monitoring/ })).not.toBeChecked()
    expect(screen.queryByText('What its rules may do')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /^Project monitoring/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^Processing rules/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Marking items' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(1))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[0]![0]).toMatchObject({
      purposes: ['project_topic', 'project_monitoring', 'processing_rule'], outputs: ['mark_items', 'project_items', 'project_recommendations'] })
  })

  it('offers a mailbox for any work with only the application facts the owner ticks', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list({ grants: [], options: [{ resource_kind: 'gmail_mailbox', resource_id: ID(4), label: 'ada@example.org',
      purposes: ['application_update'], available: true, reason: null, granted_grant_id: null, channels: [] }] }))
    vi.mocked(projectResourcesApi.save).mockResolvedValue({} as never)
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Offer a resource' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'interview invitations' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'offers' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(1))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[0]![0]).toMatchObject({ resource_kind: 'gmail_mailbox', task_ids: null, outputs: ['interview', 'offer'] })
  })

  // ADR 0040: the owner names the one Agent that processes the original mail; the first available is preselected.
  it('names the Agent that processes the mailbox’s mail on the offer', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list({ grants: [], options: [{ resource_kind: 'gmail_mailbox', resource_id: ID(4), label: 'ada@example.org',
      purposes: ['application_update'], available: true, reason: null, granted_grant_id: null, channels: [],
      execution_choices: [{ agent_id: ID(7), label: 'Claude · opus' }, { agent_id: ID(8), label: 'Codex · gpt' }] }] }))
    vi.mocked(projectResourcesApi.save).mockResolvedValue({} as never)
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Offer a resource' }))
    fireEvent.click(screen.getByRole('button', { name: 'Agent that processes the mail' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex · gpt' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(1))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[0]![0]).toMatchObject({ resource_kind: 'gmail_mailbox', execution_agent_id: ID(8) })
  })

  // An edit that keeps the Agent names none, so the server does not take the Agent's current model again and stop the
  // rules running on the offer; only a different choice is sent.
  it('sends the processing Agent on a change only when the owner picked another one', async () => {
    const offer = grant({ resource_kind: 'gmail_mailbox', resource_label: 'Gmail (ada@example.org) · a1b2c3', purposes: ['application_update'], member_scope: 'future',
      member_user_ids: null, task_ids: null, read_scope: {}, outputs: null, execution_agent_id: ID(7), execution_label: 'Claude · opus' })
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list({ grants: [offer], options: [{ resource_kind: 'gmail_mailbox', resource_id: ID(4), label: 'ada@example.org',
      purposes: ['application_update'], available: true, reason: null, granted_grant_id: ID(2), channels: [],
      execution_choices: [{ agent_id: ID(7), label: 'Claude · opus' }, { agent_id: ID(8), label: 'Codex · gpt' }] }] }))
    vi.mocked(projectResourcesApi.save).mockResolvedValue({} as never)
    open()
    fireEvent.click(within(await screen.findByTestId('project-resource-grant')).getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(1))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[0]![0]).not.toHaveProperty('execution_agent_id')
    await waitFor(() => expect(projectResourcesApi.list).toHaveBeenCalledTimes(2))
    fireEvent.click(within(await screen.findByTestId('project-resource-grant')).getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'Agent that processes the mail' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex · gpt' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save offer' }))
    await waitFor(() => expect(projectResourcesApi.save).toHaveBeenCalledTimes(2))
    expect(vi.mocked(projectResourcesApi.save).mock.calls[1]![0]).toMatchObject({ grant_id: ID(2), execution_agent_id: ID(8) })
  })

  it('revokes only after confirming and reports how many tasks ended', async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list())
    vi.mocked(projectResourcesApi.revoke).mockResolvedValue({ grant_id: ID(2), status: 'revoked', tasks_ended: 1 })
    open()
    fireEvent.click(within(await screen.findByTestId('project-resource-grant')).getByRole('button', { name: 'Revoke' }))
    expect(projectResourcesApi.revoke).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Revoke this offer?' })).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(projectResourcesApi.revoke).toHaveBeenCalledWith(ID(1), ID(2), expect.any(String)))
    await waitFor(() => expect(projectResourcesApi.list).toHaveBeenCalledTimes(2))
  })

  it("shows another member's offer as usable or why not, never with owner controls, and links a request to its card", async () => {
    vi.mocked(projectResourcesApi.list).mockResolvedValue(list({
      options: [], writers: [],
      grants: [grant({ mine: false, can_use: false, unavailable_reason: 'member' }), grant({ grant_id: ID(9), mine: false, can_use: true, unavailable_reason: null, resource_label: 'Inbox', resource_kind: 'gmail_mailbox', purposes: ['application_update'], read_scope: { mail: 'inbox' } })],
      requests: [{ request_id: ID(8), resource_kind: 'source_connection', owner_user_id: ID(3), owner_name: 'Ada', requested_by_user_id: ID(5), requester_name: 'Bo', to_me: true,
        exceeded: ['read_scope', 'max_tasks'], status: 'pending', created_at: '2026-12-02T00:00:00Z', digest_id: null, goal_id: ID(6) }],
    }))
    open(false)
    const [covered, usable] = await screen.findAllByTestId('project-resource-grant')
    expect(within(covered).getByText('This offer does not cover you; asking goes to its owner.')).toBeVisible()
    expect(within(usable).getByText('You can set up tasks on it here.')).toBeVisible()
    expect(within(usable).getByText(/Inbox mail only/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Offer a resource' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', `/spaces/space-1/proposals/${ID(8)}`)
    expect(projectResourcesApi.list).toHaveBeenCalledWith(ID(1), expect.objectContaining({ includeOptions: false }))
  })

  it('offers a retry when the list cannot load', async () => {
    vi.mocked(projectResourcesApi.list).mockRejectedValueOnce(new Error('down')).mockResolvedValue(list({ grants: [] }))
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Nobody has offered a resource to this Project yet.')).toBeVisible()
  })
})
