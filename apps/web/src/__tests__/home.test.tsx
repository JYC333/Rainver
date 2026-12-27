import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'

// Factory is hoisted — define the mocks inline, then import the (mocked) module for assertions.
vi.mock('../api/client', () => ({
  meApi: {
    summary: vi.fn().mockResolvedValue({
      pending_proposals_count: 1, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 2,
      spaces: [
        { space_id: 'team-1', name: 'Acme Team', type: 'team', pending_proposals_count: 1, assigned_tasks_count: 0, recent_failed_runs_count: 0 },
      ],
    }),
    timeline: vi.fn().mockResolvedValue([]),
    tasks: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 }),
    pending: vi.fn().mockResolvedValue([
      { id: 'p1', space_id: 'team-1', proposal_type: 'memory_update', status: 'pending', urgency: 'normal', title: 'A team proposal', visibility: 'space_shared', created_by_user_id: null, created_at: '', updated_at: '' },
    ]),
  },
  homeApi: { summary: vi.fn() },
  spacesApi: { getRetrievalSettings: vi.fn().mockResolvedValue({ context_ops_review_mode: 'private_only', context_ops_scan_mode: 'admins' }) },
  informationDigestsApi: { reading: vi.fn().mockResolvedValue({items:[],total:0,next_cursor:null}) },
}))

const needsYou = vi.hoisted(() => ({ value: 0, items: [] as unknown[], error: null as string | null }))
vi.mock('../modules/agent_work/useAgentWorkList', async original => ({
  ...await original<typeof import('../modules/agent_work/useAgentWorkList')>(),
  useOptionalAgentWorkList: () => needsYou.error ? { page: null, error: needsYou.error } : ({ page: { items: needsYou.items, next_cursor: null, as_of: '2026-10-20T12:00:00Z', counts: { needs_you: needsYou.value, recently_finished: 0, working: 0, waiting: 0, idle: 0 } }, error: null }),
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: [
      { id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner', created_at: '', updated_at: '' },
      { id: 'team-1', name: 'Acme Team', type: 'team', role: 'member', created_at: '', updated_at: '' },
    ],
    personalSpaceId: 'personal-1',
    activeSpaceId: null,
    preferredSpaceId: 'personal-1',
  }),
}))
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'u1', display_name: 'Ada', email: 'a@x', avatar_url: null, default_space_id: 'personal-1', created_at: '', last_login_at: null } }),
}))

import { meApi, homeApi } from '../api/client'
import HomePage from '../modules/home/HomePage'
import i18n from '../i18n'
import { work } from '../modules/agent_work/fixtures.test-support'

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

function renderHome() {
  render(<MemoryRouter future={routerFuture}><HomePage /></MemoryRouter>)
}

async function waitForHomeData() {
  await screen.findAllByText('A team proposal')
}

describe('HomePage (user-scoped Today Command Center)', () => {
  it('reads the /me aggregate, never the space-scoped Space Today endpoint', async () => {
    renderHome()
    await waitForHomeData()

    expect(meApi.summary).toHaveBeenCalled()
    expect(homeApi.summary).not.toHaveBeenCalled()
  })

  it('does not retain the hardcoded Personal Assistant chat entry', async () => {
    renderHome()
    await waitForHomeData()

    expect(screen.queryByText('Personal Assistant')).toBeNull()
    expect(screen.queryByText(/DirectChat/i)).toBeNull()
  })

  it('labels cross-space aggregated items with a source Space badge', async () => {
    renderHome()

    expect((await screen.findAllByText('A team proposal')).length).toBeGreaterThan(0)
    expect((await screen.findAllByText('Acme Team')).length).toBeGreaterThan(0)
  })

  it('counts the work that needs the person, never single failed executions', async () => {
    needsYou.value = 4
    vi.mocked(meApi.summary).mockResolvedValueOnce({
      pending_proposals_count: 1, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 2,
      spaces: [
        { space_id: 'personal-1', name: 'My Personal', type: 'personal', pending_proposals_count: 0, assigned_tasks_count: 0, recent_failed_runs_count: 2 },
        { space_id: 'team-1', name: 'Acme Team', type: 'team', pending_proposals_count: 1, assigned_tasks_count: 0, recent_failed_runs_count: 3 },
      ],
    } as never)
    renderHome()
    await waitForHomeData()

    expect(screen.getByRole('button', { name: /Agent work needing you/ })).toHaveTextContent('4')
    expect(document.body.textContent).not.toMatch(/\bruns?\b/i)
    needsYou.value = 0
  })

  it('gives a Space that only has work needing the person its own entry there', async () => {
    needsYou.value = 3
    needsYou.items = [work({ space_id: 'personal-1', group: 'needs_you' })]
    function Where() { const { pathname, search } = useLocation(); return <p data-testid="where">{pathname + search}</p> }
    const { container } = render(<MemoryRouter future={routerFuture}><HomePage /><Where /></MemoryRouter>)
    await waitForHomeData()
    const personal = container.querySelector<HTMLElement>('[data-space-rollup="personal-1"]')!
    // Each kind of entry names itself and opens its own list; kinds with nothing are not offered.
    expect(within(personal).getAllByRole('button')).toHaveLength(1)
    expect(container.querySelector('[data-space-rollup="team-1"]')).toHaveTextContent('1')
    // Two more are waiting than the loaded rows can place: said, not attributed to a Space.
    expect(screen.getByRole('button', { name: /2 more/ })).toBeVisible()
    fireEvent.click(within(personal).getByRole('button'))
    expect(screen.getByTestId('where')).toHaveTextContent('/agent-work?space=personal-1')
    needsYou.value = 0; needsYou.items = []
  })

  it('opens its totals over all Spaces, and asks which Space only for what one Space has alone', async () => {
    function Where() { const { pathname, search } = useLocation(); return <p data-testid="where">{pathname + search}</p> }
    render(<MemoryRouter future={routerFuture}><HomePage /><Where /></MemoryRouter>)
    await waitForHomeData()
    const go = (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); return screen.getByTestId('where').textContent }
    expect(go(/Proposals waiting/i)).toBe('/proposals')
    expect(go(/^Briefs/i)).toBe('/artifacts')
    expect(go(/^Maintenance scans/i)).toBe('/automations')
    expect(go(/^Source governance/i)).toBe('/choose-space?to=%2Fsources')
    // Only the person's own Space offers Context Health, so there is nothing to choose.
    expect(go(/^Context health/i)).toBe('/spaces/personal-1/context-ops')
  })

  it('says so when it cannot tell which Space has work waiting', async () => {
    needsYou.error = 'server'
    const { container } = render(<MemoryRouter future={routerFuture}><HomePage /></MemoryRouter>)
    await waitForHomeData()
    expect(screen.getByText(i18n.t('home.space_work_unknown'))).toBeVisible()
    expect(container.querySelector('[data-space-rollup="team-1"]')).not.toBeNull()
    needsYou.error = null
  })

  it('keeps the aside sections in the page so a stacked narrow layout still has them', async () => {
    const { container } = render(<MemoryRouter future={routerFuture}><HomePage /></MemoryRouter>)
    await waitForHomeData()

    expect(container.querySelector('.page-dashboard')).toBeTruthy()
    expect(screen.getByText('Needs attention')).toBeInTheDocument()
    expect(screen.getByText('Pending review')).toBeInTheDocument()
    expect(screen.getByText('Your tasks')).toBeInTheDocument()
  })
})
