import { ApiRequestError } from '../../api/transport'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { personalAssistantApi } from '../../api/personalAssistant'
import { AssistantDock } from './AssistantDock'
import AssistantThreads from './AssistantThreads'
import { ProjectPrivateChats } from './PrivateDirectory'

vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({ userId: 'owner', spaces: [{ id: 'team', name: 'Team' }] }),
}))
vi.mock('./PersonalAssistant', () => ({
  PersonalAssistant: ({ open, sessionId }: { open: boolean; sessionId?: string }) =>
    open ? <p>Current {sessionId ?? 'main'}</p> : null,
}))

const project = { id: 'p', name: 'Review', space_id: 'team' }
const primary = { session_id: 'primary', created_at: 'today', primary: true }
const chat = { session_id: 'additional', created_at: 'today', project }
const key = 'rainver:private-thread:owner'

function panel(host: HTMLDivElement | null) {
  return <AssistantThreads host={host} open desktop close={vi.fn()} markSeen={vi.fn()} launcher={{ current: null }} />
}

afterEach(() => {
  cleanup()
  localStorage.removeItem(key)
  document.getElementById('dock')?.remove()
  vi.restoreAllMocks()
})

function container() {
  const host = document.createElement('div')
  host.id = 'dock'
  return document.body.appendChild(host)
}

it('opens the exact Project entry in the global picker and restores only the local choice', async () => {
  vi.spyOn(personalAssistantApi, 'threads').mockResolvedValue({ primary, items: [chat] })
  const tree = (host: HTMLDivElement | null) => <MemoryRouter><AssistantDock>
    <ProjectPrivateChats projectId="p" />
    {panel(host)}
  </AssistantDock></MemoryRouter>
  const view = render(tree(null))
  fireEvent.click(await screen.findByRole('button', { name: 'Private chat 1' }))
  const host = container()
  view.rerender(tree(host))
  expect(await screen.findByText('Current additional')).toBeVisible()
  expect(localStorage.getItem(key)).toBe('additional')
  expect(screen.getByText('Review · Team')).toBeVisible()
  view.unmount()
  const restored = render(tree(host))
  expect(await screen.findByText('Current additional')).toBeVisible()
  restored.unmount()
  localStorage.removeItem(key)
  render(tree(host))
  expect(await screen.findByText('Current main')).toBeVisible()
})

it('retries a lost separate-chat receipt with one key and returns to its source', async () => {
  const list = vi.spyOn(personalAssistantApi, 'threads').mockResolvedValue({ primary, items: [] })
  const create = vi.spyOn(personalAssistantApi, 'createThread').mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(chat)
  render(<AssistantDock>{panel(container())}</AssistantDock>)
  expect(await screen.findByText('Current main')).toBeVisible()
  expect(create).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Start separate chat'))
  list.mockResolvedValue({ primary, items: [{ ...chat, source_id: primary.session_id }] })
  fireEvent.click(await screen.findByText(/Could not load private chats/))
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
  expect(create.mock.calls[1]).toEqual([create.mock.calls[0]![0], primary.session_id])
  expect(await screen.findByText('Current additional')).toBeVisible()
  fireEvent.click(await screen.findByText(/From · Main conversation/))
  expect(screen.getByText('Current main')).toBeVisible()
})

it('hides revoked chat details in both directories and recovers without reporting a false unlink', async () => {
  vi.useFakeTimers()
  try {
    localStorage.setItem(key, chat.session_id)
    const list = vi.spyOn(personalAssistantApi, 'threads').mockResolvedValue({ primary, items: [chat] })
    const host = container()
    render(<MemoryRouter><AssistantDock><ProjectPrivateChats projectId="p" />{panel(host)}</AssistantDock></MemoryRouter>)
    await act(async () => {})
    expect(screen.getByText('Current additional')).toBeVisible()
    list.mockRejectedValue(new ApiRequestError('Unavailable', 403))
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(screen.getAllByText('Private chat list unavailable')).toHaveLength(2)
    expect(screen.queryByText('Current additional')).toBeNull()
    expect(screen.queryByText(/Review|No project|Private chat 1/)).toBeNull()
    list.mockResolvedValue({ primary, items: [chat] })
    await act(async () => {
      fireEvent.click(screen.getByText('Try again'))
      fireEvent.click(screen.getByText(/Could not load private chats/))
    })
    expect(screen.getByText('Current additional')).toBeVisible()
    expect(screen.getByText('Review · Team')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Private chat 1' })).toBeVisible()
  } finally { vi.useRealTimers() }
})

it('ignores a pre-create poll but honors removal in the next directory', async () => {
  vi.useFakeTimers()
  try {
    const empty = { primary, items: [] }
    let finishOld!: () => void
    let finishFresh!: () => void
    vi.spyOn(personalAssistantApi, 'threads').mockResolvedValueOnce(empty)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = () => resolve(empty) }))
      .mockImplementationOnce(() => new Promise(resolve => { finishFresh = () => resolve(empty) }))
    vi.spyOn(personalAssistantApi, 'createThread').mockResolvedValue(chat)
    render(<AssistantDock>{panel(container())}</AssistantDock>)
    await act(() => vi.advanceTimersByTimeAsync(5000))
    await act(async () => { fireEvent.click(screen.getByText('New chat')) })
    expect(screen.getByText('Current additional')).toBeVisible()
    expect(screen.queryByText('No project')).toBeNull()
    await act(async () => finishOld())
    expect(screen.getByText('Current additional')).toBeVisible()
    await act(async () => finishFresh())
    expect(screen.queryByText('Current additional')).toBeNull()
    expect(screen.getByText('Private chat list unavailable')).toBeVisible()
    fireEvent.click(screen.getByLabelText('Choose private conversation'))
    fireEvent.click(screen.getByRole('option', { name: 'Main conversation' }))
    expect(screen.getByText('Current main')).toBeVisible()
  } finally { vi.useRealTimers() }
})
