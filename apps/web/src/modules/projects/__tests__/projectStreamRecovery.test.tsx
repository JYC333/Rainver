import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PROJECT_WATCH_LIMIT } from '@rainver/protocol'
import { projectsApi } from '../../../api/client'
import { STREAM_OPEN_MS, STREAM_SILENCE_MS, UNHEARD_READ_MS, watchProject } from '../../../lib/projectUpdates'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import { FEED_START_MS } from '../../../lib/tabFeed'
import { fakeProjectStream } from '../../../test/projectStream'
import type { ProjectBoard, ProjectOverview } from '../../../types/api'
import ProjectBoardPage from '../board/ProjectBoardPage'
import ProjectPulse from '../ProjectPulse'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', userId: 'user-1', spaces: [{ id: 'space-1', name: 'Team', type: 'team', role: 'owner' }] }),
}))
vi.mock('../../../api/client', async () => ({
  ...await import('../../../test/apiClientMock'),
  projectsApi: { streamUpdates: vi.fn(), getBoard: vi.fn(), getTasksAhead: vi.fn(), getMovingCards: vi.fn(), updates: vi.fn(), conversations: vi.fn() },
  tasksApi: {}, inquiryApi: {}, agentsApi: { list: vi.fn().mockResolvedValue([]) },
}))

/** What the server has committed. Every read has it, whatever any stream has said. */
let committed: string
const card = () => ({
  id: 'task-1', title: committed, status: 'in_progress', column_key: 'in_progress', priority: 'normal', risk_level: 'low', due_at: null,
  updated_at: '2026-08-27T00:00:00.000Z', responsible: { kind: 'agent', id: 'agent-1', display_name: 'Agent' }, active_run_count: 1,
  latest_run_status: 'running', evaluation_recommendation: null, blocked_reason: null, completion: { ok: true, missing: [] },
})
const board = () => ({
  columns_revision: 'fixture', project: { id: 'project-1', name: 'Project' },
  columns: [{ key: 'in_progress', board_id: null, status_key: 'in_progress', label: 'In Progress', wip_limit: null, count: 1 }],
  cards: [card()], viewer_user_id: 'user-1', viewer_can_write: true, filters: { all: 1, mine: 0, agent_held: 1, needs_me: 0 },
}) as unknown as ProjectBoard
const overview = { definition_status: { status: 'initialized' }, attention: [] } as unknown as ProjectOverview

let stream: ReturnType<typeof fakeProjectStream>
const others: Array<() => void> = []
const watchAnother = (project: string) => {
  const heard = vi.fn(), stop = watchProject('space-1', project, { live: () => {}, changed: () => heard('changed'), lost: () => heard('lost'), unheard: () => heard('unheard'), denied: () => {} })
  others.push(stop)
  return { heard, stop }
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
/** Time goes by while the server says every half minute that it is there. */
const quiet = async (ms: number) => { for (let left = ms; left > 0; left -= 30_000) { await pass(Math.min(left, 30_000)); stream.connections.at(-1)!.beat() } }
const open = () => stream.connections.filter(connection => !connection.signal?.aborted)
/** How often the Board and the Pulse have read. */
const reads = () => [vi.mocked(projectsApi.getBoard).mock.calls.length, vi.mocked(projectsApi.getMovingCards).mock.calls.length]
/** The Task as the Board and the Pulse show it. */
const shown = (title: string) => ['board', 'pulse'].map(area => screen.getByTestId(area).textContent!.includes(title))

async function show() {
  render(<MemoryRouter initialEntries={['/spaces/space-1/projects/project-1']}><Routes><Route path="/spaces/:spaceId/projects/:projectId" element={<>
    <div data-testid="board"><ProjectBoardPage /></div>
    <div data-testid="pulse"><ProjectPulse projectId="project-1" overview={overview} /></div>
  </>} /></Routes></MemoryRouter>)
  await pass(FEED_START_MS * 2)
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  committed = 'Draft the protocol'
  stream = fakeProjectStream(vi.mocked(projectsApi.streamUpdates).mockReset())
  vi.mocked(projectsApi.getBoard).mockReset().mockImplementation(async () => board())
  vi.mocked(projectsApi.getTasksAhead).mockReset().mockImplementation(async () => ({ cards: [card()] }) as never)
  vi.mocked(projectsApi.getMovingCards).mockReset().mockImplementation(async () => ({ cards: [card()] }) as never)
  vi.mocked(projectsApi.updates).mockReset().mockResolvedValue({ items: [], next_cursor: null, viewer_can_write: true } as never)
  vi.mocked(projectsApi.conversations).mockReset().mockResolvedValue({ items: [] } as never)
})
afterEach(() => { cleanup(); for (const stop of others.splice(0)) stop(); clearSessionResidue(); vi.useRealTimers() })

it('shows the final Board and Pulse although the stream never answers', async () => {
  await show(); await pass(300)
  expect(shown('Draft the protocol')).toEqual([true, true])
  committed = 'Protocol approved'
  await pass(1.3 * UNHEARD_READ_MS)
  expect(shown('Protocol approved')).toEqual([true, true])
  // The attempt that got no answer was given up, and there is never more than one.
  expect(stream.connections[0]!.signal?.aborted).toBe(true); expect(stream.connections.length).toBeGreaterThan(1)
  expect(open().length).toBeLessThanOrEqual(1)
  // Once a minute, not once per attempt.
  const before = reads()
  await pass(10 * UNHEARD_READ_MS)
  for (const [i, count] of reads().entries()) { expect(count - before[i]!).toBeGreaterThanOrEqual(7); expect(count - before[i]!).toBeLessThanOrEqual(14) }
  // An answer at last: heard from now on, and quiet again.
  while (!open().length) await pass(1000)
  stream.say('ready'); await pass(200)
  const live = reads(); await quiet(5 * UNHEARD_READ_MS); expect(reads()).toEqual(live)
})

it('shows the final Board and Pulse although the stream went silent after its handshake', async () => {
  await show(); stream.say('ready'); await pass(300)
  const quietly = reads(); await quiet(4 * UNHEARD_READ_MS)
  expect(reads()).toEqual(quietly)
  // Committed after the connection died without closing: nothing says so.
  committed = 'Protocol approved'
  await pass(STREAM_SILENCE_MS - 1000); expect(shown('Protocol approved')).toEqual([false, false])
  await pass(3000)
  expect(stream.connections[0]!.signal?.aborted).toBe(true); expect(open()).toHaveLength(1)
  stream.say('ready'); await pass(200)
  expect(shown('Protocol approved')).toEqual([true, true])
})

it('shows the final Board and Pulse when a replaced stream still owed the change', async () => {
  await show(); stream.say('ready'); await pass(300)
  const before = reads(), old = stream.connections.at(-1)!
  // The old stream heard of the change and is still checking who may know. A page of another Project opens meanwhile.
  committed = 'Protocol approved'
  watchAnother('project-2')
  const next = stream.connections.at(-1)!
  expect(next.watch).toEqual(['space-1:project-1', 'space-1:project-2'])
  await pass(STREAM_OPEN_MS / 2); expect(old.signal?.aborted).toBe(false)
  stream.say('ready', { key: 'space-1:project-2' }); await pass(200)
  expect(reads()).toEqual(before)
  stream.say('ready', { key: 'space-1:project-1' }); await pass(200)
  expect(shown('Protocol approved')).toEqual([true, true]); expect(reads()).toEqual(before.map(count => count + 1))
  // The late word of the old stream finds it closed and brings no further read.
  expect(old.signal?.aborted).toBe(true); stream.say('changed', { key: 'space-1:project-1', on: old }); await pass(200)
  expect(reads()).toEqual(before.map(count => count + 1))
})

it('reads a Project beyond the limit of one stream now and then, and hears it once there is room', async () => {
  const watched = Array.from({ length: PROJECT_WATCH_LIMIT }, (_, i) => watchAnother(`other-${i}`))
  await pass(FEED_START_MS * 2); stream.say('ready'); await pass(10)
  await show(); await pass(300)
  const healthy = open()
  expect(healthy).toHaveLength(1); expect(healthy[0]!.watch).not.toContain('space-1:project-1')
  expect(shown('Draft the protocol')).toEqual([true, true])
  for (const { heard } of watched) heard.mockClear()

  committed = 'Protocol approved'
  await quiet(1.3 * UNHEARD_READ_MS)
  expect(shown('Protocol approved')).toEqual([true, true])
  // The stream of the others goes on untouched, and none of them is read for it.
  expect(open()).toEqual(healthy)
  for (const { heard } of watched) expect(heard).not.toHaveBeenCalled()

  watched[0]!.stop(); await pass(10)
  expect(stream.connections.at(-1)!.watch).toContain('space-1:project-1')
  stream.say('ready'); await pass(200)
  committed = 'Protocol published'
  stream.say('changed', { key: 'space-1:project-1' }); await pass(200)
  expect(shown('Protocol published')).toEqual([true, true])
  const live = reads(); await quiet(3 * UNHEARD_READ_MS); expect(reads()).toEqual(live)
})

it('reads nothing while the tab is hidden, and once when it is back', async () => {
  await show(); await pass(300)
  const visibility = (value: string) => act(async () => { Object.defineProperty(document, 'visibilityState', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')) })
  await visibility('hidden'); await pass(300)
  const before = reads()
  committed = 'Protocol approved'
  await pass(10 * UNHEARD_READ_MS)
  expect(reads()).toEqual(before); expect(open()).toHaveLength(0)
  await visibility('visible'); await pass(1200)
  expect(shown('Protocol approved')).toEqual([true, true]); expect(reads()).toEqual(before.map(count => count + 1))
})
