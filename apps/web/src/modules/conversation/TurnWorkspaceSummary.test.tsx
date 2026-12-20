import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Run } from '../../types/api'
import type { WorkspaceChangeView } from '@rainver/protocol'
import { run as fixture } from '../agent_work/fixtures.test-support'
import { workspaceChange } from '../runs/workspaceFixtures.test-support'

vi.mock('../../api/client', async () => {
  const { ApiRequestError } = await import('../../test/apiClientMock')
  return {
    ApiRequestError,
    runsApi: { get: vi.fn(), artifacts: vi.fn() },
    artifactsApi: { get: vi.fn() },
    callOperation: vi.fn(),
    agentWorkspacesApi: { conversationChanges: vi.fn() },
  }
})
vi.mock('../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
}))

import { agentWorkspacesApi, runsApi, callOperation, ApiRequestError } from '../../api/client'
import { TurnWorkspaceSummary } from './TurnWorkspaceSummary'
import { ConversationPendingWork, useConversationPendingWork } from './ConversationPendingWork'
import { ConversationScope } from './ConversationScope'
import { planTurnSummaries, useBusyChangeSets, useMergeHolds } from './turnWorkspacePresentation'
import type { RoomTurnGroup } from './roomTimeline'

const workspaceRun = (overrides: Partial<Run> = {}) => fixture({ contract_snapshot_json: { execution_workspace_version: 1 }, ...overrides })
const show = (runs: Run[], exclude?: Set<string>, onPresented?: (ids: readonly string[]) => void) => render(<MemoryRouter><TurnWorkspaceSummary runs={runs} projectId="project" exclude={exclude} onPresented={onPresented} agentName={run => run.agent_id === 'agent-b' ? 'Builder' : 'Reviewer'} /></MemoryRouter>)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 } as never)
})

it('shows nothing for a read-only turn that saved no changes', async () => {
  const readOnly = workspaceRun({ workspace_changes: [workspaceChange({ state: 'no_changes', cleanup_state: 'cleaned', source_commit: null })] })
  vi.mocked(runsApi.get).mockResolvedValue(readOnly)
  const view = show([readOnly])
  await waitFor(() => expect(runsApi.get).toHaveBeenCalled())
  expect(view.container).toBeEmptyDOMElement()
})

it('offers one merge action for an already saved Host batch before refresh or diff download', () => {
  const saved = workspaceRun({ status: 'succeeded', host_task_thread_id: 'host-thread', workspace_changes: [workspaceChange({ native_integration: true })] })
  vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
  vi.mocked(runsApi.artifacts).mockReturnValueOnce(new Promise(() => {}))
  show([saved])
  const details = screen.getByTestId('turn-workspace-summary')
  const merge = screen.getByRole('button', { name: 'Merge into dev' })
  expect(details).not.toHaveAttribute('open')
  expect(details).not.toContainElement(merge)
  expect(merge).toBeEnabled()
  expect(details).not.toHaveTextContent('Let Agent verify and integrate')
  expect(details).not.toHaveTextContent('Keep without merging')
})

/** One summary under the conversation's batch holds, fed the batches later Runs still use. */
function HeldSummary({ runs, busy }: { runs: Run[]; busy: ReadonlySet<string> }) {
  return <TurnWorkspaceSummary runs={runs} projectId="project" mergeHolds={useMergeHolds(busy)} />
}
const summaryWith = (runs: Run[], busy: ReadonlySet<string> = new Set()) => <MemoryRouter><HeldSummary runs={runs} busy={busy} /></MemoryRouter>

it('holds the merge of a batch a later turn\'s Run is using and rereads it before offering it again', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    vi.mocked(runsApi.get).mockResolvedValue(earlier)
    const view = render(summaryWith([earlier]))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByRole('button', { name: 'Merge into dev' })).toBeEnabled()
    // The later Run's binding is known to the conversation before this summary rereads.
    vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
    view.rerender(summaryWith([earlier], new Set(['shared'])))
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Let Agent verify and integrate' })).not.toBeInTheDocument()
    expect(runsApi.get).toHaveBeenCalledTimes(2)
    // It settles with its checkpoint still owed: the server reading keeps the merge held and is read again.
    vi.mocked(runsApi.get).mockResolvedValueOnce(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: 'checkpoint_pending' }] }))
      .mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: null }] }))
    view.rerender(summaryWith([earlier], new Set()))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(runsApi.get).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByRole('button', { name: 'Merge into dev' })).toBeEnabled()
  } finally {
    vi.useRealTimers()
  }
})

const settleLater = <T,>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

it('keeps a released batch\'s collapsed merge held through a slow, older or failed read until a fresh read confirms it', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    const clear = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: null }] })
    const merge = { name: 'Merge into dev' }
    const older = settleLater<Run>(), fresh = settleLater<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(older.promise).mockReturnValueOnce(fresh.promise)
    const view = render(summaryWith([earlier]))
    // The already saved, eligible batch is offered from existing facts at once.
    expect(screen.getByRole('button', merge)).toBeEnabled()
    view.rerender(summaryWith([earlier], new Set(['shared'])))
    expect(screen.queryByRole('button', merge)).not.toBeInTheDocument()
    view.rerender(summaryWith([earlier], new Set()))
    // The later Run is gone, but nothing has been read since: still held.
    expect(screen.queryByRole('button', merge)).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(runsApi.get).toHaveBeenCalledTimes(3)
    // A read that began before the release says nothing about it.
    await act(async () => { older.resolve(clear); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.queryByRole('button', merge)).not.toBeInTheDocument()
    // Neither does a failed read, however many times reading is retried.
    vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('Bad gateway', 502))
    await act(async () => { fresh.reject(new ApiRequestError('Bad gateway', 502)); await vi.advanceTimersByTimeAsync(0) })
    await act(() => vi.advanceTimersByTimeAsync(6 * 3000))
    expect(runsApi.get).toHaveBeenCalledTimes(9)
    expect(screen.queryByRole('button', merge)).not.toBeInTheDocument()
    // Reading continues past the forced refreshes, so the batch recovers.
    vi.mocked(runsApi.get).mockResolvedValue(clear)
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByRole('button', merge)).toBeEnabled()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a released batch\'s expanded merge held while its fresh read is slow or still reports a blocker', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const free = workspaceChange({ change_set_id: 'free', native_integration: true })
    const finished = workspaceRun({ id: 'finished', status: 'succeeded', workspace_changes: [shared, free] })
    const read = (blocker: WorkspaceChangeView['merge_blocker']) => workspaceRun({ id: 'finished', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: blocker }, free] })
    const action = { name: 'Let Agent verify and integrate' }
    const slow = settleLater<Run>()
    vi.mocked(runsApi.get).mockResolvedValue(read(null)).mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(slow.promise)
    const view = render(summaryWith([finished], new Set(['shared'])))
    fireEvent.click(screen.getByTestId('turn-workspace-summary').querySelector('summary')!)
    const row = (id: string) => within(screen.getByTestId(`workspace-change-${id}`))
    expect(row('shared').queryByRole('button', action)).not.toBeInTheDocument()
    expect(row('free').getByRole('button', action)).toBeEnabled()
    expect(runsApi.get).toHaveBeenCalledTimes(2)
    view.rerender(summaryWith([finished], new Set()))
    expect(row('shared').queryByRole('button', action)).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(row('shared').queryByRole('button', action)).not.toBeInTheDocument()
    // The fresh read still reports a bound Run owing its checkpoint.
    await act(async () => { slow.resolve(read('checkpoint_pending')); await vi.advanceTimersByTimeAsync(0) })
    expect(row('shared').queryByRole('button', action)).not.toBeInTheDocument()
    expect(row('free').getByRole('button', action)).toBeEnabled()
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(row('shared').getByRole('button', action)).toBeEnabled()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

/**
 * The conversation's wiring of turn summaries (as ConversationSurface does it):
 * one summary per settled request group, keyed by its anchor message, each
 * batch shown once by planTurnSummaries, under the conversation's batch holds.
 */
function HandoffTree({ groups, runs }: { groups: RoomTurnGroup[]; runs: Record<string, Run> }) {
  const mergeHolds = useMergeHolds(useBusyChangeSets(runs))
  const plans = planTurnSummaries(groups, runs)
  return <MemoryRouter>{groups.map(group => {
    const plan = plans.get(group.anchorMessageId)
    return plan && <div key={group.anchorMessageId} data-testid={`turn-${group.anchorMessageId}`}>
      <TurnWorkspaceSummary runs={plan.runs} exclude={plan.exclude} mergeHolds={mergeHolds} projectId="project" />
    </div>
  })}</MemoryRouter>
}

it.each([
  ['collapsed', false],
  ['expanded', true],
] as const)('keeps a batch released by a later turn held in the %s entry when that turn\'s new summary takes it over', async (_entry, withOtherBatch) => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const free = workspaceChange({ change_set_id: 'free', native_integration: true })
    const laterChanges = withOtherBatch ? [shared, free] : [shared]
    const groups = [{ anchorMessageId: 'first', runIds: ['earlier'] }, { anchorMessageId: 'second', runIds: ['later'] }]
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    const running = workspaceRun({ id: 'later', status: 'running', workspace_changes: laterChanges })
    const fresh = settleLater<Run>()
    vi.mocked(runsApi.get).mockImplementation(async id => id === 'earlier' ? earlier : new Promise<Run>(() => {}))
    const view = render(<HandoffTree groups={groups} runs={{ earlier, later: running }} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    // The earlier turn shows the batch the later Run still uses, without its merge.
    expect(within(screen.getByTestId('turn-first')).getByTestId('workspace-change-shared')).toBeInTheDocument()
    expect(screen.queryByTestId('turn-second')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    // The later Run settles: its group now owns the batch, and its Run record
    // (a snapshot that predates the release) carries no blocker.
    vi.mocked(runsApi.get).mockImplementation(async id => id === 'earlier' ? earlier : fresh.promise)
    const settled = workspaceRun({ id: 'later', status: 'succeeded', workspace_changes: laterChanges })
    view.rerender(<HandoffTree groups={groups} runs={{ earlier, later: settled }} />)
    const second = within(screen.getByTestId('turn-second'))
    expect(within(screen.getByTestId('turn-first')).queryByTestId('workspace-change-shared')).not.toBeInTheDocument()
    expect(second.getByTestId('turn-workspace-summary')).toBeInTheDocument()
    const action = withOtherBatch ? { name: 'Let Agent verify and integrate' } : { name: 'Merge into dev' }
    const row = (id: string) => within(second.getByTestId(`workspace-change-${id}`))
    const sharedAction = () => withOtherBatch ? row('shared').queryByRole('button', action) : second.queryByRole('button', action)
    if (withOtherBatch) fireEvent.click(second.getByTestId('turn-workspace-summary').querySelector('summary')!)
    expect(sharedAction()).not.toBeInTheDocument()
    // The later Run released both of its batches: neither is offered from the snapshot.
    if (withOtherBatch) expect(row('free').queryByRole('button', action)).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(sharedAction()).not.toBeInTheDocument()
    // The new summary's own read, started after the release, still reports a blocker.
    vi.mocked(runsApi.get).mockImplementation(async id => id === 'earlier' ? earlier
      : workspaceRun({ id: 'later', status: 'succeeded', workspace_changes: laterChanges.map(c => ({ ...c, merge_blocker: null })) }))
    await act(async () => {
      fresh.resolve(workspaceRun({ id: 'later', status: 'succeeded', workspace_changes: laterChanges.map(c => ({ ...c, merge_blocker: c.change_set_id === 'shared' ? 'checkpoint_pending' : null })) }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(sharedAction()).not.toBeInTheDocument()
    // Each batch is confirmed on its own.
    if (withOtherBatch) expect(row('free').getByRole('button', action)).toBeEnabled()
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(sharedAction()).toBeEnabled()
    view.unmount()
    // A new conversation surface starts with no holds: its saved batch is offered at once.
    vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
    render(<HandoffTree groups={groups} runs={{ earlier, later: settled }} />)
    if (withOtherBatch) fireEvent.click(within(screen.getByTestId('turn-second')).getByTestId('turn-workspace-summary').querySelector('summary')!)
    expect(withOtherBatch ? within(screen.getByTestId('workspace-change-shared')).getByRole('button', action) : screen.getByRole('button', action)).toBeEnabled()
  } finally {
    vi.useRealTimers()
  }
})

it('abandons a confirmation read that never answers, reports it and reads again', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    const signals: (AbortSignal | undefined)[] = []
    vi.mocked(runsApi.get).mockImplementation((_id, options) => { signals.push(options?.signal); return new Promise(() => {}) })
    const view = render(summaryWith([earlier], new Set(['shared'])))
    view.rerender(summaryWith([earlier]))
    await act(() => vi.advanceTimersByTimeAsync(0))
    const calls = vi.mocked(runsApi.get).mock.calls.length
    expect(signals.at(-1)?.aborted).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(19_999))
    expect(screen.getByTestId('turn-workspace-summary').querySelector('summary')).not.toHaveTextContent('Status unavailable')
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(signals.at(-1)?.aborted).toBe(true)
    expect(screen.getByTestId('turn-workspace-summary').querySelector('summary')).toHaveTextContent('Status unavailable')
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    // The next read is scheduled even though the last one never answered.
    vi.mocked(runsApi.get).mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: null }] }))
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(runsApi.get).toHaveBeenCalledTimes(calls + 1)
    expect(screen.getByRole('button', { name: 'Merge into dev' })).toBeEnabled()
    expect(screen.getByTestId('turn-workspace-summary').querySelector('summary')).not.toHaveTextContent('Status unavailable')
    // Unmounting abandons a read still in flight.
    vi.mocked(runsApi.get).mockImplementation((_id, options) => { signals.push(options?.signal); return new Promise(() => {}) })
    view.rerender(summaryWith([earlier], new Set(['shared'])))
    await act(() => vi.advanceTimersByTimeAsync(0))
    const pending = signals.at(-1)
    view.unmount()
    expect(pending?.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps reading a released batch past the ordinary poll limit at a capped, backed-off interval', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    vi.mocked(runsApi.get).mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: 'checkpoint_pending' }] }))
    const view = render(summaryWith([earlier], new Set(['shared'])))
    view.rerender(summaryWith([earlier]))
    await act(() => vi.advanceTimersByTimeAsync(0))
    const start = vi.mocked(runsApi.get).mock.calls.length
    const readsWithin = async (ms: number) => {
      const before = vi.mocked(runsApi.get).mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(ms))
      return vi.mocked(runsApi.get).mock.calls.length - before
    }
    // Quick at first, then slower, never further apart than 30 seconds.
    expect(await readsWithin(30_000)).toBe(10)
    expect(await readsWithin(6_000 + 12_000 + 24_000)).toBe(3)
    for (let read = 0; read < 130; read += 1) {
      expect(await readsWithin(29_999)).toBe(0)
      expect(await readsWithin(1)).toBe(1)
    }
    expect(vi.mocked(runsApi.get).mock.calls.length - start).toBeGreaterThan(120)
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    // Once the blocker clears, the next read, at most 30 seconds away, offers the merge.
    vi.mocked(runsApi.get).mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: null }] }))
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(screen.getByRole('button', { name: 'Merge into dev' })).toBeEnabled()
    // Once confirmed, nothing more is read.
    expect(await readsWithin(120_000)).toBe(0)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps polling a released batch its confirming read finds still merging, then stops at the ordinary limit', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    const read = (change: Partial<WorkspaceChangeView>) => workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, ...change }] })
    vi.mocked(runsApi.get).mockResolvedValue(read({ merge_blocker: 'checkpoint_pending' }))
    const view = render(summaryWith([earlier], new Set(['shared'])))
    view.rerender(summaryWith([earlier]))
    await act(() => vi.advanceTimersByTimeAsync(0))
    const reads = () => vi.mocked(runsApi.get).mock.calls.length
    const readsWithin = async (ms: number) => {
      const before = reads()
      await act(() => vi.advanceTimersByTimeAsync(ms))
      return reads() - before
    }
    // Confirmation outlasts its quick reads, so its own read count exceeds ten.
    expect(await readsWithin(30_000 + 6_000 + 12_000)).toBe(12)
    // The blocker clears while the batch is already merging: the read that
    // confirms it must not end reading, as the summary's previous waiting set
    // and its confirmation timer would.
    vi.mocked(runsApi.get).mockResolvedValue(read({ merge_blocker: null, state: 'integrating' }))
    const before = reads()
    for (let waited = 0; reads() === before && waited < 30_000; waited += 1000) await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(reads()).toBe(before + 1)
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    // Now ordinary pending work: every 3 seconds, 120 reads counted from that
    // confirming read, regardless of how many confirmation reads came first.
    for (let poll = 1; poll < 120; poll += 1) expect(await readsWithin(3000)).toBe(1)
    expect(await readsWithin(120_000)).toBe(0)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('starts backed-off confirmation reads at most 30 seconds apart when they time out', async () => {
  vi.useFakeTimers()
  try {
    const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
    const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] })
    vi.mocked(runsApi.get).mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: 'checkpoint_pending' }] }))
    const view = render(summaryWith([earlier], new Set(['shared'])))
    view.rerender(summaryWith([earlier]))
    await act(() => vi.advanceTimersByTimeAsync(0))
    const readsWithin = async (ms: number) => {
      const before = vi.mocked(runsApi.get).mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(ms))
      return vi.mocked(runsApi.get).mock.calls.length - before
    }
    // Reach the 30 second cap; the last of these reads starts at the window's end.
    expect(await readsWithin(30_000)).toBe(10)
    expect(await readsWithin(6_000 + 12_000 + 24_000)).toBe(3)
    // Every read now hangs and is abandoned after 20 seconds. The next one
    // starts 30 seconds after the abandoned one started, not 30 after it failed.
    vi.mocked(runsApi.get).mockImplementation(() => new Promise(() => {}))
    for (let read = 0; read < 4; read += 1) {
      expect(await readsWithin(29_999)).toBe(0)
      expect(await readsWithin(1)).toBe(1)
    }
    expect(screen.getByTestId('turn-workspace-summary').querySelector('summary')).toHaveTextContent('Status unavailable')
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    // The server answers again: the next read, within 30 seconds, confirms it.
    vi.mocked(runsApi.get).mockResolvedValue(workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...shared, merge_blocker: null }] }))
    expect(await readsWithin(30_000)).toBe(1)
    expect(screen.getByRole('button', { name: 'Merge into dev' })).toBeEnabled()
    expect(await readsWithin(120_000)).toBe(0)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('still stops ordinary pending polling after 120 reads', async () => {
  vi.useFakeTimers()
  try {
    const pending = workspaceRun({ workspace_changes: [workspaceChange({ state: 'integrating' })] })
    vi.mocked(runsApi.get).mockResolvedValue(pending)
    const view = show([pending])
    await act(() => vi.advanceTimersByTimeAsync(0))
    for (let read = 0; read < 125; read += 1) await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(runsApi.get).toHaveBeenCalledTimes(120)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

/** A summary over one Run with an ordinary pending batch and a just-released one. */
async function twoBatches(merging: Partial<WorkspaceChangeView>, released: Partial<WorkspaceChangeView>) {
  const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
  const other = workspaceChange({ change_set_id: 'other', state: 'integrating' })
  const read = (a: Partial<WorkspaceChangeView>, b: Partial<WorkspaceChangeView>) =>
    workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [{ ...other, ...a }, { ...shared, ...b }] })
  const earlier = workspaceRun({ id: 'earlier', status: 'succeeded', workspace_changes: [other, shared] })
  vi.mocked(runsApi.get).mockResolvedValue(read(merging, released))
  const view = render(summaryWith([earlier], new Set(['shared'])))
  view.rerender(summaryWith([earlier]))
  await act(() => vi.advanceTimersByTimeAsync(0))
  const readsWithin = async (ms: number) => {
    const before = vi.mocked(runsApi.get).mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(ms))
    return vi.mocked(runsApi.get).mock.calls.length - before
  }
  return { view, read, readsWithin }
}

it('gives a batch that becomes ordinary pending work its own 120 reads when another batch used up its own', async () => {
  vi.useFakeTimers()
  try {
    // The first read after the release is ordinary read 1 for the merging batch.
    const { view, read, readsWithin } = await twoBatches({}, { merge_blocker: 'checkpoint_pending' })
    for (let poll = 2; poll < 120; poll += 1) expect(await readsWithin(3000)).toBe(1)
    // Read 120 finds the merging batch done and confirms the released one,
    // which the server still reports merging.
    vi.mocked(runsApi.get).mockResolvedValue(read({ state: 'integrated', cleanup_state: 'cleaned' }, { merge_blocker: null, state: 'integrating' }))
    expect(await readsWithin(3000)).toBe(1)
    // Its 120 ordinary reads count from that read, not from the other batch's.
    for (let poll = 1; poll < 120; poll += 1) expect(await readsWithin(3000)).toBe(1)
    expect(await readsWithin(120_000)).toBe(0)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('does not restart a batch that used up its ordinary reads while another batch keeps confirmation reading', async () => {
  vi.useFakeTimers()
  try {
    const { view, readsWithin } = await twoBatches({}, { merge_blocker: 'checkpoint_pending' })
    for (let poll = 2; poll <= 120; poll += 1) expect(await readsWithin(3000)).toBe(1)
    // Still merging, but its limit is spent: only backed-off confirmation reads follow.
    for (let read = 0; read < 5; read += 1) {
      expect(await readsWithin(29_999)).toBe(0)
      expect(await readsWithin(1)).toBe(1)
    }
    expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('holds collapsed and expanded merges for a batch another bound Run still uses', async () => {
  const reviewed = workspaceChange({ change_set_id: 'reviewed', native_integration: true, merge_blocker: 'run_waiting_for_review' })
  const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
  const free = workspaceChange({ change_set_id: 'free', native_integration: true })
  const finished = workspaceRun({ id: 'finished', status: 'succeeded', workspace_changes: [reviewed, shared, free] })
  const running = workspaceRun({ id: 'running', status: 'running', workspace_changes: [shared] })
  vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
  render(summaryWith([finished, running]))
  fireEvent.click(screen.getByTestId('turn-workspace-summary').querySelector('summary')!)
  const action = { name: 'Let Agent verify and integrate' }
  expect(within(screen.getByTestId('workspace-change-reviewed')).queryByRole('button', action)).not.toBeInTheDocument()
  expect(within(screen.getByTestId('workspace-change-shared')).queryByRole('button', action)).not.toBeInTheDocument()
  expect(within(screen.getByTestId('workspace-change-free')).getByRole('button', action)).toBeEnabled()
})

it('offers no collapsed merge for a single saved batch while another of its Runs works', () => {
  const shared = workspaceChange({ change_set_id: 'shared', native_integration: true })
  vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
  render(summaryWith([workspaceRun({ id: 'finished', status: 'succeeded', workspace_changes: [shared] }), workspaceRun({ id: 'review', status: 'waiting_for_review', workspace_changes: [shared] })]))
  expect(screen.getByTestId('turn-workspace-summary')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Merge into dev' })).not.toBeInTheDocument()
})

it('reports a failed workspace read instead of treating it as no changes', async () => {
  const unread = workspaceRun({ workspace_changes: [] })
  vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('Bad gateway', 502))
  show([unread])
  const summary = await screen.findByTestId('turn-workspace-summary')
  expect(summary.querySelector('summary')).toHaveTextContent('Status unavailable')
  expect(screen.getByText(/This is not the same as no changes/)).toBeInTheDocument()
})

it('continues reading pending publication after a transient failure and stops when it merges', async () => {
  vi.useFakeTimers()
  try {
    const pending = workspaceRun({ workspace_changes: [workspaceChange({ state: 'integrating' })] })
    const merged = workspaceRun({ workspace_changes: [workspaceChange({ state: 'integrated', landing: 'target', cleanup_state: 'cleaned' })] })
    vi.mocked(runsApi.get).mockResolvedValueOnce(pending)
      .mockRejectedValueOnce(new ApiRequestError('Bad gateway', 502))
      .mockResolvedValueOnce(merged)
    const view = show([pending])
    await act(() => vi.advanceTimersByTimeAsync(0))
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByTestId('turn-workspace-summary')).toHaveTextContent('Status unavailable')
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByTestId('turn-workspace-summary').querySelector('summary')).toHaveTextContent('Merged into dev')
    await act(() => vi.advanceTimersByTimeAsync(6000))
    expect(runsApi.get).toHaveBeenCalledTimes(3)
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('collapses one request group into a single line and lists a shared batch once', async () => {
  const parentChange = workspaceChange({ change_set_id: 'parent-change', state: 'integrated', landing: 'target' })
  const childChange = workspaceChange({ change_set_id: 'child-change', workspace_id: 'child-ws', parent_workspace_id: 'workspace', target_ref: 'refs/heads/rainver/workspace-workspace-g1', state: 'integrated', landing: 'parent' })
  const parent = workspaceRun({ id: 'parent', workspace_changes: [parentChange] })
  const child = workspaceRun({ id: 'child', agent_id: 'agent-c', parent_run_id: 'parent', workspace_changes: [childChange, parentChange] })
  vi.mocked(runsApi.get).mockImplementation(async id => id === 'parent' ? parent : child)
  show([parent, child])
  const summary = await screen.findByTestId('turn-workspace-summary')
  expect(summary).not.toHaveAttribute('open')
  expect(summary.querySelector('summary')).toHaveTextContent(/Merged into dev · Adopted by parent/)
  expect(screen.getAllByTestId(/^workspace-change-/).map(row => row.dataset.testid)).toEqual(['workspace-change-parent-change', 'workspace-change-child-change'])
  // Technical identifiers live in their own disclosure, not the summary line.
  expect(summary.querySelector('summary')).not.toHaveTextContent('refs/heads')
})

it('surfaces a decision in the collapsed line and leaves later-owned batches to their own turn', async () => {
  const blocked = workspaceChange({ change_set_id: 'blocked', state: 'blocked', integration_id: 'integration', integration_revision: 3, integration_status: 'conflict', integration_detail: { conflicted_files: ['a.ts'] } })
  const later = workspaceChange({ change_set_id: 'later', state: 'open' })
  const turn = workspaceRun({ workspace_changes: [blocked, later] })
  vi.mocked(runsApi.get).mockResolvedValue(turn)
  show([turn], new Set(['later']))
  const line = (await screen.findByTestId('turn-workspace-summary')).querySelector('summary')!
  expect(line).toHaveTextContent('Needs your decision')
  expect(line).not.toHaveTextContent('Saved privately')
  expect(screen.queryByTestId('workspace-change-later')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Check whether already integrated' })).toBeInTheDocument()
})

function PendingList({conversationId,refreshToken,presented,agentName}:{
  conversationId:string; refreshToken:string; presented:ReadonlySet<string>; agentName:()=>string|undefined
}){
  const work=useConversationPendingWork(conversationId,refreshToken,presented)
  return <ConversationPendingWork work={work} agentName={agentName}/>
}

it('lists conversation pending work not already shown by a loaded turn, and reports a failed check', async () => {
  vi.mocked(agentWorkspacesApi.conversationChanges).mockResolvedValue({ items: [
    { change: workspaceChange({ change_set_id: 'shown' }), run: { id: 'r1', status: 'succeeded', agent_id: 'agent-b' } },
    { change: workspaceChange({ change_set_id: 'retained', state: 'blocked', workspace_state: 'blocked' }), run: { id: 'r0', status: 'failed', agent_id: 'agent-b' } },
  ], next_cursor: null })
  const view = render(<MemoryRouter><PendingList conversationId="c" presented={new Set(['shown'])} refreshToken="1" agentName={() => 'Builder'} /></MemoryRouter>)
  const entry = await screen.findByTestId('conversation-pending-work')
  expect(entry.querySelector('summary')).toHaveTextContent('1 unfinished workspace change in this conversation')
  expect(entry.querySelector('summary')).toHaveTextContent('Needs your decision')
  expect(screen.queryByTestId('workspace-change-shown')).not.toBeInTheDocument()
  view.unmount()
  vi.mocked(agentWorkspacesApi.conversationChanges).mockRejectedValue(new ApiRequestError('down', 503))
  render(<MemoryRouter><PendingList conversationId="c" presented={new Set()} refreshToken="1" agentName={() => undefined} /></MemoryRouter>)
  expect(await screen.findByText('Could not check this conversation for unfinished workspace changes.')).toBeInTheDocument()
})

it('shows a workspace cleanup alert without counting its historical batch as unfinished', async () => {
  vi.mocked(agentWorkspacesApi.conversationChanges).mockResolvedValue({ items: [
    { change: workspaceChange({ change_set_id: 'anchor', state: 'integrated', cleanup_state: 'blocked', cleanup_only: true }), run: { id: 'r1', status: 'succeeded', agent_id: null } },
  ], next_cursor: null })
  render(<MemoryRouter><PendingList conversationId="c" presented={new Set(['anchor'])} refreshToken="1" agentName={() => undefined} /></MemoryRouter>)
  const line = (await screen.findByTestId('conversation-pending-work')).querySelector('summary')
  expect(line).toHaveTextContent('Workspace cleanup needs attention')
  expect(line).not.toHaveTextContent('unfinished workspace change')
})

it('can retry a checked native publication through the existing integration action', async () => {
  const change = workspaceChange({ state: 'blocked', native_integration: true, integration_id: 'integration', integration_revision: 4, candidate_commit: 'b'.repeat(40), integration_detail: { error: 'location_busy' } })
  const turn = workspaceRun({ workspace_changes: [change] })
  vi.mocked(runsApi.get).mockResolvedValue(turn)
  vi.mocked(callOperation).mockResolvedValue({ status: 'succeeded', data: {} } as never)
  show([turn])
  const retry = await screen.findByRole('button', { name: 'Retry integration' })
  fireEvent.click(retry)
  await waitFor(() => expect(retry).toBeEnabled())
  expect(callOperation).toHaveBeenCalledWith('workspace.integration.retry', { integration_id: 'integration', expected_revision: 4 }, expect.any(String), expect.any(Object))
})

it('claims already displayed batches while refreshing and leaves unreadable batches to the pending line', async () => {
  const shown = workspaceChange({ change_set_id: 'shown', state: 'open' })
  const blocked = workspaceChange({ change_set_id: 'blocked', state: 'blocked' })
  const readable = workspaceRun({ id: 'readable', workspace_changes: [shown] })
  // The loaded record lists a blocked batch, but this Run cannot be read now.
  const unreadable = workspaceRun({ id: 'unreadable', agent_id: 'agent-b', workspace_changes: [] })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.mocked(runsApi.get).mockImplementation(async id => { await gate; if (id === 'unreadable') throw new ApiRequestError('down', 503); return readable })
  const reports: string[][] = []
  const view = show([readable, unreadable], undefined, ids => reports.push([...ids]))
  await waitFor(() => expect(reports.length).toBeGreaterThan(0))
  expect(reports[reports.length - 1]).toEqual(['shown'])
  release()
  await screen.findByText(/Status unavailable/)
  expect(reports[reports.length - 1]).toEqual(['shown'])
  expect(reports.flat()).not.toContain(blocked.change_set_id)
  view.unmount()
  expect(reports[reports.length - 1]).toEqual([])
})

it('continues to later pending pages, including when the first page is all shown elsewhere', async () => {
  vi.mocked(agentWorkspacesApi.conversationChanges).mockImplementation(async (_id, page) => page?.cursor === 'p2'
    ? { items: [{ change: workspaceChange({ change_set_id: 'late', state: 'blocked' }), run: { id: 'r9', status: 'failed', agent_id: null } }], next_cursor: 'p3' }
    : page?.cursor === 'p3'
      ? { items: [{ change: workspaceChange({ change_set_id: 'last', state: 'open' }), run: { id: 'r10', status: 'succeeded', agent_id: null } }], next_cursor: null }
      : { items: [{ change: workspaceChange({ change_set_id: 'shown' }), run: { id: 'r1', status: 'succeeded', agent_id: null } }], next_cursor: 'p2' })
  render(<MemoryRouter><PendingList conversationId="c" presented={new Set(['shown'])} refreshToken="1" agentName={() => undefined} /></MemoryRouter>)
  const entry = await screen.findByTestId('conversation-pending-work')
  expect(entry.querySelector('summary')).toHaveTextContent('1+ unfinished workspace change in this conversation')
  expect(agentWorkspacesApi.conversationChanges).toHaveBeenCalledWith('c', { cursor: 'p2' }, expect.anything())
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(entry.querySelector('summary')).toHaveTextContent('2 unfinished workspace changes in this conversation'))
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
})

type PendingPage = Awaited<ReturnType<typeof agentWorkspacesApi.conversationChanges>>
function deferred() {
  let resolve!: (page: PendingPage) => void
  const promise = new Promise<PendingPage>(done => { resolve = done })
  return { promise, resolve }
}
const pendingEntry = (id: string) => ({ change: workspaceChange({ change_set_id: id, state: 'blocked' }), run: { id: `run-${id}`, status: 'failed', agent_id: null } })
const pendingWork = (props: { conversationId?: string; presented?: string[]; refreshToken?: string; actionUserId?: string }) => <MemoryRouter><ConversationScope actionUserId={props.actionUserId}>
  <PendingList conversationId={props.conversationId ?? 'c'} presented={new Set(props.presented ?? [])} refreshToken={props.refreshToken ?? '1'} agentName={() => undefined} />
</ConversationScope></MemoryRouter>
/** Every request waits for the test to answer it, keyed by cursor in call order. */
function answerable() {
  const calls: { conversationId: string; cursor?: string; reply: ReturnType<typeof deferred> }[] = []
  vi.mocked(agentWorkspacesApi.conversationChanges).mockImplementation((conversationId, page) => {
    const reply = deferred()
    calls.push({ conversationId, cursor: page?.cursor ?? undefined, reply })
    return reply.promise
  })
  return calls
}

it('shows a failed merge while live refreshes overlap a slow first page',async()=>{
  const calls=answerable()
  const view=render(pendingWork({}))
  view.rerender(pendingWork({refreshToken:'2'}))
  view.rerender(pendingWork({refreshToken:'3'}))
  expect(calls).toHaveLength(1)
  const failed=pendingEntry('saved')
  Object.assign(failed.change,{native_integration:true,integration_id:'merge',integration_status:'failed'})
  const empty={...pendingEntry('empty'),change:workspaceChange({source_commit:'a'.repeat(40)})}
  calls[0]!.reply.resolve({items:[empty,failed],next_cursor:null})
  expect(await screen.findByRole('button',{name:'Merge into dev'})).toBeEnabled()
  // An older reply reports the same failed batch after the session read.
  view.rerender(pendingWork({refreshToken:'3',presented:['saved','change']}))
  expect(screen.getByRole('button',{name:'Merge into dev'})).toBeEnabled()
  expect(calls).toHaveLength(2)
  calls[1]!.reply.resolve({items:[],next_cursor:null})
  await waitFor(()=>expect(screen.queryByTestId('conversation-pending-work')).not.toBeInTheDocument())
})

it('a refresh during Load more re-enables paging from the new first page and drops the late older page', async () => {
  const calls = answerable()
  const view = render(pendingWork({}))
  await waitFor(() => expect(calls).toHaveLength(1))
  calls[0]!.reply.resolve({ items: [pendingEntry('first')], next_cursor: 'old-2' })
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1]!.cursor).toBe('old-2')
  // The conversation refreshes while that page is still in flight.
  view.rerender(pendingWork({ refreshToken: '2' }))
  await waitFor(() => expect(calls).toHaveLength(3))
  expect(calls[2]!.cursor).toBeUndefined()
  // Until the new first page settles, the older cursor cannot be continued.
  expect(screen.getByRole('button', { name: 'Load more' })).toBeDisabled()
  calls[2]!.reply.resolve({ items: [pendingEntry('fresh')], next_cursor: 'new-2' })
  await screen.findByTestId('workspace-change-fresh')
  calls[1]!.reply.resolve({ items: [pendingEntry('stale')], next_cursor: null })
  const more = await screen.findByRole('button', { name: 'Load more' })
  await waitFor(() => expect(more).toBeEnabled())
  expect(screen.queryByTestId('workspace-change-stale')).not.toBeInTheDocument()
  fireEvent.click(more)
  await waitFor(() => expect(calls).toHaveLength(4))
  expect(calls[3]!.cursor).toBe('new-2')
  calls[3]!.reply.resolve({ items: [pendingEntry('later')], next_cursor: null })
  expect(await screen.findByTestId('workspace-change-later')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
})

it('restarts the automatic continuation after a refresh when the first page is all shown elsewhere', async () => {
  const calls = answerable()
  const view = render(pendingWork({ presented: ['shown'] }))
  await waitFor(() => expect(calls).toHaveLength(1))
  calls[0]!.reply.resolve({ items: [pendingEntry('shown')], next_cursor: 'old-2' })
  // Nothing on the first page is left to show: it continues on its own.
  await waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1]!.cursor).toBe('old-2')
  view.rerender(pendingWork({ presented: ['shown'], refreshToken: '2' }))
  await waitFor(() => expect(calls).toHaveLength(3))
  calls[2]!.reply.resolve({ items: [pendingEntry('shown')], next_cursor: 'new-2' })
  await waitFor(() => expect(calls).toHaveLength(4))
  expect(calls[3]!.cursor).toBe('new-2')
  calls[1]!.reply.resolve({ items: [pendingEntry('stale')], next_cursor: null })
  calls[3]!.reply.resolve({ items: [pendingEntry('later')], next_cursor: null })
  expect(await screen.findByTestId('workspace-change-later')).toBeInTheDocument()
  expect(screen.queryByTestId('workspace-change-stale')).not.toBeInTheDocument()
  expect(calls).toHaveLength(4)
})

it('never shows or continues the previous conversation or permission scope after a switch', async () => {
  const calls = answerable()
  const view = render(pendingWork({ actionUserId: 'reader' }))
  await waitFor(() => expect(calls).toHaveLength(1))
  calls[0]!.reply.resolve({ items: [pendingEntry('theirs')], next_cursor: 'c-2' })
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(calls).toHaveLength(2))
  // Acting identity changes: the shown work and its cursor belong to the old scope.
  view.rerender(pendingWork({ actionUserId: 'other' }))
  await waitFor(() => expect(calls).toHaveLength(3))
  expect(screen.queryByTestId('conversation-pending-work')).not.toBeInTheDocument()
  calls[1]!.reply.resolve({ items: [pendingEntry('old-scope')], next_cursor: null })
  calls[2]!.reply.resolve({ items: [], next_cursor: null })
  await waitFor(() => expect(screen.queryByTestId('conversation-pending-work')).not.toBeInTheDocument())
  // Another conversation likewise starts empty while its own first page loads.
  view.rerender(pendingWork({ actionUserId: 'other', conversationId: 'd' }))
  await waitFor(() => expect(calls).toHaveLength(4))
  expect(calls[3]!.conversationId).toBe('d')
  calls[3]!.reply.resolve({ items: [pendingEntry('mine')], next_cursor: null })
  expect(await screen.findByTestId('workspace-change-mine')).toBeInTheDocument()
  expect(screen.queryByTestId('workspace-change-theirs')).not.toBeInTheDocument()
  expect(screen.queryByTestId('workspace-change-old-scope')).not.toBeInTheDocument()
})

it('does not call an empty open batch saved and names removed-branch work exactly', async () => {
  const empty = workspaceRun({ id: 'empty-run', workspace_changes: [workspaceChange({ state: 'open', source_commit: 'a'.repeat(40), base_commit: 'a'.repeat(40) })] })
  vi.mocked(runsApi.get).mockResolvedValue(empty)
  const view = show([empty])
  expect(await screen.findByText('No saved difference')).toBeInTheDocument()
  expect(screen.queryByText(/Saved privately/)).not.toBeInTheDocument()
  view.unmount()
  const missing = { state: 'missing' as const, reason: 'branch_missing', reclaim_after: null, hold_until: null, reclaimed_at: null, assessed_at: null, retained_refs: 0, unclaimed_refs: 0 }
  const settled = workspaceRun({ id: 'settled-run', workspace_changes: [
    workspaceChange({ change_set_id: 'gone', workspace_id: 'other', state: 'open', retention: missing }),
  ] })
  vi.mocked(runsApi.get).mockResolvedValue(settled)
  show([settled])
  expect(await screen.findByText(/Branch removed · not merged/)).toBeInTheDocument()
  expect(screen.queryByText(/Saved privately/)).not.toBeInTheDocument()
})

it('lets live Run and batch facts outrank a recorded missing branch (restored, re-run, merging or blocked)', async () => {
  const missing = { state: 'missing' as const, reason: 'branch_missing', reclaim_after: null, hold_until: null, reclaimed_at: null, assessed_at: '2026-11-08T12:00:00Z', retained_refs: 0, unclaimed_refs: 0 }
  const cases: Array<[Partial<Run>, NonNullable<Parameters<typeof workspaceChange>[0]>, RegExp]> = [
    [{ status: 'running' }, { state: 'open', source_commit: null, retention: missing }, /Not saved yet/],
    [{}, { state: 'integrating', retention: missing }, /Merging/],
    [{}, { state: 'blocked', retention: missing }, /Needs your decision/],
  ]
  for (const [runFields, change, phrase] of cases) {
    const run = workspaceRun({ id: `stale-${change.state}`, ...runFields, workspace_changes: [workspaceChange(change)] })
    vi.mocked(runsApi.get).mockResolvedValue(run)
    const view = show([run])
    expect((await screen.findAllByText(phrase)).length).toBeGreaterThan(0)
    expect(screen.queryByText(/Branch removed · not merged/)).not.toBeInTheDocument()
    // A blocked batch keeps the record's explanation and its close action; live work does not repeat it.
    if (change.state !== 'blocked') expect(screen.queryByText(/Branch removed/)).not.toBeInTheDocument()
    view.unmount()
  }
})


it('announces the shared merge phase after the Agent has finished and updates on publication', async () => {
  vi.useFakeTimers()
  try {
    const waiting = workspaceRun({ workspace_changes: [workspaceChange({ state: 'integrating', integration_status: 'queued',
      integration_detail: { native_progress: { action: 'publish', status: 'waiting_for_target' } } })] })
    const merged = { ...waiting, workspace_changes: [workspaceChange({ state: 'integrated', landing: 'target', target_ref: 'refs/heads/dev' })] }
    vi.mocked(runsApi.get).mockResolvedValueOnce(waiting).mockResolvedValue(merged)
    show([waiting])
    await act(async () => {})
    const summary = screen.getByTestId('turn-workspace-summary').querySelector('summary')
    expect(summary).toHaveTextContent('Waiting for the target checkout')
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(summary).toHaveTextContent('Merged into dev')
    expect(summary).not.toHaveTextContent('Waiting for the target checkout')
  } finally { vi.useRealTimers() }
})
