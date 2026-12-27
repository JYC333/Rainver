import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAttentionApi, contentAccessApi, evolutionApi, personalMemoryGrantsApi, runsApi, spacesApi } from '../../api/client'
import type { Run } from '../../types/api'
import { ConversationResults } from './ConversationResults'
import { deferred, run, workRun } from './fixtures.test-support'

vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentAttentionApi: { conversation: vi.fn() },
  runsApi: { get: vi.fn(), artifacts: vi.fn() },
  contentAccessApi: { get: vi.fn(), update: vi.fn() },
  spacesApi: { members: vi.fn() },
  personalMemoryGrantsApi: { listPersonalMemoryGrants: vi.fn() },
  evolutionApi: { previewWorkflowFromRun: vi.fn(), saveWorkflowFromRun: vi.fn() },
}))
// A person-level page: no Space is browsed, and the preferred one is not the work's.
const role = vi.hoisted(() => ({ value: 'member' }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: null, preferredSpaceId: 'home', personalSpaceId: 'home',
  spaces: [{ id: 'home', name: 'Home', type: 'personal', role: 'owner' }, { id: 'space-b', name: 'Team', type: 'team', role: role.value }] }) }))

const results = (...runs: ReturnType<typeof workRun>[]) => ({ runs, next_cursor: null, reasons: [], task_ids: [] }) as never
const show = (overrides: Partial<Run> = {}) => {
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id, owner_user_id: 'user', ...overrides }))
  return render(<MemoryRouter><ConversationResults spaceId="space-b" sessionId="session-b" title="Plan" /></MemoryRouter>)
}
const openDrawer = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Outputs and options' }))
  return screen.findByRole('dialog', { name: 'Outputs and options' })
}
/** jsdom does not fire `toggle`; a person's click does both. */
const openOptions = async (drawer: HTMLElement) => {
  const details = (await within(drawer).findByText('Sharing, data access and reuse')).closest('details')!
  details.open = true
  fireEvent(details, new Event('toggle'))
}

beforeEach(() => {
  vi.clearAllMocks()
  role.value = 'member'
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(personalMemoryGrantsApi.listPersonalMemoryGrants).mockResolvedValue([] as never)
  vi.mocked(agentAttentionApi.conversation).mockResolvedValue(results(workRun({ agent_name: 'Builder' })))
})

describe('the results of an open drawer when the role changes', () => {
  it.each(['its first page', 'a further page'])('start again in the new role; %s asked for before is nobody’s', async which => {
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
    const page = () => <MemoryRouter><ConversationResults spaceId="space-b" sessionId="session-b" title="Plan" /></MemoryRouter>
    const late = deferred<never>()
    const first = { ...results(workRun({ run_id: 'current', agent_name: 'Builder' })) as object, next_cursor: 'more' } as never
    if (which === 'its first page') vi.mocked(agentAttentionApi.conversation).mockReturnValueOnce(late.promise)
    else vi.mocked(agentAttentionApi.conversation).mockResolvedValueOnce(first).mockReturnValueOnce(late.promise)
    const view = render(page())
    const drawer = await openDrawer()
    if (which !== 'its first page') fireEvent.click(await within(drawer).findByRole('button', { name: 'Show earlier outputs' }))
    await waitFor(() => expect(agentAttentionApi.conversation).toHaveBeenCalledTimes(which === 'its first page' ? 1 : 2))
    const signal = vi.mocked(agentAttentionApi.conversation).mock.calls.at(-1)![2]!.signal!
    vi.mocked(agentAttentionApi.conversation).mockResolvedValue(results(workRun({ run_id: 'present', agent_name: 'Reviewer' })))
    role.value = 'viewer'
    view.rerender(page())
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledWith('present', expect.anything()))
    expect(signal.aborted).toBe(true)
    await act(async () => late.resolve(results(workRun({ run_id: 'old', agent_name: 'Former' }))))
    expect(vi.mocked(runsApi.get).mock.calls.map(([id]) => id)).not.toContain('old')
    expect(vi.mocked(agentAttentionApi.conversation).mock.calls.at(-1)![1]).toMatchObject({ cursor: null })
    expect(within(drawer).queryByText('Former')).toBeNull()
  })
})

describe('outputs and options of a conversation, away from its Space', () => {
  it('keeps access settings reachable for work that left no file, in the work’s own Space', async () => {
    vi.mocked(contentAccessApi.get).mockResolvedValue({ resource_type: 'run', resource_id: 'run-b', space_id: 'space-b', owner_user_id: 'user', visibility: 'private', access_level: 'full', project_folder_id: null, project_id: null, grants: [] })
    vi.mocked(contentAccessApi.update).mockImplementation(async (_type, _id, body) => ({ ...await contentAccessApi.get('run', 'run-b'), ...body }) as never)
    vi.mocked(spacesApi.members).mockResolvedValue([])
    show()
    const drawer = await openDrawer()
    expect(agentAttentionApi.conversation).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-b' }, { cursor: null, limit: 5 }, expect.anything())
    expect(await within(drawer).findByText('No files or code changes were left by this work.')).toBeVisible()
    await openOptions(drawer)
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Access' }))
    const access = await screen.findByRole('dialog', { name: 'Content access' })
    await waitFor(() => expect(contentAccessApi.get).toHaveBeenCalledWith('run', 'run-b', { spaceId: 'space-b' }))
    expect(spacesApi.members).toHaveBeenCalledWith('space-b', { spaceId: 'space-b' })
    fireEvent.click(await within(access).findByRole('button', { name: 'Whole Space' }))
    fireEvent.click(within(access).getByRole('button', { name: 'Save access' }))
    await waitFor(() => expect(contentAccessApi.update).toHaveBeenCalledWith('run', 'run-b', expect.objectContaining({ visibility: 'space_shared' }), undefined, { spaceId: 'space-b' }))
  })

  it('saves the work as a workflow in its own Space and opens the draft there', async () => {
    vi.mocked(evolutionApi.previewWorkflowFromRun).mockResolvedValue({})
    vi.mocked(evolutionApi.saveWorkflowFromRun).mockResolvedValue({ status: 'draft_saved', asset_id: 'asset-1' } as never)
    show()
    const drawer = await openDrawer()
    await openOptions(drawer)
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Save as workflow' }))
    const dialog = await screen.findByRole('dialog', { name: 'Save this work as a workflow' })
    fireEvent.click(within(dialog).getByRole('button', { name: /Preview/ }))
    const save = within(dialog).getByRole('button', { name: /^Save/ })
    await waitFor(() => expect(save).toBeEnabled())
    expect(evolutionApi.previewWorkflowFromRun).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'run-b' }), { spaceId: 'space-b' })
    fireEvent.click(save)
    expect(await screen.findByRole('link', { name: /draft/i })).toHaveAttribute('href', '/spaces/space-b/evolution?asset=asset-1')
    expect(evolutionApi.saveWorkflowFromRun).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'run-b' }), undefined, { spaceId: 'space-b' })
  })

  it('tells a reader who may not manage it, without asking for its settings', async () => {
    show({ owner_user_id: 'someone-else', status: 'running' })
    const drawer = await openDrawer()
    await openOptions(drawer)
    expect(await within(drawer).findByText('Only the owner of this work or a Space administrator can change who may see it.')).toBeVisible()
    expect(within(drawer).getByText('You can save this work as a workflow once it finishes successfully.')).toBeVisible()
    expect(within(drawer).queryByRole('button', { name: 'Access' })).not.toBeInTheDocument()
    expect(within(drawer).queryByRole('button', { name: 'Save as workflow' })).not.toBeInTheDocument()
    expect(contentAccessApi.get).not.toHaveBeenCalled()
  })

  it('finds the current work past a page of delegated helpers and lists no empty earlier work', async () => {
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async (_target, page) => page?.cursor
      ? results(workRun({ run_id: 'own', agent_name: 'Lead' }), workRun({ run_id: 'older', agent_name: 'Earlier' }))
      : { ...results(workRun({ run_id: 'child', agent_name: 'Helper', delegation_id: 'd' })) as object, next_cursor: 'next' } as never)
    show()
    const drawer = await openDrawer()
    expect(await within(drawer).findByRole('region', { name: 'Lead' })).toBeVisible()
    await waitFor(() => expect(within(drawer).queryByRole('region', { name: 'Earlier' })).not.toBeInTheDocument())
    expect(within(drawer).queryByRole('region', { name: 'Helper' })).not.toBeInTheDocument()
  })
})
