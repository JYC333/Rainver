import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAttentionApi, ApiRequestError, projectsApi, sessionsApi } from '../../api/client'
import i18n from '../../i18n'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { ConversationTree, RecentConversations } from './ConversationTree'
import { deferred, page, statusPage } from './fixtures.test-support'
import { stopWatching, watchPictures } from './pictures.test-support'

/**
 * Recent is one list over every Space the person is in, and each Space answers
 * for itself: soon, late, not at all or with a refusal
 * (`.agent/modules/agent-attention.md`, "Left column views and the
 * conversation directory"). Watched through whole changes: a row that vanishes
 * for a moment, or one put in above what is being read, is a picture too many.
 */
const reader = vi.hoisted(() => ({ userId: 'user', activeSpaceId: null, preferredSpaceId: 'home', spacesError: null, reloadSpaces: () => {},
  spaces: [] as { id: string; name: string; type: string; role: string }[] }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => reader }))
vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(),
  agentAttentionApi: { list: vi.fn(), stream: vi.fn(), snapshot: vi.fn(), conversationStatuses: vi.fn(), recordViews: vi.fn() },
  sessionsApi: { recent: vi.fn(), list: vi.fn() }, projectsApi: { list: vi.fn(), conversations: vi.fn() } }))

const HOME = { id: 'home', name: 'Home', type: 'personal', role: 'owner' }, TEAM = { id: 'team', name: 'Team', type: 'team', role: 'member' }, LAB = { id: 'lab', name: 'Lab', type: 'team', role: 'member' }
const busy = () => new ApiRequestError('busy', 503), refused = () => new ApiRequestError('gone', 403)

/** Every Space's own list, newest first, read when it is asked for and answered when the test lets it. */
const lists = new Map<string, { title: string; at: string }[]>()
const says = (space: string, ...rows: [title: string, at: string][]) => lists.set(space, rows.map(([title, at]) => ({ title, at: `2026-10-20T${at}Z` })))
/** What a Space's route does instead of answering at once. */
const instead = new Map<string, () => Promise<void>>()
const fails = (space: string, error: () => Error) => instead.set(space, async () => { throw error() })
const holds = (space: string) => { const gate = deferred<void>(); instead.set(space, () => gate.promise); return () => act(async () => { instead.delete(space); gate.resolve(); await vi.advanceTimersByTimeAsync(0) }) }
const answers = (space: string) => instead.delete(space)
/** Spaces whose list is another one each time a page of it is asked for. */
const unsteady = new Set<string>()
/** The Spaces asked since the last look, each with the row it was asked from. */
let asked: string[] = []
const since = () => asked.splice(0)

const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const rows = () => [...document.querySelectorAll('[data-testid="recent"] [data-tree-row] [data-row-heading] > span:first-child')].map(title => title.textContent)
/** The rows in their order, and what the list says of those that are not there or may not be the latest. */
const picture = () => [rows().join(', ') || 'no rows', screen.queryByText('Loading…') && 'loading', ...screen.queryAllByRole('alert').map(alert => alert.querySelector('p')!.textContent),
  screen.queryByText(/no longer accessible/)?.textContent, screen.queryByText('No conversations yet.')?.textContent].filter(Boolean).join(' | ')
const watch = () => watchPictures(picture)
const LATE = 'Could not load the latest conversations in Team. Some may be missing or out of date.'

const nothing = () => {}
function List({ token, active }: { token: number; active: boolean }) {
  return <MemoryRouter><AgentAttentionProvider userId="user">
    <div data-testid="recent"><RecentConversations active={active} refreshToken={token} onOpenConversation={nothing} onOpenWork={nothing} /></div>
  </AgentAttentionProvider></MemoryRouter>
}
let view: ReturnType<typeof render>, token = 0
const open = async () => { view = render(<List token={token} active />); await pass() }
const refresh = async () => { view.rerender(<List token={++token} active />); await pass() }
const show = async (active: boolean) => { view.rerender(<List token={token} active={active} />); await pass() }

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-20T14:00:00Z') })
  localStorage.clear(); void i18n.changeLanguage('en')
  reader.userId = 'user'; reader.spaces = [HOME, TEAM, LAB]
  lists.clear(); instead.clear(); unsteady.clear(); asked = []; token = 0
  says('home', ['Plan', '12:00:00'], ['Notes', '09:00:00']); says('lab', ['Figures', '11:00:00']); says('team', ['Launch', '13:00:00'], ['Budget', '10:00:00'])
  vi.mocked(agentAttentionApi.stream).mockReset().mockImplementation(async (sink, options) => {
    sink({ type: 'attention.snapshot', seq: 1, version: 'v1', page: page([]), unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockRejectedValue(new Error('unused'))
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(async () => page([]))
  vi.mocked(agentAttentionApi.conversationStatuses).mockReset().mockImplementation(async keys => statusPage(keys, []))
  vi.mocked(projectsApi.list).mockReset().mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
  vi.mocked(sessionsApi.recent).mockReset().mockImplementation(async ({ offset, limit }, { spaceId }) => {
    asked.push(offset ? `${spaceId} from ${offset}` : spaceId!)
    const all = (lists.get(spaceId!) ?? []).map(({ title, at }) => ({ id: title, title, activity: at, room_id: `room-${spaceId}`, project_id: `project-${spaceId}`, project_name: 'Project', agent_id: null }))
    await instead.get(spaceId!)?.()
    return { space_id: spaceId!, user_id: reader.userId, items: unsteady.has(spaceId!) ? [] : all.slice(offset, offset + limit), total: all.length, list_version: JSON.stringify(all) }
  })
})
afterEach(() => { stopWatching(); cleanup(); vi.useRealTimers() })

describe('a slow Space', () => {
  it('holds back nobody else’s conversations, and its own take their place when it answers', async () => {
    const release = holds('team')
    await open()
    const seen = watch()
    expect(picture()).toBe('Plan, Figures, Notes | loading')
    await release()
    expect(seen).toEqual(['Plan, Figures, Notes | loading', 'Launch, Plan, Figures, Budget, Notes'])
  })

  it('leaves the others free to follow a refresh, and catches up with every one it missed in a single read', async () => {
    await open()
    const release = holds('team')
    await refresh(); since()
    const seen = watch()
    says('lab', ['Tables', '13:30:00'], ['Figures', '11:00:00'])
    await refresh()
    says('team', ['Review', '13:45:00'], ['Launch', '13:00:00'], ['Budget', '10:00:00'])
    await refresh()
    expect(since().filter(space => space === 'team')).toEqual([])
    await release()
    expect(since()).toEqual(['team'])
    expect(seen).toEqual(['Launch, Plan, Figures, Budget, Notes', 'Tables, Launch, Plan, Figures, Budget, Notes', 'Review, Tables, Launch, Plan, Figures, Budget, Notes'])
  })

  it('does not make the list look empty before it has answered', async () => {
    reader.spaces = [HOME, TEAM]; says('home'); says('team')
    const release = holds('team')
    await open()
    const seen = watch()
    await release()
    expect(seen).toEqual(['no rows | loading', 'no rows | No conversations yet.'])
  })
})

describe('a Space that fails for a moment', () => {
  it('is left alone while the tab is hidden, and read once when the person returns', async () => {
    await open(); fails('team', busy); await refresh()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    since()
    await pass(600_000); act(() => { fireEvent(window, new Event('online')) }); await pass(600_000)
    expect(since()).toEqual([])
    answers('team'); visibility.mockReturnValue('visible')
    act(() => { fireEvent(document, new Event('visibilitychange')); fireEvent(window, new Event('focus')) }); await pass()
    expect(since()).toEqual(['team'])
    visibility.mockRestore()
  })

  it('keeps its rows, is named, and is read again by itself, alone, until it answers', async () => {
    await open()
    const seen = watch()
    fails('team', busy)
    await refresh(); since()
    // After 5 s, then after 10 s more.
    await pass(4_999); expect(since()).toEqual([])
    await pass(1); expect(since()).toEqual(['team'])
    await pass(9_999); expect(since()).toEqual([])
    answers('team'); says('team', ['Review', '13:45:00'], ['Launch', '13:00:00'])
    await pass(1); expect(since()).toEqual(['team'])
    await pass(600_000); expect(since()).toEqual([])
    const kept = 'Launch, Plan, Figures, Budget, Notes'
    expect(seen.filter(moment => !moment.includes('loading'))).toEqual([kept, `${kept} | ${LATE}`, 'Review, Launch, Plan, Figures, Notes'])
    expect(seen.filter(moment => !moment.startsWith(kept))).toEqual(['Review, Launch, Plan, Figures, Notes'])
  })

  it.each([['on Retry', () => fireEvent.click(screen.getByRole('button', { name: 'Try again' }))], ['when the connection is back', () => fireEvent(window, new Event('online'))]] as const)(
    'is asked again at once %s, and nobody else is', async (_when, again) => {
      fails('team', busy)
      await open(); since()
      expect(picture()).toBe(`Plan, Figures, Notes | ${LATE}`)
      answers('team')
      act(again); await pass()
      expect(since()).toEqual(['team'])
      expect(picture()).toBe('Launch, Plan, Figures, Budget, Notes')
    })

  it('is not mistaken for one without conversations', async () => {
    reader.spaces = [TEAM]
    fails('team', busy)
    await open()
    expect(picture()).toBe(`no rows | ${LATE}`)
  })

  it.each([['fails', () => fails('team', busy)], ['never holds still', () => { unsteady.add('team') }]] as const)('keeps its rows for whoever comes back to the list while it %s', async (_how, go) => {
    await open()
    const kept = 'Launch, Plan, Figures, Budget, Notes', seen = watch()
    go()
    await show(false)
    await show(true)
    expect(seen).toEqual([kept, `${kept} | ${LATE}`])
    answers('team'); unsteady.clear()
    await pass(5_000)
    expect(picture()).toBe(kept)
  })
})

describe('a Space that refuses', () => {
  it('loses its rows at once, whatever the others still do, and is asked about again only by a refresh', async () => {
    await open()
    const release = holds('home'), seen = watch()
    fails('team', refused)
    await refresh(); since()
    const without = 'Plan, Figures, Notes | Conversations in Team are no longer accessible.'
    expect(seen).toEqual(['Launch, Plan, Figures, Budget, Notes', without])
    await release()
    act(() => { fireEvent(window, new Event('online')) })
    await pass(600_000)
    expect(since()).toEqual([])
    expect(picture()).toBe(without)
    answers('team')
    await refresh()
    expect(picture()).toBe('Launch, Plan, Figures, Budget, Notes')
  })

  it('leaves nothing for the failure after it to show', async () => {
    await open()
    fails('team', refused)
    await refresh()
    fails('team', busy)
    await refresh()
    expect(picture()).toBe(`Plan, Figures, Notes | ${LATE}`)
  })

  it('is forgotten by the membership too: a Space left and joined again starts from nothing', async () => {
    await open()
    const seen = watch()
    reader.spaces = [HOME, LAB]; const release = holds('team')
    await refresh()
    expect(seen.at(-1)).toBe('Plan, Figures, Notes')
    reader.spaces = [HOME, TEAM, LAB]
    await refresh()
    expect(picture()).toBe('Plan, Figures, Notes | loading')
    await release()
    expect(picture()).toBe('Launch, Plan, Figures, Budget, Notes')
    expect(seen.slice(1, -1).some(moment => /Launch|Budget/.test(moment))).toBe(false)
  })
})

describe('Load more', () => {
  /** 25 conversations a Space, one a minute in turns: `H0` is the newest, then `T0`, `L0`, `H1`… */
  const fill = () => { for (const [space, letter, offset] of [['home', 'H', 2], ['team', 'T', 1], ['lab', 'L', 0]] as const) {
    says(space, ...Array.from({ length: 25 }, (_, i): [string, string] => { const minute = 720 - i * 3 + offset; return [`${letter}${i}`, `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00`] }))
  } }
  const inTurns = (count: number) => Array.from({ length: count }, (_, i) => `${'HTL'[i % 3]}${Math.floor(i / 3)}`).join(', ')
  const more = async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })); await pass() }

  it('only ever adds below what is on screen, whichever Space answers first', async () => {
    fill()
    await open()
    expect(picture()).toBe(inTurns(20))
    const releases = [holds('team'), holds('lab')], seen = watch()
    await more()
    for (const release of releases) await release()
    expect(seen.at(-1)).toBe(inTurns(40))
    for (const [index, moment] of seen.slice(1).entries()) expect(moment.startsWith(seen[index]!), moment).toBe(true)
  })

  it('goes on with the others when one fails, and puts its rows in when it answers', async () => {
    fill()
    await open(); since()
    fails('team', busy)
    await more()
    expect(since().sort()).toEqual(['home from 20', 'lab from 20', 'team from 20'])
    expect(picture()).toMatch(/^(H\d+|T\d+|L\d+)(, (H\d+|T\d+|L\d+)){39} \| Could not load the latest conversations in Team/)
    answers('team')
    await pass(5_000)
    expect(picture()).toBe(inTurns(40))
  })

  it('counts for a Space that was still being read when it was asked for', async () => {
    fill()
    const release = holds('team')
    await open()
    await more()
    await release()
    expect(picture()).toBe(inTurns(40))
  })
})

describe('the numbers beside the lists', () => {
  const failing = (status: number) => vi.mocked(agentAttentionApi.list).mockImplementation(async query => { if (query?.scope === 'all_visible') throw new ApiRequestError('busy', status); return page([]) })
  const Tree = ({ shown }: { shown: boolean }) => <MemoryRouter><AgentAttentionProvider userId="user">{shown && <ConversationTree active refreshToken={0} onOpenConversation={nothing} onOpenWork={nothing} />}</AgentAttentionProvider></MemoryRouter>
  const notice = () => screen.queryByRole('status')?.textContent

  it('are no part of Recent: when they cannot be read, its conversations are still the latest', async () => {
    failing(503)
    await open()
    expect(picture()).toBe('Launch, Plan, Figures, Budget, Notes')
  })

  it('are called out of date only while there are any to show', async () => {
    failing(503)
    render(<Tree shown />); await pass()
    expect(notice()).toBe('Conversation status is unavailable right now; the lists still load.')
    vi.mocked(agentAttentionApi.list).mockImplementation(async () => page([]))
    await pass(5_000)
    expect(notice()).toBeUndefined()
    failing(503)
    await act(async () => { fireEvent(window, new Event('offline')); fireEvent(window, new Event('online')) }); await pass(60_000)
    expect(notice()).toBe('Conversation status may be out of date; it is checked again automatically.')
  })
})
