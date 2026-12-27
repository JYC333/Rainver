import { beforeEach, describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

vi.mock('../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }))
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'u1', display_name: 'Ada', email: 'a@x', avatar_url: null, default_space_id: 'personal-1', created_at: '', last_login_at: null }, logout: vi.fn() }),
}))
const membership = vi.hoisted(() => {
  const personal = { id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner' }
  return {
    personal,
    team: { id: 'team-1', name: 'Research Team', type: 'team', role: 'member' },
    spaces: [personal],
  }
})
vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    spaces: membership.spaces,
    spacesLoading: false,
    spacesError: null,
    personalSpaceId: 'personal-1',
    // The Space is the address's, as in the real provider: outside one there is none.
    activeSpaceId: /^\/spaces\/([^/]+)/.exec(useLocation().pathname)?.[1] ?? null,
    preferredSpaceId: 'personal-1',
  }),
}))

vi.mock('../api/client', async original => ({
  ...await original<typeof import('../api/client')>(),
  agentAttentionApi: { stream: vi.fn(), snapshot: vi.fn(), list: vi.fn() },
  pluginsApi: { effectiveBySpace: vi.fn() },
  proposalsApi: { list: vi.fn() },
  allSpacesApi: { list: vi.fn(), reading: vi.fn() },
}))
import { ApiRequestError, agentAttentionApi, allSpacesApi, pluginsApi, proposalsApi } from '../api/client'
import type { AgentAttentionStreamFrame } from '@rainver/protocol'
import { SpaceLink } from '../core/spaceNav'
import Shell from '../core/Shell'
import { REVIEW_ATTENTION_CHANGED_EVENT } from '../core/reviewAttention'
import { TooltipProvider } from '../components/ui/tooltip'

beforeEach(() => {
  membership.spaces = [membership.personal]
  vi.mocked(proposalsApi.list).mockReset().mockResolvedValue({ items: [], limit: 1, offset: 0, total: 3 })
  vi.mocked(allSpacesApi.list).mockReset().mockResolvedValue({ items: [], limit: 1, offset: 0, total: 0, has_more: false, spaces: [] })
  vi.mocked(pluginsApi.effectiveBySpace).mockReset().mockResolvedValue({ spaces: [] })
  vi.mocked(agentAttentionApi.stream).mockClear().mockImplementation(async (_sink, options) => {
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
})

const routerFuture = { v7_relativeSplatPath: true, v7_startTransition: true } as const

describe('Shell scene sidebar collapse', () => {
  it('labels the security child and keeps its Settings parent available', () => {
    render(<MemoryRouter initialEntries={['/settings/security']} future={routerFuture}><Shell /></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'Account security' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to Settings' })).toHaveAttribute('href', '/settings')
    expect(screen.getByRole('button', { name: 'Account menu for Ada' })).toHaveAttribute('aria-current', 'true')
  })
  beforeEach(() => {
    localStorage.clear()
  })

  // Uses the Agents scene: Knowledge intentionally has no scene sidebar (it switches
  // sections via an in-header breadcrumb), so this generic collapse behaviour is
  // exercised against a module that still owns a scene.
  it('shows a visible expand handle in the header when the scene sidebar is collapsed', () => {
    localStorage.setItem('rainver:scene-collapsed', JSON.stringify({ agents: true }))
    render(<MemoryRouter initialEntries={['/spaces/personal-1/agents']} future={routerFuture}><Shell /></MemoryRouter>)

    // Expand handle visible in the header, labelled with the scene title (e.g. "☰ Agents").
    const handle = screen.getByRole('button', { name: 'Show sidebar' })
    expect(handle).toBeInTheDocument()
    expect(handle).toHaveTextContent('Agents')

    // The full sidebar is collapsed (not rendered).
    expect(screen.queryByLabelText('Agents navigation')).toBeNull()
  })

  it('renders the scene sidebar when not collapsed', () => {
    render(<MemoryRouter initialEntries={['/spaces/personal-1/agents']} future={routerFuture}><Shell /></MemoryRouter>)
    expect(screen.getByLabelText('Agents navigation')).toBeInTheDocument()
  })

  it('keeps the Agents scene on user-scoped My Agents, linking its lists over all Spaces and the rest to the one Space there is', () => {
    render(<MemoryRouter initialEntries={['/my-agents']} future={routerFuture}><Shell /></MemoryRouter>)
    const sidebar = screen.getByLabelText('Agents navigation')
    expect(within(sidebar).getByRole('link', { name: 'My agents' })).toHaveAttribute('href', '/my-agents')
    expect(within(sidebar).getByRole('link', { name: 'My agents' })).toHaveAttribute('aria-current', 'page')
    for (const [name, href] of [['Chat history', '/sessions'], ['Plans', '/plans'], ['Skills', '/spaces/personal-1/skills']]) {
      expect(within(sidebar).getByRole('link', { name })).toHaveAttribute('href', href)
    }
    expect(within(sidebar).queryByRole('link', { name: 'Runs' })).not.toBeInTheDocument()
    expect(within(sidebar).queryByRole('link', { name: 'Automations' })).not.toBeInTheDocument()
  })

  it.each(['/automations', '/automations/', '/automations/detail'])('keeps %s independent of the Agents scene on desktop and phone', path => {
    render(<MemoryRouter initialEntries={[`/spaces/personal-1${path}`]} future={routerFuture}><Shell /></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'Automations' })).toBeVisible()
    expect(screen.queryByLabelText('Agents navigation')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Chat history' })).not.toBeInTheDocument()
  })

  it('keeps Home-scope pages other than My Agents without a scene', () => {
    render(<MemoryRouter initialEntries={['/home']} future={routerFuture}><Shell /></MemoryRouter>)
    expect(screen.queryByLabelText('Agents navigation')).toBeNull()
  })

  it('renders Library item type routes and digests in the scene sidebar', () => {
    render(<MemoryRouter initialEntries={['/spaces/personal-1/library/items/pdfs']} future={routerFuture}><Shell /></MemoryRouter>)

    const sidebar = screen.getByLabelText('Reading navigation')
    expect(within(sidebar).getByRole('link', { name: 'By type' })).toHaveAttribute('href', '/spaces/personal-1/library/items')
    expect(within(sidebar).getByRole('link', { name: 'Articles' })).toHaveAttribute('href', '/spaces/personal-1/library/items/articles')
    expect(within(sidebar).getByRole('link', { name: 'Podcasts' })).toHaveAttribute('href', '/spaces/personal-1/library/items/podcasts')
    const pdfsLink = within(sidebar).getByRole('link', { name: 'PDFs' })
    expect(pdfsLink).toHaveAttribute('href', '/spaces/personal-1/library/items/pdfs')
    expect(pdfsLink).toHaveAttribute('aria-current', 'page')
    expect(within(sidebar).getByRole('link', { name: 'Daily editions' })).toHaveAttribute('href', '/spaces/personal-1/library/digests')
  })
})

describe('Shell mobile tab bar', () => {
  it('lists Home, Agent Work, Inbox, Projects and More with secondary destinations in More', () => {
    render(<MemoryRouter initialEntries={['/home']} future={routerFuture}><Shell /></MemoryRouter>)

    const tabs = screen.getByRole('navigation', { name: 'Primary' })
    expect(within(tabs).getByRole('link', { name: 'Home' })).toBeInTheDocument()
    expect(within(tabs).getByRole('link', { name: 'Chats' })).toHaveTextContent('Chats')
    expect(within(tabs).getByRole('link', { name: 'Projects' })).toHaveAttribute('href', '/projects')
    expect(within(tabs).getByRole('link', { name: 'Inbox' })).toBeInTheDocument()
    fireEvent.click(within(tabs).getByRole('button', { name: 'More' }))
    const more = screen.getByRole('dialog')
    for (const name of ['Reading', 'Review', 'Tasks', 'Command Center', 'Automations']) {
      expect(within(more).getByRole('link', { name })).toBeInTheDocument()
    }
    expect(within(tabs).queryByRole('link', { name: 'Command Center', hidden: true })).toBeNull()
  })
})


it('keeps one account aggregate stream across navigation and updates the Agent Work rail badge', () => {
  render(<MemoryRouter initialEntries={['/home']} future={routerFuture}><Shell /></MemoryRouter>)
  const callback = vi.mocked(agentAttentionApi.stream).mock.calls[0]![0]
  const frame: AgentAttentionStreamFrame = { type: 'attention.snapshot', seq: 1, version: 'source-revision', unread_count: 42, notices: [], page: {
    items: [], next_cursor: null, counts: { needs_you: 3, recently_finished: 0, working: 0, waiting: 0, idle: 0 }, as_of: '2026-10-21T00:00:00Z',
  } }
  act(() => callback(frame))
  const link = within(screen.getByRole('navigation', { name: 'Global navigation' })).getByRole('link', { name: /Conversations/ })
  const mobileLink = within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('link', { name: 'Chats' })
  expect(within(mobileLink).getByRole('status', { name: /3 need you.*42 unread/ })).toBeEmptyDOMElement()
  expect(within(link).getByRole('status', { name: /3 need you.*42 unread/ })).toBeVisible()
  fireEvent.click(link)
  expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1)
})

it.each(['/agent-work', '/information/'])('withholds the removed Space on %s until the person chooses again', async path => {
  function Destination() {
    const { pathname, search } = useLocation()
    return <p>{pathname + search}</p>
  }
  const shell = () => <MemoryRouter initialEntries={[`${path}?space=team-1`]} future={routerFuture}>
    <TooltipProvider>
      <Routes><Route element={<Shell />}><Route path="*" element={<Destination />} /></Route></Routes>
    </TooltipProvider>
  </MemoryRouter>
  membership.spaces = [membership.personal, membership.team]
  const view = render(shell())
  const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
  await rail.findByRole('status', { name: '3 reviews waiting' })
  expect(rail.getByRole('link', { name: 'Inbox' })).toHaveAttribute('href', '/spaces/team-1/activity')
  expect(proposalsApi.list).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ spaceId: 'team-1' }))

  vi.mocked(proposalsApi.list).mockClear()
  membership.spaces = [membership.personal]
  view.rerender(shell())
  expect(screen.getByRole('alert')).toHaveTextContent('This space is unavailable.')
  expect(screen.queryByText(`${path}?space=team-1`)).not.toBeInTheDocument()
  expect(rail.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/home')
  for (const name of ['Inbox', 'Projects', 'Conversations', 'Information', 'Reading']) {
    expect(rail.queryByRole('link', { name })).not.toBeInTheDocument()
  }
  expect(rail.queryByRole('status', { name: '3 reviews waiting' })).not.toBeInTheDocument()
  await waitFor(() => expect(pluginsApi.effectiveBySpace).toHaveBeenCalled())
  expect(proposalsApi.list).not.toHaveBeenCalled()
  if (path.startsWith('/information')) {
    const scene = within(screen.getByLabelText('Information navigation'))
    expect(scene.getByText('Source settings')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getAllByText('Source settings').every(item => item.getAttribute('aria-disabled') === 'true')).toBe(true)
  }

  const user = userEvent.setup({ delay: null })
  await user.click(screen.getByRole('button', { name: 'Switch space' }))
  expect(screen.getByRole('menuitem', { name: 'All spaces' })).not.toHaveAttribute('aria-current')
  await user.click(screen.getByRole('menuitem', { name: /My Personal/ }))
  expect(await screen.findByText(`${path.replace(/\/$/, '')}?space=personal-1`)).toBeInTheDocument()
  expect(rail.getByRole('link', { name: 'Inbox' })).toHaveAttribute('href', '/spaces/personal-1/activity')
  expect(await rail.findByRole('status', { name: '3 reviews waiting' })).toBeInTheDocument()
})


describe('Reading scene view selection', () => {
  it.each(['read','all'])('selects only the requested %s view on desktop and mobile', view => {
    render(<MemoryRouter initialEntries={[`/spaces/personal-1/library/reading?view=${view}`]} future={routerFuture}><Shell /></MemoryRouter>)
    const sidebar=screen.getByLabelText('Reading navigation')
    const expected=view==='read'?'Read':'All material'
    expect(within(sidebar).getByRole('link',{name:expected})).toHaveAttribute('aria-current','page')
    expect(within(sidebar).getByRole('link',{name:'To read'})).not.toHaveAttribute('aria-current')
  })
})

describe('Review badge scope', () => {
  const badge = (count: number) => within(screen.getByRole('navigation', { name: 'Global navigation' })).findByRole('status', { name: `${count} reviews waiting` })

  it('counts every Space over all Spaces, and shows a count missing a Space only as a lower bound until it answers', async () => {
    membership.spaces = [membership.personal, membership.team]
    const page = (total: number, status: 'ok' | 'failed' = 'ok') => ({ items: [], limit: 1, offset: 0, total, has_more: false,
      spaces: [{ space_id: 'personal-1', status: 'ok' as const, total: 1 }, { space_id: 'team-1', status, total: status === 'ok' ? total - 1 : null }] })
    vi.mocked(allSpacesApi.list).mockResolvedValue(page(5))
    render(<MemoryRouter initialEntries={['/tasks']} future={routerFuture}><Shell /></MemoryRouter>)
    expect(await badge(5)).toBeVisible()
    expect(allSpacesApi.list).toHaveBeenLastCalledWith('proposals', { status: 'pending', limit: 1 }, expect.anything())
    expect(proposalsApi.list).not.toHaveBeenCalled()

    vi.mocked(allSpacesApi.list).mockResolvedValue(page(1, 'failed'))
    await act(async () => { window.dispatchEvent(new Event(REVIEW_ATTENTION_CHANGED_EVENT)) })
    const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
    expect(rail.getByRole('status', { name: 'At least 1 review waiting; some spaces could not be read' })).toBeVisible()
    expect(rail.queryByRole('status', { name: /^5 / })).not.toBeInTheDocument()

    vi.mocked(allSpacesApi.list).mockResolvedValue(page(4))
    await act(async () => { window.dispatchEvent(new Event(REVIEW_ATTENTION_CHANGED_EVENT)) })
    expect(await badge(4)).toBeVisible()
  })

  it('does not pass a first incomplete answer for none or for an exact number', async () => {
    localStorage.setItem('rainver:rail-expanded', 'true')
    const answer = (total: number, status: 'ok' | 'failed') => ({ items: [], limit: 1, offset: 0, total, has_more: false,
      spaces: [{ space_id: 'personal-1', status: 'ok' as const, total }, { space_id: 'team-1', status, total: status === 'ok' ? 0 : null }] })
    membership.spaces = [membership.personal, membership.team]
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(0, 'failed'))
    render(<MemoryRouter initialEntries={['/tasks']} future={routerFuture}><Shell /></MemoryRouter>)
    const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
    const refresh = () => act(async () => { window.dispatchEvent(new Event(REVIEW_ATTENTION_CHANGED_EVENT)) })
    expect(await rail.findByRole('status', { name: 'Pending reviews could not be fully counted, so some may be waiting' })).toHaveTextContent(/^\?$/)
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(3, 'failed'))
    await refresh()
    expect(rail.getByRole('status', { name: /^At least 3 reviews/ })).toHaveTextContent(/^3\+$/)
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(3, 'ok'))
    await refresh()
    expect(await badge(3)).toHaveTextContent(/^3$/)
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(0, 'ok'))
    await refresh()
    expect(rail.queryByRole('status', { name: /review/ })).not.toBeInTheDocument()
  })

  it('reads nothing over all Spaces in a hidden tab, and once on return, which an earlier slow answer does not undo', async () => {
    membership.spaces = [membership.personal, membership.team]
    const answer = (total: number) => ({ items: [], limit: 1, offset: 0, total, has_more: false,
      spaces: [{ space_id: 'personal-1', status: 'ok' as const, total }, { space_id: 'team-1', status: 'ok' as const, total: 0 }] })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.useFakeTimers()
    try {
      let late!: (page: ReturnType<typeof answer>) => void
      vi.mocked(allSpacesApi.list).mockReturnValueOnce(new Promise(resolve => { late = resolve })).mockResolvedValue(answer(2))
      render(<MemoryRouter initialEntries={['/tasks']} future={routerFuture}><Shell /></MemoryRouter>)
      const reads = () => vi.mocked(allSpacesApi.list).mock.calls.length
      expect(reads()).toBe(1)
      visibility.mockReturnValue('hidden')
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(reads()).toBe(1)
      visibility.mockReturnValue('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(reads()).toBe(2)
      await act(async () => { late(answer(5)) })
      const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
      expect(rail.getAllByRole('status', { name: /review/ })).toEqual([rail.getByRole('status', { name: '2 reviews waiting' })])
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it.each(['one Space', 'all Spaces'])('counts the reviews of %s again on return, though a periodic read from before never ended, and keeps that count', async where => {
    membership.spaces = [membership.personal, membership.team]
    const all = where === 'all Spaces'
    const answer = (total: number) => ({ items: [], limit: 1, offset: 0, total, has_more: false,
      ...(all ? { spaces: [{ space_id: 'personal-1', status: 'ok' as const, total }, { space_id: 'team-1', status: 'ok' as const, total: 0 }] } : {}) }) as never
    const read = vi.mocked(all ? allSpacesApi.list : proposalsApi.list) as unknown as ReturnType<typeof vi.fn>
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const turn = (state: 'visible' | 'hidden') => act(async () => { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) })
    vi.useFakeTimers()
    try {
      let late!: (page: never) => void
      read.mockReset()
      read.mockResolvedValueOnce(answer(1)).mockReturnValueOnce(new Promise(resolve => { late = resolve })).mockResolvedValue(answer(2))
      render(<MemoryRouter initialEntries={[all ? '/tasks' : '/spaces/team-1/tasks']} future={routerFuture}><TooltipProvider><Shell /></TooltipProvider></MemoryRouter>)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const count = () => within(screen.getByRole('navigation', { name: 'Global navigation' })).getAllByRole('status', { name: /review/ }).map(badge => badge.getAttribute('aria-label') ?? badge.textContent)
      const first = count()
      const before = read.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(read).toHaveBeenCalledTimes(before + 1)
      await turn('hidden')
      await turn('visible')
      expect(read).toHaveBeenCalledTimes(before + 2)
      const returned = count()
      expect(returned).toHaveLength(1)
      expect(returned).not.toEqual(first)
      await act(async () => { late(answer(5)) })
      expect(count()).toEqual(returned)
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it('gives up an exact number once no Space answers, shows none after a refusal, and takes a new one', async () => {
    membership.spaces = [membership.personal, membership.team]
    const answer = (total: number) => ({ items: [], limit: 1, offset: 0, total, has_more: false,
      spaces: [{ space_id: 'personal-1', status: 'ok' as const, total }, { space_id: 'team-1', status: 'ok' as const, total: 0 }] })
    const refresh = () => act(async () => { window.dispatchEvent(new Event(REVIEW_ATTENTION_CHANGED_EVENT)) })
    const unknown = { name: 'Pending reviews could not be fully counted, so some may be waiting' }
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(5))
    render(<MemoryRouter initialEntries={['/tasks']} future={routerFuture}><Shell /></MemoryRouter>)
    const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
    expect(await badge(5)).toBeVisible()

    // A slow answer of an earlier refresh does not undo the later failure.
    let late!: (page: ReturnType<typeof answer>) => void
    vi.mocked(allSpacesApi.list).mockReturnValueOnce(new Promise(resolve => { late = resolve }))
    await refresh()
    vi.mocked(allSpacesApi.list).mockRejectedValue(new ApiRequestError('Unavailable', 503))
    await refresh()
    expect(rail.getByRole('status', unknown)).toBeVisible()
    await act(async () => { late(answer(5)) })
    expect(rail.getAllByRole('status', { name: /review/ })).toEqual([rail.getByRole('status', unknown)])

    vi.mocked(allSpacesApi.list).mockRejectedValue(new ApiRequestError('Refused', 403))
    await refresh()
    expect(rail.queryByRole('status', { name: /review/ })).not.toBeInTheDocument()
    vi.mocked(allSpacesApi.list).mockResolvedValue(answer(2))
    await refresh()
    expect(await badge(2)).toBeVisible()
  })

  it('says a Space in the address is unavailable instead of opening another', () => {
    render(<MemoryRouter initialEntries={['/spaces/team-1/tasks']} future={routerFuture}><Shell /></MemoryRouter>)
    expect(screen.getByRole('alert')).toHaveTextContent('This space is unavailable.')
    expect(proposalsApi.list).not.toHaveBeenCalled()
    expect(allSpacesApi.list).not.toHaveBeenCalled()
  })
})

describe('browsing across object pages', () => {
  function openList(path: string) {
    membership.spaces = [membership.personal, membership.team]
    render(<MemoryRouter initialEntries={[path]} future={routerFuture}>
      <TooltipProvider><Routes><Route element={<Shell />}><Route path="*" element={<>
        <Link to="/spaces/team-1/projects/p">Open project</Link>
        <SpaceLink to="/projects/p/rooms">Project room</SpaceLink>
        <SpaceLink to="/projects">List</SpaceLink>
        <SpaceLink to="/tasks" spaceId="team-1">Explicit team list</SpaceLink>
        <Link to="/spaces/missing/tasks/t">Unavailable task</Link>
      </>} /></Route></Routes></TooltipProvider>
    </MemoryRouter>)
  }

  it.each([
    ['/projects', '/projects', '/agent-work'],
    ['/spaces/team-1/projects', '/spaces/team-1/projects', '/agent-work?space=team-1'],
    ['/agent-work?space=personal-1', '/spaces/personal-1/projects', '/agent-work?space=personal-1'],
  ])('keeps the origin %s through nested tabs and targets the owning Space', async (start, list, conversations) => {
    openList(start)
    const link = (name: string) => screen.getByRole('link', { name })
    await userEvent.click(link('Open project'))
    expect(link('Project room')).toHaveAttribute('href', '/spaces/team-1/projects/p/rooms')
    await userEvent.click(link('Project room'))
    expect(link('List')).toHaveAttribute('href', list)
    expect(link('Explicit team list')).toHaveAttribute('href', '/spaces/team-1/tasks')
    const rail = within(screen.getByRole('navigation', { name: 'Global navigation' }))
    expect(rail.getByRole('link', { name: 'Conversations' })).toHaveAttribute('href', conversations)
    expect(rail.getByRole('link', { name: 'Projects' })).toHaveAttribute('href', list)
  })

  it('does not expose an unavailable detail when the list covered every Space', async () => {
    openList('/tasks')
    await userEvent.click(screen.getByRole('link', { name: 'Unavailable task' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This space is unavailable.')
    expect(screen.queryByRole('link', { name: 'Project room' })).toBeNull()
  })
})
