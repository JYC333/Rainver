import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import { projectNotificationApi, wechatConnectorApi } from '../../../api/notifications'
import { ProjectNotificationsDialog } from '../ProjectNotificationsDialog'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1' }) }))

vi.mock('../../../api/notifications', () => ({
  projectNotificationApi: { get: vi.fn(), set: vi.fn() },
  wechatConnectorApi: { state: vi.fn() },
}))

describe('Project notification preference', () => {
  function openDialog() {
    vi.mocked(wechatConnectorApi.state).mockResolvedValue({ status: 'connected' } as never)
    render(<MemoryRouter><ProjectNotificationsDialog projectId="project-1" onClose={vi.fn()} /></MemoryRouter>)
    return screen.findByRole('checkbox', { name: 'Also remind me in WeChat' })
  }

  it('reads the saved preference on reconnect after losing the write response', async () => {
    const get = vi.mocked(projectNotificationApi.get)
    const set = vi.mocked(projectNotificationApi.set)
    get.mockReset()
      .mockResolvedValueOnce({ wechat: false, in_app: true })
      .mockRejectedValueOnce(new TypeError('Still offline'))
      .mockResolvedValue({ wechat: true, in_app: true })
    set.mockReset().mockRejectedValueOnce(new TypeError('Write response lost'))
    fireEvent.click(await openDialog())

    expect(await screen.findByText('Write response lost')).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeVisible()
    expect(screen.getByText('Checking your saved WeChat preference…')).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(await screen.findByRole('checkbox')).toBeChecked()
    expect(screen.getByText('Write response lost')).toBeVisible()
    expect(get).toHaveBeenCalledTimes(3)
    expect(set).toHaveBeenCalledExactlyOnceWith('project-1', true)
  })

  it('preserves the last preference when the write is explicitly refused', async () => {
    const get = vi.mocked(projectNotificationApi.get)
    get.mockReset().mockResolvedValue({ wechat: false, in_app: true })
    vi.mocked(projectNotificationApi.set).mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('Change refused'), { status: 403 }))
    const checkbox = await openDialog()
    fireEvent.click(checkbox)
    expect(await screen.findByRole('alert')).toHaveTextContent('Change refused')
    expect(checkbox).toBeEnabled()
    expect(checkbox).not.toBeChecked()
    expect(get).toHaveBeenCalledTimes(1)
  })
})
