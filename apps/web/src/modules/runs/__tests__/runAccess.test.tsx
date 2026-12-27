import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, runsApi } from '../../../api/client'
import type { Run } from '../../../types/api'
import { deferred, run } from '../../agent_work/fixtures.test-support'
import { ConversationRunControls } from '../../conversation/ConversationRunControls'
import { ConversationScope, useConversationScope } from '../../conversation/ConversationScope'
import { TurnWorkspaceSummary } from '../../conversation/TurnWorkspaceSummary'
import { nextOrder } from '../../agent_work/localActivity'
import { ShownRuns, useShownRuns } from '../shownRuns'
import { useRunActions } from '../useRunActions'
import { WorkspaceChangesCard } from '../WorkspaceChangesCard'
import { workspaceChange } from '../workspaceFixtures.test-support'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-b', spaces: [] }) }))
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  runsApi: { get: vi.fn(), turn: vi.fn(), requestStop: vi.fn(async () => ({})), artifacts: vi.fn(async () => ({ items: [] })), authorizationRequests: vi.fn(async () => []) },
}))

/** Every read of a Run, answered by hand in any order. */
let asked: { id: string; answer: ReturnType<typeof deferred<Run>>; signal?: AbortSignal }[]
const refusal = () => new ApiRequestError('Forbidden', 403)
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const readsOf = (id: string) => asked.filter(read => read.id === id)
const answer = async (id: string, index: number, value: Run | Error) => {
  const read = readsOf(id)[index]!
  await act(async () => { if (value instanceof Error) read.answer.reject(value); else read.answer.resolve(value) })
}
const settled = async (promise: Promise<unknown>) => {
  let end: unknown = 'still waiting'
  void promise.then(value => { end = value }, cause => { end = cause })
  await pass()
  return end
}

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks()
  asked = []
  vi.mocked(runsApi.get).mockImplementation((id, options) => {
    const read = { id, answer: deferred<Run>(), signal: options?.signal }
    asked.push(read)
    return read.answer.promise
  })
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('what a read of a Run gives whoever asked', () => {
  const at = (status: Run['status']) => run({ status })
  let page: ShownRuns
  beforeEach(() => { page = new ShownRuns() })
  /** A read with what its caller was given, in order, and how it ended. */
  const reading = (options: { signal?: AbortSignal } = {}) => {
    const given: string[] = []
    const end = page.read('run-b', options, taken => { given.push(taken.status) })
    end.catch(() => undefined) // Looked at when the test gets to it.
    return { given, end }
  }

  it('is the Run as last asked for, also to the one whose own answer is older', async () => {
    const earlier = reading(), later = reading()
    await answer('run-b', 1, at('succeeded'))
    expect([await later.end, later.given]).toEqual([true, ['succeeded']])
    await answer('run-b', 0, at('running'))
    expect([await earlier.end, earlier.given]).toEqual([true, ['succeeded']])
    expect(page.get('run-b')).toMatchObject({ status: 'succeeded' })
  })

  it.each(['answer', 'refusal'])('is nothing once its access was refused, whatever a new access reads: an old %s', async kind => {
    const before = reading()
    page.refuse(['run-b'])
    page.reopen()
    const now = reading()
    await answer('run-b', 0, kind === 'answer' ? at('succeeded') : refusal())
    // Neither handed the old value nor refused anew, and not kept waiting for the new one either.
    expect([await settled(before.end), before.given]).toEqual([false, []])
    expect(page.get('run-b')).toBeUndefined()
    expect(page.refused('run-b')).toBe(false)
    await answer('run-b', 1, at('running'))
    expect([await now.end, now.given]).toEqual([true, ['running']])
    expect(page.get('run-b')).toMatchObject({ status: 'running' })
  })

  it('settles at once when it is refused elsewhere, also if its own request never does', async () => {
    const waiting = page.read('run-b', {})
    page.refuse(['run-b'])
    expect(await settled(waiting)).toBe(false)
    expect(readsOf('run-b')[0]!.signal!.aborted).toBe(true)
  })

  // An answer passes through some turns of the promise queue on its way. Wherever in that way the access or the caller
  // ends, it was either given before that, or is given to nobody.
  const ways = Array.from({ length: 16 }, (_, turns) => turns)
  it.each(ways)('is never what a new access holds, when the old one ends %i turns after the answer', async turns => {
    const before = reading()
    readsOf('run-b')[0]!.answer.resolve(at('running'))
    for (let turn = 0; turn < turns; turn++) await Promise.resolve()
    const atRefusal = [...before.given]
    page.refuse(['run-b']); page.reopen(); page.show(at('succeeded'))
    expect(await settled(before.end)).toBe(atRefusal.length > 0)
    expect(before.given).toEqual(atRefusal)
    expect(before.given).not.toContain('succeeded')
    expect(page.get('run-b')).toMatchObject({ status: 'succeeded' })
  })
  it.each(ways)('is not given to a caller who left %i turns after the answer', async turns => {
    const caller = new AbortController(), left = reading({ signal: caller.signal })
    readsOf('run-b')[0]!.answer.resolve(at('running'))
    for (let turn = 0; turn < turns; turn++) await Promise.resolve()
    const atLeaving = [...left.given]
    caller.abort()
    const end = await settled(left.end)
    expect(left.given).toEqual(atLeaving)
    if (atLeaving.length) expect(end).toBe(true)
    else expect(end).toMatchObject({ name: 'AbortError' })
  })
  it('is given to nobody when showing it is what ends the access or the caller', async () => {
    const caller = new AbortController(), left = reading({ signal: caller.signal })
    const forget = page.subscribe(() => caller.abort())
    await answer('run-b', 0, at('running'))
    expect(await settled(left.end)).toMatchObject({ name: 'AbortError' })
    forget()
    const off = page.subscribe(() => { off(); page.refuse(['run-b']) })
    const refused = reading()
    await answer('run-b', 1, at('succeeded'))
    expect([await settled(refused.end), refused.given, left.given]).toEqual([false, [], []])
  })

  it.each([['first', 0, 1], ['last', 1, 0]])('is that of the read asked for last, when an earlier refusal comes in the same moment and %s', async (_name, first, second) => {
    const earlier = reading(), later = reading()
    const settle = [() => readsOf('run-b')[0]!.answer.reject(refusal()), () => readsOf('run-b')[1]!.answer.resolve(at('succeeded'))]
    settle[first]!(); settle[second]!()
    await pass()
    expect([await settled(earlier.end), earlier.given]).toEqual([true, ['succeeded']])
    expect([await settled(later.end), later.given]).toEqual([true, ['succeeded']])
    expect(page.refused('run-b')).toBe(false)
  })
  it('is refused with the refusal of the read asked for last, whatever an earlier one brings with it', async () => {
    const earlier = reading(), later = reading()
    readsOf('run-b')[0]!.answer.resolve(at('succeeded')); readsOf('run-b')[1]!.answer.reject(refusal())
    await pass()
    expect([await settled(earlier.end), await settled(later.end), later.given]).toEqual([true, false, []])
    expect(page.refused('run-b')).toBe(true)
  })
  it('does not wait for a later read that has no answer: a refusal ends that one too', async () => {
    const earlier = reading(), later = reading()
    await answer('run-b', 0, refusal())
    expect([await settled(earlier.end), await settled(later.end)]).toEqual([false, false])
    expect(page.refused('run-b')).toBe(true)
    expect(readsOf('run-b')[1]!.signal!.aborted).toBe(true)
    await answer('run-b', 1, at('succeeded'))
    expect(later.given).toEqual([])
    expect(page.get('run-b')).toBeUndefined()
  })

  it('is a cancellation for a caller who left, and a failure as it is otherwise; neither refuses the Run', async () => {
    const caller = new AbortController()
    const left = reading({ signal: caller.signal })
    caller.abort()
    expect(await settled(left.end)).toMatchObject({ name: 'AbortError' })
    await answer('run-b', 0, refusal())
    expect(page.refused('run-b')).toBe(false)
    const failed = page.read('run-b', {})
    const cause = new ApiRequestError('busy', 503)
    failed.catch(() => undefined)
    await answer('run-b', 1, cause)
    await expect(failed).rejects.toBe(cause)
    expect(page.refused('run-b')).toBe(false)
  })

  it('leaves no listener on a page that is read for long', async () => {
    const panel = new AbortController()
    const added = vi.spyOn(panel.signal, 'addEventListener'), removed = vi.spyOn(panel.signal, 'removeEventListener')
    for (let index = 0; index < 3; index++) {
      const read = page.read('run-b', { signal: panel.signal })
      await answer('run-b', index, at('running'))
      await read
    }
    expect(removed.mock.calls.length).toBe(added.mock.calls.length)
  })
})

describe('a command’s reread', () => {
  const command = (page: ShownRuns, changed: (run: Run) => void) => renderHook(() => useRunActions(page, 'run-b', { spaceId: 'space-b' }, changed))

  it('tells its panel the newest state on the page, not the older one it was answered with', async () => {
    const page = new ShownRuns(), changed = vi.fn()
    const { result } = command(page, changed)
    act(() => { void result.current.perform({ kind: 'stop' }) })
    await pass()
    void page.read('run-b', {})
    await answer('run-b', 1, run({ status: 'cancelled' }))
    await answer('run-b', 0, run({ status: 'cancelling' }))
    expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'cancelled' }))
    expect(result.current.busy).toBeNull()
  })

  it('tells its panel nothing of a Run refused meanwhile, though it may be read again since, and does not stay busy', async () => {
    const page = new ShownRuns(), changed = vi.fn()
    const { result } = command(page, changed)
    act(() => { void result.current.perform({ kind: 'stop' }) })
    await pass()
    act(() => { page.refuse(['run-b']); page.reopen() })
    await answer('run-b', 0, run({ status: 'cancelled' }))
    expect(changed).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ busy: null, error: null, refreshError: null })
  })

  it('tells its panel nothing when the Run is refused by the first to hear of the answer', async () => {
    const page = new ShownRuns(), changed = vi.fn()
    const { result } = command(page, changed)
    act(() => { void result.current.perform({ kind: 'stop' }) })
    await pass()
    readsOf('run-b')[0]!.answer.promise.then(() => { page.refuse(['run-b']); page.reopen(); page.show(run({ status: 'succeeded' })) })
    await answer('run-b', 0, run({ status: 'cancelled' }))
    expect(changed).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ busy: null, error: null, refreshError: null })
  })
})

describe('the code changes of a page’s Runs', () => {
  const withChange = (id: string, summary: string, more: Partial<Run> = {}) => run({ id, contract_snapshot_json: { execution_workspace_version: 1 },
    workspace_changes: [workspaceChange({ change_set_id: `${id}-${summary}`, summary, native_integration: true })], ...more })
  const batches = () => [...document.querySelectorAll('[data-testid^="workspace-change-"]')].map(row => row.getAttribute('data-testid')!.replace('workspace-change-', ''))
  const card = (held: Run) => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="owner">
    <WorkspaceChangesCard run={held} /><div data-testid="controls"><ConversationRunControls runId={held.id} reviewOnly /></div>
  </ConversationScope></MemoryRouter>

  it('are those of the read asked for last, when the card’s own is answered after it', async () => {
    render(card(withChange('one', 'supplied')))
    await pass()
    expect(readsOf('one').length).toBeGreaterThan(1)
    const last = readsOf('one').length - 1
    await answer('one', last, withChange('one', 'newest'))
    for (let index = 0; index < last; index++) await answer('one', index, withChange('one', 'older'))
    expect(batches()).toEqual(['one-newest'])
  })

  it('go at once when a control beside them is refused the Run, while another Run is still being read', async () => {
    const one = withChange('one', 'first'), two = withChange('two', 'second')
    render(<MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="owner">
      <TurnWorkspaceSummary runs={[one, two]} projectId="project" />
      <ConversationRunControls runId="one" reviewOnly />
    </ConversationScope></MemoryRouter>)
    await pass()
    expect(batches()).toEqual(['one-first', 'two-second'])
    // The control's own read is the later of the two; the summary's stay out.
    await answer('one', readsOf('one').length - 1, refusal())
    expect(batches()).toEqual(['two-second'])
    await answer('two', 0, two)
    expect(batches()).toEqual(['two-second'])
    // Nothing the first one still brings puts it back, and it is not asked for again.
    const before = readsOf('one').length
    await answer('one', 0, one)
    await pass(60_000)
    expect(batches()).toEqual(['two-second'])
    expect(readsOf('one')).toHaveLength(before)
  })

  it('are read again once the Run is given back, after the reads already going on and not beside them', async () => {
    let page!: ShownRuns
    function Page() { page = useShownRuns(useConversationScope()); return null }
    const one = withChange('one', 'first'), two = withChange('two', 'second')
    render(<MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="owner"><Page />
      <TurnWorkspaceSummary runs={[one, two]} projectId="project" />
    </ConversationScope></MemoryRouter>)
    await pass()
    act(() => page.refuse(['one']))
    // What named it before it was refused, or names another Run, gives nothing back.
    act(() => { page.restore({ asked: 0, runIds: ['one'] }); page.restore({ asked: nextOrder(), runIds: ['two'] }) })
    expect(page.refused('one')).toBe(true)
    act(() => page.restore({ asked: nextOrder(), runIds: ['one'] }))
    await pass()
    expect(batches()).toEqual(['two-second'])
    expect([readsOf('one').length, readsOf('two').length]).toEqual([1, 1])
    await answer('two', 0, two)
    await pass()
    expect([readsOf('one').length, readsOf('two').length]).toEqual([2, 2])
    await answer('one', 0, withChange('one', 'older'))
    await answer('one', 1, withChange('one', 'again'))
    await answer('two', 1, two)
    expect(batches()).toEqual(['one-again', 'two-second'])
  })

  it('keep what they showed through a read that only failed', async () => {
    render(card(withChange('one', 'kept', { status: 'running' })))
    await pass()
    for (let index = 0; index < readsOf('one').length; index++) await answer('one', index, new ApiRequestError('busy', 503))
    expect(batches()).toEqual(['one-kept'])
    expect(screen.getByTestId('controls')).not.toHaveTextContent('not shared with you')
  })
})
