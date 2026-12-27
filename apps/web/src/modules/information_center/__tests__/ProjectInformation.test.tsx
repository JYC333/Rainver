import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationFollow, InformationItem } from '@rainver/protocol'
import { InformationCenter } from '../InformationCenterPage'
import { informationCenterApi } from '../../../api/informationCenter'

vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: {
    follows: vi.fn(), items: vi.fn(), sources: vi.fn(), similar: vi.fn(), relations: vi.fn(), libraryKeep: vi.fn(),
    library: vi.fn(), librarySearch: vi.fn(), libraryEntry: vi.fn(),
  },
}))
vi.mock('../../../api/client', () => ({ projectsApi: { list: vi.fn().mockResolvedValue([]) } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'u1', activeSpaceId: 'team', preferredSpaceId: 'team', spaces: [{ id: 'team', type: 'team', name: 'Lab' }] }),
}))

const follow: InformationFollow = {
  goal_id: 'g2', space: { id: 'team', name: 'Lab', type: 'team' }, project: { id: 'p1', name: 'Rainver' }, title: 'Collaboration', summary: null,
  manager: { kind: 'you', name: null }, scope: 'project', status: 'running', can_manage: true, sources: [], interval_seconds: 86400,
  budget: { requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 },
  usage: { planning_attempts: 1, planning_attempt_limit: 2 }, follow_state: null, relations: [], supplies: [], merged: false,
}
const item: InformationItem = {
  key: 'url:https://paper.test/a', title: 'Paper A', url: 'https://paper.test/a', published_at: null, first_collected_at: '2026-12-17T08:00:00Z',
  recommended: true, reason: null, external_model_allowed: true, read_path: '/spaces/team/library/items/i1', ranking: { score: 1, factors: [] },
  provenance: [{ space_id: 'team', space_name: 'Lab', source_item_id: 'i1', goal_id: 'g2', goal_title: 'Collaboration', project: { id: 'p1', name: 'Rainver' }, source_connection_id: 'c2', source_name: 'Lab feed', selection_status: 'important', delivery_kind: 'baseline', collected_at: '2026-12-17T09:00:00Z', full_access: true, reader_path: '/spaces/team/library/items/i1' }],
}

let location = ''
function Where() { const here = useLocation(); location = `${here.pathname}${here.search}`; return null }
const renderProject = (path: string, legacy?: 'library' | 'sources') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/projects/:p/sources" element={<InformationCenter scope={{ spaceId: 'team', projectId: 'p1' }} viewParam="info" legacyView={legacy} onViewChange={next => next.set('tab', 'information')} />} /></Routes>
    <Where />
  </MemoryRouter>,
)

describe('A Project’s Information Center', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(informationCenterApi.follows).mockReset().mockResolvedValue({ follows: [follow], unavailable_spaces: [] })
    vi.mocked(informationCenterApi.items).mockReset().mockResolvedValue({ items: [item], unavailable_spaces: [], truncated: false, next_cursor: null })
    vi.mocked(informationCenterApi.library).mockReset().mockResolvedValue({ entries: [], next_cursor: null, usage: { entries: 0, versions: 0, text_bytes: 0, stored_bytes: 0 } })
  })

  it('asks the server for this Project only, hides the Space and Project filters, and opens details in place', async () => {
    const user = userEvent.setup({ delay: null })
    renderProject('/projects/p1/sources?tab=information')
    expect(await screen.findByText('Paper A')).toBeInTheDocument()
    expect(informationCenterApi.follows).toHaveBeenCalledWith(undefined, { space_id: 'team', project_id: 'p1' })
    expect(informationCenterApi.items).toHaveBeenCalledWith(expect.objectContaining({ view: 'recommended', space_id: 'team', project_id: 'p1' }), undefined)
    expect(screen.queryByRole('button', { name: 'Space' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Project' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open in Information Center' })).toHaveAttribute('href', '/information?space=team&project=p1')
    await user.click(screen.getByRole('button', { name: 'Paper A' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Paper A' })).toBeInTheDocument()
    expect(location).toContain('detail=item')
    expect(location).toContain('tab=information')
    // Switching the inner view keeps the Project page on its Information tab.
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('tab', { name: 'My follows' }))
    await waitFor(() => expect(location).toContain('info=follows'))
    expect(location).toContain('tab=information')
    expect(await screen.findByText('Collaboration')).toBeInTheDocument()
  })

  it('opens an older My library link inside the Information tab, still restricted to the Project', async () => {
    renderProject('/projects/p1/sources?tab=library', 'library')
    await waitFor(() => expect(informationCenterApi.library).toHaveBeenCalledWith(expect.objectContaining({ space_id: 'team', project_id: 'p1' })))
    expect(screen.getByRole('tab', { name: 'My library' })).toHaveAttribute('aria-selected', 'true')
  })
})
