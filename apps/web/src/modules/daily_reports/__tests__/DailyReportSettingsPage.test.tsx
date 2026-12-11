import {MemoryRouter} from 'react-router-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DailyReportSettingsPage from '../DailyReportSettingsPage'
import { dailyReportApi } from '../../../api/client'
import type { DailyCaptureReportSettingOut } from '../../../types/api'

vi.mock('../../../contexts/SpaceContext',()=>({useSpace:()=>({activeSpaceId:'space-1',preferredSpaceId:'space-1'})}))

vi.mock('../../../api/client', () => ({
  dailyReportApi: { getSettings: vi.fn(), listReports: vi.fn(), updateSettings: vi.fn(), run: vi.fn() },
}))

afterEach(() => vi.useRealTimers())

const setting = {
  id: 'setting-1', space_id: 'space-1', user_id: 'user-1', enabled: false, local_time: '09:00', timezone: 'UTC',
  include_source_types: [], create_experience_proposals: false, create_memory_proposals: false,
  experience_confidence_threshold: 0.8, memory_confidence_threshold: 0.8,
  max_experience_proposals_per_day: 3, max_memory_proposals_per_day: 3, last_report_date: null,
} as unknown as DailyCaptureReportSettingOut

describe('DailyReportSettingsPage schedule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(dailyReportApi.getSettings).mockResolvedValue(setting)
    vi.mocked(dailyReportApi.listReports).mockResolvedValue([])
  })

  it('disables both schedule inputs until the save settles', async () => {
    const updated = { ...setting, timezone: 'Asia/Shanghai' }
    let finishSave!: () => void
    vi.mocked(dailyReportApi.updateSettings).mockImplementationOnce(() => new Promise(resolve => {
      finishSave = () => resolve(updated)
    }))
    render(<DailyReportSettingsPage />)

    const timezone = await screen.findByDisplayValue('UTC')
    const time = screen.getByDisplayValue('09:00')
    fireEvent.change(timezone, { target: { value: 'Asia/Shanghai' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(timezone).toBeDisabled()
    expect(time).toBeDisabled()
    expect(dailyReportApi.updateSettings).toHaveBeenCalledWith({ local_time: '09:00', timezone: 'Asia/Shanghai' })

    await act(async () => { finishSave() })

    expect(timezone).toBeEnabled()
    expect(time).toBeEnabled()
    expect(timezone).toHaveValue('Asia/Shanghai')
  })

  it('keeps a schedule the server refused unsaved, and clears the error once a save succeeds', async () => {
    vi.mocked(dailyReportApi.updateSettings)
      .mockRejectedValueOnce(new Error('400 invalid timezone'))
      .mockResolvedValueOnce({ ...setting, timezone: 'Asia/Shanghai' })
    // Let initial settings and the schedule synchronization effect settle
    // before editing; otherwise that effect can clear this edit under load.
    await act(async () => { render(<DailyReportSettingsPage />) })

    fireEvent.change(await screen.findByDisplayValue('UTC'), { target: { value: 'Asia/Shanghaii' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('400 invalid timezone')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('Asia/Shanghaii'), { target: { value: 'Asia/Shanghai' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument()
    expect(screen.queryByText('400 invalid timezone')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })
})

it('shows the accepted report intent with its Run link while the provider works asynchronously',async()=>{
 vi.mocked(dailyReportApi.getSettings).mockResolvedValue(setting);
 vi.mocked(dailyReportApi.listReports).mockResolvedValue([]);
 vi.mocked(dailyReportApi.run).mockResolvedValue({job_id:'job',run_id:'run',user_id:'person',status:'queued'});
 await act(async()=>{render(<MemoryRouter><DailyReportSettingsPage /></MemoryRouter>)});
 fireEvent.click(await screen.findByRole('button',{name:'Generate now'}));
 expect(await screen.findByText('Report queued. View the run for its result.')).toBeInTheDocument();
 expect(screen.getByRole('link',{name:'View run'})).toHaveAttribute('href','/spaces/space-1/runs/run');
 expect(screen.queryByText('View artifact')).not.toBeInTheDocument();
});

it.each(['running','completed'] as const)('shows an existing %s report truthfully and keeps the Run link',async status=>{
 vi.mocked(dailyReportApi.run).mockResolvedValue({job_id:'job',run_id:'run',user_id:'person',status});
 await act(async()=>{render(<MemoryRouter><DailyReportSettingsPage /></MemoryRouter>)});
 fireEvent.click(await screen.findByRole('button',{name:'Generate now'}));
 expect(await screen.findByText(status==='completed'?'Report already completed. View the run for its result.':'Report running. View the run for its result.')).toBeInTheDocument();
 expect(screen.getByRole('link',{name:'View run'})).toHaveAttribute('href','/spaces/space-1/runs/run');
});

it('gives a new report notice its own dismissal interval', async () => {
  vi.useFakeTimers()
  vi.mocked(dailyReportApi.getSettings).mockResolvedValue(setting)
  vi.mocked(dailyReportApi.listReports).mockResolvedValue([])
  vi.mocked(dailyReportApi.updateSettings).mockResolvedValue({ ...setting, timezone: 'Asia/Shanghai' })
  vi.mocked(dailyReportApi.run).mockResolvedValue({ job_id: 'job', run_id: 'run', user_id: 'person', status: 'queued' })
  await act(async () => { render(<MemoryRouter><DailyReportSettingsPage /></MemoryRouter>) })
  fireEvent.change(screen.getByDisplayValue('UTC'), { target: { value: 'Asia/Shanghai' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  expect(screen.getByText('Schedule saved.')).toBeVisible()
  act(() => { vi.advanceTimersByTime(2000) })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate now' })) })
  const notice = 'Report queued. View the run for its result.'
  act(() => { vi.advanceTimersByTime(1000) })
  expect(screen.getByText(notice)).toBeVisible()
  act(() => { vi.advanceTimersByTime(2000) })
  expect(screen.queryByText(notice)).not.toBeInTheDocument()
})

it('keeps settings usable and retries only the list when recent reports fail to load', async () => {
  vi.mocked(dailyReportApi.getSettings).mockClear().mockResolvedValue(setting)
  vi.mocked(dailyReportApi.listReports).mockClear()
    .mockRejectedValueOnce(new Error('network error'))
    .mockResolvedValueOnce([])
  render(<DailyReportSettingsPage />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load recent reports.')
  expect(screen.getByText('Enable scheduled report')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Generate now' })).toBeEnabled()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /retry|try again/i })) })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(dailyReportApi.getSettings).toHaveBeenCalledTimes(1)
  expect(dailyReportApi.listReports).toHaveBeenCalledTimes(2)
})

it('keeps the accepted run visible if refreshing recent reports fails', async () => {
  vi.mocked(dailyReportApi.getSettings).mockResolvedValue(setting)
  vi.mocked(dailyReportApi.listReports)
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('network error'))
  vi.mocked(dailyReportApi.run).mockResolvedValue({ job_id: 'job', run_id: 'run', user_id: 'person', status: 'queued' })
  render(<MemoryRouter><DailyReportSettingsPage /></MemoryRouter>)

  fireEvent.click(await screen.findByRole('button', { name: 'Generate now' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load recent reports.')
  expect(screen.getByText('Report queued. View the run for its result.')).toBeVisible()
  expect(screen.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/spaces/space-1/runs/run')
  expect(screen.queryByText('network error')).not.toBeInTheDocument()
})
