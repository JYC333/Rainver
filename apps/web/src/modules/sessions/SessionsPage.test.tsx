import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { allSpacesApi, sessionsApi } from '../../api/client'
import type { Message, Session } from '../../types/api'
import SessionsPage from './SessionsPage'

let spaceId: string | null = 'space-a'
const spaces = [
  { id: 'space-a', name: 'Home', type: 'personal', role: 'owner' },
  { id: 'space-b', name: 'Lab', type: 'team', role: 'member' },
]

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: spaceId, spaces }) }))
vi.mock('../../components/ProjectFolderSelectors', () => ({ ProjectFolderSelectors: () => null }))
vi.mock('../../api/client', () => ({
  allSpacesApi: { list: vi.fn() },
  sessionsApi: { list: vi.fn(), create: vi.fn(), get: vi.fn(), messages: vi.fn(), addMessage: vi.fn(), reflect: vi.fn() },
}))

beforeEach(() => {
  vi.resetAllMocks()
  spaceId = 'space-a'
})

it('clears the open session and resets pagination when switching spaces', async () => {
  vi.mocked(sessionsApi.list).mockImplementation(async params => {
    const offset = Number(params?.offset)
    const title = spaceId === 'space-b' ? 'Space B session' : offset ? 'Older session' : 'Recent session'
    const item = { id: title, title, status: 'active', created_at: '2026-11-01T00:00:00Z' } as Session
    return { items: [item], total: spaceId === 'space-b' ? 1 : 51, offset, limit: 50 }
  })
  vi.mocked(sessionsApi.get).mockImplementation(async id => ({ id, title: id }) as Session)
  vi.mocked(sessionsApi.messages).mockResolvedValue([
    { id: 'message-a', role: 'user', content: 'Message in space A', created_at: '2026-11-01T00:00:00Z' } as Message,
  ])

  const page = <MemoryRouter><SessionsPage /></MemoryRouter>
  const { rerender } = render(page)
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
  await screen.findByText('Older session')
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  expect(await screen.findByText('Message in space A')).toBeInTheDocument()

  spaceId = 'space-b'
  rerender(<MemoryRouter><SessionsPage /></MemoryRouter>)
  expect(screen.queryByText('Message in space A')).not.toBeInTheDocument()
  expect(await screen.findByText('Space B session')).toBeInTheDocument()
  expect(sessionsApi.list).toHaveBeenLastCalledWith({ offset: '0', limit: '50' }, expect.anything())
})

function renderTwoSessions() {
  const sessions = ['Session A', 'Session B'].map(title => ({
    id: title, title, status: 'active', created_at: '2026-11-01T00:00:00Z',
  } as Session))
  vi.mocked(sessionsApi.list).mockResolvedValue({ items: sessions, total: 2, offset: 0, limit: 50 })
  vi.mocked(sessionsApi.get).mockImplementation(async id => sessions.find(session => session.id === id)!)
  return render(<MemoryRouter><SessionsPage /></MemoryRouter>)
}

it('keeps the last opened session when an earlier open finishes later', async () => {
  let finishFirst!: (messages: Message[]) => void
  vi.mocked(sessionsApi.messages).mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
    .mockResolvedValueOnce([])
  renderTwoSessions()
  const [first, second] = await screen.findAllByRole('button', { name: 'Open' })
  fireEvent.click(first)
  fireEvent.click(second)
  await screen.findByRole('heading', { name: /Session B/ })
  await act(async () => finishFirst([]))
  expect(screen.getByRole('heading', { name: /Session B/ })).toBeInTheDocument()
})

it('discards a send refresh that returns after opening another session', async () => {
  let finishRefresh!: (messages: Message[]) => void
  vi.mocked(sessionsApi.addMessage).mockResolvedValue(undefined as never)
  vi.mocked(sessionsApi.messages).mockReset()
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve }))
    .mockResolvedValueOnce([])
  renderTwoSessions()
  const [first, second] = await screen.findAllByRole('button', { name: 'Open' })
  fireEvent.click(first)
  await screen.findByRole('heading', { name: /Session A/ })
  fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'Sent to A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(sessionsApi.messages).toHaveBeenCalledTimes(2))
  fireEvent.click(second)
  await screen.findByRole('heading', { name: /Session B/ })
  await act(async () => finishRefresh([{ id: 'sent', role: 'user', content: 'Sent to A', created_at: '2026-11-01T00:00:00Z' } as Message]))
  expect(screen.queryByText('Sent to A')).not.toBeInTheDocument()
})

it('reports a failed send after opening another session', async () => {
  let rejectSend!: (error: Error) => void
  vi.mocked(sessionsApi.addMessage).mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject }))
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  renderTwoSessions()
  const [first, second] = await screen.findAllByRole('button', { name: 'Open' })
  fireEvent.click(first)
  await screen.findByRole('heading', { name: /Session A/ })
  fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'Sent to A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  fireEvent.click(second)
  await screen.findByRole('heading', { name: /Session B/ })
  await act(async () => rejectSend(new Error('Could not send message')))
  expect(toast.error).toHaveBeenCalledWith('Could not send message')
})

it.each([true, false])('checks whether the session disappeared after a send 404 (missing: %s)', async missing => {
  const notFound = Object.assign(new Error('operation not found'), { status: 404 })
  vi.mocked(sessionsApi.addMessage).mockRejectedValueOnce(notFound)
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  renderTwoSessions()
  const [first] = await screen.findAllByRole('button', { name: 'Open' })
  fireEvent.click(first)
  await screen.findByRole('heading', { name: /Session A/ })
  if (missing) {
    vi.mocked(sessionsApi.get).mockRejectedValueOnce(notFound)
    vi.mocked(sessionsApi.list).mockResolvedValueOnce({ items: [], total: 0, offset: 0, limit: 50 })
  }

  fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'Keep this draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  if (missing) {
    expect(await screen.findByText('Session not found or not accessible')).toBeVisible()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open' })).not.toBeInTheDocument())
    expect(toast.error).not.toHaveBeenCalled()
  } else {
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('operation not found'))
    expect(screen.getByDisplayValue('Keep this draft')).toBeVisible()
  }
})


it('shows the missing session state when the post-send message read returns 404', async () => {
  vi.mocked(sessionsApi.addMessage).mockResolvedValue(undefined as never)
  vi.mocked(sessionsApi.messages).mockResolvedValueOnce([])
    .mockRejectedValueOnce(Object.assign(new Error('Session not found'), { status: 404 }))
  renderTwoSessions()
  fireEvent.click((await screen.findAllByRole('button', { name: 'Open' }))[0])
  await screen.findByRole('heading', { name: /Session A/ })
  fireEvent.change(screen.getAllByRole('textbox').at(-1)!, { target: { value: 'Message' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByText('Session not found or not accessible')).toBeVisible()
  expect(sessionsApi.get).toHaveBeenCalledTimes(1)
  expect(toast.error).not.toHaveBeenCalled()
})

it('discards an old Space’s reflect error after switching spaces', async () => {
  let rejectReflect!: (error: Error) => void
  vi.mocked(sessionsApi.reflect).mockImplementationOnce(() => new Promise((_, reject) => { rejectReflect = reject }))
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  const view = renderTwoSessions()
  fireEvent.click((await screen.findAllByRole('button', { name: 'Open' }))[0])
  await screen.findByRole('heading', { name: /Session A/ })
  fireEvent.click(screen.getByRole('button', { name: 'Reflect → Proposals' }))
  spaceId = 'space-b'
  view.rerender(<MemoryRouter><SessionsPage /></MemoryRouter>)
  await act(async () => rejectReflect(Object.assign(new Error('operation not found'), { status: 404 })))
  expect(sessionsApi.get).toHaveBeenCalledTimes(1)
  expect(toast.error).not.toHaveBeenCalled()
  expect(screen.queryByText('Session not found or not accessible')).not.toBeInTheDocument()
})


it('opens a deep-linked session under StrictMode', async () => {
  vi.mocked(sessionsApi.list).mockResolvedValue({ items: [], total: 0, offset: 0, limit: 50 })
  vi.mocked(sessionsApi.get).mockResolvedValue({ id: 'linked', title: 'Linked session' } as Session)
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  render(<StrictMode><MemoryRouter initialEntries={['/sessions?open=linked']}><SessionsPage /></MemoryRouter></StrictMode>)
  expect(await screen.findByRole('heading', { name: /Linked session/ })).toBeVisible()
  expect(sessionsApi.get).toHaveBeenCalledExactlyOnceWith('linked', { spaceId: 'space-a' })
})

it('keeps a failed next-page request available for retry', async () => {
  vi.mocked(sessionsApi.list)
    .mockResolvedValueOnce({ items: [], total: 51, limit: 50, offset: 0 })
    .mockRejectedValueOnce(new Error('Sessions unavailable'))
    .mockResolvedValueOnce({ items: [{ id: 'older', title: 'Older session', status: 'active' } as Session], total: 51, limit: 50, offset: 50 })
  render(<MemoryRouter><SessionsPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sessions unavailable')
  expect(screen.queryByText('No sessions yet.')).not.toBeInTheDocument()
  expect(sessionsApi.list).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Older session')).toBeVisible()
  expect(sessionsApi.list).toHaveBeenLastCalledWith({ limit: '50', offset: '50' }, expect.anything())
})

it('can return to the previous page when a later page fails', async () => {
  const firstPage = {
    items: [{ id: 'recent', title: 'Recent session', status: 'active' } as Session],
    total: 51,
    limit: 50,
    offset: 0,
  }
  vi.mocked(sessionsApi.list)
    .mockResolvedValueOnce(firstPage)
    .mockRejectedValueOnce(new Error('Sessions unavailable'))
    .mockResolvedValueOnce(firstPage)
  render(<MemoryRouter><SessionsPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sessions unavailable')
  fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
  expect(await screen.findByText('Recent session')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(sessionsApi.list).toHaveBeenLastCalledWith({ limit: '50', offset: '0' }, expect.anything())
})

it('lists the sessions of every Space and acts on each in its own', async () => {
  spaceId = null
  const row = (id: string, space_id: string) => ({ id, space_id, title: id, status: 'active', created_at: '2026-11-01T00:00:00Z' }) as Session
  vi.mocked(allSpacesApi.list).mockResolvedValue({
    items: [row('Mine', 'space-a'), row('Theirs', 'space-b')], total: 51, limit: 50, offset: 0, has_more: true,
    spaces: [{ space_id: 'space-a', status: 'ok', total: 50 }, { space_id: 'space-b', status: 'ok', total: 1 }],
  } as never)
  vi.mocked(sessionsApi.get).mockResolvedValue(row('Theirs', 'space-b'))
  vi.mocked(sessionsApi.messages).mockResolvedValue([])
  vi.mocked(sessionsApi.reflect).mockResolvedValue({ session_id: 'Theirs', proposals_created: 0 } as never)
  render(<MemoryRouter><SessionsPage /></MemoryRouter>)

  fireEvent.click((await screen.findAllByRole('button', { name: 'Open' }))[1]!)
  await screen.findByRole('heading', { name: /Theirs/ })
  expect(sessionsApi.get).toHaveBeenCalledWith('Theirs', { spaceId: 'space-b' })
  fireEvent.click(screen.getByRole('button', { name: /reflect/i }))
  await waitFor(() => expect(sessionsApi.reflect).toHaveBeenCalledWith('Theirs', undefined, { spaceId: 'space-b' }))
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
  await waitFor(() => expect(allSpacesApi.list).toHaveBeenLastCalledWith('sessions', { limit: '50', offset: '50' }, expect.anything()))
  expect(sessionsApi.list).not.toHaveBeenCalled()
})

it('creates a session over all Spaces only in the Space the person names', async () => {
  spaceId = null
  vi.mocked(allSpacesApi.list).mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0, has_more: false, spaces: [] } as never)
  vi.mocked(sessionsApi.create).mockResolvedValue({} as Session)
  render(<MemoryRouter><SessionsPage /></MemoryRouter>)
  const create = screen.getByRole('button', { name: /Create/ })
  expect(create).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Space' }))
  fireEvent.click(screen.getByRole('option', { name: 'Lab' }))
  fireEvent.click(create)
  await waitFor(() => expect(sessionsApi.create).toHaveBeenCalledWith(expect.anything(), undefined, { spaceId: 'space-b' }))
})
