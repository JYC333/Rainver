import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { toast } from 'sonner'
import { ApiRequestError } from '../../api/transport'
import { clearTabResidue } from '../../lib/sessionResidue'
import type { WorkflowExecutionSummary } from '../../types/api'
import userEvent from '@testing-library/user-event'

const { automationsApiMock, agentsApiMock, evolutionApiMock, projectsApiMock } = vi.hoisted(() => ({
  automationsApiMock: { list: vi.fn(), create: vi.fn(), update: vi.fn(), fire: vi.fn(), get: vi.fn(), workflowExecutions: vi.fn() },
  agentsApiMock: { list: vi.fn() },
  evolutionApiMock: { assets: vi.fn(), assetVersions: vi.fn() },
  projectsApiMock: { list: vi.fn() },
}))

vi.mock('../../api/monitoringStatus', () => ({ monitoringStatusApi: { mine: vi.fn(async () => ({ ok: true, checked_at: new Date().toISOString(), audience: 'private', items: [], next_cursor: null, counts: {}, withheld: [], truncated: [], unavailable: [], next_step: '' })), control: vi.fn() } }))
vi.mock('../../api/client', () => ({ automationsApi: automationsApiMock, agentsApi: agentsApiMock, evolutionApi: evolutionApiMock, projectsApi: projectsApiMock }))
let activeSpaceId: string | null = 'space-1'
let spaceRole = 'member'
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId, activeSpaceName: 'Test Space', spaces: [{ id: 'space-1', name: 'Mine', type: 'personal', role: spaceRole }, { id: 'other-space', name: 'Lab', type: 'team', role: 'admin' }] }) }))
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { id: 'user-1' } }) }))

import AutomationsPage, { ProjectAutomations } from './AutomationsPage'

afterEach(() => { spaceRole = 'member' })

async function chooseOption(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(screen.getByRole('button', { name: field }))
  await user.click(await screen.findByRole('option', { name: option }))
}

describe('AutomationsPage', () => {
  it('over all Spaces keeps every Space that answers, and creates and changes in the Space chosen', async () => {
    activeSpaceId = null
    const user = userEvent.setup({ delay: null })
    const row = (id: string, space_id: string) => ({ id, space_id, agent_id: 'agent-1', project_id: null, name: `Automation ${id}`, trigger_type: 'manual', status: 'active',
      owner_user_id: 'user-1', current_user_can_manage: true, config_json: { target_type: 'context_ops_review_cycle' } })
    automationsApiMock.list.mockReset().mockImplementation(async (_params: unknown, { spaceId }: { spaceId: string }) => {
      if (spaceId === 'space-1') throw new Error('offline')
      return [row('b', spaceId)]
    })
    automationsApiMock.update.mockReset().mockImplementation(async (_id: string, body: object) => ({ ...row('b', 'other-space'), ...body }))
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([])
    try {
      render(<MemoryRouter><AutomationsPage /></MemoryRouter>)
      expect(await screen.findByText('Automation b')).toBeVisible()
      expect(await screen.findByText('Could not load automations.')).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Pause' }))
      await waitFor(() => expect(automationsApiMock.update).toHaveBeenCalledWith('b', { status: 'paused' }, undefined, { spaceId: 'other-space' }))
      agentsApiMock.list.mockClear()
      await user.click(screen.getByRole('button', { name: /New Agent task or Workflow/ }))
      await user.click(await screen.findByRole('menuitem', { name: /Lab/ }))
      await user.selectOptions(await screen.findByRole('combobox', { name: 'Agent' }), 'agent-1')
      automationsApiMock.create.mockReset().mockResolvedValue(row('c', 'other-space'))
      await user.click(screen.getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(automationsApiMock.create).toHaveBeenCalledWith(expect.anything(), expect.any(String), { spaceId: 'other-space' }))
    } finally { activeSpaceId = 'space-1'; automationsApiMock.list.mockReset() }
  })

  it('creates a pinned workflow automation with structured input', async () => {
    const user = userEvent.setup({ delay: null })
    automationsApiMock.list.mockResolvedValue([])
    const created = {
      id: 'automation-1',
      agent_id: 'agent-1',
      project_id: null,
      name: 'Workflow automation',
      trigger_type: 'manual',
      status: 'active',
      config_json: { target_type: 'workflow', workflow_asset_key: 'workflow.alpha', workflow_resolution: 'pin', workflow_version_id: 'version-1', input_json: {} },
    }
    let finishCreate!: (value: typeof created) => void
    automationsApiMock.create.mockReturnValueOnce(new Promise<typeof created>(resolve => {
      finishCreate = resolve
    }))
    automationsApiMock.workflowExecutions.mockResolvedValue([])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([{
      id: 'asset-1', asset_key: 'workflow.alpha', display_name: 'Workflow Alpha', asset_type: 'workflow_template',
    }])
    evolutionApiMock.assetVersions.mockResolvedValue([{ id: 'version-1', version: 1, status: 'approved' }])
    render(<MemoryRouter><AutomationsPage /></MemoryRouter>)

    await user.click(await screen.findByRole('button', { name: /New Agent task or Workflow/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'agent-1')
    await chooseOption(user, 'Target', 'Workflow')
    await chooseOption(user, 'Trigger', 'Manual only')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workflow template' }), 'workflow.alpha')
    await waitFor(() => expect(evolutionApiMock.assetVersions).toHaveBeenCalledWith('asset-1', { spaceId: 'space-1' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Version' }), 'version-1')
    const triggers = ['Target', 'Trigger', 'Resolution'].map(name => screen.getByRole('button', { name }))
    for (const trigger of triggers) expect(trigger).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Create' }))

    for (const trigger of triggers) {
      expect(trigger).toHaveAttribute('disabled')
      expect(trigger).toBeDisabled()
      trigger.focus()
      expect(trigger).not.toHaveFocus()
    }
    await user.keyboard('{Enter}{ArrowDown}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    await waitFor(() => expect(automationsApiMock.create).toHaveBeenCalledWith(expect.objectContaining({
      agent_id: 'agent-1',
      trigger_type: 'manual',
      config_json: expect.objectContaining({
        target_type: 'workflow',
        workflow_asset_key: 'workflow.alpha',
        workflow_resolution: 'pin',
        workflow_version_id: 'version-1',
        input_json: {},
      }),
    }), expect.any(String), { spaceId: 'space-1' }))
    await act(async () => finishCreate(created))
    expect(automationsApiMock.list).toHaveBeenCalledTimes(1)
  })

  it('pins a workflow again when its trigger returns to a schedule after following', async () => {
    const user = userEvent.setup({ delay: null })
    automationsApiMock.list.mockResolvedValue([])
    automationsApiMock.create.mockResolvedValue({
      id: 'automation-2', agent_id: 'agent-1', project_id: null, name: 'Workflow automation', trigger_type: 'schedule', status: 'active',
      config_json: { target_type: 'workflow', workflow_asset_key: 'workflow.alpha', workflow_resolution: 'pin', workflow_version_id: 'version-1', input_json: {} },
    })
    automationsApiMock.workflowExecutions.mockResolvedValue([])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([{
      id: 'asset-1', asset_key: 'workflow.alpha', display_name: 'Workflow Alpha', asset_type: 'workflow_template',
    }])
    evolutionApiMock.assetVersions.mockResolvedValue([{ id: 'version-1', version: 1, status: 'approved' }])
    render(<MemoryRouter><AutomationsPage /></MemoryRouter>)

    await user.click(await screen.findByRole('button', { name: /New Agent task or Workflow/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'agent-1')
    await chooseOption(user, 'Target', 'Workflow')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workflow template' }), 'workflow.alpha')
    await waitFor(() => expect(evolutionApiMock.assetVersions).toHaveBeenCalledWith('asset-1', { spaceId: 'space-1' }))
    await chooseOption(user, 'Trigger', 'Manual only')
    await chooseOption(user, 'Resolution', 'Follow approved version')
    await chooseOption(user, 'Trigger', 'Schedule (cron)')

    expect(screen.getByRole('button', { name: 'Resolution' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Resolution' })).toHaveTextContent('Pin version')
    await user.selectOptions(screen.getByDisplayValue('Select version…'), 'version-1')
    await user.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(automationsApiMock.create).toHaveBeenCalledWith(expect.objectContaining({
      trigger_type: 'schedule',
      config_json: expect.objectContaining({ workflow_resolution: 'pin', workflow_version_id: 'version-1' }),
    }), expect.any(String), { spaceId: 'space-1' }))
  })

  it.each([
    { status: 'running', pendingCount: 1 },
    { status: 'failed', pendingCount: 0 },
    { status: 'cancelled', pendingCount: 1 },
  ])('shows pending nodes and a Space-scoped source-work link for a $status execution', async ({ status, pendingCount }) => {
    automationsApiMock.list.mockResolvedValue([{
      id: 'automation-1',
      space_id: 'space-1',
      owner_user_id: 'user-1',
      agent_id: 'agent-1',
      project_folder_id: null,
      project_id: null,
      name: 'Workflow automation',
      description: null,
      trigger_type: 'manual',
      status: 'active',
      preflight_snapshot_json: null,
      config_json: { target_type: 'workflow', workflow_asset_key: 'workflow.alpha' },
      next_run_at: null,
      last_fired_at: null,
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-01T00:00:00.000Z',
    }])
    automationsApiMock.workflowExecutions.mockResolvedValue([{
      workflow_execution_id: 'exec-1',
      automation_id: 'automation-1',
      workflow_version_id: 'version-1',
      status,
      trigger_type: 'manual',
      root_run_id: 'run-99',
      input_json: {},
      resolution_trace_json: ['explicit_override:version-1'],
      created_at: '2026-09-01T00:00:00.000Z',
      started_at: '2026-09-01T00:00:00.000Z',
      ended_at: status === 'running' ? null : '2026-09-01T00:01:00.000Z',
      node_count: 2,
      pending_node_count: pendingCount,
    } satisfies WorkflowExecutionSummary])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([])

    render(
      <MemoryRouter>
        <AutomationsPage />
      </MemoryRouter>,
    )

    const link = await screen.findByRole('link', { name: 'View source work' })
    expect(link).toHaveAttribute('href', '/spaces/space-1/runs/run-99')
    expect(screen.getByText(`${pendingCount} of 2 nodes pending`)).toBeVisible()
    expect(screen.getByText(status)).toBeVisible()
  })

  it('runs an automation on its own configured prompt, not one this person supplied', async () => {
    // ADR 0003 §5: the server reads the configured prompt itself, and a
    // fire that carries a prompt is stamped as the firing person asking.
    // Echoing the owner's configured text back would make every "Run now"
    // read as this person's request and take the persona write with it.
    const user = userEvent.setup({ delay: null })
    const automation = {
      id: 'automation-1',
      space_id: 'space-1',
      owner_user_id: 'user-2',
      agent_id: 'agent-1',
      project_folder_id: null,
      project_id: 'project',
      name: 'Standing digest',
      description: null,
      trigger_type: 'manual',
      status: 'active',
      preflight_snapshot_json: null,
      config_json: { target_type: 'agent_run', prompt: 'Summarize what arrived' },
      next_run_at: null,
      last_fired_at: null,
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-01T00:00:00.000Z',
    }
    automationsApiMock.list.mockResolvedValue([automation])
    automationsApiMock.get.mockResolvedValue(automation)
    automationsApiMock.fire.mockResolvedValue({ run_id: 'run-1', automation_run_id: 'fire-1' })
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [{ id: 'project', status: 'active', current_user_can_write: true }] })
    evolutionApiMock.assets.mockResolvedValue([])

    render(
      <MemoryRouter>
        <AutomationsPage />
      </MemoryRouter>,
    )

    await user.click(await screen.findByRole('button', { name: /Run now/ }))
    await waitFor(() => expect(automationsApiMock.fire).toHaveBeenCalledWith(
      'automation-1', undefined, undefined, { spaceId: 'space-1', signal: expect.any(AbortSignal) },
    ))
  })

  it("shows another member's automation as stop-only, without its content", async () => {
    spaceRole = 'admin'
    automationsApiMock.list.mockResolvedValue([{
      id: 'automation-ops', space_id: 'space-1', access: 'ops', owner_user_id: 'user-2', agent_id: 'agent-1',
      project_folder_id: null, project_id: null, name: null, description: null, trigger_type: 'manual',
      status: 'active', preflight_snapshot_json: null, config_json: { target_type: 'agent_run' },
      next_run_at: null, last_fired_at: null, created_at: '2026-10-14T00:00:00.000Z', updated_at: '2026-10-14T00:00:00.000Z',
    }])
    automationsApiMock.workflowExecutions.mockResolvedValue([])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([])
    render(<MemoryRouter><AutomationsPage /></MemoryRouter>)

    expect(await screen.findByText("Another member's automation")).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Run now/ })).toBeNull()
    expect(screen.queryByText('Project binding')).toBeNull()
    expect(screen.getByRole('button', { name: /Pause/ })).toBeTruthy()
  })

  it('names a system-managed digest for what it is and offers no Project binding the server would refuse', async () => {
    const automation = {
      id: 'automation-digest',
      space_id: 'space-1',
      owner_user_id: 'user-1',
      agent_id: 'agent-digest',
      project_folder_id: null,
      project_id: null,
      name: 'Daily digest',
      description: null,
      trigger_type: 'schedule',
      status: 'active',
      access: 'full',
      preflight_snapshot_json: null,
      config_json: { target_type: 'information_digest' },
      next_run_at: null,
      last_fired_at: null,
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-01T00:00:00.000Z',
    }
    automationsApiMock.list.mockResolvedValue([automation])
    automationsApiMock.get.mockResolvedValue(automation)
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-digest', name: 'Digest builder' }])
    projectsApiMock.list.mockResolvedValue({ items: [{ id: 'project-1', name: 'Project One' }] })
    evolutionApiMock.assets.mockResolvedValue([])

    render(
      <MemoryRouter>
        <AutomationsPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText(/Daily digest for its owner/)).toBeInTheDocument()
    expect(screen.getAllByText(/daily digest/).length).toBeGreaterThan(0)
    expect(screen.queryByText('agent run')).not.toBeInTheDocument()
    expect(screen.queryByText('Project binding')).not.toBeInTheDocument()
  })
})

describe('automation card actions', () => {
  const row = {
    id: 'card', space_id: 'space-1', owner_user_id: 'user-1', access: 'full',
    name: 'Synthetic automation', agent_id: 'agent-1', project_id: null,
    trigger_type: 'manual', status: 'active', config_json: { target_type: 'agent_run' },
  }
  function openCard(overrides: Record<string, unknown> = {}, projectWriter = true, projectStatus = 'active') {
    automationsApiMock.list.mockResolvedValue([{ ...row, ...overrides }])
    automationsApiMock.workflowExecutions.mockResolvedValue([])
    agentsApiMock.list.mockResolvedValue([])
    projectsApiMock.list.mockResolvedValue({
      items: [{ id: 'project', name: 'Synthetic project', status: projectStatus, current_user_can_write: projectWriter }],
    })
    evolutionApiMock.assets.mockResolvedValue([])
    render(<MemoryRouter><AutomationsPage /></MemoryRouter>)
    return userEvent.setup({ delay: null })
  }

  it('keeps a successful pause after the Run now detail returns active', async () => {
    let finish!: (value: typeof row) => void
    automationsApiMock.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    automationsApiMock.fire.mockResolvedValueOnce({ skipped: false })
    automationsApiMock.update.mockResolvedValueOnce({ ...row, status: 'paused' })
    spaceRole = 'admin'
    const user = openCard()
    await user.click(await screen.findByRole('button', { name: 'Run now' }))
    expect(automationsApiMock.get).toHaveBeenCalledWith(row.id, { spaceId: row.space_id })
    await user.click(screen.getByRole('button', { name: 'Pause' }))
    await screen.findByText('paused')
    await act(async () => finish(row))
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
  })

  it.each(['active', 'paused'])('serializes binding and status changes on a %s card', async status => {
    const next = status === 'active' ? 'paused' : 'active'
    let finishSave!: (value: object) => void
    let finishStatus!: (value: object) => void
    automationsApiMock.update
      .mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { finishStatus = resolve }))
    spaceRole = 'admin'
    const user = openCard({ status })
    const binding = await screen.findByRole('combobox', { name: 'Project binding' })
    await user.selectOptions(binding, 'project')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const toggle = screen.getByRole('button', { name: status === 'active' ? 'Pause' : 'Resume' })
    expect(toggle).toBeDisabled()
    const bound = { ...row, status, project_id: 'project' }
    await act(async () => finishSave(bound))
    await user.selectOptions(binding, '')
    await user.click(toggle)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await act(async () => finishStatus({ ...bound, status: next }))
    expect(screen.getByText(next)).toBeVisible()
    expect(screen.getByText('Synthetic project', { selector: 'span' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it.each([
    // A Project Agent task or Workflow is managed by every Project writer; other targets stay their owner's.
    ['member', 'agent_run', false, true],
    ['member', 'workflow', false, true],
    ['member', 'workflow', true, true],
    ['member', 'information_digest', false, false],
    ['member', 'information_digest', true, true],
    ['admin', 'workflow', false, true],
    ['owner', 'workflow', false, true],
  ] as const)('matches %s Run now policy for a writable Project %s (own=%s)', async (role, target, own, allowed) => {
    spaceRole = role
    openCard({ owner_user_id: own ? 'user-1' : 'other', project_id: 'project', config_json: { target_type: target } })
    await screen.findByText(row.name)
    expect(!!screen.queryByRole('button', { name: 'Run now' })).toBe(allowed)
    expect(!!screen.queryByRole('button', { name: 'Pause' })).toBe(allowed)
  })

  it('shows a shared Project automation as read-only to a person who does not manage it, and who it runs as', async () => {
    openCard({
      owner_user_id: 'other', created_by_user_id: 'other', project_id: 'project', trigger_type: 'schedule',
      manager_user_ids: ['other'], current_user_can_manage: false,
      config_json: { target_type: 'agent_run', prompt: 'Shared', schedule: { kind: 'calendar', times: ['09:00'], timezone: 'UTC' } },
    })
    await screen.findByText(row.name)
    const collaboration = screen.getByTestId('automation-collaboration')
    expect(collaboration).toHaveTextContent('Managed by 1 chosen Project members')
    expect(collaboration).toHaveTextContent('Created by another member')
    expect(collaboration).toHaveTextContent("Scheduled runs use another member's access.")
    expect(collaboration).toHaveTextContent('You can view this Project automation.')
    for (const name of ['Run now', 'Pause', 'Resume', 'Archive']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
  })

  it('lets a Project writer manage a shared automation another member created', async () => {
    openCard({
      owner_user_id: 'other', created_by_user_id: 'other', project_id: 'project', current_user_can_manage: true,
      config_json: { target_type: 'agent_run', prompt: 'Shared' },
    })
    await screen.findByText(row.name)
    expect(screen.getByTestId('automation-collaboration')).toHaveTextContent('Every Project writer can manage it')
    for (const name of ['Run now', 'Pause', 'Archive']) {
      expect(screen.getByRole('button', { name })).toBeEnabled()
    }
  })

  it.each([
    ['member', 'autonomous_tick', true], ['reviewer', 'information_digest', true],
    ['guest', 'information_digest', false], ['member', 'agent_run', false],
    ['member', 'knowledge_retrieval_maintenance', false],
  ] as const)('matches %s owner controls on a personal %s', async (role, target, allowed) => {
    spaceRole = role
    openCard({ config_json: { target_type: target } })
    await screen.findByText(row.name)
    for (const name of ['Run now', 'Pause', 'Archive']) {
      expect(!!screen.queryByRole('button', { name })).toBe(allowed)
    }
    if (target === 'agent_run') expect(screen.getByRole('combobox', { name: 'Project binding' })).toBeEnabled()
  })

  it.each(['active', 'paused'])('hides owner writes for a %s automation after loss of Project write access', async status => {
    openCard({ status, project_id: 'project' }, false)
    await screen.findByText(row.name)
    for (const name of ['Run now', 'Pause', 'Resume', 'Archive', 'Save']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it.each(['writable', 'read-only', 'absent'])('resolves a %s bound Project outside the first active page', async access => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: String(index), name: 'Other', status: 'active', current_user_can_write: false }))
    projectsApiMock.list.mockResolvedValueOnce({ items: firstPage }).mockResolvedValueOnce({
      items: access === 'absent' ? [] : [{ id: 'bound', name: 'Bound Project', status: 'active', current_user_can_write: access === 'writable' }],
    })
    openCard({ project_id: 'bound' })
    await screen.findByText(row.name)
    expect(projectsApiMock.list).toHaveBeenCalledWith({ limit: 100, offset: 100 }, expect.objectContaining({ spaceId: 'space-1' }))
    for (const name of ['Run now', 'Pause', 'Archive']) {
      expect(!!screen.queryByRole('button', { name })).toBe(access === 'writable')
    }
    expect(!!screen.queryByRole('combobox', { name: 'Project binding' })).toBe(access === 'writable')
    expect(screen.queryByRole('option', { name: 'Other' })).toBeNull()
  })

  it.each([
    ['admin', 'full'], ['admin', 'ops'], ['owner', 'full'], ['owner', 'ops'],
  ] as const)('hides %s stop controls in the %s view of an archived Project', async (role, access) => {
    spaceRole = role
    openCard({
      access, name: access === 'ops' ? null : row.name, status: 'paused', owner_user_id: 'other', project_id: 'project',
    }, true, 'archived')
    expect(await screen.findByText('Automation changes are unavailable while its Project is archived.')).toBeVisible()
    for (const name of ['Run now', 'Pause', 'Resume', 'Archive']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.queryByRole('combobox', { name: 'Project binding' })).toBeNull()
  })

  it.each(['admin', 'owner'])('keeps stop-only controls for a Space %s in the operations view of another owner’s active Project automation', async role => {
    spaceRole = role
    const opsRow = { ...row, access: 'ops', name: null, owner_user_id: 'other', project_id: 'project' }
    automationsApiMock.update.mockResolvedValueOnce({ ...opsRow, status: 'paused' })
    const user = openCard(opsRow)
    await user.click(await screen.findByRole('button', { name: 'Pause' }))
    expect(automationsApiMock.update).toHaveBeenCalledWith(row.id, { status: 'paused' }, undefined, { spaceId: row.space_id })
    expect(await screen.findByText('paused')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Archive' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: 'Project binding' })).toBeNull()
  })

  it.each(['active', 'paused'])('offers a Space admin only the stop controls on their own %s operations-only row', async status => {
    spaceRole = 'admin'
    openCard({ status, access: 'ops', name: null, project_id: 'project' })
    expect(await screen.findByText('Your automation')).toBeVisible()
    expect(screen.getByText('Automation details are restricted.')).toBeVisible()
    expect(screen.queryByText("Another member's automation")).toBeNull()
    // Without Project read access they no longer manage it: they may stop it, never run, resume or rebind it.
    expect(!!screen.queryByRole('button', { name: 'Pause' })).toBe(status === 'active')
    expect(screen.getByRole('button', { name: 'Archive' })).toBeEnabled()
    for (const name of ['Run now', 'Resume']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.queryByRole('combobox', { name: 'Project binding' })).toBeNull()
  })

  it('withholds stop controls when a bound Project has no metadata and makes no archived claim', async () => {
    spaceRole = 'admin'
    openCard({ owner_user_id: 'other', project_id: 'unknown-project' })
    await screen.findByText(row.name)
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
    expect(screen.queryByText(/while its Project is archived/)).toBeNull()
  })
})

describe('creating an automation', () => {
  async function openForm() {
    automationsApiMock.list.mockResolvedValue([])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([])
    const view = render(<MemoryRouter><AutomationsPage /></MemoryRouter>)
    const user = userEvent.setup({ delay: null })
    await user.click(await screen.findByRole('button', { name: 'New Agent task or Workflow' }))
    await user.selectOptions(screen.getByDisplayValue('Select an agent…'), 'agent-1')
    return { user, ...view }
  }

  it('shows the scheduled grant and packet controls for each selectable target', async () => {
    const { user } = await openForm()
    const grant = /pre-authorizes this automation/
    expect(screen.getByText(grant)).toBeVisible()
    expect(screen.queryByRole('checkbox')).toBeNull()
    await chooseOption(user, 'Target', 'Knowledge maintenance scan')
    expect(screen.queryByText(grant)).toBeNull()
    expect(screen.getByRole('checkbox', { name: /maintenance proposal packet/ })).toBeVisible()
    await chooseOption(user, 'Target', 'Context Review Cycle')
    expect(screen.queryByText(grant)).toBeNull()
    expect(screen.getByRole('checkbox', { name: /review packets/ })).toBeChecked()
    await chooseOption(user, 'Target', 'Workflow')
    expect(screen.getByText(grant)).toBeVisible()
    expect(screen.queryByText(/do not use model credentials/)).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    await chooseOption(user, 'Trigger', 'Manual only')
    expect(screen.queryByText(grant)).toBeNull()
  })

  it('replays the same create after a lost receipt and an in-progress response', async () => {
    const saved = new Map<string, object>()
    automationsApiMock.create.mockReset().mockImplementation(async (body, key) => {
      if (!saved.has(key)) {
        saved.set(key, { ...body, id: 'auto-1', status: 'active' })
        throw new TypeError('Lost response')
      }
      if (automationsApiMock.create.mock.calls.length === 2) {
        throw new ApiRequestError('Still running', 409, 'idempotency_in_progress')
      }
      return saved.get(key)
    })
    const { user } = await openForm()
    const create = screen.getByRole('button', { name: 'Create' })
    await user.click(create)
    expect(automationsApiMock.create).toHaveBeenCalledTimes(1)
    await user.click(create)
    await user.click(create)
    expect(await screen.findByRole('button', { name: 'New Agent task or Workflow' })).toBeVisible()
    expect(saved.size).toBe(1)
    expect(automationsApiMock.create.mock.calls.slice(1)).toEqual(Array(2).fill(automationsApiMock.create.mock.calls[0]))
  })

  it('starts a fresh operation for an edited submission and after a definite refusal', async () => {
    automationsApiMock.create.mockReset()
      .mockRejectedValueOnce(new ApiRequestError('Gateway failed', 502))
      .mockRejectedValue(new ApiRequestError('Invalid', 422))
    const { user } = await openForm()
    const create = screen.getByRole('button', { name: 'Create' })
    await user.click(create)
    await user.type(screen.getByPlaceholderText('Daily summary'), 'Edited schedule')
    await user.click(create)
    await user.click(create)
    const calls = automationsApiMock.create.mock.calls
    expect(calls.map(([body]) => body.name)).toEqual(['Automation', 'Edited schedule', 'Edited schedule'])
    expect(new Set(calls.map(([, key]) => key)).size).toBe(3)
  })

  it.each(['Space', 'session'] as const)('locks the pending draft and ignores settlement after the %s changes', async scope => {
    let resolve!: (value: object) => void
    let reject!: (error: Error) => void
    automationsApiMock.create.mockReset().mockReturnValue(new Promise((yes, no) => { resolve = yes; reject = no }))
    const success = vi.spyOn(toast, 'success')
    const error = vi.spyOn(toast, 'error')
    try {
      const { user, rerender } = await openForm()
      await user.click(screen.getByRole('button', { name: 'Create' }))
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
      expect(screen.getByPlaceholderText('Daily summary')).toBeDisabled()
      if (scope === 'Space') {
        activeSpaceId = 'space-2'
        rerender(<MemoryRouter><AutomationsPage /></MemoryRouter>)
        await user.click(await screen.findByRole('button', { name: 'New Agent task or Workflow' }))
        await user.type(screen.getByPlaceholderText('Daily summary'), 'New draft')
        await act(async () => resolve({ id: 'old', name: 'Old schedule' }))
        expect(screen.getByDisplayValue('New draft')).toBeVisible()
      } else {
        clearTabResidue()
        await act(async () => reject(new Error('Old failure')))
      }
      expect(success).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    } finally {
      activeSpaceId = 'space-1'
      success.mockRestore()
      error.mockRestore()
    }
  })
})

describe('switching automation spaces', () => {
  const oldRows = [{
    id: 'old-automation', name: 'Old space automation', agent_id: 'agent-1',
    project_id: null, trigger_type: 'manual', status: 'active', config_json: {},
  }]

  it.each(['failed', 'late'] as const)('discards old space rows with a %s request', async scenario => {
    activeSpaceId = 'space-1'
    agentsApiMock.list.mockResolvedValue([])
    projectsApiMock.list.mockResolvedValue({ items: [] })
    evolutionApiMock.assets.mockResolvedValue([])

    let resolveOld!: (rows: typeof oldRows) => void
    const oldRequest = new Promise<typeof oldRows>(resolve => { resolveOld = resolve })
    automationsApiMock.list.mockReset()
      .mockImplementationOnce(() => scenario === 'late' ? oldRequest : Promise.resolve(oldRows))
      .mockResolvedValueOnce([])
    const { rerender } = render(<MemoryRouter><AutomationsPage /></MemoryRouter>)

    try {
      if (scenario === 'failed') {
        expect(await screen.findByText('Old space automation')).toBeVisible()
        evolutionApiMock.assets.mockRejectedValueOnce(new Error('catalog unavailable'))
      }
      activeSpaceId = 'space-2'
      rerender(<MemoryRouter><AutomationsPage /></MemoryRouter>)
      if (scenario === 'failed') {
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load automations.')
        expect(screen.queryByText(/No Agent tasks or Workflows set up on this page yet/)).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /New Agent task or Workflow/ })).not.toBeInTheDocument()
        expect(screen.queryByText('Old space automation')).not.toBeInTheDocument()

        automationsApiMock.list.mockResolvedValueOnce([{ ...oldRows[0], id: 'new-automation', name: 'New space automation' }])
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(await screen.findByText('New space automation')).toBeVisible()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      } else {
        await screen.findByText(/No Agent tasks or Workflows set up on this page yet/)
        await act(async () => { resolveOld(oldRows) })
      }
      expect(screen.queryByText('Old space automation')).not.toBeInTheDocument()
    } finally {
      activeSpaceId = 'space-1'
    }
  })
})

describe('ProjectAutomations', () => {
  const project = (id: string, write: boolean) => ({ id, name: `Project ${id}`, status: 'active', current_user_can_write: write })
  const automation = (id: string, project_id: string | null) => ({
    id, agent_id: 'agent-1', project_id, name: `Work ${id}`, trigger_type: 'manual', status: 'active', config_json: { target_type: 'agent_run' },
  })
  const setup = (write: boolean) => {
    activeSpaceId = 'space-1'
    automationsApiMock.list.mockReset().mockResolvedValue([automation('here', 'p1'), automation('elsewhere', 'p2'), automation('personal', null)])
    agentsApiMock.list.mockResolvedValue([{ id: 'agent-1', name: 'Agent One' }])
    projectsApiMock.list.mockResolvedValue({ items: [project('p1', write), project('p2', true)] })
    evolutionApiMock.assets.mockResolvedValue([])
    render(<MemoryRouter initialEntries={['/?project=p2']}><ProjectAutomations spaceId="space-1" projectId="p1" /></MemoryRouter>)
  }

  it("asks for this Project's automations only and lists nothing else, whatever the answer or the address says", async () => {
    setup(true)
    expect(await screen.findByText('Work here')).toBeVisible()
    expect(automationsApiMock.list).toHaveBeenCalledWith({ project_id: 'p1' }, expect.objectContaining({ spaceId: 'space-1' }))
    expect(screen.queryByText('Work elsewhere')).not.toBeInTheDocument()
    expect(screen.queryByText('Work personal')).not.toBeInTheDocument()
    expect(screen.getByText("This Project's automatic work")).toBeVisible()
    for (const name of ['Show all', 'Personal', 'All']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })

  it('binds what is made here to this Project and offers no other Project or Space-wide target', async () => {
    const user = userEvent.setup({ delay: null })
    setup(true)
    automationsApiMock.create.mockReset().mockResolvedValue(automation('new', 'p1'))
    await user.click(await screen.findByRole('button', { name: /New Agent task or Workflow/ }))
    expect(screen.queryByRole('option', { name: 'Project p2' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Target' }))
    expect(screen.queryByRole('option', { name: 'Knowledge maintenance scan' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('option', { name: 'Agent work' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent' }), 'agent-1')
    await user.type(screen.getByRole('textbox', { name: /Prompt|Instructions|What/ }), 'Check the links')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(automationsApiMock.create).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'p1' }), expect.any(String), { spaceId: 'space-1' }))
  })

  it('offers a reader of the Project nothing to create', async () => {
    setup(false)
    expect(await screen.findByText('Work here')).toBeVisible()
    expect(screen.queryByRole('button', { name: /New Agent task or Workflow/ })).not.toBeInTheDocument()
  })
})
