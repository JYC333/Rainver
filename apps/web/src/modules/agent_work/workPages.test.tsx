import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionReadState, AgentAttentionStreamFrame, AgentWorkItem } from '@rainver/protocol'
import { ApiRequestError, agentAttentionApi, runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { clearConversationPageCache } from '../../lib/conversationPageCache'
import AgentWorkPage from './AgentWorkPage'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import { ConversationDetail } from './ConversationDetail'
import { deferred, page, run, turn, work, workRun } from './fixtures.test-support'
import { SessionConversation, WorkConversation, WorkRun } from './lazyParts'
import { WorkProgress } from './WorkProgress'

// What one open work gives back of what was refused, and to whom its further pages belong, where it is shown:
// on the page of its Task and in Agent Work.
vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentAttentionApi: { conversationStatuses: vi.fn(async () => { throw new Error('unavailable') }), list: vi.fn(), item: vi.fn(), itemResults: vi.fn(), conversation: vi.fn(), setReadState: vi.fn(), recordViews: vi.fn(), stream: vi.fn(), snapshot: vi.fn(async () => { throw new Error('unavailable') }) },
  runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(async () => ({ items: [], total: 0 })), authorizationRequests: vi.fn(async () => []), resume: vi.fn() },
}))
// Only what stands beside the conversation is of interest here.
vi.mock('./WorkConversation', async original => ({ ...await original<typeof import('./WorkConversation')>(), SessionConversation: (props: { pendingControls?: import('react').ReactNode }) => <>{props.pendingControls}</> }))
const reader = vi.hoisted(() => ({ role: 'owner' }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: null, preferredSpaceId: 'space-b', spaces: [{ id: 'space-b', name: 'Team', type: 'team', role: reader.role, created_at: '2026-01-05T12:00:00Z' }] }) }))

type Asked = { cursor?: string; signal?: AbortSignal; answer: ReturnType<typeof deferred<AgentWorkItem>> }
/** Each read of the work; answered by `server`, or by hand once `hold` is set. */
let asked: Asked[], server: (cursor?: string) => AgentWorkItem, hold: boolean
let refused: Set<string>
let sink: ((frame: AgentAttentionStreamFrame) => void) | undefined, seq: number, token: number
let view: ReturnType<typeof render>

const refusal = (status = 403) => new ApiRequestError('Forbidden', status)
const settle = (ms = 25) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const readsOf = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([read]) => read === id).length
const receipts = () => vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([input]) => `${input.subject.kind}:${'run_id' in input.subject ? input.subject.run_id : ''}`)
const card = (id: string) => document.querySelector(`[data-decision-run="${id}"]`)
const withheld = (id: string) => /not shared with you|no longer accessible/.test(card(id)?.textContent ?? '')
const more = () => screen.getByRole('button', { name: 'Show more items that need you' })
const answer = async (index: number, value: AgentWorkItem | Error) => { await act(async () => { if (value instanceof Error) asked[index]!.answer.reject(value); else asked[index]!.answer.resolve(value) }); await settle() }

const unread = (kind: 'run_decision' | 'run_result', id: string) => ({ subject: { kind, schema_version: 1, run_id: id, revision: 'v1', ...(kind === 'run_result' ? { attempt_id: 'a1' } : {}) },
  unread: true, manual_unread: false, read_at: null, state_version: 0 }) as AgentAttentionReadState
const decision = (id: string) => ({ kind: 'run_decision' as const, run_id: id, responsible: { kind: 'user' as const, id: 'user', display_name: 'Ada' } })
/** A window of the work: Runs waiting for a decision beside results that have ended. */
const part = ({ held = [], ended = [], next = null, title = 'Ship it' }: { held?: string[]; ended?: string[]; next?: string | null; title?: string }) => work({
  identity: { kind: 'task', source_id: 'task-1' }, work_key: 'task-work', title, group: 'needs_you', visible_run_count: 9,
  operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }], runs_next_cursor: next, reasons: held.map(decision),
  runs: [...held.map(id => workRun({ run_id: id, status: 'waiting_for_review', turn_state: 'blocked', ended_at: null })), ...ended.map(id => workRun({ run_id: id, ended_at: '2026-10-20T10:00:00Z' }))],
  read_states: [...held.map(id => unread('run_decision', id)), ...ended.map(id => unread('run_result', id))],
})

const places = {
  'the Task’s page': {
    element: () => <MemoryRouter><WorkProgress spaceId="space-b" kind="task" sourceId="task-1" refreshToken={token} empty="Nothing has started." /></MemoryRouter>,
    open: async () => {},
    reread: async () => { token++; view.rerender(place.element()) },
  },
  'Agent Work': {
    element: () => <MemoryRouter initialEntries={['/agent-work']}><AgentAttentionProvider userId="user"><AgentWorkPage /></AgentAttentionProvider></MemoryRouter>,
    open: async () => { fireEvent.click(await screen.findByRole('button', { name: /Ship it/ })); await screen.findByRole('heading', { name: 'Ship it' }) },
    reread: async () => { await act(async () => sink!({ type: 'attention.invalidation', seq: ++seq, version: `v${seq}`, page: null, unread_count: 1, notices: [] })) },
  },
}
let place: (typeof places)[keyof typeof places]
const start = async (name: keyof typeof places) => {
  place = places[name]
  view = render(place.element())
  await place.open()
  await settle(60)
}
const reread = async () => { await place.reread(); await settle(60) }
const become = async (role: string) => { reader.role = role; view.rerender(place.element()); await settle(60) }

// The result and the conversation are parts of their own; their code is there before anything is counted.
// One after another: of two imports at once, one gets the module itself and not its stand-in.
beforeAll(async () => { for (const part of [SessionConversation, WorkConversation, WorkRun]) await part.preload() })
beforeEach(() => {
  vi.clearAllMocks(); clearConversationPageCache(); localStorage.clear()
  asked = []; hold = false; refused = new Set(); seq = 1; token = 0; reader.role = 'owner'
  Element.prototype.scrollTo = vi.fn()
  vi.mocked(agentAttentionApi.item).mockImplementation((input, options) => {
    const read: Asked = { cursor: input.runs_cursor ?? undefined, signal: options?.signal, answer: deferred() }
    asked.push(read)
    if (!hold) read.answer.resolve(structuredClone(server(read.cursor)))
    return read.answer.promise
  })
  vi.mocked(agentAttentionApi.list).mockImplementation(async () => page([server()], { counts: { needs_you: 1, recently_finished: 0, working: 0, waiting: 0, idle: 0 } }))
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (onFrame, options) => {
    sink = onFrame
    onFrame({ type: 'attention.snapshot', seq: 1, version: 'v1', page: await agentAttentionApi.list({ scope: 'mine', view: 'current', cursor: undefined }, options), unread_count: 0, notices: [] })
    await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.mocked(agentAttentionApi.recordViews).mockResolvedValue({ read_count: 0, read_states: [] })
  vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => ({ subject: input.subject, state_version: input.state_version + 1, unread: false, manual_unread: false, read_at: '2026-10-21T00:00:00Z' }))
  vi.mocked(runsApi.get).mockImplementation(async id => {
    if (refused.has(id)) throw refusal()
    return run({ id, status: id.startsWith('held') ? 'waiting_for_review' : 'succeeded', ...(id.startsWith('held') ? { ended_at: null, error_json: { supervisor_review: true } } : {}) })
  })
  vi.mocked(runsApi.turn).mockImplementation(async id => {
    if (refused.has(id)) throw refusal()
    return id.startsWith('held') ? turn({ run_id: id, state: 'blocked', blocked_on: 'run_decision', parts: [] }) : turn({ run_id: id, reading_subject: unread('run_result', id).subject as never })
  })
})
afterEach(() => { cleanup() })

describe.each(Object.keys(places) as (keyof typeof places)[])('a Run refused on %s', name => {
  it('comes back with the next answer that names it, also an unchanged one, and is asked for once', async () => {
    server = () => part({ held: ['held-1', 'held-2'] })
    refused.add('held-2')
    await start(name)
    expect(withheld('held-2')).toBe(true)
    const first = readsOf('held-1'), second = readsOf('held-2'), told = receipts()
    expect(told).toEqual(['run_decision:held-1'])
    refused.clear()
    await reread()
    expect(withheld('held-2')).toBe(false)
    expect(within(card('held-2') as HTMLElement).getByRole('button', { name: 'Try again' })).toBeEnabled()
    // Its own read and the first of following it while it waits.
    expect(readsOf('held-2')).toBe(second + 2)
    // The one that was never lost is neither read again nor reported again.
    expect(readsOf('held-1')).toBe(first)
    expect(receipts()).toEqual([...told, 'run_decision:held-2'])
    await reread()
    expect([readsOf('held-1'), readsOf('held-2')]).toEqual([first, second + 2])
    expect(receipts()).toHaveLength(2)
  })

  it('that is refused again is asked for once an answer, never by itself', async () => {
    server = () => part({ held: ['held-1', 'held-2'] })
    refused.add('held-2')
    await start(name)
    const before = readsOf('held-2')
    await reread()
    expect(readsOf('held-2')).toBe(before + 1)
    await settle(80)
    expect(readsOf('held-2')).toBe(before + 1)
    expect(withheld('held-2')).toBe(true)
    expect(receipts()).toEqual(['run_decision:held-1'])
  })

  it('stays out when the person loads a page that does not name it', async () => {
    server = cursor => cursor ? part({ held: ['held-3'] }) : part({ held: ['held-1', 'held-2'], next: 'more' })
    refused.add('held-2')
    await start(name)
    const before = readsOf('held-2')
    refused.clear()
    fireEvent.click(more())
    await settle(60)
    expect(within(card('held-3') as HTMLElement).getByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(readsOf('held-2')).toBe(before)
    expect(withheld('held-2')).toBe(true)
    await reread()
    expect(withheld('held-2')).toBe(false)
  })

  it('is not given back by an answer asked for before it was refused', async () => {
    server = () => part({ held: ['held-1', 'held-2'] })
    const slow = deferred<Run>()
    vi.mocked(runsApi.get).mockImplementation(async id => id === 'held-2' ? slow.promise : run({ id, status: 'waiting_for_review', ended_at: null, error_json: { supervisor_review: true } }))
    await start(name)
    const reads = readsOf('held-2')
    hold = true
    await reread()
    const last = asked.length - 1
    await act(async () => slow.reject(refusal()))
    expect(withheld('held-2')).toBe(true)
    hold = false
    await answer(last, part({ held: ['held-1', 'held-2', 'held-3'], title: 'Ship it today' }))
    expect(card('held-3')).not.toBeNull()
    expect(withheld('held-2')).toBe(true)
    expect(readsOf('held-2')).toBe(reads)
  })
})

describe('a Run refused beside a conversation', () => {
  it('comes back when the conversation is checked again to the same answer, and stays out when refused again', async () => {
    vi.mocked(agentAttentionApi.conversation).mockImplementation(async () => ({ runs: [workRun({ run_id: 'held-1' })], next_cursor: null, reasons: [decision('held-1')], task_ids: [] }) as never)
    const nothing = () => {}
    const detail = (revision: number) => <MemoryRouter><ConversationDetail onDenied={nothing} onRefresh={nothing} onClose={nothing} onChanged={nothing} compact={false} loading={false} listError={null} refreshToken={0} revision={revision}
      target={{ space_id: 'space-b', session_id: 'session-b', title: 'Plan', project_id: null } as never} /></MemoryRouter>
    refused.add('held-1')
    view = render(detail(0))
    await settle(60)
    expect(withheld('held-1')).toBe(true)
    const reads = readsOf('held-1')
    view.rerender(detail(1))
    await settle(60)
    expect(readsOf('held-1')).toBe(reads + 1)
    expect(withheld('held-1')).toBe(true)
    refused.clear()
    view.rerender(detail(2))
    await settle(60)
    expect(within(card('held-1') as HTMLElement).getByRole('button', { name: 'Try again' })).toBeEnabled()
  })
})

describe('the outputs of a work, already open', () => {
  it('read a refused Run again when the work gives it back, and once for both places', async () => {
    server = () => part({ ended: ['only'] })
    vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun({ run_id: 'only' })], next_cursor: null } as never)
    refused.add('only')
    await start('the Task’s page')
    fireEvent.click(screen.getByRole('button', { name: 'Outputs and options' }))
    const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
    expect(await within(drawer).findByRole('alert')).toHaveTextContent(/no longer accessible/)
    await settle()
    refused.clear()
    await reread()
    expect(within(drawer).queryByRole('alert')).toBeNull()
    expect(await within(drawer).findByText('No files or code changes were left by this work.')).toBeVisible()
    expect(agentAttentionApi.itemResults).toHaveBeenCalledTimes(1)
  })
})

describe.each(Object.keys(places) as (keyof typeof places)[])('the further pages of a work on %s', name => {
  it.each(['answers', 'fails', 'is refused'])('are the present role’s: one asked for in the role before ends with it, and then %s to nobody', async then => {
    server = () => part({ held: ['held-1'], next: 'owner-more' })
    await start(name)
    hold = true
    fireEvent.click(more())
    await settle()
    const old = asked.length - 1
    expect(asked[old]).toMatchObject({ cursor: 'owner-more' })
    hold = false
    server = cursor => cursor === 'member-more' ? part({ held: ['held-3'] }) : part({ held: ['held-1'], next: 'member-more' })
    await become('member')
    expect(asked[old]!.signal!.aborted).toBe(true)
    const reads = asked.length
    await answer(old, then === 'answers' ? part({ held: ['held-old'], ended: ['ended-old'] }) : then === 'fails' ? new ApiRequestError('busy', 503) : refusal())
    // What was asked for is what the new role is shown, from its own first page on.
    expect(asked.slice(old + 1).map(read => read.cursor)).toEqual([undefined, 'member-more'])
    expect(card('held-3')).not.toBeNull()
    expect(card('held-old')).toBeNull()
    expect(asked).toHaveLength(reads)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(receipts().some(receipt => receipt.endsWith('-old'))).toBe(false)
  })

  it('confirm results only once all of them were read in the present role, there and back', async () => {
    const pages = () => (cursor?: string) => cursor ? part({ ended: ['earlier'] }) : { ...part({ ended: ['latest'], next: 'more' }), runs: [workRun({ run_id: 'latest', ended_at: '2026-10-20T12:00:00Z' })] }
    server = pages()
    // No confirmation is taken, so each role has its own to make.
    vi.mocked(agentAttentionApi.setReadState).mockRejectedValue(new ApiRequestError('busy', 503))
    await start(name)
    fireEvent.click(more())
    await settle(60)
    expect(receipts().sort()).toEqual(['run_result:earlier', 'run_result:latest'])
    for (const role of ['member', 'owner']) {
      vi.mocked(agentAttentionApi.setReadState).mockClear()
      hold = true
      const before = asked.length
      await become(role)
      expect(receipts()).toEqual([])
      await answer(before, pages()())
      expect(receipts()).toEqual([])
      hold = false
      await answer(before + 1, pages()('more'))
      expect(receipts().sort()).toEqual(['run_result:earlier', 'run_result:latest'])
      expect(asked.slice(before).map(read => read.cursor)).toEqual([undefined, 'more'])
    }
  })

  it('stay with an unchanged first page, are replaced with a changed one, and are asked for once a click', async () => {
    let child = 'held-3'
    let title = 'Ship it'
    server = cursor => cursor ? part({ held: [child] }) : part({ held: ['held-1'], next: 'more', title })
    await start(name)
    const before = asked.length
    hold = true
    fireEvent.click(more()); fireEvent.click(more())
    await settle()
    expect(asked).toHaveLength(before + 1)
    hold = false
    await answer(before, server('more'))
    const shown = card('held-3'), reads = readsOf('held-3')
    expect(shown).not.toBeNull()
    await reread()
    expect(card('held-3')).toBe(shown)
    expect(readsOf('held-3')).toBe(reads)
    child = 'held-4'; title = 'Ship it today'
    await reread()
    expect(card('held-3')).toBeNull()
    expect(card('held-4')).not.toBeNull()
  })

  it('that fail to load say so and can be asked for again', async () => {
    server = cursor => cursor ? part({ held: ['held-3'] }) : part({ held: ['held-1'], next: 'more' })
    await start(name)
    hold = true
    fireEvent.click(more())
    await settle()
    hold = false
    await answer(asked.length - 1, new ApiRequestError('busy', 503))
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0)
    expect(card('held-1')).not.toBeNull()
    fireEvent.click(more())
    await waitFor(() => expect(card('held-3')).not.toBeNull())
  })
})

describe.each(Object.keys(places) as (keyof typeof places)[])('what a change of role leaves to confirm on %s', name => {
  /** Every exact version asked to have read, or unread, in order. */
  const versions = () => vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([input]) => `${input.action} ${(input.subject as { run_id: string }).run_id}@${input.subject.revision}`)
  const at = (revision: string, page: AgentWorkItem): AgentWorkItem => ({ ...page, read_states: page.read_states.map(state => ({ ...state, subject: { ...state.subject, revision } })) })
  const owners = (cursor?: string) => cursor ? part({ held: ['held-3'] }) : part({ held: ['held-1'], next: 'more' })
  /** Open with a further page loaded; nothing is taken as read, so each role has its own to confirm. */
  const openWithMore = async () => {
    server = owners
    vi.mocked(agentAttentionApi.setReadState).mockRejectedValue(new ApiRequestError('busy', 503))
    await start(name)
    fireEvent.click(more())
    await settle(60)
    expect(versions().sort()).toEqual(['read held-1@v1', 'read held-3@v1'])
    vi.mocked(agentAttentionApi.setReadState).mockClear()
    hold = true
  }

  it('is nothing while the work itself is not read, though its Runs and decisions are, and then only what the new pages name, as they name it', async () => {
    await openWithMore()
    const before = asked.length, reads = readsOf('held-3')
    await become('member')
    expect(readsOf('held-3')).toBeGreaterThan(reads)
    expect(within(card('held-3') as HTMLElement).getByRole('button', { name: 'Try again' })).toBeVisible()
    expect(versions()).toEqual([])
    await answer(before, at('v2', part({ held: ['held-1'], next: 'more' })))
    expect(versions()).toEqual([])
    await answer(before + 1, at('v2', part({ held: ['held-4'] })))
    await settle(60)
    expect(versions().sort()).toEqual(['read held-1@v2', 'read held-4@v2'])
    expect(card('held-3')).toBeNull()
  })

  it.each(['first', 'further'])('is nothing when the %s page cannot be read, until it is', async which => {
    await openWithMore()
    const before = asked.length
    await become('member')
    if (which === 'further') await answer(before, owners())
    await answer(asked.length - 1, new ApiRequestError('busy', 503))
    await settle(60)
    expect(versions()).toEqual([])
    hold = false
    await reread()
    expect(versions().sort()).toEqual(['read held-1@v1', 'read held-3@v1'])
  })

  it('is the last role’s, when one follows another before the work was read, and is confirmed once', async () => {
    await openWithMore()
    await become('member')
    const between = asked.length - 1
    await become('owner')
    await answer(between, at('v2', owners()))
    expect(versions()).toEqual([])
    const last = asked.length - 1
    await answer(last, owners())
    await answer(last + 1, owners('more'))
    await settle(60)
    expect(versions().sort()).toEqual(['read held-1@v1', 'read held-3@v1'])
  })

  it('is confirmed for the role now, when the first confirmation was still out, behind nothing of the old one', async () => {
    server = () => part({ held: ['held-1'] })
    // Takes no notice of the end of its access: it never settles.
    vi.mocked(agentAttentionApi.setReadState).mockReturnValueOnce(new Promise(() => {}))
    await start(name)
    expect(versions()).toEqual(['read held-1@v1'])
    await become('member')
    expect(versions()).toEqual(['read held-1@v1', 'read held-1@v1'])
    // Read by then: not again, whatever role follows.
    await become('owner')
    expect(versions()).toHaveLength(2)
  })

  it('is not a newer version that a background refresh of the same open brings', async () => {
    server = () => part({ held: ['held-1'] })
    await start(name)
    expect(versions()).toEqual(['read held-1@v1'])
    server = () => at('v2', part({ held: ['held-1'], title: 'Ship it today' }))
    await reread()
    expect(versions()).toEqual(['read held-1@v1'])
  })
})

it('leaves a manual unread alone through a change of role', async () => {
  server = () => part({ held: ['held-1'] })
  await start('Agent Work')
  expect(receipts()).toEqual(['run_decision:held-1'])
  vi.mocked(agentAttentionApi.setReadState).mockReturnValueOnce(new Promise(() => {}))
  fireEvent.click(screen.getByRole('button', { name: 'Mark unread and return' }))
  await settle()
  await become('member')
  expect(vi.mocked(agentAttentionApi.setReadState).mock.calls.map(([input]) => input.action)).toEqual(['read', 'unread'])
  hold = true
  await become('owner')
  // Which version is to be unread is the work's to say, as this role is given it.
  expect(screen.getByRole('button', { name: 'Mark unread and return' })).toBeDisabled()
  await answer(asked.length - 1, server())
  expect(screen.getByRole('button', { name: 'Mark unread and return' })).toBeEnabled()
  expect(receipts()).toHaveLength(2)
})
