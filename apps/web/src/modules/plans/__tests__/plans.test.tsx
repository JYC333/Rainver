import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { plansApiMock, allSpacesApiMock } = vi.hoisted(() => ({ plansApiMock: { list: vi.fn() }, allSpacesApiMock: { list: vi.fn() } }))

vi.mock('../../../api/client', () => ({ plansApi: plansApiMock, allSpacesApi: allSpacesApiMock }))
let activeSpaceId: string | null = 'space-1'
const spaces = [{ id: 'space-1', name: 'Lab', type: 'team' }, { id: 'space-2', name: 'Lab', type: 'household' }]
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId, activeSpaceName: activeSpaceId, spaces }) }))
vi.mock('../../../core/spaceNav', () => ({ SpaceLink: ({ to, spaceId, children, ...props }: { to: string; spaceId?: string; children: React.ReactNode }) => <a href={activeSpaceId ? to : `/spaces/${spaceId}${to}`} {...props}>{children}</a> }))

import PlansPage from '../PlansPage'

describe('PlansPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    activeSpaceId = 'space-1'
    plansApiMock.list.mockResolvedValue([{
      id: 'plan-1', space_id: 'space-1', project_folder_id: null, project_id: null, source_task_id: 'task-1', root_run_id: null,
      name: 'Plan Alpha', description: 'Agent generated', status: 'active', created_by_user_id: 'user-1', created_by_agent_id: 'agent-1',
      created_at: '2026-07-12T00:00:00Z', updated_at: '2026-07-12T00:00:00Z',
      current_version: { id: 'version-1', version: 1, status: 'approved', node_count: 2, depth: 2, pending_node_count: 1 },
    }])
  })

  it('shows Agent plans and links each plan to its source Task', async () => {
    render(<MemoryRouter><PlansPage /></MemoryRouter>)
    expect(await screen.findByText('Plan Alpha')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Source task/ })).toHaveAttribute('href', '/tasks/task-1')
    expect(plansApiMock.list).toHaveBeenCalledWith({ limit: 101, offset: 0 }, { spaceId: 'space-1' })
    expect(screen.queryByRole('button', { name: /New plan/i })).not.toBeInTheDocument()
  })

  it('ignores a late response from the previous Space', async () => {
    let finishOld!: (plans: unknown[]) => void
    plansApiMock.list.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
      .mockResolvedValueOnce([{ id: 'new', name: 'New Space plan', source_task_id: 'task-2' }])
    const page = () => <MemoryRouter><PlansPage /></MemoryRouter>
    const view = render(page())
    activeSpaceId = 'space-2'
    view.rerender(page())
    expect(await screen.findByText('New Space plan')).toBeVisible()
    await act(async () => finishOld([{ id: 'old', name: 'Previous Space plan', source_task_id: 'task-1' }]))
    expect(screen.queryByText('Previous Space plan')).not.toBeInTheDocument()
    expect(screen.getByText('New Space plan')).toBeVisible()
  })

  it('distinguishes a failed list request from an empty list and retries', async () => {
    plansApiMock.list.mockRejectedValueOnce(new Error('Network unavailable'))
    render(<MemoryRouter><PlansPage /></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('Network unavailable')
    expect(screen.queryByText('No Agent plans yet')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Plan Alpha')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps loaded plans when the next page fails and appends the retry without duplicates', async () => {
    const plans = Array.from({ length: 101 }, (_, i) => ({ id: String(i), name: `Plan ${i}`, source_task_id: 'task-1' }))
    plansApiMock.list.mockResolvedValueOnce(plans).mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce([plans[99], plans[100]])
    render(<MemoryRouter><PlansPage /></MemoryRouter>)
    const more = await screen.findByRole('button', { name: 'Load more plans' })
    expect(screen.queryByText('Plan 100')).not.toBeInTheDocument()
    fireEvent.click(more)
    expect(await screen.findByRole('alert')).toHaveTextContent('Network unavailable')
    expect(screen.getByText('Plan 0')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading more plans' }))
    expect(await screen.findByText('Plan 100')).toBeVisible()
    expect(screen.getAllByText('Plan 99')).toHaveLength(1)
    expect(plansApiMock.list).toHaveBeenLastCalledWith({ limit: 101, offset: 100 }, { spaceId: 'space-1' })
    expect(screen.queryByRole('button', { name: 'Load more plans' })).not.toBeInTheDocument()
  })

  it('merges the plans of every Space, each opening in its own, and names a Space it could not read', async () => {
    activeSpaceId = null
    const plan = (id: string, space_id: string) => ({ id, space_id, name: `Plan ${id}`, source_task_id: `task-${id}` })
    const page = { limit: 100, offset: 0, total: null, spaces: [{ space_id: 'space-1', status: 'ok', total: null }, { space_id: 'space-2', status: 'failed', total: null }] }
    allSpacesApiMock.list.mockResolvedValueOnce({ ...page, items: [plan('a', 'space-1')], has_more: true })
      .mockResolvedValueOnce({ ...page, items: [plan('b', 'space-2')], offset: 100, has_more: false, spaces: [] })
    render(<MemoryRouter><PlansPage /></MemoryRouter>)
    expect(await screen.findByRole('link', { name: 'Plan a' })).toHaveAttribute('href', '/spaces/space-1/plans/a')
    expect(screen.getByRole('alert')).toHaveTextContent('Lab · Family Space')
    fireEvent.click(screen.getByRole('button', { name: 'Load more plans' }))
    expect(await screen.findByRole('link', { name: 'Plan b' })).toHaveAttribute('href', '/spaces/space-2/plans/b')
    expect(allSpacesApiMock.list).toHaveBeenLastCalledWith('plans', { limit: 100, offset: 100 })
    expect(plansApiMock.list).not.toHaveBeenCalled()
  })
})
