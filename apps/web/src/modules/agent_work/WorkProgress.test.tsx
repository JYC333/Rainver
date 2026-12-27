import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionReadState, AgentAttentionStreamFrame, AgentWorkItem, RunTurn } from '@rainver/protocol'
import { ApiRequestError, agentAttentionApi, runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { deferred, page, run, turn, work, workRun } from './fixtures.test-support'
import { WorkProgress } from './WorkProgress'

vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentAttentionApi: { item: vi.fn(), itemResults: vi.fn(), setReadState: vi.fn(), stream: vi.fn(), snapshot: vi.fn(), list: vi.fn(), conversationStatuses: vi.fn() },
  runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(), authorizationRequests: vi.fn(), resume: vi.fn() },
  authorizationRequestsApi: { approve: vi.fn(async () => ({})), reject: vi.fn() },
}))
const access = vi.hoisted(() => ({ role: 'owner' }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-b', preferredSpaceId: 'space-b', spaces: [{ id: 'space-b', name: 'Team', role: access.role }] }) }))
/** The result is a part of its own, whose code may not have downloaded. */
const part = vi.hoisted(() => ({ failure: undefined as Error | undefined }))
vi.mock('./WorkRun', async original => {
  const { WorkRun } = await original<typeof import('./WorkRun')>()
  return { WorkRun: (props: Parameters<typeof WorkRun>[0]) => { if (part.failure) throw part.failure; return <WorkRun {...props} /> } }
})

const task = (overrides: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'task', source_id: 'task-1' }, title: 'Ship it',
  operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }], ...overrides })
const show = (refreshToken = 0) => <MemoryRouter><WorkProgress spaceId="space-b" kind="task" sourceId="task-1" refreshToken={refreshToken}
  empty="Nothing started" hint="A finished turn does not complete the Task." /></MemoryRouter>

beforeEach(() => {
  vi.clearAllMocks(); part.failure = undefined; access.role = 'owner'
  vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => ({ subject: input.subject, state_version: 1, unread: false, manual_unread: false, read_at: '2026-10-21T00:00:00Z' }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id }))
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
})

it('shows one progress for a Task however many executions, retries and delegations it took, and does not call it complete', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ group: 'working', visible_run_count: 4, runs: [
    workRun({ run_id: 'live', status: 'running', started_at: '2026-10-20T12:00:00Z', ended_at: null }),
    workRun({ run_id: 'child', delegation_id: 'delegation', status: 'failed', ended_at: '2026-10-20T11:59:00Z' }),
    workRun({ run_id: 'retried', status: 'failed', retry_superseded: true, ended_at: '2026-10-20T11:00:00Z' }),
    workRun({ run_id: 'first', ended_at: '2026-10-20T10:00:00Z' }),
  ] }))
  const { container } = render(show())
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  expect(screen.getByText('Working')).toBeVisible()
  expect(screen.getByText('A finished turn does not complete the Task.')).toBeVisible()
  expect(vi.mocked(runsApi.turn).mock.calls.map(([id]) => id)).toEqual(['live'])
  expect(container.textContent).not.toMatch(/\bRuns?\b|retried|child|failed/i)
})
it.each([['another version', 'v2'], ['the version it had', 'v1']])('reads once more when access that was taken away is back, at %s', async (_which, version) => {
  let emit: (frame: AgentAttentionStreamFrame) => void = () => {}, reached = 'v1'
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (sink, options) => {
    emit = sink; sink({ type: 'attention.snapshot', seq: 1, version: reached, page: page([]), unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  const reads = () => vi.mocked(agentAttentionApi.item).mock.calls.length
  render(<MemoryRouter><AgentAttentionProvider userId="user"><WorkProgress spaceId="space-b" kind="task" sourceId="task-1" empty="Nothing started" /></AgentAttentionProvider></MemoryRouter>)
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  await waitFor(() => expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1))
  const before = reads()
  reached = version
  await act(async () => emit({ type: 'attention.denied', seq: 2 } as AgentAttentionStreamFrame))
  expect(reads()).toBe(before)
  // A refused tab asks again when the person is back in it.
  await act(async () => { fireEvent(window, new Event('focus')) })
  await waitFor(() => expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2))
  expect(reads()).toBe(before + 1)
  // Told once: the same version is no news on the next return.
  await act(async () => { fireEvent(window, new Event('focus')) })
  expect(reads()).toBe(before + 1)
})
it('reads again for each version the stream reaches, and for all a hidden tab heard once, when it is back', async () => {
  let emit: (frame: AgentAttentionStreamFrame) => void = () => {}
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (sink, options) => {
    emit = sink; sink({ type: 'attention.snapshot', seq: 1, version: 'v1', page: page([]), unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  const reads = () => vi.mocked(agentAttentionApi.item).mock.calls.length
  const say = (seq: number) => act(async () => emit({ type: 'attention.invalidation', seq, version: `v${seq}`, page: null, unread_count: 0, notices: [] }))
  render(<MemoryRouter><AgentAttentionProvider userId="user"><WorkProgress spaceId="space-b" kind="task" sourceId="task-1" empty="Nothing started" /></AgentAttentionProvider></MemoryRouter>)
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  await waitFor(() => expect(agentAttentionApi.stream).toHaveBeenCalled())
  const before = reads()
  await say(2); expect(reads()).toBe(before + 1)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await say(3); await say(4); expect(reads()).toBe(before + 1)
  visibility.mockReturnValue('visible')
  await act(async () => { fireEvent(document, new Event('visibilitychange')); fireEvent(window, new Event('focus')) })
  expect(reads()).toBe(before + 2)
  visibility.mockRestore()
})
it('keeps a decision the Task needs where it can be made, then rereads the Task', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ group: 'needs_you', runs: [workRun({ run_id: 'held', status: 'waiting_for_review', ended_at: null })],
    reasons: [{ kind: 'run_decision', run_id: 'held', responsible: { kind: 'user', id: 'user', display_name: 'Ada' } }] }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: true } }))
  vi.mocked(runsApi.resume).mockResolvedValue({} as never)
  render(show())
  expect(await screen.findByText('Your decision is needed')).toBeVisible()
  const reads = vi.mocked(agentAttentionApi.item).mock.calls.length
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(runsApi.resume).toHaveBeenCalledWith('held', expect.objectContaining({ spaceId: 'space-b' })))
  await waitFor(() => expect(vi.mocked(agentAttentionApi.item).mock.calls.length).toBeGreaterThan(reads))
})
it('opens the Task’s outputs on demand from the server’s own pages', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun({ agent_name: 'Builder' })], next_cursor: null })
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [{ id: 'artifact-1', title: 'Launch report' }], total: 1 } as never)
  render(show())
  fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
  const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
  expect(await within(drawer).findByRole('link', { name: 'Launch report' })).toHaveAttribute('href', '/spaces/space-b/artifacts/artifact-1')
  expect(agentAttentionApi.itemResults).toHaveBeenCalledWith({ kind: 'task', source_id: 'task-1', space_id: 'space-b' }, { cursor: null, limit: 5 }, expect.anything())
})
it('says once that the work left nothing when its isolated checkout holds no changes', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun({ agent_name: 'Builder' })], next_cursor: null })
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id, contract_snapshot_json: { execution_workspace_version: 1 }, workspace_changes: [] }))
  render(show())
  fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
  const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
  expect(await within(drawer).findByText('No files or code changes were left by this work.')).toBeVisible()
  // The current work keeps its entry, because its options do not depend on any file.
  expect(within(within(drawer).getByRole('region', { name: 'Builder' })).getByText('Sharing, data access and reuse')).toBeVisible()
})
it('tells “nothing started” apart from a progress that could not be read', async () => {
  vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('none', 404))
  const view = render(show())
  expect(await screen.findByText('Nothing started')).toBeVisible()
  vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('busy', 503))
  view.rerender(show(1))
  expect(await screen.findByRole('alert')).toHaveTextContent('Progress could not be loaded.')
  expect(screen.queryByText('Nothing started')).not.toBeInTheDocument()
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('The report is ready.')).toBeVisible()
})
/** The Task's reply is a message in a conversation, so the turn shown here is where it can be confirmed. */
const reply = (id: string, session: string) => ({ subject: { kind: 'message' as const, schema_version: 1 as const, message_id: id, revision: `${id}-v1` },
  unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session })
/** The version of a reply the server says a turn shows. */
const shown = (id: string, version = 'v1') => ({ kind: 'message' as const, schema_version: 1 as const, message_id: id, revision: `${id}-${version}` })
const spoken = () => task({ unread_session_ids: ['here', 'there'], read_states: [reply('m-latest', 'here'), reply('m-there', 'there')], runs: [
  workRun({ run_id: 'latest', session_id: 'here', agent_name: 'Builder' }),
  workRun({ run_id: 'other', session_id: 'there', agent_id: 'reviewer', agent_name: 'Reviewer', ended_at: '2026-10-20T11:00:00Z' })] })
it('confirms the reply it shows by its own message, and links to the unread one it does not', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(spoken())
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: shown('m-latest') }))
  render(show())
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
  expect(agentAttentionApi.setReadState).toHaveBeenCalledWith(expect.objectContaining({ subject: spoken().read_states[0]!.subject, state_version: 0, action: 'read' }), expect.anything())
  expect(screen.getAllByRole('link').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['Conversation with Reviewer', '/spaces/space-b/agents/reviewer/chat?session=there']])
})
it.each(['never arrived', 'had been recorded'])('confirms again what a change of role interrupted, when the first confirmation %s', async first => {
  const latest = spoken().read_states[0]!
  const read = { ...latest, unread: false, state_version: 1, read_at: '2026-10-21T00:00:00Z' }
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ unread_session_ids: ['here'], read_states: [latest], runs: [spoken().runs[0]!] }))
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: shown('m-latest') }))
  vi.mocked(agentAttentionApi.setReadState).mockImplementationOnce((_input, options) => new Promise((_, reject) => { options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)) }))
  if (first === 'had been recorded') vi.mocked(agentAttentionApi.setReadState).mockRejectedValueOnce(new ApiRequestError('changed', 409, undefined, { current: read }))
  const view = render(show())
  await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
  const items = vi.mocked(agentAttentionApi.item).mock.calls.length
  access.role = 'member'
  view.rerender(show())
  await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(2))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(screen.getByText('The report is ready.')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('link', { name: 'Conversation with Builder' })).toBeNull()
  // The new role reads the work once for itself. Nothing was in conflict, so it is not read again for that; and it is confirmed once.
  expect(agentAttentionApi.item).toHaveBeenCalledTimes(items + 1)
  access.role = 'admin'
  view.rerender(show())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(2)
})
it.each(['failed read', 'unnamed reply', 'summary access'])('confirms no reply without showing it: %s', async kind => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...spoken(), ...(kind === 'summary access' ? { access_level: 'summary' as const } : {}) })
  if (kind === 'failed read') vi.mocked(runsApi.turn).mockRejectedValue(new ApiRequestError('busy', 503))
  render(show())
  if (kind === 'unnamed reply') await screen.findByText('The report is ready.')
  else if (kind === 'failed read') await screen.findByRole('alert')
  else await screen.findByText(/summary/i)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
})

describe('what a turn on the page lets it confirm', () => {
  /** Every exact version this page asked to have read, in order. */
  const asked = () => vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([input]) => input.subject)
  const ways = () => screen.queryAllByRole('link').map(link => link.textContent)
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  const unread = (subject: AgentAttentionReadState['subject']): AgentAttentionReadState => ({ subject, unread: true, manual_unread: false, read_at: null, state_version: 0 })
  const result = (run_id: string, attempt_id = `${run_id}-1`) => ({ kind: 'run_result' as const, schema_version: 1 as const, run_id, attempt_id, revision: 'succeeded' })
  const builder = (id: string, ended_at = '2026-10-20T12:00:00Z') => workRun({ run_id: id, session_id: 'here', agent_name: 'Builder', ended_at })

  it.each<[string, Partial<RunTurn> | null]>([
    ['shows another version of it', { reading_subject: shown('m-latest', 'v2') }],
    ['shows none of its text', { parts: [], reading_subject: null }],
    ['comes from a server that does not name it', {}],
    ['cannot be read', null],
  ])('leaves the current reply unread, with the way to it, when its turn %s', async (_name, read) => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(spoken())
    vi.mocked(runsApi.turn).mockImplementation(async id => { if (read) return turn({ run_id: id, ...read }); throw new ApiRequestError('busy', 503) })
    render(show())
    expect(await screen.findByRole('link', { name: 'Conversation with Builder' })).toHaveAttribute('href', '/spaces/space-b/agents/agent-b/chat?session=here')
    expect(ways()).toEqual(['Conversation with Builder', 'Conversation with Reviewer'])
    await settle()
    expect(asked()).toEqual([])
  })
  it('offers the conversation of a reply whose part of the page cannot load, and of the one after it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    part.failure = new TypeError('Failed to fetch dynamically imported module: /assets/WorkRun.js')
    vi.mocked(agentAttentionApi.item).mockResolvedValue(spoken())
    const view = render(show())
    expect(await screen.findByText('This part of Rainver could not be loaded')).toBeVisible()
    expect(ways()).toEqual(['Conversation with Builder', 'Conversation with Reviewer'])
    const newer = builder('newer', '2026-10-20T13:00:00Z')
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...spoken(), runs: [newer, ...spoken().runs], read_states: [reply('m-newer', 'here'), ...spoken().read_states] })
    view.rerender(show(1))
    await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(2))
    await settle()
    expect(ways()).toEqual(['Conversation with Builder', 'Conversation with Reviewer'])
    // Nothing was shown, so nothing was read. A failure does not stand in the way of a later result.
    expect(asked()).toEqual([])
    part.failure = undefined
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...spoken(), runs: [builder('last', '2026-10-20T14:00:00Z'), newer, ...spoken().runs] })
    view.rerender(show(2))
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(vi.mocked(runsApi.turn).mock.calls.map(([id]) => id)).toEqual(['last'])
  })
  it('does not offer the conversation of a reply that is still loading', async () => {
    const pending = deferred<RunTurn>()
    vi.mocked(agentAttentionApi.item).mockResolvedValue(spoken())
    vi.mocked(runsApi.turn).mockReturnValueOnce(pending.promise)
    render(show())
    expect(await screen.findByRole('link', { name: 'Conversation with Reviewer' })).toBeVisible()
    expect(ways()).toEqual(['Conversation with Reviewer'])
    await act(async () => pending.resolve(turn({ run_id: 'latest', reading_subject: shown('m-latest') })))
    expect(asked()).toEqual([shown('m-latest')])
    expect(ways()).toEqual(['Conversation with Reviewer'])
  })
  it.each([['not read yet', {}], ['marked unread by hand', { manual_unread: true, state_version: 3 }]])('keeps the way to an older reply %s in the conversation whose latest one it confirms', async (_name, older) => {
    const held = (latest = {}) => task({ unread_session_ids: ['here'], runs: [builder('latest'), builder('older', '2026-10-20T11:00:00Z')],
      read_states: [{ ...reply('m-latest', 'here'), ...latest }, { ...reply('m-older', 'here'), ...older }] })
    vi.mocked(agentAttentionApi.item).mockResolvedValue(held())
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: shown('m-latest') }))
    const view = render(show())
    await waitFor(() => expect(asked()).toEqual([shown('m-latest')]))
    expect(ways()).toEqual(['Conversation with Builder'])
    vi.mocked(agentAttentionApi.item).mockResolvedValue(held({ unread: false, state_version: 1 }))
    view.rerender(show(1))
    await waitFor(() => expect(runsApi.turn).toHaveBeenCalledTimes(2))
    await settle()
    expect(ways()).toEqual(['Conversation with Builder'])
    expect(asked()).toEqual([shown('m-latest')])
  })
  it.each(['marked unread afterwards', 'refused'])('offers the conversation once the reply it confirmed is %s, and does not confirm it again', async then => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(spoken())
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: shown('m-latest') }))
    if (then === 'refused') vi.mocked(agentAttentionApi.setReadState).mockRejectedValueOnce(new ApiRequestError('busy', 503))
    const view = render(show())
    await waitFor(() => expect(asked()).toEqual([shown('m-latest')]))
    if (then !== 'refused') {
      expect(ways()).toEqual(['Conversation with Reviewer'])
      vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...spoken(), read_states: [{ ...reply('m-latest', 'here'), manual_unread: true, state_version: 2 }, reply('m-there', 'there')] })
      view.rerender(show(1))
    }
    expect(await screen.findByRole('link', { name: 'Conversation with Builder' })).toBeVisible()
    await settle()
    expect(ways()).toEqual(['Conversation with Builder', 'Conversation with Reviewer'])
    expect(asked()).toHaveLength(1)
  })
  it.each([true, false])('confirms a version it learns of later only from a turn read since then (that read succeeds: %s)', async succeeds => {
    const next = deferred<RunTurn>()
    vi.mocked(agentAttentionApi.item).mockImplementation(async target => target.runs_cursor
      ? task({ unread_session_ids: ['far', 'here'], runs: [workRun({ run_id: 'far', session_id: 'far', agent_id: 'scout', agent_name: 'Scout', ended_at: '2026-10-20T11:00:00Z' })],
        read_states: [{ ...reply('m-latest', 'here'), subject: shown('m-latest', 'v2') }, reply('m-far', 'far')] })
      : task({ unread_session_ids: ['far', 'here'], runs: [builder('latest')], read_states: [], runs_next_cursor: 'next' }))
    vi.mocked(runsApi.turn).mockResolvedValueOnce(turn({ run_id: 'latest', reading_subject: shown('m-latest') })).mockReturnValueOnce(next.promise)
    render(show())
    expect(await screen.findByRole('link', { name: 'Conversation with Builder' })).toBeVisible()
    // No loaded execution speaks in the other conversation, so it is found by loading more of them.
    fireEvent.click(screen.getByRole('button', { name: 'Show more conversations' }))
    expect(await screen.findByRole('link', { name: 'Conversation with Scout' })).toHaveAttribute('href', '/spaces/space-b/agents/scout/chat?session=far')
    expect(screen.queryByRole('button', { name: 'Show more conversations' })).not.toBeInTheDocument()
    await settle()
    expect(screen.getByText('The report is ready.')).toBeVisible()
    expect(asked()).toEqual([])
    await act(async () => { if (succeeds) next.resolve(turn({ run_id: 'latest', reading_subject: shown('m-latest', 'v2') })); else next.reject(new ApiRequestError('busy', 503)) })
    await settle()
    expect(asked()).toEqual(succeeds ? [shown('m-latest', 'v2')] : [])
    expect(ways()).toEqual(succeeds ? ['Conversation with Scout'] : ['Conversation with Scout', 'Conversation with Builder'])
  })
  it.each<[string, Partial<RunTurn>, boolean]>([
    ['the server names that very result', { reading_subject: result('only') }, true],
    ['the server names another attempt', { reading_subject: result('only', 'only-2') }, false],
    ['the turn has not ended', { state: 'working', reading_subject: null }, false],
    ['an older server names no version', {}, true],
    ['an older server names another attempt', { result_version: { attempt_id: 'only-2', revision: 'succeeded' } }, false],
    ['an older server shows a turn that has not ended', { state: 'working' }, false],
  ])('confirms a result without a conversation when %s: %#', async (_name, read, confirmed) => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ runs: [workRun({ run_id: 'only' })], read_states: [unread(result('only'))] }))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, ...read }))
    render(show())
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    await settle()
    expect(asked()).toEqual(confirmed ? [result('only')] : [])
  })
  it.each([true, false])('reads earlier results only with the current one as it stands now on the page (that read succeeds: %s)', async succeeds => {
    const next = deferred<RunTurn>()
    vi.mocked(agentAttentionApi.item).mockImplementation(async target => target.runs_cursor
      ? task({ runs: [workRun({ run_id: 'earlier', ended_at: '2026-10-20T10:00:00Z' })], read_states: [unread(result('earlier'))] })
      : task({ group: 'needs_you', runs: [workRun({ run_id: 'only' })], read_states: [unread(result('only'))], runs_next_cursor: 'next' }))
    vi.mocked(runsApi.turn).mockResolvedValueOnce(turn({ run_id: 'only', reading_subject: result('only') })).mockReturnValueOnce(next.promise)
    render(show())
    await waitFor(() => expect(asked()).toEqual([result('only')]))
    fireEvent.click(screen.getByRole('button', { name: 'Show more items that need you' }))
    await waitFor(() => expect(runsApi.turn).toHaveBeenCalledTimes(2))
    await settle()
    expect(asked()).toEqual([result('only')])
    await act(async () => { if (succeeds) next.resolve(turn({ run_id: 'only', reading_subject: result('only') })); else next.reject(new ApiRequestError('busy', 503)) })
    await settle()
    expect(asked()).toEqual(succeeds ? [result('only'), result('earlier')] : [result('only')])
  })
  it('confirms a decision and an authorization by the controls that show them, not the result of the same execution', async () => {
    const decision = (run_id: string) => ({ kind: 'run_decision' as const, schema_version: 1 as const, run_id, revision: 'waiting' })
    const authorization = (id: string) => ({ kind: 'authorization' as const, schema_version: 1 as const, authorization_request_id: id, revision: 'pending' })
    const waits = (kind: 'run_decision' | 'authorization', run_id: string) => ({ kind, run_id, responsible: { kind: 'user' as const, id: 'user', display_name: 'Ada' } })
    vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ group: 'needs_you', runs: ['held', 'also-held'].map(run_id => workRun({ run_id, status: 'waiting_for_review', ended_at: null })),
      reasons: [waits('run_decision', 'held'), waits('authorization', 'also-held')] as AgentWorkItem['reasons'],
      read_states: [decision('held'), result('held'), result('also-held'), authorization('asked'), authorization('settled')].map(unread) }))
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: id === 'held' } }))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'blocked', blocked_on: 'run_decision', reading_subject: null }))
    vi.mocked(runsApi.authorizationRequests).mockImplementation(async id => (id === 'also-held' ? [{ id: 'asked', status: 'pending' }, { id: 'settled', status: 'approved' }] : []) as never)
    render(show())
    await waitFor(() => expect(asked()).toHaveLength(2))
    await settle()
    expect(asked()).toEqual(expect.arrayContaining([decision('held'), authorization('asked')]))
    expect(asked()).toHaveLength(2)
  })
})

describe('what a change of access leaves of a decision and a result', () => {
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  const subject = (kind: 'run_decision' | 'authorization' | 'run_result', id: string) => (kind === 'run_decision' ? { kind, schema_version: 1, run_id: id, revision: 'waiting' }
    : kind === 'authorization' ? { kind, schema_version: 1, authorization_request_id: id, revision: 'pending' }
    : { kind, schema_version: 1, run_id: id, attempt_id: `${id}-1`, revision: 'succeeded' }) as AgentAttentionReadState['subject']
  const unread = (of: AgentAttentionReadState['subject']): AgentAttentionReadState => ({ subject: of, unread: true, manual_unread: false, read_at: null, state_version: 0 })
  /** Every version asked to have read since the change, in order. */
  let before = 0
  const asked = () => vi.mocked(agentAttentionApi.setReadState).mock.calls.slice(before).map(([input]) => input.subject)
  const heldBack = () => vi.mocked(agentAttentionApi.setReadState).mockImplementationOnce((_input, options) => new Promise((_, reject) => {
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason)) }))
  const change = (view: ReturnType<typeof render>, role = 'member') => {
    before = vi.mocked(agentAttentionApi.setReadState).mock.calls.length
    access.role = role
    view.rerender(show())
  }
  const again = () => screen.queryAllByRole('button', { name: 'Try again' })
  /** Two Runs wait: the current one in the result, the other in a card of its own. */
  const waiting = () => task({ group: 'needs_you', runs: ['held', 'also-held'].map(run_id => workRun({ run_id, status: 'waiting_for_review', ended_at: null })),
    reasons: ['held', 'also-held'].map(run_id => ({ kind: 'run_decision', run_id, responsible: { kind: 'user', id: 'user', display_name: 'Ada' } })) as AgentWorkItem['reasons'],
    read_states: ['held', 'also-held'].map(id => unread(subject('run_decision', id))) })
  const paused = (id: string) => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: true } })
  const openWaiting = async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(waiting())
    vi.mocked(runsApi.get).mockImplementation(async id => paused(id))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'blocked', blocked_on: 'run_decision', reading_subject: null }))
    heldBack()
    const view = render(show())
    await waitFor(() => expect(again()).toHaveLength(2))
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    return view
  }

  it('confirms no decision for the new role until its own reads have shown it, then each once', async () => {
    const view = await openWaiting()
    const runReads = { held: deferred<Run>(), 'also-held': deferred<Run>() }, permits = { held: deferred<never[]>(), 'also-held': deferred<never[]>() }
    vi.mocked(runsApi.get).mockImplementation(id => runReads[id as 'held'].promise)
    vi.mocked(runsApi.authorizationRequests).mockImplementation(id => permits[id as 'held'].promise)
    change(view)
    expect(again()).toHaveLength(0)
    await settle()
    expect(asked()).toEqual([])
    // The Run alone is not the decision: what may be done about it is read for this role too.
    await act(async () => { runReads.held.resolve(paused('held')); runReads['also-held'].resolve(paused('also-held')) })
    await settle()
    expect(again()).toHaveLength(0)
    expect(asked()).toEqual([])
    await act(async () => permits.held.resolve([]))
    await settle()
    expect(asked()).toEqual([subject('run_decision', 'held')])
    await act(async () => permits['also-held'].resolve([]))
    await settle()
    expect(again()).toHaveLength(2)
    expect(asked()).toEqual([subject('run_decision', 'held'), subject('run_decision', 'also-held')])
  })

  it.each(['the Run', 'what may be done about it'])('shows and confirms nothing of a decision when the new role cannot read %s', async what => {
    const view = await openWaiting()
    if (what === 'the Run') vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('gone', 404))
    else vi.mocked(runsApi.authorizationRequests).mockRejectedValue(new ApiRequestError('busy', 503))
    change(view)
    await settle()
    expect(again()).toHaveLength(0)
    expect(asked()).toEqual([])
    // Back in the role that may: shown again, and only then confirmed.
    vi.mocked(runsApi.get).mockImplementation(async id => paused(id))
    vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
    change(view, 'owner')
    await waitFor(() => expect(again()).toHaveLength(2))
    await settle()
    expect(asked()).toEqual(expect.arrayContaining(['held', 'also-held'].map(id => subject('run_decision', id))))
    expect(asked()).toHaveLength(2)
  })

  it('does not take the requests of one pause for those of the next', async () => {
    const pausedOn = (id: string) => run({ id: 'held', status: 'waiting_for_review', error_json: { authorization_request_id: id } })
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...waiting(), runs: [waiting().runs[0]!], reasons: [waiting().reasons[0]!], read_states: ['first', 'second'].map(id => unread(subject('authorization', id))) })
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'blocked', blocked_on: 'authorization', reading_subject: null }))
    vi.mocked(runsApi.get).mockResolvedValue(pausedOn('first'))
    vi.mocked(runsApi.authorizationRequests).mockResolvedValueOnce([{ id: 'first', status: 'pending', reason: 'Read the calendar' }] as never)
    render(show())
    expect(await screen.findByText('Read the calendar')).toBeVisible()
    const next = deferred<never>()
    vi.mocked(runsApi.authorizationRequests).mockReturnValueOnce(next.promise)
    vi.mocked(runsApi.get).mockResolvedValue(pausedOn('second'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve authorization' }))
    await waitFor(() => expect(screen.queryByText('Read the calendar')).toBeNull())
    await act(async () => next.resolve([{ id: 'second', status: 'pending', reason: 'Send the mail' }] as never))
    expect(screen.getByText('Send the mail')).toBeVisible()
    before = 0
    await waitFor(() => expect(asked()).toEqual(['first', 'second'].map(id => subject('authorization', id))))
  })

  it.each(['answers', 'is refused'])('reads earlier results for the new role only with the current one it has read itself, whose turn %s', async then => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ runs: [workRun({ run_id: 'only' }), workRun({ run_id: 'earlier', ended_at: '2026-10-20T10:00:00Z' })],
      read_states: ['only', 'earlier'].map(id => unread(subject('run_result', id))) }))
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: subject('run_result', id) as RunTurn['reading_subject'] }))
    heldBack()
    const view = render(show())
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    const next = deferred<RunTurn>()
    vi.mocked(runsApi.turn).mockReturnValue(next.promise)
    change(view)
    await settle()
    expect(screen.queryByText('The report is ready.')).toBeNull()
    expect(asked()).toEqual([])
    await act(async () => { if (then === 'answers') next.resolve(turn({ run_id: 'only', reading_subject: subject('run_result', 'only') as RunTurn['reading_subject'] })); else next.reject(new ApiRequestError('no', 403)) })
    await settle()
    expect(asked()).toEqual(then === 'answers' ? [subject('run_result', 'only'), subject('run_result', 'earlier')] : [])
  })

  it.each(['names them', 'is refused'])('reads results for the new role only once the work, read with it, %s', async then => {
    const both = task({ runs: [workRun({ run_id: 'only' }), workRun({ run_id: 'earlier', ended_at: '2026-10-20T10:00:00Z' })],
      read_states: ['only', 'earlier'].map(id => unread(subject('run_result', id))) })
    vi.mocked(agentAttentionApi.item).mockResolvedValue(both)
    vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, reading_subject: subject('run_result', id) as RunTurn['reading_subject'] }))
    heldBack()
    const view = render(show())
    await waitFor(() => expect(agentAttentionApi.setReadState).toHaveBeenCalledTimes(1))
    const next = deferred<AgentWorkItem>()
    vi.mocked(agentAttentionApi.item).mockReturnValue(next.promise)
    change(view)
    await settle()
    // The current result was read and shown for this role; what of the work it may confirm is not known yet.
    expect(screen.getByText('The report is ready.')).toBeVisible()
    expect(asked()).toEqual([])
    await act(async () => { if (then === 'names them') next.resolve(both); else next.reject(new ApiRequestError('gone', 404)) })
    await settle()
    expect(asked()).toEqual((then === 'names them' ? ['only', 'earlier'] : []).map(id => subject('run_result', id)))
    if (then === 'is refused') expect(screen.queryByText('The report is ready.')).toBeNull()
  })
})

it('asks again for a Run it was refused with each new answer that names it, changed or not', async () => {
  const change = (title: string) => vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ title }))
  change('Ship it')
  vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('gone', 404))
  const view = render(show())
  expect(await screen.findByRole('alert')).toBeVisible()
  const reads = vi.mocked(runsApi.get).mock.calls.length
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
  view.rerender(show(1))
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(runsApi.get).toHaveBeenCalledTimes(reads + 1)
  // One it may read is not asked for again by an answer that says nothing new.
  view.rerender(show(2))
  await waitFor(() => expect(agentAttentionApi.item).toHaveBeenCalledTimes(3))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(runsApi.get).toHaveBeenCalledTimes(reads + 1)
  change('Ship it today')
  view.rerender(show(3))
  await waitFor(() => expect(runsApi.get).toHaveBeenCalledTimes(reads + 2))
})

it('asks for a refused Run once more when its outputs are listed, and once refused again in neither place', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun(), workRun({ run_id: 'readable', agent_name: 'Reviewer' })], next_cursor: null } as never)
  vi.mocked(runsApi.get).mockImplementation(async id => { if (id !== 'readable') throw new ApiRequestError('gone', 404); return run({ id }) })
  render(show())
  expect(await screen.findByRole('alert')).toBeVisible()
  const readsOf = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([read]) => read === id).length
  const reads = readsOf(workRun().run_id)
  expect(reads).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: 'Outputs and options' }))
  const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
  expect(await within(drawer).findByRole('alert')).toHaveTextContent(/no longer accessible/)
  await waitFor(() => expect(readsOf('readable')).toBe(1))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
  // Each of the two places asked once.
  expect(readsOf(workRun().run_id)).toBe(reads + 2)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
  expect(readsOf(workRun().run_id)).toBe(reads + 2)
  expect(screen.queryByText('The report is ready.')).toBeNull()
})
