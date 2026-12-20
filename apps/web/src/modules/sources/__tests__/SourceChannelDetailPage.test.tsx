import userEvent from '@testing-library/user-event'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom'
import SourceChannelDetailPage from '../SourceChannelDetailPage'
import { ApiRequestError, sourcesApi } from '../../../api/client'
import { toast } from 'sonner'
import { waitForJobResult } from '../../../api/jobReads'

vi.mock('../../../api/jobReads', () => ({ waitForJobResult: vi.fn() }))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const scope = vi.hoisted(() => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One', userId: 'user-1' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => scope }))

vi.mock('../../../api/client', async importOriginal => ({
  ApiRequestError: (await importOriginal<typeof import('../../../api/client')>()).ApiRequestError,
  sourcesApi: {
    providers: vi.fn(),
    channels: vi.fn(),
    createChannel: vi.fn(),
    updateChannel: vi.fn(),
    scanChannel: vi.fn(),
    runJob: vi.fn(),
  },
}))

const providers = [{
  id: 'provider-arxiv',
  provider_key: 'arxiv',
  display_name: 'arXiv',
  provider_kind: 'named' as const,
  category: 'academic',
  status: 'active' as const,
  capabilities: { search: true },
  config_schema: null,
  setup_schema: { category_groups: [] },
}]

function monitor(id: string, name: string, query: Record<string, unknown>) {
  return {
    id,
    space_id: 'space-1',
    source_connection_id: 'connection-1',
    source_name: 'arXiv Research',
    name,
    channel_type: 'search' as const,
    endpoint_url: 'https://export.arxiv.org/api/query',
    query,
    provider_query: query,
    query_fingerprint: id,
    status: 'active' as const,
    fetch_frequency: 'daily' as const,
    schedule_rule: null,
    provider: { key: 'arxiv', display_name: 'arXiv' },
    connection_status: 'active',
    capture_policy: 'extract_text' as const,
    scan_state: { status: 'active', cursor: {}, watermark: {}, next_run_at: null, last_run_at: null as string | null },
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/sources/connection-1']}>
      <Routes>
        <Route path="/sources/:sourceId" element={<SourceChannelDetailPage />} /><Route path="/library/reading/goals/new" element={<h1>Goal setup</h1>}/>
      </Routes>
    </MemoryRouter>,
  )
}

describe('Source detail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scope.activeSpaceId = 'space-1'
    vi.mocked(sourcesApi.providers).mockResolvedValue(providers)
    vi.mocked(sourcesApi.channels).mockResolvedValue([
      monitor('monitor-1', 'Agent memory', { mode: 'search', search_query: 'all:"agent memory"' }),
      monitor('monitor-2', 'Planning methods', { mode: 'search', search_query: 'all:planning' }),
    ])
  })

  it.each(['paused', 'archived'] as const)('opens %s Goal draft details in read-only mode', async status => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([{
      ...monitor('draft-1', 'Agent search draft', {}),
      status,
      connection_status: status,
      goal_id: status === 'paused' ? 'goal-1' : null,
      fetch_frequency: 'manual',
    }])
    renderPage()
    expect(await screen.findByText('Agent search draft')).toBeInTheDocument()
    expect(screen.getAllByText(status === 'archived' ? 'Archived' : 'Paused')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Adjust/i })).toBeDisabled()
    if (status === 'paused') expect(screen.getByRole('button', { name: /manage.*goal/i })).toBeEnabled()
    else expect(screen.queryByRole('button', { name: /manage.*goal/i })).not.toBeInTheDocument()
    expect(sourcesApi.channels).toHaveBeenCalledWith({ source_connection_id: 'connection-1' })
  })

  it('shows a paused source even when its monitor is active', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([{ ...monitor('monitor-1', 'Agent memory', {}), connection_status: 'paused' }])
    renderPage()
    await screen.findByText('Agent memory')
    expect(screen.getByText('Paused')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeDisabled()
  })

  it.each(['archived', 'paused'] as const)('checks manual scan availability for a %s monitor on an active connection', async status => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([{ ...monitor('monitor-1', 'Agent memory', {}), status }])
    renderPage()
    await screen.findByText('Agent memory')
    const scan = screen.getByRole('button', { name: 'Scan now' })
    if (status === 'archived') expect(scan).toBeDisabled()
    else expect(scan).toBeEnabled()
  })

  it('does not restore an older monitor snapshot after overlapping changes', async () => {
    const first = monitor('monitor-1', 'Agent memory', {})
    const second = monitor('monitor-2', 'Planning methods', {})
    type Channels = Awaited<ReturnType<typeof sourcesApi.channels>>
    let finishOlder!: (rows: Channels) => void
    vi.mocked(sourcesApi.channels)
      .mockResolvedValueOnce([first, second])
      .mockImplementationOnce(() => new Promise(resolve => { finishOlder = resolve }))
      .mockResolvedValueOnce([{ ...first, status: 'paused' }, { ...second, status: 'paused' }])
    vi.mocked(sourcesApi.updateChannel).mockResolvedValue(first)
    renderPage()
    const pause = await screen.findAllByRole('button', { name: 'Pause' })
    fireEvent.click(pause[0]!)
    await waitFor(() => expect(sourcesApi.channels).toHaveBeenCalledTimes(2))
    fireEvent.click(pause[1]!)
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(2))
    expect(screen.getAllByRole('button', { name: 'Resume' })[0]).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Resume' })[1]).toBeEnabled()
    await act(async () => finishOlder([first, second]))
    expect(screen.getAllByRole('button', { name: 'Resume' })[0]).toBeEnabled()
    expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(2)
  })

  it('does not restore a previous Space source when its request arrives after switching', async () => {
    let resolve!: (rows: Awaited<ReturnType<typeof sourcesApi.channels>>) => void
    vi.mocked(sourcesApi.channels).mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValue([])
    const router = createMemoryRouter([{ path: '/sources/:sourceId', element: <SourceChannelDetailPage /> }], { initialEntries: ['/sources/connection-1'] })
    render(<RouterProvider router={router} />)
    await waitFor(() => expect(sourcesApi.channels).toHaveBeenCalledTimes(1))
    scope.activeSpaceId = 'space-2'
    await act(async () => { await router.navigate('/sources/connection-1?space=space-2') })
    await act(async () => { resolve([monitor('private', 'Previous private monitor', {})]) })
    expect(screen.queryByText('Previous private monitor')).not.toBeInTheDocument()
    expect(screen.getByText('Source not found')).toBeInTheDocument()
    expect(sourcesApi.channels).toHaveBeenCalledTimes(2)
  })

  it('offers a retry when the first load fails, instead of calling the source missing', async () => {
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new Error('Network unavailable'))
    renderPage()

    expect(await screen.findByText('Could not load this source')).toBeInTheDocument()
    expect(screen.queryByText('Source not found')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'arXiv Research' })).toBeInTheDocument()
  })

  it('keeps the source on screen and says so when a later refresh fails', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: 'arXiv Research' })).toBeInTheDocument()
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new Error('Network unavailable'))
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({ id: 'job-1' } as never)
    vi.mocked(sourcesApi.runJob).mockResolvedValue({} as never)
    await userEvent.click(screen.getAllByRole('button', { name: /Scan/ })[0]!)
    expect(await screen.findByText(/This source could not be refreshed/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'arXiv Research' })).toBeInTheDocument()
  })

  it('still says a source is missing when it loads and is not there', async () => {
    vi.mocked(sourcesApi.channels).mockResolvedValue([])
    renderPage()
    expect(await screen.findByText('Source not found')).toBeInTheDocument()
  })

  it.each([403, 404])('revalidates monitors when a queued scan is denied with %s', async status => {
    renderPage()
    await screen.findByRole('heading', { name: 'arXiv Research' })
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({ id: 'job-1' } as never)
    vi.mocked(sourcesApi.runJob).mockRejectedValueOnce(new ApiRequestError('Access changed', status))
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([])

    await userEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0]!)

    expect(await screen.findByText('Source not found')).toBeInTheDocument()
    expect(screen.queryByText('Agent memory')).not.toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith('Access changed')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('clears previously loaded monitors when a refresh loses Space access', async () => {
    renderPage()
    await screen.findByRole('heading', { name: 'arXiv Research' })
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({ id: 'job-1' } as never)
    vi.mocked(sourcesApi.runJob).mockResolvedValue({} as never)
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new ApiRequestError('Space access revoked', 403))

    await userEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0]!)

    expect(await screen.findByText('Could not load this source')).toBeInTheDocument()
    expect(screen.queryByText('Agent memory')).not.toBeInTheDocument()
  })

  it('keeps an authorized source readable after a management-only refusal', async () => {
    renderPage()
    await screen.findByRole('heading', { name: 'arXiv Research' })
    vi.mocked(sourcesApi.scanChannel).mockRejectedValueOnce(new ApiRequestError('Owner access required', 403))

    await userEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0]!)

    await waitFor(() => expect(sourcesApi.channels).toHaveBeenCalledTimes(2))
    expect(screen.getByText('Agent memory')).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith('Owner access required')
    expect(sourcesApi.runJob).not.toHaveBeenCalled()
  })

  it('does not keep denied source details when revalidation fails over the network', async () => {
    renderPage()
    await screen.findByRole('heading', { name: 'arXiv Research' })
    vi.mocked(sourcesApi.scanChannel).mockRejectedValueOnce(new ApiRequestError('Source unavailable', 404))
    vi.mocked(sourcesApi.channels).mockRejectedValueOnce(new Error('Network unavailable'))

    await userEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0]!)

    await waitFor(() => expect(sourcesApi.channels).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Agent memory')).not.toBeInTheDocument()
    expect(screen.getByText('Could not load this source')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  it('groups multiple monitors under one source origin', async () => {
    renderPage()

    expect(await screen.findByRole('heading', { name: 'arXiv Research' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Monitors' })).toBeInTheDocument()
    expect(screen.getByText('Agent memory')).toBeInTheDocument()
    expect(screen.getByText('Planning methods')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it.each(['completed', 'failed'])('reloads scan time after the queued scan reports %s', async status => {
    const channel = monitor('monitor-1', 'Agent memory', {})
    const lastRun = '2026-11-03T00:00:00.000Z'
    let finish!: () => void
    vi.mocked(waitForJobResult).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ status } as never)
    }))
    vi.mocked(sourcesApi.channels).mockResolvedValueOnce([channel]).mockResolvedValueOnce([
      { ...channel, scan_state: { ...channel.scan_state, last_run_at: lastRun } },
    ])
    vi.mocked(sourcesApi.scanChannel).mockResolvedValueOnce({ id: 'extraction' } as never)
    vi.mocked(sourcesApi.runJob).mockResolvedValueOnce({
      job_id: 'dispatch', status: 'pending', source_channel_id: null, extraction_job_id: 'extraction', extraction_status: 'pending',
    })
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Scan now' }))
    await waitFor(() => expect(waitForJobResult).toHaveBeenCalled())
    expect(sourcesApi.channels).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Last scan: Not yet scanned')).toBeVisible()
    await act(async () => finish())
    expect(screen.getByText(`Last scan: ${new Date(lastRun).toLocaleString()}`)).toBeVisible()
    if (status === 'failed') expect(toast.error).toHaveBeenCalledWith('Monitor scan failed')
    else expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports an already failed scan from a noop receipt', async () => {
    vi.mocked(sourcesApi.scanChannel).mockResolvedValueOnce({ id: 'extraction' } as never)
    vi.mocked(sourcesApi.runJob).mockResolvedValueOnce({
      job_id: null, status: 'noop', source_channel_id: null, extraction_job_id: 'extraction', extraction_status: 'failed',
    })
    renderPage()
    fireEvent.click((await screen.findAllByRole('button', { name: 'Scan now' }))[0]!)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Monitor scan failed'))
    expect(toast.success).not.toHaveBeenCalled()
    expect(waitForJobResult).not.toHaveBeenCalled()
  })

  it('reports queued dispatch on the parent Source surface without claiming completion',async()=>{
    vi.mocked(waitForJobResult).mockResolvedValueOnce({ status: 'completed' } as never)
    renderPage();await screen.findByText('Agent memory');
    vi.mocked(sourcesApi.scanChannel).mockResolvedValue({id:'job-1'} as never);
    vi.mocked(sourcesApi.runJob).mockResolvedValue({job_id:'dispatch-1',status:'pending',source_channel_id:null,extraction_job_id:'job-1',extraction_status:'pending'});
    await userEvent.click(screen.getAllByRole('button', {name:/Scan now/})[0]!);
    await waitFor(()=>expect(toast.success).toHaveBeenCalledWith('Monitor scan queued'));
    expect(toast.success).not.toHaveBeenCalledWith('Monitor scan completed');
    expect(screen.getByTestId('source-dispatch-notice')).toHaveTextContent('Last scan shows when it finished');
    expect(screen.getByTestId('source-dispatch-notice').querySelector('a')).toBeNull();
  });

})
