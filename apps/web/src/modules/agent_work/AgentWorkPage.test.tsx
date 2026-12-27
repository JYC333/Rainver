import { clearConversationPageCache, conversationPageCacheStats, conversationPageTicket, storeConversationPage } from '../../lib/conversationPageCache'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionStreamFrame, AgentWorkItem, ConversationStatusPage } from '@rainver/protocol'
import { agentAttentionApi, agentsApi, authorizationRequestsApi, projectsApi, roomsApi, runsApi, sessionsApi, ApiRequestError } from '../../api/client'
import { useConversationScope } from '../conversation/ConversationScope'
import { deferred, page, run, turn, work, workRun } from './fixtures.test-support'
import AgentWorkPage from './AgentWorkPage'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import i18n from '../../i18n'

vi.mock('../../api/client', async original => {
  const actual = await original<typeof import('../../api/client')>()
  return { ...actual, queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })), agentAttentionApi: { conversationStatuses: vi.fn(), list: vi.fn(), item: vi.fn(), setReadState: vi.fn(), recordViews: vi.fn(), stream: vi.fn(), snapshot: vi.fn() },
    runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(), authorizationRequests: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), abandon: vi.fn() },
    authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
    roomsApi: { get: vi.fn(), messages: vi.fn(async () => ({ items: [] })) },
    agentsApi: { get: vi.fn(), conversationBackends: vi.fn() },
    sessionsApi: { messages: vi.fn() },
    projectsApi: { ...actual.projectsApi, list: vi.fn() },
    runtimeContextApi: { retrievalSwitch: vi.fn(async () => ({ enabled: false })), setRetrievalSwitch: vi.fn() },
  }
})
const membership = vi.hoisted(() => {
  const standard = [{ id: 'space-a', name: 'A', type: 'team', role: 'member', created_at: '2026-01-05T12:00:00Z' }, { id: 'space-b', name: 'B', type: 'team', role: 'owner', created_at: '2026-02-05T12:00:00Z' }]
  return { standard, spaces: standard }
})
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: null, preferredSpaceId: 'space-a', spaces: membership.spaces }) }))
/** The conversation is a part of its own, whose code may not have downloaded. */
const part = vi.hoisted(() => ({ failure: undefined as Error | undefined }))
// Exercise the workbench's display contract independently of Room's own covered sender.
vi.mock('../conversation/ConversationSurface', () => ({ ConversationSurface: (props: { spaceId: string; pendingControls?: import('react').ReactNode; onMessagesDisplayed?: (ids: string[]) => void; onReadError?: (error: unknown) => void }) => {
  if (part.failure) throw part.failure
  const scope = useConversationScope()
  const [shown, setShown] = useState(false)
  useEffect(() => { if (shown) props.onMessagesDisplayed?.(['message-b']) }, [shown, props.onMessagesDisplayed])
  return <div data-testid="surface" data-space={scope.spaceId} data-prop-space={props.spaceId}>
    {props.pendingControls}
    <button onClick={() => setShown(true)}>Display reply</button>
    <button onClick={() => props.onReadError?.(new Error('read failed'))}>Fail reply</button>
    {shown && <p>Reply body</p>}<textarea aria-label="Reply editor" />
    {/* Keep these inside the page DOM but outside the detail DOM, so arrows
        exercise role/defaultPrevented guards rather than the detail exclusion. */}
    {createPortal(<>
      {['dialog', 'menu', 'listbox', 'option', 'menuitem'].map(role => <div key={role} role={role}>
        <button>Inline {role} action</button>
      </div>)}
      <button onKeyDown={event => event.preventDefault()}>Handled action</button>
    </>, document.querySelector('header')!)}
    {createPortal(<div role="menu"><button>Portal action</button></div>, document.body)}
    {createPortal(<button>Plain portal action</button>, document.body)}
  </div>
} }))
vi.mock('../conversation/ConversationExecutionPreflight', () => ({ ConversationExecutionPreflight: () => null }))

let streamSink: (frame: AgentAttentionStreamFrame) => void
function Probe() { const location = useLocation(); return <span data-testid="location">{location.pathname}</span> }
function pageAt(path = '/agent-work') { return <MemoryRouter initialEntries={[path]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}><AgentAttentionProvider userId="user"><AgentWorkPage /><Probe /></AgentAttentionProvider></MemoryRouter> }
function renderPage(path = '/agent-work') { return render(pageAt(path)) }
/** Pick an option in the shared Select: open the labelled trigger, then click the option. */
function choose(label: string, option: string) {
  const filters = screen.getByRole('button', { name: /Filters/ })
  if (filters.getAttribute('aria-expanded') === 'false') fireEvent.click(filters)
  fireEvent.click(screen.getByRole('button', { name: label }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}
function row(title = 'Build the report') { return screen.getByRole('button', { name: new RegExp(title) }) }
async function openRun() {
  fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
  await screen.findByRole('heading', { name: 'Build the report' })
}
/** Stays listed (as Idle) once read; a lone Run leaves the current list then. */
const taskWork = (overrides: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'task', source_id: 'task-b' }, ...overrides })
function roomWork(): AgentWorkItem {
  return work({ identity: { kind: 'session', source_id: 'session-b' }, operations: [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-b', room_id: 'room-b', agent_id: 'agent-b' }],
    read_states: [{ subject: { kind: 'message', schema_version: 1, message_id: 'message-b', revision: 'message-rev' }, unread: true, manual_unread: false, read_at: null, state_version: 2 }] })
}

it('shows a background supervisor decision beside its conversation and retries through the shared controls',async()=>{
 const source=roomWork()
 source.reasons=[{kind:'run_decision',run_id:'repair-run',responsible:{kind:'user',id:'user',display_name:'Ada'}}]
 vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
 vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
 vi.mocked(runsApi.get).mockResolvedValue(run({id:'repair-run',status:'waiting_for_review',owner_user_id:'user',error_json:{supervisor_review:true,error_code:'runtime_nonzero_exit'}}))
 vi.mocked(runsApi.resume).mockResolvedValue({} as never)
 renderPage()
 await openRun()
 expect(await screen.findByRole('textbox',{name:'Reply editor'})).toBeVisible()
 expect(await screen.findByText('Task needs your action')).toBeVisible()
 fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
 await waitFor(()=>expect(runsApi.resume).toHaveBeenCalledWith('repair-run',expect.objectContaining({spaceId:'space-b'})))
})
it.each(['answers', 'refuses'])('confirms a decision beside its conversation for a new role only once that role has been shown it: the Run read %s', async then => {
  const source = roomWork()
  source.reasons = [{ kind: 'run_decision', run_id: 'repair-run', responsible: { kind: 'user', id: 'user', display_name: 'Ada' } }]
  source.read_states = [{ subject: { kind: 'run_decision', schema_version: 1, run_id: 'repair-run', revision: 'waiting' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }]
  vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
  vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
  const paused = run({ id: 'repair-run', status: 'waiting_for_review', error_json: { supervisor_review: true } })
  vi.mocked(runsApi.get).mockResolvedValue(paused)
  vi.mocked(agentAttentionApi.setReadState).mockImplementationOnce((_input, options) => new Promise((_, reject) => { options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)) }))
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  const view = renderPage()
  await openRun()
  const retry = () => screen.queryByRole('button', { name: 'Try again' })
  await waitFor(() => expect(retry()).toBeVisible())
  await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
  const next = deferred<typeof paused>()
  vi.mocked(runsApi.get).mockReturnValue(next.promise)
  membership.spaces = membership.standard.map(space => ({ ...space, role: 'admin' }))
  view.rerender(pageAt())
  await settle()
  expect(retry()).toBeNull()
  expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1)
  await act(async () => { if (then === 'answers') next.resolve(paused); else next.reject(new ApiRequestError('gone', 404)) })
  await settle()
  if (then === 'answers') expect(retry()).toBeVisible()
  else expect(retry()).toBeNull()
  expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(then === 'answers' ? 2 : 1)
})
it.each(['shows', 'refuses'])('asks to have a Task state read for a new role only once the work was read with it, which %s it', async then => {
  const source = taskWork({ read_states: [{ subject: { kind: 'task', schema_version: 1, task_id: 'task-b', revision: 'done' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }] })
  vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
  vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
  vi.mocked(agentAttentionApi.setReadState).mockImplementationOnce((_input, options) => new Promise((_, reject) => { options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)) }))
  const view = renderPage()
  await openRun()
  await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
  const next = deferred<AgentWorkItem>()
  vi.mocked(agentAttentionApi.item).mockReturnValue(next.promise)
  const reads = vi.mocked(agentAttentionApi.item).mock.calls.length
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  membership.spaces = membership.standard.map(space => ({ ...space, role: 'admin' }))
  view.rerender(pageAt())
  await settle()
  expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1)
  expect(agentAttentionApi.item).toHaveBeenCalledTimes(reads + 1)
  await act(async () => { if (then === 'shows') next.resolve(source); else next.reject(new ApiRequestError('gone', 404)) })
  await settle()
  expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(then === 'shows' ? 2 : 1)
  if (then === 'refuses') expect(screen.queryByRole('region', { name: 'Result' })).toBeNull()
})
beforeEach(() => {
  clearConversationPageCache()
  localStorage.clear()
  vi.clearAllMocks()
  vi.mocked(agentAttentionApi.conversationStatuses).mockReset().mockRejectedValue(new Error('unavailable'))
  void i18n.changeLanguage('en')
  let initialStream = true
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (onFrame, options) => {
    streamSink = onFrame
    if (!initialStream) return new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
    initialStream = false
    const initial = await agentAttentionApi.list({ scope: 'mine', view: 'current', cursor: undefined }, options)
    if (!options?.signal?.aborted) onFrame({ type: 'attention.snapshot', seq: 1, version: 'initial', page: initial, unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new Error('snapshot unavailable'))
  vi.mocked(agentAttentionApi.recordViews).mockResolvedValue({ read_count: 0, read_states: [] })
  vi.mocked(agentAttentionApi.list).mockResolvedValue(page())
  vi.mocked(agentAttentionApi.item).mockImplementation(async target => work({ identity: { kind: target.kind, source_id: target.source_id } }))
  vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => ({ subject: input.subject, state_version: input.state_version + 1, unread: input.action === 'unread', manual_unread: input.action === 'unread', read_at: input.action === 'read' ? '2026-10-21T00:00:00Z' : null }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
  vi.mocked(runsApi.turn).mockResolvedValue(turn())
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
  vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: 'project-b' }, agent_members: [], viewer_can_write: true } as never)
  vi.mocked(agentsApi.get).mockResolvedValue({ id: 'agent-b', space_id: 'space-b', name: 'Agent B' } as never)
  vi.mocked(agentsApi.conversationBackends).mockResolvedValue({ options: [], binding: null } as never)
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  Element.prototype.scrollTo = vi.fn()
})
afterEach(() => { vi.restoreAllMocks(); membership.spaces = membership.standard; part.failure = undefined })

describe('Agent Work page', () => {
  it('restores the last conversation on re-entry even outside the current list', async () => {
    const source = roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    const first = renderPage()
    await openRun()
    first.unmount()
    vi.mocked(agentAttentionApi.item).mockClear()

    renderPage()
    act(() => streamSink({ type: 'attention.snapshot', seq: 1, version: 'reopened', page: page([]), unread_count: 0, notices: [] }))
    expect(await screen.findByTestId('surface')).toHaveAttribute('data-space', 'space-b')
    expect(screen.queryByRole('button', { name: /Build the report/ })).not.toBeInTheDocument()
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(1)
    vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('revoked', 404))
    act(() => streamSink({ type: 'attention.snapshot', seq: 2, version: 'revoked', page: page([]), unread_count: 0, notices: [] }))
    await waitFor(() => expect(screen.queryByTestId('surface')).not.toBeInTheDocument())
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(2)
  })

  it('rechecks a remembered item invalidated while its first read was pending', async () => {
    const source = roomWork()
    localStorage.setItem('rainver:agent-work:last-conversation:user', JSON.stringify({ identity: source.identity, spaceId: source.space_id }))
    const pending = deferred<AgentWorkItem>()
    vi.mocked(agentAttentionApi.item).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new ApiRequestError('revoked', 404))
    renderPage()
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(1))
    act(() => streamSink({ type: 'attention.snapshot', seq: 2, version: 'revoked', page: page([]), unread_count: 0, notices: [] }))
    await act(async () => pending.resolve(source))
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(2))
    expect(roomsApi.get).not.toHaveBeenCalled()
    expect(screen.queryByTestId('surface')).not.toBeInTheDocument()
  })

  it('falls back to the list when the remembered conversation is no longer accessible', async () => {
    const source = roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    const first = renderPage()
    await openRun()
    first.unmount()

    vi.mocked(agentAttentionApi.item).mockRejectedValue(new ApiRequestError('missing', 404))
    const second = renderPage()
    act(() => streamSink({ type: 'attention.snapshot', seq: 1, version: 'reopened', page: page([source]), unread_count: 0, notices: [] }))
    await waitFor(() => expect(localStorage.getItem('rainver:agent-work:last-conversation:user')).toBeNull())
    expect(await screen.findByRole('button', { name: /Build the report/ })).toBeVisible()
    expect(screen.queryByTestId('surface')).not.toBeInTheDocument()
    second.unmount()
    vi.mocked(agentAttentionApi.item).mockClear()
    renderPage()
    act(() => streamSink({ type: 'attention.snapshot', seq: 1, version: 'reopened', page: page([source]), unread_count: 0, notices: [] }))
    await screen.findByRole('button', { name: /Build the report/ })
    expect(agentAttentionApi.item).not.toHaveBeenCalled()
  })

  it('renders server groups, complete counts, reason and responsible actor; never auto-opens or reads', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({ group: 'needs_you', reasons: [{ kind: 'run_decision', run_id: 'run-b', responsible: { kind: 'user', id: 'user', display_name: 'Ada' } }] })], { counts: { needs_you: 103, recently_finished: 12, working: 8, waiting: 4, idle: 1 } }))
    renderPage()
    const group = await screen.findByRole('region', { name: 'Needs you' })
    expect(within(group).getByText('103')).toBeVisible()
    expect(within(group).getByText('Your decision is needed')).toBeVisible()
    expect(within(group).getByText(/Responsible: Ada/)).toBeVisible()
    expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent('8')
    expect(agentAttentionApi.item).not.toHaveBeenCalled()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('loads the server cursor and keeps complete totals', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work()], { next_cursor: 'server-cursor', counts: { needs_you: 0, recently_finished: 9, working: 0, waiting: 0, idle: 0 } }))
      .mockResolvedValueOnce(page([work({ title: 'Second item', work_key: 'opaque-2', identity: { kind: 'run', source_id: 'run-2' } })], { counts: { needs_you: 0, recently_finished: 9, working: 0, waiting: 0, idle: 0 } }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('button', { name: /Second item/ })).toBeVisible()
    expect(row()).toBeVisible()
    expect(agentAttentionApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'server-cursor', scope: 'mine' }), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(screen.getByRole('region', { name: 'Recently finished' })).toHaveTextContent('9')
  })
  it('refreshes the loaded window with fresh cursors and keeps rows, scroll and focus until it succeeds', async () => {
    const second = work({ title: 'Second item', work_key: 'second', identity: { kind: 'run', source_id: 'second-run' } })
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work()], { next_cursor: 'old-cursor' }))
      .mockResolvedValueOnce(page([second], { next_cursor: 'old-tail' }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    const secondRow = await screen.findByRole('button', { name: /Second item/ })
    secondRow.focus()
    const list = screen.getByRole('region', { name: 'Work list' })
    list.scrollTop = 240
    const pending = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work()], { next_cursor: 'fresh-cursor' }))
      .mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(agentAttentionApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'fresh-cursor' }), expect.any(Object)))
    expect(secondRow).toBeVisible()
    expect(secondRow).toHaveFocus()
    await act(async () => pending.resolve(page([second], { next_cursor: 'fresh-tail' })))
    expect(row('Second item')).toBe(secondRow)
    expect(secondRow).toHaveFocus()
    expect(list.scrollTop).toBe(240)
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ title: 'Third item', work_key: 'third' })]))
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('button', { name: /Third item/ })).toBeVisible()
    expect(agentAttentionApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'fresh-tail' }), expect.any(Object))
  })
  it('keeps the previous window when a later refresh page fails and resets the window on filter changes', async () => {
    const second = work({ title: 'Second item', work_key: 'second' })
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work()], { next_cursor: 'old-cursor' }))
      .mockResolvedValueOnce(page([second]))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await screen.findByRole('button', { name: /Second item/ })
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ title: 'Changed first' })], { next_cursor: 'fresh-cursor' }))
      .mockRejectedValueOnce(new TypeError('network'))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/may be out of date/)
    expect(row()).toBeVisible()
    expect(row('Second item')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Changed first/ })).not.toBeInTheDocument()
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ title: 'Filtered work' })], { next_cursor: 'filtered-cursor' }))
    choose('Space', 'B')
    expect(await screen.findByRole('button', { name: /Filtered work/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Second item/ })).not.toBeInTheDocument()
    expect(agentAttentionApi.list).toHaveBeenCalledTimes(5)
  })
  it('shows the Project and current activity without a separate participant list', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({
      project_name: 'Rainver Development',
      group: 'waiting',
      runs: [
        workRun({ run_id: 'live', agent_id: 'agent-a', agent_name: 'Codex', status: 'running' }),
        workRun({ run_id: 'held', agent_id: 'agent-b', agent_name: 'Claude', status: 'waiting_for_dependency' }),
        workRun({ run_id: 'past', agent_id: 'agent-c', agent_name: 'Antigravity', status: 'succeeded' }),
      ],
      reasons: [{ kind: 'resource', run_id: 'held', code: 'waiting_for_dependency', dependency_run_ids: ['live'] }],
    })]))
    renderPage()
    const card = await screen.findByRole('button', { name: /Build the report/ })
    expect(card).toHaveTextContent('Rainver Development')
    expect(card).not.toHaveTextContent(/Codex, Claude|Antigravity/)
    expect(card).toHaveTextContent('Running: Codex')
    // What runs is the row's activity; what waits behind it is in the work itself.
    expect(card).not.toHaveTextContent('Waiting: Claude')
    expect(within(card).getAllByRole('status')).toHaveLength(1)
    expect(within(card).getByRole('status', { name: 'Conversation running' })).toBeInTheDocument()
    expect(card).not.toHaveTextContent(/project-b|agent-a|Waiting for a resource/)
  })

  it.each([
    ['en', 45, false, /45 sec/], ['en', 90, false, /1.5 min/], ['en', 7200, false, /2 hr/],
    ['en', 59.5, false, /1 min/], ['en', 3540, false, /59 min/], ['en', 3596, false, /59.9 min/],
    ['en', 3597, false, /1 hr/], ['en', 3599, false, /1 hr/], ['zh-CN', 3599, false, /1\s*小时/],
    ['zh-CN', 7200, false, /2\s*小时/], ['en', 7200, true, /Shown members: 2 hr elapsed/],
  ] as const)('shows readable %s durations (%s seconds, partial=%s)', async (locale, seconds, partial, expected) => {
    await i18n.changeLanguage(locale)
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({ visible_run_count: partial ? 2 : 1,
      runs: [workRun({ started_at: new Date(Date.parse('2026-10-20T12:00:00Z') - seconds * 1000).toISOString() })] })]))
    renderPage()
    expect(await screen.findByRole('button', { name: /Build the report/ })).toHaveTextContent(expected)
  })
  it('shows duration from the earliest Run start through the server time for an open Run', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-10-20T22:00:00Z'))
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({
        visible_run_count: 2,
        runs: [
          workRun({ run_id: 'open', started_at: '2026-10-20T11:30:00Z', ended_at: null }),
          workRun({ run_id: 'finished', started_at: '2026-10-20T10:00:00Z', ended_at: '2026-10-20T11:00:00Z' }),
        ],
      })], { as_of: '2026-10-20T12:00:00Z' }))
      renderPage()
      expect(await screen.findByRole('button', { name: /Build the report/ })).toHaveTextContent(/(?<![\d.])2 hr · Last activity/)
    } finally {
      vi.useRealTimers()
    }
  })
  it('uses the readable duration in the opened result too', async () => {
    vi.mocked(runsApi.get).mockResolvedValue(run({ started_at: '2026-10-20T10:00:00Z' }))
    renderPage()
    await openRun()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(screen.getByRole('region', { name: 'Result' })).toHaveTextContent('2 hr')
  })
  it('gives a conversation the detail pane without a duplicate Run list or execution IDs', async () => {
    const source = { ...roomWork(), visible_run_count: 120, runs_next_cursor: 'older-executions' }
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    expect(await screen.findByRole('textbox', { name: 'Reply editor' })).toBeVisible()
    expect(screen.queryByRole('region', { name: /Runs/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Load more members/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Run run-b')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Display reply' }))
    expect(await screen.findByText('Reply body')).toBeVisible()
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(runsApi.turn).not.toHaveBeenCalled()
  })

  it('preserves selection, existing content and input focus during an explicit refresh', async () => {
    const source = roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const editor = await screen.findByRole('textbox', { name: 'Reply editor' })
    editor.focus()
    fireEvent.change(editor, { target: { value: 'my unsent reply' } })
    const pending = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByRole('heading', { name: 'Build the report' })).toBeVisible()
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('my unsent reply')
    await act(async () => pending.resolve(page([work({ title: 'New top', work_key: 'new' }), source])))
    expect(editor.isConnected).toBe(true)
    expect(editor).toHaveFocus()
    expect(screen.getByRole('heading', { name: 'Build the report' })).toBeVisible()
  })
  it.each(['offline event', 'network failure', 'read failure'] as const)('preserves the mounted detail, draft and focus through %s and online recovery', async failure => {
    const source = roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const editor = await screen.findByRole('textbox', { name: 'Reply editor' })
    fireEvent.click(screen.getByRole('button', { name: 'Display reply' }))
    expect(screen.getByText('Reply body')).toBeVisible()
    editor.focus()
    fireEvent.change(editor, { target: { value: 'unsaved draft at disconnect' } })
    const next = { ...source, read_states: [{ ...source.read_states[0]!, subject: { ...source.read_states[0]!.subject, revision: 'recovered-revision' }, state_version: 3 }] }
    vi.mocked(agentAttentionApi.item).mockResolvedValue(next)
    if (failure === 'offline event') fireEvent(window, new Event('offline'))
    else {
      vi.mocked(agentAttentionApi.list).mockRejectedValueOnce(failure === 'network failure' ? new TypeError('network') : new Error('read failed'))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    }
    expect(await screen.findByRole('alert')).toHaveTextContent(failure === 'read failure' ? /Could not read/ : /may be out of date/)
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toBe(editor)
    expect(editor).toHaveValue('unsaved draft at disconnect')
    expect(editor).toHaveFocus()
    expect(screen.getByText('Reply body')).toBeVisible()
    const readsBeforeOnline = vi.mocked(agentAttentionApi.list).mock.calls.length
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([next]))
    fireEvent(window, new Event('online'))
    await waitFor(() => expect(agentAttentionApi.list).toHaveBeenCalledTimes(readsBeforeOnline + 1))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toBe(editor)
    expect(editor).toHaveValue('unsaved draft at disconnect')
    expect(editor).toHaveFocus()
    // Message views are the surface's own report; this page writes no message read.
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('requires an explicit reopen after a denied list read even when connectivity returns', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork()]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    expect(await screen.findByRole('textbox', { name: 'Reply editor' })).toBeVisible()
    vi.mocked(agentAttentionApi.list).mockRejectedValueOnce(new ApiRequestError('denied', 403))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByTestId('surface')).not.toBeInTheDocument())
    const itemReads = vi.mocked(agentAttentionApi.item).mock.calls.length
    fireEvent(window, new Event('online'))
    expect(await screen.findByRole('button', { name: /Build the report/ })).toBeVisible()
    expect(screen.queryByTestId('surface')).not.toBeInTheDocument()
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(itemReads)
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    fireEvent.click(row())
    expect(await screen.findByTestId('surface')).toBeVisible()
  })
  it.each([['denied', new ApiRequestError('denied', 403), /no longer accessible/], ['failed', new Error('failed'), /Could not read/], ['offline', new TypeError('network'), /Offline or connection/]] as const)('distinguishes %s from an empty result', async (_kind, cause, message) => {
    vi.mocked(agentAttentionApi.list).mockRejectedValue(cause)
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByText('No work in this window.')).not.toBeInTheDocument()
  })
  it('keeps the list beside the desktop detail: no Back, and Escape returns focus to the opened row with the detail still open', async () => {
    const detail = deferred<AgentWorkItem>()
    vi.mocked(agentAttentionApi.item).mockReturnValueOnce(detail.promise)
    renderPage()
    choose('Space', 'B')
    const first = await screen.findByRole('button', { name: /Build the report/ })
    const list = screen.getByRole('region', { name: 'Work list' })
    list.scrollTop = 240
    first.focus()
    fireEvent.click(first)
    const heading = await screen.findByRole('heading', { name: 'Build the report' })
    expect(screen.queryByRole('button', { name: 'Back to list' })).not.toBeInTheDocument()
    // The list scrolls on its own while the detail is open; returning keeps where it is.
    list.scrollTop = 300
    fireEvent.keyDown(heading, { key: 'Escape' })
    expect(screen.getByRole('region', { name: 'Work list' })).toBe(list)
    expect(list.scrollTop).toBe(300)
    expect(screen.getByRole('button', { name: 'Space' })).toHaveTextContent('B')
    expect(first).toHaveFocus()
    expect(heading).toBeInTheDocument()
    await act(async () => detail.resolve(work()))
  })
  it('renders the empty state separately', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([]))
    renderPage()
    expect(await screen.findByText('No work in this window.')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('confirms only after a Turn body has successfully mounted, with exact revision and source Space', async () => {
    const pending = deferred<ReturnType<typeof turn>>()
    vi.mocked(runsApi.turn).mockReturnValueOnce(pending.promise)
    renderPage()
    await openRun()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    await act(async () => pending.resolve(turn()))
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledWith({ identity: work().identity, space_id: 'space-b', subject: work().read_states[0]!.subject, state_version: 0, action: 'read' }, expect.objectContaining({ spaceId: 'space-b' })))
    expect(runsApi.turn).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' }))
  })
  it('reads a proposal it lists that somebody else has to decide, and none it does not list', async () => {
    const pending = (id: string) => ({ subject: { kind: 'proposal' as const, schema_version: 1 as const, proposal_id: id, revision: 'pending' }, unread: true, manual_unread: false, read_at: null, state_version: 0 })
    const source = taskWork({ group: 'waiting', read_states: [pending('listed')],
      reasons: [{ kind: 'proposal', proposal_id: 'listed', responsible: { kind: 'user', id: 'other', display_name: 'Ada' } }] })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...source, read_states: [pending('listed'), pending('unlisted')] })
    renderPage()
    expect(within(await screen.findByRole('button', { name: /Build the report/ })).getByLabelText('Unread conversation')).toBeInTheDocument()
    await openRun()
    await waitFor(() => expect(within(row()).queryByLabelText('Unread conversation')).toBeNull())
    expect(vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([{ subject, action }]) => [subject, action])).toEqual([[pending('listed').subject, 'read']])
    expect(within(row()).getByText(/Ada/)).toBeInTheDocument()
  })
  it('shows a standalone result immediately without an execution list, identifiers or technical details', async () => {
    renderPage()
    await openRun()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    const detail = screen.getByRole('complementary', { name: 'Work detail' })
    expect(detail.textContent).not.toMatch(/run-b|\bRuns?\b|Execution|Technical details/)
    expect(detail.querySelector('a[href*="/runs"]')).toBeNull()
  })
  it('opens the latest eligible Run when no reason names a Run', async () => {
    const source = work({
      visible_run_count: 4,
      runs: [
        workRun({ run_id: 'run-older', ended_at: '2026-10-20T10:00:00Z' }),
        workRun({ ended_at: null, started_at: '2026-10-20T11:00:00Z' }),
        workRun({ run_id: 'run-oldest', ended_at: '2026-10-20T09:00:00Z' }),
        workRun({ run_id: 'run-superseded', ended_at: '2026-10-20T12:00:00Z', retry_superseded: true }),
      ],
    })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    await openRun()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(runsApi.get).toHaveBeenCalledExactlyOnceWith('run-b', expect.anything())
  })
  it('does not acknowledge a failed Turn read', async () => {
    vi.mocked(runsApi.turn).mockRejectedValue(new Error('unavailable'))
    renderPage()
    await openRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read')
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('retries a failed expanded Turn on explicit detail refresh even when its work summary is unchanged', async () => {
    vi.mocked(runsApi.turn).mockRejectedValueOnce(new Error('unavailable'))
    renderPage()
    await openRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read')
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(runsApi.turn).toHaveBeenCalledTimes(2)
    expect(screen.getByText('The report is ready.')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
  })
  it('uses ConversationScope and explicit source for Room display; the page itself writes no message read', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork()]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const surface = await screen.findByTestId('surface')
    expect(surface).toHaveAttribute('data-space', 'space-b')
    expect(surface).toHaveAttribute('data-prop-space', 'space-b')
    expect(roomsApi.get).toHaveBeenCalledWith('room-b', expect.objectContaining({ spaceId: 'space-b' }))
    fireEvent.click(screen.getByRole('button', { name: 'Fail reply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Display reply' }))
    expect(await screen.findByText('Reply body')).toBeVisible()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Open full conversation' })).toHaveAttribute('href', '/spaces/space-b/projects/project-b/rooms?room=room-b&conversation=session-b')
    // A manual unread targets the messages this open displayed, with their exact revision.
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ space_id: 'space-b', state_version: 2, action: 'unread', subject: roomWork().read_states[0]!.subject }), expect.objectContaining({ spaceId: 'space-b' })))
  })
  it('does not acknowledge a new result revision while the preserved Turn may still show its older body', async () => {
    const source = taskWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    renderPage()
    await openRun()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    const next = { ...source, read_states: [{ ...source.read_states[0]!, subject: { ...source.read_states[0]!.subject, revision: 'new-body' }, state_version: 1 }] }
    vi.mocked(agentAttentionApi.item).mockResolvedValue(next)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1)
    // Opening the row again is a new explicit open.
    await openRun()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenLastCalledWith(expect.objectContaining({ subject: next.read_states[0]!.subject, state_version: 1 }), expect.any(Object)))
  })
  it.each([false, true])('uses a confirmed view-read version for explicit unread without following another source revision (changed=%s)', async changed => {
    const source = roomWork()
    const viewed = { ...source.read_states[0]!, unread: false, state_version: 3 }
    const latest = changed ? { ...viewed, subject: { ...viewed.subject, revision: 'new-message-body' } } : viewed
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => {
      if (input.state_version !== latest.state_version || input.subject.revision !== latest.subject.revision) throw new ApiRequestError('conflict', 409, undefined, { current: latest })
      return { ...latest, unread: true, manual_unread: true, state_version: 4 }
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Display reply' }))
    expect(await screen.findByText('Reply body')).toBeVisible()
    // The conversation's /views report has settled, and the aggregate refresh
    // now confirms its reading version for the source this open displayed.
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...source, read_states: [latest] })
    await act(async () => streamSink({ type: 'attention.invalidation', seq: 2, version: 'view-confirmed', page: page([{ ...source, read_states: [latest] }]), unread_count: 0, notices: [] }))
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledOnce())
    expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ action: 'unread', subject: source.read_states[0]!.subject, state_version: changed ? 2 : 3 }), expect.any(Object))
    if (changed) expect(await screen.findByText(/Reading state changed elsewhere/)).toBeVisible()
    else await waitFor(() => expect(screen.queryByRole('heading', { name: 'Build the report' })).not.toBeInTheDocument())
  })
  it('keeps an unconfirmed view-read race as a conflict without automatically overwriting it', async () => {
    const source = roomWork()
    const viewed = { ...source.read_states[0]!, unread: false, state_version: 3 }
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(agentAttentionApi.setReadState).mockRejectedValue(new ApiRequestError('conflict', 409, undefined, { current: viewed }))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Display reply' }))
    expect(await screen.findByText('Reply body')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    expect(await screen.findByText(/Reading state changed elsewhere/)).toBeVisible()
    expect(agentAttentionApi.setReadState).toHaveBeenCalledOnce()
    expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ state_version: 2, action: 'unread' }), expect.any(Object))
    expect(screen.getByRole('heading', { name: 'Build the report' })).toBeVisible()
  })
  it('keeps an opened conversation unread when its part of the page cannot load', async () => {
    const source = roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    part.failure = new TypeError('Failed to fetch dynamically imported module: /assets/ConversationSurface.js')
    renderPage()
    const row = await screen.findByRole('button', { name: /Build the report/ })
    fireEvent.click(row)
    expect(await screen.findByText('This part of Rainver could not be loaded')).toBeVisible()
    expect(within(row).getByLabelText('Unread conversation')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Build the report' })).toBeVisible()
    expect(agentAttentionApi.recordViews).not.toHaveBeenCalled()
  })

  describe('an opened conversation', () => {
    const direct = (change: Partial<AgentWorkItem> = {}): AgentWorkItem => ({ ...roomWork(), operations: [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-b', room_id: null, agent_id: 'agent-b' }], ...change })
    const receipt = (source: AgentWorkItem) => ({ read_count: 1, read_states: [{ ...source.read_states[0]!, unread: false, state_version: 3 }] })
    /** Which headings hold a row, and the number each says. */
    const groups = () => [...document.querySelectorAll('section:has([data-work-row]) > h2')].map(heading => heading.textContent)
    /** What the row's mark and the tab's count say; they are one answer. */
    const isUnread = () => {
      const marked = Boolean(within(row()).queryByLabelText('Unread conversation'))
      expect(screen.queryAllByText('0 need action · 1 unread')).toHaveLength(marked ? 1 : 0)
      return marked
    }
    /** The conversation is open, its reply is on the screen and reported, and the server has not answered yet. */
    async function report(source: AgentWorkItem) {
      const reading = deferred<Awaited<ReturnType<typeof agentAttentionApi.recordViews>>>()
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
      vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
      vi.mocked(agentAttentionApi.recordViews).mockReturnValue(reading.promise)
      vi.mocked(sessionsApi.messages).mockResolvedValue([{ id: 'message-b', session_id: 'session-b', role: 'assistant', content: 'A direct reply', metadata_json: {} }] as never)
      vi.mocked(agentAttentionApi.stream).mockImplementationOnce(async (onFrame, options) => {
        streamSink = onFrame
        onFrame({ type: 'attention.snapshot', seq: 1, version: 'initial', page: page([source]), unread_count: 1, notices: [] })
        await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
      })
      renderPage()
      fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
      await waitFor(() => expect(agentAttentionApi.recordViews).toHaveBeenCalledOnce())
      // Opened, and even displayed, is not read: nothing moves before the server says so.
      expect(isUnread()).toBe(true)
      expect(groups()).toEqual(['Recently finished 1'])
      return reading
    }

    it('is read when the server confirms what it displayed: mark, number and heading in one step, and no older answer undoes it', async () => {
      const source = direct(), later = deferred<ConversationStatusPage>()
      const status = (second: number, unread: boolean): ConversationStatusPage => ({ as_of: `2026-10-20T12:00:0${second}Z`,
        items: unread ? [{ space_id: 'space-b', session_id: 'session-b', activity: null, needs_you: false, unread }] : [] })
      vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue(status(1, true))
      const reading = await report(source)
      vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValue(later.promise)
      await act(async () => reading.resolve(receipt(source)))
      expect(isUnread()).toBe(false)
      expect(groups()).toEqual(['Idle 1'])
      // The same page again, from before the reading, does not bring it back; nor does the next status change anything.
      act(() => streamSink({ type: 'attention.invalidation', seq: 2, version: 'older', page: page([source]), unread_count: 1, notices: [] }))
      expect(isUnread()).toBe(false)
      expect(groups()).toEqual(['Idle 1'])
      await act(async () => later.resolve(status(2, false)))
      expect(isUnread()).toBe(false)
      expect(groups()).toEqual(['Idle 1'])
    })

    it('stays unread when the answer to its report is lost', async () => {
      const reading = await report(direct())
      await act(async () => reading.reject(new Error('View response lost')))
      expect(isUnread()).toBe(true)
      expect(groups()).toEqual(['Recently finished 1'])
    })

    it('stays unread for a newer version of the reply than the one confirmed', async () => {
      const source = direct(), reading = await report(source)
      const newer = { ...source, read_states: [{ ...source.read_states[0]!, subject: { ...source.read_states[0]!.subject, revision: 'new-body' } }] }
      act(() => streamSink({ type: 'attention.invalidation', seq: 2, version: 'newer', page: page([newer]), unread_count: 1, notices: [] }))
      await act(async () => reading.resolve(receipt(source)))
      expect(isUnread()).toBe(true)
      expect(groups()).toEqual(['Recently finished 1'])
    })

    it('stays unread for a result it did not display', async () => {
      const source = direct(), reply = source.read_states[0]!
      const reading = await report({ ...source, read_states: [reply, { ...reply, subject: { kind: 'run_result', schema_version: 1, run_id: 'other-run', attempt_id: 'other-attempt', revision: 'other-revision' } }] })
      await act(async () => reading.resolve(receipt(source)))
      expect(isUnread()).toBe(true)
      expect(groups()).toEqual(['Recently finished 1'])
      expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    })
  })

  describe('what an explicit refresh reads', () => {
    const chat = (id: string, title: string, change: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'session', source_id: id }, work_key: id, title, unread: false, read_states: [], group: 'idle', activity: null,
      unread_session_ids: [], active_session_ids: [], operations: [{ kind: 'open_session', space_id: 'space-b', session_id: id, room_id: null, agent_id: 'agent-b' }], ...change })

    it('brings rows, headings, the count and the personal numbers up to date together while the stream says nothing', async () => {
      const busy = chat('session-b', 'Build the report', { activity: 'executing', group: 'working', active_session_ids: ['session-b'], runs: [workRun({ status: 'running', turn_state: 'working', ended_at: null })] })
      const done = { ...roomWork(), activity: null, unread_session_ids: ['session-b'], active_session_ids: [] }
      const answer = (second: number, facts: object) => ({ as_of: `2026-10-20T12:00:0${second}Z`, items: [{ space_id: 'space-b', session_id: 'session-b', activity: null, needs_you: false, unread: false, ...facts }] })
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([busy], { counts: { needs_you: 0, recently_finished: 0, working: 1, waiting: 0, idle: 0 } }))
      vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue(answer(1, { activity: 'executing' }))
      renderPage()
      expect(await screen.findByRole('region', { name: 'Working' })).toHaveTextContent('Build the report')
      // It ended meanwhile and no frame announced it.
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([done]))
      vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue(answer(2, { unread: true }))
      vi.mocked(agentAttentionApi.snapshot).mockResolvedValue({ type: 'attention.snapshot', seq: 1, version: 'ended', page: page([done]), unread_count: 1, notices: [] })
      vi.mocked(agentAttentionApi.conversationStatuses).mockClear(); vi.mocked(agentAttentionApi.list).mockClear(); vi.mocked(agentAttentionApi.snapshot).mockClear()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      const region = await screen.findByRole('region', { name: 'Recently finished' })
      expect(within(region).getByLabelText('Unread conversation')).toBeVisible()
      expect(row().querySelector('[data-activity]')).toBeNull()
      expect(screen.queryByRole('region', { name: 'Working' })).not.toBeInTheDocument()
      expect(await screen.findByText('0 need action · 1 unread')).toBeInTheDocument()
      // One read of each part, however many rows there are.
      expect(agentAttentionApi.conversationStatuses).toHaveBeenCalledTimes(1)
      expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
    })
  })

  it.each(['success', 'new revision', 'other tab decision', 'view failure', 'account close'] as const)('orders an in-flight conversation view before manual unread: %s', async outcome => {
    const source = roomWork()
    source.operations = [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-b', room_id: null, agent_id: 'agent-b' }]
    const reported = { ...source.read_states[0]!, unread: false, state_version: 3,
      subject: { ...source.read_states[0]!.subject, revision: outcome === 'new revision' ? 'new-body' : 'message-rev' } }
    const pending = deferred<Awaited<ReturnType<typeof agentAttentionApi.recordViews>>>()
    vi.mocked(agentAttentionApi.recordViews).mockReturnValue(pending.promise)
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(sessionsApi.messages).mockResolvedValue([{ id: 'message-b', session_id: 'session-b', role: 'assistant', content: 'A direct reply', metadata_json: {} }] as never)
    const current = outcome === 'other tab decision' ? { ...reported, state_version: 4 } : reported
    vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => {
      if (input.state_version !== current.state_version || input.subject.revision !== current.subject.revision) throw new ApiRequestError('conflict', 409, undefined, { current })
      return { ...current, state_version: current.state_version + 1, unread: true, manual_unread: true }
    })
    const view = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    expect(await screen.findByText('A direct reply')).toBeVisible()
    expect(screen.queryByRole('region', { name: /Runs/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Run run-b')).not.toBeInTheDocument()
    await waitFor(() => expect(agentAttentionApi.recordViews).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    if (outcome === 'account close') view.unmount()
    await act(async () => {
      if (outcome === 'view failure') pending.reject(new Error('View response lost'))
      else pending.resolve({ read_count: 1, read_states: [reported] })
    })
    if (outcome === 'account close') {
      expect(vi.mocked(agentAttentionApi.recordViews).mock.calls[0]![1]!.signal!.aborted).toBe(true)
      expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    } else if (outcome === 'view failure') {
      expect(await screen.findByText(/Could not read/)).toBeVisible()
      expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    } else {
      expect(agentAttentionApi.setReadState).toHaveBeenCalledOnce()
      expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ action: 'unread', subject: source.read_states[0]!.subject,
        state_version: outcome === 'new revision' ? 2 : 3 }), expect.any(Object))
      if (outcome === 'success') expect(screen.queryByRole('heading', { name: 'Build the report' })).not.toBeInTheDocument()
      else expect(await screen.findByText(/Reading state changed elsewhere/)).toBeVisible()
    }
    expect(agentAttentionApi.recordViews).toHaveBeenCalledOnce()
  })
  it('marks manually unread after a pending read settles and confirms again only on an explicit reopen', async () => {
    const pending = deferred<Awaited<ReturnType<typeof agentAttentionApi.setReadState>>>()
    vi.mocked(agentAttentionApi.setReadState).mockReturnValueOnce(pending.promise)
    renderPage()
    choose('Window', 'History')
    choose('Group', 'Recently finished')
    await openRun()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve({ ...work().read_states[0]!, unread: false, state_version: 1 }))
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'unread', state_version: 1 }), expect.objectContaining({ spaceId: 'space-b' })))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Build the report' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Window' })).toHaveTextContent('Current')
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('Recently finished')
    expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(2)
    vi.mocked(agentAttentionApi.item).mockResolvedValue(work({ read_states: [{ ...work().read_states[0]!, unread: true, manual_unread: true, state_version: 2 }] }))
    await openRun()
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(3))
    expect(agentAttentionApi.setReadState).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'read', state_version: 2,
      subject: work().read_states[0]!.subject }), expect.objectContaining({ spaceId: 'space-b' }))
  })
  it('retains a server state_version conflict, refreshes the item, and requires another explicit open', async () => {
    const current = { ...work().read_states[0]!, manual_unread: true, state_version: 7 }
    vi.mocked(agentAttentionApi.setReadState).mockRejectedValueOnce(new ApiRequestError('conflict', 409, undefined, { current }))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(work({ read_states: [current] }))
    renderPage()
    await openRun()
    expect(await screen.findByText(/Reading state changed elsewhere/)).toBeVisible()
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(2))
    expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'unread', state_version: 7 }), expect.any(Object)))
  })
  it('filters remain user-level and discard late responses from an older filter', async () => {
    const old = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockReturnValueOnce(old.promise).mockResolvedValueOnce(page([work({ title: 'Space B work' })]))
    renderPage()
    choose('Space', 'B')
    expect(await screen.findByRole('button', { name: /Space B work/ })).toBeVisible()
    await act(async () => old.resolve(page([work({ title: 'Stale work' })])))
    expect(screen.queryByRole('button', { name: /Stale work/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('/agent-work')
    expect(agentAttentionApi.list).toHaveBeenLastCalledWith(expect.objectContaining({ space_id: 'space-b' }), expect.any(Object))
  })
  it('moves focus with arrows, uses Enter to open, and leaves editor keys untouched', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork(), work({ title: 'Second item', work_key: 'second' })]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    renderPage()
    const first = await screen.findByRole('button', { name: /Build the report/ })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(row('Second item')).toHaveFocus()
    fireEvent.keyDown(row('Second item'), { key: 'ArrowUp' })
    expect(first).toHaveFocus()
    const user = userEvent.setup({ delay: null })
    await user.keyboard('{Enter}')
    const editor = await screen.findByRole('textbox', { name: 'Reply editor' })
    editor.focus()
    expect(fireEvent.keyDown(editor, { key: 'u' })).toBe(true)
    expect(fireEvent.keyDown(editor, { key: 'ArrowUp' })).toBe(true)
    expect(editor).toHaveFocus()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it.each(['Portal', 'Plain portal', 'Inline dialog', 'Inline menu', 'Inline listbox', 'Inline option', 'Inline menuitem', 'Handled'])('leaves %s keys to their own interaction', async location => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork()]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const action = await screen.findByRole('button', { name: `${location} action` })
    const detail = screen.getByRole('complementary', { name: 'Work detail' })
    expect(detail.contains(action)).toBe(false)
    expect(screen.getByRole('heading', { name: 'Conversations' }).closest('header')!.contains(action)).toBe(location.startsWith('Inline') || location === 'Handled')
    action.focus()
    for (const key of ['u', 'ArrowDown', 'Escape']) {
      fireEvent.keyDown(action, { key })
      expect(action).toHaveFocus()
      expect(screen.getByRole('heading', { name: 'Build the report' })).toBeVisible()
    }
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('hides commands for all_visible work without command standing and explains why', async () => {
    const source = work({ mine: false, runs: [workRun({ owner_user_id: 'other', instructed_by_user_id: 'other', status: 'waiting_for_review' })] })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'waiting_for_review', owner_user_id: 'other', instructed_by_user_id: 'other', error_json: { supervisor_review: true } }))
    vi.mocked(runsApi.turn).mockResolvedValue(turn({ state: 'blocked', blocked_on: 'run_decision' }))
    renderPage()
    choose('Show', 'All visible')
    await openRun()
    expect(await screen.findByText(/Only the owner of this work/)).toBeVisible()
    for (const name of ['Stop', 'Resume', 'Approve authorization', 'Reject authorization', 'Abandon this work']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  })
  it.each(['stop', 'resume', 'abandon'] as const)('uses shared canonical %s with source Space and rereads', async action => {
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: action === 'stop' ? 'running' : 'waiting_for_review', error_json: { supervisor_review: true } }))
    renderPage()
    await openRun()
    const name = action === 'stop' ? 'Stop' : action === 'resume' ? 'Try again' : 'Abandon this work'
    fireEvent.click(await screen.findByRole('button', { name }))
    const method = action === 'stop' ? 'requestStop' : action
    await waitFor(() => expect(runsApi[method]).toHaveBeenCalled())
    const args = vi.mocked(runsApi[method]).mock.calls[0]!
    expect(args[0]).toBe('run-b')
    expect(args[args.length - 1]).toEqual(expect.objectContaining({ spaceId: 'space-b', signal: expect.any(AbortSignal) }))
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' })))
  })
  it.each(['approve', 'reject'] as const)('uses shared authorization %s without a second resume', async action => {
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'waiting_for_review', error_json: { authorization_request_id: 'auth-b' } }))
    vi.mocked(runsApi.authorizationRequests).mockResolvedValue([{ id: 'auth-b', run_id: 'run-b', reason: 'Review the requested action', status: 'pending', instructed_by_user_id: 'user' }] as never)
    renderPage()
    await openRun()
    fireEvent.click(await screen.findByRole('button', { name: action === 'approve' ? 'Approve authorization' : 'Reject authorization' }))
    await waitFor(() => expect(authorizationRequestsApi[action]).toHaveBeenCalledExactlyOnceWith('auth-b', expect.objectContaining({ spaceId: 'space-b' })))
    expect(runsApi.resume).not.toHaveBeenCalled()
  })
  it('removes content and commands if acknowledging reveals revoked access', async () => {
    vi.mocked(agentAttentionApi.setReadState).mockRejectedValueOnce(new ApiRequestError('revoked', 404))
    renderPage()
    await openRun()
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer accessible')
    expect(screen.queryByText('The report is ready.')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark unread and return' })).not.toBeInTheDocument()
  })
  it('removes content and commands when refresh reports access loss', async () => {
    renderPage()
    await openRun()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('removed', 404))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer accessible')
    expect(screen.queryByText('The report is ready.')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark unread and return' })).not.toBeInTheDocument()
  })
  it('never shows the list title of work whose detail is denied on open', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValue(new ApiRequestError('forbidden', 403))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const detail = screen.getByRole('complementary', { name: 'Work detail' })
    expect(await within(detail).findByRole('alert')).toHaveTextContent('no longer accessible')
    expect(within(detail).getByRole('heading', { level: 2 })).toHaveTextContent('Work detail')
    expect(within(detail).queryByText(/Build the report/)).not.toBeInTheDocument()
    expect(detail.querySelector('[title*="Build the report"]')).toBeNull()
  })
  it('keeps the denied title generic through later offline and server failures until an authorized read succeeds', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('forbidden', 403))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const detail = screen.getByRole('complementary', { name: 'Work detail' })
    const heading = () => within(detail).getByRole('heading', { level: 2 })
    expect(await within(detail).findByRole('alert')).toHaveTextContent('no longer accessible')
    for (const [cause, message] of [[new TypeError('network'), /Offline or connection/], [new ApiRequestError('unavailable', 503), /Could not read/]] as const) {
      vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(cause)
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() => expect(within(detail).getByRole('alert')).toHaveTextContent(message))
      expect(heading()).toHaveTextContent('Work detail')
      expect(within(detail).queryByText(/Build the report/)).not.toBeInTheDocument()
      expect(detail.querySelector('[title*="Build the report"]')).toBeNull()
    }
    // Only a successful, authorized read shows the title again.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await within(detail).findByRole('heading', { name: 'Build the report' })).toBeVisible()
  })
  it('removes the title and loaded pages of work when an open detail is denied', async () => {
    const decision = (id: string) => ({ kind: 'run_decision' as const, run_id: id, responsible: { kind: 'user' as const, id: 'user', display_name: 'Ada' } })
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: true } }))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'blocked', blocked_on: 'run_decision' }))
    const source = work({ group: 'needs_you', visible_run_count: 2, runs_next_cursor: 'child-cursor', reasons: [decision('run-b')] })
    const children = work({ group: 'needs_you', runs: [workRun({ run_id: 'run-child' })], reasons: [decision('run-child')], read_states: [], runs_next_cursor: null })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockImplementation(async input => input.runs_cursor ? children : source)
    renderPage()
    await openRun()
    const detail = screen.getByRole('complementary', { name: 'Work detail' })
    expect(await within(detail).findAllByRole('button', { name: 'Try again' })).toHaveLength(1)
    fireEvent.click(within(detail).getByRole('button', { name: 'Show more items that need you' }))
    await waitFor(() => expect(within(detail).getAllByRole('button', { name: 'Try again' })).toHaveLength(2))
    vi.mocked(agentAttentionApi.item).mockRejectedValue(new ApiRequestError('forbidden', 403))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await within(detail).findByRole('alert')).toHaveTextContent('no longer accessible')
    expect(within(detail).getByRole('heading', { level: 2 })).toHaveTextContent('Work detail')
    expect(within(detail).queryByText(/Build the report/)).not.toBeInTheDocument()
    expect(within(detail).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    // Restored access starts a fresh reading: earlier pages are not reused.
    vi.mocked(agentAttentionApi.item).mockReset()
    vi.mocked(agentAttentionApi.item).mockImplementation(async input => input.runs_cursor ? children : source)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await within(detail).findByRole('heading', { name: 'Build the report' })).toBeVisible()
    expect(vi.mocked(agentAttentionApi.item).mock.calls.every(([input]) => !input.runs_cursor)).toBe(true)
    expect(await within(detail).findAllByRole('button', { name: 'Try again' })).toHaveLength(1)
  })
  it('shows one current result for repeated, retried and delegated executions and reads the earlier results with it', async () => {
    const read = (id: string) => ({ ...work().read_states[0]!, subject: { ...work().read_states[0]!.subject, run_id: id, attempt_id: `attempt-${id}` } }) as AgentWorkItem['read_states'][number]
    const source = work({
      visible_run_count: 9, runs_next_cursor: 'older',
      runs: [
        workRun({ run_id: 'delegated', delegation_id: 'delegation', ended_at: '2026-10-20T11:50:00Z' }),
        workRun({ run_id: 'run-b', ended_at: '2026-10-20T11:40:00Z' }),
        workRun({ run_id: 'failed-first', status: 'failed', retry_superseded: true, ended_at: '2026-10-20T11:00:00Z' }),
        workRun({ run_id: 'earlier', ended_at: '2026-10-20T10:00:00Z' }),
      ],
      read_states: [read('delegated'), read('run-b'), read('earlier')],
    })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    await openRun()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(vi.mocked(runsApi.turn).mock.calls.map(([id]) => id)).toEqual(['run-b'])
    // Nothing waits for the person, so nothing more is offered to page through.
    expect(screen.queryByRole('button', { name: 'Show more items that need you' })).not.toBeInTheDocument()
    const readIds = () => new Set(vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([input]) => input.subject.kind === 'run_result' && input.subject.run_id))
    // The newer delegated result was not shown: it stays unread.
    await waitFor(() => expect(readIds()).toEqual(new Set(['run-b', 'earlier'])))
  })
  it('shows pending reasons and proposal links from every loaded child page', async () => {
    // The server cuts child pages at 100 read states: 120 Runs, each with a
    // result and a pending proposal, arrive as 50 + 50 + 20 Runs.
    const ids = Array.from({ length: 120 }, (_, index) => String(index).padStart(3, '0'))
    const childPage = (slice: string[], cursor: string | null, first = false) => work({
      ...(first ? {} : { title: 'child page' }),
      group: 'needs_you', visible_run_count: 120, runs_next_cursor: cursor,
      runs: slice.map(id => workRun({ run_id: `run-${id}` })),
      reasons: slice.map(id => ({ kind: 'proposal' as const, proposal_id: `proposal-${id}`, responsible: { kind: 'user' as const, id: 'user', display_name: 'Reader' } })),
      read_states: slice.flatMap(id => [
        { subject: { kind: 'run_result' as const, schema_version: 1 as const, run_id: `run-${id}`, attempt_id: `attempt-${id}`, revision: `rev-${id}` }, unread: true, manual_unread: false, read_at: null, state_version: 0 },
        { subject: { kind: 'proposal' as const, schema_version: 1 as const, proposal_id: `proposal-${id}`, revision: `rev-${id}` }, unread: true, manual_unread: false, read_at: null, state_version: 0 },
      ]),
    })
    const source = childPage(ids.slice(0, 50), 'page-2', true)
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockImplementation(async input => structuredClone(
      input.runs_cursor === 'page-2' ? childPage(ids.slice(50, 100), 'page-3')
        : input.runs_cursor === 'page-3' ? childPage(ids.slice(100), null) : source))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    // The header keeps the first link inline; every further link is in More actions.
    const headerLinks = async () => {
      const inline = await screen.findByRole('link', { name: 'Review Proposal' })
      await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
      const menu = await screen.findByRole('menu')
      const links = [inline, ...within(menu).getAllByRole('menuitem', { name: 'Review Proposal' })]
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
      return links
    }
    expect(await headerLinks()).toHaveLength(50)
    fireEvent.click(await screen.findByRole('button', { name: 'Show more items that need you' }))
    await waitFor(() => expect(screen.getAllByText('Proposal needs review')).toHaveLength(50 + 100))
    fireEvent.click(screen.getByRole('button', { name: 'Show more items that need you' }))
    await waitFor(() => expect(screen.getAllByText('Proposal needs review')).toHaveLength(50 + 120))
    expect(screen.queryByRole('button', { name: 'Show more items that need you' })).not.toBeInTheDocument()
    const links = await headerLinks()
    expect(links).toHaveLength(120)
    expect(links.some(link => link.getAttribute('href')?.endsWith('/proposals/proposal-119'))).toBe(true)
    // The list row keeps its first-page reasons; the detail shows all 120 loaded ones.
    expect(screen.getAllByText('Proposal needs review')).toHaveLength(50 + 120)
    expect(vi.mocked(agentAttentionApi.setReadState).mock.calls.every(([input]) => input.subject.kind === 'run_result')).toBe(true)
  })
  it('discards an older item response after another work is opened', async () => {
    const pending = deferred<AgentWorkItem>()
    const second = work({ title: 'Other work', work_key: 'second-key', identity: { kind: 'run', source_id: 'other-run' }, runs: [workRun({ run_id: 'other-run' })],
      read_states: [{ ...work().read_states[0]!, subject: { kind: 'run_result', schema_version: 1, run_id: 'other-run', attempt_id: 'other-attempt', revision: 'other-rev' } }] })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work(), second]))
    vi.mocked(agentAttentionApi.item).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(second)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(screen.getByRole('button', { name: /Other work/ }))
    expect(await screen.findByRole('heading', { name: 'Other work' })).toBeVisible()
    await act(async () => pending.resolve(work()))
    expect(screen.queryByRole('heading', { name: 'Build the report' })).not.toBeInTheDocument()
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ identity: second.identity, subject: second.read_states[0]!.subject }), expect.any(Object))
    expect(vi.mocked(runsApi.turn).mock.calls.map(([id]) => id)).toEqual(['other-run'])
    expect(screen.getByRole('heading', { name: 'Other work' })).toBeVisible()
  })
  it('keeps the snapshot on network failure and labels it stale', async () => {
    renderPage()
    expect(await screen.findByRole('button', { name: /Build the report/ })).toBeVisible()
    vi.mocked(agentAttentionApi.list).mockRejectedValueOnce(new TypeError('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('may be out of date')
    expect(row()).toBeVisible()
  })
  it('does not expose reply bodies or controls to a summary viewer', async () => {
    const source = work({ access_level: 'summary', read_states: [], reasons: [] })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    renderPage()
    await openRun()
    expect(screen.getAllByText(/Summary access only/).length).toBeGreaterThan(0)
    expect(runsApi.turn).not.toHaveBeenCalled()
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('withholds authorization decisions from a member even when they instructed the Run', async () => {
    const source = work({ space_id: 'space-a' })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(runsApi.get).mockResolvedValue(run({ space_id: 'space-a', status: 'waiting_for_review', error_json: { authorization_request_id: 'auth-a' } }))
    vi.mocked(runsApi.authorizationRequests).mockResolvedValue([{ id: 'auth-a', run_id: 'run-b', reason: 'Needs owner', status: 'pending', instructed_by_user_id: 'user' }] as never)
    renderPage()
    await openRun()
    expect(await screen.findByText(/Only a Space owner/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Approve authorization' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject authorization' })).not.toBeInTheDocument()
  })
  it.each(['match', 'edited', 'late', 'denied'] as const)('checks a direct revisit against both reads (%s)', async outcome => {
    const source = roomWork()
    source.operations = [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-b', room_id: null, agent_id: 'agent-b' }]
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    const detail = deferred<Awaited<ReturnType<typeof agentsApi.get>>>()
    vi.mocked(agentsApi.get).mockReturnValueOnce(detail.promise)
    const agent = { id: 'agent-b', space_id: 'space-b', name: 'Agent B' }
    const probe = deferred<Awaited<ReturnType<typeof sessionsApi.messages>>>()
    const full = deferred<Awaited<ReturnType<typeof sessionsApi.messages>>>()
    vi.mocked(sessionsApi.messages).mockImplementation((_id, _scope, view) =>
      typeof view === 'object' && 'limit' in view ? probe.promise : full.promise)
    const last = { id: 'last', space_id: 'space-b', session_id: 'session-b', role: 'assistant' as const,
      content: 'Held direct text', created_at: '2026-12-21T12:00:00Z', metadata_json: null, user_id: 'user', run_id: null, parent_message_id: null }
    const updated = { ...last, content: 'Authoritative reply' }
    const key = { userId: 'user', spaceId: 'space-b', role: 'owner', roomId: 'direct:agent-b', conversationId: 'session-b', readOnly: false }
    storeConversationPage(key, { items: [last], hasOlder: false }, conversationPageTicket())
    renderPage()
    await openRun()
    await waitFor(() => expect(sessionsApi.messages).toHaveBeenCalledTimes(2))
    if (outcome !== 'late') await act(async () => probe.resolve([outcome === 'edited' ? updated : last]))
    expect(screen.queryByText(last.content)).not.toBeInTheDocument()
    await act(async () => detail.resolve(agent as never))
    if (outcome === 'match' || outcome === 'denied') expect(await screen.findByText(last.content)).toBeVisible()
    else expect(screen.queryByText(last.content)).not.toBeInTheDocument()
    expect(agentAttentionApi.recordViews).not.toHaveBeenCalled()
    if (outcome === 'denied') {
      await act(async () => full.reject(new ApiRequestError('No access', 403)))
      expect(conversationPageCacheStats().entries).toBe(0)
    } else {
      await act(async () => full.resolve([updated]))
      if (outcome === 'late') await act(async () => probe.resolve([last]))
      expect(await screen.findByText(updated.content)).toBeVisible()
    }
    expect(screen.queryByText(last.content)).not.toBeInTheDocument()
    expect(sessionsApi.messages).toHaveBeenCalledTimes(2)
  })

  it('loads direct chat in its source Space and preserves its live draft and focus offline', async () => {
    const source = roomWork()
    source.operations = [{ kind: 'open_session', space_id: 'space-b', session_id: 'session-b', room_id: null, agent_id: 'agent-b' }]
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(source)
    vi.mocked(sessionsApi.messages).mockResolvedValue([{ id: 'message-b', session_id: 'session-b', role: 'assistant', content: 'A direct reply', metadata_json: {} }] as never)
    vi.mocked(agentsApi.conversationBackends).mockResolvedValue({ options: [{ runtime_profile_id: 'runtime-1', name: 'Managed', runtime_key: 'opencode', model_name: 'gpt-test' }], binding: null } as never)
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    expect(await screen.findByText('A direct reply')).toBeVisible()
    expect(sessionsApi.messages).toHaveBeenCalledWith('session-b', expect.objectContaining({ spaceId: 'space-b' }))
    expect(agentsApi.conversationBackends).toHaveBeenCalledWith('agent-b', expect.objectContaining({ spaceId: 'space-b', catalog: 'local' }))
    // The embedded direct chat reports its views like any other surface; the page writes no message read.
    await waitFor(() => expect(agentAttentionApi.recordViews).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['message-b'] }, expect.objectContaining({ signal: expect.any(AbortSignal) })))
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    const editor = screen.getByPlaceholderText('Ask your assistant… (Enter to send, Shift+Enter for newline)')
    await waitFor(() => expect(editor).toBeEnabled())
    editor.focus()
    fireEvent.change(editor, { target: { value: 'just typed before disconnect' } })
    fireEvent(window, new Event('offline'))
    expect(screen.getByRole('alert')).toHaveTextContent(/may be out of date/)
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('just typed before disconnect')
    fireEvent(window, new Event('online'))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByPlaceholderText('Ask your assistant… (Enter to send, Shift+Enter for newline)')).toBe(editor)
    expect(editor).toHaveFocus()
    expect(editor).toHaveValue('just typed before disconnect')
    expect(sessionsApi.messages).toHaveBeenCalledTimes(1)
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
  })
  it('preserves loaded decisions and focus through unrelated invalidation, then refreshes changed work in place', async () => {
    const decision = (id: string) => ({ kind: 'run_decision' as const, run_id: id, responsible: { kind: 'user' as const, id: 'user', display_name: 'Ada' } })
    const source = work({ group: 'needs_you', visible_run_count: 2, runs_next_cursor: 'old-child', reasons: [decision('run-b')] })
    const children = work({ group: 'needs_you', runs: [workRun({ run_id: 'run-child' })], reasons: [decision('run-child')], read_states: [], runs_next_cursor: null })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockImplementation(async input => structuredClone(input.runs_cursor ? children : source))
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: true } }))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'blocked', blocked_on: 'run_decision' }))
    renderPage(); fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show more items that need you' }))
    const loaded = () => document.querySelector<HTMLElement>('[data-decision-run="run-child"]')
    await waitFor(() => expect(loaded()).not.toBeNull())
    const focused = await within(loaded()!).findByRole('button', { name: 'Try again' })
    focused.focus()
    const reads = vi.mocked(runsApi.turn).mock.calls.length
    const itemReads = vi.mocked(agentAttentionApi.item).mock.calls.length
    await act(async () => streamSink({ type: 'attention.invalidation', seq: 2, version: 'other-work-changed', page: null, unread_count: 1, notices: [] }))
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(itemReads + 2))
    expect(within(loaded()!).getByRole('button', { name: 'Try again' })).toBe(focused); expect(focused).toHaveFocus()
    expect(runsApi.turn).toHaveBeenCalledTimes(reads)
    const refreshed = { ...source, title: 'Changed selected work', runs_next_cursor: 'fresh-child' }
    vi.mocked(agentAttentionApi.item).mockImplementation(async input => structuredClone(input.runs_cursor ? children : refreshed))
    await act(async () => streamSink({ type: 'attention.invalidation', seq: 3, version: 'selected-work-changed', page: null, unread_count: 1, notices: [] }))
    expect(await screen.findByRole('heading', { name: 'Changed selected work' })).toBeVisible()
    expect(agentAttentionApi.item).toHaveBeenLastCalledWith(expect.objectContaining({ runs_cursor: 'fresh-child' }), expect.any(Object))
    await waitFor(() => expect(vi.mocked(runsApi.turn).mock.calls.length).toBeGreaterThan(reads))
    expect(focused).toBeVisible(); expect(focused).toHaveFocus()
  })
  it('keeps a Room composer, draft and source read when another work invalidates', async () => {
    const source=roomWork()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockImplementation(async()=>structuredClone(source))
    renderPage(); fireEvent.click(await screen.findByRole('button',{name:/Build the report/}))
    const editor=await screen.findByRole('textbox',{name:'Reply editor'})
    editor.focus(); fireEvent.change(editor,{target:{value:'still typing'}})
    const reads=vi.mocked(roomsApi.get).mock.calls.length
    await act(async()=>streamSink({type:'attention.invalidation',seq:2,version:'unrelated-room',page:null,unread_count:1,notices:[]}))
    expect(editor).toHaveFocus(); expect(editor).toHaveValue('still typing'); expect(editor.isConnected).toBe(true)
    expect(roomsApi.get).toHaveBeenCalledTimes(reads); expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })

  it('keeps load-more blocked while an aborted older child request finishes during refresh', async () => {
    const decision={kind:'run_decision' as const,run_id:'new-child',responsible:{kind:'user' as const,id:'user',display_name:'Ada'}}
    const source=work({group:'needs_you',visible_run_count:2,runs_next_cursor:'old-child'})
    const old=deferred<AgentWorkItem>(), fresh=deferred<AgentWorkItem>();let first=true
    const child=work({group:'needs_you',runs:[workRun({run_id:'new-child'})],reasons:[decision],runs_next_cursor:null})
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([source]))
    vi.mocked(agentAttentionApi.item).mockImplementation(input=>{
      if(input.runs_cursor==='old-child') return old.promise
      if(input.runs_cursor==='fresh-child') return Promise.resolve(child)
      if(first) {first=false;return Promise.resolve(source)}
      return fresh.promise
    })
    renderPage();fireEvent.click(await screen.findByRole('button',{name:/Build the report/}))
    const more=await screen.findByRole('button',{name:'Show more items that need you'})
    fireEvent.click(more)
    await act(async()=>streamSink({type:'attention.invalidation',seq:2,version:'new-members',page:null,unread_count:1,notices:[]}))
    await act(async()=>old.reject(new DOMException('Aborted','AbortError')))
    fireEvent.click(more)
    expect(agentAttentionApi.item).toHaveBeenCalledTimes(3)
    await act(async()=>fresh.resolve({...source,runs_next_cursor:'fresh-child'}))
    // The page asked for comes with the new reading of the work, at its own cursor.
    await waitFor(()=>expect(document.querySelector('[data-decision-run="new-child"]')).not.toBeNull())
    expect(agentAttentionApi.item).toHaveBeenLastCalledWith(expect.objectContaining({runs_cursor:'fresh-child'}),expect.any(Object))
  })

})

describe('Agent Work layout', () => {
  function narrowViewport() {
    const matchMedia = vi.fn((query: string) => ({ matches: query === '(width < 48rem)' || query === '(max-width: 1023px)', media: query,
      addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal('matchMedia', matchMedia)
  }
  afterEach(() => { vi.unstubAllGlobals() })

  it('gives height only to groups with work and narrows to the filtered group', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work()], { counts: { needs_you: 0, recently_finished: 1, working: 2, waiting: 0, idle: 0 } }))
    renderPage()
    expect(await screen.findByRole('region', { name: 'Recently finished' })).toBeVisible()
    expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent('2')
    expect(screen.queryByRole('region', { name: 'Needs you' })).not.toBeInTheDocument()
    expect(screen.getByText('Nothing in Needs you · Waiting · Idle')).toBeVisible()
    choose('Group', 'Recently finished')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Working' })).not.toBeInTheDocument())
    expect(screen.getByRole('region', { name: 'Recently finished' })).toBeVisible()
  })

  it('starts with desktop filters and notification settings collapsed with freshness visible', async () => {
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    const filters = screen.getByRole('button', { name: /Filters/ })
    expect(filters).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('group', { name: 'Filters' })).not.toBeInTheDocument()
    fireEvent.click(filters)
    expect(within(screen.getByRole('group', { name: 'Filters' })).getByRole('button', { name: 'Show' })).toBeVisible()
    const notifications = screen.getByRole('button', { name: 'Notifications' })
    expect(notifications).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('Enable sound')).not.toBeInTheDocument()
    expect(screen.getByText(/Agent updates/)).toBeInTheDocument()
    await userEvent.click(notifications)
    const settings = await screen.findByRole('dialog', { name: 'Notifications' })
    expect(within(settings).getByRole('checkbox', { name: 'Enable sound' })).toBeVisible()
    expect(within(settings).getAllByRole('checkbox')).toHaveLength(2)
    await userEvent.keyboard('{Escape}')
    expect(settings).not.toBeInTheDocument()
    expect(notifications).toHaveFocus()
    // A single refresh entry: the detail adds no second one.
    fireEvent.click(row())
    await screen.findByRole('heading', { name: 'Build the report' })
    expect(screen.getAllByRole('button', { name: /Refresh/ })).toHaveLength(1)
  })

  it('on a phone keeps a compact list toolbar and gives an opened conversation the screen', async () => {
    narrowViewport()
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork()]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    vi.mocked(roomsApi.get).mockResolvedValue({ room: { id: 'room-b', project_id: null }, viewer_can_write: false, agent_members: [{ role: 'manager', agent_name: 'Manager' }] } as never)
    renderPage()
    const filters = await screen.findByRole('button', { name: /Filters/ })
    expect(filters).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: 'Show' })).not.toBeInTheDocument()
    fireEvent.click(filters)
    expect(screen.getByRole('button', { name: 'Show' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Notifications' })).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(row())
    expect(await screen.findByTestId('surface')).toBeVisible()
    expect(document.documentElement).toHaveAttribute('data-mobile-conversation')
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Work list' })).toBeInTheDocument()
    // Recipient and permission feedback stay at the top; other actions sit in a named menu.
    expect(screen.getByText(/Default recipient: Manager/)).toBeVisible()
    expect(screen.getByText('You can view this work but cannot reply in this conversation.')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Open full conversation' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Refresh' })).toBeVisible()
    expect(within(menu).getByRole('menuitem', { name: 'Mark unread and return' })).toBeVisible()
    expect(within(menu).getByRole('menuitem', { name: 'Open full conversation' })).toHaveAttribute('href', '/spaces/space-b/projects/project-b/rooms?room=room-b&conversation=session-b')
    await userEvent.keyboard('{Escape}')

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Conversations' })).toBeVisible()
    expect(document.documentElement).not.toHaveAttribute('data-mobile-conversation')
    expect(screen.getByRole('button', { name: 'Show' })).toBeVisible()
  })

  it('on a phone moves focus into the opened detail and returns it to the row found again by work key', async () => {
    narrowViewport()
    const other = taskWork({ title: 'Other work', work_key: 'other-key', identity: { kind: 'task', source_id: 'other-task' } })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([taskWork(), other]))
    renderPage()
    const opened = await screen.findByRole('button', { name: /Other work/ })
    opened.focus()
    fireEvent.click(opened)
    const back = await screen.findByRole('button', { name: 'Back to list' })
    expect(back).toHaveFocus()
    // A refresh replaces the rows while the detail is open; Escape still finds the opened work.
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([taskWork(), structuredClone(other)]))
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Refresh' }))
    await waitFor(() => expect(agentAttentionApi.list).toHaveBeenCalledTimes(2))
    fireEvent.keyDown(back, { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('button', { name: /Other work/ })).toHaveFocus())

    // Opened by touch and removed from the list meanwhile: focus falls back to the list's first row.
    fireEvent.click(screen.getByRole('button', { name: /Other work/ }))
    await screen.findByRole('button', { name: 'Back to list' })
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([taskWork()]))
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Refresh' }))
    await waitFor(() => expect(agentAttentionApi.list).toHaveBeenCalledTimes(3))
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(row()).toHaveFocus())
  })

  it('names collapsed panels only when they exist and counts the history start date as a filter', async () => {
    narrowViewport()
    renderPage()
    const filters = await screen.findByRole('button', { name: /Filters/ })
    expect(filters).not.toHaveAttribute('aria-controls')
    const notifications = screen.getByRole('button', { name: 'Notifications' })
    expect(notifications).toHaveAttribute('title', 'Notifications')
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument()
    await userEvent.click(notifications)
    expect(await screen.findByRole('dialog', { name: 'Notifications' })).toBeVisible()
    await userEvent.keyboard('{Escape}')
    fireEvent.click(filters)
    expect(filters).toHaveAttribute('aria-controls', 'agent-work-filters')
    expect(document.getElementById('agent-work-filters')).toBeInTheDocument()
    choose('Window', 'History')
    await waitFor(() => expect(filters).toHaveAccessibleName(/Filters\s*1 active/))
    fireEvent.click(screen.getByRole('button', { name: 'Since' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Since' })).getByRole('button', { name: 'Today' }))
    await waitFor(() => expect(filters).toHaveAccessibleName(/Filters\s*2 active/))
  })
})

describe('Agent Work desktop workspace', () => {
  const listColumn = () => document.getElementById('agent-work-list')!
  it('hides and restores the list from the workspace frame without losing the open conversation, its draft or the list scroll', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([roomWork()]))
    vi.mocked(agentAttentionApi.item).mockResolvedValue(roomWork())
    const first = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /Build the report/ }))
    const editor = await screen.findByRole('textbox', { name: 'Reply editor' })
    await userEvent.type(editor, 'half-written reply')
    const list = screen.getByRole('region', { name: 'Work list' })
    list.scrollTop = 120

    await userEvent.click(screen.getByRole('button', { name: 'Hide list' }))
    expect(listColumn()).toHaveAttribute('inert')
    const show = screen.getByRole('button', { name: 'Show list' })
    expect(show).toHaveFocus()
    expect(screen.getByRole('textbox', { name: 'Reply editor' })).toBe(editor)
    expect(editor).toHaveValue('half-written reply')

    await userEvent.click(show)
    expect(listColumn()).not.toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Hide list' })).toHaveFocus()
    expect(screen.getByRole('region', { name: 'Work list' })).toBe(list)
    expect(list.scrollTop).toBe(120)
    expect(editor).toHaveValue('half-written reply')

    // The choice is remembered for this account: a hidden list stays hidden on the next visit.
    await userEvent.click(screen.getByRole('button', { name: 'Hide list' }))
    first.unmount()
    renderPage()
    expect(await screen.findByRole('button', { name: 'Show list' })).toBeVisible()
    expect(listColumn()).toHaveAttribute('inert')
  })

  it('resizes the list with the keyboard within its bounds, remembers the width and hides it with Enter', async () => {
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    const handle = screen.getByRole('separator', { name: 'Resize list' })
    expect(handle).toHaveAttribute('aria-controls', 'agent-work-list')
    const now = () => Number(handle.getAttribute('aria-valuenow'))
    const start = now()
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(now()).toBe(start + 16)
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(now()).toBe(Number(handle.getAttribute('aria-valuemin')))
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(now()).toBe(Number(handle.getAttribute('aria-valuemin')))
    fireEvent.keyDown(handle, { key: 'End' })
    expect(now()).toBe(Number(handle.getAttribute('aria-valuemax')))
    expect(JSON.parse(localStorage.getItem('rainver:agent-work:layout:user')!)).toMatchObject({ width: now(), collapsed: false })
    fireEvent.keyDown(handle, { key: 'Enter' })
    expect(screen.queryByRole('separator', { name: 'Resize list' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show list' })).toHaveFocus()
  })

  it('Mark unread and return shows a hidden list and focuses the row it returns to', async () => {
    renderPage()
    await openRun()
    await userEvent.click(screen.getByRole('button', { name: 'Hide list' }))
    await userEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Build the report' })).not.toBeInTheDocument())
    expect(listColumn()).not.toHaveAttribute('inert')
    await waitFor(() => expect(row()).toHaveFocus())
  })
  it('Escape from the detail shows a hidden list and focuses the opened row', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([taskWork()]))
    renderPage()
    await openRun()
    await userEvent.click(screen.getByRole('button', { name: 'Hide list' }))
    fireEvent.keyDown(screen.getByRole('heading', { name: 'Build the report' }), { key: 'Escape' })
    expect(listColumn()).not.toHaveAttribute('inert')
    expect(row()).toHaveFocus()
    expect(screen.getByRole('heading', { name: 'Build the report' })).toBeInTheDocument()
  })
})

describe('Agent Work Project filter', () => {
  const project = (id: string, name: string, space: string, extra: Record<string, unknown> = {}) =>
    ({ id, name, space_id: space, status: 'active', current_user_can_read: true, current_user_can_write: false, ...extra })
  // Space A's list spans two server pages; Space B has a Project of the same name, read only, and an archived one.
  const spaceA = [...Array.from({ length: 200 }, (_, index) => project(`a-${index}`, `Filler ${index}`, 'space-a', { current_user_can_write: true })),
    project('a-shared', 'Shared name', 'space-a', { current_user_can_write: true })]
  const spaceB = [project('b-shared', 'Shared name', 'space-b'), project('b-old', 'Beta', 'space-b', { status: 'archived', current_user_can_read: false })]
  beforeEach(() => {
    vi.mocked(projectsApi.list).mockImplementation(async (params = {}, options) => {
      const rows = options?.spaceId === 'space-a' ? spaceA : spaceB
      const offset = params.offset ?? 0
      return { items: rows.slice(offset, offset + (params.limit ?? 50)), total: rows.length, list_version: `v-${options?.spaceId}` } as never
    })
  })
  const openPicker = async () => {
    const filters = screen.getByRole('button', { name: /Filters/ })
    if (filters.getAttribute('aria-expanded') === 'false') fireEvent.click(filters)
    await userEvent.click(screen.getByRole('button', { name: 'Project' }))
    return screen.findByRole('combobox', { name: 'Search Projects by name' })
  }
  const lastQuery = () => vi.mocked(agentAttentionApi.list).mock.lastCall![0]!

  it('finds Projects by name across every page of each Space, labels same names by Space and access, and filters by the exact id', async () => {
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    const search = await openPicker()
    // Each Space is read completely in its own source Space, including Space A's second page.
    await waitFor(() => expect(projectsApi.list).toHaveBeenCalledWith(expect.objectContaining({ offset: 200 }), expect.objectContaining({ spaceId: 'space-a' })))
    expect(projectsApi.list).toHaveBeenCalledWith(expect.objectContaining({ offset: 0 }), expect.objectContaining({ spaceId: 'space-b' }))
    await userEvent.type(search, 'shared')
    const options = await screen.findAllByRole('option', { name: /Shared name/ })
    expect(options.map(option => option.textContent)).toEqual(['Shared nameA · Can edit', 'Shared nameB · Read only'])
    await userEvent.clear(search)
    await userEvent.type(search, 'beta')
    expect(screen.getByRole('option', { name: /Beta/ })).toHaveTextContent('B · Listed only · Archived')
    await userEvent.clear(search)
    await userEvent.type(search, 'shared')
    // Keyboard: the second match, chosen with Enter.
    await userEvent.keyboard('{ArrowDown}{Enter}')
    await waitFor(() => expect(lastQuery()).toMatchObject({ project_id: 'b-shared' }))
    expect(lastQuery().space_id).toBeUndefined()
    const trigger = screen.getByRole('button', { name: 'Project' })
    expect(trigger).toHaveTextContent('Shared name · B')
    expect(trigger).toHaveFocus()
    expect(screen.getByRole('button', { name: /Filters/ })).toHaveAccessibleName(/1 active/)
  })

  it('keeps the Project when the Space filter still includes it, clears it with a notice when it does not, and clears on request', async () => {
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    await openPicker()
    await userEvent.click((await screen.findAllByRole('option', { name: /Shared name.*A · Can edit/ }))[0]!)
    await waitFor(() => expect(lastQuery()).toMatchObject({ project_id: 'a-shared' }))
    choose('Space', 'A')
    await waitFor(() => expect(lastQuery()).toMatchObject({ space_id: 'space-a', project_id: 'a-shared' }))
    choose('Space', 'All Spaces')
    await waitFor(() => expect(lastQuery()).toMatchObject({ project_id: 'a-shared' }))
    expect(lastQuery().space_id).toBeUndefined()
    choose('Space', 'B')
    await waitFor(() => expect(lastQuery()).toMatchObject({ space_id: 'space-b' }))
    expect(lastQuery().project_id).toBeUndefined()
    expect(screen.getByText('Project filter cleared: Shared name is in another Space.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Project' })).toHaveTextContent('All Projects')
    // With a Space chosen, only that Space's Projects are offered.
    vi.mocked(projectsApi.list).mockClear()
    await openPicker()
    expect(await screen.findByRole('option', { name: /Shared name.*B · Read only/ })).toBeVisible()
    expect(screen.queryByRole('option', { name: /A · Can edit/ })).not.toBeInTheDocument()
    expect(projectsApi.list).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ spaceId: 'space-a' }))
    await userEvent.click(screen.getByRole('option', { name: /Shared name.*B · Read only/ }))
    await waitFor(() => expect(lastQuery()).toMatchObject({ project_id: 'b-shared' }))
    expect(screen.queryByText(/Project filter cleared/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear Project filter' }))
    await waitFor(() => expect(lastQuery().project_id).toBeUndefined())
    expect(screen.getByRole('button', { name: 'Project' })).toHaveFocus()
  })

  it('tells same-named Spaces apart the same way in the Space filter and in Project choices', async () => {
    membership.spaces = [{ ...membership.standard[0]!, name: 'Home' }, { ...membership.standard[1]!, name: 'Home', type: 'household' }]
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    const filters = screen.getByRole('button', { name: /Filters/ })
    fireEvent.click(filters)
    fireEvent.click(screen.getByRole('button', { name: 'Space' }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['All Spaces', 'Home · Team Space', 'Home · Family Space'])
    fireEvent.keyDown(screen.getAllByRole('option')[0]!, { key: 'Escape' })
    const search = await openPicker()
    await userEvent.type(search, 'shared')
    const options = await screen.findAllByRole('option', { name: /Shared name/ })
    expect(options.map(option => option.textContent)).toEqual(['Shared nameHome · Family Space · Read only', 'Shared nameHome · Team Space · Can edit'])
    await userEvent.keyboard('{ArrowDown}{Enter}')
    await waitFor(() => expect(lastQuery()).toMatchObject({ project_id: 'a-shared' }))
    expect(screen.getByRole('button', { name: 'Project' })).toHaveTextContent('Shared name · Home · Team Space')
  })

  it('names a Space whose Projects could not be read, offers Retry, and keeps the others', async () => {
    vi.mocked(projectsApi.list).mockImplementation(async (params = {}, options) => {
      if (options?.spaceId === 'space-b') throw new Error('unavailable')
      return { items: spaceA.slice(params.offset ?? 0, (params.offset ?? 0) + (params.limit ?? 50)), total: spaceA.length, list_version: 'v-a' } as never
    })
    renderPage()
    await screen.findByRole('button', { name: /Build the report/ })
    await openPicker()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Projects in B.')
    expect(await screen.findByRole('option', { name: /Shared name/ })).toBeVisible()
    vi.mocked(projectsApi.list).mockImplementation(async (_params, options) =>
      ({ items: options?.spaceId === 'space-b' ? spaceB : [], total: options?.spaceId === 'space-b' ? spaceB.length : 0, list_version: 'v' }) as never)
    // Keyboard Retry: Tab reaches it from the search field; once it starts, focus is back in the search field.
    const search = screen.getByRole('combobox', { name: 'Search Projects by name' })
    expect(search).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(search).toHaveFocus()
    expect(await screen.findByRole('option', { name: /Shared name.*B · Read only/ })).toBeVisible()
    expect(screen.queryByText(/Could not load the Projects/)).not.toBeInTheDocument()
    // Shift+Tab from the search field leaves the picker to the filter before it.
    await userEvent.tab({ shift: true })
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Group' })).toHaveFocus()
  })
})
