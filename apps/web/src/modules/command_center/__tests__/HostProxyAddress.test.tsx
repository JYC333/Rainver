import { act, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import i18n from '../../../i18n'
import type { Host } from '../../../types/api'
import HostProxyAddress from '../HostProxyAddress'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('../../../api/client', () => ({ hostsApi: { setProviderProxyUrl: vi.fn() } }))

const host = {
  id: 'host-1', name: 'paired', kind: 'remote', status: 'online', owner_user_id: 'user-1',
  last_heartbeat_at: null, platform: null, arch: null, daemon_version: null,
  provider_proxy_base_url: null, provider_proxy_effective_url: null,
} as Host

afterEach(async () => { await i18n.changeLanguage('en') })

it('says there is no safe proxy address in English and Chinese, and the warning wraps', async () => {
  const { rerender } = render(<HostProxyAddress host={host} onChanged={() => undefined} />)
  expect(screen.getByText(/will not guess a port/)).toBeInTheDocument()
  expect(screen.getByText(/will not guess a port/).className).toContain('text-destructive')
  expect(screen.getByText(/will not guess a port/).parentElement?.className).toContain('flex-wrap')
  await act(async () => { await i18n.changeLanguage('zh-CN') })
  rerender(<HostProxyAddress host={host} onChanged={() => undefined} />)
  expect(screen.getByText(/不会猜测端口/)).toBeInTheDocument()
  expect(screen.getByText(/不会把明文监听当成 HTTPS/)).toBeInTheDocument()
})

it('shows a derived address without asking for one to be typed', () => {
  render(<HostProxyAddress host={{ ...host, provider_proxy_effective_url: 'https://space.example.com/api/v1/provider-proxy' }} onChanged={() => undefined} />)
  const address = screen.getByText('https://space.example.com/api/v1/provider-proxy')
  expect(address.className).toContain('break-all')
  expect(screen.queryByText(/will not guess a port/)).toBeNull()
})
