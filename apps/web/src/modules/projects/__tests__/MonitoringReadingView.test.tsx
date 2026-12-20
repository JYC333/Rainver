import { deferred } from './deferred.test-support'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import type { ProjectMonitoringState } from '@rainver/protocol'
import { projectMonitoringApi } from '../../../api/client'
import MonitoringPanel from '../sourcesArea/MonitoringPanel'
import { MonitoringReadingView } from '../sourcesArea/MonitoringReadingView'
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
vi.mock('../../../api/client',()=>({projectMonitoringApi:{state: vi.fn(), feedback: vi.fn(), details: vi.fn(), paused: vi.fn()}}))
it('opens either candidate Reader link with project origin and a source-management return destination',()=>{
  const state={active:{config:{objective:'Following direction'}},draft:null,can_write:false,latest_run:null,candidates:[{id:'candidate-a',title:'A relevant candidate',summary:'Summary',reason:'Relevance reason',relevance:'relevant',recommended:false,read_status:'unread'}]} as unknown as ProjectMonitoringState
  render(<MemoryRouter initialEntries={['/projects/project-a/sources?tab=candidates']}><Routes><Route path="/projects/:projectId/sources" element={<MonitoringReadingView state={state} busy={false} action={async()=>{}} more={async()=>{}} />} /></Routes></MemoryRouter>)
  for(const name of ['A relevant candidate','Open Reader']) {
    const href=screen.getByRole('link',{name}).getAttribute('href')!
    const url=new URL(href,'https://app.test')
    expect(url.searchParams.get('from')).toBe('project')
    expect(url.searchParams.get('returnTo')).toBe('/projects/project-a/sources?tab=candidates')
  }
  expect(screen.getByText('Not selected')).toBeInTheDocument()
})

const candidate = { id: 'candidate-a', title: 'Current candidate', feedback: null, read_status: 'unread' }
const firstPage = {
  active: { config: { objective: 'Following direction' } }, draft: null,
  can_write: false, latest_run: null, candidates: [candidate], candidates_next_offset: 10,
} as unknown as ProjectMonitoringState
const lastPage = {
  ...firstPage,
  candidates: [{ ...firstPage.candidates[0]!, id: 'candidate-b', title: 'Next candidate' }],
  candidates_next_offset: null,
}

function renderPanel() {
  render(
    <MemoryRouter initialEntries={['/projects/project-a/sources?tab=candidates']}>
      <Routes>
        <Route path="/projects/:projectId/sources" element={<MonitoringPanel projectId="project-a" />} />
      </Routes>
    </MemoryRouter>,
  )
}

it('discards a late candidate page after feedback refreshes the first page', async () => {
  const late = deferred<ProjectMonitoringState>()
  vi.mocked(projectMonitoringApi.state).mockReset()
    .mockResolvedValueOnce(firstPage)
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue({ ...firstPage, candidates: [{ ...firstPage.candidates[0]!, feedback: 'relevant' }] })
  vi.mocked(projectMonitoringApi.feedback).mockResolvedValue(undefined as never)

  renderPanel()
  const more = await screen.findByRole('button', { name: 'More candidates' })
  fireEvent.click(more)
  const relevant = screen.getByRole('button', { name: 'Relevant' })
  fireEvent.click(relevant)
  await waitFor(() => expect(relevant).toHaveClass('bg-secondary'))

  await act(async () => late.resolve(lastPage))
  expect(relevant).toHaveClass('bg-secondary')
  expect(screen.queryByText('Next candidate')).not.toBeInTheDocument()
})

it('requests an offset only once while that page is pending', async () => {
  const pending = deferred<ProjectMonitoringState>()
  vi.mocked(projectMonitoringApi.state).mockReset()
    .mockResolvedValueOnce(firstPage)
    .mockReturnValue(pending.promise)
  renderPanel()
  const more = await screen.findByRole('button', { name: 'More candidates' })
  fireEvent.click(more)
  fireEvent.click(more)
  expect(projectMonitoringApi.state).toHaveBeenCalledTimes(2)
  await act(async () => pending.resolve(lastPage))
  expect(screen.getAllByText('Next candidate')).toHaveLength(1)
})

it('keeps the candidate list after a page failure and retries the same offset', async () => {
  vi.mocked(projectMonitoringApi.state).mockReset()
    .mockResolvedValueOnce(firstPage)
    .mockRejectedValueOnce(new Error('Network unavailable'))
    .mockResolvedValue(lastPage)
  renderPanel()
  fireEvent.click(await screen.findByRole('button', { name: 'More candidates' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByText('Current candidate')).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Next candidate')).toBeVisible()
  expect(screen.getByText('Current candidate')).toBeVisible()
  expect(projectMonitoringApi.state).toHaveBeenNthCalledWith(3, 'project-a', 10, null)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('shows the confirmed collection rule, its next slot and a timing change awaiting the owner', () => {
  const state = {
    active: { id: 'v1', config: { objective: 'Following direction', schedule: { digest_time: '07:00' } } },
    draft: { id: 'v2', config: { objective: 'Following direction' } },
    paused: false, can_write: false, latest_run: null, candidates: [],
    schedule: {
      confirmed: true, next_run_at: '2026-12-18T09:00:00.000Z', blocked_reason: null,
      rule: { kind: 'interval', every_minutes: 120 }, digest_time: '07:00',
      proposed: { proposal_id: 'p1', rule: { kind: 'calendar', times: ['08:00', '20:00'], weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Shanghai' }, digest_time: '07:00' },
    },
  } as unknown as ProjectMonitoringState
  render(<MemoryRouter initialEntries={['/projects/project-a/sources']}><Routes><Route path="/projects/:projectId/sources" element={<MonitoringReadingView state={state} busy={false} action={async()=>{}} more={async()=>{}} />} /></Routes></MemoryRouter>)
  expect(screen.getByTestId('monitoring-rule')).toHaveTextContent(/Collection: Every 2 hour\(s\)\. Recommendations from each complete day arrive at 07:00 · Next collection/)
  expect(screen.getByTestId('monitoring-pending')).toHaveTextContent("Change awaiting the owner's approval. Collection: Weekdays at 08:00, 20:00 (Asia/Shanghai); recommendations at 07:00. The current schedule keeps running until it is accepted.")
})

it('says when a collection rule has no slot left', () => {
  const state = {
    active: { id: 'v1', config: { objective: 'Following direction', schedule: { digest_time: '07:00' } } }, draft: null,
    paused: false, can_write: false, latest_run: null, candidates: [],
    schedule: { confirmed: true, next_run_at: null, blocked_reason: null, rule: { kind: 'interval', every_minutes: 30, }, digest_time: '07:00', proposed: null },
  } as unknown as ProjectMonitoringState
  render(<MemoryRouter initialEntries={['/projects/project-a/sources']}><Routes><Route path="/projects/:projectId/sources" element={<MonitoringReadingView state={state} busy={false} action={async()=>{}} more={async()=>{}} />} /></Routes></MemoryRouter>)
  expect(screen.getByTestId('monitoring-rule')).toHaveTextContent(/no slot left/)
  expect(screen.queryByTestId('monitoring-pending')).toBeNull()
})

it('lets a Project editor retime a scheduled monitoring in place, and offers nothing to a reader or while a change awaits approval', async () => {
  const schedule = { collection_time: '22:00', stop_time: '23:45', digest_time: '07:00', recent_window_candidates: 100 }
  const scheduled = {
    active: { id: 'version-a', config: { objective: 'Following direction', schedule } }, draft: null, can_write: true, latest_run: null, candidates: [],
    schedule: { confirmed: true, rule: { kind: 'calendar', times: ['22:00'], timezone: 'UTC' }, digest_time: '07:00', next_run_at: null, proposed: null },
  } as unknown as ProjectMonitoringState
  const view = (state: ProjectMonitoringState, action = async (fn: () => Promise<unknown>) => { await fn() }) => render(
    <MemoryRouter initialEntries={['/projects/project-a/sources']}><Routes><Route path="/projects/:projectId/sources" element={<MonitoringReadingView state={state} busy={false} action={action} more={async()=>{}} />} /></Routes></MemoryRouter>)
  vi.mocked(projectMonitoringApi.details).mockResolvedValue(undefined as never)
  const first = view(scheduled)
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(projectMonitoringApi.details).toHaveBeenCalledWith('project-a', {
    expected_version_id: 'version-a', schedule: { digest_time: '07:00', recent_window_candidates: 100, collection: { kind: 'interval', every_minutes: 60 } },
  }, null))
  first.unmount()
  for (const state of [{ ...scheduled, can_write: false }, { ...scheduled, schedule: { ...scheduled.schedule!, proposed: { proposal_id: 'p', rule: null, digest_time: null } } }]) {
    const other = view(state as ProjectMonitoringState)
    expect(screen.queryByTestId('monitoring-frequency')).toBeNull()
    other.unmount()
  }
})

it('shows one of several monitorings at a time and pauses, resumes and reads only the one shown', async () => {
  const summary = (id: string, objective: string, status: 'active' | 'paused') => ({ id, objective, status, active_version_id: `${id}-v`, next_run_at: null, rule: null, latest_run_status: null, created_at: '2026-12-19T00:00:00.000Z' })
  const monitorings = [summary('m1', 'Agents', 'active'), summary('m2', 'Agents', 'paused')]
  const shown = (id: 'm1' | 'm2') => ({
    monitoring_id: id, monitorings, active: { id: `${id}-v`, config_hash: 'h', config: { objective: 'Agents' } }, draft: null,
    paused: id === 'm2', can_write: true, latest_run: null, candidates: [], candidates_next_offset: null, schedule: { confirmed: false, rule: null, digest_time: null, next_run_at: null, proposed: null },
  }) as unknown as ProjectMonitoringState
  vi.mocked(projectMonitoringApi.state).mockReset().mockImplementation(async (_project, _offset, id) => shown(id === 'm2' ? 'm2' : 'm1'))
  vi.mocked(projectMonitoringApi.paused).mockReset().mockResolvedValue(undefined as never)
  renderPanel()
  const choice = await screen.findByTestId('monitoring-choice')
  expect(choice).toHaveTextContent('2 independent monitorings in this Project')
  expect(projectMonitoringApi.state).toHaveBeenLastCalledWith('project-a', 0, null)
  // The first is on: pausing it names its own version and monitoring.
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  await waitFor(() => expect(projectMonitoringApi.paused).toHaveBeenCalledWith('project-a', 'm1-v', true, 'm1'))
  await waitFor(() => expect(projectMonitoringApi.state).toHaveBeenLastCalledWith('project-a', 0, 'm1'))
  // Choosing the second reads it by id; resuming it touches only that one.
  fireEvent.click(screen.getByRole('button', { name: 'Monitoring' }))
  fireEvent.click(await screen.findByRole('option', { name: '2. Agents (paused)' }))
  await waitFor(() => expect(projectMonitoringApi.state).toHaveBeenLastCalledWith('project-a', 0, 'm2'))
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
  await waitFor(() => expect(projectMonitoringApi.paused).toHaveBeenLastCalledWith('project-a', 'm2-v', false, 'm2'))
  expect(projectMonitoringApi.state).toHaveBeenLastCalledWith('project-a', 0, 'm2')
})

it('says a resume is waiting for the Source owner instead of reporting it resumed', () => {
  const state = { active: { id: 'v1', config: { objective: 'Following direction' } }, draft: null, can_write: true, paused: true, latest_run: null, candidates: [],
    owner_request: { request_id: 'request-a', action: 'resume' } } as unknown as ProjectMonitoringState
  render(<MemoryRouter initialEntries={['/projects/project-a/sources']}><Routes><Route path="/projects/:projectId/sources" element={<MonitoringReadingView state={state} busy={false} action={async()=>{}} more={async()=>{}} />} /></Routes></MemoryRouter>)
  expect(screen.getByTestId('monitoring-owner-request')).toHaveTextContent(/It stays paused/)
  expect(screen.getByText('Paused')).toBeInTheDocument()
})
