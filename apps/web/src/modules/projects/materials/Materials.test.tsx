import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { readingNotesApi } from '../../../api/readingNotes'
import { informationDigestsApi, projectFoldersApi, projectsApi } from '../../../api/client'
import ProjectReadingPage from '../reading/ProjectReadingPage'
import { forgetFile, noteOpenedFile, readableRecentFiles, recentFiles } from './recentFiles'

vi.mock('../../../api/client', () => ({
  projectFoldersApi: { list: vi.fn(), locations: vi.fn(), searchFiles: vi.fn() }, projectsApi: { get: vi.fn() }, projectReadingApi: {},
  sourceGoalsApi: { list: vi.fn(async () => ({ goals: [] })) }, informationDigestsApi: { reading: vi.fn() }, notesApi: {},
}))
vi.mock('../../../api/readingNotes', () => ({ readingNotesApi: { search: vi.fn(), searchableTexts: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 's', userId: 'u', spaces: [] }) }))
vi.mock('../reading/ProjectComposition', () => ({ ProjectComposition: () => null }))
vi.mock('../../information_center/ProjectSupplySection', () => ({ ProjectSupplySection: () => null }))

const folder = (id: string, name = 'handbook') => ({ id, name, project_id: 'p', system_managed: id === 'managed', repo_url: null })
const page = (search = '') => render(<MemoryRouter initialEntries={[`/projects/p/sources${search}`]}><Routes>
  <Route path="/projects/:projectId/sources" element={<ProjectReadingPage />} /></Routes></MemoryRouter>)
const scope = { userId: 'u', spaceId: 's', projectId: 'p' }

beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear()
  vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [folder('managed'), folder('laptop')], total: 2 } as never)
  vi.mocked(projectFoldersApi.locations).mockImplementation((async (_project: string, id: string) => [{ id: `l-${id}`, status: 'active',
    execution_host_kind: id === 'laptop' ? 'remote' : 'server', host_name: 'Studio laptop', host_online: true, display_path: `/work/${id}` }]) as never)
  vi.mocked(projectFoldersApi.searchFiles).mockResolvedValue({ items: [], incomplete: false } as never)
  vi.mocked(readingNotesApi.search).mockResolvedValue({ annotations: [], notes: [{ id: 'n1', title: 'My thoughts', updated_at: '2026-12-25T00:00:00Z', open_path: '/knowledge/notes/n1' }], more_notes: false, next_cursor: null })
  vi.mocked(projectsApi.get).mockResolvedValue({ current_user_can_write: true } as never)
  vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [], total: 0, next_cursor: null })
})

describe('connecting a first Folder', () => {
  it('is offered beside the reading materials to someone who may edit the Project', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [], total: 0 } as never)
    page()
    for (const link of await screen.findAllByRole('link', { name: 'Connect a Folder' })) expect(link).toHaveAttribute('href', '/spaces/s/projects/p/files?setup=folder')
    // One for the phone's list and one for the sidebar; the stylesheet shows one at a time.
    expect(screen.getAllByRole('link', { name: 'Connect a Folder' })).toHaveLength(2)
  })
  it('is not offered to a reader, who is told who can', async () => {
    vi.mocked(projectFoldersApi.list).mockResolvedValue({ items: [], total: 0 } as never)
    vi.mocked(projectsApi.get).mockResolvedValue({ current_user_can_write: false } as never)
    page()
    expect(await screen.findAllByText(/An editor of this Project can connect one/)).toHaveLength(2)
    await waitFor(() => expect(projectsApi.get).toHaveBeenCalled())
    expect(screen.queryByRole('link', { name: 'Connect a Folder' })).toBeNull()
  })
  it('leads to the Folders once there are some', async () => {
    page()
    expect((await screen.findAllByRole('link', { name: 'Browse all Folders' }))[0]).toHaveAttribute('href', '/spaces/s/projects/p/files')
    expect(screen.queryByRole('link', { name: 'Connect a Folder' })).toBeNull()
  })
  it('asks once what the person may do in the Project, for everything on the page', async () => {
    page('?tab=materials')
    // The sidebar's entry and the phone's; the stylesheet shows one at a time.
    expect(await screen.findAllByRole('button', { name: 'Add material' })).toHaveLength(2)
    await screen.findAllByRole('link', { name: 'Browse all Folders' })
    expect(projectsApi.get).toHaveBeenCalledTimes(1)
  })
})

it('tells Folders of one name apart in the search scope, before and after choosing', async () => {
  page('?tab=search&q=guide')
  const scopeButton = await screen.findByRole('button', { name: 'Search in' })
  await waitFor(() => expect(projectFoldersApi.locations).toHaveBeenCalledTimes(2))
  fireEvent.click(scopeButton)
  const options = await screen.findAllByRole('option', { name: /handbook/ })
  expect(options[0]).toHaveTextContent('Kept by Rainver · /work/managed')
  expect(options[1]).toHaveTextContent('Studio laptop · /work/laptop')
  fireEvent.click(options[1]!)
  expect(await screen.findByTestId('search-place')).toHaveTextContent('Studio laptop · /work/laptop')
})

it('lists the annotations and Notes of the Project beside its reading materials, and not in a Folder', async () => {
  page('?tab=search&q=guide')
  expect(await screen.findByRole('link', { name: 'My thoughts' })).toHaveAttribute('href', '/spaces/s/knowledge/notes/n1')
  expect(readingNotesApi.search).toHaveBeenCalledWith('guide', 'p', null, expect.objectContaining({ spaceId: 's' }))
  expect(screen.getByText(/annotations and notes by their words/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Search in' }))
  fireEvent.click((await screen.findAllByRole('option', { name: /handbook/ }))[1]!)
  await waitFor(() => expect(screen.queryByRole('link', { name: 'My thoughts' })).not.toBeInTheDocument())
})

describe('recently opened', () => {
  it('asks for this person’s openings, not the newest arrivals, and lists files of Folders they still read', async () => {
    noteOpenedFile(scope, 'laptop', 'docs/a.md')
    noteOpenedFile(scope, 'removed', 'secret/plan.md')
    noteOpenedFile(scope, 'managed', 'README.md')
    noteOpenedFile({ ...scope, userId: 'someone-else' }, 'laptop', 'theirs.md')
    noteOpenedFile({ ...scope, projectId: 'p2' }, 'laptop', 'other-project.md')
    vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [{ key: 'm', source_item_id: 'm', title: 'Field guide', access_level: 'full', opened_at: '2026-12-20T10:00:00Z' }], total: 1, next_cursor: null } as never)
    page('?tab=recent')
    expect(await screen.findByRole('link', { name: /Field guide/ })).toHaveAttribute('href', expect.stringContaining('/library/items/m?from=project&projectId=p'))
    expect(vi.mocked(informationDigestsApi.reading).mock.calls.at(-1)).toEqual(['s', expect.objectContaining({ sort: 'opened', view: 'all' }), 'p', expect.anything()])
    const files = within(screen.getByRole('region', { name: 'Folders and repositories' }))
    expect((await files.findAllByRole('link')).map(link => link.getAttribute('href'))).toEqual(['/spaces/s/projects/p/files?folder=managed&path=README.md', '/spaces/s/projects/p/files?folder=laptop&path=docs%2Fa.md'])
    expect(files.queryByText(/secret|theirs|other-project/)).toBeNull()
    // A Folder they no longer read leaves the browser too, name and all.
    expect(recentFiles(scope).map(file => file.path)).toEqual(['README.md', 'docs/a.md'])
  })
  it('shows no file while the readable Folders are unknown', async () => {
    noteOpenedFile(scope, 'laptop', 'docs/a.md')
    vi.mocked(projectFoldersApi.list).mockRejectedValue(new Error('offline'))
    page('?tab=recent')
    await screen.findByText(/You have not opened any reading material/)
    expect(screen.queryByText('docs/a.md')).toBeNull()
    expect(recentFiles(scope)).toHaveLength(1)
  })
  it('keeps one entry per file, newest first, and forgets on request', () => {
    noteOpenedFile(scope, 'laptop', 'a'); noteOpenedFile(scope, 'laptop', 'b'); noteOpenedFile(scope, 'laptop', 'a')
    expect(recentFiles(scope).map(file => file.path)).toEqual(['a', 'b'])
    forgetFile(scope, 'laptop', 'a')
    expect(readableRecentFiles(scope, new Set(['laptop'])).map(file => file.path)).toEqual(['b'])
    localStorage.setItem('materials.recent.u.s.p', '{broken')
    expect(recentFiles(scope)).toEqual([])
  })
})

describe('a material whose summary alone may be read', () => {
  const item = (id: string, more: object) => ({ key: id, source_item_id: id, title: `Title ${id}`, source_uri: `https://example.test/${id}`, occurred_at: null, available_at: '2026-12-18T10:00:00Z',
    summary: null, access_level: 'full', contributions: [], opened_at: '2026-12-20T10:00:00Z', ...more })
  it.each(['?tab=recent', '?tab=search&q=title'])('shows it with a notice and no way into the full text, also after more pages (%s)', async search => {
    vi.mocked(informationDigestsApi.reading).mockImplementation((async (_space: string, query: { cursor?: string }) => query.cursor
      ? { items: [item('late', { access_level: 'summary', contributions: [{ summary: 'What the edition said.' }] })], total: 3, next_cursor: null }
      : { items: [item('open', { summary: 'Not repeated here.' }), item('short', { access_level: 'summary', summary: 'Only the gist.' })], total: 3, next_cursor: 'next' }) as never)
    page(search)
    const reading = within(await screen.findByRole('region', { name: 'Reading materials' }))
    expect(await reading.findByRole('link', { name: /Title open/ })).toHaveAttribute('href', expect.stringContaining('/library/items/open?'))
    const short = (await reading.findByText('Title short')).closest('li')!
    expect(short).toHaveTextContent('Only the gist.')
    expect(short).toHaveTextContent('Summary access only')
    expect(within(short).queryByRole('link')).toBeNull()
    fireEvent.click(reading.getByRole('button', { name: 'Show more' }))
    const late = (await reading.findByText('Title late')).closest('li')!
    expect(late).toHaveTextContent('What the edition said.')
    expect(within(late).queryByRole('link')).toBeNull()
    expect(reading.getAllByRole('link')).toHaveLength(1)
    expect(reading.queryByText('Not repeated here.')).toBeNull()
  })
  it('stops linking once access narrows', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [item('m', {})], total: 1, next_cursor: null } as never)
    const { unmount } = page('?tab=recent')
    await screen.findByRole('link', { name: /Title m/ })
    unmount()
    vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [item('m', { access_level: 'summary' })], total: 1, next_cursor: null } as never)
    page('?tab=recent')
    expect(await screen.findByText('Summary access only')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Title m/ })).toBeNull()
  })
})

describe('a topic update beside its original', () => {
  const original = { key: 'm', source_item_id: 'm', title: 'Parser release notes', source_uri: 'https://example.test/parser', occurred_at: '2026-12-01T10:00:00Z', available_at: '2026-12-02T10:00:00Z', summary: null, access_level: 'full', contributions: [], topics: [] }
  const update = (id: string, more: object = {}) => ({ ...original, key: `topic-change:${id}`, available_at: '2026-12-18T10:00:00Z', topic_change: { id, goal_id: 'g', kind: 'release', evidence_url: `https://example.test/parser/${id}` },
    topics: [{ goal_id: 'g', project_id: 'p', title: 'Parser tooling' }], ...more })
  it('says which row is the update and what it rests on, and leaves the original as it was', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [original, update('v2'), update('v3')], total: 3, next_cursor: null } as never)
    page('?tab=search&q=parser')
    const rows = await within(await screen.findByRole('region', { name: 'Reading materials' })).findAllByRole('link')
    expect(new Set(rows.map(row => row.textContent)).size).toBe(3)
    expect(rows[0]).not.toHaveTextContent('Topic update')
    expect(rows[0]).toHaveTextContent('https://example.test/parser')
    expect(rows[1]).toHaveTextContent(/Topic update.*Parser tooling.*https:\/\/example\.test\/parser\/v2/)
    expect(rows[2]).toHaveTextContent(/parser\/v3/)
    expect(rows.map(row => new URL(row.getAttribute('href')!, 'https://x.test').searchParams.get('change'))).toEqual([null, 'v2', 'v3'])
  })
  it('keeps the evidence and the topic from someone who may read only a summary', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue({ items: [update('v2', { access_level: 'summary', summary: 'Only the gist.' })], total: 1, next_cursor: null } as never)
    page('?tab=search&q=parser')
    const row = (await screen.findByText('Only the gist.')).closest('li')!
    expect(row).toHaveTextContent('Summary access only')
    expect(row).not.toHaveTextContent(/parser\/v2|Parser tooling/)
    expect(within(row).queryByRole('link')).toBeNull()
  })
})
