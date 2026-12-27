import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InformationSource, InformationSourceList } from '@rainver/protocol'
import { SourcesPanel } from '../SourcesPanel'
import { informationCenterApi } from '../../../api/informationCenter'

const people = vi.hoisted(() => ({ spaces: [] as { id: string; name: string; type: string }[] }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ spaces: people.spaces }) }))
vi.mock('../../../api/informationCenter', () => ({
  informationCenterApi: { sources: vi.fn(), setSourcePreference: vi.fn(), undoSourceChange: vi.fn() },
}))

const base: InformationSource = {
  source_connection_id: 's1', name: 'Conference feed', provider: 'RSS', space: { id: 'personal', name: 'Mine', type: 'personal' }, project: null, scope: 'personal',
  owner: { kind: 'you', name: null }, status: 'active', repair_status: 'ok', access_level: 'full', account: 'none', used: true, state: 'healthy', problem: null,
  stats: { items: 12, channels: 1, last_collected_at: '2026-12-18T08:00:00Z', last_success_at: '2026-12-18T08:00:00Z', failures: 0, next_check_at: null },
  follows: [{ goal_id: 'g1', title: 'Robotics', project_id: null, collector: 'plan', status: 'running', can_manage: true, binding_status: 'active', health: 'ok', error: null, preference: 'none', preference_by: null, latest_change_id: 'c0' }],
  changes: [{ id: 'c0', goal_id: 'g1', preference: 'excluded', previous_preference: 'none', actor: 'agent', reason: 'Duplicates another feed', created_at: '2026-12-18T09:00:00Z', undone: false, undo_of_change_id: null, can_undo: true }],
  duplicates: [], manage_path: '/sources/s1',
}
const unused: InformationSource = {
  ...base, source_connection_id: 's2', name: 'Team blog', scope: 'project', project: { id: 'p1', name: 'Lab' }, owner: { kind: 'other', name: 'Ada' }, account: null,
  used: false, state: 'failing', manage_path: null, follows: [], changes: [], duplicates: ['s1'],
  problem: { kind: 'failing', code: 'source_contract_refused', resolvable_by: 'topic_owner', repair_path: null },
}
const list: InformationSourceList = { sources: [base, unused], counts: { total: 2, used: 1, unused: 1, paused: 0, attention: 1 }, truncated: false, next_cursor: null, unavailable_spaces: [] }

describe('SourcesPanel', () => {
  beforeEach(() => {
    vi.mocked(informationCenterApi.sources).mockReset().mockResolvedValue(list)
    vi.mocked(informationCenterApi.setSourcePreference).mockReset().mockResolvedValue({ id: 'g1', space_id: 'personal', change_id: 'c1', preference: 'excluded', previous_preference: 'none', status: 'applied' })
    vi.mocked(informationCenterApi.undoSourceChange).mockReset().mockResolvedValue({ id: 'g1', space_id: 'personal', change_id: 'c2', preference: 'none', previous_preference: 'excluded', status: 'undone' })
  })

  it('reads only the Space the page is narrowed to', async () => {
    render(<MemoryRouter><SourcesPanel spaceId="team" /></MemoryRouter>)
    await screen.findByText('Conference feed')
    expect(informationCenterApi.sources).toHaveBeenCalledWith({ space_id: 'team' })
  })

  it('tells two Spaces of one name apart', async () => {
    people.spaces = [{ id: 'personal', name: 'Mine', type: 'personal' }, { id: 'team', name: 'Mine', type: 'team' }]
    vi.mocked(informationCenterApi.sources).mockResolvedValue({ ...list, sources: [base, { ...unused, space: { id: 'team', name: 'Mine', type: 'team' } }] })
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    expect(await screen.findByText('Mine · Personal Space')).toBeInTheDocument()
    expect(screen.getByText('Mine · Team Space')).toBeInTheDocument()
    people.spaces = []
  })

  it('lists used and unused Sources with numbers, owner, problem and only the owner’s advanced settings', async () => {
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    expect(await screen.findByText('Conference feed')).toBeInTheDocument()
    expect(screen.getByText('2 in total')).toBeInTheDocument()
    expect(screen.getByText('1 need attention')).toBeInTheDocument()
    expect(screen.getAllByText('12 items you can read')).toHaveLength(2)
    expect(screen.getByText('No account')).toBeInTheDocument()
    const rows = screen.getAllByRole('listitem').filter(li => li.querySelector('p.text-base'))
    const team = rows.find(li => within(li).queryByText('Team blog'))!
    // Another member's Source: no account line, no settings link, who can resolve, and the duplicate hint.
    expect(within(team).getByText('Owned by Ada')).toBeInTheDocument()
    expect(within(team).queryByText('No account')).toBeNull()
    expect(within(team).queryByRole('link', { name: 'Source settings' })).toBeNull()
    expect(within(team).getByText(/The topic manager can resolve this\./)).toBeInTheDocument()
    expect(within(team).getByText(/Reads the same address as: Conference feed/)).toBeInTheDocument()
    expect(within(team).getByText('No follow uses this Source.')).toBeInTheDocument()
    const mine = rows.find(li => within(li).queryByText('Conference feed'))!
    expect(within(mine).getByRole('link', { name: 'Source settings' })).toHaveAttribute('href', '/spaces/personal/sources/s1')
  })

  it('links each follow by its own Project, not the Source’s, and marks a Source monitor’s own topic', async () => {
    vi.mocked(informationCenterApi.sources).mockReset().mockResolvedValue({ ...list, sources: [{ ...base, follows: [
      { ...base.follows[0]!, goal_id: 'g7', title: 'Project follow', project_id: 'p9' },
      { ...base.follows[0]!, goal_id: 'g8', title: 'Monitor topic', collector: 'channel' },
    ] }] })
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    expect(await screen.findByRole('link', { name: 'Project follow' })).toHaveAttribute('href', '/spaces/personal/projects/p9/sources/goals/g7')
    expect(screen.getByRole('link', { name: 'Monitor topic' })).toHaveAttribute('href', '/spaces/personal/library/reading/goals/g8')
    expect(screen.getByText('Source monitor')).toBeInTheDocument()
  })

  it('excludes a Source for one follow only after confirmation, naming the change the page showed', async () => {
    const user = userEvent.setup({ delay: null })
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    await screen.findByText('Conference feed')
    await user.click(screen.getByRole('button', { name: 'Exclude' }))
    expect(informationCenterApi.setSourcePreference).not.toHaveBeenCalled()
    expect(screen.getByText(/Other follows of this Source are not changed/)).toBeInTheDocument()
    await user.type(screen.getByLabelText(/Reason/), 'Too noisy')
    await user.click(screen.getByRole('button', { name: 'Exclude' }))
    await waitFor(() => expect(informationCenterApi.setSourcePreference).toHaveBeenCalledWith('personal', 'g1',
      { source_connection_id: 's1', preference: 'excluded', expected_change_id: 'c0', reason: 'Too noisy' }, expect.any(String)))
    await waitFor(() => expect(informationCenterApi.sources).toHaveBeenCalledTimes(2))
  })

  it('shows the Agent’s reason in the history and undoes the latest change; a stale page is told so', async () => {
    const user = userEvent.setup({ delay: null })
    const { ApiRequestError } = await import('../../../api/transport')
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    await screen.findByText('Conference feed')
    await user.click(screen.getByRole('button', { name: 'Show changes (1)' }))
    expect(screen.getByText(/The Agent changed No choice → Excluded for “Robotics”/)).toBeInTheDocument()
    expect(screen.getByText(/Duplicates another feed/)).toBeInTheDocument()
    vi.mocked(informationCenterApi.undoSourceChange).mockRejectedValueOnce(Object.assign(Object.create(ApiRequestError.prototype), { code: 'source_goal_source_change_superseded', message: 'x' }))
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone changed this in the meantime')
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(informationCenterApi.undoSourceChange).toHaveBeenLastCalledWith('personal', 'g1', 'c0'))
  })

  it('filters to Sources needing attention and drops the list when the read is refused', async () => {
    const user = userEvent.setup({ delay: null })
    render(<MemoryRouter><SourcesPanel /></MemoryRouter>)
    await screen.findByText('Conference feed')
    await user.type(screen.getByLabelText('Search Sources'), 'blog')
    expect(screen.queryByText('Conference feed')).toBeNull()
    expect(screen.getByText('Team blog')).toBeInTheDocument()
    vi.mocked(informationCenterApi.sources).mockRejectedValueOnce(new Error('403'))
    await user.click(screen.getByRole('button', { name: 'Reload All Sources' }))
    expect(await screen.findByText('This could not be read. Try again.')).toBeInTheDocument()
    expect(screen.queryByText('Team blog')).toBeNull()
  })
})
