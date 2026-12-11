import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { clearTabResidue } from '../../lib/sessionResidue'
import {jobsApi} from '../../api/client'
import JobQueuePage from './JobQueuePage'
import i18n from '../../i18n'
import type { Job, JobEvent } from '../../types/api'
import { formatDateTime } from '../../i18n/format'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', activeSpaceName: 'Space One' }),
}))
vi.mock('../../api/client', () => ({
  jobsApi: {
    list: vi.fn(async () => ({
      total: 2,
      items: [
        { id: 'job-1', job_type: 'extract_text', status: 'failed', error: 'boom', attempts: 2, max_attempts: 3,
          created_at: '2026-07-25T08:00:00.000Z', started_at: '2026-07-25T08:00:00.000Z', completed_at: '2026-07-25T08:01:05.000Z', result: null },
        { id: 'job-2', job_type: 'connection_scan', status: 'completed', error: null, attempts: 1, max_attempts: 1,
          created_at: '2026-07-25T09:00:00.000Z', started_at: '2026-07-25T09:00:00.000Z', completed_at: '2026-07-25T09:00:00.400Z', result: null },
      ],
    })),
    events: vi.fn(async () => []),
    cancel: vi.fn(),
  },
}))

afterEach(async () => { await i18n.changeLanguage('en') })

describe('Job queue', () => {
  it('reads in English by default, with attempt counts and elapsed time', async () => {
    render(<JobQueuePage />)
    expect(await screen.findByText('attempt 2/3')).toBeInTheDocument()
    expect(screen.getByText('1m 5s')).toBeInTheDocument()
    expect(screen.getByText('400 ms')).toBeInTheDocument()
    expect(screen.getByText(formatDateTime('2026-07-25T08:00:00.000Z'))).toBeInTheDocument()
  })

  it('keeps the latest filter results when an earlier request returns late', async () => {
    let resolveOld!: (page: Awaited<ReturnType<typeof jobsApi.list>>) => void
    const old = new Promise<Awaited<ReturnType<typeof jobsApi.list>>>(resolve => { resolveOld = resolve })
    vi.mocked(jobsApi.list).mockReturnValueOnce(old).mockResolvedValueOnce({ total: 0, items: [], limit: 100, offset: 0 })
    render(<JobQueuePage />)
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }))
    await screen.findByText(/Completed.*0/i)

    await act(async () => resolveOld({ total: 8, items: [], limit: 100, offset: 0 }))
    expect(screen.getByText(/Completed.*0/i)).toBeInTheDocument()
    expect(jobsApi.list).toHaveBeenLastCalledWith({ limit: '100', status: 'completed' })
  })

  it('loads older jobs and resets to the first page when changing the status filter', async () => {
    vi.mocked(jobsApi.list)
      .mockResolvedValueOnce({ items: [], total: 101, limit: 100, offset: 0 })
      .mockResolvedValueOnce({
        items: [{ id: 'older', job_type: 'older_job', status: 'completed', created_at: '2026-07-25T08:00:00Z' } as Job],
        total: 101, limit: 100, offset: 100,
      })
      .mockResolvedValueOnce({ items: [], total: 0, limit: 100, offset: 0 })
    render(<JobQueuePage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('older_job')).toBeInTheDocument()
    expect(jobsApi.list).toHaveBeenLastCalledWith({ limit: '100', offset: '100' })
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }))
    await screen.findByText(/Completed.*0/i)
    expect(jobsApi.list).toHaveBeenLastCalledWith({ limit: '100', status: 'completed' })
  })

  it('hides stale jobs on a failed page change and retries the same offset', async () => {
    const job = (name: string) => ({ id: name, job_type: name, status: 'completed', created_at: '2026-07-25T08:00:00Z' } as Job)
    vi.mocked(jobsApi.list)
      .mockResolvedValueOnce({ items: [job('first_page_job')], total: 101, limit: 100, offset: 0 })
      .mockRejectedValueOnce(new Error('Job list unavailable'))
      .mockResolvedValueOnce({ items: [job('second_page_job')], total: 101, limit: 100, offset: 100 })
    render(<JobQueuePage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Job list unavailable')
    expect(screen.queryByText('first_page_job')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('second_page_job')).toBeVisible()
    expect(jobsApi.list).toHaveBeenLastCalledWith({ limit: '100', offset: '100' })
  })

  it('lets a slow poll finish before starting another', async () => {
    vi.useFakeTimers()
    const running = { id: 'active', job_type: 'slow_job', status: 'running', created_at: '2026-07-25T08:00:00.000Z' } as Job
    let finish!: (page: Awaited<ReturnType<typeof jobsApi.list>>) => void
    vi.mocked(jobsApi.list)
      .mockResolvedValueOnce({ items: [running], total: 1, limit: 100, offset: 0 })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    vi.mocked(jobsApi.list).mockClear()
    const { unmount } = render(<JobQueuePage />)
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      await act(() => vi.advanceTimersByTimeAsync(9_000))
      expect(jobsApi.list).toHaveBeenCalledTimes(2)

      await act(async () => finish({ items: [{ ...running, job_type: 'updated_job' }], total: 1, limit: 100, offset: 0 }))
      expect(screen.getByText('updated_job')).toBeInTheDocument()
      expect(screen.getByTitle('Refresh')).toHaveAttribute('aria-busy', 'false')
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(jobsApi.list).toHaveBeenCalledTimes(3)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('lets manual refresh replace an outstanding list read', async () => {
    let finishOld!: (page: Awaited<ReturnType<typeof jobsApi.list>>) => void
    vi.mocked(jobsApi.list)
      .mockResolvedValueOnce({ items: [], total: 1, limit: 100, offset: 0 })
      .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
      .mockResolvedValueOnce({ items: [], total: 0, limit: 100, offset: 0 })
    render(<JobQueuePage />)
    await screen.findByText('All jobs · 1')
    const refresh = screen.getByTitle('Refresh')
    fireEvent.click(refresh)
    expect(refresh).toHaveAttribute('aria-busy', 'true')
    await act(async () => fireEvent.click(refresh))
    await screen.findByText('All jobs · 0')

    await act(async () => finishOld({ items: [], total: 8, limit: 100, offset: 0 }))
    expect(screen.getByText('All jobs · 0')).toBeInTheDocument()
  })

  it.each(['unmount', 'session change'] as const)('ignores a late event error after %s', async boundary => {
    vi.mocked(toast.error).mockClear()
    vi.mocked(jobsApi.events).mockClear()
    let fail!: (error: Error) => void
    vi.mocked(jobsApi.events).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    const { unmount } = render(<JobQueuePage />)
    fireEvent.click(await screen.findByText('extract_text'))
    expect(jobsApi.events).toHaveBeenCalledWith('job-1')
    if (boundary === 'unmount') unmount()
    else clearTabResidue()

    await act(async () => fail(new Error('late event error')))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reuses an event read across collapse and can retry after it fails', async () => {
    vi.mocked(jobsApi.events).mockClear()
    vi.mocked(toast.error).mockClear()
    let fail!: (error: Error) => void
    const event: JobEvent = {
      id: 'event-1', job_id: 'job-1', event_type: 'log', message: 'Recovered event',
      data: null, created_at: '2026-07-25T08:00:00.000Z',
    }
    vi.mocked(jobsApi.events)
      .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
      .mockResolvedValueOnce([event])
    render(<JobQueuePage />)
    const row = await screen.findByText('extract_text')

    fireEvent.click(row)
    fireEvent.click(row)
    fireEvent.click(row)
    expect(jobsApi.events).toHaveBeenCalledTimes(1)

    await act(async () => fail(new Error('temporary event error')))
    expect(toast.error).toHaveBeenCalledWith('temporary event error')
    fireEvent.click(row)
    fireEvent.click(row)
    expect(await screen.findByText('Recovered event')).toBeInTheDocument()
    expect(jobsApi.events).toHaveBeenCalledTimes(2)
  })

  it('reads in Chinese, with retry counts, durations and dates in the Chinese locale', async () => {
    await i18n.changeLanguage('zh-CN')
    render(<JobQueuePage />)
    expect(screen.getByRole('heading', { name: '任务队列' })).toBeInTheDocument()
    expect(await screen.findByText('第 2/3 次尝试')).toBeInTheDocument()
    expect(screen.getByText('1 分 5 秒')).toBeInTheDocument()
    expect(screen.getByText('全部任务 · 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '已完成' })).toBeInTheDocument()
    expect(screen.getByText(formatDateTime('2026-07-25T08:00:00.000Z'))).toBeInTheDocument()
  })
  it('shows possible external effects and no automatic retry for an unresolved Source dispatch',async()=>{
    vi.mocked(jobsApi.list).mockResolvedValueOnce({total:1,items:[{id:'unknown',job_type:'source_extraction_manual',status:'failed',error:'connection closed',attempts:1,max_attempts:1,result:{source_dispatch:'started'},created_at:'2026-07-25T08:00:00.000Z',started_at:null,completed_at:null}]} as never);
    render(<JobQueuePage/>);expect(await screen.findByRole('alert')).toHaveTextContent('external effects may have occurred');expect(screen.getByRole('alert')).toHaveTextContent('will not automatically run again');
  });

})

it('keeps a replacement read in the foreground when cancellation finishes during a page change', async () => {
  let finishCancel!: () => void
  let finishOldRead!: (page: Awaited<ReturnType<typeof jobsApi.list>>) => void
  vi.mocked(jobsApi.cancel).mockImplementationOnce(() => new Promise(resolve => { finishCancel = () => resolve(undefined as never) }))
  vi.mocked(jobsApi.list)
    .mockResolvedValueOnce({
      items: [{ id: 'pending', job_type: 'previous_page_job', status: 'pending', created_at: '2026-07-25T08:00:00Z' } as Job],
      total: 101, limit: 100, offset: 0,
    })
    .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve }))
    .mockRejectedValueOnce(new Error('Replacement read failed'))
  render(<JobQueuePage />)
  fireEvent.click(await screen.findByTitle('Cancel job'))
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await act(async () => finishCancel())
  expect(await screen.findByRole('alert')).toHaveTextContent('Replacement read failed')
  expect(jobsApi.list).toHaveBeenLastCalledWith({ limit: '100', offset: '100' })
  await act(async () => finishOldRead({ items: [], total: 101, limit: 100, offset: 100 }))
  expect(screen.queryByText('previous_page_job')).not.toBeInTheDocument()
  expect(screen.getByRole('alert')).toBeVisible()
})

it('refreshes an expanded event panel after the job is cancelled', async () => {
  const job = { id: 'job-1', job_type: 'extract_text', status: 'pending', created_at: '2026-07-25T08:00:00Z' } as Job
  const page = { items: [job], total: 1, limit: 100, offset: 0 }
  vi.mocked(jobsApi.list).mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, items: [{ ...job, status: 'cancelled' }] })
  vi.mocked(jobsApi.cancel).mockResolvedValueOnce(undefined as never)
  vi.mocked(jobsApi.events).mockClear().mockResolvedValueOnce([]).mockResolvedValueOnce([{
    id: 'event-cancelled', job_id: job.id, event_type: 'log',
    message: 'Job cancelled by user', data: null, created_at: job.created_at,
  }])
  render(<JobQueuePage />)
  fireEvent.click(await screen.findByText('extract_text'))
  await screen.findByText('No events yet.')
  fireEvent.click(screen.getByTitle('Cancel job'))
  expect(await screen.findByText('Job cancelled by user')).toBeInTheDocument()
  expect(jobsApi.events).toHaveBeenCalledTimes(2)
})

it('keeps loaded events visible when a status refresh fails and supports retry', async () => {
  const job = { id: 'job-1', job_type: 'extract_text', status: 'pending', created_at: '2026-07-25T08:00:00Z' } as Job
  const page = { items: [job], total: 1, limit: 100, offset: 0 }
  const first: JobEvent = {
    id: 'event-first', job_id: job.id, event_type: 'log',
    message: 'Job queued', data: null, created_at: job.created_at,
  }
  vi.mocked(jobsApi.list).mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, items: [{ ...job, status: 'cancelled' }] })
  vi.mocked(jobsApi.cancel).mockResolvedValueOnce(undefined as never)
  vi.mocked(jobsApi.events).mockResolvedValueOnce([first])
    .mockRejectedValueOnce(new Error('Event refresh failed'))
    .mockResolvedValueOnce([first, { ...first, id: 'event-final', message: 'Job cancelled by user' }])
  render(<JobQueuePage />)
  fireEvent.click(await screen.findByText('extract_text'))
  await screen.findByText('Job queued')
  fireEvent.click(screen.getByTitle('Cancel job'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Event refresh failed')
  expect(screen.getByText('Job queued')).toBeVisible()
  expect(screen.queryByText('No events yet.')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }))
  expect(await screen.findByText('Job cancelled by user')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('reads late terminal events when manually refreshing an unchanged job', async () => {
  const job = { id: 'job-1', job_type: 'extract_text', status: 'completed', created_at: '2026-07-25T08:00:00Z' } as Job
  const page = { items: [job], total: 1, limit: 100, offset: 0 }
  vi.mocked(jobsApi.list).mockResolvedValueOnce(page).mockResolvedValueOnce(page)
  vi.mocked(jobsApi.events).mockResolvedValueOnce([]).mockResolvedValueOnce([{
    id: 'event-final', job_id: job.id, event_type: 'log',
    message: 'Job completed successfully', data: null, created_at: job.created_at,
  }])
  render(<JobQueuePage />)
  fireEvent.click(await screen.findByText('extract_text'))
  await screen.findByText('No events yet.')
  fireEvent.click(screen.getByTitle('Refresh'))
  expect(await screen.findByText('Job completed successfully')).toBeVisible()
})
