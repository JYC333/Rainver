import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import NetworkProfilesPage from './NetworkProfilesPage'
import i18n from '../../i18n'
import { networkProfilesApi } from '../../api/client'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const scope = vi.hoisted(() => ({ id: 'space-1' }))
vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: scope.id,
    activeSpaceName: scope.id === 'space-1' ? 'Space One' : 'Space Two',
    spaces: [{ id: 'space-1', role: 'owner' }, { id: 'space-2', role: 'owner' }],
  }),
}))
vi.mock('../../api/client', () => ({
  networkProfilesApi: {
    list: vi.fn(async () => [{
      id: 'profile-1', name: 'Office proxy', mode: 'http_proxy', proxy_url: 'http://127.0.0.1:7890',
      no_proxy: 'localhost', enabled: false,
    }]),
    delete: vi.fn(),
    patch: vi.fn(),
  },
}))

afterEach(async () => { scope.id = 'space-1'; await i18n.changeLanguage('en') })

describe('Network profiles', () => {
  it('reads in English by default', async () => {
    render(<NetworkProfilesPage />)
    expect(await screen.findByText('Office proxy')).toBeInTheDocument()
    expect(screen.getByText('HTTP proxy')).toBeInTheDocument()
    expect(screen.getByText('Disabled')).toBeInTheDocument()
  })

  it('preserves an empty NO_PROXY when changing a saved profile', async () => {
    const [profile] = await networkProfilesApi.list()
    const saved = { ...profile!, no_proxy: null }
    vi.mocked(networkProfilesApi.list).mockResolvedValueOnce([saved])
    vi.mocked(networkProfilesApi.patch).mockResolvedValueOnce({ ...saved, enabled: true })
    render(<NetworkProfilesPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(screen.getByPlaceholderText('localhost,127.0.0.1,::1')).toHaveValue('')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(networkProfilesApi.patch).toHaveBeenCalledWith(
      saved.id, expect.objectContaining({ no_proxy: null, enabled: true }),
    ))
  })

  it('reads in Chinese', async () => {
    await i18n.changeLanguage('zh-CN')
    render(<NetworkProfilesPage />)
    expect(screen.getByRole('heading', { name: '网络配置' })).toBeInTheDocument()
    expect(await screen.findByText('HTTP 代理')).toBeInTheDocument()
    expect(screen.getByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('正在查看：Space One')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
  })

  it('discards the previous Space list and draft when the new Space read fails', async () => {
    const page = render(<NetworkProfilesPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(screen.getByDisplayValue('Office proxy')).toBeInTheDocument()

    vi.mocked(networkProfilesApi.list).mockRejectedValueOnce(new Error('Fixture failure'))
    scope.id = 'space-2'
    page.rerender(<NetworkProfilesPage />)
    await screen.findByText('Viewing: Space Two')
    await waitFor(() => expect(screen.queryByText('Loading...')).not.toBeInTheDocument())
    expect(screen.queryByDisplayValue('Office proxy')).not.toBeInTheDocument()
    expect(screen.queryByText('Office proxy')).not.toBeInTheDocument()
  })

  it('clears the saved proxy URL when switching to direct mode', async () => {
    const [profile] = await networkProfilesApi.list()
    vi.mocked(networkProfilesApi.patch).mockResolvedValueOnce({ ...profile!, mode: 'direct', proxy_url: null })
    render(<NetworkProfilesPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mode' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Direct' }))
    expect(screen.queryByPlaceholderText('http://127.0.0.1:7890')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(networkProfilesApi.patch).toHaveBeenLastCalledWith(
      profile!.id, expect.objectContaining({ mode: 'direct', proxy_url: null }),
    ))
  })
})
