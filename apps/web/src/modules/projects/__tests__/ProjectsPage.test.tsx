import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import ProjectsPage from '../ProjectsPage'
import { pluginsApi, projectsApi } from '../../../api/client'

const navigateMock = vi.fn()
const access = vi.hoisted(() => ({ role: 'owner' }))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One', spaces: [{ id: 'space-1', role: access.role }] }),
}))

vi.mock('../../../core/spaceNav', () => ({
  useSpaceNavigate: () => navigateMock,
}))

vi.mock('../../../api/client', () => ({
  pluginsApi: { effectiveBySpace: vi.fn() },
  projectsApi: {
    list: vi.fn(),
    create: vi.fn(),
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  access.role = 'owner'
  vi.mocked(pluginsApi.effectiveBySpace).mockResolvedValue({spaces: []})
  vi.mocked(projectsApi.list).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
  vi.mocked(projectsApi.create).mockResolvedValue({
    id: 'project-1',
    space_id: 'space-1',
    owner_user_id: 'user-1',
    name: 'Paper map',
    description: null,
    status: 'active',
    current_focus: null,
    settings_json: null,
    active_brief_version_id: null,
    archived_at: null,
    created_at: '2026-07-01T00:00:00.000Z',
    updated_at: '2026-07-01T00:00:00.000Z',
  })
})

async function openCreateDialog() {
  await userEvent.click(await screen.findByRole('button', { name: /new project/i }))
}

async function typeName(value: string) {
  await userEvent.type(screen.getByPlaceholderText('e.g. Research memory systems'), value)
}

async function submitCreate() {
  await userEvent.click(screen.getByRole('button', { name: /^create project$/i }))
}

describe('ProjectsPage', () => {
  /**
   * Creation asks for a name and presets nothing. There is no Project
   * Template on this form. Mode starts as Research and is changed from
   * inside the Project.
   */
  it('marks Projects available for membership administration without implying internal access', async () => {
    vi.mocked(projectsApi.list).mockResolvedValue({ items: [{ id: 'project-1', name: 'Restricted Project', status: 'active', description: 'Public description', current_user_can_read: false, current_user_grantable_member_role: 'member', updated_at: '2026-11-05T00:00:00Z' }], total: 1, limit: 100, offset: 0 } as never)
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
    expect(await screen.findByText('Restricted Project')).toBeInTheDocument()
    expect(screen.getByText('Membership required')).toBeInTheDocument()
  })

  it('creates with a name and presets nothing else', async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>)

    await openCreateDialog()
    expect(screen.getByRole('dialog')).toHaveClass('overflow-y-auto')

    await typeName('Paper map')
    await submitCreate()

    await waitFor(() => {
      expect(projectsApi.create).toHaveBeenCalledWith({
        name: 'Paper map',
        description: null,
        current_focus: null,
        settings_json: null,
        goal: null,
        scope_included: null,
        success_definition: null,
      }, expect.any(String), { spaceId: 'space-1' })
    })
    expect(navigateMock).toHaveBeenCalledWith('/projects/project-1')
  })

  it('offers PhD creation inside New project and retries with the same key', async () => {
    vi.mocked(pluginsApi.effectiveBySpace).mockResolvedValue({spaces: [{space_id: 'space-1', plugins: {phd_application: {enabled: true, visible: true}}}]} as never)
    vi.mocked(projectsApi.create).mockRejectedValueOnce(new Error('Connection lost'))
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
    expect(screen.queryByRole('button', { name: 'New PhD application project' })).toBeNull()
    await openCreateDialog()
    const choices = within(await screen.findByRole('group', { name: 'Project type' }))
    expect(choices.getByRole('button', { name: 'Standard project' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(choices.getByRole('button', { name: 'PhD application' }))
    expect(choices.getByRole('button', { name: 'PhD application' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.type(screen.getByRole('textbox', { name: /Project name/ }), 'Doctoral search')
    expect(screen.queryByPlaceholderText('What is this project about?')).toBeNull()
    await submitCreate()
    await screen.findByRole('alert')
    const input = { name: 'Doctoral search', setup: 'phd_application' }
    const key = vi.mocked(projectsApi.create).mock.calls[0]?.[1]
    expect(key).toBeTruthy()
    await submitCreate()
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/projects/project-1'))
    expect(projectsApi.create).toHaveBeenNthCalledWith(1, input, key, { spaceId: 'space-1' })
    expect(projectsApi.create).toHaveBeenNthCalledWith(2, input, key, { spaceId: 'space-1' })
  })

  it.each(['owner', 'member'])('hides PhD creation while the plugin is disabled for a Space %s', async role => {
    access.role = role
    vi.mocked(pluginsApi.effectiveBySpace).mockResolvedValue({spaces: [{space_id: 'space-1', plugins: {phd_application: {enabled: false, visible: true}}}]} as never)
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
    await openCreateDialog()
    await waitFor(() => expect(pluginsApi.effectiveBySpace).toHaveBeenCalled())
    expect(screen.queryByRole('group', { name: 'Project type' })).toBeNull()
    expect(screen.getByRole('textbox', {name: /Name/})).toBeVisible()
  })

  it('asks for a name and nothing that the Project cannot yet answer', async () => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
    await openCreateDialog()

    // The create form asks for a name. Goal, scope, success, and Mode are set
    // from inside the Project, where the Brief, the checklist and the
    // Assistant can help. Do not ask them here. Mode starts as Research and
    // is changed from the Project shell.
    for (const label of ['Goal', 'Scope', 'Success definition', 'Current focus', 'How does this Project advance?']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: /^Delivery/ })).not.toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getAllByRole('textbox')).toHaveLength(1)
  })
})

it('keeps archived results when the earlier active request finishes later', async () => {
  type Page = Awaited<ReturnType<typeof projectsApi.list>>
  let finishActive!: (page: Page) => void
  const page = (name: string, status: string) => ({
    items: [{ id: status, name, status, updated_at: '2026-07-01T00:00:00Z' }],
    total: 1, limit: 100, offset: 0,
  }) as Page
  vi.mocked(projectsApi.list)
    .mockImplementationOnce(() => new Promise(resolve => { finishActive = resolve }))
    .mockResolvedValueOnce(page('Archived project', 'archived'))
  render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
  await userEvent.click(screen.getByRole('button', { name: 'Active' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Archived' }))
  expect(await screen.findByText('Archived project')).toBeVisible()
  await act(async () => finishActive(page('Old active project', 'active')))
  expect(screen.getByText('Archived project')).toBeVisible()
  expect(screen.queryByText('Old active project')).not.toBeInTheDocument()
})

it('opens the next project page and resets pagination when switching status', async () => {
  vi.mocked(projectsApi.list).mockImplementation(async params => ({
    items: [{
      id: String(params?.offset ?? 0),
      name: params?.status === 'archived' ? 'Archived result' : params?.offset ? 'Older project' : 'Recent project',
      status: params?.status,
      updated_at: '2026-07-01T00:00:00Z',
    }],
    total: params?.status === 'archived' ? 1 : 101,
    limit: 100,
    offset: params?.offset ?? 0,
  }) as Awaited<ReturnType<typeof projectsApi.list>>)
  render(<MemoryRouter><ProjectsPage /></MemoryRouter>)
  await userEvent.click(await screen.findByRole('button', { name: 'Next page' }))
  expect(await screen.findByText('Older project')).toBeVisible()
  expect(projectsApi.list).toHaveBeenLastCalledWith({ status: 'active', limit: 100, offset: 100 }, { spaceId: 'space-1' })
  await userEvent.click(screen.getByRole('button', { name: 'Active' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Archived' }))
  expect(await screen.findByText('Archived result')).toBeVisible()
  expect(projectsApi.list).toHaveBeenLastCalledWith({ status: 'archived', limit: 100, offset: 0 }, { spaceId: 'space-1' })
})
