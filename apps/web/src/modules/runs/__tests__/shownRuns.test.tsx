import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, runsApi } from '../../../api/client'
import type { Run } from '../../../types/api'
import { deferred, run, turn } from '../../agent_work/fixtures.test-support'
import { WorkRun } from '../../agent_work/WorkRun'
import { ConversationActivity } from '../../conversation/ConversationActivity'
import { ConversationRunControls } from '../../conversation/ConversationRunControls'
import { ConversationScope, useConversationScope } from '../../conversation/ConversationScope'
import { ShownRuns } from '../shownRuns'
import { WorkspaceChangesCard } from '../WorkspaceChangesCard'
import { RunQuotaRecoveryControls } from '../RunQuotaRecoveryControls'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-b', spaces: [] }) }))
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  runsApi: { get: vi.fn(), turn: vi.fn(), requestStop: vi.fn(async () => ({})), quotaRecovery: vi.fn(async () => ({})), artifacts: vi.fn(async () => ({ items: [] })), authorizationRequests: vi.fn(async () => []) },
}))

const at = (status: Run['status'], more: Partial<Run> = {}) => run({ status, ended_at: status === 'cancelled' ? '2026-10-20T12:00:00Z' : null, ...more })
const waiting = (auto_continue: boolean) => at('queued', { started_at: null, output_json: { waiting_for_quota: {
  resets_at: '2026-11-26T00:00:00Z', recovery: { auto_continue, refused_at: '2026-11-25T00:00:00Z', intent_at: '2026-11-25T00:00:00Z',
    next_check_at: '2026-11-26T00:00:00Z', expires_at: '2026-12-01T00:00:00Z', pause_reason: auto_continue ? null : 'user' } } } })
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const reads = () => vi.mocked(runsApi.get).mock.calls.length
const click = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element) }) }

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks()
  vi.mocked(runsApi.requestStop).mockImplementation(async () => ({}) as never)
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'working' }))
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('a work’s result', () => {
  const nothing = () => {}
  const changed = vi.fn(), shown = vi.fn()
  let view: ReturnType<typeof render>
  const result = (revision: object, role = 'owner', user = 'user') => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId={user} actionRole={role}>
    <WorkRun runId="run-b" revision={revision} onTurn={shown} onUnavailable={nothing} onDecision={nothing} onChanged={changed} />
  </ConversationScope></MemoryRouter>
  const badge = () => view.container.querySelector('section > p > :first-child')!.textContent
  const controls = () => within(screen.getByTestId('conversation-run-controls-run-b'))
  const stop = () => controls().queryByRole('button', { name: 'Stop' })

  it('says in its own state what a Stop and then the poll beside it read, and confirms nothing more as read', async () => {
    vi.mocked(runsApi.get).mockResolvedValueOnce(at('running'))
    view = render(result({}))
    await pass(0)
    expect(badge()).toBe('Running')
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelling'))
    await click(stop()!)
    expect(badge()).toBe('Stopping')
    expect(stop()).toBeDisabled()
    expect(changed).toHaveBeenCalledTimes(1)
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    await pass(700)
    expect(badge()).toBe('Cancelled')
    expect(controls().getByText(/^Turn cancelled/)).toBeVisible()
    expect(stop()).toBeNull()
    expect(runsApi.turn).toHaveBeenCalledTimes(1)
    expect(shown).toHaveBeenCalledTimes(1)
  })

  it.each(['the reread', 'the next revision'])('shows a Run stopped once the later read says so, when %s lands first', async first => {
    vi.mocked(runsApi.get).mockResolvedValueOnce(at('running'))
    view = render(result({}))
    await pass(0)
    const reread = deferred<Run>(), revised = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(reread.promise).mockReturnValueOnce(revised.promise).mockImplementation(async () => at('cancelled'))
    await click(stop()!)
    view.rerender(result({}))
    await pass(0)
    expect(reads()).toBe(3)
    const land = [() => reread.resolve(at('cancelling')), () => revised.resolve(at('cancelled'))]
    for (const answer of first === 'the reread' ? land : land.reverse()) await act(async () => answer())
    expect(badge()).toBe('Cancelled')
    expect(stop()).toBeNull()
  })

  it.each([['the role', 'member', 'user'], ['the person', 'owner', 'another']])('starts anew when %s changes, and takes nothing a command or a read of before still brings', async (_what, role, user) => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    const revision = {}
    view = render(result(revision))
    await pass(0)
    const command = deferred<never>()
    vi.mocked(runsApi.requestStop).mockReturnValueOnce(command.promise)
    await click(stop()!)
    const given = vi.mocked(runsApi.requestStop).mock.calls[0]![1]!
    const before = reads()
    view.rerender(result(revision, role, user))
    expect(given.signal!.aborted).toBe(true)
    await pass(0)
    expect(reads()).toBe(before + 1)
    await act(async () => command.resolve({} as never))
    expect(reads()).toBe(before + 1)
    expect(changed).not.toHaveBeenCalled()
    if (user !== 'user') { expect(stop()).toBeNull(); return }
    // The next command is taken, and answered, as any other.
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    await click(stop()!)
    expect(badge()).toBe('Cancelled')
    expect(changed).toHaveBeenCalledTimes(1)
  })
})

describe('a work’s result whose turn is slow or refused', () => {
  const shown = vi.fn(), unavailable = vi.fn(), nothing = () => {}
  const result = (revision: object) => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="owner">
    <WorkRun runId="run-b" revision={revision} onTurn={shown} onUnavailable={unavailable} onDecision={nothing} onChanged={nothing} />
  </ConversationScope></MemoryRouter>
  const stop = () => screen.queryByRole('button', { name: 'Stop' })
  const words = (text: string) => turn({ parts: [{ type: 'text', index: 0, text }] })
  const openRunning = async () => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    vi.mocked(runsApi.turn).mockResolvedValueOnce(words('Half the report'))
    const view = render(result({}))
    await pass(0)
    expect(stop()).toBeEnabled()
    expect(shown).toHaveBeenCalledTimes(1)
    return view
  }

  it('says at once that a Run ended, and confirms the next revision only with its own turn', async () => {
    const view = await openRunning()
    const slow = deferred<ReturnType<typeof turn>>()
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    vi.mocked(runsApi.turn).mockReturnValueOnce(slow.promise)
    view.rerender(result({}))
    await pass(0)
    expect(screen.getByText('Cancelled')).toBeVisible()
    expect(stop()).toBeNull()
    expect(screen.getByText('Half the report')).toBeVisible()
    expect(shown).toHaveBeenCalledTimes(1)
    const whole = words('What there was')
    await act(async () => slow.resolve(whole))
    expect(screen.getByText('What there was')).toBeVisible()
    expect(screen.queryByText('Half the report')).toBeNull()
    expect(shown).toHaveBeenCalledTimes(2)
    expect(shown).toHaveBeenLastCalledWith('run-b', whole)
    expect(unavailable).not.toHaveBeenCalled()
  })

  it('can be stopped before its first turn has arrived, and is not taken for shown meanwhile', async () => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    render(result({}))
    await pass(0)
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    await click(stop()!)
    expect(screen.getByText('Cancelled')).toBeVisible()
    expect(shown).not.toHaveBeenCalled()
  })

  it.each(['the Run', 'the turn'])('leaves nothing of the result when %s is refused, whatever else still arrives', async what => {
    const view = await openRunning()
    const late = { run: deferred<Run>(), turn: deferred<ReturnType<typeof turn>>() }
    vi.mocked(runsApi.get).mockReturnValueOnce(late.run.promise)
    vi.mocked(runsApi.turn).mockReturnValueOnce(late.turn.promise)
    view.rerender(result({}))
    const refusal = new ApiRequestError('Not found', 404)
    await act(async () => { if (what === 'the Run') late.run.reject(refusal); else late.turn.reject(refusal) })
    expect(unavailable).toHaveBeenCalled()
    await act(async () => { if (what === 'the Run') late.turn.resolve(words('Withheld')); else late.run.resolve(at('running')) })
    const reads = vi.mocked(runsApi.get).mock.calls.length
    await pass(10_000)
    expect(screen.getByRole('alert')).toBeVisible()
    for (const gone of ['Running', 'Half the report', 'Withheld']) expect(screen.queryByText(gone)).toBeNull()
    expect(stop()).toBeNull()
    expect(shown).toHaveBeenCalledTimes(1)
    expect(runsApi.get).toHaveBeenCalledTimes(reads)
  })

  it('keeps the Run and its Stop beside a turn that only failed to load', async () => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    vi.mocked(runsApi.turn).mockRejectedValueOnce(new ApiRequestError('busy', 503))
    const view = render(result({}))
    await pass(0)
    expect(screen.getByRole('alert')).toBeVisible()
    expect(stop()).toBeEnabled()
    expect(shown).not.toHaveBeenCalled()
    expect(unavailable).toHaveBeenCalled()
    vi.mocked(runsApi.turn).mockResolvedValueOnce(words('The report'))
    view.rerender(result({}))
    await pass(0)
    expect(screen.getByText('The report')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('a Run this viewer was refused', () => {
  const refusal = (status = 403) => new ApiRequestError('Forbidden', status)
  const withheld = 'The details of this work are not shared with you.'
  const page = (role = 'owner', held?: Run) => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}>
    <div data-testid="first"><ConversationRunControls runId="run-b" run={held} /></div>
    <div data-testid="second"><ConversationRunControls runId="run-b" run={held} reviewOnly /></div>
    <div data-testid="other"><ConversationRunControls runId="other" /></div>
  </ConversationScope></MemoryRouter>
  const readsOf = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([read]) => read === id).length
  const place = (id: string) => within(screen.getByTestId(id))

  it.each(['a poll', 'the reread of a Stop'])('leaves every place of the page at once when %s is refused, and only that Run', async what => {
    const held = at(what === 'a poll' ? 'cancelling' : 'running')
    vi.mocked(runsApi.get).mockImplementation(async id => { if (id === 'run-b') throw refusal(); return at('running', { id }) })
    const view = render(page('owner', held))
    if (what !== 'a poll') await click(place('first').getByRole('button', { name: 'Stop' }))
    await pass(700)
    for (const where of ['first', 'second']) expect(screen.getByTestId(where)).toHaveTextContent(withheld)
    for (const where of ['first', 'second']) expect(screen.getByTestId(where).textContent).toBe(withheld)
    // Still handed the Run it had, the page neither shows nor asks for it.
    view.rerender(page('owner', { ...held }))
    const reads = readsOf('run-b'), others = readsOf('other')
    await pass(10_000)
    expect(readsOf('run-b')).toBe(reads)
    expect(readsOf('other')).toBe(others + 5)
    expect(place('other').getByRole('button', { name: 'Stop' })).toBeEnabled()
    // Another access asks for itself.
    vi.mocked(runsApi.get).mockImplementation(async id => at('running', { id }))
    view.rerender(page('admin'))
    await pass(0)
    expect(place('first').getByRole('button', { name: 'Stop' })).toBeEnabled()
    expect(screen.queryByText(withheld)).toBeNull()
  })

  it('stops being followed by controls on their own', async () => {
    vi.mocked(runsApi.get).mockResolvedValueOnce(at('running')).mockRejectedValueOnce(new ApiRequestError('busy', 503)).mockResolvedValueOnce(at('running')).mockRejectedValue(refusal(404))
    render(<MemoryRouter><ConversationRunControls runId="run-b" spaceId="space-b" /></MemoryRouter>)
    await pass(0)
    await pass(2_000)
    // A read that only failed is made again.
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()
    await pass(2_000)
    expect(screen.getByText(withheld)).toBeVisible()
    const reads = readsOf('run-b')
    await pass(20_000)
    expect(readsOf('run-b')).toBe(reads)
  })

  it('is refused by the reader of its code changes too, which does not ask for one refused elsewhere', async () => {
    const changed = at('running', { contract_snapshot_json: { execution_workspace_version: 1 } })
    const beside = (role: string) => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}>
      <div data-testid="first"><ConversationRunControls runId="run-b" run={changed} /></div><WorkspaceChangesCard run={changed} />
    </ConversationScope></MemoryRouter>
    vi.mocked(runsApi.get).mockRejectedValue(refusal())
    const view = render(beside('owner'))
    await pass(0)
    expect(screen.getByTestId('first').textContent).toBe(withheld)
    const reads = readsOf('run-b')
    expect(reads).toBe(1)
    view.rerender(beside('owner'))
    await pass(20_000)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await pass(20_000)
    expect(readsOf('run-b')).toBe(reads)
    vi.mocked(runsApi.get).mockResolvedValue(changed)
    view.rerender(beside('admin'))
    await pass(0)
    expect(place('first').getByRole('button', { name: 'Stop' })).toBeEnabled()
  })

  it('stays out for every answer asked for before, and is not refused by one older than what is shown', async () => {
    const runs = new ShownRuns(), slow = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(slow.promise)
    const taken = vi.fn(), earlier = runs.read('run-b', {}, taken)
    vi.mocked(runsApi.get).mockResolvedValueOnce(at('running'))
    await runs.read('run-b', {})
    slow.reject(refusal())
    expect(await earlier).toBe(true)
    expect(taken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'running' }))
    expect(runs.refused('run-b')).toBe(false)
    const before = runs.get('run-b')!
    runs.refuse(['run-b'])
    vi.mocked(runsApi.get).mockClear()
    expect(await runs.read('run-b', {}, taken)).toBe(false)
    expect(taken).toHaveBeenCalledTimes(1)
    expect(runsApi.get).not.toHaveBeenCalled()
    runs.reopen()
    runs.show(before)
    expect(runs.get('run-b')).toBeUndefined()
    vi.mocked(runsApi.get).mockResolvedValueOnce(at('succeeded'))
    await runs.read('run-b', {})
    expect(runs.get('run-b')).toMatchObject({ status: 'succeeded' })
  })
})

describe('the access a page is shown with', () => {
  it('keeps what is mounted and written when the role changes, under a signal of its own', () => {
    const signals = new Set<AbortSignal>()
    function Draft() {
      signals.add(useConversationScope().signal!)
      const [text, setText] = useState('')
      return <input aria-label="Draft" value={text} onChange={event => setText(event.target.value)} />
    }
    const page = (role: string) => <ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}><Draft /></ConversationScope>
    const view = render(page('owner'))
    fireEvent.change(screen.getByLabelText('Draft'), { target: { value: 'Half a sentence' } })
    view.rerender(page('owner'))
    expect(signals.size).toBe(1)
    view.rerender(page('member'))
    expect(screen.getByLabelText('Draft')).toHaveValue('Half a sentence')
    expect([...signals].map(signal => signal.aborted)).toEqual([true, false])
  })

  it.each(['in a page', 'on its own'])('shows a quota wait %s as supplied once the role has changed, not as read back before', async where => {
    const signal = new AbortController().signal
    function InPage({ held }: { held: Run }) { return <RunQuotaRecoveryControls run={held} scope={useConversationScope()} canControl /> }
    const held = waiting(true)
    const view = (role: string) => where === 'on its own'
      ? <RunQuotaRecoveryControls run={held} scope={{ spaceId: 'space-b', signal, actionUserId: 'user', actionRole: role }} canControl />
      : <ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}><InPage held={held} /></ConversationScope>
    const cancel = () => screen.queryByRole('button', { name: 'Cancel automatic continuation' })
    vi.mocked(runsApi.get).mockImplementation(async () => waiting(false))
    const { rerender } = render(view('owner'))
    await click(cancel()!)
    expect(cancel()).toBeNull()
    rerender(view('admin'))
    expect(cancel()).toBeEnabled()
    // One still out when the role changes again is not taken either.
    const late = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(late.promise)
    await click(cancel()!)
    rerender(view('member'))
    await act(async () => late.resolve(waiting(false)))
    expect(cancel()).toBeEnabled()
    await click(cancel()!)
    expect(cancel()).toBeNull()
  })

  it.each(['one Run', 'all Runs'])('ends a Stop of %s at the activity strip with the role it was given in', async which => {
    const changed = vi.fn(), now = vi.fn()
    const held = [at('running', { id: 'one' }), at('running', { id: 'two' })]
    const strip = (role: string, onChanged: () => void) => <ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}>
      <ConversationActivity runs={held} turns={{}} agentName={id => id} onChanged={onChanged} /></ConversationScope>
    const view = render(strip('owner', changed))
    const command = deferred<never>()
    vi.mocked(runsApi.requestStop).mockReturnValue(command.promise)
    if (which === 'one Run') await click(screen.getByRole('button', { name: 'Stop one' }))
    else {
      await click(screen.getByRole('button', { name: 'Stop all' }))
      await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop all' }))
    }
    expect(runsApi.requestStop).toHaveBeenCalledTimes(which === 'one Run' ? 1 : 2)
    view.rerender(strip('member', now))
    await act(async () => command.resolve({} as never))
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Stop one' })).toBeEnabled()
    vi.mocked(runsApi.requestStop).mockResolvedValue({} as never)
    vi.mocked(runsApi.get).mockResolvedValue(at('cancelled', { id: 'one' }))
    await click(screen.getByRole('button', { name: 'Stop one' }))
    expect(now).toHaveBeenCalledTimes(1)
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('one Run at two places of a page', () => {
  const both = (second = true) => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="owner">
    <div data-testid="first"><ConversationRunControls runId="run-b" /></div>
    {second && <div data-testid="second"><ConversationRunControls runId="run-b" spaceId="space-b" /></div>}
  </ConversationScope></MemoryRouter>

  it('is read and followed once for both, and for the one that stays', async () => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    const view = render(both())
    await pass(0)
    const before = reads()
    await pass(4_000)
    expect(reads()).toBe(before + 2)
    view.rerender(both(false))
    await pass(4_000)
    expect(reads()).toBe(before + 4)
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    await pass(2_000)
    const ended = reads()
    await pass(6_000)
    expect(reads()).toBe(ended)
    expect(screen.getByText(/^Turn cancelled/)).toBeVisible()
  })

  it('shows at both what a command at one of them did', async () => {
    vi.mocked(runsApi.get).mockImplementation(async () => at('running'))
    render(both())
    await pass(0)
    vi.mocked(runsApi.get).mockImplementation(async () => at('cancelled'))
    await click(within(screen.getByTestId('first')).getByRole('button', { name: 'Stop' }))
    for (const place of ['first', 'second']) expect(within(screen.getByTestId(place)).getByText(/^Turn cancelled/)).toBeVisible()
  })
})
