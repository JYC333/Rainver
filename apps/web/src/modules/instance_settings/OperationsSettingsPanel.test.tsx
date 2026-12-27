import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { instanceOperationsApi } from '../../api/client'
import { OperationsSettingsPanel } from './OperationsSettingsPanel'

vi.mock('../../api/client', () => ({
  instanceOperationsApi: { get: vi.fn(), update: vi.fn() },
}))

const settings = {
  backup_service_enabled: true,
  backup_interval_hours: 24,
  backup_retention_count: 7,
  backup_include_logs: false,
  backup_on_startup: true,
  content_access_log_retention_enabled: true,
  content_access_log_retention_days: 90,
  managed_host_egress_mode: 'direct' as const,
  managed_host_proxy_url: null,
  managed_host_no_proxy: null,
  file_storage_default_quota_bytes: 1024 ** 3,
  updated_at: null,
}

describe('OperationsSettingsPanel', () => {
  beforeEach(() => {
    vi.mocked(instanceOperationsApi.get).mockResolvedValue(settings)
    vi.mocked(instanceOperationsApi.update).mockResolvedValue({ ...settings, backup_interval_hours: 12 })
  })

  it('loads and saves instance backup and access-log policy', async () => {
    const user = userEvent.setup({ delay: null })
    render(<OperationsSettingsPanel />)

    const interval = await screen.findByLabelText('Interval (hours)')
    await user.clear(interval)
    await user.type(interval, '12')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(instanceOperationsApi.update).toHaveBeenCalledWith(expect.objectContaining({
        backup_interval_hours: 12,
        backup_retention_count: 7,
        content_access_log_retention_days: 90,
      })))
  })

  it('saves the default file space, and never an empty field as none', async () => {
    const user = userEvent.setup({ delay: null })
    render(<OperationsSettingsPanel />)
    const quota = await screen.findByLabelText('File space per person (GB)')
    expect(quota).toHaveValue('1')
    await user.clear(quota)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(quota, '2.5')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(instanceOperationsApi.update).toHaveBeenCalledWith(expect.objectContaining({ file_storage_default_quota_bytes: 2.5 * 1024 ** 3 })))
  })

  it.each([['the largest', Number.MAX_SAFE_INTEGER], ['a few bytes', 5], ['none', 0]])('saves other settings beside an untouched default of %s', async (_name, bytes) => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(instanceOperationsApi.get).mockResolvedValue({ ...settings, file_storage_default_quota_bytes: bytes })
    render(<OperationsSettingsPanel />)
    const quota = await screen.findByLabelText('File space per person (GB)'), untouched = (quota as HTMLInputElement).value
    expect(quota).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText('Enter a number, 0 or more.')).toBeNull()
    await user.click(screen.getByRole('switch', { name: 'Include logs in backups' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    await user.clear(quota)
    expect(quota).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Enter a number, 0 or more.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    // Typed again as it was, it is the same default.
    await user.type(quota, untouched)
    expect(quota).toHaveAttribute('aria-invalid', 'false')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(instanceOperationsApi.update).toHaveBeenLastCalledWith(expect.objectContaining({ backup_include_logs: true, file_storage_default_quota_bytes: bytes })))
  })

  it('saves the built-in Host route as instance policy', async () => {
    const user = userEvent.setup({ delay: null })
    vi.mocked(instanceOperationsApi.update).mockResolvedValue({
      ...settings,
      managed_host_egress_mode: 'system_tun',
    })
    render(<OperationsSettingsPanel />)

    await user.selectOptions(await screen.findByLabelText('Public network route'), 'system_tun')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(instanceOperationsApi.update).toHaveBeenCalledWith(expect.objectContaining({
      managed_host_egress_mode: 'system_tun',
      managed_host_proxy_url: null,
      managed_host_no_proxy: null,
    })))
    expect(screen.getByText(/next Agent work or install request; no container restart/i)).toBeInTheDocument()
  })
})
