import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fileStorageApi, quotaBytes, quotaText } from '../../../api/fileStorage'
import { setLocale } from '../../../i18n'
import { StorageAccountsPanel } from '../StorageAccountsPanel'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../api/fileStorage', async original => ({
  ...await original<typeof import('../../../api/fileStorage')>(), fileStorageApi: { accounts: vi.fn(), setQuota: vi.fn() },
}))

const GB = 1024 ** 3
const account = (id: string, more: object = {}) => ({
  user_id: id, display_name: id, email: `${id}@example.test`, quota_bytes: 5 * GB, is_default_quota: true, used_bytes: GB, recycle_bin_bytes: 0, file_count: 2, ...more,
})
const user = userEvent.setup({ delay: null })

beforeEach(() => {
  setLocale('en')
  vi.clearAllMocks()
  vi.mocked(fileStorageApi.accounts).mockResolvedValue({ default_quota_bytes: 5 * GB, accounts: [account('Ada', { quota_bytes: 2 * GB, is_default_quota: false }), account('Ben')], next_cursor: null })
})

describe('StorageAccountsPanel', () => {
  it('shows what each person uses and changes a limit in place', async () => {
    vi.mocked(fileStorageApi.setQuota).mockResolvedValue(account('Ben', { quota_bytes: 1.5 * GB, is_default_quota: false }))
    render(<StorageAccountsPanel />)
    expect(await screen.findByText('1 GB of 2 GB')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Change the limit of Ben' }))
    const dialog = screen.getByRole('dialog'), limit = within(dialog).getByLabelText('Limit (GB)')
    expect(limit).toHaveValue('5')
    expect(within(dialog).queryByRole('button', { name: 'Use the default' })).toBeNull()
    await user.clear(limit)
    // An empty field is no limit of zero.
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(limit, '1.5')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(fileStorageApi.setQuota).toHaveBeenCalledWith('Ben', 1.5 * GB, expect.any(String))
    expect(await screen.findByText('1 GB of 1.5 GB')).toBeInTheDocument()
  })

  it('returns a person to the default and keeps the dialog when the server refuses', async () => {
    vi.mocked(fileStorageApi.setQuota).mockRejectedValueOnce(new Error('Not now')).mockResolvedValue(account('Ada'))
    render(<StorageAccountsPanel />)
    await user.click(await screen.findByRole('button', { name: 'Change the limit of Ada' }))
    const reset = screen.getByRole('button', { name: 'Use the default' })
    await user.click(reset)
    expect(await screen.findByText('Not now')).toBeInTheDocument()
    await user.click(reset)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fileStorageApi.setQuota).toHaveBeenLastCalledWith('Ada', null, expect.any(String))
    expect(screen.queryByText('Own limit')).toBeNull()
  })

  it('saves a limit nobody touched exactly as it was, and never shows a small one as none', async () => {
    const odd = 5 * GB + 1234, small = 100_000
    vi.mocked(fileStorageApi.accounts).mockResolvedValue({ default_quota_bytes: 5 * GB, next_cursor: null,
      accounts: [account('Ada', { quota_bytes: odd, is_default_quota: false }), account('Ben', { quota_bytes: small, is_default_quota: false })] })
    vi.mocked(fileStorageApi.setQuota).mockImplementation(async (id, quota) => account(id, { quota_bytes: quota, is_default_quota: false }))
    render(<StorageAccountsPanel />)
    for (const [name, bytes] of [['Ada', odd], ['Ben', small]] as const) {
      await user.click(await screen.findByRole('button', { name: `Change the limit of ${name}` }))
      expect(screen.getByLabelText('Limit (GB)')).not.toHaveValue('0')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(fileStorageApi.setQuota).toHaveBeenLastCalledWith(name, bytes, expect.any(String))
    }
  })

  it('searches, and shows only the answer to the last words', async () => {
    render(<StorageAccountsPanel />)
    await screen.findByText('Ada')
    vi.mocked(fileStorageApi.accounts).mockResolvedValue({ default_quota_bytes: 5 * GB, accounts: [], next_cursor: null })
    await user.type(screen.getByRole('searchbox', { name: 'Find a person' }), 'zoe')
    expect(await screen.findByText('Nobody matches.')).toBeInTheDocument()
    expect(fileStorageApi.accounts).toHaveBeenLastCalledWith({ q: 'zoe' })
  })

  it('reads a limit as entered and nothing else as one', () => {
    expect(['0', ' 2.5 ', '0.001'].map(text => quotaBytes(text))).toEqual([0, 2.5 * GB, Math.round(GB / 1000)])
    expect(['', '-1', '1e3', '2,5', 'x', '99999999999'].map(text => quotaBytes(text))).toEqual([null, null, null, null, null, null])
    expect(quotaText(1.5 * GB)).toBe('1.5')
    expect([0, 1, 100_000].map(quotaText).map(text => Number(text) > 0)).toEqual([false, true, true])
  })
})
