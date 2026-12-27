import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomMessage, Run } from '../../types/api'
import type { WorkspaceChangeView } from '@rainver/protocol'
import { deferred as heldBack, run as fixture } from '../agent_work/fixtures.test-support'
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

import { agentWorkspacesApi, artifactsApi, runsApi, callOperation, ApiRequestError } from '../../api/client'
import { TurnWorkspaceSummary } from './TurnWorkspaceSummary'
import { ConversationPendingWork, useConversationPendingWork } from './ConversationPendingWork'
import { ConversationScope, useConversationScope } from './ConversationScope'
import { useShownRuns, type ShownRuns } from '../runs/shownRuns'
import { planTurnSummaries, useBusyChangeSets, useMergeHolds } from './turnWorkspacePresentation'
import { cloneNumbers, type RoomTurnGroup } from './roomTimeline'
import { TranscriptRows, type TranscriptFrame } from './ConversationTranscript'
import { readTranscript } from './transcriptView'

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

describe('who each batch and diff of a request is by', () => {
  const claude = [{ id: 'claude', name: 'Claude' }]
  const t = (key: string, options?: Record<string, string>) => options ? `${options.agent} · clone ${options.number}` : key
  const said = (id: string, more: Partial<RoomMessage>): RoomMessage => ({ id, space_id: 'space', session_id: 'c1', user_id: 'me', role: 'user', content: id, metadata_json: {}, created_at: '2026-11-25T09:00:00Z', ...more })
  /** A settled Run that saved one batch and one Host diff of its own. */
  const worked = (id: string, second: number, more: Partial<Run> = {}) => workspaceRun({
    id, agent_id: 'claude', status: 'succeeded', host_task_thread_id: `thread-${id}`, created_at: `2026-11-25T09:00:0${second}Z`,
    workspace_changes: [workspaceChange({ change_set_id: `batch-${id}`, workspace_id: `ws-${id}` })], ...more,
  })
  const clone = (id: string, second: number) => worked(id, second, { instructed_by_agent_id: 'claude', delegation_id: `d-${id}`, parent_run_id: 'turn' })
  const frame: TranscriptFrame = { sessionId: 'c1', spaceId: 'space', projectId: null, compact: false, viewerUserId: 'me', agents: claude, humans: [], clock: '2026-11-25 UTC', canPick: false, onPick: () => {}, onSummaryPresented: () => {}, onOpenRun: () => {} }
  const tree = (runs: Run[], messages: RoomMessage[]) => {
    const byId = Object.fromEntries(runs.map(run => [run.id, run]))
    vi.mocked(runsApi.get).mockImplementation(async id => byId[id]!)
    const { rows } = readTranscript({ messages, runs: byId, turns: {}, discussions: {}, discussionDetails: {}, discussionWaves: {}, refusedRuns: new Set(), withheldTurns: new Set(), clones: cloneNumbers(byId), agents: claude, viewerUserId: 'me', t })
    return <MemoryRouter><TranscriptRows rows={rows} frame={frame} picked={new Set()} /></MemoryRouter>
  }
  /** The name each batch and each diff of the summary stands under, by Run. */
  const labels = (ids: string[]) => Object.fromEntries(ids.map(id => [id, [
    screen.getByTestId(`workspace-change-batch-${id}`), screen.getByTestId(`changes-${id}`),
  ].map(row => row.textContent!.match(/^Claude( · clone \d)?/)?.[0])]))
  const ask = said('ask', { metadata_json: { run_ids: ['turn'], delegated_run_ids: ['second', 'third'] } })
  const answered = said('answer', { role: 'assistant', user_id: null, sender_agent_id: 'claude', run_id: 'turn', metadata_json: { status: 'succeeded' } })
  beforeEach(() => {
    vi.mocked(runsApi.artifacts).mockImplementation(async id => ({ items: [{ id: `diff-${id}`, artifact_type: 'remote_diff' }], total: 1, limit: 50, offset: 0 }) as never)
    vi.mocked(artifactsApi.get).mockImplementation(async id => ({ id, content: `+ ${id}`, has_inline_content: true, metadata_json: {} }) as never)
  })

  it('tells an Agent from each of its clones, and renames them when one started earlier, on another page, is read late', async () => {
    const turn = worked('turn', 0), second = clone('second', 2), third = clone('third', 3)
    const view = render(tree([turn, second, third], [ask, answered]))
    await screen.findByTestId('changes-third')
    expect(labels(['turn', 'second', 'third'])).toEqual({
      turn: ['Claude', 'Claude'], second: ['Claude · clone 1', 'Claude · clone 1'], third: ['Claude · clone 2', 'Claude · clone 2'] })
    view.rerender(tree([turn, second, third, clone('first', 1)], [ask, answered]))
    expect(labels(['turn', 'second', 'third'])).toEqual({ turn: ['Claude', 'Claude'],
      second: ['Claude · clone 2', 'Claude · clone 2'], third: ['Claude · clone 3', 'Claude · clone 3'] })
  })

  it('does not repeat the name of one Agent over several Runs of its own', async () => {
    render(tree([worked('turn', 0), worked('again', 1)], [said('ask', { metadata_json: { run_ids: ['turn', 'again'] } }), answered]))
    await screen.findByTestId('changes-again')
    expect(labels(['turn', 'again'])).toEqual({ turn: [undefined, undefined], again: [undefined, undefined] })
  })

  it('names the clone each control of a reply that covers several Runs belongs to', () => {
    const failed = (run: Run) => ({ ...run, status: 'failed', workspace_changes: [], host_task_thread_id: null }) as Run
    render(tree([failed(worked('turn', 0)), failed(clone('second', 2)), failed(clone('third', 3))], [ask,
      { ...answered, metadata_json: { status: 'failed', delegated_run_ids: ['second', 'third'] } }]))
    const reply = document.querySelector('[data-message-id="answer"]')!
    expect([...reply.querySelectorAll('div')].filter(node => !node.children.length && node.textContent!.startsWith('Claude')).map(node => node.textContent))
      .toEqual(['Claude · clone 1', 'Claude · clone 2', 'Claude'])
  })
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

describe('the pending list while something is still moving', () => {
  let visibility: { mockReturnValue: (state: DocumentVisibilityState) => unknown; mockRestore: () => void }
  const turnTo = (...states: DocumentVisibilityState[]) => act(async () => {
    for (const state of states) { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) }
  })
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const moving = (id: string) => ({ change: workspaceChange({ change_set_id: id, state: 'integrating' }), run: { id: `run-${id}`, status: 'succeeded', agent_id: null } })
  type Call = { cursor?: string; signal: AbortSignal; reply: ReturnType<typeof heldBack<PendingPage>> }
  let calls: Call[]
  const answer = (index: number, items: PendingPage['items'], next_cursor: string | null = null) => act(async () => calls[index]!.reply.resolve({ items, next_cursor }))
  /** Shows one batch being merged, and waits for the clock to ask again. */
  const untilPolled = async (props: Parameters<typeof pendingWork>[0] = {}, cursor: string | null = null) => {
    const view = render(pendingWork(props))
    await answer(0, [moving('one')], cursor)
    expect(screen.getByTestId('workspace-change-one')).toBeInTheDocument()
    await pass(3_000)
    expect(calls).toHaveLength(2)
    return view
  }
  beforeEach(() => {
    vi.useFakeTimers()
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    calls = []
    vi.mocked(agentWorkspacesApi.conversationChanges).mockImplementation((_id, page, options) => {
      const reply = heldBack<PendingPage>()
      const call: Call = { cursor: page?.cursor ?? undefined, signal: options!.signal!, reply }
      calls.push(call)
      return reply.promise
    })
  })
  afterEach(() => { cleanup(); visibility.mockRestore(); vi.useRealTimers() })

  it('ends a periodic read that hangs on return and reads at once, and the old answer has no say', async () => {
    await untilPolled()
    await turnTo('hidden')
    expect(calls[1]!.signal.aborted).toBe(false)
    await turnTo('visible')
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(calls).toHaveLength(3)
    await answer(2, [moving('two')])
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
    await answer(1, [moving('stale')])
    expect(screen.queryByTestId('workspace-change-stale')).toBeNull()
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
    // The clock goes on, once.
    await pass(3_000)
    expect(calls).toHaveLength(4)
  })

  it('has one read out for however many returns, and reads once more for changes heard meanwhile', async () => {
    const view = await untilPolled()
    for (let index = 1; index <= 4; index++) {
      await turnTo('hidden', 'visible')
      view.rerender(pendingWork({ refreshToken: `heard-${index}` }))
      await pass(0)
      expect(calls).toHaveLength(2 + index)
      expect(calls.map(call => call.signal.aborted)).toEqual([...calls.slice(1).map(() => true), false])
    }
    await answer(5, [moving('two')])
    expect(calls).toHaveLength(7)
    await answer(6, [moving('three')])
    expect(screen.getByTestId('workspace-change-three')).toBeInTheDocument()
    expect(calls).toHaveLength(7)
  })

  it('neither ends nor doubles a read made for a change, on the clock or on return, and gives it up in time', async () => {
    const view = render(pendingWork({}))
    await answer(0, [moving('one')])
    view.rerender(pendingWork({ refreshToken: '2' }))
    await pass(0)
    expect(calls).toHaveLength(2)
    await pass(6_000)
    await turnTo('hidden', 'visible')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.signal.aborted).toBe(false)
    await pass(14_000)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(screen.getByText('Could not check this conversation for unfinished workspace changes.')).toBeInTheDocument()
    // What was being merged is still asked about.
    await pass(3_000)
    expect(calls).toHaveLength(3)
    await answer(2, [moving('two')])
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
  })

  it('lets a slow periodic read land beside its retry, and not after it', async () => {
    await untilPolled()
    await pass(9_000)
    expect(calls).toHaveLength(3)
    expect(calls[1]!.signal.aborted).toBe(false)
    await answer(1, [moving('slow')])
    expect(screen.getByTestId('workspace-change-slow')).toBeInTheDocument()
    await answer(2, [moving('retried')])
    expect(screen.getByTestId('workspace-change-retried')).toBeInTheDocument()

    await pass(3_000); await pass(9_000)
    expect(calls).toHaveLength(5)
    await answer(4, [moving('latest')])
    expect(calls[3]!.signal.aborted).toBe(true)
    await answer(3, [moving('late')])
    expect(screen.getByTestId('workspace-change-latest')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-change-late')).toBeNull()
  })

  it('can be continued again when what moved is shown elsewhere and the read about it ends', async () => {
    const both: PendingPage['items'] = [moving('one'), pendingEntry('other') as never]
    const view = render(pendingWork({}))
    await answer(0, both, 'p2')
    await pass(3_000)
    expect(screen.getByRole('button', { name: 'Load more' })).toBeDisabled()
    view.rerender(pendingWork({ presented: ['one'] }))
    await pass(0)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled()
  })

  it('does not read on the clock over a continuation, which is given up in time and reported', async () => {
    render(pendingWork({}))
    await answer(0, [moving('one')], 'p2')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })) })
    expect(calls[1]!.cursor).toBe('p2')
    await pass(19_000)
    await turnTo('hidden', 'visible')
    expect(calls).toHaveLength(2)
    await pass(1_000)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check')
    await pass(3_000)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.cursor).toBeUndefined()
  })

  it.each([['another person', { actionUserId: 'other' }], ['another conversation', { conversationId: 'd' }]])('ends with its subject: %s has a read of its own and none of the old one', async (_name, next) => {
    const view = await untilPolled({ actionUserId: 'reader' })
    view.rerender(pendingWork({ actionUserId: 'reader', ...next }))
    expect(screen.queryByTestId('workspace-change-one')).toBeNull()
    await pass(0)
    expect(calls[1]!.signal.aborted).toBe(true)
    expect(calls).toHaveLength(3)
    await answer(1, [moving('old')])
    expect(screen.queryByTestId('workspace-change-old')).toBeNull()
    await turnTo('hidden', 'visible')
    expect(calls).toHaveLength(3)
    view.unmount()
    expect(calls.every(call => call.signal.aborted)).toBe(true)
    await pass(30_000)
    expect(calls).toHaveLength(3)
  })

  it('withdraws what it shows on a refusal, and asks no more on the clock', async () => {
    await untilPolled()
    await act(async () => calls[1]!.reply.reject(new ApiRequestError('Not found', 404)))
    expect(screen.queryByTestId('conversation-pending-work')).toBeNull()
    await pass(30_000)
    await turnTo('hidden', 'visible')
    expect(calls).toHaveLength(2)
  })

  const failed = () => screen.queryByText('Could not check this conversation for unfinished workspace changes.')
  const out = () => calls.filter(call => !call.signal.aborted)

  it.each(['first', 'last'])('ends every read out and what is owed with a refusal, whether the one asked %s is refused, and shows again only what was asked for after it', async which => {
    const view = await untilPolled()
    await pass(9_000)
    expect(calls).toHaveLength(3)
    view.rerender(pendingWork({ refreshToken: 'changed meanwhile' }))
    const [refusal, other] = which === 'last' ? [calls[2]!, calls[1]!] : [calls[1]!, calls[2]!]
    await act(async () => {
      refusal.reply.reject(new ApiRequestError('missing', 404))
      other.reply.resolve({ items: [moving('late')], next_cursor: 'p2' })
    })
    expect(screen.queryByTestId('workspace-change-late')).toBeNull()
    expect(screen.queryByTestId('conversation-pending-work')).toBeNull()
    expect(other.signal.aborted).toBe(true)
    await pass(60_000)
    await turnTo('hidden', 'visible')
    expect(calls).toHaveLength(3)
    expect(failed()).toBeNull()

    view.rerender(pendingWork({ refreshToken: 'changed since' }))
    await pass(0)
    expect(calls).toHaveLength(4)
    await answer(3, [moving('again')])
    expect(screen.getByTestId('workspace-change-again')).toBeInTheDocument()
  })

  it('withdraws the list with a continuation that is refused', async () => {
    render(pendingWork({}))
    await answer(0, [moving('one')], 'p2')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })) })
    await act(async () => calls[1]!.reply.reject(new ApiRequestError('forbidden', 403)))
    expect(screen.queryByTestId('conversation-pending-work')).toBeNull()
    await pass(60_000)
    expect(calls).toHaveLength(2)
  })

  it('keeps what a later read showed when one asked for before it is refused after it', async () => {
    await untilPolled()
    await pass(9_000)
    await answer(2, [moving('two')])
    await act(async () => calls[1]!.reply.reject(new ApiRequestError('missing', 404)))
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
    await pass(3_000)
    expect(calls).toHaveLength(4)
  })

  it('says so when nothing answers any more, has two reads out at most, and can be asked again', async () => {
    await untilPolled({}, 'more')
    await pass(17_000)
    expect(failed()).toBeNull()
    await pass(1_000)
    expect(failed()).toBeInTheDocument()
    for (let second = 0; second < 42; second++) { await pass(1_000); expect(failed()).toBeInTheDocument(); expect(out().length).toBeLessThanOrEqual(2) }
    expect(calls).toHaveLength(8)
    // The person's own read takes the place of those that hang, and has its own time.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(calls).toHaveLength(9)
    expect(out()).toEqual([calls[8]])
    await answer(8, [moving('two')])
    expect(failed()).toBeNull()
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
    await pass(3_000)
    expect(calls).toHaveLength(10)
  })

  it('takes the first answer after a time without any as the recovery', async () => {
    await untilPolled()
    await pass(18_000)
    expect(failed()).toBeInTheDocument()
    await answer(calls.length - 1, [moving('two')])
    expect(failed()).toBeNull()
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
  })

  it('reports reads that each fail slowly, though there is always another out', async () => {
    await untilPolled()
    await pass(10_000)
    expect(calls).toHaveLength(3)
    await act(async () => calls[1]!.reply.reject(new ApiRequestError('down', 503)))
    expect(failed()).toBeInTheDocument()
  })

  it('takes neither a return nor the time behind a hidden tab for a read that failed', async () => {
    await untilPolled()
    await pass(10_000)
    await turnTo('hidden')
    await pass(60_000)
    expect(failed()).toBeNull()
    expect(out()).toEqual([])
    await turnTo('visible')
    expect(failed()).toBeNull()
    expect(out()).toHaveLength(1)
    // In front again it has the whole of its time.
    await pass(17_000)
    expect(failed()).toBeNull()
    await pass(1_000)
    expect(failed()).toBeInTheDocument()
  })

  it('begins no read for a subject that is over', async () => {
    let refreshed!: () => void
    const Reader = ({ id }: { id: string }) => { const work = useConversationPendingWork(id, '1', none, none); refreshed = work.refresh; return <ConversationPendingWork work={work} agentName={() => undefined} /> }
    const none = new Set<string>()
    const view = render(<MemoryRouter><Reader id="c" /></MemoryRouter>)
    await answer(0, [moving('one')])
    const earlier = refreshed
    view.rerender(<MemoryRouter><Reader id="d" /></MemoryRouter>)
    await answer(1, [moving('two')])
    await act(async () => earlier())
    expect(calls).toHaveLength(2)
    expect(screen.getByTestId('workspace-change-two')).toBeInTheDocument()
  })

  it('confirms what is busy by a read asked for after it changed, not by one of the clock already out', async () => {
    const none = new Set<string>(), idle = new Set<string>(), used = new Set(['one'])
    const confirmed = vi.fn()
    const Reader = ({ busy }: { busy: ReadonlySet<string> }) => { const work = useConversationPendingWork('c', '1', none, busy); confirmed(work.confirmed === busy); return null }
    const view = render(<MemoryRouter><Reader busy={idle} /></MemoryRouter>)
    await answer(0, [moving('one')])
    expect(confirmed).toHaveBeenLastCalledWith(true)
    await pass(3_000)
    view.rerender(<MemoryRouter><Reader busy={used} /></MemoryRouter>)
    await answer(1, [moving('one')])
    expect(confirmed).toHaveBeenLastCalledWith(false)
    expect(calls).toHaveLength(3)
    await answer(2, [moving('one')])
    expect(confirmed).toHaveBeenLastCalledWith(true)
  })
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

describe('the recorded diff of a Host Run', () => {
  const host = fixture({ id: 'host', status: 'succeeded', host_task_thread_id: 'thread' })
  const listed = { items: [{ id: 'diff', artifact_type: 'remote_diff' }], total: 1, limit: 50, offset: 0 } as never
  const none = { items: [], total: 0, limit: 50, offset: 0 } as never
  const recorded = (content = '+ a line') => ({ id: 'diff', content, has_inline_content: false, metadata_json: {} }) as never
  const lists = () => vi.mocked(runsApi.artifacts).mock.calls, details = () => vi.mocked(artifactsApi.get).mock.calls
  let page: ShownRuns
  function Page() { page = useShownRuns(useConversationScope()); return null }
  const tree = (role = 'owner') => <MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole={role}><Page /><TurnWorkspaceSummary runs={[host]} projectId="project" /></ConversationScope></MemoryRouter>
  const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  const state = () => screen.queryByText('+ a line') ? 'ready' : screen.queryByRole('button', { name: 'Check again' }) ? 'unavailable' : 'nothing'
  beforeEach(() => { vi.useFakeTimers(); vi.mocked(runsApi.artifacts).mockReset().mockResolvedValue(listed); vi.mocked(artifactsApi.get).mockReset().mockResolvedValue(recorded()); vi.mocked(runsApi.get).mockReset().mockResolvedValue(host) })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('is read a few times more while it is not there yet or only failed, then is unavailable, and can be checked again', async () => {
    vi.mocked(runsApi.artifacts).mockResolvedValueOnce(none).mockRejectedValueOnce(new ApiRequestError('busy', 503))
    vi.mocked(artifactsApi.get).mockRejectedValueOnce(new ApiRequestError('busy', 503))
    render(tree())
    await pass(700 * 3)
    expect(lists()).toHaveLength(4)
    expect(details()).toHaveLength(2)
    expect(state()).toBe('ready')
    cleanup()
    vi.mocked(runsApi.artifacts).mockClear().mockResolvedValue(none)
    render(tree())
    await pass(60_000)
    expect(lists()).toHaveLength(5)
    expect(state()).toBe('unavailable')
    vi.mocked(runsApi.artifacts).mockResolvedValue(listed)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await pass()
    expect(state()).toBe('ready')
  })

  it('says nothing of a Run that left no changes', async () => {
    vi.mocked(artifactsApi.get).mockResolvedValue(recorded(''))
    render(tree())
    await pass(60_000)
    expect([lists().length, details().length, state()]).toEqual([1, 1, 'nothing'])
  })

  it('ends the access to the Run where its list is refused, and is not asked for again', async () => {
    vi.mocked(runsApi.artifacts).mockRejectedValue(new ApiRequestError('Run not found in this space', 404))
    render(tree())
    await pass(60_000)
    expect(page.refused('host')).toBe(true)
    expect([lists().length, details().length, state()]).toEqual([1, 0, 'nothing'])
  })

  it.each(['still readable', 'not known', 'refused too'])('is only unavailable where the file alone is refused, with the Run %s', async run => {
    vi.mocked(artifactsApi.get).mockRejectedValue(new ApiRequestError('Artifact not found', 404))
    if (run === 'not known') vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('busy', 503))
    if (run === 'refused too') vi.mocked(runsApi.get).mockRejectedValue(new ApiRequestError('Not found', 404))
    render(tree())
    await pass(60_000)
    expect([lists().length, details().length, vi.mocked(runsApi.get).mock.calls.length]).toEqual([1, 1, 1])
    expect(page.refused('host')).toBe(run === 'refused too')
    expect(state()).toBe(run === 'refused too' ? 'nothing' : 'unavailable')
  })

  const ends = {
    'the Run is refused beside it': () => act(async () => page.refuse(['host'])),
    'it is closed': async () => { cleanup() },
    'the role changes': async (view: ReturnType<typeof render>) => { await act(async () => view.rerender(tree('member'))) },
  }
  it.each(Object.entries(ends).flatMap(([name, end]) => (['list', 'file', 'wait'] as const).map(stage => [stage, name, end] as const)))('ends in its %s at once when %s', async (stage, name, end) => {
    const list = heldBack<never>(), file = heldBack<never>()
    if (stage === 'list') vi.mocked(runsApi.artifacts).mockReturnValueOnce(list.promise)
    if (stage === 'file') vi.mocked(artifactsApi.get).mockReturnValueOnce(file.promise)
    if (stage === 'wait') vi.mocked(runsApi.artifacts).mockResolvedValueOnce(none)
    const view = render(tree())
    await pass(stage === 'wait' ? 300 : 0)
    const signal = (stage === 'file' ? details()[0]![2] : lists()[0]![2]) as { signal?: AbortSignal }
    // What a new role is given is its own; the old one's must not be among it.
    if (name === 'the role changes') vi.mocked(runsApi.artifacts).mockResolvedValue(none)
    await end(view)
    if (stage !== 'wait') expect(signal.signal!.aborted).toBe(true)
    const [askedLists, askedFiles] = [lists().length, details().length]
    await act(async () => { list.resolve(listed); file.resolve(recorded()) })
    await pass(60_000)
    expect(details()).toHaveLength(askedFiles)
    expect(state()).toBe(name === 'the role changes' ? 'unavailable' : 'nothing')
    expect(lists().length - askedLists).toBe(name === 'the role changes' ? 4 : 0) // The first of its five was asked at once.
  })

  it('does not go on to the file when the Run is refused by the first to hear of its list', async () => {
    const list = heldBack<never>()
    vi.mocked(runsApi.artifacts).mockReturnValueOnce(list.promise)
    render(tree())
    await pass()
    list.promise.then(() => page.refuse(['host']))
    await act(async () => list.resolve(listed))
    await pass(60_000)
    expect([lists().length, state()]).toEqual([1, 'nothing'])
  })
})
