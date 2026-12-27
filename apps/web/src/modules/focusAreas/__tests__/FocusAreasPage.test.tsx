import i18n from '../../../i18n'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import FocusAreaList, { FocusAreaDetail } from '../FocusAreasPage'
import { allSpacesApi, focusAreasApi, knowledgeApi, notesApi, projectsApi } from '../../../api/client'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
let activeSpaceId: string | null = 'space-a'
const spaces = [{ id: 'space-a', name: 'Research', type: 'personal', role: 'owner' }, { id: 'space-b', name: 'Research', type: 'team', role: 'member' }]
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId, spaces }) }))
vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, spaceId, ...props }: { to: string; children: ReactNode; spaceId?: string }) => <a href={spaceId ? `/spaces/${spaceId}${to}` : to} {...props}>{children}</a>,
}))
vi.mock('../../knowledge/KnowledgeSectionHeader', () => ({ default: () => null }))
vi.mock('../../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  focusAreasApi: {
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    contents: vi.fn(),
    setForProject: vi.fn().mockResolvedValue(undefined),
    setForObject: vi.fn().mockResolvedValue(undefined),
  },
  projectsApi: { list: vi.fn() },
  notesApi: { list: vi.fn() },
  knowledgeApi: { list: vi.fn() },
}))

const AREA = 'area-1'

function page<T>(items: T[], total: number, offset = 0) {
  return { items, total, limit: 100, offset }
}

function contents(overrides: Record<string, unknown> = {}) {
  return {
    projects: [],
    objects: [],
    projects_next_cursor: null,
    objects_next_cursor: null,
    ...overrides,
  }
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={[`/knowledge/domains/${AREA}`]}>
      <Routes>
        <Route path="/knowledge/domains/:focusAreaId" element={<FocusAreaDetail />} />
      </Routes>
    </MemoryRouter>,
  )
}

async function pickerOptions(label: string): Promise<string[]> {
  fireEvent.click(await screen.findByRole('button', { name: label }))
  const options = screen.getAllByRole('option').map((o) => o.textContent ?? '')
  fireEvent.click(screen.getByRole('button', { name: label }))
  return options
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(focusAreasApi.get).mockResolvedValue({ id: AREA, name: 'Health', description: null } as never)
  vi.mocked(focusAreasApi.contents).mockResolvedValue(contents() as never)
  vi.mocked(projectsApi.list).mockResolvedValue(page([], 0) as never)
  vi.mocked(notesApi.list).mockResolvedValue(page([], 0) as never)
  vi.mocked(knowledgeApi.list).mockResolvedValue(page([], 0) as never)
})

describe('Domain contents continuation', () => {
  it('appends the next page of one list without repeating the other', async () => {
    vi.mocked(focusAreasApi.contents)
      .mockResolvedValueOnce(contents({
        projects: [{ id: 'p1', name: 'Clinic', status: 'active' }],
        objects: [{ id: 'o1', object_type: 'note', title: 'First note' }],
        objects_next_cursor: 'objects-1',
      }) as never)
      .mockResolvedValueOnce(contents({
        projects: [{ id: 'p1', name: 'Clinic', status: 'active' }],
        objects: [{ id: 'o2', object_type: 'knowledge_item', title: 'Second item' }],
      }) as never)
    renderDetail()

    expect(await screen.findByText('First note')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more projects in this domain' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more notes and knowledge in this domain' }))

    expect(await screen.findByText('Second item')).toBeInTheDocument()
    expect(focusAreasApi.contents).toHaveBeenLastCalledWith(AREA, { objects_cursor: 'objects-1' })
    expect(screen.getByText('First note')).toBeInTheDocument()
    expect(screen.getAllByText('Clinic')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Load more notes and knowledge in this domain' })).not.toBeInTheDocument()
  })
})

describe('Domain classification pickers', () => {
  it('pages Projects past the first page and leaves out ones already filed here', async () => {
    vi.mocked(projectsApi.list)
      .mockResolvedValueOnce(page([
        { id: 'p-filed', name: 'Already here', focus_area_id: AREA },
        { id: 'p-b', name: 'Budget', focus_area_id: null },
      ], 3) as never)
      .mockResolvedValueOnce(page([{ id: 'p-c', name: 'Checkups', focus_area_id: 'area-2' }], 3, 2) as never)
    renderDetail()

    expect(await pickerOptions('Add a project…')).toEqual(['Add a project…', 'Budget'])
    fireEvent.click(screen.getByRole('button', { name: 'Load more projects to add' }))
    await waitFor(() => expect(projectsApi.list).toHaveBeenLastCalledWith({ status: 'active', limit: 200, offset: 2 }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more projects to add' })).not.toBeInTheDocument())
    expect(await pickerOptions('Add a project…')).toEqual(['Add a project…', 'Budget', 'Checkups'])

    // Filing an entry from a later page keeps the loaded pages and drops only it.
    fireEvent.click(screen.getByRole('button', { name: 'Add a project…' }))
    fireEvent.click(screen.getByRole('option', { name: 'Checkups' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(focusAreasApi.setForProject).toHaveBeenCalledWith('p-c', AREA))
    await waitFor(async () => expect(await pickerOptions('Add a project…')).toEqual(['Add a project…', 'Budget']))
    expect(projectsApi.list).toHaveBeenCalledTimes(2)
  })

  it('continues only the note or knowledge source that has more', async () => {
    vi.mocked(notesApi.list)
      .mockResolvedValueOnce(page([{ id: 'n1', title: 'Sleep log', focus_area_id: null }], 2) as never)
      .mockResolvedValueOnce(page([{ id: 'n2', title: null, focus_area_id: null }], 2, 1) as never)
    vi.mocked(knowledgeApi.list)
      .mockResolvedValueOnce(page([{ id: 'k1', title: 'Vitamin D', focus_area_id: null }], 1) as never)
    renderDetail()

    expect(await pickerOptions('Add a note or knowledge item…'))
      .toEqual(['Add a note or knowledge item…', 'Sleep log', 'Vitamin D'])
    fireEvent.click(screen.getByRole('button', { name: 'Load more notes and knowledge items to add' }))
    await waitFor(() => expect(notesApi.list).toHaveBeenLastCalledWith({ limit: 100, offset: 1 }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more notes and knowledge items to add' })).not.toBeInTheDocument())
    expect(knowledgeApi.list).toHaveBeenCalledTimes(1)
    expect(await pickerOptions('Add a note or knowledge item…'))
      .toEqual(['Add a note or knowledge item…', 'Sleep log', 'Untitled note', 'Vitamin D'])
  })
})

it('shows a retryable error when domains fail to load and recovers the list', async () => {
  vi.mocked(focusAreasApi.list)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([{ id: AREA, name: 'Health', description: null }] as never)
  render(<FocusAreaList />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load domains.')
  expect(screen.queryByText('No domains yet')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByRole('link', { name: 'Health' })).toHaveAttribute('href', '/knowledge/domains/area-1')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it.each(['success', 'failure'])('ignores a late initial list %s after creating a domain', async (outcome) => {
  let finishInitialList!: () => void
  vi.mocked(focusAreasApi.list)
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishInitialList = () => outcome === 'success' ? resolve([]) : reject(new Error('offline'))
    }))
    .mockResolvedValueOnce([{ id: AREA, name: 'Health', description: null }] as never)
  vi.mocked(focusAreasApi.create).mockResolvedValueOnce({ id: AREA } as never)
  render(<FocusAreaList />)

  fireEvent.change(screen.getByLabelText('New domain'), { target: { value: 'Health' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  expect(await screen.findByRole('link', { name: 'Health' })).toBeInTheDocument()

  await act(async () => { finishInitialList() })

  expect(screen.getByRole('link', { name: 'Health' })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('recovers domain details after an in-page retry', async () => {
  vi.mocked(focusAreasApi.get).mockRejectedValueOnce(new Error('offline'))
  renderDetail()

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this domain')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

  expect(await screen.findByText('Health')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(focusAreasApi.get).toHaveBeenCalledTimes(2)
})

it('keeps existing domain contents visible when adding options fail to load', async () => {
  vi.mocked(notesApi.list)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([{ id: 'available-note', title: 'Available note' }], 1) as never)
  vi.mocked(focusAreasApi.contents).mockResolvedValue(contents({
    objects: [{ id: 'filed-note', title: 'Filed note', object_type: 'note' }],
  }) as never)
  renderDetail()

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load some options')
  expect(screen.getByText('Health')).toBeVisible()
  expect(screen.getByText('Filed note')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

  await waitFor(() => expect(notesApi.list).toHaveBeenCalledTimes(2))
  expect(await pickerOptions('Add a note or knowledge item…')).toContain('Available note')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(projectsApi.list).toHaveBeenCalledTimes(1)
  expect(knowledgeApi.list).toHaveBeenCalledTimes(1)
  expect(focusAreasApi.contents).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Filed note')).toBeVisible()
})

it('translates untitled options on language change without reloading them', async () => {
  vi.mocked(notesApi.list).mockResolvedValue(page([{ id: 'untitled', title: null }], 1) as never)
  renderDetail()
  expect(await pickerOptions('Add a note or knowledge item…')).toContain('Untitled note')

  try {
    await act(async () => { await i18n.changeLanguage('zh-CN') })
    expect(await pickerOptions('添加笔记或知识条目…')).toContain('未命名笔记')
    expect(notesApi.list).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { await i18n.changeLanguage('en') })
  }
})

it('ignores IME confirmation and concurrent Enter submissions when creating a domain', async () => {
  vi.mocked(focusAreasApi.list).mockResolvedValue([])
  let finish!: () => void
  vi.mocked(focusAreasApi.create).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({} as never)
  }))
  render(<FocusAreaList />)
  await screen.findByText('No domains yet')
  const input = screen.getByLabelText('New domain')
  fireEvent.change(input, { target: { value: '健康' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  expect(focusAreasApi.create).not.toHaveBeenCalled()

  act(() => {
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
  })
  expect(focusAreasApi.create).toHaveBeenCalledTimes(1)
  expect(focusAreasApi.create).toHaveBeenCalledWith({ name: '健康' }, undefined, { spaceId: 'space-a' })
  await act(async () => { finish() })
  expect(input).toHaveValue('')
})

it('lists every Space’s Domains and creates one only in the Space chosen for it', async () => {
  activeSpaceId = null
  vi.mocked(allSpacesApi.list).mockResolvedValue({ items: [{ id: 'team-area', name: 'Robotics', description: null, space_id: 'space-b' }], total: 1, limit: 100, offset: 0, has_more: false, spaces: [] } as never)
  try {
    render(<MemoryRouter><FocusAreaList /></MemoryRouter>)
    expect((await screen.findByText('Robotics')).closest('a')).toHaveAttribute('href', '/spaces/space-b/knowledge/domains/team-area')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Health' } })
    const create = screen.getByRole('button', { name: 'Create' })
    expect(create).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Space' }))
    fireEvent.click(screen.getByRole('option', { name: 'Research · Team Space' }))
    fireEvent.click(create)
    await waitFor(() => expect(focusAreasApi.create).toHaveBeenCalledWith({ name: 'Health' }, undefined, { spaceId: 'space-b' }))
    expect(focusAreasApi.list).not.toHaveBeenCalled()
  } finally { activeSpaceId = 'space-a' }
})
