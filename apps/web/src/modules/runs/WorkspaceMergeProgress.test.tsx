import { act, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceMergeCheck, WorkspaceMergeProgress } from '@rainver/protocol'

vi.mock('../../api/client', async () => ({ ApiRequestError: (await import('../../test/apiClientMock')).ApiRequestError, runsApi: { get: vi.fn() }, callOperation: vi.fn() }))

import { runsApi } from '../../api/client'
import { run as fixture } from '../agent_work/fixtures.test-support'
import { WorkspaceChangeList } from './WorkspaceChangeList'
import { useRunWorkspaceChanges } from './useRunWorkspaceChanges'
import { WorkspaceConflictHint, WorkspaceMergeElapsed } from './WorkspaceMergeProgress'
import { workspaceChange } from './workspaceFixtures.test-support'

// Deliberately far from the machine's clock: only the server's times may count.
const at = (seconds: number) => new Date(Date.parse('2031-03-01T10:00:00.000Z') + seconds * 1000).toISOString()
const progress = (overrides: Partial<WorkspaceMergeProgress> = {}): WorkspaceMergeProgress => ({
  as_of: at(75), clicked_at: at(0), ended_at: null,
  steps: [{ step: 'queued', started_at: at(0), ended_at: at(1) }, { step: 'prepare', started_at: at(1), ended_at: at(5) }, { step: 'verify', started_at: at(5), ended_at: null }],
  checks: { kinds: ['test', 'typecheck', 'command'], passed: 1, reused: null, running_since: at(45) },
  waiting: null, recovery: null, agent_reason: null, ...overrides,
})
const merging = (p: Partial<WorkspaceMergeProgress> = {}, change = {}) => workspaceChange({ state: 'integrating', integration_status: 'verifying', native_integration: true, merge_progress: progress(p), ...change })
const check = (overrides: Partial<WorkspaceMergeCheck> = {}): WorkspaceMergeCheck => ({ state: 'clean', source_commit: 'b'.repeat(40), target_ref: 'refs/heads/dev', target_commit: 'c'.repeat(40), checked_at: at(0), conflicted_files: [], more_files: false, stopped_commit: null, reason: null, ...overrides })
const list = (change: ReturnType<typeof workspaceChange>) => <MemoryRouter><WorkspaceChangeList entries={[{ change, runId: 'run', runSucceeded: true }]} onChanged={() => undefined} /></MemoryRouter>

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks() })
afterEach(() => vi.useRealTimers())

it('shows the running step, the check it is at and times that go on from the server clock', () => {
  render(list(merging()))
  const steps = screen.getByTestId('merge-steps')
  expect(steps).toHaveTextContent('Merging for 1m 15s')
  expect(steps).toHaveTextContent('1 of 3 passed · check 2 (type check) running for 30s')
  expect(within(steps).getAllByRole('listitem').map(item => item.getAttribute('aria-current'))).toEqual([null, 'step', null])
  act(() => { vi.advanceTimersByTime(5000) })
  expect(steps).toHaveTextContent('Merging for 1m 20s')
  expect(steps).toHaveTextContent('running for 35s')
})

it('stops the times and says so when no newer read arrives, and goes on with the next one', () => {
  const view = render(<><WorkspaceMergeElapsed change={merging()} />{list(merging())}</>)
  act(() => { vi.advanceTimersByTime(100_000) })
  expect(screen.getByTestId('merge-steps')).toHaveTextContent('No newer progress since')
  expect(screen.getByTestId('merge-steps')).toHaveTextContent('Merging for 2m 45s')
  expect(screen.getByTestId('merge-elapsed')).toHaveTextContent('progress not updated')
  const newer = merging({ as_of: at(200) })
  view.rerender(<><WorkspaceMergeElapsed change={newer} />{list(newer)}</>)
  expect(screen.getByTestId('merge-steps')).not.toHaveTextContent('No newer progress')
  expect(screen.getByTestId('merge-elapsed')).toHaveTextContent('1/3 checks · 3m 20s')
})

it('names the wait, the reason for a new round and an Agent that has the merge', () => {
  const view = render(list(merging({ waiting: { reason: 'check_result', since: at(60) }, recovery: { reason: 'interrupted', times: 2, at: at(5) } })))
  expect(screen.getByTestId('merge-steps')).toHaveTextContent('Asking the Host for its result')
  expect(screen.getByTestId('merge-steps')).toHaveTextContent('interrupted 2 times')
  view.rerender(list(merging({ steps: [{ step: 'agent', started_at: at(5), ended_at: null }], checks: null, agent_reason: 'conflict' })))
  // What follows an Agent's work is not promised.
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual([expect.stringContaining('is resolving conflicts')])
})

it('says where and why it stopped, and only the total once it is merged', () => {
  const checks = [{ verifier_type: 'file_exists', status: 'passed' }, { verifier_type: 'test', status: 'passed' }, { verifier_type: 'typecheck', status: 'failed', summary: 'typecheck command failed (exit 2). error TS1005' }, { verifier_type: 'command', status: 'skipped' }]
  const view = render(list(merging({ ended_at: at(90) }, { state: 'blocked', integration_status: 'verification_failed', integration_detail: { error: 'integration_verification_failed', checks } })))
  const steps = screen.getByTestId('merge-steps')
  expect(steps).toHaveTextContent('Stopped after 1m 30s')
  expect(steps).toHaveTextContent('Stopped at: Verify the result')
  expect(steps).toHaveTextContent('Check 2 (type check) did not pass')
  expect(steps).toHaveTextContent('error TS1005')
  expect(steps).not.toHaveTextContent('Publish to dev')
  act(() => { vi.advanceTimersByTime(10_000) })
  expect(steps).toHaveTextContent('Stopped after 1m 30s')
  view.rerender(list(merging({ ended_at: at(90), checks: { kinds: ['test', 'typecheck'], passed: 2, reused: 1, running_since: null } }, { state: 'integrated', landing: 'target' })))
  expect(screen.getByTestId('merge-steps')).toHaveTextContent('Merge took 1m 30s · 2 checks passed (1 from an earlier run on the same content)')
})

it('presents the early conflict check as a dated look at saved commits, never as a verification', () => {
  const open = (overrides: Partial<WorkspaceMergeCheck>) => workspaceChange({ merge_check: check(overrides) })
  const view = render(<><WorkspaceConflictHint change={open({ state: 'conflict' })} />{list(open({ state: 'conflict', conflicted_files: ['src/a.ts'], more_files: true }))}</>)
  const shown = () => screen.getByTestId('merge-check')
  expect(screen.getByText(/conflicts with dev expected/)).toBeInTheDocument()
  expect(shown()).toHaveTextContent('conflicts with dev as it was then · last checked')
  expect(shown()).toHaveTextContent('src/a.ts'); expect(shown()).toHaveTextContent('and more files')
  expect(shown()).toHaveTextContent('is not a verification'); expect(shown()).toHaveTextContent('outside Rainver')
  view.rerender(<><WorkspaceConflictHint change={open({})} />{list(open({}))}</>)
  expect(screen.queryByText(/conflicts with dev expected/)).toBeNull()
  expect(shown()).toHaveTextContent('no conflict with dev as it was then')
  expect(document.body).not.toHaveTextContent(/verified|verification passed/i)
  view.rerender(list(open({ state: 'outdated' })))
  expect(shown()).toHaveTextContent('out of date')
  // Once clicked, the merge's own steps speak.
  view.rerender(list({ ...merging(), merge_check: check() }))
  expect(screen.queryByTestId('merge-check')).toBeNull()
})

it('keeps reading a merge that outlasts the ordinary limit, more slowly, until it ends', async () => {
  const change = (ended: string | null) => merging({ ended_at: ended }, ended ? { state: 'integrated', cleanup_state: 'cleaned' } : {})
  const run = fixture({ contract_snapshot_json: { execution_workspace_version: 1 }, workspace_changes: [change(null)] })
  vi.mocked(runsApi.get).mockImplementation(async () => ({ ...run, workspace_changes: [change(null)] }))
  const scope = {}, runs = [run]
  function Reader() { useRunWorkspaceChanges(runs, scope); return null }
  render(<Reader />)
  await act(async () => { await vi.advanceTimersByTimeAsync(3000 * 121) })
  const ordinary = vi.mocked(runsApi.get).mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  const slow = vi.mocked(runsApi.get).mock.calls.length - ordinary
  expect(slow).toBeGreaterThanOrEqual(3); expect(slow).toBeLessThanOrEqual(5)
  vi.mocked(runsApi.get).mockImplementation(async () => ({ ...run, workspace_changes: [change(at(90))] }))
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
  const ended = vi.mocked(runsApi.get).mock.calls.length
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(vi.mocked(runsApi.get).mock.calls.length).toBe(ended)
})
