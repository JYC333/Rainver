import { deferred } from './deferred.test-support'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import type { ProjectMonitoringState } from '@rainver/protocol'
import { projectMonitoringApi } from '../../../api/client'
import MonitoringPanel from '../sourcesArea/MonitoringPanel'
import { MonitoringReadingView } from '../sourcesArea/MonitoringReadingView'
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
vi.mock('../../../api/client',()=>({projectMonitoringApi:{state: vi.fn(), feedback: vi.fn()}}))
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
  expect(projectMonitoringApi.state).toHaveBeenNthCalledWith(3, 'project-a', 10)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
