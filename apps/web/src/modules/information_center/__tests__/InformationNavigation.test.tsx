import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationItem, InformationLibraryList, InformationSource } from '@rainver/protocol'
import { KeepButton } from '../InformationCenterPage'
import { LibraryPanel } from '../LibraryPanel'
import { SourcesPanel } from '../SourcesPanel'
import { NewFollow } from '../FollowsPanel'
import { informationCenterApi } from '../../../api/informationCenter'
import { ApiRequestError } from '../../../api/transport'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: { libraryKeep: vi.fn(), library: vi.fn(), sources: vi.fn(), similar: vi.fn() },
}))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ spaces: [{ id: 'personal', name: 'Mine', type: 'personal' }], userId: 'u1' }),
}))

const copy = (patch: Partial<InformationItem['provenance'][number]>): InformationItem['provenance'][number] => ({
  space_id: 'personal', space_name: 'Mine', source_item_id: 'i1', goal_id: 'g1', goal_title: 'Agent memory', project: null, source_connection_id: 'c1',
  source_name: 'arXiv', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-17T08:00:00Z', full_access: true, reader_path: null, ...patch,
})
const item = (provenance: InformationItem['provenance']): InformationItem => ({
  key: 'url:x', title: 'MemGPT', url: 'https://paper.test/x', published_at: null, first_collected_at: '2026-12-17T08:00:00Z', recommended: false, reason: null,
  external_model_allowed: true, read_path: null, ranking: { score: 0, factors: [] }, provenance,
})

describe('Keeping a merged result', () => {
  beforeEach(() => vi.mocked(informationCenterApi.libraryKeep).mockReset())

  it('asks which origin to keep, sends only that one, and says precisely why one was refused', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.libraryKeep)
      .mockRejectedValueOnce(new ApiRequestError('x', 409, 'operation_conflict', { error: { metadata: { code: 'information_library_blocked' } } }))
      .mockResolvedValueOnce({ entry_id: 'e1', status: 'retained' })
    // Two full copies in different Spaces, one summary-only copy that is never offered.
    render(<KeepButton item={item([copy({}), copy({ space_id: 'team', space_name: 'Lab', source_item_id: 'i2', project: { id: 'p1', name: 'Rainver' }, source_name: 'Lab feed', goal_title: 'Collab' }), copy({ source_item_id: 'i3', full_access: false })])} />)
    await user.click(screen.getByRole('button', { name: 'Keep this copy' }))
    expect(informationCenterApi.libraryKeep).toHaveBeenLastCalledWith({ space_id: 'personal', source_item_id: 'i1' })
    expect(await screen.findByText('You chose never to keep this. Allow it again first.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Which copy to keep' }))
    expect(screen.queryByRole('option', { name: /i3/ })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'Lab / Rainver · Lab feed · Collab' }))
    await user.click(screen.getByRole('button', { name: 'Keep this copy' }))
    await waitFor(() => expect(informationCenterApi.libraryKeep).toHaveBeenLastCalledWith({ space_id: 'team', source_item_id: 'i2' }))
    expect(await screen.findByText('Kept in your library.')).toBeInTheDocument()
  })

  it('offers no choice for a single origin and reports a copy the person can no longer read', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.libraryKeep).mockRejectedValueOnce(new ApiRequestError('gone', 404))
    render(<KeepButton item={item([copy({})])} />)
    expect(screen.queryByRole('combobox')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Keep' }))
    expect(await screen.findByText('This copy is no longer available to you.')).toBeInTheDocument()
  })
})

describe('Project views of the Information Center', () => {
  it('reads the library for this Project only and keeps person-wide actions on the Information Center', async () => {
    const empty: InformationLibraryList = { entries: [], next_cursor: null, usage: { entries: 0, versions: 0, text_bytes: 0, stored_bytes: 0 } }
    vi.mocked(informationCenterApi.library).mockReset().mockResolvedValue(empty)
    render(<MemoryRouter><LibraryPanel projectScope={{ spaceId: 'team', projectId: 'p1' }} /></MemoryRouter>)
    await waitFor(() => expect(informationCenterApi.library).toHaveBeenCalledWith(expect.objectContaining({ space_id: 'team', project_id: 'p1' })))
    expect(await screen.findByText(/came through this Project/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add earlier material' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open my whole library' })).toHaveAttribute('href', '/information?tab=library')
  })

  it('asks the server for this Project’s Sources only, counts what it returned and pages with Show more', async () => {
    const user = userEvent.setup({ delay: null })
    const source = (id: string, project: InformationSource['project'], state: InformationSource['state'] = 'healthy'): InformationSource => ({
      source_connection_id: id, name: `Source ${id}`, provider: 'RSS', space: { id: 'team', name: 'Lab', type: 'team' }, project, scope: project ? 'project' : 'personal',
      owner: { kind: 'you', name: null }, status: 'active', repair_status: 'ok', access_level: 'full', account: 'none', used: true, state, problem: null,
      stats: { items: 1, channels: 1, last_collected_at: null, last_success_at: null, failures: 0, next_check_at: null }, follows: [], changes: [], duplicates: [], manage_path: null,
    })
    const rainver = { id: 'p1', name: 'Rainver' }
    vi.mocked(informationCenterApi.sources).mockReset()
      .mockResolvedValueOnce({ sources: [source('a', rainver), source('d', rainver, 'paused')], counts: { total: 2, used: 2, unused: 0, paused: 1, attention: 0 }, unavailable_spaces: [], truncated: true, next_cursor: 'next-1' })
      .mockResolvedValueOnce({ sources: [source('e', rainver)], counts: { total: 1, used: 1, unused: 0, paused: 0, attention: 0 }, unavailable_spaces: [], truncated: false, next_cursor: null })
    render(<MemoryRouter><SourcesPanel projectScope={{ spaceId: 'team', projectId: 'p1' }} /></MemoryRouter>)
    expect(await screen.findByText('Source a')).toBeInTheDocument()
    // The scope goes to the server: no other Project's or personal Source is fetched to be filtered here.
    expect(informationCenterApi.sources).toHaveBeenCalledWith({ space_id: 'team', project_id: 'p1' })
    expect(screen.getByText('2 in total')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Personal or Project' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('Source e')).toBeInTheDocument()
    expect(informationCenterApi.sources).toHaveBeenLastCalledWith({ space_id: 'team', project_id: 'p1', cursor: 'next-1' })
    expect(screen.getByText('3 in total')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })
})

describe('Following something new', () => {
  it('offers a natural-language and an address example and carries the checked request into topic creation', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(informationCenterApi.similar).mockReset().mockResolvedValue({ matches: [] })
    render(<MemoryRouter><NewFollow /></MemoryRouter>)
    await user.click(screen.getByRole('button', { name: 'Follow https://arxiv.org/list/cs.RO/new for new robotics papers' }))
    expect(screen.getByLabelText('What do you want to keep following?')).toHaveValue('Follow https://arxiv.org/list/cs.RO/new for new robotics papers')
    await user.click(screen.getByRole('button', { name: 'Check existing follows' }))
    const create = await screen.findByRole('link', { name: 'Set up the follow' })
    expect(create.getAttribute('href')).toContain('/library/reading/goals/new?request=Follow%20https%3A%2F%2Farxiv.org')
  })
})
